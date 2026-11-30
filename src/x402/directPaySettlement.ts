/**
 * Outcome classification for the direct x402 payment path
 * (`scripts/x402-direct-pay.mts`).
 *
 * Maps a `fetchPaidResource` result — plus, for a claimed settlement, an
 * independent on-chain read — onto the reservation action the permission
 * gate must take. This is the same reservation lifecycle the provider
 * payment executor uses (`createPaymentGate` → `permissionCheck` /
 * `onSettleSuccess` / `onSettleFail` / `onAmbiguous`), adapted to the
 * direct path's observable outcomes:
 *
 *   - finalize : settlement is confirmed finalized on-chain and matches
 *                the requirement → the reservation becomes recorded
 *                spending (exactly once; `finalizeReservation` is
 *                idempotent).
 *   - release  : nothing was spent (signing failed before broadcast, the
 *                facilitator never settled, or the chain rejected the tx)
 *                → the reservation is freed.
 *   - retain   : the outcome is unknown (transport failure after signing,
 *                facilitator/chain unavailable, tx pending, or a mismatch
 *                that needs reconciliation) → the reservation stays held so
 *                the quota cannot be reused before the result is known.
 *   - verify_chain : the resource server claims settlement with a tx hash;
 *                confirm it on-chain (`decideFromChain`) before finalizing.
 *                The facilitator/resource-server response alone is never
 *                enough to finalize.
 *
 * Fail-safe default: anything unrecognized is `retain`, never `release`
 * or `finalize`.
 */

import type { PaidResourceResult } from './client.js';
import type { ChainTransferSummary } from './provider.js';

export type DirectPayAction = 'finalize' | 'release' | 'retain' | 'verify_chain';

export interface ExpectedTransfer {
  sender: string;
  recipient: string;
  amount: string;
  network: string;
}

function bodyError(result: PaidResourceResult): string | undefined {
  const b = result.body;
  if (b && typeof b === 'object' && !Array.isArray(b)) {
    const e = (b as Record<string, unknown>).error;
    return typeof e === 'string' ? e : undefined;
  }
  return undefined;
}

/**
 * Classify a `fetchPaidResource` result.
 *
 * `signed` must be true only when the payment payload was actually built
 * and signed (the `createPaymentPayload` callback ran). It distinguishes
 * a transport failure before signing (nothing submitted → release) from
 * one after signing (the signed payload may have reached the server →
 * retain).
 */
export function classifyDirectPayOutcome(result: PaidResourceResult, signed: boolean): DirectPayAction {
  // Flow stopped before a grant — no signing or no broadcast yet.
  if (result.error === 'payload_error') return 'release'; // signing/building failed
  if (result.error === 'malformed_requirement') return 'release'; // no payload built
  if (result.error === 'http_error') return signed ? 'retain' : 'release';

  // The retry got a response. A 200 with a settlement header claims a
  // settled payment — but the hash must still be confirmed on-chain.
  if (result.status === 200) {
    const pr = result.paymentResponse;
    if (pr && pr.success === true && typeof pr.transaction === 'string' && pr.transaction.length > 0) {
      return 'verify_chain';
    }
    return 'retain'; // 200 without usable settlement evidence
  }

  // Non-200: the provider rejected the payment. Classify by its error.
  const err = bodyError(result);
  switch (result.status) {
    case 402:
      // Facilitator never settled (no tx submitted).
      if (err === 'settlement did not succeed') return 'release';
      // Tx finalized on-chain but rejected — the transfer did not happen.
      if (err === 'transaction rejected on chain') return 'release';
      // Tx exists on-chain but is not yet finalized.
      if (err === 'transaction not finalized') return 'retain';
      // Mismatch / replay / any other 402: the tx may exist; reconcile.
      return 'retain';
    case 400:
      return 'release'; // invalid payment, nothing settled
    case 409:
      return 'retain'; // already consumed — reconcile by digest, do not guess
    case 503:
    case 500:
      return 'retain'; // facilitator/chain unavailable or server error
    default:
      return 'retain'; // fail safe
  }
}

/**
 * Decide the reservation action from an independent on-chain read
 * (`ConcordiumChainVerifier.readTransfer`) for a claimed settlement.
 */
export function decideFromChain(
  chain: ChainTransferSummary,
  expected: ExpectedTransfer,
): 'finalize' | 'release' | 'retain' {
  if (chain.status === 'finalized') {
    // Finalized but failed on-chain: the transfer did not happen.
    if (chain.failed === true) return 'release';
    // Finalized but does not match the requirement: reconcile, do not guess.
    if (chain.recipient !== undefined && chain.recipient !== expected.recipient) return 'retain';
    if (chain.amount !== undefined && String(chain.amount) !== String(expected.amount)) return 'retain';
    if (chain.sender !== undefined && chain.sender !== expected.sender) return 'retain';
    if (chain.network !== undefined && chain.network !== expected.network) return 'retain';
    return 'finalize';
  }
  // 'pending' (on-chain, not yet finalized) and 'unavailable' (not found /
  // RPC failure): the outcome is unknown — keep the reservation held.
  return 'retain';
}
