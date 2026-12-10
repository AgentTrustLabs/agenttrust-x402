/**
 * A2A independent chain-verification gate tests (`src/a2a/server.ts`).
 *
 * After the facilitator settles a paid skill, the server verifies the
 * settlement independently against the chain before executing the skill.
 * The gate is the second opinion: the facilitator's word alone never
 * releases a paid skill.
 *
 *   - Valid finalization → the paid skill completes with receipts that
 *     carry the chain block hash observed by the gate.
 *   - Wrong sender / recipient / amount / network, or a finalized-but-
 *     failed transaction → the task FAILS, the skill never executes, and
 *     both sides' evidence is preserved for reconciliation.
 *   - Missing / unfinalized transaction, or an unavailable node, or an
 *     absent verifier → the task stays INPUT_REQUIRED (outcome unknown),
 *     the skill never executes, and resubmission recovers without double
 *     execution.
 *
 * The chain verifier here is a fixture returning canned summaries; no live
 * node is contacted. The facilitator is an in-process double; the payment
 * itself is real (in-test keys, real signing through the payment factory).
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/a2a-chain-verification.test.mts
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
import { createA2AClient, sendTaskWithPayment } from '../src/a2a/client.js';
import { createAgentTrustPaymentExecutor, a2aPaymentDigest, type A2APaymentExecutor } from '../src/a2a/payment.js';
import { buildPaymentSubmittedMetadata, parsePaymentRequired } from '../src/a2a/x402Extension.js';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const MAINNET_CAIP2 = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AGENT_ACCOUNT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const PAY_TO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const PROVIDER_AGENT_ID = '1004';
const CALLER_AGENT_ID = 'agent-1';
const TEST_BLOCK = 51107042;
const CHAIN_BLOCK_HASH = 'bb'.repeat(32);

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

// ── test facilitator double (tests only) ────────────────────────────────────

class TestFacilitator implements ConsumerFacilitator {
  readonly records = new Map<string, { digest: string; txHash: string; block: number; agentId: string | null; walletId: string | null }>();
  verifyCalls = 0;
  settleCalls = 0;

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
    return { status: 200, body: { digest: rec.digest, transaction: rec.txHash, block: rec.block, agentId: rec.agentId, walletId: rec.walletId } };
  }
}

// ── configurable chain verifier fixture (tests only) ────────────────────────

type ChainBehavior =
  | { kind: 'summary'; summary: ChainTransferSummary }
  | { kind: 'throw'; error: string };

/** A ChainVerifier fixture: returns the canned summary, or throws. */
class ConfigurableChainVerifier implements ChainVerifier {
  readonly calls: string[] = [];
  constructor(private readonly behavior: ChainBehavior) {}
  async readTransfer(txHash: string): Promise<ChainTransferSummary> {
    this.calls.push(txHash);
    if (this.behavior.kind === 'throw') throw new Error(this.behavior.error);
    return this.behavior.summary;
  }
}

/** The chain summary for a correct 1 µCCD payment from agent-1 to 1004. */
function chainSummary(overrides: Partial<ChainTransferSummary> = {}): ChainTransferSummary {
  return {
    status: 'finalized',
    failed: false,
    sender: AGENT_ACCOUNT,
    sponsor: FEE_PAYER,
    recipient: PAY_TO,
    amount: '1',
    network: CAIP2,
    blockHash: CHAIN_BLOCK_HASH,
    ...overrides,
  };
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
  url: string;
  baseUrl: string;
  client: ReturnType<typeof createA2AClient>;
  executor: A2APaymentExecutor;
  facilitator: TestFacilitator;
  chainVerifier: ConfigurableChainVerifier | null;
  taskStore: A2ATaskStore;
  callerWalletId: string;
  close: () => Promise<void>;
}

/**
 * Build a world with the given chain verifier. `null` means NO verifier
 * is wired into the server (the absent-verifier fail-closed case).
 */
async function buildWorld(chainVerifier: ConfigurableChainVerifier | null, policy?: unknown, policyOwner?: string, noPolicy?: boolean): Promise<World> {
  const effectivePolicy = noPolicy ? undefined : (policy ?? paymentPolicy());
  const dir = mkdtempSync(join(tmpdir(), 'a2a-chain-verify-'));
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
    // Fixture sponsor evidence: the test facilitator is "ready" by
    // construction.
    sponsorReadiness: () => 'ready',
    now,
  });
  const caller = await provisionWallet(mgr, OWNER, CALLER_AGENT_ID);
  const callerWalletId = (caller as { wallet: { walletId: string } }).wallet.walletId;
  mgr.recordFunding(callerWalletId, 1_000_000n, AGENT_ACCOUNT);
  mgr.recordDeploymentStatus(callerWalletId, 'step1_deployed');
  mgr.recordRecoveryStatus(callerWalletId, 'verified');
  // Readiness now includes the auto-policy permission, so grant it
  // before asserting the gate passes.
  await grantPermission(permissions, CALLER_AGENT_ID);
  ok(mgr.getPaymentReadiness(callerWalletId).ready, 'caller wallet is payment-ready (real gate)');
  const provider = await provisionWallet(mgr, OWNER, PROVIDER_AGENT_ID);
  const providerWalletId = (provider as { wallet: { walletId: string } }).wallet.walletId;
  mgr.recordFunding(providerWalletId, 1_000_000n, PAY_TO);

  const getNextNonce = async (_sender: string): Promise<number> => 7;
  const port = agentWalletsPort(mgr);
  const factory = createAgentPaymentPayloadFactory({ wallets: port, getNextNonce, now });
  const facilitator = new TestFacilitator();
  const executor = createAgentTrustPaymentExecutor({ permissions, facilitator, createPaymentPayload: factory, ...(effectivePolicy ? { authorize: (a: { agentId: string; ownerWalletAddress: string; network: string; payTo: string; amountMicroCcd: string; resourceUrl: string }) => { const d = (effectivePolicy as { decide: (r: Record<string, unknown>) => { result: string; reasonCode: string } }).decide({ agentId: a.agentId, owner: a.ownerWalletAddress, action: 'payment.authorize', resource: 'reverse_text', network: a.network, amountMicroCcd: a.amountMicroCcd, recipient: a.payTo }); return d.result === 'ALLOW' ? { ok: true as const } : { ok: false as const, reason: 'policy_' + d.result.toLowerCase() + ':' + d.reasonCode }; } } : {}) });

  const httpServer = createServer();
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;
  const baseUrl = `${origin}${a2aAgentBasePath(PROVIDER_AGENT_ID)}`;
  const card = buildAgentTrustAgentCard({ agentId: PROVIDER_AGENT_ID, origin, payTo: PAY_TO });
  const taskStore = new A2ATaskStore({ path: stateDbPath });
  const server = new A2AServer({
    agentId: PROVIDER_AGENT_ID,
    agentCard: card,
    basePath: a2aAgentBasePath(PROVIDER_AGENT_ID),
    taskStore,
    facilitator,
    payTo: PAY_TO,
    feePayer: FEE_PAYER,
    network: CAIP2,
    ...(chainVerifier ? { chainVerifier } : {}),
    ...(effectivePolicy ? { policy: effectivePolicy as never, policyOwner: policyOwner ?? OWNER } : {}),
  });
  httpServer.on('request', server.requestListener);
  return {
    dir,
    url: origin,
    baseUrl,
    client: createA2AClient({ baseUrl }),
    executor,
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

/** Drive one paid reverse_text task through the real client + executor. */
async function runPaid(w: World) {
  return sendTaskWithPayment(w.client, {
    text: 'abc',
    skillId: 'reverse_text',
    agent: { agentId: CALLER_AGENT_ID, ownerWalletAddress: OWNER, network: CAIP2 },
    walletId: w.callerWalletId,
    payment: w.executor,
    expectedPayTo: PAY_TO,
  });
}

// ── tests ───────────────────────────────────────────────────────────────────

test('chain gate: valid finalization completes the paid skill with receipts + chain evidence', async () => {
  const w = await buildWorld(new ConfigurableChainVerifier({ kind: 'summary', summary: chainSummary() }));
  try {
    const result = await runPaid(w);
    ok(result.paid, 'valid finalization reports paid:true');
    eq(result.task.status.state, 'TASK_STATE_COMPLETED', 'task completes');
    eq(result.task.artifacts?.[0]?.parts.find((p) => typeof p.text === 'string')?.text, 'cba', 'artifact is the real reversal');
    eq(result.receipts.length, 1, 'one receipt returned');
    const receipt = result.receipts[0] as Record<string, unknown>;
    eq(receipt['chainBlockHash'], CHAIN_BLOCK_HASH, 'receipt carries the chain block hash observed by the gate');
    eq(receipt['transaction'], sha256(String(receipt['paymentDigest'])), 'receipt tx hash is the facilitator settle hash');
    ok((w.chainVerifier?.calls.length ?? 0) >= 1, 'the chain gate ran (readTransfer called)');
    eq(w.chainVerifier?.calls[0], String(receipt['transaction']), 'the chain gate read the settled tx hash');
    const record = w.taskStore.get(result.task.id);
    eq(record?.paymentStatus, 'settled', 'record payment status is settled');
    eq(record?.txHash, String(receipt['transaction']), 'record tx hash matches the receipt');
    eq(record?.paymentDigest, String(receipt['paymentDigest']), 'record digest matches the receipt');
    ok(w.taskStore.events(result.task.id).some((e) => e.detail.includes('chain verified')), 'the event trail records the chain verification');
    ok(w.taskStore.events(result.task.id).some((e) => e.detail.includes(`sender=${AGENT_ACCOUNT}`)), 'the event trail records the verified sender');
  } finally {
    await w.close();
  }
});

test('chain gate: wrong sender fails the task, preserves both sides’ evidence, never executes the skill', async () => {
  // The chain sender is the OWNER wallet — which must never sign an agent
  // payment. The gate must reject it even though the facilitator settled.
  const w = await buildWorld(new ConfigurableChainVerifier({ kind: 'summary', summary: chainSummary({ sender: OWNER }) }));
  try {
    const result = await runPaid(w);
    notOk(result.paid, 'wrong sender is not paid');
    eq(result.task.status.state, 'TASK_STATE_FAILED', 'wrong sender fails the task');
    eq(result.receipts.length, 0, 'no receipts for a mismatched payment');
    ok(!result.task.artifacts || result.task.artifacts.length === 0, 'no artifact — the skill was never executed');
    const messageText = String(result.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '');
    ok(messageText.includes('sender mismatch'), `failure names the sender mismatch (got: ${messageText})`);
    const record = w.taskStore.get(result.task.id);
    eq(record?.paymentStatus, 'failed', 'record payment status is failed');
    ok(typeof record?.paymentDigest === 'string' && record.paymentDigest.length === 64, 'record preserves the payment digest');
    ok(typeof record?.txHash === 'string' && record.txHash.length === 64, 'record preserves the facilitator tx hash');
    ok(w.taskStore.events(result.task.id).some((e) => e.detail.includes('chain sender')), 'the event trail records the chain sender check');
    ok(w.taskStore.events(result.task.id).some((e) => e.detail.includes(OWNER)), 'the event trail records the chain’s sender');
    eq(w.facilitator.records.size, 1, 'the facilitator DID settle (the gate, not the facilitator, refused the skill)');
  } finally {
    await w.close();
  }
});

test('chain gate: wrong recipient fails the task, never executes the skill', async () => {
  // The chain recipient is the caller’s own account — the payment went
  // back to the sender instead of the provider.
  const w = await buildWorld(new ConfigurableChainVerifier({ kind: 'summary', summary: chainSummary({ recipient: AGENT_ACCOUNT }) }));
  try {
    const result = await runPaid(w);
    notOk(result.paid, 'wrong recipient is not paid');
    eq(result.task.status.state, 'TASK_STATE_FAILED', 'wrong recipient fails the task');
    ok(!result.task.artifacts || result.task.artifacts.length === 0, 'no artifact — the skill was never executed');
    const messageText = String(result.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '');
    ok(messageText.includes('recipient mismatch'), `failure names the recipient mismatch (got: ${messageText})`);
    const record = w.taskStore.get(result.task.id);
    eq(record?.paymentStatus, 'failed', 'record payment status is failed');
    ok(w.taskStore.events(result.task.id).some((e) => e.detail.includes('chain recipient')), 'the event trail records the chain recipient check');
  } finally {
    await w.close();
  }
});

test('chain gate: wrong amount fails the task, never executes the skill', async () => {
  const w = await buildWorld(new ConfigurableChainVerifier({ kind: 'summary', summary: chainSummary({ amount: '2' }) }));
  try {
    const result = await runPaid(w);
    notOk(result.paid, 'wrong amount is not paid');
    eq(result.task.status.state, 'TASK_STATE_FAILED', 'wrong amount fails the task');
    ok(!result.task.artifacts || result.task.artifacts.length === 0, 'no artifact — the skill was never executed');
    const messageText = String(result.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '');
    ok(messageText.includes('amount mismatch'), `failure names the amount mismatch (got: ${messageText})`);
    const record = w.taskStore.get(result.task.id);
    eq(record?.paymentStatus, 'failed', 'record payment status is failed');
  } finally {
    await w.close();
  }
});

test('chain gate: wrong network fails the task, never executes the skill', async () => {
  const w = await buildWorld(new ConfigurableChainVerifier({ kind: 'summary', summary: chainSummary({ network: MAINNET_CAIP2 }) }));
  try {
    const result = await runPaid(w);
    notOk(result.paid, 'wrong network is not paid');
    eq(result.task.status.state, 'TASK_STATE_FAILED', 'wrong network fails the task');
    ok(!result.task.artifacts || result.task.artifacts.length === 0, 'no artifact — the skill was never executed');
    const messageText = String(result.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '');
    ok(messageText.includes('network mismatch'), `failure names the network mismatch (got: ${messageText})`);
    const record = w.taskStore.get(result.task.id);
    eq(record?.paymentStatus, 'failed', 'record payment status is failed');
  } finally {
    await w.close();
  }
});

test('chain gate: finalized-but-failed transaction fails the task, never executes the skill', async () => {
  const w = await buildWorld(new ConfigurableChainVerifier({ kind: 'summary', summary: chainSummary({ failed: true }) }));
  try {
    const result = await runPaid(w);
    notOk(result.paid, 'finalized-but-failed is not paid');
    eq(result.task.status.state, 'TASK_STATE_FAILED', 'finalized-but-failed fails the task');
    ok(!result.task.artifacts || result.task.artifacts.length === 0, 'no artifact — the skill was never executed');
    const messageText = String(result.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '');
    ok(messageText.includes('finalized but failed') || messageText.includes('finalized but FAILED'), `failure names the failed tx (got: ${messageText})`);
    eq(w.taskStore.get(result.task.id)?.paymentStatus, 'failed', 'record payment status is failed');
  } finally {
    await w.close();
  }
});

test('chain gate: missing transaction keeps the task INPUT_REQUIRED (outcome unknown) and resubmission recovers without double execution', async () => {
  const w = await buildWorld(new ConfigurableChainVerifier({ kind: 'summary', summary: { status: 'unavailable' } }));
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
      requestId: 'req-missing-tx',
      agent: { agentId: CALLER_AGENT_ID, ownerWalletAddress: OWNER, network: CAIP2 },
    });
    ok(paid.ok, 'payment succeeds at the executor (facilitator settles)');
    const submitted = await w.client.sendMessage({
      text: 'Payment submitted.',
      skillId: 'reverse_text',
      taskId,
      callerAgentId: CALLER_AGENT_ID,
      callerWalletId: w.callerWalletId,
      metadata: buildPaymentSubmittedMetadata(paid.payload),
    });
    ok('task' in submitted, 'submission returns a task');
    eq(submitted.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'missing tx keeps the task INPUT_REQUIRED (outcome unknown)');
    ok(!submitted.task.artifacts || submitted.task.artifacts.length === 0, 'no artifact — the skill was never executed');
    const record = w.taskStore.get(taskId);
    eq(record?.paymentStatus, 'submitted', 'record payment status is submitted (not settled, not failed)');
    ok(typeof record?.paymentDigest === 'string' && record.paymentDigest.length === 64, 'record preserves the payment digest as recoverable evidence');
    ok(typeof record?.txHash === 'string' && record.txHash.length === 64, 'record preserves the facilitator tx hash as recoverable evidence');
    ok(w.taskStore.events(taskId).some((e) => e.detail.includes('chain verification ambiguous')), 'the event trail records the chain ambiguity');
    eq(w.facilitator.records.size, 1, 'the facilitator DID settle (the chain, not the facilitator, is missing the tx)');
    // Resubmit the SAME signed payload: the facilitator settle is
    // idempotent on the digest (no second record), the chain still cannot
    // confirm it, so the task stays INPUT_REQUIRED — recoverable, and the
    // skill is still not executed. Nothing is resubmitted automatically
    // by the server; the client resubmits.
    const resubmitted = await w.client.sendMessage({
      text: 'Payment submitted.',
      skillId: 'reverse_text',
      taskId,
      callerAgentId: CALLER_AGENT_ID,
      callerWalletId: w.callerWalletId,
      metadata: buildPaymentSubmittedMetadata(paid.payload),
    });
    ok('task' in resubmitted, 'resubmission returns a task');
    eq(resubmitted.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'resubmission still INPUT_REQUIRED (chain still cannot confirm)');
    ok(!resubmitted.task.artifacts || resubmitted.task.artifacts.length === 0, 'resubmission still executes nothing');
    eq(w.taskStore.get(taskId)?.paymentStatus, 'submitted', 'record still submitted after resubmission');
    eq(w.facilitator.records.size, 1, 'resubmission created no second facilitator record (idempotent settle)');
    eq(w.chainVerifier?.calls.length, 4, 'the chain gate ran again on resubmission (pre-settle verification + gate per submission)');
  } finally {
    await w.close();
  }
});

test('chain gate: unfinalized transaction keeps the task INPUT_REQUIRED (outcome unknown), never executes the skill', async () => {
  const w = await buildWorld(new ConfigurableChainVerifier({ kind: 'summary', summary: { status: 'pending' } }));
  try {
    const result = await runPaid(w);
    notOk(result.paid, 'unfinalized tx is not paid');
    eq(result.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'unfinalized tx keeps the task INPUT_REQUIRED');
    ok(!result.task.artifacts || result.task.artifacts.length === 0, 'no artifact — the skill was never executed');
    const messageText = String(result.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '');
    ok(messageText.includes('cannot be confirmed on chain'), `waiting message names the chain ambiguity (got: ${messageText})`);
    eq(w.taskStore.get(result.task.id)?.paymentStatus, 'submitted', 'record payment status is submitted (outcome unknown)');
    ok(w.taskStore.events(result.task.id).some((e) => e.detail.includes('not finalized')), 'the event trail records the pending chain status');
    eq(w.facilitator.records.size, 1, 'the facilitator DID settle (finalization, not settlement, is missing)');
  } finally {
    await w.close();
  }
});

test('chain gate: unavailable node (verifier throws) keeps the task INPUT_REQUIRED and never throws out of the server', async () => {
  const w = await buildWorld(new ConfigurableChainVerifier({ kind: 'throw', error: 'node unreachable: ECONNREFUSED' }));
  try {
    const result = await runPaid(w);
    notOk(result.paid, 'unavailable node is not paid');
    eq(result.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'unavailable node keeps the task INPUT_REQUIRED (outcome unknown)');
    ok(!result.task.artifacts || result.task.artifacts.length === 0, 'no artifact — the skill was never executed');
    eq(w.taskStore.get(result.task.id)?.paymentStatus, 'submitted', 'record payment status is submitted (outcome unknown)');
    ok(w.taskStore.events(result.task.id).some((e) => e.detail.includes('chain verification ambiguous')), 'the event trail records the chain ambiguity');
    ok(w.taskStore.events(result.task.id).some((e) => e.detail.includes('verifier threw')), 'the event trail records that the verifier threw');
    eq(w.facilitator.records.size, 1, 'the facilitator DID settle (the verifier, not the settlement, failed)');
  } finally {
    await w.close();
  }
});

test('chain gate: facilitator/chain disagreement fails the task — the chain wins, both sides’ evidence is preserved', async () => {
  // The facilitator settles and its record claims the payment is fine
  // (correct attribution, test-double block). The chain says the SAME tx
  // hash is a finalized transfer to a DIFFERENT recipient for a
  // DIFFERENT amount. The gate must fail the task on the chain evidence
  // and preserve both claims for reconciliation by digest.
  const w = await buildWorld(new ConfigurableChainVerifier({
    kind: 'summary',
    summary: chainSummary({ recipient: AGENT_ACCOUNT, amount: '999' }),
  }));
  try {
    const result = await runPaid(w);
    notOk(result.paid, 'facilitator/chain disagreement is not paid');
    eq(result.task.status.state, 'TASK_STATE_FAILED', 'disagreement fails the task');
    ok(!result.task.artifacts || result.task.artifacts.length === 0, 'no artifact — the skill was never executed');
    const messageText = String(result.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '');
    ok(messageText.includes('recipient mismatch'), `failure names the chain disagreement (got: ${messageText})`);
    const record = w.taskStore.get(result.task.id);
    eq(record?.paymentStatus, 'failed', 'record payment status is failed');
    ok(typeof record?.paymentDigest === 'string' && record.paymentDigest.length === 64, 'record preserves the digest (reconciliation key)');
    ok(typeof record?.txHash === 'string' && record.txHash.length === 64, 'record preserves the facilitator tx hash');
    eq(w.facilitator.records.size, 1, 'the facilitator record still exists (its claim is preserved, not deleted)');
    const facRecord = [...w.facilitator.records.values()][0] as { txHash: string };
    eq(record?.txHash, facRecord.txHash, 'the record links the facilitator’s tx hash to the failed task');
    ok(w.taskStore.events(result.task.id).some((e) => e.detail.includes('chain verification mismatch')), 'the event trail records the mismatch');
    ok(w.taskStore.events(result.task.id).some((e) => e.detail.includes(AGENT_ACCOUNT)), 'the event trail records the chain’s recipient');
    ok(w.taskStore.events(result.task.id).some((e) => e.detail.includes('999')), 'the event trail records the chain’s amount');
  } finally {
    await w.close();
  }
});

test('chain gate: absent verifier fails closed — the paid task stays INPUT_REQUIRED and the skill never executes', async () => {
  const w = await buildWorld(null);
  try {
    const result = await runPaid(w);
    notOk(result.paid, 'absent verifier is not paid');
    eq(result.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'absent verifier keeps the task INPUT_REQUIRED (outcome unknown)');
    ok(!result.task.artifacts || result.task.artifacts.length === 0, 'no artifact — the skill was never executed');
    const messageText = String(result.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '');
    ok(messageText.includes('cannot be confirmed on chain'), `waiting message names the chain ambiguity (got: ${messageText})`);
    eq(w.taskStore.get(result.task.id)?.paymentStatus, 'submitted', 'record payment status is submitted (outcome unknown)');
    ok(w.taskStore.events(result.task.id).some((e) => e.detail.includes('no chain verifier configured')), 'the event trail records that no verifier is configured');
    eq(w.facilitator.records.size, 1, 'the facilitator DID settle (the missing verifier, not the settlement, blocks execution)');
  } finally {
    await w.close();
  }
});

// ── runner ──────────────────────────────────────────────────────────────────

let passed = 0;
// ── pre-settlement policy gate ─────────────────────────────────────────

import { PolicyEngine, InMemoryPolicyBackend } from '../src/pairing/policyEngine.js';

function paymentPolicy(over: Record<string, unknown> = {}): PolicyEngine {
  const e = new PolicyEngine({ backend: new InMemoryPolicyBackend(), now: () => Date.now() });
  // Both sides decide: the caller's executor (pre-signing) and the provider
  // server (pre-verify + post-settlement re-evaluation).
  for (const agentId of [PROVIDER_AGENT_ID, CALLER_AGENT_ID]) {
    const doc = {
      schema: 'agenttrust.policy/1', policyId: 'pol.pay.reverse.' + agentId, version: '1.0.0',
      owner: OWNER, agentId, action: 'payment.authorize', resource: 'reverse_text',
      requiredCapabilities: [], requiredPermissions: [], network: CAIP2, spending: null,
      approval: 'never', validFrom: null, validUntil: null, status: 'active', effect: 'allow',
      createdAt: 1_700_000_000, updatedAt: 1_700_000_000, audit: { createdBy: OWNER, reason: 'test' },
      ...over,
    };
    ok(e.define(doc, { owner: OWNER }).ok, 'payment policy defined for ' + agentId);
  }
  return e;
}

function revokePaymentPolicy(policy: PolicyEngine): void {
  for (const agentId of [PROVIDER_AGENT_ID, CALLER_AGENT_ID]) {
    const out = policy.define({
      schema: 'agenttrust.policy/1', policyId: 'pol.pay.reverse.' + agentId, version: '1.0.1',
      owner: OWNER, agentId: agentId, action: 'payment.authorize', resource: 'reverse_text',
      requiredCapabilities: [], requiredPermissions: [], network: CAIP2, spending: null,
      approval: 'never', validFrom: null, validUntil: null, status: 'revoked', effect: 'allow',
      createdAt: 1_700_000_001, updatedAt: 1_700_000_001, audit: { createdBy: OWNER, reason: 'revoked' },
    }, { owner: OWNER });
    ok(out.ok, 'policy revoked for ' + agentId);
  }
}

test('policy pre-settlement: DENY means the facilitator is never asked to verify or settle', async () => {
  const w = await buildWorld(new ConfigurableChainVerifier({ kind: 'summary', summary: chainSummary() }), paymentPolicy({ status: 'revoked' }));
  try {
    const result = await runPaid(w);
    notOk(result.paid, 'denied payment is not paid');
    eq(w.facilitator.settleCalls, 0, 'facilitator settle NEVER called');
    eq(w.facilitator.verifyCalls, 0, 'facilitator verify NEVER called either (policy runs first)');
    eq(result.task.status.state, 'TASK_STATE_FAILED', 'task failed');
    const messageText = String(result.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '');
    ok(messageText.includes('policy_deny:policy_revoked'), 'failure names the policy denial: ' + messageText);
    ok(!result.task.artifacts || result.task.artifacts.length === 0, 'no artifact');
  } finally { await w.close(); }
});

test('policy pre-settlement: ALLOW keeps the existing verification and settlement gates mandatory', async () => {
  const w = await buildWorld(new ConfigurableChainVerifier({ kind: 'summary', summary: chainSummary() }), paymentPolicy());
  try {
    const result = await runPaid(w);
    ok(result.paid, 'allowed payment completes');
    eq(w.facilitator.settleCalls, 1, 'settled exactly once (through the existing gate)');
    eq(result.task.status.state, 'TASK_STATE_COMPLETED', 'completed');
  } finally { await w.close(); }
});

test('policy pre-settlement: REQUIRE_APPROVAL means no settlement before a valid approval', async () => {
  const w = await buildWorld(new ConfigurableChainVerifier({ kind: 'summary', summary: chainSummary() }), paymentPolicy({ approval: 'always', effect: 'approval_required' }));
  try {
    const result = await runPaid(w);
    notOk(result.paid, 'not paid while approval is pending');
    eq(w.facilitator.settleCalls, 0, 'no settlement before approval (the caller-side boundary refusal)');
    eq(w.facilitator.verifyCalls, 0, 'no verification before approval either');
    ok(result.task.status.state !== 'TASK_STATE_COMPLETED', 'skill never executed: ' + result.task.status.state);
    ok(!result.task.artifacts || result.task.artifacts.length === 0, 'no artifact');
    ok(String(result.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '').includes('policy_'), 'refusal names the policy outcome');
  } finally { await w.close(); }
});

test('policy pre-settlement: policy database unavailable fails closed (deny, no settle)', async () => {
  const policy = paymentPolicy();
  policy.setAvailable(false);
  const w = await buildWorld(new ConfigurableChainVerifier({ kind: 'summary', summary: chainSummary() }), policy);
  try {
    const result = await runPaid(w);
    notOk(result.paid, 'unavailable policy does not authorize payment');
    eq(w.facilitator.settleCalls, 0, 'no settlement when policy is unavailable');
    eq(result.task.status.state, 'TASK_STATE_FAILED', 'failed closed');
  } finally { await w.close(); }
});

test('policy revoked between settlement authorization and execution: execution refused, no second settle', async () => {
  const policy = paymentPolicy();
  // Wire the server with a policy engine whose chain verifier denies, so we
  // prove the post-settlement re-evaluation exists independently: revoke
  // AFTER the pre-settlement ALLOW by denying re-evaluation deterministically.
  // Simpler deterministic route: revoke via a fresh world where the
  // pre-settlement decision is ALLOW (v1.0.0) and the post-settlement
  // re-evaluation reads the revoked v1.0.1. That requires timing control
  // inside settle; emulate it with a facilitator settle wrapper that
  // revokes the policy mid-flight.
  const w = await buildWorld(new ConfigurableChainVerifier({ kind: 'summary', summary: chainSummary() }), policy);
  try {
    const originalSettle = w.facilitator.settle.bind(w.facilitator);
    let revoked = false;
    w.facilitator.settle = async (payload: never, requirements: never, opts?: never) => {
      if (!revoked) {
        revoked = true;
        revokePaymentPolicy(policy);
      }
      return originalSettle(payload, requirements, opts);
    };
    const result = await runPaid(w);
    notOk(result.paid, 'revoked before execution is not paid-executed');
    eq(w.facilitator.settleCalls, 1, 'settled exactly once — revocation never triggers a second settle');
    ok(result.task.status.state !== 'TASK_STATE_COMPLETED', 'skill did not execute after revocation: ' + result.task.status.state);
    ok(!result.task.artifacts || result.task.artifacts.length === 0, 'no artifact');
    // The server-side pre-settlement gate fired on resubmission: the task is
    // honestly FAILED with the policy denial recorded; the client-side
    // facilitator settlement record is the preserved evidence (nothing was
    // erased, and no second settlement was attempted).
    const record = w.taskStore.get(result.task.id);
    eq(record?.taskState, 'TASK_STATE_FAILED', 'server refused before executing');
    eq(w.facilitator.records.size, 1, 'the single client-side settlement record is preserved');
    ok([...w.facilitator.records.values()].every((r) => r.txHash.length === 64), 'facilitator tx evidence intact');
    ok(String(result.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '').includes('policy'), 'failure names the policy refusal');
  } finally { await w.close(); }
});

test('policy pre-settlement: each paid task settles exactly once (distinct tasks, no double-settle per task)', async () => {
  const w = await buildWorld(new ConfigurableChainVerifier({ kind: 'summary', summary: chainSummary() }), paymentPolicy());
  try {
    const first = await runPaid(w);
    ok(first.paid, 'first task paid');
    eq(w.facilitator.settleCalls, 1, 'settled once for the first task');
    const second = await runPaid(w);
    ok(second.paid, 'second (distinct) task paid');
    eq(w.facilitator.settleCalls, 2, 'one settlement per task — resubmission idempotency is covered by the chain-gate recovery tests above');
    notOk(first.task.id === second.task.id, 'distinct tasks');
  } finally { await w.close(); }
});

test('R-01.17 A2A server without a policy refuses paid tasks', async () => {
  // Note: the caller-side executor settles before submitting (its
  // authorize hook is the client-side control and is unwired here), so
  // the server-side guard is what this test proves: the server refuses
  // the task, never executes the skill, and returns no artifact.
  const w = await buildWorld(new ConfigurableChainVerifier({ kind: 'summary', summary: chainSummary() }), undefined, undefined, true);
  try {
    const result = await runPaid(w);
    notOk(result.paid, 'not paid without a policy');
    eq(result.task.status.state, 'TASK_STATE_FAILED', 'task failed');
    const messageText = String(result.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '');
    ok(messageText.includes('policy_'), 'failure names the policy outcome: ' + messageText);
    ok(!result.task.artifacts || result.task.artifacts.length === 0, 'no artifact');
  } finally { await w.close(); }
});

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
console.log(`\na2a-chain-verification: ${passed} passed, ${failed} failed (${tests.length} total)`);
process.exit(failed ? 1 : 0);
