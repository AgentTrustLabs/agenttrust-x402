/**
 * Local Connect Wallet / Agent Pairing server (wiring layer).
 *
 * Serves the static pairing page from signing-site/ and exposes the pairing API
 * backed by the real read-only Testnet node and the hosted Agent Registry.
 *
 * Agent keys: the process NEVER holds agent private keys. Keys live in
 * the agent signing service, a separate child process
 * (`scripts/agent-signing-service.mts`) holding a file store under the
 * state directory (`<stateDir>/agent-keys`, 0o700 dir, 0o600 key files).
 * The pairing server talks to it over a Unix socket through
 * `AgentSigningServiceClient`, and signs agent digests server-side via
 * `AgenticWalletManager.signDigest` (permission-gated, never the owner's
 * key). Every sign needs a single-use HMAC authorization minted here; a
 * service that is down, or an authorization that fails, fails the payment
 * closed — there is no fallback to an in-process key store anywhere.
 * It never broadcasts directly: settlement goes through the HTTP
 * facilitator, which submits the sponsored transaction on Testnet.
 * Owner pairing/identity reads (`getAccountInfo`, registry `agent_of`,
 * `verifyAgent()`) are read-only.
 *
 * Env:
 *   AGENTTRUST_PAIRING_HOST      default 127.0.0.1   (never expose publicly)
 *   AGENTTRUST_PAIRING_PORT      default 4518
 *   AGENTTRUST_PAIRING_NETWORK   default ccd:4221332d34e1694168c2a0c0b3fd0f27
 *   AGENTTRUST_PAIRING_AGENT_ID  default 1004
 *   AGENTTRUST_STATE_DB          default <repo>/pairing-permissions.db
 *                                (durable pairing + permission state; the
 *                                server fails to start if it cannot be
 *                                opened — there is no in-memory fallback)
 *   AGENTTRUST_SESSION_TTL       default 3600 (seconds; integer, 60..604800)
 *                                (authenticated wallet sessions, T3; an
 *                                invalid value fails startup)
 *   AGENTTRUST_WALLET_DB         default <repo>/wallets.db
 *   AGENTTRUST_FACILITATOR_URL   REQUIRED (no default) — the real
 *                                facilitator for x402 verify/settle.
 *                                Fail-closed (see
 *                                src/x402/facilitatorConfig.ts): a
 *                                missing URL refuses startup; a malformed
 *                                URL refuses startup; port 8787 (the
 *                                production facilitator) is usable ONLY
 *                                when AGENTTRUST_ENV is explicitly
 *                                'local' or 'production'. Staging must
 *                                name its own facilitator, e.g.
 *                                http://127.0.0.1:8788, with
 *                                AGENTTRUST_ENV=staging. The server
 *                                still starts when the facilitator is
 *                                down — payments fail closed at the
 *                                facilitator call — but the URL itself
 *                                must always be named explicitly.
 *   AGENTTRUST_ENV               optional: 'local' | 'staging' |
 *                                'production' (case-insensitive).
 *                                Declares the deployment environment.
 *                                Required in practice when the
 *                                facilitator URL uses port 8787: only an
 *                                explicit 'local' or 'production' may
 *                                use the production facilitator port.
 *                                An invalid value refuses startup.
 *   AGENT_SIGNING_SECRET         REQUIRED (64+ hex chars) — shared HMAC
 *                                secret for sign authorizations. The server
 *                                refuses to start without it: there is no
 *                                fallback key store. Never log or commit it.
 *   AGENTTRUST_SIGNING_SOCKET    default <stateDir>/agent-signing.sock
 *                                (Unix socket of the agent signing service;
 *                                when a service is already listening there
 *                                and answers the startup probe, it is reused
 *                                instead of spawning a second one)
 *   AGENTTRUST_SIGNING_ALLOWED_UID
 *                                default process.getuid() — the UID the
 *                                signing service accepts as a peer. Must be
 *                                a positive integer; uid 0 is refused by
 *                                design, so the server must run as a
 *                                non-root user.
 *   AGENTTRUST_NODE_HOST         default grpc.testnet.concordium.com
 *   AGENTTRUST_NODE_PORT         default 20000
 *   AGENTTRUST_REGISTRY_URL      default https://agent-registry-mcp.concordium.com/mcp
 *
 * Run: npx tsx scripts/pairing-server.mts
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join, normalize } from 'node:path';
import { TESTNET } from '../src/core/types.js';
import { TESTNET_GENESIS_HASH, WalletSession } from '../src/pairing/walletSession.js';
import { createAgentIdentityVerifier } from '../src/pairing/agentTrust.js';
import { createPersistentStores, createWalletVerificationHook, SESSION_TTL_ENV } from '../src/pairing/persistentStores.js';
import { AgenticWalletManager } from '../src/pairing/agenticWallet.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { agentKeyStoreDir } from '../src/pairing/walletSigner.js';
import { ensureAgentSigningService, type AgentSigningServiceHandle } from '../src/pairing/agentSigningService.js';
import { WalletSkills } from '../src/pairing/walletSkills.js';
import { createWalletPaymentExecutor } from '../src/pairing/walletPaymentPipeline.js';
import { createHttpFacilitator } from '../src/payments/x402Sdk.js';
import { resolveFacilitatorConfigFromEnv } from '../src/x402/facilitatorConfig.js';
import {
  createFacilitatorLivenessTracker,
  type FacilitatorLivenessTracker,
} from '../src/x402/facilitatorLiveness.js';
import { ProvisioningStore, provisioningDbPath } from '../src/pairing/agentProvisioning.js';
import { RecoveryIncidentStore } from '../src/pairing/recoveryModel.js';
import { PROVIDER_PAY_TO } from '../src/core/walletRoles.js';
import { AGENT_TOKEN_1004, AGENT_TOKEN_1500, resolveRoleBinding } from '../services/facilitator/src/identity/roleBinding.js';
import { agentWalletsPort, createAgentPaymentPayloadFactory, createGrpcNonceProvider } from '../src/x402/agentSenderSigning.js';
import { buildPaymentRequirements, buildPaymentRequired, preflightPaymentPayload } from '../src/payments/x402.js';
import { createX402Provider } from '../src/x402/provider.js';
import type { ChainVerifier } from '../src/x402/provider.js';
import { ConcordiumChainVerifier } from '../src/x402/concordiumChainVerifier.js';
import { isLoopbackHost, resolveMockAllowed } from '../src/x402/mockModeGuard.js';
import { AgentWalletX402Client } from '../src/pairing/walletX402Client.js';
import { createProviderPaymentExecutor } from '../src/pairing/walletX402Client.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import { GrpcAccountInfoProvider } from '../services/facilitator/src/grpcAccountInfoProvider.js';
import { AgentRegistryMcp } from '../src/registry/mcpClient.js';

const HOST = process.env.AGENTTRUST_PAIRING_HOST ?? '127.0.0.1';
const PORT = Number(process.env.AGENTTRUST_PAIRING_PORT ?? 4518);
const NETWORK = process.env.AGENTTRUST_PAIRING_NETWORK ?? TESTNET.caip2;
const DEFAULT_AGENT_ID = process.env.AGENTTRUST_PAIRING_AGENT_ID ?? '1004';
const NODE_HOST_RAW = process.env.AGENTTRUST_NODE_HOST ?? TESTNET.grpcHost;
// `TESTNET.grpcHost` carries a scheme for URL display; the gRPC client wants a bare host.
const NODE_HOST = NODE_HOST_RAW.replace(/^https?:\/\//, '');
const NODE_PORT = Number(process.env.AGENTTRUST_NODE_PORT ?? TESTNET.grpcPort);
const REGISTRY_URL = process.env.AGENTTRUST_REGISTRY_URL ?? TESTNET.mcpUrl;

const STATIC_ROOT = new URL('../signing-site/', import.meta.url).pathname;
// Built website (web/dist/) served for local development only (T5). The
// pairing server binds to loopback and has no CORS, so a page hosted
// elsewhere cannot call its API; serving the built site at /website/ makes
// the page same-origin with the API. This is not a public deployment: the
// server still binds 127.0.0.1 and the site is only reachable locally.
const WEB_DIST = new URL('../web/dist/', import.meta.url).pathname;
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

/** Serve the pairing page. Returns true when it answered the request. */
function serveStatic(req: IncomingMessage, res: ServerResponse): boolean {
  if (req.method !== 'GET') return false;
  const urlPath = (req.url ?? '/').split('?')[0]!;
  if (urlPath.startsWith('/api/')) return false;
  if (urlPath === '/website' || urlPath.startsWith('/website/')) {
    const rel = normalize(
      urlPath === '/website' || urlPath === '/website/' ? 'index.html' : urlPath.replace(/^\/website\/?/, ''),
    );
    const file = join(WEB_DIST, rel);
    if (!file.startsWith(WEB_DIST) || !existsSync(file)) return false;
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
    return true;
  }
  const rel = normalize(urlPath === '/' ? 'pair.html' : urlPath.replace(/^\/+/, ''));
  const file = join(STATIC_ROOT, rel);
  if (!file.startsWith(STATIC_ROOT) || !existsSync(file)) return false;
  res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
  res.end(readFileSync(file));
  return true;
}

/** State stores opened by the launcher; closed on startup failure. */
const stateClosables: Array<() => void> = [];
/** Signing service child spawned by the launcher; stopped on shutdown / startup failure. */
let signingHandle: AgentSigningServiceHandle | null = null;
/** Facilitator liveness tracker; stopped on shutdown / startup failure. */
let facilitatorLiveness: FacilitatorLivenessTracker | null = null;

async function main(): Promise<void> {
  // D2 (option C): the owner primary account is explicit deployment
  // configuration — the launcher refuses to start without it. There is
  // no fallback to any constant, corrected or otherwise: a deployment
  // that cannot name its owner must not boot. The configured owner must
  // also be bindable in the Path S role table (1004/1500) — otherwise
  // the pairing grantor check and Path S would disagree about who the
  // owner is, and no owner action would be possible (R-H04).
  const ownerPrimaryAccount = process.env.AGENTTRUST_OWNER_PRIMARY_ACCOUNT;
  if (ownerPrimaryAccount === undefined || ownerPrimaryAccount.trim() === '') {
    throw new Error(
      'AGENTTRUST_OWNER_PRIMARY_ACCOUNT is not set: the pairing server refuses to start without an explicit owner primary account (D2).',
    );
  }
  const ownerBindable =
    resolveRoleBinding(ownerPrimaryAccount, AGENT_TOKEN_1004, 'token-owner').ok ||
    resolveRoleBinding(ownerPrimaryAccount, AGENT_TOKEN_1004, 'operator').ok ||
    resolveRoleBinding(ownerPrimaryAccount, AGENT_TOKEN_1500, 'token-owner').ok ||
    resolveRoleBinding(ownerPrimaryAccount, AGENT_TOKEN_1500, 'operator').ok;
  if (!ownerBindable) {
    throw new Error(
      `AGENTTRUST_OWNER_PRIMARY_ACCOUNT=${ownerPrimaryAccount} is not bindable in the identity role table (1004/1500): the pairing grantor and Path S would disagree about the owner (D2).`,
    );
  }
  // Durable pairing + permission state (T2.1) and sessions (T3). The factory
  // throws when the database cannot be opened or migrated, or when the
  // session TTL is invalid — startup aborts, there is no in-memory fallback
  // — and it opens the database before any network call.
  // Wallet manager binding (Workstream A): the persistent permission manager
  // is constructed below, before the wallet manager exists (the manager
  // needs the factory's `permissions` + pairing store). The `verifyWallet`
  // hook therefore reads the binding through a closure at grant time, after
  // startup completes; a still-null manager fails closed inside the hook
  // (`wallet_verification_unavailable`) instead of granting blind.
  let walletManager: AgenticWalletManager | null = null;
  const sessionTtlRaw = process.env[SESSION_TTL_ENV];
  const { stateDbPath, store, permissions, sessions, ownerAuthorizations, sessionTtlSeconds, close: closeState } =
    createPersistentStores(join(STATIC_ROOT, '..'), {
      sessionTtlSeconds: sessionTtlRaw === undefined || sessionTtlRaw.trim() === '' ? undefined : Number(sessionTtlRaw),
      verifyWallet: createWalletVerificationHook(() => walletManager),
    });
  stateClosables.push(closeState);
  // Facilitator configuration (fail-closed, src/x402/facilitatorConfig.ts):
  // the URL is required and must never silently default to the production
  // facilitator (127.0.0.1:8787). Resolved here — after the state DB opens
  // (so a bad state DB still fails first, with its own error) and before
  // the signing service spawns or any facilitator I/O happens.
  const { environment: facilitatorEnv, url: FACILITATOR_URL } = resolveFacilitatorConfigFromEnv(process.env);
  console.log(`facilitator: environment=${facilitatorEnv ?? 'undeclared'} url=${FACILITATOR_URL}`);
  // Durable A2A task store on the SAME state DB file the A2A server writes
  // to, so the pairing server's mounted /api/a2a/tasks reads the same
  // records (and survives a restart of either process). Read-only from
  // this process: the pairing server never creates or settles tasks.
  const a2aTaskStore = new A2ATaskStore({ path: stateDbPath });
  stateClosables.push(() => {
    try {
      a2aTaskStore.close();
    } catch {
      /* already closed */
    }
  });
  // Durable provisioning-attempt store (Workstream B): the provisioning
  // attempts live in the state directory next to the state DB
  // (`<stateDir>/provisioning.db` — the same file the deploy script
  // uses for its `--state-dir`), so a prepared / submitted / unknown
  // attempt survives a restart of this launcher and the website reads
  // the same durable state the deploy script wrote. The constructor
  // throws when the database cannot be opened — startup aborts, there
  // is no in-memory fallback. The manager joins the wallet record with
  // the attempt from this store in `getProvisioningState()`. Opened
  // here, before the signing service spawns, so a bad provisioning
  // database fails startup before any child process starts.
  const provisioningStore = new ProvisioningStore({ path: provisioningDbPath(dirname(stateDbPath)) });
  stateClosables.push(() => {
    try {
      provisioningStore.close();
    } catch {
      /* already closed */
    }
  });
  const session = new WalletSession();
  // Agent signing service (out-of-process): the pairing server process
  // NEVER holds agent private keys. Keys live in the signing service child
  // process, in the same key root the file store used before
  // (`<stateDir>/agent-keys`, 0o700 dir, 0o600 key files), so existing
  // keys keep working. Every signing operation goes through the service's
  // Unix socket with a single-use HMAC authorization. There is no fallback
  // to an in-process key store anywhere on this path: a missing secret, a
  // service that cannot start, or a failed startup probe aborts startup
  // here, before the HTTP server listens. A service already listening on
  // the socket and answering the probe is reused instead of spawning a
  // second one (start it separately with:
  //   AGENT_SIGNING_SECRET=<64+ hex> npx tsx scripts/agent-signing-service.mts <socket> ccd:4221332d34e1694168c2a0c0b3fd0f27 <allowed-uid> <stateDir>/agent-keys
  // ).
  const signingSecret = process.env.AGENT_SIGNING_SECRET;
  const signingSocket = process.env.AGENTTRUST_SIGNING_SOCKET ?? join(dirname(stateDbPath), 'agent-signing.sock');
  const signingAllowedUidRaw = process.env.AGENTTRUST_SIGNING_ALLOWED_UID;
  const signingAllowedUid =
    signingAllowedUidRaw === undefined || signingAllowedUidRaw.trim() === ''
      ? (process.getuid?.() ?? 0)
      : Number(signingAllowedUidRaw);
  const signing = await ensureAgentSigningService({
    socketPath: signingSocket,
    network: NETWORK,
    allowedUid: signingAllowedUid,
    keyRoot: agentKeyStoreDir(dirname(stateDbPath)),
    authorizationSecret: signingSecret ?? '',
  });
  signingHandle = signing;
  console.log(`signing-service: ${signing.spawned ? 'spawned' : 'reusing running service'} at ${signingSocket}`);
  // Real facilitator (HTTP) for x402 verify/settle. No mock: a payment that
  // reaches the facilitator is a real Testnet settlement (sponsored by the
  // facilitator's fee payer). The server still starts when the facilitator
  // is down — payments fail closed at the facilitator call — but the
  // reachability probe below makes that visible at startup instead of
  // silently serving a payment path that cannot settle.
  //
  // Sponsor-readiness evidence (Workstream F): the wallet manager's
  // sponsor condition needs a synchronous provider that answers 'ready'
  // only from fresh facilitator-liveness evidence. The tracker holds the
  // last probe outcome in a cell; the startup probe below seeds it and
  // the interval refreshes it (30s probe, 90s freshness window), so a
  // facilitator that dies after startup stops counting as ready instead
  // of staying ready forever. The payment pipeline's own live
  // facilitator verify/settle still runs at payment time and is not
  // replaced by this signal.
  const facilitator = createHttpFacilitator({ url: FACILITATOR_URL });
  facilitatorLiveness = createFacilitatorLivenessTracker(facilitator);

  const walletStore = new WalletStore({ path: process.env.AGENTTRUST_WALLET_DB ?? join(STATIC_ROOT, '..', 'wallets.db') });
  walletManager = new AgenticWalletManager({
    store: walletStore,
    keyStore: signing.client,
    permissions,
    pairingStore: store,
    provisioningStore,
    sponsorReadiness: facilitatorLiveness.provider,
    // Durable compromise-incident store (Workstream D): the incident log
    // lives in the state directory next to the state DB, so an incident
    // opened before a restart is still visible after it. Without this
    // the manager defaults to a process-local memory store and an open
    // incident would be silently lost on restart.
    incidentStore: new RecoveryIncidentStore({ filePath: join(dirname(stateDbPath), 'recovery-incidents.jsonl') }),
  });
  // The hook above is live from here: `walletManager` is assigned, so the
  // `verifyWallet` closure the permission manager captured at startup now
  // resolves to the real manager. Startup log line for the wiring (the
  // launcher-subprocess test asserts on it).
  console.log('permissions: verifyWallet wired to the wallet manager (grants refuse unverified wallets)');

  const livenessState = await facilitatorLiveness.probe();
  if (livenessState === 'ready') {
    const kinds = facilitatorLiveness.state().kinds;
    console.log(`facilitator: reachable at ${FACILITATOR_URL} (${kinds ?? '?'} kind(s))`);
  } else {
    console.warn(
      `facilitator: UNREACHABLE at ${FACILITATOR_URL} — payments will fail closed until it is up (set AGENTTRUST_FACILITATOR_URL). ${facilitatorLiveness.state().error ?? ''}`,
    );
  }
  // Periodic refresh of the liveness evidence (unref'd: never holds the process open).
  facilitatorLiveness.start();

  // Real agent payment factory: builds + signs the V1 sponsored transaction
  // with the agent wallet's own key and the nonce from the Testnet node.
  // No structural/placeholder payload anywhere on this path.
  const agentPaymentFactory = createAgentPaymentPayloadFactory({
    wallets: agentWalletsPort(walletManager),
    getNextNonce: createGrpcNonceProvider({ host: NODE_HOST, port: NODE_PORT, network: NETWORK }),
  });
  const skills = new WalletSkills({
    wallets: walletManager,
    permissions,
    payments: createWalletPaymentExecutor({
      permissions,
      facilitator,
      createPaymentPayload: agentPaymentFactory,
    }),
  });

  // Real Testnet chain verifier. The provider never releases content unless
  // the on-chain read confirms a finalized, matching transaction. The
  // `unavailable` mock is retained only behind an explicit env flag for tests,
  // and it is guarded exactly like the mock facilitator mode
  // (`src/x402/mockModeGuard.ts`): an explicit opt-in, never in production,
  // loopback bind host only. The mock is fail-closed — it returns ONLY
  // `{status:'unavailable'}`, so it can never fake a successful payment.
  const useMockChain = process.env.AGENTTRUST_X402_MOCK_CHAIN === '1';
  if (useMockChain) {
    if (!resolveMockAllowed(process.env.AGENTTRUST_X402_ALLOW_MOCK)) {
      throw new Error(
        'AGENTTRUST_X402_MOCK_CHAIN=1 requires AGENTTRUST_X402_ALLOW_MOCK=1. ' +
          'The mock chain verifier is testing-only: it answers every on-chain read ' +
          'with {status:\'unavailable\'} and paid requests can never unlock. ' +
          'Set AGENTTRUST_X402_ALLOW_MOCK=1 explicitly to allow it.',
      );
    }
    if (process.env.NODE_ENV?.trim().toLowerCase() === 'production') {
      throw new Error(
        'AGENTTRUST_X402_MOCK_CHAIN=1 is never allowed when NODE_ENV=production. ' +
          'The mock chain verifier is testing-only and must never run in production, even with AGENTTRUST_X402_ALLOW_MOCK=1.',
      );
    }
    if (!isLoopbackHost(HOST)) {
      throw new Error(
        'AGENTTRUST_X402_MOCK_CHAIN=1 requires a loopback host: ' +
          'AGENTTRUST_PAIRING_HOST must be 127.0.0.1, ::1, or localhost ' +
          `(got ${JSON.stringify(HOST)}). ` +
          'The mock chain verifier must never bind to a non-loopback address.',
      );
    }
  }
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
      createPaymentPayload: agentPaymentFactory,
    }),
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
      config: {
        network: NETWORK, defaultAgentId: DEFAULT_AGENT_ID, host: HOST, port: PORT,
        genesisHash: TESTNET_GENESIS_HASH,
        providerAccount: PROVIDER_PAY_TO,
        // Validated at startup above (D2): the env var is required and the
        // account must be bindable in the identity role table. Never fall
        // back to a constant here.
        ownerPrimaryAccount,
      },
      getAccountInfo: (address) => accountProvider.getAccountInfo(address, NETWORK),
      verifyAgentIdentity,
      permissions,
      sessions,
      walletManager,
      ownerAuthorizations,
      skills,
      x402: { provider: x402Provider, client: x402Client },
      a2aTasks: a2aTaskStore,
    },
    { staticHandler: serveStatic },
  );

  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(PORT, HOST, () => resolve()));

  console.log(`AgentTrust pairing server on http://${HOST}:${PORT}`);
  console.log(`  network=${NETWORK}  default agent=${DEFAULT_AGENT_ID}`);
  console.log(`  state db=${stateDbPath}`);
  console.log(`  session ttl=${sessionTtlSeconds}s`);
  console.log(`  node=${NODE_HOST}:${NODE_PORT}  registry=${REGISTRY_URL}`);
  console.log('  Ctrl-C to stop.');

  const shutdown = (): void => {
    // server.close waits for active connections to drain, so the database is
    // not closed while a request is still using it. The signing service
    // child (if this server spawned it) is stopped before exit, so no
    // orphan holds the socket; a reused service is left running.
    // Stopping the liveness interval does not clear its last snapshot, so
    // in-flight requests draining here still read the fresh evidence.
    facilitatorLiveness?.stop();
    server.close(() => {
      closeState();
      try {
        a2aTaskStore.close();
      } catch {
        /* already closed */
      }
      try {
        provisioningStore.close();
      } catch {
        /* already closed */
      }
      signingHandle
        ?.stop()
        .catch(() => {
          /* best effort on shutdown */
        })
        .finally(() => process.exit(0));
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch(async (e) => {
  for (const close of stateClosables.splice(0)) {
    try {
      close();
    } catch {
      /* ignore: startup already failed */
    }
  }
  facilitatorLiveness?.stop();
  if (signingHandle) {
    try {
      await signingHandle.stop();
    } catch {
      /* ignore: startup already failed */
    }
  }
  console.error('pairing server failed to start:', e instanceof Error ? e.message : e);
  process.exit(1);
});
