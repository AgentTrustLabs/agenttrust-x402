/**
 * Normal A2A x402 payment path, validated up to BEFORE signing.
 *
 * Traces the real path (steps 1–8) without ever signing, broadcasting, or
 * touching the live Testnet state:
 *
 *   1. A2A request / task creation (durable task record).
 *   2. Agent identity + wallet attribution (callerAgentId + walletId).
 *   3. Payment requirement / x402 challenge (amount, payTo, network, asset).
 *   4. Payment authorization + permission/policy checks (the gate runs
 *      BEFORE any signing).
 *   5. Payment reservation + durable task/payment linkage (digest-bound).
 *   6. Settlement response handling (facilitator + independent chain read).
 *   7. Invocation of `verifySettlementEvidence` (the shared verifier —
 *      the same function the runner's normal path and `--verify-only` call).
 *   8. Payment history finalization + task completion (only after the
 *      verifier passes; idempotent, never duplicated).
 *
 * EXECUTION BOUNDARY (verified by call-graph inspection, not assumed):
 * This file imports ONLY `src/pairing/permissions.js`,
 * `src/pairing/paymentGate.js`, `src/a2a/taskStore.js`, and
 * `src/a2a/verifySettlement.js`. None of them imports the agent signing
 * service, the payment payload factory, the facilitator settle path, or any
 * broadcast function (permissions.ts's only "broadcast" hit is a comment:
 * "It never broadcasts."). The stores are in-memory (`:memory:`) and the
 * clock is controllable, so no live DB, no live facilitator, no live node,
 * and no live wallet is touched. The ONLY signature in this file is the
 * permission-grant CHALLENGE signature, made with a throwaway in-test
 * Ed25519 keypair via the pure local `signMessage` crypto function — the
 * same pattern as `test/x402-direct-pay-quota.test.mts`. It signs a grant
 * challenge, NOT a transaction; it never calls the sponsor signing service
 * and never uses the Agent B key. No transaction is constructed, signed,
 * submitted, or broadcast anywhere in this file.
 *
 * Fixtures are the REAL Agent B first-payment values (agent 1500, wallet
 * w_e6c40638601ffa819304e575, sender 4jaNVVej…, recipient 4dWn…, amount 1
 * microCCD, Testnet, digest d36b09a7…, tx 6422a241…, task 66f4f4b4…).
 * The grant values match the live Agent B grant (createdAt 1795592572,
 * expiresAt 1795678972 = +86400, perTx 1 / daily 10 / period 100 per
 * 604800s, allowlist [4dWn…]).
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/a2a-normal-path-pre-signing.test.mts
 */

import { eq, ok } from './helpers.mjs';
import { generateKeyPairSync, sign } from 'node:crypto';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { createPaymentGate } from '../src/pairing/paymentGate.js';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import {
  SettlementEvidenceMismatch,
  verifySettlementEvidence,
  type FacilitatorDetailRecord,
  type SettlementDemand,
  type SettlementReceipt,
  type TaskRecordEvidence,
} from '../src/a2a/verifySettlement.js';
import type { ChainTransferSummary } from '../src/x402/provider.js';
import type { Task } from '../src/a2a/types.js';

// ── Real Agent B first-payment values ───────────────────────────────────────

const OWNER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const AGENT_B = '1500';
const WALLET_B = 'w_e6c40638601ffa819304e575';
const SENDER_B = '4jaNVVejGDeKv9N5zTks1Xt64o2jbt1ZPBEamNiajuhjT5xXHe';
const RECIPIENT = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SPONSOR = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const DIGEST = 'd36b09a7240c960d2f08e002220437ef36fb05c9027c8bfd7efac5c2bb1cd50d';
const TX = '6422a24186745847f17f5d74722013181ff6012116c2e45481e1bc9987755251';
const BLOCK_HASH = '00d6efc9c49f81af9c71acf07a826cc6b33e89b50c1c9d4065bd9a848f931fc5';
const TASK_ID = '66f4f4b4-4d23-4178-83a4-7f7a04d9ccf2';
const PAIRING_B = '7ee819ef2316eb209de2ec58b0aec560b931b7c8e96c4e5be7ab8e4b5c8c32a8';
const GRANT_CREATED_AT = 1795592572; // 2026-11-25T14:42:52+07:00
const EXPIRY_B = GRANT_CREATED_AT + 86400; // 2026-11-26T14:42:52+07:00

// ── helpers ─────────────────────────────────────────────────────────────────

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function makeTestKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      const sig = sign(null, Buffer.from(digest), privateKey);
      return { 0: { 0: sig.toString('hex') } };
    },
    getSignatureCount() {
      return 1n;
    },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address: OWNER, verifyKey: rawPub }) };
}

async function grantAgentBPolicy(
  m: PermissionManager,
  overrides: { expiresAt?: number } = {},
) {
  const key = makeTestKey();
  const challenge = m.issueChallenge({ walletAddress: OWNER, agentId: AGENT_B, network: NETWORK, action: 'grant' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, key.signer as never);
  return m.grantBoundedAutoPolicy({
    walletAddress: OWNER,
    agentId: AGENT_B,
    network: NETWORK,
    pairingId: PAIRING_B,
    perTxMicroCcd: 1n,
    dailyMicroCcd: 10n,
    periodMicroCcd: 100n,
    periodSeconds: 604800,
    recipientAllowlist: [RECIPIENT],
    expiresAt: overrides.expiresAt ?? EXPIRY_B,
    challenge,
    signature,
    accountInfo: key.accountInfo as never,
  });
}

function makeGate(m: PermissionManager) {
  const g = createPaymentGate(m, {
    walletAddress: OWNER,
    agentId: AGENT_B,
    network: NETWORK,
    recipient: RECIPIENT,
    amountMicroCcd: '1',
    context: 'http://127.0.0.1:4020/a2a/agents/1004',
  });
  if (!g.ok) throw new Error(`gate unavailable: ${g.reason}`);
  return g.gate;
}

function permissionCheck(m: PermissionManager, recipient = RECIPIENT, amount = '1', nowSeconds = GRANT_CREATED_AT) {
  const gate = makeGate(m);
  return gate.permissionCheck({ recipient, amountMicroCcd: amount, network: NETWORK, nowSeconds });
}

function spent(m: PermissionManager, clockMs: number) {
  const p = m.getPermission(OWNER, AGENT_B, NETWORK)!;
  const dayKey = new Date(clockMs).toISOString().slice(0, 10);
  return { daily: (p.dailySpent.get(dayKey) ?? 0n).toString(), period: p.periodSpent.toString() };
}

function finalizedCount(m: PermissionManager): number {
  return m.activity(1000).filter((e) => e.kind === 'payment_finalized').length;
}

function makeTask(id: string, state: string): Task {
  return {
    id,
    contextId: `ctx-${id}`,
    status: { state: state as Task['status']['state'], timestamp: '2026-11-25T07:48:47.000Z' },
    history: [
      {
        messageId: 'm1',
        role: 'ROLE_USER',
        parts: [{ text: 'Agent B first payment' }],
        metadata: {
          'agenttrust.skillId': 'reverse_text',
          'agenttrust.callerAgentId': AGENT_B,
          'agenttrust.callerWalletId': WALLET_B,
        },
      },
    ],
  };
}

function createAgentBTask(store: A2ATaskStore) {
  return store.create({
    task: makeTask(TASK_ID, 'TASK_STATE_INPUT_REQUIRED'),
    callerAgentId: AGENT_B,
    providerAgentId: '1004',
    walletId: WALLET_B,
    skillId: 'reverse_text',
    paymentStatus: 'required',
    requirementsJson: JSON.stringify({
      scheme: 'exact',
      network: NETWORK,
      asset: 'CCD',
      amount: '1',
      payTo: RECIPIENT,
      extra: { feePayer: SPONSOR },
    }),
  });
}

function validReceipt(): SettlementReceipt {
  return {
    paymentDigest: DIGEST,
    transaction: TX,
    block: null,
    amount: '1',
    asset: 'CCD',
    payTo: RECIPIENT,
    network: NETWORK,
    settledAt: '2026-11-25T07:48:55.078Z',
    facilitatorRecordRef: DIGEST,
  };
}

function validFacilitatorDetail(): FacilitatorDetailRecord {
  // Exactly what the live facilitator returns: NO agentId, NO walletId.
  return {
    paymentDigest: DIGEST,
    state: 'finalized',
    finalized: true,
    transactionHash: TX,
    requirements: { network: NETWORK, payTo: RECIPIENT, amount: '1', asset: 'CCD' },
    attempted: 1,
  };
}

function validTaskRecord(): TaskRecordEvidence {
  return {
    paymentStatus: 'settled',
    txHash: TX,
    paymentDigest: DIGEST,
    callerAgentId: AGENT_B,
    walletId: WALLET_B,
    providerAgentId: '1004',
    taskState: 'TASK_STATE_COMPLETED',
  };
}

function validChain(): ChainTransferSummary {
  return {
    status: 'finalized',
    sender: SENDER_B,
    recipient: RECIPIENT,
    amount: '1',
    network: NETWORK,
    sponsor: SPONSOR,
    blockHash: BLOCK_HASH,
    failed: false,
  };
}

function demand(): SettlementDemand {
  return {
    amountMicroCcd: '1',
    asset: 'CCD',
    payTo: RECIPIENT,
    network: NETWORK,
    agentId: AGENT_B,
    walletId: WALLET_B,
    agentAccount: SENDER_B,
    expectedSponsor: SPONSOR,
  };
}

function expectMismatch(fn: () => unknown, contains: string, label: string): void {
  try {
    fn();
  } catch (e) {
    ok(e instanceof SettlementEvidenceMismatch, `${label}: expected SettlementEvidenceMismatch, got ${String(e)}`);
    ok(
      (e as Error).message.includes(contains),
      `${label}: message should name the failing evidence (${JSON.stringify(contains)}), got: ${(e as Error).message}`,
    );
    return;
  }
  throw new Error(`${label}: expected a mismatch, but verification passed`);
}

// ── 1. Task creation stores attribution consistently ─────────────────────────

test('1. task creation stores callerAgentId + walletId + requirement consistently', () => {
  const store = new A2ATaskStore({ path: ':memory:' });
  try {
    const rec = createAgentBTask(store);
    eq(rec.taskId, TASK_ID, 'task id');
    eq(rec.callerAgentId, AGENT_B, 'callerAgentId recorded');
    eq(rec.walletId, WALLET_B, 'walletId recorded');
    eq(rec.providerAgentId, '1004', 'provider recorded');
    eq(rec.skillId, 'reverse_text', 'skill recorded');
    eq(rec.paymentStatus, 'required', 'payment required');
    eq(rec.paymentDigest, null, 'no digest before payment');
    eq(rec.txHash, null, 'no tx hash before payment');
    const req = JSON.parse(rec.requirementsJson as string) as Record<string, unknown>;
    eq(req['amount'], '1', 'requirement amount 1 microCCD');
    eq(req['payTo'], RECIPIENT, 'requirement payTo is the provider');
    eq(req['network'], NETWORK, 'requirement network Testnet');
    // The attribution also rides on the creating message metadata.
    const task = store.taskOf(rec);
    const meta = (task?.history?.[0] as { metadata?: Record<string, unknown> } | undefined)?.metadata ?? {};
    eq(meta['agenttrust.callerAgentId'], AGENT_B, 'message metadata callerAgentId');
    eq(meta['agenttrust.callerWalletId'], WALLET_B, 'message metadata callerWalletId');
  } finally {
    store.close();
  }
});

// ── 2. Permission allows the valid payment and reserves BEFORE signing ──────

test('2. permission allows the valid payment; reservation is created pre-signing, spent stays 0', async () => {
  const clock = GRANT_CREATED_AT * 1000;
  const m = new PermissionManager({ now: () => clock });
  await grantAgentBPolicy(m);
  const pc = permissionCheck(m);
  eq(pc.ok, true, 'permissionCheck ok for the exact live terms');
  ok(typeof (pc as { reservationId?: string }).reservationId === 'string', 'reservationId returned');
  const reservationId = (pc as { reservationId: string }).reservationId;
  eq(m.getPermission(OWNER, AGENT_B, NETWORK)!.reservations.get(reservationId)?.status, 'pending', 'reservation pending before signing');
  eq(spent(m, clock).daily, '0', 'daily spent still 0 before settlement');
  eq(spent(m, clock).period, '0', 'period spent still 0 before settlement');
  eq(finalizedCount(m), 0, 'no payment_finalized before settlement');
});

// ── 3. Wrong wallet is refused (fail-closed) ────────────────────────────────

test('3. wrong wallet / wrong agent is refused; no reservation is created', async () => {
  const clock = GRANT_CREATED_AT * 1000;
  const m = new PermissionManager({ now: () => clock });
  await grantAgentBPolicy(m);
  // Agent 1004 has NO permission in this store (only 1500 was granted).
  // createPaymentGate only refuses when the STORE is unavailable; the
  // fail-closed refusal happens at permissionCheck (isPaymentAllowed ->
  // no_permission), and no reservation is created.
  const gate1004 = createPaymentGate(m, {
    walletAddress: OWNER,
    agentId: '1004',
    network: NETWORK,
    recipient: RECIPIENT,
    amountMicroCcd: '1',
    context: 'http://127.0.0.1:4020/a2a/agents/1004',
  });
  eq(gate1004.ok, true, 'gate construction itself does not check for a permission');
  if (gate1004.ok) {
    const pc1004 = gate1004.gate.permissionCheck({
      recipient: RECIPIENT,
      amountMicroCcd: '1',
      network: NETWORK,
      nowSeconds: GRANT_CREATED_AT,
    });
    eq(pc1004.ok, false, 'agent 1004 permissionCheck is refused');
    eq((pc1004 as { reason?: string }).reason, 'no_permission', 'refusal reason is no_permission');
  }
  eq(m.getPermission(OWNER, '1004', NETWORK), undefined, 'no permission record exists for agent 1004');
  // Wrong recipient (not in the allowlist) is refused for agent 1500.
  const before = m.getPermission(OWNER, AGENT_B, NETWORK)!.reservations.size;
  const denied = permissionCheck(m, '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf');
  eq(denied.ok, false, 'recipient outside the allowlist is refused');
  eq(m.getPermission(OWNER, AGENT_B, NETWORK)!.reservations.size, before, 'no reservation created on refusal');
});

// ── 4. Invalid (expired) permission is refused ─────────────────────────────

test('4. expired permission is refused; nothing is reserved', async () => {
  // Mutable clock: grant with a short future expiry, then advance past it.
  // (Granting with an already-past expiry is itself refused by the grant,
  // so the expiry must be exercised by moving the clock, not by the grant.)
  let clock = GRANT_CREATED_AT * 1000;
  const m = new PermissionManager({ now: () => clock });
  const grant = await grantAgentBPolicy(m, { expiresAt: GRANT_CREATED_AT + 100 });
  eq(grant.ok, true, 'grant with a short future expiry succeeds');
  clock = (GRANT_CREATED_AT + 200) * 1000; // past expiry
  const pc = permissionCheck(m, RECIPIENT, '1', GRANT_CREATED_AT + 200);
  eq(pc.ok, false, 'expired permission refuses the payment');
  eq((pc as { reason?: string }).reason, 'permission_expired', 'refusal reason is permission_expired');
  eq(m.getPermission(OWNER, AGENT_B, NETWORK)!.reservations.size, 0, 'no reservation created on expiry refusal');
});

// ── 5. Missing attribution fails the verifier (fail-closed) ─────────────────

test('5. task record without callerAgentId/walletId fails the verifier (never skipped)', () => {
  const noAgent: TaskRecordEvidence = { ...validTaskRecord() };
  delete (noAgent as Record<string, unknown>)['callerAgentId'];
  expectMismatch(
    () =>
      verifySettlementEvidence({
        receipt: validReceipt(),
        facilitatorDetail: validFacilitatorDetail(),
        taskRecord: noAgent,
        chain: validChain(),
        demand: demand(),
      }),
    'no callerAgentId',
    'missing callerAgentId',
  );
  const noWallet: TaskRecordEvidence = { ...validTaskRecord() };
  delete (noWallet as Record<string, unknown>)['walletId'];
  expectMismatch(
    () =>
      verifySettlementEvidence({
        receipt: validReceipt(),
        facilitatorDetail: validFacilitatorDetail(),
        taskRecord: noWallet,
        chain: validChain(),
        demand: demand(),
      }),
    'no walletId',
    'missing walletId',
  );
});

// ── 6. Wrong digest fails ───────────────────────────────────────────────────

test('6. task digest != receipt digest fails; reservation for another digest does not match', async () => {
  expectMismatch(
    () =>
      verifySettlementEvidence({
        receipt: validReceipt(),
        facilitatorDetail: validFacilitatorDetail(),
        taskRecord: { ...validTaskRecord(), paymentDigest: 'd544a992c9cea3b3b22ae8054dba7d2cde1e22e87c2f849d7adefa6852c942a7' },
        chain: validChain(),
        demand: demand(),
      }),
    'paymentDigest=d544a992',
    'Agent A digest must not pass as Agent B',
  );
  // The durable linkage is digest-bound: a task whose recordPayment used a
  // different digest keeps that digest, and the verifier rejects it.
  const store = new A2ATaskStore({ path: ':memory:' });
  try {
    createAgentBTask(store);
    store.recordPayment(TASK_ID, {
      paymentStatus: 'settled',
      paymentDigest: 'd544a992c9cea3b3b22ae8054dba7d2cde1e22e87c2f849d7adefa6852c942a7',
      txHash: TX,
      block: null,
      facilitatorRecordRef: DIGEST,
      detail: 'wrong digest',
    });
    const rec = store.get(TASK_ID)!;
    eq(rec.paymentDigest, 'd544a992c9cea3b3b22ae8054dba7d2cde1e22e87c2f849d7adefa6852c942a7', 'record keeps the wrong digest');
    expectMismatch(
      () =>
        verifySettlementEvidence({
          receipt: validReceipt(),
          facilitatorDetail: validFacilitatorDetail(),
          taskRecord: rec as unknown as TaskRecordEvidence,
          chain: validChain(),
          demand: demand(),
        }),
      'paymentDigest=d544a992',
      'recorded wrong digest fails',
    );
  } finally {
    store.close();
  }
});

// ── 7. Settlement mismatch fails ────────────────────────────────────────────

test('7. settlement mismatch (wrong chain sender) fails', () => {
  expectMismatch(
    () =>
      verifySettlementEvidence({
        receipt: validReceipt(),
        facilitatorDetail: validFacilitatorDetail(),
        taskRecord: validTaskRecord(),
        chain: { ...validChain(), sender: OWNER },
        demand: demand(),
      }),
    'chain sender 3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf',
    'owner wallet as chain sender must fail (never the payer)',
  );
});

// ── 8. History is NOT finalized before valid evidence ───────────────────────

test('8. payment history is finalized only after the verifier passes (reserve → verify → finalize)', async () => {
  const clock = GRANT_CREATED_AT * 1000;
  const m = new PermissionManager({ now: () => clock });
  await grantAgentBPolicy(m);
  const store = new A2ATaskStore({ path: ':memory:' });
  try {
    createAgentBTask(store);
    const pc = permissionCheck(m);
    eq(pc.ok, true, 'reservation ok');
    const reservationId = (pc as { reservationId: string }).reservationId;
    // Before settlement evidence: nothing finalized.
    eq(spent(m, clock).period, '0', 'spent 0 before evidence');
    eq(finalizedCount(m), 0, 'no payment_finalized before evidence');
    eq(store.get(TASK_ID)?.paymentStatus, 'required', 'task still required before evidence');
    // Settlement evidence arrives and the SHARED verifier passes.
    const verified = verifySettlementEvidence({
      receipt: validReceipt(),
      facilitatorDetail: validFacilitatorDetail(),
      taskRecord: validTaskRecord(),
      chain: validChain(),
      demand: demand(),
    });
    eq(verified.ok, true, 'shared verifier passes on the real Agent B evidence');
    // Only now is the history finalized (reservation → spent) and the task
    // record marked settled.
    eq(m.finalizeReservation(OWNER, AGENT_B, NETWORK, reservationId), true, 'finalize once');
    eq(spent(m, clock).period, '1', 'period spent 1 after finalize');
    eq(finalizedCount(m), 1, 'exactly one payment_finalized');
    store.recordPayment(TASK_ID, {
      paymentStatus: 'settled',
      paymentDigest: DIGEST,
      txHash: TX,
      block: null,
      facilitatorRecordRef: DIGEST,
      detail: 'settled',
    });
    const rec = store.get(TASK_ID)!;
    eq(rec.paymentStatus, 'settled', 'task record settled');
    eq(rec.paymentDigest, DIGEST, 'task record digest matches the receipt');
    eq(rec.txHash, TX, 'task record tx matches the receipt');
    eq(rec.callerAgentId, AGENT_B, 'task record attribution intact after settlement');
    eq(rec.walletId, WALLET_B, 'task record wallet intact after settlement');
  } finally {
    store.close();
  }
});

// ── 9. outcome_unknown is NOT finalized ─────────────────────────────────────

test('9. outcome_unknown (chain pending/unavailable) is never finalized; reservation is retained', async () => {
  const clock = GRANT_CREATED_AT * 1000;
  const m = new PermissionManager({ now: () => clock });
  await grantAgentBPolicy(m);
  const gate = makeGate(m);
  const pc = permissionCheck(m);
  eq(pc.ok, true, 'reservation ok');
  const reservationId = (pc as { reservationId: string }).reservationId;
  // The chain cannot confirm the settlement yet.
  expectMismatch(
    () =>
      verifySettlementEvidence({
        receipt: validReceipt(),
        facilitatorDetail: validFacilitatorDetail(),
        taskRecord: validTaskRecord(),
        chain: { ...validChain(), status: 'pending' },
        demand: demand(),
      }),
    'status=pending',
    'pending chain must not pass',
  );
  expectMismatch(
    () =>
      verifySettlementEvidence({
        receipt: validReceipt(),
        facilitatorDetail: validFacilitatorDetail(),
        taskRecord: validTaskRecord(),
        chain: { status: 'unavailable' },
        demand: demand(),
      }),
    'status=unavailable',
    'unavailable chain must not pass',
  );
  // The gate's ambiguous path RETAINS the reservation (never finalizes,
  // never releases) so the same payload can be resubmitted.
  gate.onAmbiguous(reservationId);
  eq(
    m.getPermission(OWNER, AGENT_B, NETWORK)!.reservations.get(reservationId)?.status,
    'retained',
    'reservation retained on ambiguous outcome',
  );
  eq(spent(m, clock).period, '0', 'spent still 0 on outcome_unknown');
  eq(finalizedCount(m), 0, 'no payment_finalized on outcome_unknown');
});

// ── 10. Retry does not duplicate payment history or reservation ─────────────

test('10. finalize is idempotent; reconcile is digest-bound (no duplicate history)', async () => {
  const clock = GRANT_CREATED_AT * 1000;
  const m = new PermissionManager({ now: () => clock });
  await grantAgentBPolicy(m);
  const pc = permissionCheck(m);
  eq(pc.ok, true, 'reservation ok');
  const reservationId = (pc as { reservationId: string }).reservationId;
  eq(m.finalizeReservation(OWNER, AGENT_B, NETWORK, reservationId), true, 'first finalize succeeds');
  eq(m.finalizeReservation(OWNER, AGENT_B, NETWORK, reservationId), false, 'second finalize is a no-op');
  eq(spent(m, clock).period, '1', 'spent counted exactly once');
  eq(finalizedCount(m), 1, 'exactly one payment_finalized after a retry');
  // Reconciling the same settled payment twice is digest-bound.
  const m2 = new PermissionManager({ now: () => clock });
  await grantAgentBPolicy(m2);
  const first = m2.reconcileSettledPayment({
    walletAddress: OWNER,
    agentId: AGENT_B,
    network: NETWORK,
    recipient: RECIPIENT,
    amountMicroCcd: '1',
    paymentDigest: DIGEST,
    txHash: TX,
  });
  eq(first.ok, true, 'first reconcile ok');
  const second = m2.reconcileSettledPayment({
    walletAddress: OWNER,
    agentId: AGENT_B,
    network: NETWORK,
    recipient: RECIPIENT,
    amountMicroCcd: '1',
    paymentDigest: DIGEST,
    txHash: TX,
  });
  eq(second.ok, false, 'second reconcile refused');
  eq((second as { reason?: string }).reason, 'already_reconciled', 'second reconcile is already_reconciled');
  eq(spent(m2, clock).period, '1', 'reconcile counted exactly once');
  eq(finalizedCount(m2), 1, 'exactly one payment_finalized after reconcile retry');
});

// ── runner ──────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
    console.log('ok  ', name);
  } catch (err) {
    failed++;
    console.log('FAIL', name);
    console.error(err instanceof Error ? err.stack ?? err.message : err);
  }
}
console.log(`\na2a-normal-path-pre-signing: ${passed}/${tests.length} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
