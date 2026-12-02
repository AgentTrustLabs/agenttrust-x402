/**
 * Local Connect Wallet / Agent Pairing server (wiring layer).
 *
 * Serves the static pairing page from signing-site/ and exposes the pairing API
 * backed by the real read-only Testnet node and the hosted Agent Registry.
 *
 * Signing and settlement boundary (this process DOES sign and settle — the
 * old "read-only" claim no longer holds, and is not repeated here):
 *   - Agent-wallet keys for provisioned wallets live in the in-memory key
 *     store of this process. A key is NEVER used without an explicit user
 *     decision in the embedded-wallet approval page: the approval page
 *     mints a single-use approval token per signing request, and the
 *     manager boundary (`signDigest`) re-checks wallet/agent/owner/
 *     network binding, status, permission, custody, and signing binding
 *     on every sign. No key material ever leaves this process.
 *   - Settlement happens only through the facilitator (`verify` + `settle`)
 *     after a signed checkout, and only the provider's independent
 *     on-chain verification can report a payment finalized. This process
 *     never broadcasts a transaction itself.
 *   - Reads (`getAccountInfo`, registry `agent_of`, `verifyAgent`) are
 *     unchanged and remain the only node/registry calls outside checkout.
 *
 * Env:
 *   AGENTTRUST_PAIRING_HOST      default 127.0.0.1   (never expose publicly)
 *   AGENTTRUST_PAIRING_PORT      default 4518
 *   AGENTTRUST_PAIRING_NETWORK   default ccd:4221332d34e1694168c2a0c0b3fd0f27
 *   AGENTTRUST_PAIRING_AGENT_ID  default 1004
 *   AGENTTRUST_NODE_HOST         default grpc.testnet.concordium.com
 *   AGENTTRUST_NODE_PORT         default 20000
 *   AGENTTRUST_REGISTRY_URL      default https://agent-registry-mcp.concordium.com/mcp
 *   AGENTTRUST_X402_FEE_PAYER    default unset — the facilitator sponsor
 *                                address, announced in the 402 requirement's
 *                                extra.feePayer. Without it, checkout
 *                                preparation fails closed (missing_fee_payer).
 *   AGENTTRUST_AGENT_WALLET_ALLOWED_ORIGINS
 *                                comma-separated origins allowed to ask the
 *                                embedded-wallet contexts to sign; default
 *                                loopback http://127.0.0.1:<port> and
 *                                http://localhost:<port>.
 *
 * Run: npx tsx scripts/pairing-server.mts
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { TESTNET } from '../src/core/types.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { TESTNET_GENESIS_HASH, WalletSession } from '../src/pairing/walletSession.js';
import { createAgentIdentityVerifier } from '../src/pairing/agentTrust.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { AgenticWalletManager } from '../src/pairing/agenticWallet.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { WalletSkills } from '../src/pairing/walletSkills.js';
import { createWalletPaymentExecutor } from '../src/pairing/walletPaymentPipeline.js';
import { mockFacilitator, structuralPayload } from '../src/commerce/simulation.js';
import { agentWalletsPort, createGrpcNonceProvider } from '../src/x402/agentSenderSigning.js';
import { createAgentWalletContextRegistry } from '../src/pairing/agentWalletContextRegistry.js';
import { createCheckoutService } from '../src/pairing/checkout.js';
import { buildPaymentRequirements, buildPaymentRequired, preflightPaymentPayload } from '../src/payments/x402.js';
import { createX402Provider } from '../src/x402/provider.js';
import type { ChainVerifier } from '../src/x402/provider.js';
import { ConcordiumChainVerifier } from '../src/x402/concordiumChainVerifier.js';
import { AgentWalletX402Client } from '../src/pairing/walletX402Client.js';
import { createProviderPaymentExecutor } from '../src/pairing/walletX402Client.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { GrpcAccountInfoProvider } from '../services/facilitator/src/grpcAccountInfoProvider.js';
import { AgentRegistryMcp } from '../src/registry/mcpClient.js';
import { isLoopbackHost, isLoopbackPeerAddress } from '../services/facilitator/src/loopback.js';

const HOST = process.env.AGENTTRUST_PAIRING_HOST ?? '127.0.0.1';
// Loopback enforcement (security hardening): the pairing
// server is a single-user local service — the same rule the facilitator
// enforces in all modes. A non-loopback bind is a startup error, before
// any network I/O or node verification happens.
if (!isLoopbackHost(HOST)) {
  console.error(
    `refusing to start: AGENTTRUST_PAIRING_HOST must be a loopback address (127.0.0.1, ::1, or localhost) — got '${HOST}'`,
  );
  process.exit(1);
}
const PORT = Number(process.env.AGENTTRUST_PAIRING_PORT ?? 4518);
const NETWORK = process.env.AGENTTRUST_PAIRING_NETWORK ?? TESTNET.caip2;
const DEFAULT_AGENT_ID = process.env.AGENTTRUST_PAIRING_AGENT_ID ?? '1004';
const NODE_HOST_RAW = process.env.AGENTTRUST_NODE_HOST ?? TESTNET.grpcHost;
// `TESTNET.grpcHost` carries a scheme for URL display; the gRPC client wants a bare host.
const NODE_HOST = NODE_HOST_RAW.replace(/^https?:\/\//, '');
const NODE_PORT = Number(process.env.AGENTTRUST_NODE_PORT ?? TESTNET.grpcPort);
const REGISTRY_URL = process.env.AGENTTRUST_REGISTRY_URL ?? TESTNET.mcpUrl;
// Facilitator sponsor address, announced in the 402 requirement's
// extra.feePayer. Empty means unset: checkout preparation then fails
// closed with missing_fee_payer (the builder's own rule), and the
// existing access flow is unaffected.
const FEE_PAYER = (process.env.AGENTTRUST_X402_FEE_PAYER ?? '').trim();
const AGENT_WALLET_ORIGINS = (process.env.AGENTTRUST_AGENT_WALLET_ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const STATIC_ROOT = new URL('../signing-site/', import.meta.url).pathname;
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

/** Serve the pairing page. Returns true when it answered the request. */
function serveStatic(req: IncomingMessage, res: ServerResponse): boolean {
  if (req.method !== 'GET') return false;
  const urlPath = (req.url ?? '/').split('?')[0]!;
  if (urlPath.startsWith('/api/')) return false;
  const rel = normalize(urlPath === '/' ? 'pair.html' : urlPath.replace(/^\/+/, ''));
  const file = join(STATIC_ROOT, rel);
  if (!file.startsWith(STATIC_ROOT) || !existsSync(file)) return false;
  res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
  res.end(readFileSync(file));
  return true;
}

async function main(): Promise<void> {
  const store = new PairingStore();
  const session = new WalletSession();
  const permissions = new PermissionManager();
  const walletStore = new WalletStore({ path: process.env.AGENTTRUST_WALLET_DB ?? join(STATIC_ROOT, '..', 'wallets.db') });
  const walletManager = new AgenticWalletManager({
    store: walletStore,
    keyStore: new InMemoryWalletKeyStore(),
    permissions,
    pairingStore: store,
  });

  // One facilitator instance shared by the skills executor, the
  // provider, the agent-wallet client executor, and the checkout
  // service, so a checkout settles through the same facilitator the
  // provider verifies against.
  const facilitator = mockFacilitator('ok');

  const skills = new WalletSkills({
    wallets: walletManager,
    permissions,
    payments: createWalletPaymentExecutor({
      permissions,
      facilitator,
      createPaymentPayload: async (requirements) => structuralPayload(requirements),
    }),
  });

  // Real Testnet chain verifier. The provider never releases content unless
  // the on-chain read confirms a finalized, matching transaction. The previous
  // `unavailable` mock is retained only behind an explicit env flag for tests.
  const useMockChain = process.env.AGENTTRUST_X402_MOCK_CHAIN === '1';
  const x402Chain: ChainVerifier = useMockChain
    ? { async readTransfer() { return { status: 'unavailable' as const }; } }
    : new ConcordiumChainVerifier({ host: NODE_HOST, port: NODE_PORT, network: NETWORK, useTls: NODE_HOST_RAW.startsWith('https') });
  if (!useMockChain) {
    await (x402Chain as ConcordiumChainVerifier).verifyNode();
  }

  const x402Requirements = buildPaymentRequirements({
    payTo: process.env.AGENTTRUST_X402_PAY_TO ?? '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8',
    amountMicroCcd: process.env.AGENTTRUST_X402_AMOUNT ?? '500',
    resourceUrl: process.env.AGENTTRUST_X402_RESOURCE ?? 'https://example.com/protected',
    network: NETWORK,
    maxTimeoutSeconds: 60,
    ...(FEE_PAYER ? { feePayer: FEE_PAYER } : {}),
  });
  const x402Provider = createX402Provider(
    {
      requirements: x402Requirements,
      resourceUrl: process.env.AGENTTRUST_X402_RESOURCE ?? 'https://example.com/protected',
      resource: { body: 'PROTECTED-CONTENT', url: process.env.AGENTTRUST_X402_RESOURCE ?? 'https://example.com/protected' },
    },
    {
      facilitator,
      chain: x402Chain,
    },
    { preflight: preflightPaymentPayload, buildRequired: buildPaymentRequired },
  );
  const x402Client = new AgentWalletX402Client({
    skills,
    executor: createProviderPaymentExecutor({
      permissions,
      facilitator,
      createPaymentPayload: async (requirements) => structuralPayload(requirements as never),
    }),
  });

  // Checkout orchestration (`/prepare` → approval → signing →
  // `/confirm`) over the existing core: the unsigned transaction comes
  // from the shared builder, settlement goes through `authorizePayment`
  // + the provider's independent chain verification. The nonce comes
  // from the Testnet node, never invented.
  const checkout = createCheckoutService({
    wallets: agentWalletsPort(walletManager),
    getNextNonce: createGrpcNonceProvider({
      host: NODE_HOST,
      port: NODE_PORT,
      network: NETWORK,
      useTls: NODE_HOST_RAW.startsWith('https'),
    }),
    facilitator,
    provider: x402Provider,
    chain: x402Chain,
    permissions,
    isPaired: (agentId, ownerWalletAddress, network) =>
      store.listPairings(agentId).some(
        (p) => p.state === 'paired' && p.walletAddress === ownerWalletAddress && p.network === network,
      ),
  });

  // Embedded-wallet signing contexts, one per paired session/wallet.
  // The registry builds a context from the pairing record + the agent
  // wallet that belongs to it (session id == pairing id), and drops it
  // when the pairing or the wallet goes away. Origins default to this
  // server's loopback origins; deployments add their dashboard origin
  // via AGENTTRUST_AGENT_WALLET_ALLOWED_ORIGINS. The digest-to-reservation
  // lookup lets a prepared checkout's approval-page signing exclude the
  // capacity that checkout already reserved — without it, a daily or
  // period limit below twice the amount would make the signing fail its
  // own capacity re-check.
  const agentWalletRegistry = createAgentWalletContextRegistry({
    manager: walletManager,
    store,
    allowedOrigins: AGENT_WALLET_ORIGINS.length > 0
      ? AGENT_WALLET_ORIGINS
      : [`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`],
    resolveReservationId: (digest) => checkout.reservationIdForDigest(digest),
  });

  const accountProvider = new GrpcAccountInfoProvider({ host: NODE_HOST, port: NODE_PORT, network: NETWORK });
  await accountProvider.verifyNode();

  const registry = new AgentRegistryMcp(REGISTRY_URL, NETWORK === TESTNET.caip2 ? 'testnet' : 'mainnet');
  const verifyAgentIdentity = createAgentIdentityVerifier({
    discoverAgent: async (_network, tokenId) => {
      const record = await registry.callToolRaw<Record<string, unknown>>('agent_of', { token_id: tokenId });
      return { agents: [record] };
    },
  });

  const handler = createPairingHandler(
    {
      store,
      session,
      config: { network: NETWORK, defaultAgentId: DEFAULT_AGENT_ID, host: HOST, port: PORT, genesisHash: TESTNET_GENESIS_HASH },
      getAccountInfo: (address) => accountProvider.getAccountInfo(address, NETWORK),
      verifyAgentIdentity,
      permissions,
      walletManager,
      skills,
      x402: { provider: x402Provider, client: x402Client },
      agentWallet: {
        resolveContext: (sessionId) => agentWalletRegistry.ensure(sessionId),
        decideApproval: (args) => agentWalletRegistry.decideApproval(args),
        onSessionWalletReady: (sessionId) => {
          agentWalletRegistry.ensure(sessionId);
        },
      },
      checkout,
    },
    { staticHandler: serveStatic },
  );

  // Defence in depth behind the loopback bind: refuse any request that
  // did not arrive on a loopback socket, even if the bind was widened.
  const server = createServer((req, res) => {
    if (!isLoopbackPeerAddress(req.socket.remoteAddress)) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden', reason: 'loopback only' }));
      return;
    }
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(PORT, HOST, () => resolve()));

  console.log(`AgentTrust pairing server on http://${HOST}:${PORT}`);
  console.log(`  network=${NETWORK}  default agent=${DEFAULT_AGENT_ID}`);
  console.log(`  node=${NODE_HOST}:${NODE_PORT}  registry=${REGISTRY_URL}`);
  console.log('  Ctrl-C to stop.');

  const shutdown = (): void => {
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => {
  console.error('pairing server failed to start:', e instanceof Error ? e.message : e);
  process.exit(1);
});
