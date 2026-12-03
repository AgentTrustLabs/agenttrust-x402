/**
 * a2a-x402 Payments Extension v0.2 — signalling shapes.
 *
 * Canonical URI (verified live from the extension spec at
 * https://github.com/google-agentic-commerce/a2a-x402/blob/HEAD/spec/v0.2/spec.md):
 *   https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2
 *
 * This is a SEPARATE google-agentic-commerce extension, not core A2A.
 * A2A core has no payment primitive; this extension carries the payment
 * signalling via `capabilities.extensions` + `x402.payment.*` metadata.
 * The actual settlement goes through AgentTrust's x402 facilitator — the
 * extension only signals the requirement, the submission, and the receipts.
 *
 * Standalone flow (what AgentTrust implements; the Embedded/AP2 flow is out
 * of scope):
 *   1. Merchant returns a Task in TASK_STATE_INPUT_REQUIRED whose
 *      `task.status.message.metadata` holds:
 *        x402.payment.status: "payment-required"
 *        x402.payment.required: { x402Version: 2, accepts: [PaymentRequirements] }
 *   2. Client replies with the same taskId and a signed PaymentPayload in
 *      `message.metadata`:
 *        x402.payment.status: "payment-submitted"
 *        x402.payment.payload: <the AgentTrust x402 v2 X-PAYMENT envelope>
 *   3. Merchant verifies + settles and returns receipts in the final task's
 *      status message metadata:
 *        x402.payment.receipts: [{ paymentDigest, transaction, amount, asset,
 *          payTo, network, settledAt, facilitatorRecordRef }]
 *   Rejection: the client replies with x402.payment.status "payment-rejected"
 *   (and an optional x402.payment.reason).
 *
 * v0.3 → v1.0 adaptation (the extension spec's examples use v0.3 spellings):
 * the extension spec shows `"state": "input-required"` and parts/messages
 * with a `kind` discriminator. In A2A v1.0 the state is
 * `TASK_STATE_INPUT_REQUIRED` and `Part` has no `kind` — the metadata keys
 * (`x402.payment.*`) are unchanged. This module implements the v1.0 shapes.
 */

import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';

export const A2A_X402_EXTENSION_URI =
  'https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2';

export const X402_PAYMENT_STATUS_KEY = 'x402.payment.status';
export const X402_PAYMENT_REQUIRED_KEY = 'x402.payment.required';
export const X402_PAYMENT_PAYLOAD_KEY = 'x402.payment.payload';
export const X402_PAYMENT_RECEIPTS_KEY = 'x402.payment.receipts';
export const X402_PAYMENT_REASON_KEY = 'x402.payment.reason';

export type X402PaymentStatus = 'payment-required' | 'payment-submitted' | 'payment-rejected';

/** x402PaymentRequiredResponse: the merchant's payment demand. */
export interface X402PaymentRequiredResponse {
  x402Version: 2;
  accepts: PaymentRequirements[];
}

/** One settlement receipt, as returned to the client in the final task. */
export interface X402PaymentReceipt {
  /** Facilitator payment digest (the replay key; also the /payment/:id key). */
  paymentDigest: string;
  /** Settlement transaction hash. */
  transaction: string;
  /** Finalized block height, when the facilitator reports it (null = not reported). */
  block: number | null;
  amount: string;
  asset: string;
  payTo: string;
  network: string;
  /** ISO 8601 UTC when the facilitator reported the settlement. */
  settledAt: string;
  /** Facilitator record reference (the payment digest). */
  facilitatorRecordRef: string;
  /**
   * Block hash the independent chain verification observed for this
   * transaction (when the chain reported one). Present only when the A2A
   * server's chain gate ran and the chain summary carried a block hash —
   * the client can look the settlement up by this hash independently of
   * the facilitator. Absent when the gate did not run or reported no hash.
   */
  chainBlockHash?: string;
}

/** Build the merchant's payment-required metadata (task status message). */
export function buildPaymentRequiredMetadata(
  requirements: PaymentRequirements,
): Record<string, unknown> {
  const required: X402PaymentRequiredResponse = { x402Version: 2, accepts: [requirements] };
  return {
    [X402_PAYMENT_STATUS_KEY]: 'payment-required',
    [X402_PAYMENT_REQUIRED_KEY]: required,
  };
}

/** Parse payment-required metadata. Returns the first accepted requirement, or null. */
export function parsePaymentRequired(
  metadata: unknown,
): { requirements: PaymentRequirements } | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const m = metadata as Record<string, unknown>;
  if (m[X402_PAYMENT_STATUS_KEY] !== 'payment-required') return null;
  const required = m[X402_PAYMENT_REQUIRED_KEY];
  if (!required || typeof required !== 'object' || Array.isArray(required)) return null;
  const accepts = (required as Record<string, unknown>)['accepts'];
  if (!Array.isArray(accepts) || accepts.length === 0) return null;
  const first = accepts[0];
  if (!first || typeof first !== 'object' || Array.isArray(first)) return null;
  return { requirements: first as PaymentRequirements };
}

/** Build the client's payment-submitted metadata (resubmitted message). */
export function buildPaymentSubmittedMetadata(payload: PaymentPayload): Record<string, unknown> {
  return {
    [X402_PAYMENT_STATUS_KEY]: 'payment-submitted',
    [X402_PAYMENT_PAYLOAD_KEY]: payload,
  };
}

/** Parse a payment-submitted message's metadata. Returns the payload, or null. */
export function parsePaymentSubmitted(metadata: unknown): { payload: PaymentPayload } | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const m = metadata as Record<string, unknown>;
  if (m[X402_PAYMENT_STATUS_KEY] !== 'payment-submitted') return null;
  const payload = m[X402_PAYMENT_PAYLOAD_KEY];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  return { payload: payload as PaymentPayload };
}

/** Build the client's payment-rejected metadata. */
export function buildPaymentRejectedMetadata(reason: string): Record<string, unknown> {
  return {
    [X402_PAYMENT_STATUS_KEY]: 'payment-rejected',
    [X402_PAYMENT_REASON_KEY]: reason,
  };
}

/** Parse a payment-rejected message's metadata. Returns the reason, or null. */
export function parsePaymentRejected(metadata: unknown): { reason: string } | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const m = metadata as Record<string, unknown>;
  if (m[X402_PAYMENT_STATUS_KEY] !== 'payment-rejected') return null;
  const reason = m[X402_PAYMENT_REASON_KEY];
  return { reason: typeof reason === 'string' && reason.length > 0 ? reason : 'payment_rejected' };
}

/** Build the receipts metadata for the final (completed) task's status message. */
export function buildReceiptsMetadata(receipts: X402PaymentReceipt[]): Record<string, unknown> {
  return { [X402_PAYMENT_RECEIPTS_KEY]: receipts };
}

/** Parse receipts metadata. Returns the receipts array, or null. */
export function parseReceipts(metadata: unknown): X402PaymentReceipt[] | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const receipts = (metadata as Record<string, unknown>)[X402_PAYMENT_RECEIPTS_KEY];
  if (!Array.isArray(receipts)) return null;
  return receipts as X402PaymentReceipt[];
}
