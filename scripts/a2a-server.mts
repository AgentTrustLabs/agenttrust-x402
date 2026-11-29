/**
 * Standalone AgentTrust A2A server (wiring layer).
 *
 * Serves ONE provider agent (default agent 1004) over plain HTTP on
 * loopback:
 *
 *   GET  /a2a/agents/<id>/.well-known/agent-card.json  — the A2A AgentCard (v1.0)
 *   POST /a2a/agents/<id>/jsonrpc                     — JSON-RPC 2.0 (SendMessage,
 *     SendStreamingMessage, GetTask, ListTasks, CancelTask, SubscribeToTask)
 *   GET  /api/a2a/tasks                               — durable task records
 *   GET  /api/a2a/tasks/:id                           — one task + payment evidence
 *
 * The CIS-8004 card (`GET /.well-known/agent-card.json`) is served by the
 * x402 resource server, not here — this server never mounts the root
 * well-known path.
 *
 * Wiring (all reused, nothing re-implemented):
 *   - tasks: the durable SQLite task store (`src/a2a/taskStore.ts`) on the
 *     same state DB file the pairing server uses
 *   - identity: the provider agent's wallet record (`WalletStore`) — the
 *     paid skill's payTo is the wallet's on-chain account; without an
 *     on-chain account the paid skill is not advertised and no payment is
 *     ever demanded
 *   - sponsor: the facilitator's own `/supported` announcement
 *     (`classifyCompatibility`) — the requirement can never name a sponsor
 *     the facilitator does not serve
 *   - settlement verification: the real facilitator over HTTP
 *     (`createHttpFacilitator` → /verify + /settle, idempotent), AND
 *     independent on-chain verification through the real
 *     `ConcordiumChainVerifier` (Testnet node) — a paid skill never
 *     executes on the facilitator's word alone. The verifier is
 *     constructed at startup (no node call); it lazily verifies the node
 *     identity on its first read, and a paid task whose chain evidence
 *     is missing / unavailable / not yet finalized stays INPUT_REQUIRED
 *     (outcome unknown) while evidence that disagrees with the demand
 *     fails the task. Free skills keep working when the node is down.
 *
 * This process never signs, never holds keys, never constructs a
 * transaction, never broadcasts. It verifies settlements through the
 * facilitator AND independently against Concordium Testnet, and executes
 * the (free or paid) text skills.
 *
 * Env / args:
 *   AGENTTRUST_NODE_HOST  default grpc.testnet.concordium.com (Testnet node host)
 *   AGENTTRUST_NODE_PORT  default 20000 (Testnet node port)
 *   --host            default 127.0.0.1 (loopback only; a non-loopback host is refused)
 *   --port            default 4020 (0 = ephemeral; the real port is printed)
 *   --agent-id        default 1004
 *   --owner           default the CIS-8004 token 1004 owner account
 *   --state-db        default $AGENTTRUST_STATE_DB, else <repo>/pairing-permissions.db
 *   --facilitator-url REQUIRED: the facilitator URL (a --facilitator-url
 *                     flag, else $AGENTTRUST_FACILITATOR_URL). There is no
 *                     default. Fail-closed (see
 *                     src/x402/facilitatorConfig.ts): a missing URL refuses
 *                     startup; a malformed URL refuses startup; port 8787
 *                     (the production facilitator) is usable ONLY when
 *                     AGENTTRUST_ENV is explicitly 'local' or 'production'.
 *                     Staging must name its own facilitator, e.g.
 *                     http://127.0.0.1:8788, with AGENTTRUST_ENV=staging.
 *   AGENTTRUST_ENV    optional: 'local' | 'staging' | 'production'
 *                     (case-insensitive). Declares the deployment
 *                     environment (see --facilitator-url).
 *   AGENTTRUST_FACILITATOR_ATTRIBUTION_TOKEN
 *                     optional: plaintext DEDICATED attribution token for
 *                     the facilitator (the token whose SHA-256 is
 *                     FACILITATOR_ATTRIBUTION_TOKEN_SHA256). Sent as a
 *                     Bearer <redacted> ONLY on /settle, and ONLY when the
 *                     settle carries agentId/walletId attribution. Without
 *                     it, payments still settle but stay unattributed.
 *                     Least privilege: this token cannot authorize
 *                     /reconcile, and this server never reads or holds the
 *                     operator token. Never logged; keep it in the server's
 *                     env file (0600) only.
 *   --fee-payer       override the sponsor address (default: read from /supported)
 *   --network         default ccd:4221332d34e1694168c2a0c0b3fd0f27 (Testnet only)
 *
 * A missing/unreachable facilitator does NOT abort startup: free skills
 * keep working, and paid skills are disabled (the server logs why). A
 * paid task is never offered without both a payTo account and a sponsor.
 */

import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WalletStore } from '../src/pairing/walletStore.js';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import { A2AServer } from '../src/a2a/server.js';
import { ConcordiumChainVerifier } from '../src/x402/concordiumChainVerifier.js';
import { TESTNET } from '../src/core/types.js';
import { a2aAgentBasePath, buildAgentTrustAgentCard } from '../src/a2a/agentCard.js';
import { createHttpFacilitator } from '../src/payments/x402Sdk.js';
import { resolveFacilitatorConfig } from '../src/x402/facilitatorConfig.js';
import { classifyCompatibility } from '../src/payments/facilitator.js';
import { CCD_TESTNET_CAIP2 } from '../src/payments/x402.js';
import { AGENTTRUST_OWNER_ACCOUNT } from '../src/discovery/firstProvider.js';
import { A2A_SKILLS, isPaidSkill } from '../src/a2a/skills.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT_STATE_DB = join(REPO_ROOT, 'pairing-permissions.db');
const DEFAULT_WALLET_DB = join(REPO_ROOT, 'wallets.db');
const DEFAULT_PORT = 4020;

function usage(): string {
  return [
    'Usage: node node_modules/tsx/dist/cli.mjs scripts/a2a-server.mts [options]',
    '',
    '  --host <host>            bind host, loopback only (default 127.0.0.1)',
    '  --port <port>            bind port (default 4020; 0 = ephemeral)',
    '  --agent-id <id>          provider agent id (default 1004)',
    '  --owner <address>        provider owner wallet address (default token 1004 owner)',
    '  --state-db <path>        state DB file (default $AGENTTRUST_STATE_DB, else <repo>/pairing-permissions.db)',
    '  --wallet-db <path>       wallet DB file (default $AGENTTRUST_WALLET_DB, else <repo>/wallets.db)',
    '  --facilitator-url <url>  facilitator URL (REQUIRED: a --facilitator-url flag, else $AGENTTRUST_FACILITATOR_URL; no default)',
    '  --fee-payer <address>    override the sponsor address (default: read from facilitator /supported)',
    '  --pay-to <address>     override the paid-skill recipient (default: provider wallet on-chain account)',
    '  --network <caip2>        CAIP-2 network (default Testnet; anything else refuses to start)',
    '  --help                   print this help and exit',
    '',
    'Discovery URL (per-agent base): http://<host>:<port>/a2a/agents/<agent-id>',
    'AgentCard:                  <base>/.well-known/agent-card.json',
    'JSON-RPC:                   <base>/jsonrpc',
    'Task records:               GET /api/a2a/tasks, GET /api/a2a/tasks/:id',
  ].join('\n');
}

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === '--help' || arg === '-h') {
      console.log(usage());
      process.exit(0);
    }
    if (!arg.startsWith('--')) throw new Error(`unexpected argument: ${arg}`);
    const key = arg.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`--${key} requires a value`);
    out[key] = value;
    i++;
  }
  return out;
}

function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost';
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const host = args['host'] ?? '127.0.0.1';
  if (!isLoopbackHost(host)) {
    throw new Error(`a2a server: refusing non-loopback host "${host}" — this server binds loopback only`);
  }
  const portRaw = args['port'] ?? String(DEFAULT_PORT);
  const port = Number(portRaw);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error(`a2a server: invalid --port "${portRaw}"`);
  }
  const agentId = args['agent-id'] ?? '1004';
  const owner = args['owner'] ?? AGENTTRUST_OWNER_ACCOUNT;
  const network = args['network'] ?? CCD_TESTNET_CAIP2;
  if (network !== CCD_TESTNET_CAIP2) {
    throw new Error(`a2a server: network ${network} is not the Testnet CAIP-2 (${CCD_TESTNET_CAIP2}) — Testnet only`);
  }
  const stateDbPath = args['state-db'] ?? process.env.AGENTTRUST_STATE_DB ?? DEFAULT_STATE_DB;
  // Wallet records live in the wallet DB (the pairing server writes them
  // there via AGENTTRUST_WALLET_DB); the state DB's agent_wallets table is
  // empty, so pointing the WalletStore at the state DB can never find a
  // provisioned wallet. Resolve the wallet DB the same way the A2A runner
  // does, and keep the state DB for the task store only.
  const walletDbPath = args['wallet-db'] ?? process.env.AGENTTRUST_WALLET_DB ?? DEFAULT_WALLET_DB;
  // Facilitator configuration (fail-closed, src/x402/facilitatorConfig.ts):
  // the URL is required (a --facilitator-url flag, else
  // $AGENTTRUST_FACILITATOR_URL) and must never silently default to the
  // production facilitator (127.0.0.1:8787). Resolved before any
  // facilitator I/O. A missing/unreachable facilitator still does NOT
  // abort startup — free skills keep working and paid skills are
  // disabled — but the URL itself must always be named explicitly.
  const { environment: facilitatorEnv, url: facilitatorUrl } = resolveFacilitatorConfig({
    environment: process.env.AGENTTRUST_ENV,
    facilitatorUrl: args['facilitator-url'] ?? process.env.AGENTTRUST_FACILITATOR_URL,
  });
  console.log(`a2a server: facilitator environment=${facilitatorEnv ?? 'undeclared'} url=${facilitatorUrl}`);
  const nodeHostRaw = process.env.AGENTTRUST_NODE_HOST ?? TESTNET.grpcHost;
  // `TESTNET.grpcHost` carries a scheme for URL display; the gRPC client wants a bare host.
  const nodeHost = nodeHostRaw.replace(/^https?:\/\//, '');
  const nodePort = Number(process.env.AGENTTRUST_NODE_PORT ?? TESTNET.grpcPort);

  // Provider wallet record: the paid skill's payTo is the wallet's on-chain
  // account. Without one, paid skills are not advertised at all. The wallet
  // record lives in the wallet DB, not the state DB.
  const walletStore = new WalletStore({ path: walletDbPath });
  const providerWallet = walletStore.find(owner, agentId, network);
  // --pay-to override: the service's receiving account (the CIS-8004 token's
  // agent_wallet) is not the provider agent's own dedicated wallet account,
  // so the wallet record alone cannot name it. An explicit --pay-to wins.
  let payTo = providerWallet?.accountAddress ?? null;
  if (args['pay-to']) {
    payTo = args['pay-to'];
    console.log(`a2a server: payTo overridden from --pay-to (${payTo})`);
  }
  if (payTo) {
    console.log(`a2a server: provider wallet ${providerWallet?.walletId} account ${payTo} (status ${providerWallet?.status}, funding ${providerWallet?.fundingStatus})`);
  } else {
    console.log(
      `a2a server: no on-chain account for agent ${agentId} (owner ${owner}) — paid skills DISABLED; free skills still work. ` +
        'Provision the wallet and deploy its credential first (see docs/demo-agent-wallet-e2e.md).',
    );
  }

  // Sponsor address: read from the facilitator's own /supported announcement
  // (never invented). A missing/unreachable facilitator disables paid skills
  // but does not abort startup — free skills keep working.
  //
  // Attribution token: the facilitator trusts agentId/walletId on the settle
  // envelope only from a caller that proves possession of the DEDICATED
  // attribution token (FACILITATOR_ATTRIBUTION_TOKEN_SHA256). Without it
  // this server's attribution is stripped and payments stay unattributed.
  // The token is read from AGENTTRUST_FACILITATOR_ATTRIBUTION_TOKEN
  // (plaintext, never logged) and passed as `attributionToken`; the client
  // sends it ONLY on /settle, and ONLY when attribution is submitted. This
  // server never reads or holds the operator token.
  const facilitatorAttributionToken = process.env.AGENTTRUST_FACILITATOR_ATTRIBUTION_TOKEN;
  const facilitator = createHttpFacilitator({
    url: facilitatorUrl,
    ...(facilitatorAttributionToken ? { attributionToken: facilitatorAttributionToken } : {}),
  });
  let feePayer: string | null = args['fee-payer'] ?? null;
  if (!feePayer) {
    try {
      const supported = await facilitator.getSupported();
      const compat = classifyCompatibility(supported, network);
      if (compat.usable && compat.feePayer) {
        feePayer = compat.feePayer;
        console.log(`a2a server: facilitator ${facilitatorUrl} usable (${compat.reason})`);
      } else {
        console.log(`a2a server: facilitator NOT usable for paid skills (${compat.reason}) — paid skills DISABLED`);
      }
    } catch (e) {
      console.log(`a2a server: facilitator UNREACHABLE at ${facilitatorUrl} — paid skills DISABLED (${(e as Error).message})`);
    }
  } else {
    console.log(`a2a server: feePayer overridden from --fee-payer (${feePayer})`);
  }
  if (payTo && !feePayer) {
    console.log('a2a server: paid skills DISABLED (no sponsor address available)');
  }

  // Bind first (so an ephemeral port resolves), then build the card with the real origin.
  const httpServer = createServer();
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => resolve());
  });
  const addr = httpServer.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : port;
  const origin = `http://${host === '::1' ? '[::1]' : host}:${boundPort}`;
  const basePath = a2aAgentBasePath(agentId);

  const agentCard = buildAgentTrustAgentCard({ agentId, origin, payTo });
  const taskStore = new A2ATaskStore({ path: stateDbPath });
  // Independent chain verification (G1): the real Concordium Testnet
  // verifier. Constructed here (no node call yet — it lazily verifies the
  // node identity on its first read). A paid skill never executes on the
  // facilitator's word alone; without a verifier the server fails paid
  // tasks closed, so this is always wired in the real launcher.
  const chainVerifier = new ConcordiumChainVerifier({
    host: nodeHost,
    port: nodePort,
    network,
    useTls: nodeHostRaw.startsWith('https'),
  });
  const a2a = new A2AServer({
    agentId,
    agentCard,
    basePath,
    taskStore,
    facilitator,
    payTo,
    feePayer,
    network,
    chainVerifier,
  });
  httpServer.on('request', a2a.requestListener);

  const shutdown = (): void => {
    console.log('\na2a server: shutting down…');
    httpServer.close(() => {
      try {
        taskStore.close();
      } catch {
        /* already closed */
      }
      try {
        walletStore.close();
      } catch {
        /* already closed */
      }
      process.exit(0);
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  console.log(`a2a server: listening on ${origin}`);
  console.log(`a2a server: discovery base  ${origin}${basePath}`);
  console.log(`a2a server: agent card     ${origin}${basePath}/.well-known/agent-card.json`);
  console.log(`a2a server: JSON-RPC       ${origin}${basePath}/jsonrpc`);
  console.log(`a2a server: task records   ${origin}/api/a2a/tasks`);
  console.log(`a2a server: state db       ${stateDbPath}`);
  console.log(`a2a server: wallet db      ${walletDbPath}`);
  console.log(`a2a server: facilitator    ${facilitatorUrl}`);
  console.log(`a2a server: chain verifier ${nodeHost}:${nodePort} (${network})`);
  for (const skill of A2A_SKILLS) {
    const advertised = agentCard.skills.some((s) => s.id === skill.id);
    console.log(
      `a2a server: skill ${skill.id} — ${isPaidSkill(skill) ? `paid ${skill.priceMicroCcd} µCCD` : 'free'} — ${advertised ? 'advertised' : 'NOT advertised (no payTo)'}`,
    );
  }
  console.log('a2a server: ready (no signing in this process; paid tasks verify settlements via the facilitator AND independently on chain)');
}

main().catch((e) => {
  console.error(`a2a server: startup failed: ${(e as Error).message}`);
  process.exit(1);
});
