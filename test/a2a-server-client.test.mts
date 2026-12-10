/**
 * A2A server + client end-to-end tests over real HTTP (`src/a2a/*`).
 *
 * The full paid flow through the real pieces: the client discovers the
 * provider, sends a free task (completes with a real artifact, zero
 * facilitator calls), sends a paid task (payment-required → real payment
 * through the calling agent's dedicated wallet → resubmit → COMPLETED
 * with receipts + durable evidence), rejects a payment honestly, refuses
 * a not-ready wallet before any settlement, refuses a resubmission after
 * completion (no double execution), cancels a paid task, and discovers
 * the provider agent with its AgentTrust wallet record + CIS-8004 facts.
 *
 * No live chain: the facilitator is an in-process double (real preflight
 * on verify, idempotent settle on the payment digest) and the chain
 * verifier is a fixture. Signing is real (in-test Ed25519 keys).
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/a2a-server-client.test.mts
 */

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, ok, notOk } from './helpers.mjs';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { createAgentPaymentPayloadFactory, agentWalletsPort } from '../src/x402/agentSenderSigning.js';
import { preflightPaymentPayload, type ConsumerFacilitator, type VerifyResponse, type SettleResponse } from '../src/payments/x402.js';
import type { ChainTransferSummary, ChainVerifier } from '../src/x402/provider.js';
import { buildAgentTrustAgentCard, a2aAgentBasePath } from '../src/a2a/agentCard.js';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import { A2AServer } from '../src/a2a/server.js';
import { PolicyEngine, InMemoryPolicyBackend } from '../src/pairing/policyEngine.js';
import { createA2AClient, sendTaskWithPayment } from '../src/a2a/client.js';
import { createAgentTrustPaymentExecutor, a2aPaymentDigest, type A2APaymentExecutor } from '../src/a2a/payment.js';
import { discoverAgent } from '../src/a2a/discovery.js';
import {
  buildPaymentRejectedMetadata,
  buildPaymentSubmittedMetadata,
  parsePaymentRequired,
  parseReceipts,
} from '../src/a2a/x402Extension.js';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AGENT_ACCOUNT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const PAY_TO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const PROVIDER_AGENT_ID = '1004';
const CALLER_AGENT_ID = 'agent-1';
const NOT_READY_AGENT_ID = 'agent-2';
const TEST_BLOCK = 51107042;

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

// ── test facilitator double (tests only) ────────────────────────────────────

/**
 * In-memory facilitator: verify runs the REAL preflight (structural
 * checks + expiry), settle is idempotent on the payment digest with a
 * deterministic tx hash, attribution is recorded first-writer-wins, and
 * getPaymentDetail serves the stored record (block included) so the
 * server's attribution cross-check runs. Nothing here fabricates a
 * settlement for production — this class exists only in this test file.
 */
class TestFacilitator implements ConsumerFacilitator {
  readonly records = new Map<string, { digest: string; txHash: string; block: number; agentId: string | null; walletId: string | null }>();
  verifyCalls = 0;
  settleCalls = 0;
  /** When set, the next settle call throws (then clears) — ambiguous-settle tests. */
  failNextSettle = false;

  async verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse> {
    this.verifyCalls++;
    const pre = preflightPaymentPayload(payload, requirements, Math.floor(Date.now() / 1000));
    if (!pre.ok) return { isValid: false, invalidReason: 'preflight', invalidMessage: pre.reason };
    return { isValid: true };
  }

  async settle(payload: PaymentPayload, requirements: PaymentRequirements, opts?: { attribution?: { agentId: string; walletId: string } }): Promise<SettleResponse> {
    this.settleCalls++;
    if (this.failNextSettle) {
      this.failNextSettle = false;
      throw new Error('facilitator down');
    }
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
    return { status: 200, body: { digest: rec.digest, transaction: rec.txHash, block: rec.block, agentId: rec.agentId, walletId: rec.walletId } };
  }
}

// ── test chain verifier double (tests only) ─────────────────────────────────

/**
 * Chain verifier fixture: returns a canned FINALIZED summary for any tx
 * hash, matching the paid flow in this test (sender = the caller agent's
 * account, recipient = the provider payTo, amount 1 µCCD, Testnet,
 * sponsor = the facilitator fee payer). The production path calls the
 * REAL ConcordiumChainVerifier; this double exists only so the in-process
 * paid flow can complete without a live node. It proves the gate's
 * happy path — the mismatch cases live in test/a2a-chain-verification.
 */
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

// ── mutable chain verifier (resubmission / restart tests) ─────────────────

/**
 * Chain verifier whose outcome the test flips between submissions: a
 * 'pending' read makes the server's chain gate ambiguous (the task
 * stays INPUT_REQUIRED), a 'finalized' read confirms the payment.
 * The finalized summary matches the paid flow exactly.
 */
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
  notReadyWalletId: string;
  close: () => Promise<void>;
}

function paymentPolicy(): PolicyEngine {
  const e = new PolicyEngine({ backend: new InMemoryPolicyBackend(), now: () => Date.now() });
  for (const agentId of [PROVIDER_AGENT_ID, CALLER_AGENT_ID, NOT_READY_AGENT_ID]) {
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

async function buildWorld(opts: { chainVerifier?: ChainVerifier; facilitator?: TestFacilitator } = {}): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-e2e-'));
  const stateDbPath = join(dir, 'state.db');
  const now = () => Date.now();
  const pairing = new PairingStore({ now });
  await seedPairing(pairing, OWNER, CALLER_AGENT_ID);
  await seedPairing(pairing, OWNER, PROVIDER_AGENT_ID);
  await seedPairing(pairing, OWNER, NOT_READY_AGENT_ID);
  const permissions = new PermissionManager({ now });
  const mgr = new AgenticWalletManager({
    store: new WalletStore({ path: stateDbPath }),
    keyStore: new InMemoryWalletKeyStore(),
    permissions,
    pairingStore: pairing,
    // Fixture sponsor evidence: the test facilitator is "ready" by
    // construction.
    sponsorReadiness: () => 'ready',
    now,
  });
  // Caller agent-1: fully ready (funded + agent credential deployed +
  // recovery credential verified) — the real readiness gate passes.
  const caller = await provisionWallet(mgr, OWNER, CALLER_AGENT_ID);
  const callerWalletId = (caller as { wallet: { walletId: string } }).wallet.walletId;
  mgr.recordFunding(callerWalletId, 1_000_000n, AGENT_ACCOUNT);
  mgr.recordDeploymentStatus(callerWalletId, 'step1_deployed');
  mgr.recordRecoveryStatus(callerWalletId, 'verified');
  // Readiness now includes the auto-policy permission, so grant it
  // before asserting the gate passes.
  await grantPermission(permissions, CALLER_AGENT_ID);
  ok(mgr.getPaymentReadiness(callerWalletId).ready, 'caller wallet is payment-ready (real gate)');
  // Provider agent 1004: on-chain account only (the server reads payTo
  // from it; the provider never signs, so no deployment/recovery needed).
  const provider = await provisionWallet(mgr, OWNER, PROVIDER_AGENT_ID);
  const providerWalletId = (provider as { wallet: { walletId: string } }).wallet.walletId;
  mgr.recordFunding(providerWalletId, 1_000_000n, PAY_TO);
  // Not-ready agent-2: funded but no agent credential, no verified
  // recovery credential — the readiness gate must refuse it.
  const notReady = await provisionWallet(mgr, OWNER, NOT_READY_AGENT_ID);
  const notReadyWalletId = (notReady as { wallet: { walletId: string } }).wallet.walletId;
  mgr.recordFunding(notReadyWalletId, 1_000_000n, FEE_PAYER);
  ok(!mgr.getPaymentReadiness(notReadyWalletId).ready, 'agent-2 wallet is NOT payment-ready (real gate)');

  const getNextNonce = async (_sender: string): Promise<number> => 7;
  const port = agentWalletsPort(mgr);
  const factory = createAgentPaymentPayloadFactory({ wallets: port, getNextNonce, now });
  const facilitator = opts.facilitator ?? new TestFacilitator();
  const policy = paymentPolicy();
  const executor = createAgentTrustPaymentExecutor({ permissions, facilitator, createPaymentPayload: factory, authorize: (a: { agentId: string; ownerWalletAddress: string; network: string; payTo: string; amountMicroCcd: string; resourceUrl: string }) => { const d = policy.decide({ agentId: a.agentId, owner: a.ownerWalletAddress, action: 'payment.authorize', resource: 'reverse_text', network: a.network, amountMicroCcd: a.amountMicroCcd, recipient: a.payTo }); return d.result === 'ALLOW' ? { ok: true as const } : { ok: false as const, reason: 'policy_' + d.result.toLowerCase() + ':' + d.reasonCode }; } });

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
    notReadyWalletId,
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

// ── tests ───────────────────────────────────────────────────────────────────

test('e2e: free skill completes over real HTTP with a real artifact, never asks payment', async () => {
  const w = await buildWorld();
  try {
    const res = await w.client.sendMessage({ text: 'hello world', skillId: 'echo', callerAgentId: CALLER_AGENT_ID, callerWalletId: w.callerWalletId });
    ok('task' in res, 'free skill returns a task');
    eq(res.task.status.state, 'TASK_STATE_COMPLETED', 'echo completes');
    const artifactText = res.task.artifacts?.[0]?.parts.find((p) => typeof p.text === 'string')?.text;
    eq(artifactText, 'hello world', 'artifact is the echoed input');
    eq(parsePaymentRequired(res.task.status.message?.metadata), null, 'no payment demanded for a free skill');
    eq(w.facilitator.verifyCalls, 0, 'facilitator verify never called for a free skill');
    eq(w.facilitator.settleCalls, 0, 'facilitator settle never called for a free skill');
    const record = w.taskStore.get(res.task.id);
    eq(record?.paymentStatus, 'not_required', 'record payment status is not_required');
  } finally {
    await w.close();
  }
});

test('e2e: paid skill — payment-required → real payment → resubmit → COMPLETED with receipts + durable evidence', async () => {
  const w = await buildWorld();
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
    const artifactText = result.task.artifacts?.[0]?.parts.find((p) => typeof p.text === 'string')?.text;
    eq(artifactText, 'cba', 'artifact is the real reversal of the input');
    eq(result.requirement?.amount, '1', 'requirement amount is 1 µCCD');
    eq(result.requirement?.payTo, PAY_TO, 'requirement payTo is the provider account');
    eq(result.receipts.length, 1, 'one receipt returned');
    const receipt = result.receipts[0] as Record<string, unknown>;
    eq(receipt['transaction'], sha256(String(receipt['paymentDigest'])), 'receipt tx hash is the deterministic settle hash of the digest');
    eq(receipt['block'], TEST_BLOCK, 'receipt carries the facilitator block');
    eq(receipt['payTo'], PAY_TO, 'receipt payTo is the provider account');
    eq(receipt['amount'], '1', 'receipt amount is 1 µCCD');
    eq(receipt['chainBlockHash'], 'aa'.repeat(32), 'receipt carries the chain block hash observed by the gate');
    ok(w.chainVerifier.calls.length >= 1, 'the chain gate ran (readTransfer called)');
    ok(w.chainVerifier.calls.includes(String(receipt['transaction'])), 'the chain gate read the settled tx hash');
    ok(w.taskStore.events(result.task.id).some((e) => e.detail.includes('chain verified')), 'the durable event trail records the chain verification');
    // Durable evidence: the task record links the settlement.
    const record = w.taskStore.get(result.task.id);
    eq(record?.paymentStatus, 'settled', 'record payment status is settled');
    eq(record?.paymentDigest, String(receipt['paymentDigest']), 'record digest matches the receipt');
    eq(record?.txHash, String(receipt['transaction']), 'record tx hash matches the receipt');
    eq(record?.block, TEST_BLOCK, 'record block matches the receipt');
    eq(record?.facilitatorRecordRef, String(receipt['paymentDigest']), 'record facilitator ref is the digest');
    eq(record?.walletId, w.callerWalletId, 'record wallet is the calling agent wallet');
    eq(record?.taskState, 'TASK_STATE_COMPLETED', 'record state is COMPLETED');
    ok((w.taskStore.events(result.task.id).length ?? 0) >= 3, 'at least three transition events recorded');
    // The facilitator double recorded the attribution (first-writer-wins).
    const facRecord = w.facilitator.records.get(String(receipt['paymentDigest']));
    eq(facRecord?.agentId, CALLER_AGENT_ID, 'facilitator recorded the calling agent');
    eq(facRecord?.walletId, w.callerWalletId, 'facilitator recorded the calling wallet');
    // The receipts also ride on the final task's status-message metadata.
    const metaReceipts = parseReceipts(result.task.status.message?.metadata);
    eq(metaReceipts?.[0]?.transaction, String(receipt['transaction']), 'status-message metadata carries the receipt');
    // The read API exposes the same evidence.
    const detailRes = await fetch(`${w.url}/api/a2a/tasks/${result.task.id}`);
    eq(detailRes.status, 200, 'read API returns the settled task');
    const detail = (await detailRes.json()) as Record<string, unknown>;
    eq(detail['txHash'], String(receipt['transaction']), 'read API shows the tx hash');
    eq(detail['paymentDigest'], String(receipt['paymentDigest']), 'read API shows the digest');
  } finally {
    await w.close();
  }
});

test('e2e: payment-rejected by the caller fails the task honestly, with no settlement', async () => {
  const w = await buildWorld();
  try {
    const first = await w.client.sendMessage({ text: 'abc', skillId: 'reverse_text', callerAgentId: CALLER_AGENT_ID, callerWalletId: w.callerWalletId });
    ok('task' in first, 'paid task created');
    const taskId = first.task.id;
    const before = w.facilitator.records.size;
    const rejected = await w.client.sendMessage({
      text: 'Payment rejected.',
      skillId: 'reverse_text',
      taskId,
      callerAgentId: CALLER_AGENT_ID,
      callerWalletId: w.callerWalletId,
      metadata: buildPaymentRejectedMetadata('user declined'),
    });
    ok('task' in rejected, 'rejection returns a task');
    eq(rejected.task.status.state, 'TASK_STATE_FAILED', 'rejected task is FAILED');
    ok(String(rejected.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '').includes('user declined'), 'failure names the rejection reason');
    eq(w.facilitator.records.size, before, 'no settlement was recorded for a rejected payment');
    eq(w.taskStore.get(taskId)?.paymentStatus, 'failed', 'record payment status is failed');
  } finally {
    await w.close();
  }
});

test('e2e: a not-ready calling wallet is refused honestly (wallet_not_payment_ready), never paid', async () => {
  const w = await buildWorld();
  try {
    const before = w.facilitator.records.size;
    const result = await sendTaskWithPayment(w.client, {
      text: 'abc',
      skillId: 'reverse_text',
      agent: { agentId: NOT_READY_AGENT_ID, ownerWalletAddress: OWNER, network: CAIP2 },
      walletId: w.notReadyWalletId,
      payment: w.executor,
      expectedPayTo: PAY_TO,
    });
    notOk(result.paid, 'not-ready payment is not paid');
    eq(result.task.status.state, 'TASK_STATE_FAILED', 'not-ready task is FAILED');
    const messageText = String(result.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '');
    ok(messageText.includes('wallet_not_payment_ready'), `failure names the readiness refusal (got: ${messageText})`);
    eq(w.facilitator.records.size, before, 'no settlement was recorded for a refused payment');
    eq(w.facilitator.settleCalls, 0, 'facilitator settle never called for a refused payment');
  } finally {
    await w.close();
  }
});

test('e2e: resubmitting the same payment after completion is refused — no double execution', async () => {
  const w = await buildWorld();
  try {
    // Manual flow (captures the signed envelope for the resubmission).
    const first = await w.client.sendMessage({ text: 'abc', skillId: 'reverse_text', callerAgentId: CALLER_AGENT_ID, callerWalletId: w.callerWalletId });
    ok('task' in first, 'paid task created');
    const taskId = first.task.id;
    const requirement = parsePaymentRequired(first.task.status.message?.metadata)?.requirements;
    ok(requirement, 'payment-required carries requirements');
    const paid = await w.executor.pay({
      requirement: requirement as PaymentRequirements,
      resourceUrl: `${w.baseUrl}/tasks/${taskId}`,
      requestId: 'req-resubmit',
      agent: { agentId: CALLER_AGENT_ID, ownerWalletAddress: OWNER, network: CAIP2 },
    });
    ok(paid.ok, 'payment succeeds');
    const submitted = await w.client.sendMessage({
      text: 'Payment submitted.',
      skillId: 'reverse_text',
      taskId,
      callerAgentId: CALLER_AGENT_ID,
      callerWalletId: w.callerWalletId,
      metadata: buildPaymentSubmittedMetadata(paid.payload),
    });
    ok('task' in submitted, 'submission returns a task');
    eq(submitted.task.status.state, 'TASK_STATE_COMPLETED', 'task completes after payment');
    const settleCallsAfterFirst = w.facilitator.settleCalls;
    // Resubmit the SAME envelope: the task is terminal, so it must refuse.
    let threw = false;
    let code: number | undefined;
    try {
      await w.client.sendMessage({
        text: 'Payment submitted.',
        skillId: 'reverse_text',
        taskId,
        callerAgentId: CALLER_AGENT_ID,
        callerWalletId: w.callerWalletId,
        metadata: buildPaymentSubmittedMetadata(paid.payload),
      });
    } catch (e) {
      threw = true;
      code = (e as { code?: number }).code;
    }
    ok(threw, 'resubmission after completion throws');
    eq(code, -32602, 'resubmission after completion is -32602 (terminal task)');
    eq(w.facilitator.settleCalls, settleCallsAfterFirst, 'no second settle was attempted');
  } finally {
    await w.close();
  }
});

// ── resubmission helpers ──────────────────────────────────────────────────

/** Create a paid task and pay for it; return the task id + signed envelope. */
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

/** Submit a signed payment envelope for an existing task. */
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

test('e2e: resubmission after an ambiguous settle does not settle a second time', async () => {
  const chain = new MutableChainVerifier();
  chain.status = 'pending';
  const w = await buildWorld({ chainVerifier: chain });
  try {
    const { taskId, payload } = await startPaidTask(w);
    const first = await submitPayment(w, taskId, payload);
    ok('task' in first, 'submission returns a task');
    eq(first.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'ambiguous chain leaves the task awaiting payment');
    const record = w.taskStore.get(taskId);
    eq(record?.paymentStatus, 'submitted', 'payment recorded as submitted');
    ok(record?.txHash, 'settle hash stored durably');
    eq(w.facilitator.settleCalls, 2, 'two settles so far (client + server)');
    eq(w.facilitator.records.size, 1, 'one settlement recorded');
    // The chain confirms: resubmit the SAME envelope.
    chain.status = 'finalized';
    const second = await submitPayment(w, taskId, payload);
    ok('task' in second, 'resubmission returns a task');
    eq(second.task.status.state, 'TASK_STATE_COMPLETED', 'task completes from the existing settlement');
    eq(w.facilitator.settleCalls, 2, 'no second server settle on resubmission');
    eq(w.facilitator.records.size, 1, 'still exactly one settlement recorded');
    eq(w.taskStore.get(taskId)?.paymentStatus, 'settled', 'payment recorded as settled');
  } finally {
    await w.close();
  }
});

test('e2e: resubmission of a genuinely unsettled payment settles exactly once', async () => {
  const chain = new MutableChainVerifier();
  chain.status = 'pending';
  const w = await buildWorld({ chainVerifier: chain });
  try {
    // Create the paid task but do NOT pay through the executor: build
    // the signed envelope directly, so no settle exists anywhere yet.
    const first = await w.client.sendMessage({ text: 'abc', skillId: 'reverse_text', callerAgentId: CALLER_AGENT_ID, callerWalletId: w.callerWalletId });
    ok('task' in first, 'paid task created');
    const taskId = first.task.id;
    const requirement = parsePaymentRequired(first.task.status.message?.metadata)?.requirements;
    ok(requirement, 'payment-required carries requirements');
    const built = await w.factory(requirement as PaymentRequirements, { agentId: CALLER_AGENT_ID, ownerWalletAddress: OWNER, network: CAIP2 });
    ok(built.ok, 'factory builds the signed payload');
    const payload = {
      x402Version: 2,
      accepted: requirement,
      payload: (built as { payload: unknown }).payload,
      resource: { url: `${w.baseUrl}/tasks/${taskId}` },
      requestId: 'req-direct',
      agentId: CALLER_AGENT_ID,
      walletId: (built as { walletId: string }).walletId,
    } as unknown as PaymentPayload;
    eq(w.facilitator.settleCalls, 0, 'nothing settled yet');
    eq(w.facilitator.records.size, 0, 'no settlement recorded yet');
    const submitted = await submitPayment(w, taskId, payload);
    ok('task' in submitted, 'submission returns a task');
    eq(submitted.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'ambiguous chain leaves the task awaiting payment');
    eq(w.facilitator.settleCalls, 1, 'the server settled exactly once');
    eq(w.facilitator.records.size, 1, 'one settlement recorded');
    // The chain confirms: resubmit the SAME envelope — no second settle.
    chain.status = 'finalized';
    const second = await submitPayment(w, taskId, payload);
    ok('task' in second, 'resubmission returns a task');
    eq(second.task.status.state, 'TASK_STATE_COMPLETED', 'task completes from the existing settlement');
    eq(w.facilitator.settleCalls, 1, 'no second settle on resubmission');
    eq(w.facilitator.records.size, 1, 'still exactly one settlement recorded');
    eq(w.taskStore.get(taskId)?.paymentStatus, 'settled', 'payment recorded as settled');
  } finally {
    await w.close();
  }
});

test('e2e: thrown server settle stores the digest, resubmission completes without settling again', async () => {
  const chain = new MutableChainVerifier();
  chain.status = 'pending';
  const w = await buildWorld({ chainVerifier: chain });
  try {
    const { taskId, payload } = await startPaidTask(w);
    // The server's first settle attempt throws (ambiguous): the task
    // stays INPUT_REQUIRED, the digest is stored, no hash exists.
    w.facilitator.failNextSettle = true;
    const first = await submitPayment(w, taskId, payload);
    ok('task' in first, 'submission returns a task');
    eq(first.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'thrown settle leaves the task awaiting payment');
    const record = w.taskStore.get(taskId);
    eq(record?.paymentStatus, 'submitted', 'payment recorded as submitted');
    eq(record?.paymentDigest, a2aPaymentDigest(payload), 'digest stored for the thrown settle');
    eq(record?.txHash, null, 'no settle hash stored for the thrown settle');
    eq(w.facilitator.settleCalls, 2, 'two settle attempts so far (client + thrown server attempt)');
    // The chain confirms the client's settlement: resubmit, no new settle.
    chain.status = 'finalized';
    const second = await submitPayment(w, taskId, payload);
    ok('task' in second, 'resubmission returns a task');
    eq(second.task.status.state, 'TASK_STATE_COMPLETED', 'task completes from the existing settlement');
    eq(w.facilitator.settleCalls, 2, 'no second server settle on resubmission');
    eq(w.facilitator.records.size, 1, 'still exactly one settlement recorded');
  } finally {
    await w.close();
  }
});

test('e2e: restart between settle and completion does not produce a second settle', async () => {
  const chain = new MutableChainVerifier();
  chain.status = 'pending';
  const w = await buildWorld({ chainVerifier: chain });
  // NOTE: this test closes the world's task store itself to simulate a
  // restart, so it must NOT call w.close() (double close). Cleanup is
  // manual: the restarted server/store, then the temp dir.
  let httpServer2: ReturnType<typeof createServer> | null = null;
  let taskStore2: A2ATaskStore | null = null;
  try {
    const { taskId, payload } = await startPaidTask(w);
    const first = await submitPayment(w, taskId, payload);
    eq(first.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'ambiguous chain leaves the task awaiting payment');
    eq(w.taskStore.get(taskId)?.paymentStatus, 'submitted', 'payment recorded as submitted');
    ok(w.taskStore.get(taskId)?.txHash, 'settle hash stored durably');
    eq(w.facilitator.settleCalls, 2, 'two settles so far (client + server)');
    // Restart: close the store, reopen it on the same state db, and
    // serve the same facilitator + chain verifier from a new server.
    w.taskStore.close();
    chain.status = 'finalized';
    taskStore2 = new A2ATaskStore({ path: w.stateDbPath });
    httpServer2 = createServer();
    await new Promise<void>((resolve) => httpServer2!.listen(0, '127.0.0.1', () => resolve()));
    const addr2 = httpServer2.address() as { port: number };
    const origin2 = `http://127.0.0.1:${addr2.port}`;
    const baseUrl2 = `${origin2}${a2aAgentBasePath(PROVIDER_AGENT_ID)}`;
    const card2 = buildAgentTrustAgentCard({ agentId: PROVIDER_AGENT_ID, origin: origin2, payTo: PAY_TO });
    const server2 = new A2AServer({
      agentId: PROVIDER_AGENT_ID,
      agentCard: card2,
      basePath: a2aAgentBasePath(PROVIDER_AGENT_ID),
      taskStore: taskStore2,
      facilitator: w.facilitator,
      payTo: PAY_TO,
      feePayer: FEE_PAYER,
      network: CAIP2,
      chainVerifier: chain,
      policy: paymentPolicy() as never,
      policyOwner: OWNER,
    });
    httpServer2.on('request', server2.requestListener);
    const client2 = createA2AClient({ baseUrl: baseUrl2 });
    const second = await submitPayment(w, taskId, payload, client2);
    ok('task' in second, 'resubmission returns a task');
    eq(second.task.status.state, 'TASK_STATE_COMPLETED', 'task completes from the pre-restart settlement');
    eq(w.facilitator.settleCalls, 2, 'no second settle after restart');
    eq(w.facilitator.records.size, 1, 'still exactly one settlement recorded');
    eq(taskStore2.get(taskId)?.paymentStatus, 'settled', 'payment recorded as settled');
  } finally {
    if (httpServer2) await new Promise<void>((resolve) => httpServer2!.close(() => resolve()));
    taskStore2?.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test('e2e: cancel moves an interrupted paid task to CANCELED', async () => {
  const w = await buildWorld();
  try {
    const first = await w.client.sendMessage({ text: 'abc', skillId: 'reverse_text', callerAgentId: CALLER_AGENT_ID, callerWalletId: w.callerWalletId });
    ok('task' in first, 'paid task created');
    const canceled = await w.client.cancelTask(first.task.id);
    eq(canceled.status.state, 'TASK_STATE_CANCELED', 'cancel moves INPUT_REQUIRED to CANCELED');
    eq(w.facilitator.records.size, 0, 'no settlement for a canceled task');
  } finally {
    await w.close();
  }
});

test('e2e: discoverAgent returns the card + the AgentTrust wallet record + CIS-8004 facts, verified', async () => {
  const w = await buildWorld();
  try {
    const found = await discoverAgent({ baseUrl: w.baseUrl, stateDbPath: w.stateDbPath });
    eq(found.agentId, PROVIDER_AGENT_ID, 'agent id parsed from the base path');
    eq(found.card.name, 'AgentTrust Agent #1004', 'card name matches the provider agent');
    ok(found.wallet !== null, 'AgentTrust wallet record found');
    eq(found.wallet?.accountAddress, PAY_TO, 'wallet record carries the provider on-chain account');
    eq(found.wallet?.agentId, PROVIDER_AGENT_ID, 'wallet record agent id matches');
    ok(found.cis8004 !== null, 'CIS-8004 facts present for agent 1004');
    eq(found.cis8004?.tokenId, 1004, 'CIS-8004 token id is 1004');
    eq(found.cis8004?.ownerAccount, OWNER, 'CIS-8004 owner is the token 1004 owner');
    ok(found.x402Extension.declared && found.x402Extension.required, 'x402 extension declared required');
    eq(found.skills.find((s) => s.id === 'echo')?.paid, false, 'echo is free');
    eq(found.skills.find((s) => s.id === 'reverse_text')?.paid, true, 'reverse_text is paid');
    eq(found.skills.find((s) => s.id === 'reverse_text')?.priceMicroCcd, '1', 'reverse_text price is 1 µCCD');
    ok(found.verified, 'discovery is verified (card validates + wallet record exists)');
    ok(found.checks.length >= 3, 'checks recorded');
  } finally {
    await w.close();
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
console.log(`\na2a-server-client: ${passed} passed, ${failed} failed (${tests.length} total)`);
process.exit(failed ? 1 : 0);
