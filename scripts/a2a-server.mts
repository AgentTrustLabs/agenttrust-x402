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
 *     state DB file named explicitly by `--state-db` / `AGENTTRUST_STATE_DB`
 *   - identity: the provider agent's wallet record (`WalletStore`) looked up
 *     by the registry-resolved owner for the token — paid skills are offered
 *     only when a wallet record exists for that resolved owner. A lookup
 *     miss disables paid skills (fail-closed); the lookup is never retried
 *     under a different owner to make paid skills work
 *   - payTo: the paid-skill recipient comes ONLY from explicit configuration
 *     (`--pay-to` / `AGENTTRUST_X402_PAY_TO`). It is never taken from the
 *     provider wallet record — the wallet's on-chain account is the
 *     sending account, not the recipient — and never from a hardcoded
 *     default. Without an explicit payTo, paid skills are disabled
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
 * Explicit configuration — there are no repo-location defaults:
 *   --state-db        REQUIRED: state DB file (--state-db, else
 *                     $AGENTTRUST_STATE_DB). A missing value refuses startup;
 *                     no database is ever created in a repo location.
 *   --wallet-db       REQUIRED: wallet DB file (--wallet-db, else
 *                     $AGENTTRUST_WALLET_DB). A missing value refuses startup.
 *   --facilitator-url REQUIRED: the facilitator URL (a --facilitator-url
 *                     flag, else $AGENTTRUST_FACILITATOR_URL). There is no
 *                     default. Fail-closed (see
 *                     src/x402/facilitatorConfig.ts): a missing URL refuses
 *                     startup; a malformed URL refuses startup; port 8787
 *                     (the production facilitator) is usable ONLY when
 *                     AGENTTRUST_ENV is explicitly 'local' or 'production'.
 *                     Staging must name its own facilitator, e.g.
 *                     http://127.0.0.1:8788, with AGENTTRUST_ENV=staging.
 *   --environment     deployment environment ('local' | 'staging' |
 *                     'production'), else $AGENTTRUST_ENV. Declares the
 *                     environment for the facilitator port gate.
 *   --owner           explicit owner, checked against the registry-
 *                     resolved owner for the token: a mismatch, or an
 *                     unreachable registry, refuses startup. Without it
 *                     the owner is resolved per token from the registry
 *                     (`resolveRegistryOwner`); when the registry cannot be
 *                     reached, $AGENTTRUST_OWNER_PRIMARY_ACCOUNT is used
 *                     with a loud warning; with neither, startup refuses.
 *                     The owner is never a hardcoded address.
 *   --pay-to          explicit paid-skill recipient (--pay-to, else
 *                     $AGENTTRUST_X402_PAY_TO). No default; see payTo above.
 *   --attribution-token
 *                     DEDICATED attribution token for the facilitator
 *                     (--attribution-token, else $AGENTTRUST_ATTRIBUTION_TOKEN,
 *                     else $AGENTTRUST_FACILITATOR_ATTRIBUTION_TOKEN).
 *                     Sent as a Bearer token ONLY on /settle, and ONLY when
 *                     the settle carries agentId/walletId attribution.
 *                     Without it, payments still settle but stay
 *                     unattributed. Never logged.
 *   --task-token <t>  bearer token gating the task API (JSON-RPC task
 *                     methods + GET /api/a2a/tasks*). Else
 *                     $AGENTTRUST_A2A_TASK_TOKEN. When neither is set, a
 *                     random token is generated for this process and the
 *                     task API accepts no client until the server is
 *                     restarted with an explicit token — the generated
 *                     token is never printed in full (only an 8-character
 *                     fingerprint is logged). Operator impact: set the
 *                     same value on the server and on every task client
 *                     (A2AClient `taskToken`, or $AGENTTRUST_A2A_TASK_TOKEN
 *                     for the e2e driver); the AgentCard stays public.
 *                     Never logged in full, never defaulted.
 *   AGENTTRUST_NODE_HOST  default grpc.testnet.concordium.com (Testnet node host)
 *   AGENTTRUST_NODE_PORT  default 20000 (Testnet node port)
 *   --host            default 127.0.0.1 (loopback only; a non-loopback host is refused)
 *   --port            default 4020 (0 = ephemeral; the real port is printed)
 *   --agent-id        required (no default)
 *   --fee-payer       override the sponsor address (default: read from /supported)
 *   --network         default ccd:4221332d34e1694168c2a0c0b3fd0f27 (Testnet only)
 *
 * A missing/unreachable facilitator does NOT abort startup: free skills
 * keep working, and paid skills are disabled (the server logs why). A
 * paid task is never offered without a wallet record for the resolved
 * owner, an explicit payTo, and a sponsor.
 */

import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { WalletStore } from '../src/pairing/walletStore.js';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import { A2AServer } from '../src/a2a/server.js';
import { ConcordiumChainVerifier } from '../src/x402/concordiumChainVerifier.js';
import { TESTNET } from '../src/core/types.js';
import { a2aAgentBasePath, buildAgentTrustAgentCard } from '../src/a2a/agentCard.js';
import { createFacilitatorLivenessTrackerFromConfig } from '../src/x402/facilitatorLiveness.js';
import { classifyCompatibility } from '../src/payments/facilitator.js';
import { CCD_TESTNET_CAIP2, isConcordiumAccount } from '../src/payments/x402.js';
import { resolveRegistryOwner } from '../src/pairing/agentTrust.js';
import { AgentRegistryMcp } from '../src/registry/mcpClient.js';
import { A2A_SKILLS, isPaidSkill } from '../src/a2a/skills.js';
import { assertAgreedPayTo } from '../src/core/walletRoles.js';

const DEFAULT_PORT = 4020;

function usage(): string {
  return [
    'Usage: node node_modules/tsx/dist/cli.mjs scripts/a2a-server.mts [options]',
    '',
    '  --host <host>            bind host, loopback only (default 127.0.0.1)',
    '  --port <port>            bind port (default 4020; 0 = ephemeral)',
    '  --agent-id <id>          provider agent id (required)',
    '  --owner <address>        provider owner wallet address (verified against the registry owner)',
    '  --state-db <path>        state DB file (REQUIRED: --state-db, else $AGENTTRUST_STATE_DB; no default)',
    '  --wallet-db <path>       wallet DB file (REQUIRED: --wallet-db, else $AGENTTRUST_WALLET_DB; no default)',
    '  --facilitator-url <url>  facilitator URL (REQUIRED: --facilitator-url, else $AGENTTRUST_FACILITATOR_URL; no default)',
    '  --environment <env>      deployment environment (local|staging|production; else $AGENTTRUST_ENV)',
    '  --attribution-token <t>  dedicated facilitator attribution token (else $AGENTTRUST_ATTRIBUTION_TOKEN)',
    '  --task-token <t>         bearer token gating the task API (else $AGENTTRUST_A2A_TASK_TOKEN; generated per process when unset)',
    '  --fee-payer <address>    override the sponsor address (default: read from facilitator /supported)',
    '  --pay-to <address>       explicit paid-skill recipient (else $AGENTTRUST_X402_PAY_TO; no default)',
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

/**
 * Resolve a required database path from its flag / environment variable.
 * Refuses startup when neither names a path: this launcher never creates
 * a database in a repo location by default.
 */
function requireDbPath(flagValue: string | undefined, envValue: string | undefined, flag: string, envVar: string): string {
  const path = (flagValue ?? envValue ?? '').trim();
  if (path === '') {
    throw new Error(
      `a2a server: ${flag} is required (or ${envVar}); refusing to start without an explicit database path — ` +
        'no database is ever created in a repo location by default.',
    );
  }
  return path;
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
  // Required, no default agent: an unset --agent-id refuses
  // startup rather than silently serving as agent 1004.
  const agentId = args['agent-id'];
  if (typeof agentId !== 'string' || agentId.trim() === '') {
    throw new Error('a2a server: --agent-id is required (no default agent)');
  }
  const network = args['network'] ?? CCD_TESTNET_CAIP2;
  if (network !== CCD_TESTNET_CAIP2) {
    throw new Error(`a2a server: network ${network} is not the Testnet CAIP-2 (${CCD_TESTNET_CAIP2}) — Testnet only`);
  }

  // Database paths are explicit-only: a missing --state-db/--wallet-db
  // (and missing $AGENTTRUST_STATE_DB/$AGENTTRUST_WALLET_DB) refuses
  // startup instead of creating an empty database in a repo location.
  const stateDbPath = requireDbPath(args['state-db'], process.env.AGENTTRUST_STATE_DB, '--state-db', 'AGENTTRUST_STATE_DB');
  const walletDbPath = requireDbPath(args['wallet-db'], process.env.AGENTTRUST_WALLET_DB, '--wallet-db', 'AGENTTRUST_WALLET_DB');
  if (!existsSync(stateDbPath)) {
    console.error(
      `WARNING: the configured state database did not exist and will be created empty (${stateDbPath}). ` +
        'If this path was meant to hold live state, stop the server and check AGENTTRUST_STATE_DB before serving anything.',
    );
  }
  if (!existsSync(walletDbPath)) {
    console.error(
      `WARNING: the configured wallet database did not exist and will be created empty (${walletDbPath}). ` +
        'If this path was meant to hold live wallets, stop the server and check AGENTTRUST_WALLET_DB before provisioning or paying anything.',
    );
  }

  // Facilitator configuration + liveness (fail-closed, resolved through
  // src/x402/facilitatorConfig.ts by the liveness factory in
  // src/x402/facilitatorLiveness.ts): the URL is required (a
  // --facilitator-url flag, else $AGENTTRUST_FACILITATOR_URL) and must
  // never silently default to the production facilitator
  // (127.0.0.1:8787). The factory resolves the configuration and builds
  // the HTTP facilitator from the resolved URL only; a misconfiguration
  // refuses startup here, before any facilitator I/O and before the
  // tracker exists. A missing/unreachable facilitator still does NOT
  // abort startup — free skills keep working and paid skills are
  // disabled — but the URL itself must always be named explicitly.
  //
  // Attribution token: the facilitator trusts agentId/walletId on the settle
  // envelope only from a caller that proves possession of the DEDICATED
  // attribution token. Without it this server's attribution is stripped and
  // payments stay unattributed. The token is read from --attribution-token,
  // else AGENTTRUST_ATTRIBUTION_TOKEN, else
  // AGENTTRUST_FACILITATOR_ATTRIBUTION_TOKEN (plaintext, never logged) and
  // passed as `attributionToken`; the client sends it ONLY on /settle, and
  // ONLY when attribution is submitted. This server never reads or holds
  // the operator token.
  const facilitatorAttributionToken =
    args['attribution-token'] ?? process.env.AGENTTRUST_ATTRIBUTION_TOKEN ?? process.env.AGENTTRUST_FACILITATOR_ATTRIBUTION_TOKEN;
  // The settle bearer gates the facilitator's POST /verify and /settle. It is
  // forwarded only to those two routes by the HTTP client and never logged.
  const facilitatorSettleToken = (process.env.AGENTTRUST_FACILITATOR_SETTLE_TOKEN ?? '').trim() || undefined;
  const {
    config: { environment: facilitatorEnv, url: facilitatorUrl },
    facilitator,
    tracker: facilitatorLiveness,
  } = createFacilitatorLivenessTrackerFromConfig(
    {
      environment: args['environment'] ?? process.env.AGENTTRUST_ENV,
      facilitatorUrl: args['facilitator-url'] ?? process.env.AGENTTRUST_FACILITATOR_URL,
    },
    undefined,
    { ...(facilitatorAttributionToken ? { attributionToken: facilitatorAttributionToken } : {}), ...(facilitatorSettleToken ? { settleToken: facilitatorSettleToken } : {}) },
  );
  console.log(`a2a server: facilitator environment=${facilitatorEnv ?? 'undeclared'} url=${facilitatorUrl}`);
  // A configured settle bearer must be ACCEPTED before serving: /supported is
  // unauthenticated, so only POST /verify proves it. A rejected token stops
  // startup instead of failing the first paid task. The token is never logged.
  if (facilitatorAttributionToken === undefined && process.env.AGENTTRUST_FACILITATOR_SETTLE_TOKEN) {
    const { verifySettleTokenAccepted } = await import('../src/x402/settleToken.js');
    const tokenCheck = await verifySettleTokenAccepted({
      url: facilitatorUrl,
      token: process.env.AGENTTRUST_FACILITATOR_SETTLE_TOKEN,
      timeoutMs: 10_000,
    });
    if (!tokenCheck.ok) {
      console.error(`a2a server: FATAL ${tokenCheck.reason}`);
      process.exit(1);
    }
    console.log(`a2a server: facilitator settle token ${tokenCheck.reason}`);
  }
  const nodeHostRaw = process.env.AGENTTRUST_NODE_HOST ?? TESTNET.grpcHost;
  // `TESTNET.grpcHost` carries a scheme for URL display; the gRPC client wants a bare host.
  const nodeHost = nodeHostRaw.replace(/^https?:\/\//, '');
  const nodePort = Number(process.env.AGENTTRUST_NODE_PORT ?? TESTNET.grpcPort);

  // Provider owner: resolved per token from the registry, never a
  // hardcoded address. `--owner` names the expected owner and is
  // checked against the registry-resolved owner for the token with
  // exact byte equality (Concordium addresses are case-sensitive
  // base58 — a case-variant is a different account, so no case folding
  // here): a mismatch refuses startup, and an unreachable registry
  // with `--owner` refuses startup too — there is no silent fallback
  // to a configured value when an explicit owner was given. Without
  // `--owner` the registry value is used; when the registry cannot be
  // reached, an explicitly configured owner is used instead with a
  // loud warning (same fallback as the pairing server); with neither,
  // startup refuses.
  const registryUrl = process.env.AGENTTRUST_REGISTRY_URL ?? TESTNET.mcpUrl;
  const registry = new AgentRegistryMcp(registryUrl, network === TESTNET.caip2 ? 'testnet' : 'mainnet');
  const discoverAgent: Parameters<typeof resolveRegistryOwner>[0] = async (_network: string, tokenId: number) => {
    const record = await registry.callToolRaw<Record<string, unknown>>('agent_of', { token_id: tokenId });
    return { agents: [record] };
  };
  const ownerResolution = await resolveRegistryOwner(discoverAgent, agentId, network);
  let owner: string;
  let ownerSource: string;
  if (args['owner']) {
    if (!ownerResolution.ok) {
      throw new Error(
        `a2a server: refusing to start: cannot verify --owner for agent ${agentId} against the registry (${ownerResolution.reason}) — ` +
          'the registry must be reachable to confirm the owner.',
      );
    }
    if (args['owner'] !== ownerResolution.ownerAccount) {
      throw new Error(
        `a2a server: refusing to start: --owner ${args['owner']} does not match the registry owner ${ownerResolution.ownerAccount} for agent ${agentId}.`,
      );
    }
    owner = args['owner'];
    ownerSource = '--owner';
  } else {
    const envOwner = (process.env.AGENTTRUST_OWNER_PRIMARY_ACCOUNT ?? '').trim();
    if (ownerResolution.ok) {
      owner = ownerResolution.ownerAccount;
      ownerSource = 'registry';
    } else if (envOwner !== '') {
      owner = envOwner;
      ownerSource = 'operator-configured';
      console.error(
        'WARNING: the registry owner for agent '
        + `${agentId} could not be resolved (${ownerResolution.reason}); using the operator-configured `
        + `AGENTTRUST_OWNER_PRIMARY_ACCOUNT (${owner}) instead. This value is NOT registry-verified — `
        + 'check it against the registry record before granting anything.',
      );
    } else {
      throw new Error(
        `a2a server: refusing to start: cannot resolve the registry owner for agent ${agentId} (${ownerResolution.reason}) — ` +
          'pass --owner or set AGENTTRUST_OWNER_PRIMARY_ACCOUNT.',
      );
    }
  }
  console.log(`a2a server: owner ${owner} (${ownerSource})`);

  // Provider wallet record: paid skills are offered only when a wallet
  // record exists for the RESOLVED owner. A lookup miss disables paid
  // skills (fail-closed) — the lookup is never retried under a different
  // owner, and the wallet record's on-chain account is never used as the
  // payment recipient (it is the sending account).
  const walletStore = new WalletStore({ path: walletDbPath });
  const providerWallet = walletStore.find(owner, agentId, network);

  // payTo: explicit configuration only (--pay-to, else
  // $AGENTTRUST_X402_PAY_TO). No default, no hardcoded address, never the
  // wallet record's account. Effective only while a wallet record exists
  // for the resolved owner (see above).
  const configuredPayTo = (args['pay-to'] ?? process.env.AGENTTRUST_X402_PAY_TO ?? '').trim();
  let payTo: string | null = null;
  if (!providerWallet) {
    console.log(
      `a2a server: no wallet record for agent ${agentId} under owner ${owner} — paid skills DISABLED (fail-closed); free skills still work. ` +
        'Provision the wallet for the registry-resolved owner first.',
    );
  } else if (configuredPayTo === '') {
    console.log(
      `a2a server: provider wallet ${providerWallet.walletId} found (status ${providerWallet.status}, funding ${providerWallet.fundingStatus}) ` +
        'but no payTo is configured (--pay-to / AGENTTRUST_X402_PAY_TO) — paid skills DISABLED; free skills still work.',
    );
  } else {
    assertAgreedPayTo(configuredPayTo);
    payTo = configuredPayTo;
    console.log(
      `a2a server: provider wallet ${providerWallet.walletId} (status ${providerWallet.status}, funding ${providerWallet.fundingStatus}), payTo ${payTo} (explicit config)`,
    );
  }

  // Sponsor address: read from the facilitator's own /supported announcement
  // (never invented). A missing/unreachable facilitator disables paid skills
  // but does not abort startup — free skills keep working.
  // The facilitator above was built by the liveness factory from the
  // resolved configuration; the tracker probes that same facilitator.
  const feePayerOverride = args['fee-payer'] ?? null;
  if (feePayerOverride !== null && !isConcordiumAccount(feePayerOverride)) {
    throw new Error(`a2a server: refusing to start: --fee-payer "${feePayerOverride}" is not a valid Concordium account address`);
  }
  let feePayer: string | null = feePayerOverride;
  // `seededFromStartup`: the startup /supported read below already
  // fetched the evidence the liveness tracker needs. When it succeeds
  // with a usable response the tracker is seeded from it instead of
  // fetching /supported a second time (one /supported read at startup,
  // not two). Any other outcome leaves this false and the tracker
  // probes as before, so the failure path is unchanged.
  let seededFromStartup = false;
  // The /supported read runs whether or not the sponsor was overridden:
  // an override that disagrees with the facilitator's own announcement
  // refuses startup instead of serving with a sponsor the facilitator
  // does not recognise (the chain gate compares the on-chain sponsor
  // against this same value, so a wrong override would otherwise be
  // self-consistent and undetected). An unreachable facilitator keeps
  // the previous behaviour — the override stands, and the payment-time
  // verify still gates every settlement.
  let supported: unknown = null;
  let supportedOk = false;
  try {
    supported = await facilitator.getSupported();
    supportedOk = true;
  } catch (e) {
    console.log(`a2a server: facilitator UNREACHABLE at ${facilitatorUrl} — paid skills DISABLED (${(e as Error).message})`);
  }
  if (supportedOk) {
    const compat = classifyCompatibility(supported, network);
    if (compat.usable && compat.feePayer) {
      if (feePayerOverride !== null && compat.feePayer !== feePayerOverride) {
        throw new Error(
          `a2a server: refusing to start: --fee-payer ${feePayerOverride} does not match the sponsor announced by the facilitator (${compat.feePayer})`,
        );
      }
      if (feePayer === null) feePayer = compat.feePayer;
      seededFromStartup = facilitatorLiveness.seed(supported) === 'ready';
      console.log(`a2a server: facilitator ${facilitatorUrl} usable (${compat.reason})`);
    } else {
      console.log(`a2a server: facilitator NOT usable for paid skills (${compat.reason}) — paid skills DISABLED`);
    }
  }
  if (feePayerOverride !== null) {
    console.log(`a2a server: feePayer overridden from --fee-payer (${feePayerOverride})`);
  }
  if (payTo && !feePayer) {
    console.log('a2a server: paid skills DISABLED (no sponsor address available)');
  }

  // Sponsor-readiness evidence: the tracker holds the last /supported
  // outcome in a cell; its provider answers 'ready' only from fresh
  // evidence. The startup /supported read above already fetched that
  // evidence, so when it succeeded with a usable response the tracker
  // is seeded from it instead of fetching /supported a second time
  // (one /supported read at startup, not two). When there is no valid
  // startup response — fetch failed or response unusable — the tracker
  // probes as before, so the failure path is unchanged. The interval refreshes it (30s probe, 90s freshness
  // window), so a facilitator that dies after startup stops counting
  // as ready instead of staying ready forever. The payment path's own
  // live facilitator verify/settle still runs at payment time and is
  // not replaced by this signal. A missing/unreachable facilitator
  // leaves the provider 'unavailable' (or 'unknown' once the evidence
  // goes stale) — paid skills are already disabled above and free
  // skills keep working.
  if (!seededFromStartup) {
    await facilitatorLiveness.probe();
  }
  facilitatorLiveness.start();
  console.log(`a2a server: facilitator liveness ${facilitatorLiveness.provider()}`);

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
  // Independent chain verification: the real Concordium Testnet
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
  // Task-API bearer token: explicit (--task-token /
  // $AGENTTRUST_A2A_TASK_TOKEN) or a random token generated for this
  // process. A generated token is never printed in full — only its
  // fingerprint is logged — so a client that needs the task API must
  // be given the same explicit token; until then the task API accepts
  // no caller. The AgentCard stays public either way.
  const taskTokenFlag = (args['task-token'] ?? '').trim();
  const taskTokenEnv = (process.env.AGENTTRUST_A2A_TASK_TOKEN ?? '').trim();
  const taskTokenExplicit = taskTokenFlag !== '' ? taskTokenFlag : taskTokenEnv !== '' ? taskTokenEnv : undefined;
  const taskToken = taskTokenExplicit ?? randomBytes(32).toString('hex');
  console.log(
    `a2a server: task token ${taskTokenExplicit ? 'configured' : 'generated for this process'} (fingerprint ${taskToken.slice(0, 8)}…) — task API requests must carry Authorization: Bearer <token>${taskTokenExplicit ? '' : '; set AGENTTRUST_A2A_TASK_TOKEN / --task-token to the same value on the server and on every task client'}`,
  );
  // Unified policy boundary for paid execution. Wired from the same state DB
  // the task store uses; the payment verification path stays mandatory.
  const { PolicyEngine } = await import('../src/pairing/policyEngine.js');
  const { SqlitePolicyBackend } = await import('../src/pairing/policySqlite.js');
  const policy = new PolicyEngine({ backend: new SqlitePolicyBackend(stateDbPath) });
  // Explicit operator policy seeding: without configured policies every paid
  // action is DENIED (fail-closed). An operator may allow specific skills for
  // this provider via AGENTTRUST_A2A_POLICY_ALLOW_SKILLS=skill1,skill2 —
  // each entry becomes an active payment.authorize policy (idempotent).
  for (const skillId of (process.env.AGENTTRUST_A2A_POLICY_ALLOW_SKILLS ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const seeded = policy.define({
      schema: 'agenttrust.policy/1', policyId: `pol.pay.${skillId}`, version: '1.0.0',
      owner, agentId: String(agentId), action: 'payment.authorize', resource: skillId,
      requiredCapabilities: [], requiredPermissions: [], network, spending: null,
      approval: 'never', validFrom: null, validUntil: null, status: 'active', effect: 'allow',
      createdAt: Math.floor(Date.now() / 1000), updatedAt: Math.floor(Date.now() / 1000),
      audit: { createdBy: owner, reason: 'operator seeding via AGENTTRUST_A2A_POLICY_ALLOW_SKILLS' },
    }, { owner });
    console.log(`a2a server: policy seeded payment.authorize/${skillId} (${seeded.ok ? 'ok' : (seeded as { reason?: string }).reason ?? 'see log'})`);
  }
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
    taskToken,
    policy,
    policyOwner: owner,
  });
  httpServer.on('request', a2a.requestListener);

  const shutdown = (): void => {
    console.log('\na2a server: shutting down…');
    facilitatorLiveness.stop();
    httpServer.close(() => {
      try {
        policy.close();
      } catch {
        /* already closed */
      }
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
