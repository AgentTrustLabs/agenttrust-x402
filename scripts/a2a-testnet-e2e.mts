/**
 * A2A x402 Testnet E2E runner — ONE paid reverse_text task (1 microCCD).
 *
 * Agent A (this process, the calling agent) → Agent B (a running A2A server,
 * default agent 1004) over the REAL runtime path:
 *
 *   discovery → SendMessage → payment-required → Agent A dedicated wallet
 *   → permission gate → readiness gate → signing service (signDigest)
 *   → X-PAYMENT → real facilitator verify/settle → Agent B verifies the
 *   settlement → task COMPLETED → this runner independently verifies the
 *   settlement on chain before reporting success.
 *
 * !!! REQUIRES EXPLICIT OPERATOR APPROVAL — THIS RUNNER NEVER PAYS ON ITS OWN !!!
 *
 *   - The runner REFUSES (exit 2, named reason) when any precondition is
 *     missing: Agent A wallet not deployed/funded, recovery credential not
 *     VERIFIED, signing service unreachable, facilitator unreachable or
 *     announcing a different sponsor, Agent B unreachable or not
 *     advertising reverse_text, permission refusing the exact terms, or the
 *     Testnet node unreachable / genesis mismatch.
 *   - After the preconditions pass, the operator must type EXACTLY
 *     `APPROVE 1 MICROCCD` at an interactive terminal (stdin must be a
 *     TTY). Any other input — or a non-TTY stdin — aborts with exit 3 and
 *     NOTHING is done. There is no --yes flag, no env-var bypass, no
 *     default-yes. One invocation pays for exactly ONE task.
 *   - A task that stays INPUT_REQUIRED after payment submission is
 *     AMBIGUOUS: the runner does NOT retry, does NOT claim success, and
 *     exits 4 with the payment digest so the operator can reconcile by hash
 *     (GET /payment/:digest on the facilitator) before any retry.
 *   - Success is reported ONLY after independent verification: the
 *     facilitator record (attribution + finalized), an INDEPENDENT on-chain
 *     read via ConcordiumChainVerifier (finalized, sender = Agent A
 *     account, recipient = Agent B payTo, amount = 1 microCCD, network =
 *     Testnet), the durable A2A task record on Agent B (paymentStatus
 *     settled, same tx hash + digest), and the artifact being the real
 *     reversal of the input. Any mismatch exits 5 (evidence gap).
 *
 * Testnet only: any network other than ccd:4221332d34e1694168c2a0c0b3fd0f27
 * refuses to start. No mock facilitator, no test double, no simulated
 * settlement anywhere on this path — the facilitator URL must serve the
 * REAL facilitator in real mode, and the chain check above is what proves
 * it (a mock facilitator can never produce a finalized on-chain tx).
 *
 * The runner NEVER prints AGENT_SIGNING_SECRET, never logs it, never
 * writes it to a file. It takes it from the environment only, the same
 * way the pairing-server launcher does.
 *
 * Prerequisites (operator, before running):
 *   1. Agent B's A2A server running:  node node_modules/tsx/dist/cli.mjs
 *      scripts/a2a-server.mts --agent-id 1004 [--port 4020]
 *      (its paid skill is advertised only when its wallet has an on-chain
 *      account and the facilitator announces a sponsor).
 *   2. The REAL facilitator running in real mode at
 *      $AGENTTRUST_FACILITATOR_URL (default http://127.0.0.1:8787) with
 *      FACILITATOR_MODE=real and the sponsor 3xRV448Q… (see
 *      docs/demo-real-payment.md / the facilitator runbook).
 *   3. Agent A's dedicated wallet provisioned in the shared state DB, with
 *      step-1 credential deployed, step-2 recovery credential deployed AND
 *      verified, funded, and a permission granting 1 microCCD to Agent B's
 *      payTo on Testnet (see docs/demo-agent-wallet-e2e.md).
 *   4. AGENT_SIGNING_SECRET (64+ hex) in the environment; run as a
 *      non-root user (uid 0 is refused by the signing service by design).
 *
 * Run (from the repo root):
 *   AGENT_SIGNING_SECRET=<64+ hex> node node_modules/tsx/dist/cli.mjs \
 *     scripts/a2a-testnet-e2e.mts --agent-a-id <id> --owner <owner-address> \
 *     [--agent-b-base http://127.0.0.1:4020/a2a/agents/1004] \
 *     [--input abc] [--state-db <path>] [--facilitator-url <url>]
 *
 * Exit codes: 0 = paid + independently verified; 1 = usage/config error;
 * 2 = precondition failed; 3 = operator did not approve; 4 = payment
 * failed or ambiguous (do NOT retry blindly — reconcile by digest first);
 * 5 = post-settlement evidence mismatch (server says paid, independent
 * evidence disagrees — investigate before any retry).
 */

import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPersistentStores } from '../src/pairing/persistentStores.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { AgenticWalletManager } from '../src/pairing/agenticWallet.js';
import { ensureAgentSigningService, type AgentSigningServiceHandle } from '../src/pairing/agentSigningService.js';
import { agentKeyStoreDir } from '../src/pairing/walletSigner.js';
import { createHttpFacilitator } from '../src/payments/x402Sdk.js';
import { CCD_TESTNET_CAIP2 } from '../src/payments/x402.js';
import { classifyCompatibility } from '../src/payments/facilitator.js';
import {
  agentWalletsPort,
  createAgentPaymentPayloadFactory,
  createGrpcNonceProvider,
} from '../src/x402/agentSenderSigning.js';
import { ConcordiumChainVerifier } from '../src/x402/concordiumChainVerifier.js';
import { discoverAgent } from '../src/a2a/discovery.js';
import { createA2AClient, sendTaskWithPayment } from '../src/a2a/client.js';
import { createAgentTrustPaymentExecutor } from '../src/a2a/payment.js';
import { validateAgentCard } from '../src/a2a/agentCard.js';
import {
  SettlementEvidenceMismatch,
  verifySettlementEvidence,
  type SettlementReceipt,
} from '../src/a2a/verifySettlement.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const NETWORK = CCD_TESTNET_CAIP2;
const AMOUNT_MICRO_CCD = '1';
const SKILL_ID = 'reverse_text';
const APPROVAL_PHRASE = 'APPROVE 1 MICROCCD';
const DEFAULT_FACILITATOR_URL = 'http://127.0.0.1:8787';
const DEFAULT_AGENT_B_BASE = 'http://127.0.0.1:4020/a2a/agents/1004';
const DEFAULT_AGENT_B_ID = '1004';
const DEFAULT_NODE_HOST = 'grpc.testnet.concordium.com';
const DEFAULT_NODE_PORT = 20000;
/** Sponsor (facilitator fee payer) this runner expects — the real one. */
const EXPECTED_SPONSOR = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
/** Agent B's payTo, only used when it cannot be read from the shared state DB. */
const KNOWN_AGENT_B_PAYTO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';

function usage(): string {
  return [
    'Usage: node node_modules/tsx/dist/cli.mjs scripts/a2a-testnet-e2e.mts --agent-a-id <id> --owner <address> [options]',
    '',
    '  --agent-a-id <id>        calling agent id (must have a provisioned wallet in the state DB)',
    '  --owner <address>        Agent A owner wallet address (the wallet record key)',
    '  --agent-b-id <id>        provider agent id (default 1004)',
    '  --agent-b-base <url>     Agent B A2A base URL (default http://127.0.0.1:4020/a2a/agents/1004)',
    '  --agent-b-payto <addr>   Agent B payTo override (default: read from the shared state DB)',
    '  --input <text>           input text for reverse_text (default "abc")',
    '  --state-db <path>        state DB file (default $AGENTTRUST_STATE_DB, else <repo>/pairing-permissions.db)',
    '  --wallet-db <path>       wallet DB file (default $AGENTTRUST_WALLET_DB, else <repo>/wallets.db)',
    '  --facilitator-url <url>  real facilitator URL (default $AGENTTRUST_FACILITATOR_URL, else http://127.0.0.1:8787)',
    '  --expected-sponsor <addr> sponsor the facilitator must announce (default 3xRV448Q…)',
    '  --node-host <host>       Testnet node host (default grpc.testnet.concordium.com)',
    '  --node-port <port>       Testnet node port (default 20000)',
    '  --verify-only            re-verify an already-settled task (no payment, no signing, no broadcast)',
    '  --task-id <id>           task id to verify (required with --verify-only; --input defaults to the task history input)',
    '  --help                   print this help and exit (no preconditions, no payment)',
    '',
    'Env: AGENT_SIGNING_SECRET (required, 64+ hex — never printed or logged).',
    'Run as a non-root user: the signing service refuses uid 0 by design.',
    'Verify-only needs no signing secret and no approval: it reads the task',
    'record, the facilitator detail, and the chain, and runs the same',
    'post-settlement verifier as the payment path (exit 0 = verified, 5 = mismatch).',
    'After the preconditions pass, the operator must type exactly',
    `  ${APPROVAL_PHRASE}`,
    'at an interactive terminal. Anything else aborts with exit 3 and nothing is done.',
  ].join('\n');
}

/** A named, fail-closed abort with a stable exit code. */
class RunnerFail extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

function fail(code: number, message: string): never {
  throw new RunnerFail(code, message);
}

const BOOLEAN_FLAGS = new Set(['verify-only']);

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === '--help' || arg === '-h') {
      console.log(usage());
      process.exit(0);
    }
    if (!arg.startsWith('--')) throw new RunnerFail(1, `unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      out[key] = 'true';
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new RunnerFail(1, `--${key} requires a value`);
    out[key] = value;
    i++;
  }
  return out;
}

async function promptLine(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise<string>((resolve) => rl.question(question, resolve));
  } finally {
    rl.close();
  }
}

/** Grapheme-aware reversal — the same rule the reverse_text skill uses. */
function reverseGraphemes(text: string): string {
  if (typeof Intl.Segmenter === 'function') {
    return [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(text)]
      .map((s) => s.segment)
      .reverse()
      .join('');
  }
  return Array.from(text).reverse().join('');
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

async function fetchJson(url: string, init?: RequestInit): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, init);
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text.slice(0, 200) };
  }
  return { status: res.status, body };
}

/**
 * --verify-only: re-verify an already-settled task from its live evidence.
 * No payment, no signing, no broadcast, no permission change. Reads the
 * task record from the provider (attribution + receipt live there), the
 * facilitator detail by digest, and the chain independently, then runs the
 * same shared verifier as the payment path. Exit 0 on success, 5 on any
 * evidence mismatch.
 */
async function verifyOnly(opts: {
  taskId?: string;
  agentAId: string;
  owner: string;
  agentBId: string;
  agentBBase: string;
  payToOverride?: string;
  input?: string;
  stateDbArg?: string;
  walletDbArg?: string;
  facilitatorUrl: string;
  expectedSponsor: string;
  nodeHost: string;
  nodePort: number;
}): Promise<number> {
  const taskId = opts.taskId;
  if (!taskId) fail(1, '--verify-only requires --task-id <id>');
  // DB resolution (same as the payment path, read-only use here).
  if (opts.stateDbArg) process.env.AGENTTRUST_STATE_DB = opts.stateDbArg;
  const walletDbPath =
    opts.walletDbArg ?? process.env.AGENTTRUST_WALLET_DB ?? join(REPO_ROOT, 'wallets.db');
  const stores = createPersistentStores(REPO_ROOT);
  let walletStore: WalletStore | null = null;
  try {
    walletStore = new WalletStore({ path: walletDbPath });
    const walletA = walletStore.find(opts.owner, opts.agentAId, NETWORK);
    if (!walletA) {
      fail(
        1,
        `verify-only: no wallet record for agent ${opts.agentAId} (owner ${opts.owner}, network ${NETWORK}) in ${walletDbPath}.`,
      );
    }
    const agentAAccount = walletA.accountAddress;
    if (!agentAAccount) fail(1, `verify-only: wallet ${walletA.walletId} has no on-chain account yet.`);
    // payTo: explicit override wins, else the provider wallet record.
    // Never the bogus KNOWN_AGENT_B_PAYTO fallback — fail instead.
    let payToB = opts.payToOverride ?? null;
    if (!payToB) {
      const ownerB = process.env.A2A_TESTNET_AGENT_B_OWNER;
      const walletB = ownerB ? walletStore.find(ownerB, opts.agentBId, NETWORK) : null;
      payToB = walletB?.accountAddress ?? null;
    }
    if (!payToB) fail(1, 'verify-only: cannot determine Agent B payTo — pass --agent-b-payto <address>.');

    const facilitator = createHttpFacilitator({ url: opts.facilitatorUrl });
    const chainVerifier = new ConcordiumChainVerifier({ host: opts.nodeHost, port: opts.nodePort, network: NETWORK });

    // 1. Task record from the provider (attribution + receipt live here).
    const agentBOrigin = opts.agentBBase.replace(/\/a2a\/agents\/[^/]+$/, '');
    const taskRes = await fetchJson(`${agentBOrigin}/api/a2a/tasks/${encodeURIComponent(taskId)}`);
    if (taskRes.status !== 200 || !isRecord(taskRes.body)) {
      fail(5, `EVIDENCE MISMATCH: Agent B task record ${taskId} unreadable (HTTP ${taskRes.status}).`);
    }
    const taskRec = taskRes.body as Record<string, unknown>;
    const taskJson = taskRec['task'] as Record<string, unknown> | null;
    const statusMsg = (taskJson?.['status'] as Record<string, unknown> | undefined)?.['message'] as
      | Record<string, unknown>
      | undefined;
    const metadata = (statusMsg?.['metadata'] as Record<string, unknown> | undefined) ?? {};
    const receipts = metadata['x402.payment.receipts'] as Array<Record<string, unknown>> | undefined;
    const receiptRaw = receipts?.[0];
    if (!receiptRaw) {
      fail(5, `EVIDENCE MISMATCH: task record ${taskId} carries no x402 payment receipt (task never settled or record incomplete).`);
    }
    const receipt = receiptRaw as unknown as SettlementReceipt;
    // Input for the artifact check: explicit --input wins, else the task
    // history's first user message.
    let input = opts.input;
    if (input === undefined) {
      const history = (taskJson?.['history'] as Array<Record<string, unknown>> | undefined) ?? [];
      const first = history[0];
      const parts = (first?.['parts'] as Array<Record<string, unknown>> | undefined) ?? [];
      const textPart = parts.find((part) => typeof part['text'] === 'string');
      input = typeof textPart?.['text'] === 'string' ? (textPart['text'] as string) : undefined;
    }
    if (input === undefined) {
      fail(5, `EVIDENCE MISMATCH: cannot determine the reverse_text input for task ${taskId} (pass --input <text>).`);
    }

    // 2. Facilitator detail by digest.
    const detail = await facilitator.getPaymentDetail(receipt.paymentDigest);
    if (detail.status !== 200 || !isRecord(detail.body)) {
      fail(5, `EVIDENCE MISMATCH: facilitator record for digest ${receipt.paymentDigest} unavailable (HTTP ${detail.status}).`);
    }
    const detailBody = detail.body as Record<string, unknown>;
    // 3. Independent on-chain read.
    const chain = await chainVerifier.readTransfer(receipt.transaction);
    // 4. Shared verifier (same as the payment path).
    let verified;
    try {
      verified = verifySettlementEvidence({
        receipt,
        facilitatorDetail: detailBody,
        taskRecord: taskRec,
        chain,
        demand: {
          amountMicroCcd: AMOUNT_MICRO_CCD,
          asset: 'CCD',
          payTo: payToB,
          network: NETWORK,
          agentId: opts.agentAId,
          walletId: walletA.walletId,
          agentAccount: agentAAccount,
          expectedSponsor: opts.expectedSponsor,
        },
      });
    } catch (e) {
      if (e instanceof SettlementEvidenceMismatch) fail(5, `EVIDENCE MISMATCH: ${e.message}`);
      throw e;
    }
    // 5. Artifact is the real reversal of the input.
    const artifacts = (taskJson?.['artifacts'] as Array<Record<string, unknown>> | undefined) ?? [];
    const artifactText = artifacts
      .flatMap((a) => (a['parts'] as Array<Record<string, unknown>> | undefined) ?? [])
      .find((part) => typeof part['text'] === 'string')?.['text'] as string | undefined;
    const expected = reverseGraphemes(input);
    if (artifactText !== expected) {
      fail(5, `EVIDENCE MISMATCH: artifact text ${JSON.stringify(artifactText)} != expected reversal ${JSON.stringify(expected)}.`);
    }

    console.log('');
    console.log('=== A2A x402 TESTNET E2E — VERIFY-ONLY: VERIFIED SUCCESS ===');
    console.log(`  task id:        ${taskId}`);
    console.log(`  skill:          ${SKILL_ID} (input ${JSON.stringify(input)} → artifact ${JSON.stringify(artifactText)})`);
    console.log(`  payment digest: ${verified.paymentDigest}`);
    console.log(`  tx hash:        ${verified.transaction}`);
    console.log(`  block:          ${verified.blockHash ?? 'n/a'}`);
    console.log(`  amount:         ${verified.amountMicroCcd} microCCD (${receipt.asset}, ${receipt.network})`);
    console.log(`  sender (A):     ${verified.sender} (agent ${opts.agentAId}, wallet ${walletA.walletId})`);
    console.log(`  recipient (B):  ${verified.recipient} (agent ${opts.agentBId})`);
    console.log(`  sponsor (fee):  ${verified.sponsor ?? opts.expectedSponsor}`);
    console.log(`  settled at:     ${receipt.settledAt}`);
    console.log(`  facilitator:    record finalized (tx + state; attribution from task record)`);
    console.log(`  attribution:    task record caller ${opts.agentAId} / wallet ${walletA.walletId}`);
    console.log(`  chain:          finalized, sender/recipient/amount/network verified independently`);
    console.log(`  task record:    Agent B /api/a2a/tasks/${taskId} paymentStatus=settled`);
    console.log(`  explorer:       https://testnet.ccdexplorer.io/transactions/${verified.transaction}`);
    console.log('  (verify-only: no payment, no signing, no broadcast, no state change)');
    return 0;
  } finally {
    try {
      walletStore?.close();
    } catch {
      /* already closed */
    }
    try {
      stores.close();
    } catch {
      /* already closed */
    }
  }
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const agentAId = args['agent-a-id'];
  const owner = args['owner'];
  if (!agentAId) fail(1, '--agent-a-id is required');
  if (!owner) fail(1, '--owner is required (Agent A owner wallet address)');
  const agentBId = args['agent-b-id'] ?? DEFAULT_AGENT_B_ID;
  const agentBBase = (args['agent-b-base'] ?? DEFAULT_AGENT_B_BASE).replace(/\/+$/, '');
  const input = args['input'] ?? 'abc';
  const facilitatorUrl = (args['facilitator-url'] ?? process.env.AGENTTRUST_FACILITATOR_URL ?? DEFAULT_FACILITATOR_URL).replace(
    /\/+$/,
    '',
  );
  const expectedSponsor = args['expected-sponsor'] ?? EXPECTED_SPONSOR;
  const nodeHost = args['node-host'] ?? process.env.AGENTTRUST_NODE_HOST ?? DEFAULT_NODE_HOST;
  const nodePort = Number(args['node-port'] ?? process.env.AGENTTRUST_NODE_PORT ?? DEFAULT_NODE_PORT);
  if (!Number.isSafeInteger(nodePort) || nodePort <= 0 || nodePort > 65535) {
    fail(1, `invalid --node-port: ${args['node-port']}`);
  }

  // --verify-only: re-verify an already-settled task. No payment, no
  // signing, no broadcast — so it runs before the uid / signing-secret
  // gates (which exist only for the payment path).
  if (args['verify-only']) {
    return await verifyOnly({
      taskId: args['task-id'],
      agentAId,
      owner,
      agentBId,
      agentBBase,
      payToOverride: args['agent-b-payto'],
      input: args['input'],
      stateDbArg: args['state-db'],
      walletDbArg: args['wallet-db'],
      facilitatorUrl,
      expectedSponsor,
      nodeHost,
      nodePort,
    });
  }

  // uid 0 is refused by the signing service by design — fail before touching anything.
  const uid = process.getuid?.() ?? 0;
  if (uid === 0) {
    fail(
      1,
      'refusing to run as root (uid 0): the signing service refuses uid 0 by design. ' +
        'Re-run as a non-root user (e.g. ubuntu) with AGENT_SIGNING_SECRET in the environment.',
    );
  }

  // AGENT_SIGNING_SECRET: required, 64+ hex, never printed or logged.
  const signingSecret = process.env.AGENT_SIGNING_SECRET;
  if (typeof signingSecret !== 'string' || !/^[0-9a-fA-F]{64,}$/.test(signingSecret)) {
    fail(
      2,
      'precondition failed: AGENT_SIGNING_SECRET is required (64+ hex chars) in the environment. ' +
        'The operator supplies it via env at run time; it is never requested in chat and never logged.',
    );
  }

  // State DB resolution: --state-db wins, else $AGENTTRUST_STATE_DB, else <repo>/pairing-permissions.db.
  if (args['state-db']) process.env.AGENTTRUST_STATE_DB = args['state-db'];
  const walletDbPath =
    args['wallet-db'] ?? process.env.AGENTTRUST_WALLET_DB ?? join(REPO_ROOT, 'wallets.db');

  let signingHandle: AgentSigningServiceHandle | null = null;
  let closeStores: (() => void) | null = null;
  let walletStore: WalletStore | null = null;
  try {
    // ── Precondition 1: Agent A wallet record (deployed + funded + recovery VERIFIED) ──
    const stores = createPersistentStores(REPO_ROOT);
    closeStores = stores.close;
    const stateDbPath = stores.stateDbPath;
    const permissions = stores.permissions;
    walletStore = new WalletStore({ path: walletDbPath });

    const walletA = walletStore.find(owner, agentAId, NETWORK);
    if (!walletA) {
      fail(
        2,
        `precondition failed: no wallet record for agent ${agentAId} (owner ${owner}, network ${NETWORK}) in ${walletDbPath}. ` +
          'Provision Agent A first (pairing server provision flow), then deploy its credential.',
      );
    }
    if (walletA.accountAddress === null) {
      fail(
        2,
        `precondition failed: Agent A wallet ${walletA.walletId} has no on-chain account yet. ` +
          'Run the step-1 credential deployment (scripts/deploy-agent-credential.mts --step 1 --broadcast) first.',
      );
    }
    if (walletA.deploymentStatus !== 'step1_deployed' && walletA.deploymentStatus !== 'step2_deployed') {
      fail(
        2,
        `precondition failed: Agent A wallet ${walletA.walletId} deployment status is ${walletA.deploymentStatus} ` +
          '(need step1_deployed or step2_deployed). Deploy the agent credential first.',
      );
    }
    if (walletA.recoveryCredentialStatus !== 'verified') {
      fail(
        2,
        `precondition failed: Agent A wallet ${walletA.walletId} recovery credential is ` +
          `${walletA.recoveryCredentialStatus} (need verified). Run the step-2 recovery deployment + ` +
          'on-chain verification (verifyRecoveryCredential) first. Installed-without-verification is NOT enough.',
      );
    }
    if (walletA.fundingStatus !== 'funded') {
      fail(
        2,
        `precondition failed: Agent A wallet ${walletA.walletId} funding status is ${walletA.fundingStatus} ` +
          '(need funded). Fund the account on Testnet first (faucet / transfer), then record funding.',
      );
    }
    if (walletA.status === 'revoked' || walletA.status === 'paused' || walletA.status === 'recovery_required') {
      fail(2, `precondition failed: Agent A wallet ${walletA.walletId} status is ${walletA.status} (signing refused).`);
    }
    const agentAAccount = walletA.accountAddress;

    // ── Precondition 2: signing service reachable (probe/reuse/spawn, same as the launcher) ──
    const signingSocket =
      process.env.AGENTTRUST_SIGNING_SOCKET ?? join(dirname(stateDbPath), 'agent-signing.sock');
    try {
      signingHandle = await ensureAgentSigningService({
        socketPath: signingSocket,
        network: NETWORK,
        allowedUid: uid,
        keyRoot: agentKeyStoreDir(dirname(stateDbPath)),
        authorizationSecret: signingSecret,
      });
    } catch (e) {
      fail(2, `precondition failed: signing service unreachable: ${(e as Error).message}`);
    }
    console.log(
      `precondition: signing service ${signingHandle.spawned ? 'spawned' : 'reused'} at ${signingSocket} (socket ok, peer UID ok)`,
    );

    // ── Precondition 3: real facilitator reachable at its real URL, announcing the expected sponsor ──
    // This probe runs BEFORE the readiness check (precondition 4): the
    // wallet manager's sponsor condition needs the probe's outcome, and
    // the provider below must never answer 'ready' without it. The probe
    // is fresh evidence for this one-shot run (the payment follows within
    // seconds); the executor still does its own live facilitator
    // verify/settle at payment time.
    const facilitator = createHttpFacilitator({ url: facilitatorUrl });
    let sponsorState: 'ready' | 'unavailable' | 'unknown' = 'unknown';
    let supported: Awaited<ReturnType<typeof facilitator.getSupported>>;
    try {
      supported = await facilitator.getSupported();
    } catch (e) {
      fail(2, `precondition failed: facilitator unreachable at ${facilitatorUrl}: ${(e as Error).message}`);
    }
    const compat = classifyCompatibility(supported, NETWORK);
    if (!compat.usable || !compat.feePayer) {
      fail(2, `precondition failed: facilitator at ${facilitatorUrl} is not usable for paid skills: ${compat.reason}`);
    }
    if (compat.feePayer !== expectedSponsor) {
      fail(
        2,
        `precondition failed: facilitator feePayer ${compat.feePayer} != expected sponsor ${expectedSponsor}. ` +
          'Refusing: this facilitator is not the real one (or its sponsor changed). Check FACILITATOR_MODE=real and the sponsor export.',
      );
    }
    try {
      const health = await fetch(`${facilitatorUrl}/healthz`);
      if (!health.ok) fail(2, `precondition failed: facilitator /healthz HTTP ${health.status}`);
    } catch (e) {
      if (e instanceof RunnerFail) throw e;
      fail(2, `precondition failed: facilitator /healthz unreachable: ${(e as Error).message}`);
    }
    sponsorState = 'ready';
    console.log(`precondition: facilitator reachable at ${facilitatorUrl} (feePayer ${compat.feePayer}, exact/Testnet)`);

    // ── Precondition 4: payment readiness (account + agent credential + recovery VERIFIED + signing boundary + funded + sponsor) ──
    const walletManager = new AgenticWalletManager({
      store: walletStore,
      keyStore: signingHandle.client,
      permissions,
      pairingStore: stores.store,
      sponsorReadiness: () => sponsorState,
    });
    const readiness = walletManager.getPaymentReadiness(walletA.walletId);
    if (!readiness.ready) {
      fail(
        2,
        `precondition failed: Agent A wallet ${walletA.walletId} is not payment-ready: ` +
          `missing [${readiness.missing.join(', ')}] ` +
          `(account=${readiness.accountAddress ?? 'none'}, agentCredential=${readiness.agentCredential}, ` +
          `recoveryCredential=${readiness.recoveryCredential}, signingBoundary=${readiness.signingBoundary}, funded=${readiness.funded}, sponsor=${readiness.sponsor}).`,
      );
    }
    console.log(`precondition: Agent A wallet ${walletA.walletId} payment-ready (account ${agentAAccount})`);

    // ── Precondition 5: Agent B reachable, card valid, paid skill advertised (= payTo set) ──
    let cardBody: unknown;
    try {
      const cardRes = await fetchJson(`${agentBBase}/.well-known/agent-card.json`, {
        headers: { accept: 'application/json' },
      });
      if (cardRes.status !== 200) {
        fail(2, `precondition failed: Agent B card fetch HTTP ${cardRes.status} at ${agentBBase}/.well-known/agent-card.json`);
      }
      cardBody = cardRes.body;
    } catch (e) {
      if (e instanceof RunnerFail) throw e;
      fail(2, `precondition failed: Agent B unreachable at ${agentBBase}: ${(e as Error).message}`);
    }
    const cardProblems = validateAgentCard(cardBody);
    if (cardProblems.length > 0) {
      fail(2, `precondition failed: Agent B card invalid: ${cardProblems.join('; ')}`);
    }
    const card = cardBody as { skills: Array<{ id: string }> };
    if (!card.skills.some((s) => s.id === SKILL_ID)) {
      fail(
        2,
        `precondition failed: Agent B does not advertise skill ${SKILL_ID} — its payTo is not set ` +
          '(paid skills are disabled without an on-chain account). Deploy Agent B\'s credential first.',
      );
    }
    console.log(`precondition: Agent B card valid at ${agentBBase} (skill ${SKILL_ID} advertised — payTo is set)`);

    // Agent B payTo: --agent-b-payto wins, else B's wallet record in the shared state DB, else the known value.
    let payToB = args['agent-b-payto'] ?? null;
    if (!payToB) {
      const ownerB = process.env.A2A_TESTNET_AGENT_B_OWNER;
      const walletB = ownerB ? walletStore.find(ownerB, agentBId, NETWORK) : null;
      payToB = walletB?.accountAddress ?? null;
    }
    if (!payToB) payToB = KNOWN_AGENT_B_PAYTO;
    console.log(`precondition: Agent B payTo ${payToB}`);

    // ── Precondition 6: permission allows exactly this payment (pure check — no reservation yet) ──
    const allowed = permissions.isPaymentAllowed({
      walletAddress: owner,
      agentId: agentAId,
      network: NETWORK,
      recipient: payToB,
      amountMicroCcd: AMOUNT_MICRO_CCD,
      context: agentBBase,
    });
    if (!allowed.ok) {
      fail(
        2,
        `precondition failed: permission refuses this payment: ${allowed.reason ?? 'not_allowed'}. ` +
          `Grant Agent A a permission for 1 microCCD to ${payToB} on ${NETWORK} first (pairing server permission API).`,
      );
    }
    console.log('precondition: permission allows 1 microCCD to Agent B payTo (no reservation made yet)');

    // ── Precondition 7: Testnet node reachable, genesis matches ──
    const chainVerifier = new ConcordiumChainVerifier({ host: nodeHost, port: nodePort, network: NETWORK });
    try {
      await chainVerifier.verifyNode();
    } catch (e) {
      fail(2, `precondition failed: Testnet node ${nodeHost}:${nodePort} unavailable or genesis mismatch: ${(e as Error).message}`);
    }
    console.log(`precondition: Testnet node ${nodeHost}:${nodePort} reachable, genesis matches`);

    console.log('');
    console.log('ALL PRECONDITIONS PASSED. This run will move value on Concordium Testnet:');
    console.log(`  Agent A:  ${agentAId} (wallet ${walletA.walletId}, account ${agentAAccount})`);
    console.log(`  Agent B:  ${agentBId} (payTo ${payToB})`);
    console.log(`  Skill:    ${SKILL_ID} (input ${JSON.stringify(input)})`);
    console.log(`  Amount:   ${AMOUNT_MICRO_CCD} microCCD (exact scheme, CCD, ${NETWORK})`);
    console.log(`  Sponsor:  ${expectedSponsor} pays ONLY the transaction fee (~635 NRG)`);
    console.log(`  Facilitator: ${facilitatorUrl}`);
    console.log('');

    // ── Operator approval: exact phrase, TTY only, no bypass ──
    if (!process.stdin.isTTY) {
      fail(
        3,
        'approval requires an interactive terminal (stdin is not a TTY). ' +
          'Re-run from a terminal and type the approval phrase — piped approval is refused.',
      );
    }
    console.log('APPROVAL — this submits a real Testnet transaction (1 microCCD from Agent A).');
    console.log(`Type exactly ${APPROVAL_PHRASE} to approve this ONE payment. Anything else aborts.`);
    const typed = (await promptLine('approval: ')).trim();
    if (typed !== APPROVAL_PHRASE) {
      fail(3, 'approval phrase does not match — NOTHING was done (no task sent, no payment attempted).');
    }
    console.log('approval accepted. Running the real A2A x402 flow…');

    // ── Execute: discovery → SendMessage → pay → resubmit → completed ──
    const discovered = await discoverAgent({ baseUrl: agentBBase, stateDbPath, walletDbPath });
    if (!discovered.verified) {
      fail(4, `discovery not verified: ${discovered.checks.join('; ')}`);
    }
    console.log(`discovery: verified (card ${discovered.card.name}, CIS-8004 token ${discovered.cis8004?.tokenId ?? 'n/a'})`);

    const factory = createAgentPaymentPayloadFactory({
      wallets: agentWalletsPort(walletManager),
      getNextNonce: createGrpcNonceProvider({ host: nodeHost, port: nodePort, network: NETWORK }),
    });
    const payment = createAgentTrustPaymentExecutor({
      permissions,
      facilitator,
      createPaymentPayload: factory,
    });
    const client = createA2AClient({ baseUrl: agentBBase });
    const result = await sendTaskWithPayment(client, {
      text: input,
      skillId: SKILL_ID,
      agent: { agentId: agentAId, ownerWalletAddress: owner, network: NETWORK },
      walletId: walletA.walletId,
      payment,
    });

    const taskId = result.task.id;
    const state = result.task.status.state;
    if (state === 'TASK_STATE_INPUT_REQUIRED') {
      // AMBIGUOUS: the facilitator may have settled after we stopped waiting.
      // Never retry blindly — reconcile by payment digest first.
      fail(
        4,
        `AMBIGUOUS: task ${taskId} is still INPUT_REQUIRED after payment submission — the settlement outcome is unknown. ` +
          'DO NOT retry. Reconcile first: GET /payment/:digest on the facilitator and GET /api/a2a/tasks/:id on Agent B, ' +
          'then resubmit the SAME signed payload if no settlement exists.',
      );
    }
    if (!result.paid || state !== 'TASK_STATE_COMPLETED' || result.receipts.length === 0) {
      fail(
        4,
        `payment failed: task ${taskId} state=${state} paid=${result.paid} receipts=${result.receipts.length} ` +
          `(requirement=${result.requirement ? `${result.requirement.amount} ${result.requirement.asset} to ${result.requirement.payTo}` : 'none'}). ` +
          'No value moved past the refusal point; check the task record and the facilitator before any retry.',
      );
    }
    const receipt = result.receipts[0] as {
      paymentDigest: string;
      transaction: string;
      block: number | null;
      amount: string;
      asset: string;
      payTo: string;
      network: string;
      settledAt: string;
      facilitatorRecordRef: string;
    };
    console.log(`task ${taskId} COMPLETED after settlement (receipt received)`);

    // ── Independent verification (this runner trusts no single party) ──
    // One shared verifier (src/a2a/verifySettlement.ts): receipt vs demand,
    // facilitator record (tx + finalized — attribution is NOT read from the
    // facilitator, it never returns agentId/walletId), durable task record
    // (settled + tx + digest + caller agent/wallet attribution), and an
    // independent on-chain read. Each disagreement fails closed (exit 5).
    const detail = await facilitator.getPaymentDetail(receipt.paymentDigest);
    if (detail.status !== 200 || !isRecord(detail.body)) {
      fail(5, `EVIDENCE MISMATCH: facilitator record for digest ${receipt.paymentDigest} unavailable (HTTP ${detail.status}).`);
    }
    const detailBody = detail.body as Record<string, unknown>;
    const chain = await chainVerifier.readTransfer(receipt.transaction);
    const agentBOrigin = agentBBase.replace(/\/a2a\/agents\/[^/]+$/, '');
    const taskRes = await fetchJson(`${agentBOrigin}/api/a2a/tasks/${encodeURIComponent(taskId)}`);
    if (taskRes.status !== 200 || !isRecord(taskRes.body)) {
      fail(5, `EVIDENCE MISMATCH: Agent B task record ${taskId} unreadable (HTTP ${taskRes.status}).`);
    }
    const taskRec = taskRes.body as Record<string, unknown>;
    let verified;
    try {
      verified = verifySettlementEvidence({
        receipt: receipt as SettlementReceipt,
        facilitatorDetail: detailBody,
        taskRecord: taskRec,
        chain,
        demand: {
          amountMicroCcd: AMOUNT_MICRO_CCD,
          asset: 'CCD',
          payTo: payToB,
          network: NETWORK,
          agentId: agentAId,
          walletId: walletA.walletId,
          agentAccount: agentAAccount,
          expectedSponsor,
        },
      });
    } catch (e) {
      if (e instanceof SettlementEvidenceMismatch) fail(5, `EVIDENCE MISMATCH: ${e.message}`);
      throw e;
    }
    // 5. The artifact is the real reversal of the input (not a placeholder).
    const artifactText = result.task.artifacts
      ?.flatMap((a) => a.parts ?? [])
      .find((p) => typeof p.text === 'string')?.text;
    const expected = reverseGraphemes(input);
    if (artifactText !== expected) {
      fail(5, `EVIDENCE MISMATCH: artifact text ${JSON.stringify(artifactText)} != expected reversal ${JSON.stringify(expected)}.`);
    }

    console.log('');
    console.log('=== A2A x402 TESTNET E2E — VERIFIED SUCCESS ===');
    console.log(`  task id:        ${taskId}`);
    console.log(`  skill:          ${SKILL_ID} (input ${JSON.stringify(input)} → artifact ${JSON.stringify(artifactText)})`);
    console.log(`  payment digest: ${receipt.paymentDigest}`);
    console.log(`  tx hash:        ${receipt.transaction}`);
    console.log(`  block:          ${receipt.block ?? 'not reported by facilitator'} (chain blockHash ${chain.blockHash ?? 'n/a'})`);
    console.log(`  amount:         ${receipt.amount} microCCD (${receipt.asset}, ${receipt.network})`);
    console.log(`  sender (A):     ${agentAAccount} (agent ${agentAId}, wallet ${walletA.walletId})`);
    console.log(`  recipient (B):  ${payToB} (agent ${agentBId})`);
    console.log(`  sponsor (fee):  ${chain.sponsor ?? expectedSponsor}`);
    console.log(`  settled at:     ${receipt.settledAt}`);
    console.log(`  facilitator:    record finalized (tx + state; attribution from task record)`);
    console.log(`  attribution:    task record caller ${agentAId} / wallet ${walletA.walletId}`);
    console.log(`  chain:          finalized, sender/recipient/amount/network verified independently`);
    console.log(`  task record:    Agent B /api/a2a/tasks/${taskId} paymentStatus=settled`);
    console.log(`  explorer:       https://testnet.ccdexplorer.io/transactions/${receipt.transaction}`);
    return 0;
  } finally {
    try {
      walletStore?.close();
    } catch {
      /* already closed */
    }
    try {
      closeStores?.();
    } catch {
      /* already closed */
    }
    // Stop the signing service ONLY if this runner spawned it; a reused
    // service is left running (same rule as the pairing-server launcher).
    try {
      await signingHandle?.stop();
    } catch {
      /* best effort on shutdown */
    }
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((e) => {
    if (e instanceof RunnerFail) {
      console.error(`a2a-testnet-e2e: ${e.message}`);
      process.exitCode = e.code;
    } else {
      console.error(`a2a-testnet-e2e: unexpected error: ${(e as Error).message}`);
      process.exitCode = 1;
    }
  });
