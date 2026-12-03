/**
 * Post-settlement evidence verification regression tests
 * (`src/a2a/verifySettlement.ts`, used by `scripts/a2a-testnet-e2e.mts`).
 *
 * The runner used to require the facilitator detail record
 * (`GET /payment/:digest`) to return `agentId` and `walletId` matching the
 * caller. The facilitator does NOT return those fields (verified live for
 * the Agent B payment: its record carries only digest, transaction hash,
 * requirements, state, and transitions), so the check saw
 * `undefined/undefined` and failed with EVIDENCE MISMATCH (exit 5) even
 * though the settlement was finalized and correct.
 *
 * Attribution is now verified through the durable A2A task record
 * (`callerAgentId` + `walletId`), which is the record the provider itself
 * wrote when the caller submitted the payment — combined with digest, tx
 * hash, facilitator `finalized`, and an independent on-chain read.
 *
 * Fixtures are the REAL Agent B first-payment evidence (no new transaction):
 *   agent 1500, wallet w_e6c40638601ffa819304e575,
 *   sender 4jaNVVejGDeKv9N5zTks1Xt64o2jbt1ZPBEamNiajuhjT5xXHe,
 *   recipient 4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d,
 *   amount 1 microCCD, Testnet,
 *   digest d36b09a7240c960d2f08e002220437ef36fb05c9027c8bfd7efac5c2bb1cd50d,
 *   tx 6422a24186745847f17f5d74722013181ff6012116c2e45481e1bc9987755251,
 *   block 00d6efc9c49f81af9c71acf07a826cc6b33e89b50c1c9d4065bd9a848f931fc5,
 *   task 66f4f4b4-4d23-4178-83a4-7f7a04d9ccf2, sponsor 3xRV448Q….
 * NOTE: the task description lists digest d544a992… — that is the FIRST
 * (Agent A) payment's digest, NOT Agent B's. The actual Agent B digest,
 * taken from the task + facilitator records, is d36b09a7… (used here).
 *
 * No node, no broadcast, no signing, no permission change: the verifier is
 * pure, every test runs against in-memory fixtures.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/a2a-settlement-evidence.test.mts
 */

import { eq, ok } from './helpers.mjs';
import {
  SettlementEvidenceMismatch,
  verifySettlementEvidence,
  type FacilitatorDetailRecord,
  type SettlementDemand,
  type SettlementReceipt,
  type TaskRecordEvidence,
} from '../src/a2a/verifySettlement.js';
import type { ChainTransferSummary } from '../src/x402/provider.js';

// ── Real Agent B first-payment evidence (verified live, 2026-11-25) ────────

const AGENT_ID = '1500';
const WALLET_ID = 'w_e6c40638601ffa819304e575';
const SENDER = '4jaNVVejGDeKv9N5zTks1Xt64o2jbt1ZPBEamNiajuhjT5xXHe';
const RECIPIENT = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SPONSOR = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const DIGEST = 'd36b09a7240c960d2f08e002220437ef36fb05c9027c8bfd7efac5c2bb1cd50d';
const TX = '6422a24186745847f17f5d74722013181ff6012116c2e45481e1bc9987755251';
const BLOCK_HASH = '00d6efc9c49f81af9c71acf07a826cc6b33e89b50c1c9d4065bd9a848f931fc5';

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
  // Exactly what the live facilitator returns for this digest: NO agentId,
  // NO walletId — only digest, tx, requirements, state, transitions.
  return {
    paymentDigest: DIGEST,
    state: 'finalized',
    finalized: true,
    transactionHash: TX,
    requirements: {
      network: NETWORK,
      payTo: RECIPIENT,
      amount: '1',
      asset: 'CCD',
      resourceUrl: 'http://127.0.0.1:4020/a2a/agents/1004/tasks/66f4f4b4-4d23-4178-83a4-7f7a04d9ccf2',
    },
    attempted: 1,
  };
}

function validTaskRecord(): TaskRecordEvidence {
  return {
    paymentStatus: 'settled',
    txHash: TX,
    paymentDigest: DIGEST,
    callerAgentId: AGENT_ID,
    walletId: WALLET_ID,
    providerAgentId: '1004',
    taskState: 'TASK_STATE_COMPLETED',
  };
}

function validChain(): ChainTransferSummary {
  return {
    status: 'finalized',
    sender: SENDER,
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
    agentId: AGENT_ID,
    walletId: WALLET_ID,
    agentAccount: SENDER,
    expectedSponsor: SPONSOR,
  };
}

function verifyAll(overrides: {
  receipt?: Partial<SettlementReceipt>;
  facilitatorDetail?: Partial<FacilitatorDetailRecord>;
  taskRecord?: Partial<TaskRecordEvidence>;
  chain?: Partial<ChainTransferSummary>;
  demand?: Partial<SettlementDemand>;
} = {}) {
  return verifySettlementEvidence({
    receipt: { ...validReceipt(), ...(overrides.receipt ?? {}) },
    facilitatorDetail: { ...validFacilitatorDetail(), ...(overrides.facilitatorDetail ?? {}) },
    taskRecord: { ...validTaskRecord(), ...(overrides.taskRecord ?? {}) },
    chain: { ...validChain(), ...(overrides.chain ?? {}) },
    demand: { ...demand(), ...(overrides.demand ?? {}) },
  });
}

// ── test harness ────────────────────────────────────────────────────────────

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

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

// ── 1. Valid Agent B evidence passes (no facilitator agentId/walletId) ─────

test('valid Agent B evidence passes without facilitator agentId/walletId', () => {
  const out = verifyAll();
  eq(out.ok, true, 'verifier returns ok');
  eq(out.paymentDigest, DIGEST, 'digest');
  eq(out.transaction, TX, 'tx');
  eq(out.blockHash, BLOCK_HASH, 'block hash');
  eq(out.sender, SENDER, 'sender');
  eq(out.recipient, RECIPIENT, 'recipient');
  eq(out.amountMicroCcd, '1', 'amount');
  eq(out.sponsor, SPONSOR, 'sponsor');
});

// ── 2. Wrong Agent ID in the task record fails ─────────────────────────────

test('wrong Agent ID in task record fails', () => {
  expectMismatch(
    () => verifyAll({ taskRecord: { callerAgentId: '1004' } }),
    'callerAgentId=1004',
    'wrong agent id',
  );
});

// ── 3. Wrong Wallet ID in the task record fails ────────────────────────────

test('wrong Wallet ID in task record fails', () => {
  expectMismatch(
    () => verifyAll({ taskRecord: { walletId: 'w_000000000000000000000000' } }),
    'walletId=w_000000000000000000000000',
    'wrong wallet id',
  );
});

// ── 4. Wrong on-chain sender fails ─────────────────────────────────────────

test('wrong on-chain sender fails', () => {
  expectMismatch(
    () =>
      verifyAll({
        chain: { sender: '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf' },
      }),
    'chain sender 3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf',
    'wrong chain sender (owner wallet must never be the sender)',
  );
});

// ── 5. Wrong transaction hash fails ────────────────────────────────────────

test('wrong transaction hash fails', () => {
  expectMismatch(
    () =>
      verifyAll({
        facilitatorDetail: {
          transactionHash: 'fe610c1604d8cd23ae5dd02db49342423acb4dcbdf6bcc1187d0ba2b7eb13a81',
        },
      }),
    'facilitator record tx fe610c16',
    'facilitator tx != receipt tx (Agent A first-payment tx must not pass as Agent B)',
  );
});

// ── 6. Wrong digest fails ──────────────────────────────────────────────────

test('wrong digest fails', () => {
  expectMismatch(
    () =>
      verifyAll({
        taskRecord: {
          paymentDigest: 'd544a992c9cea3b3b22ae8054dba7d2cde1e22e87c2f849d7adefa6852c942a7',
        },
      }),
    'paymentDigest=d544a992',
    'task digest != receipt digest (Agent A digest must not pass as Agent B)',
  );
});

// ── 7. Wrong recipient or amount fails ─────────────────────────────────────

test('wrong recipient fails', () => {
  expectMismatch(
    () => verifyAll({ chain: { recipient: '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf' } }),
    'chain recipient 3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf',
    'wrong chain recipient',
  );
});

test('wrong amount fails', () => {
  expectMismatch(() => verifyAll({ chain: { amount: '2' } }), 'chain amount 2', 'wrong chain amount');
  expectMismatch(
    () => verifyAll({ receipt: { amount: '2' } }),
    'receipt terms differ',
    'wrong receipt amount',
  );
});

// ── 8. Facilitator state other than finalized is not success ───────────────

test('facilitator state other than finalized fails', () => {
  expectMismatch(
    () => verifyAll({ facilitatorDetail: { state: 'outcome_unknown', finalized: false } }),
    'not finalized',
    'outcome_unknown must not pass',
  );
  expectMismatch(
    () => verifyAll({ facilitatorDetail: { state: 'created', finalized: false } }),
    'not finalized',
    'created must not pass',
  );
  // Even with finalized=true, a non-finalized state must not pass.
  expectMismatch(
    () => verifyAll({ facilitatorDetail: { state: 'submitted', finalized: true } }),
    'state=submitted',
    'submitted state must not pass even when finalized=true',
  );
});

// ── 9. Missing task attribution is not skipped ─────────────────────────────

test('missing task attribution fails (never skipped)', () => {
  const noAgent = validTaskRecord();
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
    'missing callerAgentId must fail closed',
  );
  const noWallet = validTaskRecord();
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
    'missing walletId must fail closed',
  );
});

// ── 10. A payment must not be recorded twice ───────────────────────────────

test('conflicting second settlement for the same digest fails', () => {
  // Same digest, but the facilitator claims a DIFFERENT tx than the task
  // record — two transactions claiming one digest is a duplicate/conflict,
  // not a second valid settlement.
  expectMismatch(
    () =>
      verifyAll({
        facilitatorDetail: {
          transactionHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        },
      }),
    'facilitator record tx aaaaaaaa',
    'duplicate/conflicting tx for one digest must fail',
  );
});

test('verifier is pure: re-running on the same evidence changes nothing', () => {
  const receipt = validReceipt();
  const facilitatorDetail = validFacilitatorDetail();
  const taskRecord = validTaskRecord();
  const chain = validChain();
  const before = JSON.stringify({ receipt, facilitatorDetail, taskRecord, chain });
  const first = verifySettlementEvidence({
    receipt,
    facilitatorDetail,
    taskRecord,
    chain,
    demand: demand(),
  });
  const second = verifySettlementEvidence({
    receipt,
    facilitatorDetail,
    taskRecord,
    chain,
    demand: demand(),
  });
  eq(JSON.stringify(first), JSON.stringify(second), 'same evidence, same result');
  eq(
    JSON.stringify({ receipt, facilitatorDetail, taskRecord, chain }),
    before,
    'verifier must not mutate its evidence inputs',
  );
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
console.log(`\na2a-settlement-evidence: ${passed}/${tests.length} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
