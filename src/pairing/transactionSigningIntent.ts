/**
 * Canonical transaction intent for agent-wallet signing.
 *
 * Signing is authorized for one concrete sponsored transfer transaction,
 * never for a bare digest. This module validates the transaction shape,
 * extracts every field the policy and permission checks must evaluate
 * (sender, recipient, amount, type, nonce, expiry, sponsor) from the
 * transaction itself, and recomputes the signing digest from it with the
 * SDK. Callers compare any caller-asserted copies of those fields against
 * the intent and sign only `intent.digestHex`; a digest that is not the
 * recomputed digest of the validated transaction is refused.
 */

import { AccountTransactionV1, Transaction } from '@concordium/web-sdk';
import {
  validateSenderTransaction,
  DEFAULT_MAX_TOTAL_ENERGY,
} from '../x402/localSenderSigning.js';

export interface TransactionSigningIntent {
  sender: string;
  recipient: string;
  amountMicroCcd: string;
  type: 'transfer' | 'transferWithMemo';
  nonce: number;
  expiry: number;
  sponsor: string;
  digestHex: string;
  energy: bigint;
}

export type TransactionSigningIntentResult =
  | { ok: true; intent: TransactionSigningIntent }
  | { ok: false; reason: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(obj).every((k) => allowed.includes(k));
}

function energyToBigint(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (value && typeof value === 'object') {
    const v = (value as { value?: unknown }).value;
    if (typeof v === 'bigint') return v;
    if (typeof v === 'string' || typeof v === 'number') {
      try {
        return BigInt(v);
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Validate a sponsored transfer transaction for signing by the wallet
 * whose on-chain account is `expectedSender`, and derive the intent the
 * authorization checks and the signer must both use. Fail closed on any
 * missing, null, malformed, expired, or non-transfer field.
 */
export function validateTransactionSigningIntent(
  transaction: unknown,
  expectedSender: string,
  opts: { now?: () => number; maxTotalEnergy?: bigint } = {},
): TransactionSigningIntentResult {
  if (!isPlainObject(transaction)) return { ok: false, reason: 'transaction_required' };
  if (typeof expectedSender !== 'string' || expectedSender === '') {
    return { ok: false, reason: 'sender_unavailable' };
  }
  if (!hasOnlyKeys(transaction, ['version', 'header', 'payload', 'signatures'])) {
    return { ok: false, reason: 'invalid_transaction' };
  }
  const header = transaction['header'];
  const payload = transaction['payload'];
  if (!isPlainObject(header) || !isPlainObject(payload)) {
    return { ok: false, reason: 'invalid_transaction' };
  }
  if (!hasOnlyKeys(header, ['sender', 'nonce', 'expiry', 'executionEnergyAmount', 'numSignatures', 'sponsor'])) {
    return { ok: false, reason: 'invalid_transaction' };
  }
  const type = payload['type'];
  if (type !== 'transfer' && type !== 'transferWithMemo') {
    return { ok: false, reason: 'unsupported_transaction_type' };
  }
  if (!hasOnlyKeys(payload, type === 'transfer' ? ['type', 'toAddress', 'amount'] : ['type', 'toAddress', 'amount', 'memo'])) {
    return { ok: false, reason: 'invalid_transaction' };
  }
  if (type === 'transferWithMemo' && (typeof payload['memo'] !== 'string' || payload['memo'] === '')) {
    return { ok: false, reason: 'invalid_transaction' };
  }
  // Canonical amount: a decimal string with no sign, fraction, or leading
  // zeros, so the amount the checks evaluate is byte-identical to the
  // amount inside the signed payload.
  const amount = payload['amount'];
  if (typeof amount !== 'string' || !/^(0|[1-9]\d*)$/.test(amount) || BigInt(amount) <= 0n) {
    return { ok: false, reason: 'invalid_amount' };
  }
  const nonce = header['nonce'];
  if (typeof nonce !== 'number' || !Number.isSafeInteger(nonce) || nonce < 1) {
    return { ok: false, reason: 'invalid_nonce' };
  }
  if (header['numSignatures'] !== 1) return { ok: false, reason: 'invalid_transaction' };
  const sponsor = header['sponsor'];
  if (!isPlainObject(sponsor) || !hasOnlyKeys(sponsor, ['account', 'numSignatures'])) {
    return { ok: false, reason: 'invalid_transaction' };
  }
  if (sponsor['numSignatures'] !== undefined && sponsor['numSignatures'] !== 1) {
    return { ok: false, reason: 'invalid_transaction' };
  }
  const maxTotalEnergy = opts.maxTotalEnergy ?? DEFAULT_MAX_TOTAL_ENERGY;
  const invalid = validateSenderTransaction(transaction, {
    expectedSender,
    maxTotalEnergy,
    now: opts.now,
  });
  if (invalid !== null) return { ok: false, reason: 'invalid_transaction' };

  let digestHex: string;
  let energy: bigint | null;
  try {
    const signable = Transaction.signableFromJSON(transaction as never);
    if (signable.version !== 1) return { ok: false, reason: 'invalid_transaction' };
    const unsigned = Transaction.preFinalized(signable as never);
    digestHex = Buffer.from(AccountTransactionV1.signDigest(unsigned as never)).toString('hex');
    energy = energyToBigint(Transaction.getEnergyCost(signable as never));
  } catch {
    return { ok: false, reason: 'invalid_transaction' };
  }
  if (!/^[0-9a-f]{64}$/.test(digestHex)) return { ok: false, reason: 'invalid_transaction' };
  if (energy === null || energy <= 0n || energy > maxTotalEnergy) {
    return { ok: false, reason: 'invalid_transaction' };
  }
  return {
    ok: true,
    intent: {
      sender: header['sender'] as string,
      recipient: payload['toAddress'] as string,
      amountMicroCcd: amount,
      type,
      nonce,
      expiry: header['expiry'] as number,
      sponsor: sponsor['account'] as string,
      digestHex,
      energy,
    },
  };
}

/** Field-for-field equality of two intents (energy compared as bigint). */
export function transactionSigningIntentsEqual(
  a: TransactionSigningIntent,
  b: TransactionSigningIntent,
): boolean {
  return (
    a.sender === b.sender &&
    a.recipient === b.recipient &&
    a.amountMicroCcd === b.amountMicroCcd &&
    a.type === b.type &&
    a.nonce === b.nonce &&
    a.expiry === b.expiry &&
    a.sponsor === b.sponsor &&
    a.digestHex === b.digestHex &&
    a.energy === b.energy
  );
}
