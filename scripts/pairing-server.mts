/**
 * Local Connect Wallet / Agent Pairing server (wiring layer).
 *
 * Serves the static pairing page from signing-site/ and exposes the pairing API
 * backed by the real read-only Testnet node and the hosted Agent Registry.
 *
 * Signing and settlement boundary (this process DOES sign and settle — the
 * old "read-only" claim no longer holds, and is not repeated here):
 *   - Agent-wallet keys for provisioned wallets live in the encrypted
 *     vault (`VaultKeyStore`, one AES-256-GCM file per wallet, 0600),
 *     unlocked explicitly by the operator — a hidden terminal prompt
 *     at startup, or later via the loopback-only
 *     `POST /api/vault/unlock`. The launcher never unlocks from the
 *     environment, so a restart returns the vault to locked. While locked, provisioning
 *     and signing fail closed with `vault_locked` instead of silently
 *     behaving as if no key exists; the vault re-locks on shutdown and
 *     after the idle TTL. A key is NEVER used without an explicit user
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
 *   - The vault is the interim custody for the embedded wallet: it still
 *     holds key material in this process, which the out-of-process
 *     agent signing service exists to avoid. New wallets are provisioned
 *     only through a staged derived key (see scripts/provision-wallet.mts);
 *     no live key is migrated and no seed phrase is handled here.
 *
 * Env:
 *   AGENTTRUST_PAIRING_HOST      default 127.0.0.1   (never expose publicly)
 *   AGENTTRUST_PAIRING_PORT      default 4518
 *   AGENTTRUST_PAIRING_NETWORK   default ccd:4221332d34e1694168c2a0c0b3fd0f27
 *   AGENTTRUST_PAIRING_AGENT_ID  default 1004
 *   AGENTTRUST_NODE_HOST         default grpc.testnet.concordium.com
 *   AGENTTRUST_NODE_PORT         default 20000
 *   AGENTTRUST_REGISTRY_URL      default https://agent-registry-mcp.concordium.com/mcp
 *   AGENTTRUST_X402_PAY_TO       must name the agreed provider
 *                                recipient. There is no default: when
 *                                unset, the startup guard at the top of
 *                                main() refuses to start, so the server
 *                                never serves payments to an unagreed
 *                                recipient. The guard never supplies
 *                                another address: set the variable
 *                                explicitly to start the server.
 *   AGENTTRUST_FACILITATOR_URL      default unset — the HTTP facilitator
 *                                this server settles through (real mode).
 *                                When set, checkout verify + settle go
 *                                to that URL. When unset, only the
 *                                explicit AGENTTRUST_X402_MOCK_FACILITATOR=1
 *                                runs the mock; with neither set the
 *                                server refuses to start.
 *   AGENTTRUST_X402_MOCK_FACILITATOR
 *                                default unset — set to exactly '1' to
 *                                run the mock facilitator (staging
 *                                rehearsal only). The mock never settles
 *                                a real transaction. Any other value is
 *                                not the explicit flag and does not
 *                                enable the mock.
 *   AGENTTRUST_X402_FEE_PAYER    default unset — the facilitator sponsor
 *                                address, announced in the 402 requirement's
 *                                extra.feePayer. Without it, checkout
 *                                preparation fails closed (missing_fee_payer).
 *   AGENTTRUST_MAX_SINGLE_PAYMENT_MICRO_CCD
 *                                default 1 — the single-payment ceiling in
 *                                microCCD: no single payment above this
 *                                amount is authorized in the payment path,
 *                                and no per-transaction grant cap above it
 *                                is accepted. A positive integer string.
 *                                A malformed value refuses startup (and
 *                                refuses payments while set). Raise it
 *                                only as an explicit operator decision
 *                                when a priced resource costs more than
 *                                the default: the default challenge
 *                                amount (AGENTTRUST_X402_AMOUNT, 500)
 *                                exceeds the default ceiling, so the
 *                                live agent-wallet client path refuses
 *                                that challenge until one of the two is
 *                                set deliberately.
 *   AGENTTRUST_AGENT_WALLET_ALLOWED_ORIGINS
 *                                comma-separated origins allowed to ask the
 *                                embedded-wallet contexts to sign; default
 *                                loopback http://127.0.0.1:<port> and
 *                                http://localhost:<port>.
 *   AGENTTRUST_OWNER_PRIMARY_ACCOUNT
 *                                the owner primary account shown by the page.
 *                                Display/role value only; authorization
 *                                always uses the pairing record's wallet
 *                                address. When unset, /api/config reports
 *                                no owner (null, fail closed) instead of
 *                                a static default.
 *   AGENTTRUST_VAULT_DIR         default <repo>/agent-vault — the encrypted
 *                                key vault root (0700). Never a shared or
 *                                world-readable directory.
 *   AGENTTRUST_VAULT_PASSPHRASE  NOT read by this launcher. The vault
 *                                always starts locked: a passphrase in
 *                                the environment is deleted unseen at
 *                                startup and never unlocks anything.
 *                                The operator unlocks after startup
 *                                from the hidden terminal prompt (stdin
 *                                is a terminal) or via POST
 *                                /api/vault/unlock (loopback only).
 *                                One-shot operator scripts (migration,
 *                                rotation) still read it from their own
 *                                environment.
 *   AGENTTRUST_VAULT_IDLE_TTL_SECONDS
 *                                default 900 — lock the vault after this many
 *                                seconds without any unlock, staging, sealing,
 *                                or signing use. 0 or negative disables the
 *                                idle lock (shutdown still locks).
 *   AGENTTRUST_STATE_DB          default <repo>/pairing-permissions.db —
 *                                durable pairing / permission / authorization
 *                                state. Sessions are SQLite-backed and durable
 *                                in the same file; challenges, approval
 *                                tokens, and prepared checkouts stay
 *                                in-memory by design and do not survive a
 *                                restart.
 *   AGENTTRUST_SESSION_TTL       default 3600 — bearer-session lifetime in
 *                                seconds (60..604800). An invalid value
 *                                fails startup: the session manager
 *                                validates it while the stores open.
 *
 * Run: npx tsx scripts/pairing-server.mts
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { extname, dirname, join, normalize } from 'node:path';
import { TESTNET } from '../src/core/types.js';
import { createPersistentStores, resolveStateDbPath } from '../src/pairing/persistentStores.js';
import { TESTNET_GENESIS_HASH, WalletSession } from '../src/pairing/walletSession.js';
import { createAgentIdentityVerifier, resolveRegistryOwner } from '../src/pairing/agentTrust.js';
import { assertSigningDeps, authorizeSigningSync } from '../src/pairing/signingBoundary.js';
import { AgenticWalletManager, resolveSponsorReadiness, type SponsorReadinessState } from '../src/pairing/agenticWallet.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { VaultKeyStore } from '../src/pairing/embeddedVault.js';
import { assertAgreedPayTo, ownerAccountForAgent } from '../src/core/walletRoles.js';
import { resolveMaxSinglePaymentMicroCcd } from '../src/payments/paymentLimits.js';
import { WalletSkills } from '../src/pairing/walletSkills.js';
import { createWalletPaymentExecutor } from '../src/pairing/walletPaymentPipeline.js';
import { mockFacilitator, structuralPayload } from '../src/commerce/simulation.js';
import { agentWalletsPort, createAgentPaymentPayloadFactory, createGrpcNonceProvider } from '../src/x402/agentSenderSigning.js';
import { createPairingFacilitator, createFacilitatorModeProbe } from '../src/pairing/facilitatorWiring.js';
import { verifySettleTokenAccepted } from '../src/x402/settleToken.js';
import { createExternalPaidTaskRunner } from '../src/a2a/externalPayment.js';
import { createAgentTrustPaymentExecutor } from '../src/a2a/payment.js';
import { classifyCompatibility } from '../src/payments/facilitator.js';
import { createAgentWalletContextRegistry } from '../src/pairing/agentWalletContextRegistry.js';
import { createCheckoutService } from '../src/pairing/checkout.js';
import { buildPaymentRequirements, buildPaymentRequired, preflightPaymentPayload } from '../src/payments/x402.js';
import { createX402Provider, ReplayStore } from '../src/x402/provider.js';
import type { ChainVerifier } from '../src/x402/provider.js';
import { ConcordiumChainVerifier } from '../src/x402/concordiumChainVerifier.js';
import { AgentWalletX402Client } from '../src/pairing/walletX402Client.js';
import { createProviderPaymentExecutor } from '../src/pairing/walletX402Client.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { resolveRegistryOwner } from '../src/pairing/agentTrust.js';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import { promptHidden } from '../src/pairing/ttyPrompt.js';
import { GrpcAccountInfoProvider } from '../services/facilitator/src/grpcAccountInfoProvider.js';
import { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import { credentials } from '@grpc/grpc-js';
import { AgentRegistryMcp } from '../src/registry/mcpClient.js';
import { fetchCardBytes, postJsonPinned } from '../src/verify/crossAgent.js';
import { createExternalDiscovery } from '../src/discovery/externalAgents.js';
import { ProvisioningStore, provisioningDbPath } from '../src/pairing/agentProvisioning.js';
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
// The local agent identity is REQUIRED configuration: there is no
// built-in default agent. An unset value refuses startup instead of
// silently becoming agent 1004 on a deployment that never chose it.
const DEFAULT_AGENT_ID = (process.env.AGENTTRUST_PAIRING_AGENT_ID ?? '').trim();
if (!DEFAULT_AGENT_ID) {
  console.error('refusing to start: AGENTTRUST_PAIRING_AGENT_ID is required (no default agent)');
  process.exit(1);
}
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
// Runtime enrolment proof. Env-only, never logged, never in argv.
const RUNTIME_ENROLMENT_TOKEN = (process.env.AGENTTRUST_RUNTIME_ENROLMENT ?? '').trim();
// Effective payment recipient: the env value when set, otherwise empty.
// There is no default recipient — the startup guard at the top of main()
// refuses an empty value, so a missing variable can never silently serve
// payments to a wrong account.
const PAY_TO = process.env.AGENTTRUST_X402_PAY_TO ?? '';
const AGENT_WALLET_ORIGINS = (process.env.AGENTTRUST_AGENT_WALLET_ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const STATIC_ROOT = new URL('../signing-site/', import.meta.url).pathname;

// Encrypted vault root + idle lock. The passphrase itself is never
// defaulted and never generated here: it arrives from the operator's
// hidden terminal prompt, or later via POST /api/vault/unlock — the
// launcher never reads it from the environment, and the vault starts
// locked.
const VAULT_DIR = process.env.AGENTTRUST_VAULT_DIR ?? join(STATIC_ROOT, '..', 'agent-vault');
const VAULT_IDLE_TTL_SECONDS = (() => {
  const raw = Number(process.env.AGENTTRUST_VAULT_IDLE_TTL_SECONDS ?? 900);
  return Number.isFinite(raw) ? raw : 900;
})();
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
  // Payment-recipient guard, first — before any store, vault, node, or
  // network step, so a refused configuration costs nothing and serves
  // nothing. The checkout below builds a real unsigned transfer to
  // the payTo carried by the provider's 402 challenge, so a wrong
  // configured recipient would be baked into the challenge before any
  // payment route runs. The guard throws (main's catch exits 1) when
  // the effective recipient is absent, in a wrong role, or simply not
  // the agreed recipient; it never supplies a fallback.
  assertAgreedPayTo(PAY_TO);

  // Single-payment ceiling, validated before any store opens: a
  // malformed override refuses startup (main's catch exits 1) instead
  // of running payments under a misread limit.
  const maxSinglePayment = resolveMaxSinglePaymentMicroCcd();
  console.log(`  single-payment ceiling: ${maxSinglePayment} microCCD`);

  // Durable pairing / permission / authorization state. Sessions are
  // SQLite-backed and durable in the same state file; challenges,
  // approval tokens, and prepared checkouts stay in-memory by design
  // and do not survive a restart; signing keys do not survive one
  // either unless the vault is unlocked again — signing stays
  // blocked until then.
  const stateDbPath = resolveStateDbPath(join(STATIC_ROOT, '..'));
  // Owner-authorization gate default: the operator-supplied env value,
  // else the default agent's owner from the per-token table. The old
  // fallback named the operator grantor, which owns #1500 — not the
  // default agent — so a fresh #1004 grant by its owner was refused
  // whenever the env var was unset.
  const configuredOwnerAuth = (process.env.AGENTTRUST_OWNER_PRIMARY_ACCOUNT ?? '').trim();
  const stores = createPersistentStores(join(STATIC_ROOT, '..'), {
    ownerAuthorizationAllowedOwner: configuredOwnerAuth !== '' ? configuredOwnerAuth : (ownerAccountForAgent(DEFAULT_AGENT_ID) ?? undefined),
  });
  const store = stores.store;
  // Provisioning attempt store (`provisioning.db` in the same state
  // directory as the pairing state DB): the durable record of
  // credential-deployment attempts the wallet serialisation derives
  // its `provisioning` field from. Without it the wallet routes
  // report `provisioning: null` ("not reported").
  const provisioningStore = new ProvisioningStore({ path: provisioningDbPath(dirname(stateDbPath)) });
  console.log(`  provisioning db: ${provisioningDbPath(dirname(stateDbPath))}`);
  // Durable A2A task store on the SAME state DB file the standalone A2A
  // server writes to (WAL + busy_timeout, mirroring the pairing stores):
  // the pairing server mounts the task read API on it, so a task written
  // by the A2A server is visible here. The full A2A server (discovery +
  // JSON-RPC execution/settlement) is NOT constructed here — it needs the
  // real HTTP facilitator + sponsor classification from the standalone
  // launcher; the mount option accepts one when a deployment wires it.
  const a2aTasks = new A2ATaskStore({ path: stateDbPath });
  console.log('  a2a tasks mounted on the state db (GET /api/a2a/tasks)');
  // Interoperable identity (keys, external pairing, scoped credentials) on
  // the same state DB. Secrets are hashed by the store; nothing here signs.
  const { ScopedIdentityManager } = await import('../src/pairing/scopedIdentity.js');
  const { SqliteIdentityBackend } = await import('../src/pairing/scopedIdentitySqlite.js');
  const identity = new ScopedIdentityManager({ backend: new SqliteIdentityBackend(stateDbPath) });
  // Authoritative registry lookup: reads go through the Agent Registry MCP
  // agent_of tool (CIS-8004 contract 12802.0 on Concordium Testnet), cached
  // briefly with source/timestamp; failures are UNAVAILABLE, never active.
  const { RegistryLookupService } = await import('../src/a2a/registryLookup.js');
  const registryLookup = new RegistryLookupService({
    readAgent: async (tokenId) => {
      let record: Record<string, unknown>;
      try {
        record = await registry.callToolRaw('agent_of', { token_id: tokenId }) as Record<string, unknown>;
      } catch (e) {
        // The registry tool errors for a token that does not exist; that is a
        // definitive not-found, distinct from an unavailable registry.
        if (/not.?found|does not exist|no agent/i.test((e as Error)?.message ?? '')) return null;
        throw e;
      }
      const rec = (record && typeof record === 'object' ? record : null) as { token_id?: unknown; owner_account?: unknown; agent_uri?: unknown; metadata_hash_hex?: unknown; status?: unknown } | null;
      if (!rec || rec.token_id === undefined) return null;
      return {
        token_id: tokenId,
        owner_account: String(rec.owner_account ?? ''),
        agent_uri: typeof rec.agent_uri === 'string' ? rec.agent_uri : null,
        metadata_hash_hex: typeof rec.metadata_hash_hex === 'string' ? rec.metadata_hash_hex : null,
        status: String(rec.status ?? ''),
      };
    },
    source: 'registry MCP agent_of (CIS-8004 12802.0, Concordium Testnet)',
  });
  // Workflow engine on the same state DB + task store. Agent ownership for
  // delegation validation comes from the registry resolver above.
  const { SqliteWorkflowBackend } = await import('../src/pairing/workflowSqlite.js');
  // Unified policy engine on the same state DB. Enforcement domains
  // (permission manager, skills registry, runtime registry) stay
  // authoritative; the engine is the single decision boundary in front.
  const { SqlitePolicyBackend } = await import('../src/pairing/policySqlite.js');
  const { PolicyEngine } = await import('../src/pairing/policyEngine.js');
  const policyBackend = new SqlitePolicyBackend(stateDbPath);
  const policy = new PolicyEngine({ backend: policyBackend });
  const permissions = stores.permissions;
  // Periodic reclaim of expired reservations (every 60 s): capacity
  // held by a payment that never resolved is freed durably. The
  // manager already reclaimed expired reservations on store open and
  // the counting functions never count an expired reservation, so this
  // is the durable sweep, not the only bound.
  permissions.startExpiredReservationSweeper();
  const session = new WalletSession();
  const walletStore = new WalletStore({ path: process.env.AGENTTRUST_WALLET_DB ?? join(STATIC_ROOT, '..', 'wallets.db') });

  // Encrypted vault custody. The vault ALWAYS starts locked: the
  // launcher never unlocks it from the environment, so a restart
  // returns it to locked even when it was unlocked before. The
  // operator unlocks it after startup — the hidden terminal prompt
  // below (only when stdin is a terminal; under systemd there is
  // none and the vault stays locked) or later via the loopback-only
  // POST /api/vault/unlock. While locked, provisioning and signing
  // fail closed with `vault_locked`. No passphrase is ever generated
  // or stored here, and no live key is migrated. A passphrase left in
  // the environment is deleted unseen: it is never read, never used
  // to unlock, and never survives in `process.env`.
  const vault = new VaultKeyStore(VAULT_DIR);
  if ('AGENTTRUST_VAULT_PASSPHRASE' in process.env) {
    delete process.env.AGENTTRUST_VAULT_PASSPHRASE;
    console.log('  vault: passphrase from the environment is ignored at startup — the vault starts locked');
  }
  {
    const prompted = await promptHidden('Vault passphrase (empty starts locked): ');
    if (prompted !== null && prompted.length > 0) vault.unlock(prompted);
  }
  // Idle lock: an unattended unlocked vault does not stay unlocked.
  // Checked every 60 s; a non-positive TTL disables the idle lock
  // (shutdown still locks).
  const idleTimer = setInterval(() => {
    if (vault.lockIfIdle(VAULT_IDLE_TTL_SECONDS)) {
      console.log('vault locked after idle timeout');
    }
  }, 60_000);
  idleTimer.unref();

  // One facilitator instance shared by the skills executor, the
  // provider, the agent-wallet client executor, and the checkout
  // service, so a checkout settles through the same facilitator the
  // provider verifies against. Selection is fail-closed (see
  // src/pairing/facilitatorWiring.ts): AGENTTRUST_FACILITATOR_URL
  // settles through the real HTTP facilitator; otherwise only the
  // explicit AGENTTRUST_X402_MOCK_FACILITATOR=1 runs the mock
  // (staging rehearsal — the mock never settles a real transaction).
  // With neither set the server refuses to start instead of silently
  // settling through a mock.
  const { facilitator, selection: facilitatorSelection, settleToken: facilitatorSettleToken } = createPairingFacilitator(process.env);
  console.log(
    `  facilitator: ${facilitatorSelection.kind === 'http' ? `http ${facilitatorSelection.url}` : 'mock (explicit flag — never settles real transactions)'}`,
  );
  console.log(`  facilitator settle token: ${facilitatorSettleToken ? 'configured' : 'not configured'}`);
  // A configured token is verified against the facilitator before any payment:
  // /supported is unauthenticated, so only a POST /verify proves acceptance.
  // A rejected token refuses startup instead of failing the first payment.
  if (facilitatorSelection.kind === 'http' && facilitatorSettleToken) {
    const tokenCheck = await verifySettleTokenAccepted({
      url: facilitatorSelection.url,
      token: facilitatorSettleToken,
      timeoutMs: 10_000,
    });
    if (!tokenCheck.ok) {
      console.error(`FATAL: ${tokenCheck.reason}`);
      process.exit(1);
    }
    console.log(`  facilitator settle token: ${tokenCheck.reason}`);
  }

  // Sponsor readiness for the wallet manager, probed once at startup
  // from the facilitator this process actually settles through plus
  // the configured sponsor account (see `resolveSponsorReadiness`).
  // Without this wiring the sponsor leg is 'unknown' and no wallet is
  // ever payment-ready, so checkout preparation can never succeed —
  // even with the vault unlocked and a fee payer configured. A failed
  // probe marks the sponsor unavailable but does not refuse startup:
  // pairing and the unpaid paths still serve, and preparation fails
  // closed at payment time.
  let sponsorState: SponsorReadinessState = 'unknown';
  try {
    const supported = await facilitator.getSupported();
    sponsorState = resolveSponsorReadiness({ supported, network: NETWORK, feePayer: FEE_PAYER });
  } catch {
    sponsorState = 'unavailable';
  }

  const walletManager = new AgenticWalletManager({
    store: walletStore,
    keyStore: vault,
    permissions,
    pairingStore: store,
    sponsorReadiness: () => sponsorState,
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

  // Skills executor wired to the same independent chain verifier the
  // provider uses, so a skills payment is only reported executed once
  // a finalized, matching on-chain transfer confirms it. Without a
  // chain reader the executor reports settled_unverified, never
  // executed; a simulated settle is reported simulated.
  const skills = new WalletSkills({
    wallets: walletManager,
    permissions,
    payments: createWalletPaymentExecutor({
      permissions,
      facilitator,
      chain: x402Chain,
      // Policy authorize hook: the skills payment path is decided by the
      // boundary before reservation and before the factory is invoked.
      // ALLOW-only (no approval-token presentation on this path).
      authorize: async (a) => {
        const auth = authorizeSigningSync({
          policy,
          request: {
            agentId: a.agentId,
            owner: a.ownerWalletAddress,
            action: 'payment.authorize',
            resource: 'wallet_request_payment',
            network: a.network,
            amountMicroCcd: a.amountMicroCcd,
            recipient: a.recipient,
          },
        });
        if (!auth.ok) return { ok: false as const, reason: `policy_${auth.error}:${auth.reason}` };
        return auth.decision.result === 'ALLOW'
          ? { ok: true as const }
          : { ok: false as const, reason: `policy_${auth.decision.result.toLowerCase()}:${auth.decision.reasonCode}` };
      },
      createPaymentPayload: async (requirements) => structuralPayload(requirements),
    }),
  });

  const x402Requirements = buildPaymentRequirements({
    payTo: PAY_TO,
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
    {
      preflight: preflightPaymentPayload,
      buildRequired: buildPaymentRequired,
      // Consumed-payment claims are durable beside the state database,
      // so a restart cannot forget a redeemed payment.
      replayStore: new ReplayStore(join(dirname(stateDbPath), 'x402-replay.db')),
    },
  );
  const { WorkflowEngine } = await import('../src/pairing/workflowEngine.js');
  const workflowBackend = new SqliteWorkflowBackend(stateDbPath);
  const workflows = new WorkflowEngine({
    backend: workflowBackend,
    tasks: a2aTasks,
    skills,
    policy,
    agentOwner: (agentId: string) => {
      if (agentId === DEFAULT_AGENT_ID) return configuredOwner;
      const found = walletManager.findByAgent(agentId, NETWORK);
      return found.ok ? found.wallet.ownerWalletAddress : null;
    },
  });
  const x402Client = new AgentWalletX402Client({
    skills,
    executor: createProviderPaymentExecutor({
      permissions,
      facilitator,
      // The provider executor wraps the factory result inside `payload`,
      // so the factory must return the inner payment body
      // (`{ signedTransaction }`), not a complete x402 envelope: handing
      // it the whole envelope nests it one level too deep and the
      // facilitator verify reads `payload.payload.signedTransaction` as
      // undefined. The wallet executor above keeps the full envelope —
      // its contract accepts one.
      createPaymentPayload: async (requirements) => structuralPayload(requirements as never).payload,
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
    // Pairing predicate: an ACTIVE pairing exists for (agent, network).
    // It takes no presented account — the presenter is validated
    // against the resolved wallet's owner inside the checkout.
    isPaired: (agentId, network) => store.findPaired(agentId, network) !== undefined,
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
    policy,
  });

  const accountProvider = new GrpcAccountInfoProvider({ host: NODE_HOST, port: NODE_PORT, network: NETWORK });
  await accountProvider.verifyNode();

  // Live chain parameters for the approval-page fee estimate
  // (euroPerEnergy x microGTUPerEuro). Read-only; a failed read makes
  // the estimate unavailable, never a guessed rate.
  const chainParametersClient = new ConcordiumGRPCNodeClient(
    NODE_HOST, NODE_PORT,
    NODE_HOST_RAW.startsWith('http://') ? credentials.createInsecure() : credentials.createSsl(),
  );

  const registry = new AgentRegistryMcp(REGISTRY_URL, NETWORK === TESTNET.caip2 ? 'testnet' : 'mainnet');
  // One registry read path for both the pairing verifier and the
  // discovery endpoint: the same `agent_of` record answers both, so
  // the two can never disagree about who owns the configured agent.
  const discoverAgent = async (_network: string, tokenId: number): Promise<unknown> => {
    const record = await registry.callToolRaw<Record<string, unknown>>('agent_of', { token_id: tokenId });
    return { agents: [record] };
  };
  const verifyAgentIdentity = createAgentIdentityVerifier({ discoverAgent });

  // The configured owner for the default agent: the operator-supplied
  // env value, or nothing — never a static default. An empty value
  // reports null in /api/config (fail closed) instead of naming
  // another account as the owner.
  const configuredOwner = (process.env.AGENTTRUST_OWNER_PRIMARY_ACCOUNT ?? '').trim();

// Skills registry seeding (idempotent): built-in manifests are registered once,
  // and the deployment's local agent is granted the built-ins it may execute.
  // This is a bootstrap of the local deployment, not an authorization shortcut:
  // execution still re-checks the live grant on every run.
  {
    const { ensureBuiltinSkills, BUILTIN_SKILL_MANIFESTS } = await import('../src/pairing/skillRegistry.js');
    ensureBuiltinSkills(stores.skills);
    for (const m of BUILTIN_SKILL_MANIFESTS) {
      stores.skills.setStatus(m.skillId, m.version, 'active');
      stores.skills.grant({ agentId: DEFAULT_AGENT_ID, skillId: m.skillId, version: m.version, grantedBy: configuredOwner || 'deployment-bootstrap' });
    }
  }

  // External-agent x402 payment (POST /api/a2a/external/pay): the
  // calling agent is this server's configured default agent; its
  // Agent Wallet signs through the same vault-backed factory the
  // checkout uses, and settlement goes through the same facilitator.
  // The facilitator mode probe reads the facilitator's own /healthz:
  // a mock facilitator stops the paid flow before any signing (see
  // src/a2a/externalPayment.ts). The fee payer is the facilitator's
  // announced sponsor from /supported — the external demand never
  // names one.
  const externalPaymentExecutor = createAgentTrustPaymentExecutor({
    permissions,
    facilitator,
    // Pre-settlement policy gate for the external paid-task path: the
    // decision runs before signing and before any facilitator contact.
    // ALLOW-only: REQUIRE_APPROVAL cannot be satisfied here (no
    // approval-token presentation), so it refuses like a deny.
    authorize: (a: { agentId: string; ownerWalletAddress: string; network: string; payTo: string; amountMicroCcd: string; resourceUrl: string }) => {
      const auth = authorizeSigningSync({
        policy,
        request: {
          agentId: a.agentId,
          owner: a.ownerWalletAddress,
          action: 'payment.authorize',
          resource: 'external_paid_task',
          network: a.network,
          amountMicroCcd: a.amountMicroCcd,
          recipient: a.payTo,
        },
      });
      if (!auth.ok) return { ok: false as const, reason: `policy_${auth.error}:${auth.reason}` };
      return auth.decision.result === 'ALLOW'
        ? { ok: true as const }
        : { ok: false as const, reason: `policy_${auth.decision.result.toLowerCase()}:${auth.decision.reasonCode}` };
    },
    createPaymentPayload: createAgentPaymentPayloadFactory({
      wallets: agentWalletsPort(walletManager),
      getNextNonce: createGrpcNonceProvider({
        host: NODE_HOST,
        port: NODE_PORT,
        network: NETWORK,
        useTls: NODE_HOST_RAW.startsWith('https'),
      }),
      now: () => Date.now(),
    }),
  });
  const externalPaidTask = createExternalPaidTaskRunner({
    network: NETWORK,
    callerAgentId: DEFAULT_AGENT_ID,
    resolveAgentOwner: (agentId, network) => resolveRegistryOwner(discoverAgent, agentId, network),
    fetchRegisteredCard: async (agentUri) => {
      const fetched = await fetchCardBytes(agentUri, undefined, {});
      if (!fetched.ok || !fetched.bytes) return { ok: false, reason: fetched.error ?? `card_http_${fetched.status}` };
      return { ok: true, rawText: new TextDecoder().decode(fetched.bytes) };
    },
    postExternalMessage: (endpoint, payloadText) => postJsonPinned(endpoint, payloadText, {}),
    payment: externalPaymentExecutor,
    // The probe reflects the facilitator selected above: the explicit
    // mock stops the flow before signing, a configured HTTP facilitator
    // is probed at its own /healthz, and an unestablished mode fails
    // closed as unknown.
    probeFacilitatorMode: createFacilitatorModeProbe(facilitatorSelection),
    resolveFeePayer: async () => {
      try {
        const supported = await facilitator.getSupported();
        const compat = classifyCompatibility(supported, NETWORK);
        if (!compat.usable || !compat.feePayer) return { ok: false, reason: compat.reason };
        return { ok: true, feePayer: compat.feePayer };
      } catch (e) {
        return { ok: false, reason: `facilitator /supported failed: ${(e as Error)?.message ?? String(e)}` };
      }
    },
  });

  // Fail-closed startup (Layer B): a signer wired without a valid policy
  // engine or permission store refuses to start before any socket listens.
  try {
    assertSigningDeps({ signing: walletManager, policy, permissions });
  } catch (e) {
    console.error(`refusing to start: ${(e as Error).message}`);
    process.exit(1);
  }
  console.log('signing boundary armed: policy engine present (decide: function, available: true), permissions present');

  const handler = createPairingHandler(
    {
      store,
      session,
      sessions: stores.sessions,
      config: { network: NETWORK, defaultAgentId: DEFAULT_AGENT_ID, host: HOST, port: PORT, genesisHash: TESTNET_GENESIS_HASH, ownerPrimaryAccount: configuredOwner || undefined, provisioningAuthorizer: configuredOwner || undefined },
      getAccountInfo: (address) => accountProvider.getAccountInfo(address, NETWORK),
      getChainParameters: () => chainParametersClient.getBlockChainParameters(),
      verifyAgentIdentity,
      resolveAgentOwner: (agentId, network) => resolveRegistryOwner(discoverAgent, agentId, network),
      // Registered card fetch for GET /api/agent/card: the pinned
      // transport only (no loopback/private hosts, size-capped,
      // timed out). The route only ever passes the URI the registry
      // names for the token, never a client-supplied URL.
      fetchRegisteredCard: async (agentUri) => {
        const fetched = await fetchCardBytes(agentUri, undefined, {});
        if (!fetched.ok || !fetched.bytes) return { ok: false, reason: fetched.error ?? `card_http_${fetched.status}` };
        return { ok: true, rawText: new TextDecoder().decode(fetched.bytes) };
      },
      // CIS-8004 prepare builders for POST /api/agents/prepareRegister
      // (prepare-only): the registry MCP builds the canonical card
      // and register payload; the route signs nothing and submits nothing.
      buildRegistryCard: (args) => registry.buildAgentCard(args),
      buildRegistryRegister: (args) => registry.buildRegister(args),
      // Per-agent authorizer resolution for GET /api/config?agentId=:
      // the authorizer for a token is its registry owner, resolved
      // live from the same `agent_of` record the discovery endpoint
      // reads. The default agent answers from the configured owner;
      // any other token resolves here, fail-closed (null) when the
      // registry cannot name an owner for it.
      resolveProvisioningAuthorizer: async (agentId) => {
        if (agentId === DEFAULT_AGENT_ID) return configuredOwner || null;
        const resolved = await resolveRegistryOwner(discoverAgent, agentId, NETWORK);
        return resolved.ok ? resolved.ownerAccount : null;
      },
      // Runtime registry: the SQLite-backed persistent registry from
      // the shared state DB, plus the operator-issued enrolment proof for
      // first runtime registration. The proof is env-only (never argv) and
      // is compared by hash; heartbeats use per-runtime credentials.
      runtimeRegistry: stores.runtimes,
      skillsRegistry: stores.skills,
      // The authenticated signing boundary: the control plane's wallet
      // manager is the only holder of signing keys (vault-gated). The
      // runtime credential above authorizes the request; the manager
      // applies the wallet binding, permission and spending checks.
      signing: walletManager,
      ...(RUNTIME_ENROLMENT_TOKEN !== '' ? { runtimeEnrolmentToken: RUNTIME_ENROLMENT_TOKEN } : {}),
      permissions,
      ownerAuthorizations: stores.ownerAuthorizations,
      a2aTasks,
      walletManager,
      externalDiscovery: createExternalDiscovery({ mcp: registry }),
      provisioning: provisioningStore,
      externalPaidTask,
      vault,
      skills,
      identity,
      registryLookup,
      workflows,
      policy,
      workflowsAgentOwner: (agentId: string) => {
        if (agentId === DEFAULT_AGENT_ID) return configuredOwner;
        const found = walletManager.findByAgent(agentId, NETWORK);
        return found.ok ? found.wallet.ownerWalletAddress : null;
      },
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
  console.log(`  network=${NETWORK}  local agent=${DEFAULT_AGENT_ID}`);
  console.log(`  node=${NODE_HOST}:${NODE_PORT}  registry=${REGISTRY_URL}`);
  console.log(`  vault=${vault.isUnlocked() ? 'unlocked' : 'locked'} dir=${VAULT_DIR} idle_ttl=${VAULT_IDLE_TTL_SECONDS}s`);
  console.log('  Ctrl-C to stop.');

  const shutdown = (): void => {
    clearInterval(idleTimer);
    // Lock first: wipe the passphrase and every decrypted seed before
    // the process exits. Then close the durable stores.
    try { vault.lock(); } catch { /* best effort: the process is exiting */ }
    try { identity.close(); } catch { /* best effort */ }
    try { policy.close(); } catch { /* best effort */ }
    try { workflows.close(); } catch { /* best effort */ }
    try { a2aTasks.close(); } catch { /* best effort */ }
    try { provisioningStore.close(); } catch { /* best effort */ }
    try { stores.close(); } catch { /* best effort */ }
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => {
  console.error('pairing server failed to start:', e instanceof Error ? e.message : e);
  process.exit(1);
});
