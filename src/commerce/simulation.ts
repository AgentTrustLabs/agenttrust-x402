/**
 * Deterministic, offline payment simulation.
 *
 * Extracted from `src/cli/commerce.ts` so the CLI and the MCP server share one
 * implementation — the MCP layer must not carry its own copy of business logic.
 *
 * Nothing here signs, submits, or touches a chain. The "transaction" is derived
 * locally from payTo:amount:asset and is labelled `simulated:` in its preimage so
 * it can never be mistaken for a chain hash.
 */

import {
  CCD_TESTNET_CAIP2,
  X402_VERSION,
  type ConsumerFacilitator,
} from '../payments/x402.js';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';

export type FacilitatorMode = 'ok' | 'reject' | 'settle-fail' | 'settle-nohash';

/**
 * MOCK facilitator. Deterministic and offline.
 *
 * The "transaction" is derived locally from payTo:amount:asset — it is NOT a
 * chain hash and is never submitted. Labelled as simulated throughout.
 */
/**
 * The payer a mock receipt may name: the transaction's sender, and
 * only the sender. The recipient (payTo) is never the payer, and the
 * sponsor (extra.feePayer) pays the fee, never the payment itself. A
 * payload that names no sender — or names one in another role — yields
 * no payer at all: the mock cannot know who paid, so it says nothing
 * rather than attributing the payment to the wrong account.
 */
function receiptPayer(sender: unknown, r?: PaymentRequirements): string | undefined {
  if (typeof sender !== 'string' || sender.length === 0) return undefined;
  if (r !== undefined && sender === r.payTo) return undefined;
  const feePayer = (r as { extra?: Record<string, unknown> } | undefined)?.extra?.['feePayer'];
  if (typeof feePayer === 'string' && sender === feePayer) return undefined;
  return sender;
}

export function mockFacilitator(mode: FacilitatorMode): ConsumerFacilitator & { calls: string[] } {
  const calls: string[] = [];
  const fakeTx = (r: PaymentRequirements) => {
    let h = 0n;
    for (const ch of `simulated:${r.payTo}:${r.amount}:${r.asset}`) {
      h = (h * 131n + BigInt(ch.codePointAt(0)!)) % (1n << 256n);
    }
    return h.toString(16).padStart(64, '0');
  };
  return {
    calls,
    // This facilitator never touches a chain. Callers must treat its
    // settlements as simulated: no spending is recorded from them and
    // no receipt carries an explorer URL for the derived hash.
    simulated: true,
    async verify(payload: PaymentPayload, r?: PaymentRequirements) {
      calls.push('verify');
      if (mode === 'reject') {
        return { isValid: false, invalidReason: 'sender_signature_invalid', invalidMessage: 'mock rejection' };
      }
      const signed = (payload.payload as any)?.signedTransaction;
      if (!signed || signed.version !== 1) {
        return { isValid: false, invalidReason: 'invalid_transaction_format' };
      }
      // The payer is the transaction's sender — but only when the
      // payload actually names one in no other role (see receiptPayer).
      const payer = receiptPayer(signed?.header?.sender, r);
      return { isValid: true, ...(payer ? { payer } : {}) };
    },
    async settle(p: PaymentPayload, r: PaymentRequirements) {
      calls.push('settle');
      if (mode === 'settle-fail') {
        return { success: false, transaction: '', network: r.network, errorReason: 'insufficient_funds' };
      }
      if (mode === 'settle-nohash') {
        return { success: true, transaction: '', network: r.network };
      }
      // The payer is the transaction's sender, never the recipient and
      // never the sponsor (see receiptPayer above).
      const sender = (p.payload as any)?.signedTransaction?.header?.sender;
      const payer = receiptPayer(sender, r);
      return { success: true, transaction: fakeTx(r), network: r.network, ...(payer ? { payer } : {}) };
    },
    async getSupported() {
      return { kinds: [{ x402Version: X402_VERSION, scheme: 'exact', network: CCD_TESTNET_CAIP2 }] };
    },
  };
}

/** Structural client payload. Contains a placeholder signature — never a real one. It names no sender and no sponsor: the sender is whoever signs the real transaction. */
export function structuralPayload(requirements: PaymentRequirements): PaymentPayload {
  return {
    x402Version: X402_VERSION,
    accepted: requirements,
    payload: {
      signedTransaction: {
        version: 1,
        header: {
          // No sender and no sponsor: this payload is structural only
          // (a placeholder signature, never a real one). Naming the
          // recipient as the sender would make every mock receipt
          // attribute the payment to the account being paid.
          sender: '',
          nonce: 1,
          expiry: Math.floor(Date.now() / 1000) + 300,
          executionEnergyAmount: 300,
          numSignatures: 1,
          sponsor: { account: '', numSignatures: 1 },
        },
        payload: { type: 'transfer', toAddress: requirements.payTo, amount: requirements.amount },
        signatures: { sender: { '0': { '0': '00' } }, sponsor: {} },
      },
    },
  } as PaymentPayload;
}

/** The fixed disclaimer every simulated result carries. */
export const SIMULATION_DISCLAIMER =
  'SIMULATED settlement: no transaction was signed, submitted, or recorded on chain.';
