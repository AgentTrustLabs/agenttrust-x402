/**
 * Post-settlement evidence verification for the A2A x402 Testnet runner.
 *
 * The runner trusts no single party: a settlement is accepted only when the
 * payment receipt, the facilitator record, the durable A2A task record, and
 * an INDEPENDENT on-chain read all agree on the same digest, transaction,
 * sender, recipient, and amount — and the task record binds that payment to
 * the caller agent + wallet.
 *
 * Facilitator attribution:
 * The facilitator detail record (`GET /payment/:digest`) does NOT return
 * agent/wallet attribution on the detail endpoint (the running service's
 * record carries only digest, transaction hash, requirements, state, and
 * transitions). Attribution is therefore NEVER read from the detail
 * endpoint. The A2A server cross-checks it against the facilitator's
 * payment LIST (`GET /payments`), which does carry the agent/wallet
 * recorded at settle time, and records the outcome on the durable task
 * record (`attributionStatus`: 'verified' when the list carries this
 * payment under the asserted agent/wallet, 'caller-asserted' otherwise).
 * The durable A2A task record (`GET /api/a2a/tasks/:id` →
 * `callerAgentId` + `walletId`, plus `attributionStatus`) remains the
 * attribution source this module reads. A task record with missing
 * attribution fails closed — it is never skipped.
 *
 * This module is pure: it takes the four evidence inputs and the demand and
 * throws `SettlementEvidenceMismatch` on the first disagreement, with a
 * message naming the exact evidence that failed. The runner (normal path
 * and `--verify-only`) and the regression tests all call this one function,
 * so a fix here is a fix everywhere.
 */

import type { ChainTransferSummary } from '../x402/provider.js';

/** Thrown when any required settlement evidence is missing or disagrees. */
export class SettlementEvidenceMismatch extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettlementEvidenceMismatch';
  }
}

/** The x402 payment receipt, as carried on the settled A2A task. */
export interface SettlementReceipt {
  paymentDigest: string;
  transaction: string;
  block: number | null;
  amount: string;
  asset: string;
  payTo: string;
  network: string;
  settledAt: string;
  facilitatorRecordRef: string;
}

/**
 * The facilitator detail record (`GET /payment/:digest`). Carries the
 * transaction hash, the requirements, and the settlement state. It does
 * NOT carry AgentTrust agent/wallet attribution — see the module doc.
 * (Attribution IS cross-checked by the server against the facilitator's
 * payment list, which does carry it; the outcome is recorded on the
 * task record as `attributionStatus`.)
 */
export interface FacilitatorDetailRecord {
  transactionHash?: unknown;
  finalized?: unknown;
  state?: unknown;
  [key: string]: unknown;
}

/**
 * The durable A2A task record (`GET /api/a2a/tasks/:id`). This is the
 * attribution source: `callerAgentId` + `walletId` bind the payment digest
 * to the agent + wallet that submitted it, and `attributionStatus` records
 * whether the server verified that binding against the facilitator's own
 * payment list ('verified') or only has the caller's word for it
 * ('caller-asserted').
 */
export interface TaskRecordEvidence {
  paymentStatus?: unknown;
  txHash?: unknown;
  paymentDigest?: unknown;
  callerAgentId?: unknown;
  walletId?: unknown;
  attributionStatus?: unknown;
  [key: string]: unknown;
}

/** What the caller demanded before paying (the preflight terms). */
export interface SettlementDemand {
  /** Exact amount in microCCD, e.g. '1'. */
  amountMicroCcd: string;
  /** Asset, e.g. 'CCD'. */
  asset: string;
  /** Provider payTo (recipient account). */
  payTo: string;
  /** CAIP-2 network, e.g. ccd:4221332d34e1694168c2a0c0b3fd0f27. */
  network: string;
  /** Caller agent id, e.g. '1500'. */
  agentId: string;
  /** Caller wallet id, e.g. 'w_e6c40638601ffa819304e575'. */
  walletId: string;
  /** Caller on-chain account. */
  agentAccount: string;
  /** Expected sponsor / fee payer (checked only when the chain reports one). */
  expectedSponsor?: string;
}

export interface VerifiedSettlement {
  ok: true;
  paymentDigest: string;
  transaction: string;
  /** Chain block hash (null when the chain read did not report one). */
  blockHash: string | null;
  sender: string;
  recipient: string;
  amountMicroCcd: string;
  sponsor: string | null;
}

function mismatch(message: string): never {
  throw new SettlementEvidenceMismatch(message);
}

/**
 * Verify a settled payment against the demand. Throws
 * `SettlementEvidenceMismatch` naming the exact evidence that disagrees.
 * Every required check is fail-closed: a missing field fails, it is never
 * treated as "matches".
 */
export function verifySettlementEvidence(input: {
  receipt: SettlementReceipt;
  facilitatorDetail: FacilitatorDetailRecord;
  taskRecord: TaskRecordEvidence;
  chain: ChainTransferSummary;
  demand: SettlementDemand;
}): VerifiedSettlement {
  const { receipt, facilitatorDetail, taskRecord, chain, demand } = input;

  // 1. The receipt must match the exact terms demanded.
  if (
    receipt.amount !== demand.amountMicroCcd ||
    receipt.asset !== demand.asset ||
    receipt.payTo !== demand.payTo ||
    receipt.network !== demand.network
  ) {
    mismatch(
      `receipt terms differ from the demand: amount=${receipt.amount} asset=${receipt.asset} ` +
        `payTo=${receipt.payTo} network=${receipt.network} (expected ${demand.amountMicroCcd} ${demand.asset} to ${demand.payTo} on ${demand.network}).`,
    );
  }

  // 2. Facilitator record: same transaction, finalized.
  //    Attribution is NOT read here — the facilitator does not return
  //    agentId/walletId on the detail record (see the module doc).
  if (facilitatorDetail.transactionHash !== receipt.transaction) {
    mismatch(
      `facilitator record tx ${String(facilitatorDetail.transactionHash)} != receipt tx ${receipt.transaction}.`,
    );
  }
  if (facilitatorDetail.finalized !== true) {
    mismatch(
      `facilitator record for digest ${receipt.paymentDigest} is not finalized (state=${String(facilitatorDetail.state)}).`,
    );
  }
  if (typeof facilitatorDetail.state === 'string' && facilitatorDetail.state !== 'finalized') {
    mismatch(
      `facilitator record for digest ${receipt.paymentDigest} has state=${facilitatorDetail.state} (not finalized).`,
    );
  }

  // 3. Durable A2A task record: settled, same tx + digest, and the
  //    attribution (caller agent + wallet) that the detail endpoint
  //    cannot give. The server records whether that binding was
  //    verified against the facilitator's payment list
  //    (`attributionStatus`); this check binds the payment to the
  //    demanded payer regardless. Missing attribution fails closed —
  //    it is never skipped.
  if (taskRecord.paymentStatus !== 'settled') {
    mismatch(`task record paymentStatus=${String(taskRecord.paymentStatus)} (expected settled).`);
  }
  if (taskRecord.txHash !== receipt.transaction) {
    mismatch(`task record txHash=${String(taskRecord.txHash)} != receipt tx ${receipt.transaction}.`);
  }
  if (taskRecord.paymentDigest !== receipt.paymentDigest) {
    mismatch(
      `task record paymentDigest=${String(taskRecord.paymentDigest)} != receipt digest ${receipt.paymentDigest}.`,
    );
  }
  if (typeof taskRecord.callerAgentId !== 'string' || taskRecord.callerAgentId.length === 0) {
    mismatch('task record has no callerAgentId — attribution missing, cannot verify the payer.');
  }
  if (taskRecord.callerAgentId !== demand.agentId) {
    mismatch(`task record callerAgentId=${taskRecord.callerAgentId} != caller agent ${demand.agentId}.`);
  }
  if (typeof taskRecord.walletId !== 'string' || taskRecord.walletId.length === 0) {
    mismatch('task record has no walletId — attribution missing, cannot verify the payer wallet.');
  }
  if (taskRecord.walletId !== demand.walletId) {
    mismatch(`task record walletId=${taskRecord.walletId} != caller wallet ${demand.walletId}.`);
  }

  // 4. INDEPENDENT on-chain read: the facilitator's word is not enough.
  if (chain.status !== 'finalized') {
    mismatch(`independent chain read for ${receipt.transaction}: status=${chain.status} (not finalized).`);
  }
  if (chain.failed === true) {
    mismatch(`chain reports transaction ${receipt.transaction} as FAILED (finalized but failed).`);
  }
  if (chain.sender !== demand.agentAccount) {
    mismatch(`chain sender ${chain.sender ?? 'unknown'} != caller agent account ${demand.agentAccount}.`);
  }
  if (chain.recipient !== demand.payTo) {
    mismatch(`chain recipient ${chain.recipient ?? 'unknown'} != provider payTo ${demand.payTo}.`);
  }
  if (String(chain.amount) !== demand.amountMicroCcd) {
    mismatch(`chain amount ${String(chain.amount)} != ${demand.amountMicroCcd} microCCD.`);
  }
  if (chain.network !== undefined && chain.network !== demand.network) {
    mismatch(`chain network ${chain.network} != ${demand.network}.`);
  }
  if (demand.expectedSponsor !== undefined && chain.sponsor !== undefined && chain.sponsor !== demand.expectedSponsor) {
    mismatch(`chain sponsor ${chain.sponsor} != expected sponsor ${demand.expectedSponsor} (fee payer).`);
  }

  return {
    ok: true,
    paymentDigest: receipt.paymentDigest,
    transaction: receipt.transaction,
    blockHash: chain.blockHash ?? null,
    sender: demand.agentAccount,
    recipient: demand.payTo,
    amountMicroCcd: demand.amountMicroCcd,
    sponsor: chain.sponsor ?? demand.expectedSponsor ?? null,
  };
}
