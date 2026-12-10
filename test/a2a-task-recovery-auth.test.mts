/**
 * A2A task recovery, concurrency, attribution, and access control
 * (`src/a2a/server.ts`, `src/a2a/taskStore.ts`, `src/pairing/server.ts`).
 *
 * Covers, against the real server over HTTP with in-process doubles:
 *
 *   - attribution: the settled payment's caller-asserted identity is
 *     cross-checked against the facilitator's own payment list
 *     (verified vs caller-asserted, never verified on a missing or
 *     mismatching list), and the payment still completes on the
 *     independent chain gate;
 *   - recovery: a settled-but-incomplete task (skill threw, or the
 *     process stopped between settlement and completion) recovers on
 *     resubmission from the chain evidence without a second settle,
 *     and a settled task resubmitted with a different payload — or
 *     with unconfirmable chain evidence — is refused without settling
 *     again;
 *   - concurrency: a cancel arriving during verification is not
 *     overwritten by completion, two concurrent submissions settle
 *     and execute exactly once, and canceling a terminal task is
 *     refused (a second cancel of an already-canceled task is
 *     idempotent);
 *   - access: the task API (JSON-RPC task methods + the durable-task
 *     read API) requires the configured bearer token, the AgentCard
 *     stays public, every request is scoped to the authenticated
 *     provider (a bearer token never widens the scope to another
 *     provider, and a pairing session sees only its own agent's
 *     tasks), and the pairing-server mount requires a live pairing
 *     session when one is wired.
 *
 * No live chain: the facilitator is an in-process double (real preflight
 * on verify, idempotent settle on the payment digest) and the chain
 * verifier is a fixture. Signing is real (in-test Ed25519 keys). The
 * crash window is simulated at the durable-record level (the exact
 * state a stop between settlement and completion leaves behind) and,
 * for the skill-throw case, by pointing the stored skill at a missing
 * implementation between settlement and execution.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/a2a-task-recovery-auth.test.mts
 */

import { createHash, generateKeyPairSync, sign as edSign } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { eq, ok, notOk } from './helpers.mjs';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { SessionManager, type SessionRecord, type SessionResolveResult } from '../src/pairing/sessions.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { PolicyEngine, InMemoryPolicyBackend } from '../src/pairing/policyEngine.js';
import { createAgentPaymentPayloadFactory, agentWalletsPort } from '../src/x402/agentSenderSigning.js';
import { preflightPaymentPayload, type ConsumerFacilitator, type VerifyResponse, type SettleResponse } from '../src/payments/x402.js';
import type { ChainTransferSummary, ChainVerifier } from '../src/x402/provider.js';
import { buildAgentTrustAgentCard, a2aAgentBasePath } from '../src/a2a/agentCard.js';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import { A2AServer } from '../src/a2a/server.js';
import { createA2AClient, sendTaskWithPayment } from '../src/a2a/client.js';
import { createAgentTrustPaymentExecutor, a2aPaymentDigest, type A2APaymentExecutor } from '../src/a2a/payment.js';
import {
  buildPaymentSubmittedMetadata,
  parsePaymentRequired,
} from '../src/a2a/x402Extension.js';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
// PAY_TO is the agreed provider recipient (the same account as the
// owner for agent 1004). AGENT_ACCOUNT is a stub-world sender: a
// well-formed address literal used only inside these stubs.
const AGENT_ACCOUNT = '4Ju56oebykdFXWwxmQfzUeEdHu9hJdYb4NJUX6tRRQCPybaitZ';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const PAY_TO = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const PROVIDER_AGENT_ID = '1004';
const FOREIGN_PROVIDER_ID = '1500';
const CALLER_AGENT_ID = 'agent-1';
const TEST_BLOCK = 51107042;
const TASK_TOKEN = 'test-task-token-0123456789abcdef';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

// ── test facilitator double (tests only) ────────────────────────────────────

type ListMode = 'match' | 'mismatch' | 'absent' | 'unavailable' | 'noTxHash';

/**
 * In-memory facilitator: verify runs the REAL preflight, settle is
 * idempotent on the payment digest with a deterministic tx hash, and
 * attribution is recorded first-writer-wins. The detail endpoint
 * deliberately carries NO attribution (like the production service);
 * the list endpoint carries it, per the facilitator's own contract.
 * `listMode` drives what the list returns; `hasList: false` omits the
 * list method entirely (facilitators that predate the endpoint).
 */
class TestFacilitator implements ConsumerFacilitator {
  readonly records = new Map<string, { digest: string; txHash: string; block: number; agentId: string | null; walletId: string | null }>();
  verifyCalls = 0;
  settleCalls = 0;
  listCalls = 0;
  listMode: ListMode = 'match';
  // When set, the detail endpoint carries attribution for someone else.
  // The production detail endpoint carries none; this proves the server
  // ignores it and lets the list decide.
  detailAttribution: { agentId: string; walletId: string } | null = null;
  listPayments?: (limit?: number, filter?: { agentId?: string; walletId?: string }) => Promise<{ status: number; body: unknown }>;

  constructor(opts: { hasList?: boolean } = {}) {
    if (opts.hasList !== false) {
      this.listPayments = async (limit?: number, _filter?: { agentId?: string; walletId?: string }) => {
        this.listCalls++;
        if (this.listMode === 'unavailable') return { status: 500, body: { error: 'list unavailable' } };
        if (this.listMode === 'absent') return { status: 200, body: { payments: [], count: 0, limit: limit ?? 100 } };
        const rows = [...this.records.values()].map((rec) => ({
          paymentDigest: rec.digest,
          state: 'finalized',
          ...(this.listMode === 'noTxHash' ? {} : { transactionHash: rec.txHash }),
          agentId: this.listMode === 'mismatch' ? 'someone-else' : rec.agentId,
          walletId: this.listMode === 'mismatch' ? 'w-someone-else' : rec.walletId,
          amount: '1',
          payTo: PAY_TO,
          network: CAIP2,
          asset: 'CCD',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          attempted: 1,
        }));
        return { status: 200, body: { payments: rows, count: rows.length, limit: limit ?? 100 } };
      };
    }
  }

  async verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse> {
    this.verifyCalls++;
    const pre = preflightPaymentPayload(payload, requirements, Math.floor(Date.now() / 1000));
    if (!pre.ok) return { isValid: false, invalidReason: 'preflight', invalidMessage: pre.reason };
    return { isValid: true };
  }

  async settle(payload: PaymentPayload, requirements: PaymentRequirements, opts?: { attribution?: { agentId: string; walletId: string } }): Promise<SettleResponse> {
    this.settleCalls++;
    const digest = a2aPaymentDigest(payload);
    const existing = this.records.get(digest);
    if (existing) {
      return { success: true, transaction: existing.txHash, network: requirements.network, amount: requirements.amount };
    }
    const txHash = sha256(digest);
    this.records.set(digest, {
      digest,
      txHash,
      block: TEST_BLOCK,
      agentId: opts?.attribution?.agentId ?? null,
      walletId: opts?.attribution?.walletId ?? null,
    });
    return { success: true, transaction: txHash, network: requirements.network, amount: requirements.amount };
  }

  async getSupported() {
    return { kinds: [{ x402Version: 2, scheme: 'exact', network: CAIP2, extra: { feePayer: FEE_PAYER } }] };
  }

  async getPaymentDetail(id: string): Promise<{ status: number; body: unknown }> {
    const rec = this.records.get(id);
    if (!rec) return { status: 404, body: { error: 'not found' } };
    return {
      status: 200,
      body: { digest: rec.digest, transaction: rec.txHash, block: rec.block, ...(this.detailAttribution ?? {}) },
    };
  }
}

// ── test chain verifier doubles (tests only) ────────────────────────────────

class TestChainVerifier implements ChainVerifier {
  readonly calls: string[] = [];
  async readTransfer(txHash: string): Promise<ChainTransferSummary> {
    this.calls.push(txHash);
    return {
      status: 'finalized',
      failed: false,
      sender: AGENT_ACCOUNT,
      sponsor: FEE_PAYER,
      recipient: PAY_TO,
      amount: '1',
      network: CAIP2,
      blockHash: 'aa'.repeat(32),
    };
  }
}

class MutableChainVerifier implements ChainVerifier {
  status: 'finalized' | 'pending' | 'unavailable' | 'rejected' = 'finalized';
  readonly calls: string[] = [];
  async readTransfer(txHash: string): Promise<ChainTransferSummary> {
    this.calls.push(txHash);
    if (this.status === 'pending') {
      return { status: 'pending', sender: AGENT_ACCOUNT, sponsor: FEE_PAYER, recipient: PAY_TO, amount: '1', network: CAIP2 };
    }
    if (this.status === 'rejected') {
      return { status: 'rejected', sender: AGENT_ACCOUNT, sponsor: FEE_PAYER, recipient: PAY_TO, amount: '1', network: CAIP2 };
    }
    if (this.status === 'unavailable') {
      return { status: 'unavailable', sender: AGENT_ACCOUNT, sponsor: FEE_PAYER, recipient: PAY_TO, amount: '1', network: CAIP2 };
    }
    return {
      status: 'finalized',
      failed: false,
      sender: AGENT_ACCOUNT,
      sponsor: FEE_PAYER,
      recipient: PAY_TO,
      amount: '1',
      network: CAIP2,
      blockHash: 'aa'.repeat(32),
    };
  }
}

/** Chain verifier whose first read blocks until the test releases it. */
class DeferredChainVerifier implements ChainVerifier {
  readonly calls: string[] = [];
  readonly entered: Promise<void>;
  private releaseEntered!: () => void;
  private gate: Promise<void> | null = null;
  private releaseGate: (() => void) | null = null;
  constructor() {
    this.entered = new Promise<void>((resolve) => {
      this.releaseEntered = resolve;
    });
  }
  async readTransfer(txHash: string): Promise<ChainTransferSummary> {
    this.calls.push(txHash);
    this.releaseEntered();
    if (!this.gate) {
      this.gate = new Promise<void>((resolve) => {
        this.releaseGate = resolve;
      });
    }
    await this.gate;
    return {
      status: 'finalized',
      failed: false,
      sender: AGENT_ACCOUNT,
      sponsor: FEE_PAYER,
      recipient: PAY_TO,
      amount: '1',
      network: CAIP2,
      blockHash: 'aa'.repeat(32),
    };
  }
  release(): void {
    this.releaseGate?.();
  }
}

// ── stack fixtures (real modules, in-test keys, fixed nonce) ────────────────

function makeTestKey(address = OWNER) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      return { 0: { 0: edSign(null, Buffer.from(digest), privateKey).toString('hex') } };
    },
    getSignatureCount() { return 1n; },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address, verifyKey: rawPub }) };
}

async function seedPairing(store: PairingStore, walletAddress: string, agentId: string) {
  const c = store.issueChallenge(agentId, CAIP2);
  const { signer, accountInfo } = makeTestKey(walletAddress);
  const sig = await signMessage(AccountAddress.fromBase58(walletAddress), c.message, signer as never);
  return (await store.verifyAndPair({
    agentId, walletAddress, challengeId: c.id, signature: sig, accountInfo: accountInfo as never,
    network: CAIP2, verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
  })).ok;
}

async function provisionWallet(mgr: AgenticWalletManager, owner = OWNER, agent = CALLER_AGENT_ID) {
  const { signer, accountInfo } = makeTestKey(owner);
  const challenge = createWalletChallenge({ ownerWalletAddress: owner, agentId: agent, network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(owner), challenge.message, signer as never);
  return mgr.provision({
    ownerWalletAddress: owner, agentId: agent, network: CAIP2, genesisHash: GENESIS, pairingId: 'p1',
    challenge, signature, accountInfo: accountInfo as never,
  });
}

async function grantPermission(permissions: PermissionManager, agentId: string) {
  const { signer, accountInfo } = makeTestKey();
  const challenge = permissions.issueChallenge({ walletAddress: OWNER, agentId, network: CAIP2, action: 'grant' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, signer as never);
  return permissions.grantPermission({
    walletAddress: OWNER, agentId, network: CAIP2, pairingId: 'p1',
    limits: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
    recipientAllowlist: null, policy: 'bounded_auto',
    challenge, signature, accountInfo: accountInfo as never,
  });
}

interface World {
  dir: string;
  stateDbPath: string;
  url: string;
  baseUrl: string;
  client: ReturnType<typeof createA2AClient>;
  executor: A2APaymentExecutor;
  factory: ReturnType<typeof createAgentPaymentPayloadFactory>;
  facilitator: TestFacilitator;
  chainVerifier: ChainVerifier;
  taskStore: A2ATaskStore;
  callerWalletId: string;
  close: () => Promise<void>;
}

function paymentPolicy(): PolicyEngine {
  const e = new PolicyEngine({ backend: new InMemoryPolicyBackend(), now: () => Date.now() });
  for (const agentId of [PROVIDER_AGENT_ID, CALLER_AGENT_ID]) {
    const doc = {
      schema: 'agenttrust.policy/1', policyId: 'pol.pay.reverse.' + agentId, version: '1.0.0',
      owner: OWNER, agentId, action: 'payment.authorize', resource: 'reverse_text',
      requiredCapabilities: [], requiredPermissions: [], network: CAIP2, spending: null,
      approval: 'never', validFrom: null, validUntil: null, status: 'active', effect: 'allow',
      createdAt: 1_700_000_000, updatedAt: 1_700_000_000, audit: { createdBy: OWNER, reason: 'test' },
    };
    ok(e.define(doc, { owner: OWNER }).ok, 'payment policy defined for ' + agentId);
  }
  return e;
}

async function buildWorld(opts: { chainVerifier?: ChainVerifier; facilitator?: TestFacilitator; taskToken?: string } = {}): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-rec-auth-'));
  const stateDbPath = join(dir, 'state.db');
  const now = () => Date.now();
  const pairing = new PairingStore({ now });
  await seedPairing(pairing, OWNER, CALLER_AGENT_ID);
  await seedPairing(pairing, OWNER, PROVIDER_AGENT_ID);
  const permissions = new PermissionManager({ now });
  const mgr = new AgenticWalletManager({
    store: new WalletStore({ path: stateDbPath }),
    keyStore: new InMemoryWalletKeyStore(),
    permissions,
    pairingStore: pairing,
    sponsorReadiness: () => 'ready',
    now,
  });
  const caller = await provisionWallet(mgr, OWNER, CALLER_AGENT_ID);
  const callerWalletId = (caller as { wallet: { walletId: string } }).wallet.walletId;
  mgr.recordFunding(callerWalletId, 1_000_000n, AGENT_ACCOUNT);
  mgr.recordDeploymentStatus(callerWalletId, 'step1_deployed');
  mgr.recordRecoveryStatus(callerWalletId, 'verified');
  await grantPermission(permissions, CALLER_AGENT_ID);
  ok(mgr.getPaymentReadiness(callerWalletId).ready, 'caller wallet is payment-ready (real gate)');
  const provider = await provisionWallet(mgr, OWNER, PROVIDER_AGENT_ID);
  const providerWalletId = (provider as { wallet: { walletId: string } }).wallet.walletId;
  mgr.recordFunding(providerWalletId, 1_000_000n, PAY_TO);

  const getNextNonce = async (_sender: string): Promise<number> => 7;
  const port = agentWalletsPort(mgr);
  const factory = createAgentPaymentPayloadFactory({ wallets: port, getNextNonce, now });
  const facilitator = opts.facilitator ?? new TestFacilitator();
  const policy = paymentPolicy();
  const executor = createAgentTrustPaymentExecutor({
    permissions, facilitator, createPaymentPayload: factory,
    authorize: (a: { agentId: string; ownerWalletAddress: string; network: string; payTo: string; amountMicroCcd: string; resourceUrl: string }) => {
      const d = policy.decide({ agentId: a.agentId, owner: a.ownerWalletAddress, action: 'payment.authorize', resource: 'reverse_text', network: a.network, amountMicroCcd: a.amountMicroCcd, recipient: a.payTo });
      return d.result === 'ALLOW' ? { ok: true as const } : { ok: false as const, reason: 'policy_' + d.result.toLowerCase() + ':' + d.reasonCode };
    },
  });

  const httpServer = createServer();
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;
  const baseUrl = `${origin}${a2aAgentBasePath(PROVIDER_AGENT_ID)}`;
  const card = buildAgentTrustAgentCard({ agentId: PROVIDER_AGENT_ID, origin, payTo: PAY_TO });
  const taskStore = new A2ATaskStore({ path: stateDbPath });
  const chainVerifier = opts.chainVerifier ?? new TestChainVerifier();
  const server = new A2AServer({
    agentId: PROVIDER_AGENT_ID,
    agentCard: card,
    basePath: a2aAgentBasePath(PROVIDER_AGENT_ID),
    taskStore,
    facilitator,
    payTo: PAY_TO,
    feePayer: FEE_PAYER,
    network: CAIP2,
    chainVerifier,
    policy: policy as never,
    policyOwner: OWNER,
    ...(opts.taskToken ? { taskToken: opts.taskToken } : {}),
  });
  httpServer.on('request', server.requestListener);
  return {
    dir,
    stateDbPath,
    url: origin,
    baseUrl,
    client: createA2AClient({ baseUrl }),
    executor,
    factory,
    facilitator,
    chainVerifier,
    taskStore,
    callerWalletId,
    close: () =>
      new Promise<void>((resolve) => {
        httpServer.close(() => {
          taskStore.close();
          rmSync(dir, { recursive: true, force: true });
          resolve();
        });
      }),
  };
}

// ── flow helpers ────────────────────────────────────────────────────────────

async function startPaidTask(w: World): Promise<{ taskId: string; payload: PaymentPayload }> {
  const first = await w.client.sendMessage({ text: 'abc', skillId: 'reverse_text', callerAgentId: CALLER_AGENT_ID, callerWalletId: w.callerWalletId });
  ok('task' in first, 'paid task created');
  const taskId = first.task.id;
  const requirement = parsePaymentRequired(first.task.status.message?.metadata)?.requirements;
  ok(requirement, 'payment-required carries requirements');
  const paid = await w.executor.pay({
    requirement: requirement as PaymentRequirements,
    resourceUrl: `${w.baseUrl}/tasks/${taskId}`,
    requestId: `req-${taskId}`,
    agent: { agentId: CALLER_AGENT_ID, ownerWalletAddress: OWNER, network: CAIP2 },
  });
  ok(paid.ok, 'payment succeeds');
  return { taskId, payload: paid.payload };
}

/** Detail string of the first event that recorded the payment as settled. */
function settledEventDetail(stateDbPath: string, taskId: string): string {
  const db = new DatabaseSync(stateDbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const row = db
      .prepare(
        'SELECT detail FROM a2a_task_events WHERE task_id = ? AND payment_status = ? ORDER BY rowid ASC LIMIT 1',
      )
      .get(taskId, 'settled') as { detail: string } | undefined;
    return row?.detail ?? '';
  } finally {
    db.close();
  }
}

async function submitPayment(w: World, taskId: string, payload: PaymentPayload, client: ReturnType<typeof createA2AClient> = w.client) {
  return client.sendMessage({
    text: 'Payment submitted.',
    skillId: 'reverse_text',
    taskId,
    callerAgentId: CALLER_AGENT_ID,
    callerWalletId: w.callerWalletId,
    metadata: buildPaymentSubmittedMetadata(payload),
  });
}

/** Build a signed envelope directly for a task's requirements (no facilitator settle anywhere yet). */
async function buildDirectPayload(w: World, taskId: string, requirement: PaymentRequirements): Promise<PaymentPayload> {
  const built = await w.factory(requirement, { agentId: CALLER_AGENT_ID, ownerWalletAddress: OWNER, network: CAIP2 });
  ok(built.ok, 'factory builds the signed payload');
  return {
    x402Version: 2,
    accepted: requirement,
    payload: (built as { payload: unknown }).payload,
    resource: { url: `${w.baseUrl}/tasks/${taskId}` },
    requestId: 'req-direct',
    agentId: CALLER_AGENT_ID,
    walletId: (built as { walletId: string }).walletId,
  } as unknown as PaymentPayload;
}

/**
 * Drive a paid task to INPUT_REQUIRED/submitted with the chain gate
 * pending, then write the durable state a stop between settlement and
 * completion leaves behind: paymentStatus 'settled', task still
 * INPUT_REQUIRED, digest + tx hash stored.
 */
async function simulateSettledIncomplete(w: World, chain: MutableChainVerifier): Promise<{ taskId: string; payload: PaymentPayload }> {
  chain.status = 'pending';
  const { taskId, payload } = await startPaidTask(w);
  const first = await submitPayment(w, taskId, payload);
  ok('task' in first, 'submission returns a task');
  eq(first.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'pending chain leaves the task awaiting payment');
  eq(w.taskStore.get(taskId)?.paymentStatus, 'submitted', 'payment recorded as submitted');
  ok(w.taskStore.get(taskId)?.txHash, 'settle hash stored durably');
  eq(w.facilitator.settleCalls, 2, 'two settles so far (client executor + server)');
  w.taskStore.recordPayment(taskId, {
    paymentStatus: 'settled',
    detail: 'simulated stop between settlement and completion: settled, skill never ran',
  });
  eq(w.taskStore.get(taskId)?.paymentStatus, 'settled', 'simulated record is settled');
  eq(w.taskStore.get(taskId)?.taskState, 'TASK_STATE_INPUT_REQUIRED', 'simulated record is still INPUT_REQUIRED');
  return { taskId, payload };
}

/** Point the stored skill at another implementation (test-only direct store write). */
function setStoredSkillId(stateDbPath: string, taskId: string, skillId: string): void {
  const db = new DatabaseSync(stateDbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const changed = db.prepare('UPDATE a2a_tasks SET skill_id = ? WHERE task_id = ?').run(skillId, taskId).changes;
    eq(changed, 1, 'stored skill id updated');
  } finally {
    db.close();
  }
}

// ── attribution ─────────────────────────────────────────────────────────────

test('attribution: the facilitator list verifies the asserted identity and the record says so', async () => {
  const facilitator = new TestFacilitator();
  facilitator.listMode = 'match';
  const w = await buildWorld({ facilitator });
  try {
    const result = await sendTaskWithPayment(w.client, {
      text: 'abc',
      skillId: 'reverse_text',
      agent: { agentId: CALLER_AGENT_ID, ownerWalletAddress: OWNER, network: CAIP2 },
      walletId: w.callerWalletId,
      payment: w.executor,
      expectedPayTo: PAY_TO,
    });
    ok(result.paid, 'paid task reports paid:true');
    eq(result.task.status.state, 'TASK_STATE_COMPLETED', 'paid task completes');
    ok(facilitator.listCalls >= 1, 'the facilitator list was consulted');
    const record = w.taskStore.get(result.task.id);
    eq(record?.attributionStatus, 'verified', 'record marks the attribution verified');
    const settledDetail = settledEventDetail(w.stateDbPath, result.task.id);
    ok(settledDetail.includes('verified against the facilitator list'), `record detail names the list verification (got: ${settledDetail})`);
  } finally {
    await w.close();
  }
});

test('attribution: no matching list row leaves the attribution caller-asserted, payment still completes', async () => {
  const facilitator = new TestFacilitator();
  facilitator.listMode = 'absent';
  const w = await buildWorld({ facilitator });
  try {
    const result = await sendTaskWithPayment(w.client, {
      text: 'abc',
      skillId: 'reverse_text',
      agent: { agentId: CALLER_AGENT_ID, ownerWalletAddress: OWNER, network: CAIP2 },
      walletId: w.callerWalletId,
      payment: w.executor,
      expectedPayTo: PAY_TO,
    });
    ok(result.paid, 'paid task reports paid:true');
    eq(result.task.status.state, 'TASK_STATE_COMPLETED', 'paid task completes on the chain gate alone');
    const record = w.taskStore.get(result.task.id);
    eq(record?.attributionStatus, 'caller-asserted', 'record marks the attribution caller-asserted, never verified');
    const settledDetail = settledEventDetail(w.stateDbPath, result.task.id);
    ok(settledDetail.includes('caller-asserted'), `record detail names the unverified attribution (got: ${settledDetail})`);
  } finally {
    await w.close();
  }
});

test('attribution: a list that attributes the payment to someone else leaves it caller-asserted', async () => {
  const facilitator = new TestFacilitator();
  facilitator.listMode = 'mismatch';
  const w = await buildWorld({ facilitator });
  try {
    const result = await sendTaskWithPayment(w.client, {
      text: 'abc',
      skillId: 'reverse_text',
      agent: { agentId: CALLER_AGENT_ID, ownerWalletAddress: OWNER, network: CAIP2 },
      walletId: w.callerWalletId,
      payment: w.executor,
      expectedPayTo: PAY_TO,
    });
    ok(result.paid, 'paid task reports paid:true');
    eq(w.taskStore.get(result.task.id)?.attributionStatus, 'caller-asserted', 'mismatching list row does not verify the attribution');
  } finally {
    await w.close();
  }
});

test('attribution: no list endpoint leaves the attribution caller-asserted, payment still completes', async () => {
  const facilitator = new TestFacilitator({ hasList: false });
  const w = await buildWorld({ facilitator });
  try {
    const result = await sendTaskWithPayment(w.client, {
      text: 'abc',
      skillId: 'reverse_text',
      agent: { agentId: CALLER_AGENT_ID, ownerWalletAddress: OWNER, network: CAIP2 },
      walletId: w.callerWalletId,
      payment: w.executor,
      expectedPayTo: PAY_TO,
    });
    ok(result.paid, 'paid task reports paid:true');
    eq(w.taskStore.get(result.task.id)?.attributionStatus, 'caller-asserted', 'unavailable list leaves the attribution caller-asserted');
  } finally {
    await w.close();
  }
});

test('attribution: a list row without a transaction hash does not verify the attribution', async () => {
  const facilitator = new TestFacilitator();
  facilitator.listMode = 'noTxHash';
  const w = await buildWorld({ facilitator });
  try {
    const result = await sendTaskWithPayment(w.client, {
      text: 'abc',
      skillId: 'reverse_text',
      agent: { agentId: CALLER_AGENT_ID, ownerWalletAddress: OWNER, network: CAIP2 },
      walletId: w.callerWalletId,
      payment: w.executor,
      expectedPayTo: PAY_TO,
    });
    ok(result.paid, 'paid task reports paid:true');
    eq(result.task.status.state, 'TASK_STATE_COMPLETED', 'paid task completes on the chain gate alone');
    eq(
      w.taskStore.get(result.task.id)?.attributionStatus,
      'caller-asserted',
      'a hash-less list row cannot prove the same settlement',
    );
  } finally {
    await w.close();
  }
});

test('attribution: a detail record naming another caller is ignored; the list decides', async () => {
  const facilitator = new TestFacilitator();
  facilitator.listMode = 'match';
  facilitator.detailAttribution = { agentId: 'someone-else', walletId: 'w-someone-else' };
  const w = await buildWorld({ facilitator });
  try {
    const result = await sendTaskWithPayment(w.client, {
      text: 'abc',
      skillId: 'reverse_text',
      agent: { agentId: CALLER_AGENT_ID, ownerWalletAddress: OWNER, network: CAIP2 },
      walletId: w.callerWalletId,
      payment: w.executor,
      expectedPayTo: PAY_TO,
    });
    ok(result.paid, 'paid task reports paid:true');
    eq(result.task.status.state, 'TASK_STATE_COMPLETED', 'a stray detail attribution does not fail the task');
    eq(w.taskStore.get(result.task.id)?.attributionStatus, 'verified', 'the list, not the detail, verifies the attribution');
  } finally {
    await w.close();
  }
});

// ── settled-but-incomplete recovery ──────────────────────────────────────────

test('recovery: a settled-but-incomplete task completes on resubmission without a second settle', async () => {
  const chain = new MutableChainVerifier();
  const w = await buildWorld({ chainVerifier: chain });
  try {
    const { taskId, payload } = await simulateSettledIncomplete(w, chain);
    chain.status = 'finalized';
    const second = await submitPayment(w, taskId, payload);
    ok('task' in second, 'resubmission returns a task');
    eq(second.task.status.state, 'TASK_STATE_COMPLETED', 'task recovers to COMPLETED from the chain evidence');
    eq(w.facilitator.settleCalls, 2, 'no second settle on recovery');
    eq(w.facilitator.records.size, 1, 'still exactly one settlement recorded');
    eq(w.taskStore.get(taskId)?.paymentStatus, 'settled', 'payment recorded as settled');
  } finally {
    await w.close();
  }
});

test('recovery: a skill that throws after settle leaves a recoverable task; a later resubmission completes it', async () => {
  const chain = new MutableChainVerifier();
  const w = await buildWorld({ chainVerifier: chain });
  try {
    const { taskId, payload } = await simulateSettledIncomplete(w, chain);
    // The skill the record names is gone by execution time (removed
    // from the catalog between settlement and completion).
    setStoredSkillId(w.stateDbPath, taskId, 'no-such-skill');
    chain.status = 'finalized';
    const thrown = await submitPayment(w, taskId, payload);
    ok('task' in thrown, 'resubmission returns a task');
    eq(thrown.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'thrown skill leaves the task awaiting payment');
    eq(w.taskStore.get(taskId)?.paymentStatus, 'settled', 'payment stays recorded settled');
    eq(w.facilitator.settleCalls, 2, 'no second settle when the skill throws');
    const waitingText = String(thrown.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '');
    ok(waitingText.includes('could not run'), `waiting task names the post-settle execution failure (got: ${waitingText})`);
    // The skill is back: resubmitting the same payload recovers it.
    setStoredSkillId(w.stateDbPath, taskId, 'reverse_text');
    const recovered = await submitPayment(w, taskId, payload);
    ok('task' in recovered, 'recovery resubmission returns a task');
    eq(recovered.task.status.state, 'TASK_STATE_COMPLETED', 'task completes once the skill runs');
    eq(w.facilitator.settleCalls, 2, 'still no second settle after recovery');
    eq(w.facilitator.records.size, 1, 'still exactly one settlement recorded');
  } finally {
    await w.close();
  }
});

test('recovery: a settled resubmission with unconfirmable chain evidence does not settle again', async () => {
  const chain = new MutableChainVerifier();
  const w = await buildWorld({ chainVerifier: chain });
  try {
    const { taskId, payload } = await simulateSettledIncomplete(w, chain);
    chain.status = 'unavailable';
    const second = await submitPayment(w, taskId, payload);
    ok('task' in second, 'resubmission returns a task');
    eq(second.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'unconfirmable evidence leaves the task awaiting payment');
    eq(w.taskStore.get(taskId)?.paymentStatus, 'settled', 'payment stays recorded settled');
    eq(w.facilitator.settleCalls, 2, 'no second settle when the chain cannot re-confirm');
    const message = String(second.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '');
    ok(message.includes('could not be re-confirmed'), `waiting message names the re-confirmation failure (got: ${message})`);
  } finally {
    await w.close();
  }
});

test('recovery: a settled task resubmitted with a different payload is refused without settling', async () => {
  const chain = new MutableChainVerifier();
  const w = await buildWorld({ chainVerifier: chain });
  try {
    const { taskId, payload } = await simulateSettledIncomplete(w, chain);
    const mutated = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
    (mutated['payload'] as Record<string, unknown>)['probe'] = 'different-payment';
    notOk(a2aPaymentDigest(mutated) === a2aPaymentDigest(payload), 'mutated payload has a different digest');
    chain.status = 'finalized';
    let threw = false;
    let code: number | undefined;
    let message = '';
    try {
      await submitPayment(w, taskId, mutated as unknown as PaymentPayload);
    } catch (e) {
      threw = true;
      code = (e as { code?: number }).code;
      message = (e as Error).message;
    }
    ok(threw, 'resubmission with a different payload throws');
    eq(code, -32602, 'different-payload resubmission is -32602');
    ok(message.includes('already settled for a different payment'), `refusal names the settled payment (got: ${message})`);
    eq(w.facilitator.settleCalls, 2, 'no settle was attempted for the refused payload');
    eq(w.taskStore.get(taskId)?.paymentStatus, 'settled', 'record still says settled');
  } finally {
    await w.close();
  }
});

// ── concurrency + cancellation ──────────────────────────────────────────────

test('concurrency: a cancel arriving during verification is not overwritten by completion', async () => {
  const chain = new DeferredChainVerifier();
  const w = await buildWorld({ chainVerifier: chain });
  try {
    const { taskId, payload } = await startPaidTask(w);
    const submitted = submitPayment(w, taskId, payload);
    await chain.entered;
    const canceled = await w.client.cancelTask(taskId);
    eq(canceled.status.state, 'TASK_STATE_CANCELED', 'cancel lands during the verification window');
    chain.release();
    const result = await submitted;
    ok('task' in result, 'submission returns a task');
    eq(result.task.status.state, 'TASK_STATE_CANCELED', 'the submission answer is the canceled task, not COMPLETED');
    const record = w.taskStore.get(taskId);
    eq(record?.taskState, 'TASK_STATE_CANCELED', 'record stays CANCELED');
    eq(record?.paymentStatus, 'settled', 'the settled payment stays recorded (it did settle)');
    ok(record?.txHash, 'the settlement tx hash stays recorded');
    const storedTask = record ? w.taskStore.taskOf(record) : null;
    eq(storedTask?.artifacts?.length ?? 0, 0, 'the skill never produced an artifact for the canceled task');
    notOk(w.taskStore.events(taskId).some((e) => e.toState === 'TASK_STATE_COMPLETED'), 'no COMPLETED transition was ever written');
    eq(w.facilitator.settleCalls, 1, 'exactly one settle (the client executor; the server skipped its own from the chain evidence)');
  } finally {
    await w.close();
  }
});

test('concurrency: two concurrent submissions settle and execute exactly once', async () => {
  const w = await buildWorld();
  try {
    // Build the signed envelope directly, so no settle exists anywhere yet.
    const first = await w.client.sendMessage({ text: 'abc', skillId: 'reverse_text', callerAgentId: CALLER_AGENT_ID, callerWalletId: w.callerWalletId });
    ok('task' in first, 'paid task created');
    const taskId = first.task.id;
    const requirement = parsePaymentRequired(first.task.status.message?.metadata)?.requirements;
    ok(requirement, 'payment-required carries requirements');
    const payload = await buildDirectPayload(w, taskId, requirement as PaymentRequirements);
    eq(w.facilitator.settleCalls, 0, 'nothing settled yet');
    const [a, b] = await Promise.allSettled([
      submitPayment(w, taskId, payload),
      submitPayment(w, taskId, payload),
    ]);
    const fulfilled = [a, b].filter((r) => r.status === 'fulfilled');
    const rejected = [a, b].filter((r) => r.status === 'rejected');
    eq(fulfilled.length, 1, 'exactly one submission proceeds');
    eq(rejected.length, 1, 'exactly one submission is refused');
    const winner = (fulfilled[0] as PromiseFulfilledResult<{ task: { status: { state: string } } }>).value;
    eq(winner.task.status.state, 'TASK_STATE_COMPLETED', 'the winning submission completes');
    const loser = rejected[0] as PromiseRejectedResult;
    eq((loser.reason as { code?: number }).code, -32602, 'the losing submission is refused -32602 (terminal task)');
    eq(w.facilitator.settleCalls, 1, 'the server settled exactly once');
    eq(w.facilitator.records.size, 1, 'exactly one settlement recorded');
  } finally {
    await w.close();
  }
});

test('concurrency: canceling a terminal task is refused; a second cancel stays canceled', async () => {
  const w = await buildWorld();
  try {
    const sent = await w.client.sendMessage({ text: 'hello', skillId: 'echo', callerAgentId: CALLER_AGENT_ID, callerWalletId: w.callerWalletId });
    ok('task' in sent, 'free skill returns a task');
    eq(sent.task.status.state, 'TASK_STATE_COMPLETED', 'echo completes');
    let threw = false;
    let code: number | undefined;
    try {
      await w.client.cancelTask(sent.task.id);
    } catch (e) {
      threw = true;
      code = (e as { code?: number }).code;
    }
    ok(threw, 'canceling a completed task throws');
    eq(code, -32002, 'canceling a completed task is -32002 (not cancelable)');
    const first = await w.client.sendMessage({ text: 'abc', skillId: 'reverse_text', callerAgentId: CALLER_AGENT_ID, callerWalletId: w.callerWalletId });
    ok('task' in first, 'paid task created');
    const canceled = await w.client.cancelTask(first.task.id);
    eq(canceled.status.state, 'TASK_STATE_CANCELED', 'first cancel moves INPUT_REQUIRED to CANCELED');
    let threwAgain = false;
    try {
      await w.client.cancelTask(first.task.id);
    } catch (e) {
      threwAgain = true;
      code = (e as { code?: number }).code;
    }
    ok(threwAgain, 'canceling an already-canceled task throws');
    eq(code, -32002, 'second cancel is -32002 (not cancelable)');
    eq(w.taskStore.get(first.task.id)?.taskState, 'TASK_STATE_CANCELED', 'record stays CANCELED');
  } finally {
    await w.close();
  }
});

// ── task API access control ─────────────────────────────────────────────────

test('access: task calls without the configured token are refused; the AgentCard stays public', async () => {
  const w = await buildWorld({ taskToken: TASK_TOKEN });
  try {
    const card = await w.client.discoverCard();
    ok(card.skills.some((s) => s.id === 'echo'), 'AgentCard is public without a token');
    let message = '';
    try {
      await w.client.sendMessage({ text: 'hello', skillId: 'echo', callerAgentId: CALLER_AGENT_ID, callerWalletId: w.callerWalletId });
    } catch (e) {
      message = (e as Error).message;
    }
    ok(message.includes('401'), `unauthenticated SendMessage is refused with 401 (got: ${message})`);
    const listRes = await fetch(`${w.url}/api/a2a/tasks`);
    eq(listRes.status, 401, 'unauthenticated tasks list is 401');
    const listBody = (await listRes.json()) as Record<string, unknown>;
    eq(listBody['error'], 'unauthorized', 'unauthenticated tasks list names unauthorized');
  } finally {
    await w.close();
  }
});

test('access: the correct token works and a wrong token is refused', async () => {
  const w = await buildWorld({ taskToken: TASK_TOKEN });
  try {
    const authed = createA2AClient({ baseUrl: w.baseUrl, taskToken: TASK_TOKEN });
    const sent = await authed.sendMessage({ text: 'hello', skillId: 'echo', callerAgentId: CALLER_AGENT_ID, callerWalletId: w.callerWalletId });
    ok('task' in sent, 'authenticated SendMessage returns a task');
    eq(sent.task.status.state, 'TASK_STATE_COMPLETED', 'authenticated free skill completes');
    const listed = await authed.listTasks({});
    ok(listed.tasks.some((t) => t.id === sent.task.id), 'authenticated ListTasks sees the task');
    const wrong = createA2AClient({ baseUrl: w.baseUrl, taskToken: 'wrong-token' });
    let message = '';
    try {
      await wrong.sendMessage({ text: 'hello', skillId: 'echo', callerAgentId: CALLER_AGENT_ID, callerWalletId: w.callerWalletId });
    } catch (e) {
      message = (e as Error).message;
    }
    ok(message.includes('401'), `wrong-token SendMessage is refused with 401 (got: ${message})`);
    const detailRes = await fetch(`${w.url}/api/a2a/tasks/${sent.task.id}`, {
      headers: { authorization: `Bearer ${TASK_TOKEN}` },
    });
    eq(detailRes.status, 200, 'authenticated task detail is 200');
    const detailWrong = await fetch(`${w.url}/api/a2a/tasks/${sent.task.id}`, {
      headers: { authorization: 'Bearer wrong-token' },
    });
    eq(detailWrong.status, 401, 'wrong-token task detail is 401');
  } finally {
    await w.close();
  }
});

test('access: listing defaults to the server provider; cross-provider listing needs authentication', async () => {
  const w = await buildWorld();
  try {
    const own = await w.client.sendMessage({ text: 'hello', skillId: 'echo', callerAgentId: CALLER_AGENT_ID, callerWalletId: w.callerWalletId });
    ok('task' in own, 'own-provider task created');
    // A task from another provider sharing the same state DB.
    w.taskStore.create({
      task: {
        id: 'foreign-task-1',
        contextId: 'ctx-foreign',
        status: { state: 'TASK_STATE_COMPLETED', timestamp: new Date().toISOString() },
        history: [],
      },
      callerAgentId: 'agent-9',
      providerAgentId: FOREIGN_PROVIDER_ID,
      walletId: null,
      skillId: 'echo',
      paymentStatus: 'not_required',
    });
    const listed = await w.client.listTasks({});
    ok(listed.tasks.some((t) => t.id === own.task.id), 'default listing sees the own-provider task');
    notOk(listed.tasks.some((t) => t.id === 'foreign-task-1'), 'default listing never returns another provider task');
    const listAll = await fetch(`${w.url}/api/a2a/tasks`);
    eq(listAll.status, 200, 'tasks API list is 200');
    const listBody = (await listAll.json()) as Record<string, unknown>;
    notOk(((listBody['tasks'] as Array<Record<string, unknown>>) ?? []).some((r) => r['taskId'] === 'foreign-task-1'), 'tasks API without a filter never returns another provider task');
    let threw = false;
    let code: number | undefined;
    try {
      await w.client.listTasks({ providerAgentId: FOREIGN_PROVIDER_ID } as never);
    } catch (e) {
      threw = true;
      code = (e as { code?: number }).code;
    }
    ok(threw, 'unauthenticated cross-provider listing throws');
    eq(code, -32005, 'unauthenticated cross-provider listing is -32005 (unauthorized)');
    let getThrew = false;
    try {
      await w.client.getTask('foreign-task-1');
    } catch (e) {
      getThrew = true;
      code = (e as { code?: number }).code;
    }
    ok(getThrew, 'reading another provider task throws');
    eq(code, -32001, 'reading another provider task is -32001 (not found)');
    const foreignDetail = await fetch(`${w.url}/api/a2a/tasks/foreign-task-1`);
    eq(foreignDetail.status, 404, 'tasks API detail for another provider task is 404');
  } finally {
    await w.close();
  }
});

test('access: an authenticated cross-provider filter is refused', async () => {
  const w = await buildWorld({ taskToken: TASK_TOKEN });
  try {
    w.taskStore.create({
      task: {
        id: 'foreign-task-2',
        contextId: 'ctx-foreign-2',
        status: { state: 'TASK_STATE_COMPLETED', timestamp: new Date().toISOString() },
        history: [],
      },
      callerAgentId: 'agent-9',
      providerAgentId: FOREIGN_PROVIDER_ID,
      walletId: null,
      skillId: 'echo',
      paymentStatus: 'not_required',
    });
    const authed = createA2AClient({ baseUrl: w.baseUrl, taskToken: TASK_TOKEN });
    // An authenticated listing for another provider is refused: the
    // token authenticates the caller as this server's provider, it
    // never widens the scope.
    let threw = false;
    let code: number | undefined;
    try {
      await authed.listTasks({ providerAgentId: FOREIGN_PROVIDER_ID } as never);
    } catch (e) {
      threw = true;
      code = (e as { code?: number }).code;
    }
    ok(threw, 'authenticated cross-provider listing throws');
    eq(code, -32005, 'authenticated cross-provider listing is -32005 (unauthorized)');
    const own = await authed.listTasks({});
    notOk(own.tasks.some((t) => t.id === 'foreign-task-2'), 'default listing still scopes to the own provider');
    // Authenticated reads and cancels of another provider's task are
    // refused the same way.
    let getThrew = false;
    try {
      await authed.getTask('foreign-task-2');
    } catch (e) {
      getThrew = true;
      code = (e as { code?: number }).code;
    }
    ok(getThrew, 'authenticated read of another provider task throws');
    eq(code, -32001, 'authenticated read of another provider task is -32001 (not found)');
    let cancelThrew = false;
    try {
      await authed.cancelTask('foreign-task-2');
    } catch (e) {
      cancelThrew = true;
      code = (e as { code?: number }).code;
    }
    ok(cancelThrew, 'authenticated cancel of another provider task throws');
    eq(code, -32001, 'authenticated cancel of another provider task is -32001 (not found)');
    // The durable-task read API answers the same denials.
    const crossApi = await fetch(`${w.url}/api/a2a/tasks?providerAgentId=${FOREIGN_PROVIDER_ID}`, {
      headers: { authorization: `Bearer ${TASK_TOKEN}` },
    });
    eq(crossApi.status, 403, 'authenticated cross-provider tasks API is 403');
    const crossDetail = await fetch(`${w.url}/api/a2a/tasks/foreign-task-2`, {
      headers: { authorization: `Bearer ${TASK_TOKEN}` },
    });
    eq(crossDetail.status, 404, 'authenticated cross-provider task detail is 404');
  } finally {
    await w.close();
  }
});

test('access: the owning provider can still cancel its own task', async () => {
  const w = await buildWorld({ taskToken: TASK_TOKEN });
  try {
    const authed = createA2AClient({ baseUrl: w.baseUrl, taskToken: TASK_TOKEN });
    // A paid task awaiting payment is non-terminal, so its owner can cancel it.
    const first = await authed.sendMessage({
      text: 'abc',
      skillId: 'reverse_text',
      callerAgentId: CALLER_AGENT_ID,
      callerWalletId: w.callerWalletId,
    });
    ok('task' in first, 'paid task created');
    eq(first.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'paid task awaits payment');
    const canceled = await authed.cancelTask(first.task.id);
    eq(canceled.status.state, 'TASK_STATE_CANCELED', 'own-provider cancel succeeds');
    const again = await authed.getTask(first.task.id);
    eq(again.status.state, 'TASK_STATE_CANCELED', 'canceled task stays canceled');
  } finally {
    await w.close();
  }
});

test('access: the pairing mount requires a live session when sessions are wired', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-mount-auth-'));
  const stateDbPath = join(dir, 'state.db');
  const taskStore = new A2ATaskStore({ path: stateDbPath });
  taskStore.create({
    task: {
      id: 'mount-task-1',
      contextId: 'ctx-mount',
      status: { state: 'TASK_STATE_COMPLETED', timestamp: new Date().toISOString() },
      history: [],
    },
    callerAgentId: CALLER_AGENT_ID,
    providerAgentId: PROVIDER_AGENT_ID,
    walletId: 'w-1',
    skillId: 'echo',
    paymentStatus: 'not_required',
  });
  const sessions = new SessionManager();
  const handler = createPairingHandler({
    store: new PairingStore({ now: () => Date.now() }),
    session: new WalletSession(),
    sessions,
    getAccountInfo: async () => null,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
    config: { network: CAIP2, defaultAgentId: PROVIDER_AGENT_ID },
    a2aTasks: taskStore,
  });
  const httpServer = createServer();
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;
  httpServer.on('request', handler);
  const { token } = sessions.createSession({ walletAddress: OWNER, agentId: PROVIDER_AGENT_ID, network: CAIP2, pairingId: 'p1' });
  try {
    const anon = await fetch(`${origin}/api/a2a/tasks`);
    eq(anon.status, 401, 'mount without a session is 401');
    const wrong = await fetch(`${origin}/api/a2a/tasks`, { headers: { authorization: 'Bearer wrong-token' } });
    eq(wrong.status, 401, 'mount with a wrong session token is 401');
    const authed = await fetch(`${origin}/api/a2a/tasks`, { headers: { authorization: `Bearer ${token}` } });
    eq(authed.status, 200, 'mount with a live session is 200');
    const body = (await authed.json()) as Record<string, unknown>;
    ok(((body['tasks'] as Array<Record<string, unknown>>) ?? []).some((r) => r['taskId'] === 'mount-task-1'), 'mount with a live session returns the task');
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    taskStore.close();
    sessions.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('access: the pairing mount scopes reads to the session agent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-mount-scope-'));
  const stateDbPath = join(dir, 'state.db');
  const taskStore = new A2ATaskStore({ path: stateDbPath });
  taskStore.create({
    task: {
      id: 'mount-task-a',
      contextId: 'ctx-mount-a',
      status: { state: 'TASK_STATE_COMPLETED', timestamp: new Date().toISOString() },
      history: [],
    },
    callerAgentId: CALLER_AGENT_ID,
    providerAgentId: PROVIDER_AGENT_ID,
    walletId: 'w-1',
    skillId: 'echo',
    paymentStatus: 'not_required',
  });
  taskStore.create({
    task: {
      id: 'mount-task-b',
      contextId: 'ctx-mount-b',
      status: { state: 'TASK_STATE_COMPLETED', timestamp: new Date().toISOString() },
      history: [],
    },
    callerAgentId: 'agent-9',
    providerAgentId: FOREIGN_PROVIDER_ID,
    walletId: 'w-2',
    skillId: 'echo',
    paymentStatus: 'not_required',
  });
  const sessions = new SessionManager();
  const handler = createPairingHandler({
    store: new PairingStore({ now: () => Date.now() }),
    session: new WalletSession(),
    sessions,
    getAccountInfo: async () => null,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
    config: { network: CAIP2, defaultAgentId: PROVIDER_AGENT_ID },
    a2aTasks: taskStore,
  });
  const httpServer = createServer();
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;
  httpServer.on('request', handler);
  const { token: tokenA } = sessions.createSession({ walletAddress: OWNER, agentId: PROVIDER_AGENT_ID, network: CAIP2, pairingId: 'p1' });
  const { token: tokenB, session: sessionB } = sessions.createSession({ walletAddress: OWNER, agentId: FOREIGN_PROVIDER_ID, network: CAIP2, pairingId: 'p2' });
  const { token: tokenUnbound } = sessions.createSession({ walletAddress: OWNER, agentId: '', network: CAIP2, pairingId: 'p3' });
  const listIds = async (token: string, query = ''): Promise<{ status: number; ids: string[] }> => {
    const res = await fetch(`${origin}/api/a2a/tasks${query}`, { headers: { authorization: `Bearer ${token}` } });
    const body = (await res.json()) as Record<string, unknown>;
    return { status: res.status, ids: ((body['tasks'] as Array<Record<string, unknown>>) ?? []).map((r) => String(r['taskId'])) };
  };
  try {
    // A session sees only its own provider's tasks by default.
    const listB = await listIds(tokenB);
    eq(listB.status, 200, 'session B list is 200');
    ok(listB.ids.includes('mount-task-b'), 'session B list returns its own task');
    notOk(listB.ids.includes('mount-task-a'), 'session B list never returns another provider task');
    const listA = await listIds(tokenA);
    eq(listA.status, 200, 'session A list is 200');
    ok(listA.ids.includes('mount-task-a'), 'session A list returns its own task');
    notOk(listA.ids.includes('mount-task-b'), 'session A list never returns another provider task');
    // Naming another provider in the request does not widen the scope.
    const crossB = await listIds(tokenB, `?providerAgentId=${PROVIDER_AGENT_ID}`);
    eq(crossB.status, 403, 'session B listing the default provider is 403');
    const crossA = await listIds(tokenA, `?providerAgentId=${FOREIGN_PROVIDER_ID}`);
    eq(crossA.status, 403, 'session A listing the other provider is 403');
    // Naming its own provider still works.
    const ownB = await listIds(tokenB, `?providerAgentId=${FOREIGN_PROVIDER_ID}`);
    eq(ownB.status, 200, 'session B listing its own provider is 200');
    ok(ownB.ids.includes('mount-task-b'), 'session B own-provider filter returns its own task');
    // Single-task reads are scoped the same way.
    const detailB = await fetch(`${origin}/api/a2a/tasks/mount-task-b`, { headers: { authorization: `Bearer ${tokenB}` } });
    eq(detailB.status, 200, 'session B detail of its own task is 200');
    const detailCross = await fetch(`${origin}/api/a2a/tasks/mount-task-a`, { headers: { authorization: `Bearer ${tokenB}` } });
    eq(detailCross.status, 404, 'session B detail of another provider task is 404');
    const detailCrossA = await fetch(`${origin}/api/a2a/tasks/mount-task-b`, { headers: { authorization: `Bearer ${tokenA}` } });
    eq(detailCrossA.status, 404, 'session A detail of another provider task is 404');
    // A live session with no provider binding is denied, not defaulted.
    const unboundList = await listIds(tokenUnbound);
    eq(unboundList.status, 403, 'unbound session list is 403');
    const unboundDetail = await fetch(`${origin}/api/a2a/tasks/mount-task-a`, { headers: { authorization: `Bearer ${tokenUnbound}` } });
    eq(unboundDetail.status, 404, 'unbound session detail is 404');
    // A revoked session is denied outright.
    ok(sessions.revokeSession(sessionB.id), 'session B revokes');
    const revoked = await listIds(tokenB);
    eq(revoked.status, 401, 'revoked session list is 401');
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    taskStore.close();
    sessions.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('access: a session that lapses before scope resolution cannot fall back to the default provider', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-mount-lapse-'));
  const stateDbPath = join(dir, 'state.db');
  const taskStore = new A2ATaskStore({ path: stateDbPath });
  taskStore.create({
    task: {
      id: 'mount-task-a',
      contextId: 'ctx-mount-a',
      status: { state: 'TASK_STATE_COMPLETED', timestamp: new Date().toISOString() },
      history: [],
    },
    callerAgentId: CALLER_AGENT_ID,
    providerAgentId: PROVIDER_AGENT_ID,
    walletId: 'w-1',
    skillId: 'echo',
    paymentStatus: 'not_required',
  });
  // A session source that answers live once (the gate check) and revoked
  // afterwards: the session lapsed between authorization and scope
  // resolution. Deterministic — no clock, no sleep, no race.
  let resolves = 0;
  const lapsingSessions = {
    resolveSession(): SessionResolveResult {
      resolves += 1;
      if (resolves === 1) {
        return { ok: true, session: { agentId: PROVIDER_AGENT_ID } as SessionRecord };
      }
      return { ok: false, reason: 'session_revoked' };
    },
  } as unknown as SessionManager;
  const handler = createPairingHandler({
    store: new PairingStore({ now: () => Date.now() }),
    session: new WalletSession(),
    sessions: lapsingSessions,
    getAccountInfo: async () => null,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
    config: { network: CAIP2, defaultAgentId: PROVIDER_AGENT_ID },
    a2aTasks: taskStore,
  });
  const httpServer = createServer();
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;
  httpServer.on('request', handler);
  try {
    const list = await fetch(`${origin}/api/a2a/tasks`, { headers: { authorization: 'Bearer lapse-token-1' } });
    eq(list.status, 403, 'lapsed session list is 403, not the default provider fallback');
    const body = (await list.json()) as Record<string, unknown>;
    eq(body['error'], 'cross_provider_forbidden', 'lapsed session list names cross_provider_forbidden');
    notOk(JSON.stringify(body).includes('mount-task-a'), 'lapsed session list leaks no default-provider task');
    eq(resolves, 2, 'the list request resolved the session twice (gate, then scope)');
    // Reset the lapse so the detail request passes its gate check and
    // reaches scope resolution with a lapsed session, as the list did.
    resolves = 0;
    const detail = await fetch(`${origin}/api/a2a/tasks/mount-task-a`, { headers: { authorization: 'Bearer lapse-token-1' } });
    eq(detail.status, 404, 'lapsed session detail is 404');
    eq(resolves, 2, 'the detail request resolved the session twice (gate, then scope)');
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    taskStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('access: an expired session is denied on the pairing mount', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-mount-expired-'));
  const stateDbPath = join(dir, 'state.db');
  const taskStore = new A2ATaskStore({ path: stateDbPath });
  taskStore.create({
    task: {
      id: 'mount-task-1',
      contextId: 'ctx-mount',
      status: { state: 'TASK_STATE_COMPLETED', timestamp: new Date().toISOString() },
      history: [],
    },
    callerAgentId: CALLER_AGENT_ID,
    providerAgentId: PROVIDER_AGENT_ID,
    walletId: 'w-1',
    skillId: 'echo',
    paymentStatus: 'not_required',
  });
  // Fake clock: the session is created live, then the clock moves past
  // its expiry. Deterministic — no sleep, no real-time wait.
  let clockMs = Date.now();
  const sessions = new SessionManager({ now: () => clockMs });
  const handler = createPairingHandler({
    store: new PairingStore({ now: () => Date.now() }),
    session: new WalletSession(),
    sessions,
    getAccountInfo: async () => null,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
    config: { network: CAIP2, defaultAgentId: PROVIDER_AGENT_ID },
    a2aTasks: taskStore,
  });
  const httpServer = createServer();
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;
  httpServer.on('request', handler);
  const { token } = sessions.createSession({ walletAddress: OWNER, agentId: PROVIDER_AGENT_ID, network: CAIP2, pairingId: 'p1', ttlSeconds: 60 });
  try {
    const live = await fetch(`${origin}/api/a2a/tasks`, { headers: { authorization: `Bearer ${token}` } });
    eq(live.status, 200, 'live session list is 200 before expiry');
    clockMs += 61_000;
    const expired = await fetch(`${origin}/api/a2a/tasks`, { headers: { authorization: `Bearer ${token}` } });
    eq(expired.status, 401, 'expired session list is 401');
    const expiredDetail = await fetch(`${origin}/api/a2a/tasks/mount-task-1`, { headers: { authorization: `Bearer ${token}` } });
    eq(expiredDetail.status, 401, 'expired session detail is 401');
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    taskStore.close();
    sessions.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── runner ──────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (e) {
    failed++;
    console.error(`FAIL - ${name}\n  ${(e as Error).message}`);
  }
}
console.log(`\na2a-task-recovery-auth: ${passed} passed, ${failed} failed (${tests.length} total)`);
process.exit(failed ? 1 : 0);
