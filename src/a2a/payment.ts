/**
 * AgentTrust payment adapter for the A2A client.
 *
 * This module does NOT implement signing or settlement. It adapts the
 * EXISTING AgentTrust payment path — `createProviderPaymentExecutor`
 * (permission gate + atomic reservation + the real agent payment factory +
 * `authorizePayment` through the facilitator) — to the small interface the
 * A2A client needs to pay for a task.
 *
 * Flow: the client receives a payment-required response carrying the
 * provider's exact `PaymentRequirements`; it calls `pay()` with those
 * requirements + the calling agent's identity. The executor enforces the
 * readiness gate (workstream B/C) and the owner's spending policy, builds
 * and signs the V1 sponsored transaction with the CALLING agent's dedicated
 * wallet (the owner wallet is never the payment signer), and settles through
 * the facilitator. The amount is paid by the agent sender; the sponsor pays
 * only the transaction fee — that split is guaranteed by the existing
 * payment path, not re-implemented here.
 *
 * A refusal (`{ok:false, reason}`) is a named reason (e.g.
 * `wallet_not_payment_ready: recovery_credential`, `daily_limit_exceeded`,
 * `verify rejected: …`) — never a placeholder signature, never a fake
 * success. The caller surfaces the refusal honestly (the a2a-x402
 * payment-rejected message) instead of pretending the task is paid.
 */

import { createHash } from 'node:crypto';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { createProviderPaymentExecutor, type ProviderPaymentExecutor } from '../pairing/walletX402Client.js';
import type { PermissionManager } from '../pairing/permissions.js';
import type { ConsumerFacilitator } from '../payments/x402.js';
import type { AgentPaymentPayloadFactory } from '../x402/agentSenderSigning.js';

/**
 * The payment digest for an X-PAYMENT envelope — sha256 of the canonical
 * JSON of the envelope's signed portion (`{x402Version, payload}`).
 *
 * This is the SAME algorithm the facilitator computes in
 * `services/facilitator/src/store.ts` (`paymentDigest` + `canonicalise`):
 * object keys sorted recursively, `undefined` values dropped, primitives
 * via `JSON.stringify`. It is replicated here (not imported) because the
 * root tsconfig's `rootDir` is `src`, so an import from
 * `services/facilitator/src/*` fails `tsc`. The digest MUST match the
 * facilitator's exactly: it is the key the server uses to look up the
 * facilitator record (`getPaymentDetail`) after settlement, and the key
 * the test facilitator double settles idempotently on.
 */
export function a2aPaymentDigest(envelope: unknown): string {
  const p = envelope as Record<string, unknown> | null;
  const signedPortion = {
    x402Version: p?.['x402Version'],
    payload: p?.['payload'],
  };
  return createHash('sha256').update(canonicalise(signedPortion)).digest('hex');
}

function canonicalise(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalise).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalise(v)}`).join(',')}}`;
}

export interface A2AAgentIdentity {
  agentId: string;
  ownerWalletAddress: string;
  network: string;
}

export type A2APaymentResult =
  | {
      ok: true;
      /** The signed x402 v2 X-PAYMENT envelope (the a2a-x402 PaymentPayload). */
      payload: PaymentPayload;
      /** The paying agent wallet id (from the envelope's attribution). */
      walletId: string;
      /** The sender account (the agent wallet's on-chain account). */
      sender: string;
    }
  | { ok: false; reason: string };

/** The payment capability the A2A client needs. Injected — never constructed inside the client. */
export interface A2APaymentExecutor {
  pay(args: {
    requirement: PaymentRequirements;
    resourceUrl: string;
    requestId: string;
    agent: A2AAgentIdentity;
  }): Promise<A2APaymentResult>;
}

export interface AgentTrustPaymentExecutorOptions {
  permissions: PermissionManager;
  facilitator: ConsumerFacilitator;
  createPaymentPayload: AgentPaymentPayloadFactory;
  nowSeconds?: () => number;
}

/**
 * Extract the sender account from a signed V1 transaction envelope.
 *
 * Used by the A2A server's independent chain-verification gate
 * (`src/a2a/server.ts`): the expected on-chain sender of a paid skill is
 * the account that signed the payload — the paying agent wallet. The
 * facilitator's sender verification already proves the signature; the
 * chain gate proves the settled transaction on chain was sent by that
 * same account. Returns null when the payload carries no signed
 * transaction header (the gate then fails closed: the sender cannot be
 * matched).
 */
export function senderOfEnvelope(payload: PaymentPayload): string | null {
  const body = (payload as unknown as Record<string, unknown>)['payload'];
  if (!body || typeof body !== 'object') return null;
  const signed = (body as Record<string, unknown>)['signedTransaction'];
  if (!signed || typeof signed !== 'object') return null;
  const header = (signed as Record<string, unknown>)['header'];
  if (!header || typeof header !== 'object') return null;
  const sender = (header as Record<string, unknown>)['sender'];
  return typeof sender === 'string' && sender.length > 0 ? sender : null;
}

/**
 * Wrap the existing provider payment executor as an `A2APaymentExecutor`.
 * The executor settles through the facilitator (`authorizePayment`,
 * `settle: true`) before returning, so a returned payload is a SETTLED
 * payment — the client never forwards an unsettled payload as paid.
 */
export function createAgentTrustPaymentExecutor(
  opts: AgentTrustPaymentExecutorOptions,
): A2APaymentExecutor {
  const executor: ProviderPaymentExecutor = createProviderPaymentExecutor({
    permissions: opts.permissions,
    facilitator: opts.facilitator,
    createPaymentPayload: opts.createPaymentPayload,
    ...(opts.nowSeconds ? { nowSeconds: opts.nowSeconds } : {}),
  });
  return {
    async pay(args): Promise<A2APaymentResult> {
      const result = await executor.execute({
        ctx: {
          agentId: args.agent.agentId,
          ownerWalletAddress: args.agent.ownerWalletAddress,
          network: args.agent.network,
        },
        requirement: args.requirement,
        resourceUrl: args.resourceUrl,
        requestId: args.requestId,
      });
      if (!result.ok) {
        return { ok: false, reason: result.reason ?? result.code ?? 'payment_failed' };
      }
      const payload = result.payload as PaymentPayload;
      const walletId =
        typeof (payload as unknown as Record<string, unknown>)['walletId'] === 'string'
          ? ((payload as unknown as Record<string, unknown>)['walletId'] as string)
          : '';
      const sender = senderOfEnvelope(payload);
      if (!walletId || !sender) {
        // The executor returned success but the envelope is missing the
        // attribution/sender the server needs to verify it. Fail closed —
        // never forward an unverifiable payload as paid.
        return { ok: false, reason: 'payment_envelope_incomplete' };
      }
      return { ok: true, payload, walletId, sender };
    },
  };
}
