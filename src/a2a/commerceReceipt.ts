/**
 * Commerce receipts: one durable record per paid A2A task, assembled ONLY
 * from persisted evidence.
 *
 * Rules:
 *   - `settled` is true only when the task record says paymentStatus
 *     'settled' AND a transaction hash exists AND the A2A task carries a
 *     finalized chain evidence block hash (written by the server after the
 *     INDEPENDENT chain verification). A facilitator success alone never
 *     makes a receipt settled.
 *   - The sender account is read from the verified chain evidence recorded
 *     at settlement time (the task record's payment detail), never from the
 *     UI, never from the browser wallet.
 *   - A task whose payment is not settled reports the honest intermediate
 *     status (required/submitted/failed) with no transaction.
 */
import type { A2ATaskRecord } from './taskStore.js';

export interface CommerceReceipt {
  taskId: string;
  providerAgentId: string;
  callerAgentId: string;
  walletId: string | null;
  skillId: string;
  /** Honest payment state from the durable record. */
  paymentStatus: 'required' | 'submitted' | 'settled' | 'failed' | 'not_required';
  /** True only with settled + tx hash + independent chain evidence. */
  settled: boolean;
  /** True when the independent chain verification recorded a block hash. */
  chainVerified: boolean;
  txHash: string | null;
  block: number | null;
  paymentDigest: string | null;
  amountMicroCcd: string | null;
  asset: string | null;
  payTo: string | null;
  network: string | null;
  sender: string | null;
  sponsor: string | null;
  chainBlockHash: string | null;
  attributionStatus: string | null;
  policyDecisionId: string | null;
  taskState: string;
  detail: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Build a receipt from the durable A2A task record. Nothing is invented:
 * every field either comes from the row or is null/'unknown'.
 */
export interface ReceiptSourceEvents { detail: string }

export function receiptFromTaskRecord(record: A2ATaskRecord, opts: { policyDecisionId?: string | null; events?: ReceiptSourceEvents[] } = {}): CommerceReceipt {
  let task: Record<string, unknown> | null = null;
  try {
    task = JSON.parse(record.taskJson) as Record<string, unknown>;
  } catch {
    task = null;
  }
  const metadata = (task?.['status'] as Record<string, unknown> | undefined)?.['message'] as Record<string, unknown> | undefined;
  const meta = (metadata?.['metadata'] ?? {}) as Record<string, unknown>;
  const receipts = Array.isArray(meta['x402.payment.receipts']) ? (meta['x402.payment.receipts'] as Array<Record<string, unknown>>) : [];
  const receipt = receipts[0] ?? null;
  const chainBlockHash = receipt && typeof receipt['chainBlockHash'] === 'string' ? receipt['chainBlockHash'] : null;
  const requirements = parseRequirements(record.requirementsJson);
  const settled = record.paymentStatus === 'settled' && record.txHash !== null && chainBlockHash !== null;
  const detail = taskDetail(record, task);
  // The verified chain sender/sponsor are recorded in the task's transition
  // events by the chain gate; read them back rather than guessing.
  const eventText = (opts.events ?? []).map((e) => e.detail).join(' | ');
  const sender = matchDetail(eventText, /sender=([1-9A-HJ-NP-Za-km-z]+)/) ?? matchDetail(detail, /sender=([1-9A-HJ-NP-Za-km-z]+)/);
  const sponsor = matchDetail(eventText, /sponsor=([1-9A-HJ-NP-Za-km-z]+)/);
  return {
    taskId: record.taskId,
    providerAgentId: record.providerAgentId,
    callerAgentId: record.callerAgentId,
    walletId: record.walletId,
    skillId: record.skillId,
    paymentStatus: record.paymentStatus as CommerceReceipt['paymentStatus'],
    settled,
    chainVerified: chainBlockHash !== null,
    txHash: record.txHash,
    block: record.block,
    paymentDigest: record.paymentDigest,
    amountMicroCcd: requirements?.amount ?? (receipt && typeof receipt['amount'] === 'string' ? receipt['amount'] : null),
    asset: requirements?.asset ?? (receipt && typeof receipt['asset'] === 'string' ? receipt['asset'] : null),
    payTo: requirements?.payTo ?? (receipt && typeof receipt['payTo'] === 'string' ? receipt['payTo'] : null),
    network: requirements?.network ?? (receipt && typeof receipt['network'] === 'string' ? receipt['network'] : null),
    sender,
    sponsor,
    chainBlockHash,
    attributionStatus: record.attributionStatus,
    policyDecisionId: opts.policyDecisionId ?? null,
    taskState: record.taskState,
    detail,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function parseRequirements(json: string | null): { amount?: string; asset?: string; payTo?: string; network?: string } | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    return {
      ...(typeof parsed['amount'] === 'string' ? { amount: parsed['amount'] } : {}),
      ...(typeof parsed['asset'] === 'string' ? { asset: parsed['asset'] } : {}),
      ...(typeof parsed['payTo'] === 'string' ? { payTo: parsed['payTo'] } : {}),
      ...(typeof parsed['network'] === 'string' ? { network: parsed['network'] } : {}),
    };
  } catch {
    return null;
  }
}

function taskDetail(record: A2ATaskRecord, task: Record<string, unknown> | null): string {
  const status = task?.['status'] as Record<string, unknown> | undefined;
  const message = status?.['message'] as Record<string, unknown> | undefined;
  const parts = Array.isArray(message?.['parts']) ? (message['parts'] as Array<Record<string, unknown>>) : [];
  const text = parts.map((p) => (typeof p['text'] === 'string' ? p['text'] : '')).join(' ');
  return text !== '' ? text : `state=${record.taskState} payment=${record.paymentStatus}`;
}

function matchDetail(detail: string, re: RegExp): string | null {
  const m = detail.match(re);
  return m ? m[1]! : null;
}
