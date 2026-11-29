/**
 * Payment executor wiring for `wallet_request_payment`.
 *
 * This is the seam between the skills layer and the EXISTING payment pipeline. It
 * does not implement a second payment path: it builds the x402 requirements with the
 * shared `buildPaymentRequirements`, builds the agent-signed client payload with the
 * injected agent payment factory, and calls the existing `authorizePayment` with the
 * permission `createPaymentGate` callbacks.
 *
 * Ordering (authorization before signing — the payment is never signed before the
 * policy allows it):
 *   1. build the permission gate (refuses when the store is unavailable)
 *   2. build the requirements (fail-closed on validation)
 *   3. run the permission check + atomic reservation — BEFORE any signing.
 *      A refused payment returns here; the agent signer is never called and the
 *      facilitator is never contacted.
 *   4. build + sign the agent payload via the injected factory. A build/sign
 *      failure releases the reservation (nothing was spent).
 *   5. `authorizePayment` with the reservation passed through (the permission
 *      check is NOT run a second time — that would reserve twice). Preflight →
 *      facilitator verify → facilitator settle → receipt, with the gate's
 *      finalize/release/retain callbacks settling the reservation.
 *
 * No signing, no settlement bypass, no private keys, no mock facilitator. The
 * facilitator is injected; the caller wires the real one. The payload factory is
 * the real agent builder (`src/x402/agentSenderSigning.ts`); this module never
 * falls back to a structural/placeholder payload.
 */

import { buildPaymentRequirements } from '../payments/x402.js';
import { authorizePayment, type ConsumerFacilitator } from '../payments/x402.js';
import { createPaymentGate } from './paymentGate.js';
import type { PermissionManager } from './permissions.js';
import type { PaymentExecutor } from './walletSkills.js';
import type { AgentPaymentBuildResult, AgentPaymentPayloadFactory } from '../x402/agentSenderSigning.js';
import { paymentReadinessReason } from '../x402/agentSenderSigning.js';

export interface WalletPaymentExecutorOptions {
  permissions: PermissionManager;
  facilitator: ConsumerFacilitator;
  /**
   * Build the agent-signed payment payload for the given requirements + agent
   * identity. Returns the rich build result (`{ ok, payload, ... }`); a
   * refusal is a named reason, never a placeholder signature. The factory
   * also carries the readiness pre-check (`getPaymentReadiness`), which this
   * executor calls BEFORE any reservation (see below).
   */
  createPaymentPayload: AgentPaymentPayloadFactory;
  /** Optional fee payer / timeout overrides forwarded to the requirements. */
  feePayer?: string;
  maxTimeoutSeconds?: number;
  nowSeconds?: () => number;
}

export function createWalletPaymentExecutor(opts: WalletPaymentExecutorOptions): PaymentExecutor {
  return {
    async execute(args) {
      const gate = createPaymentGate(opts.permissions, {
        walletAddress: args.ownerWalletAddress,
        agentId: args.agentId,
        network: args.network,
        recipient: args.recipient,
        amountMicroCcd: args.amountMicroCcd,
        approvalToken: args.approvalToken,
        context: args.context,
      });
      if (!gate.ok) return { ok: false, reason: gate.reason };

      let requirements: ReturnType<typeof buildPaymentRequirements>;
      try {
        requirements = buildPaymentRequirements({
          payTo: args.recipient,
          amountMicroCcd: args.amountMicroCcd,
          resourceUrl: `agenttrust://agent/${args.agentId}/payment`,
          network: args.network,
          ...(opts.feePayer ? { feePayer: opts.feePayer } : {}),
          ...(opts.maxTimeoutSeconds ? { maxTimeoutSeconds: opts.maxTimeoutSeconds } : {}),
        });
      } catch (e) {
        return { ok: false, reason: (e as Error).message };
      }

      // Payment-readiness pre-check BEFORE any reservation: a not-ready
      // wallet must not consume capacity. The factory carries the check
      // (bound to the same wallet port the builder uses). When the factory
      // is a hand-built double without the check, this step is skipped and
      // the builder's own gate still runs — after the reservation, which is
      // then released on failure (see below).
      const readinessCheck = opts.createPaymentPayload.getPaymentReadiness;
      if (readinessCheck) {
        let readiness: Awaited<ReturnType<NonNullable<AgentPaymentPayloadFactory['getPaymentReadiness']>>>;
        try {
          // The intended amount is passed through so the funded + policy-cap
          // conditions are evaluated for THIS payment, not the amount-less
          // general state.
          readiness = await readinessCheck(
            {
              agentId: args.agentId,
              ownerWalletAddress: args.ownerWalletAddress,
              network: args.network,
              context: args.context,
            },
            { amountMicroCcd: requirements.amount },
          );
        } catch {
          return { ok: false, reason: 'wallet_not_payment_ready: readiness_unavailable' };
        }
        if (readiness === null) return { ok: false, reason: 'wallet_not_found' };
        if (!readiness.ready) return { ok: false, reason: paymentReadinessReason(readiness.missing) };
      }

      // Authorization + atomic reservation BEFORE any signing. A policy refusal
      // returns here: the agent signer is never called, the facilitator is
      // never contacted, and no signature exists for this payment.
      const nowSec = opts.nowSeconds ? opts.nowSeconds() : Math.floor(Date.now() / 1000);
      const checked = gate.gate.permissionCheck({
        recipient: requirements.payTo,
        amountMicroCcd: requirements.amount,
        network: requirements.network,
        nowSeconds: nowSec,
      });
      if (!checked.ok) return { ok: false, reason: checked.reason };
      const reservationId = checked.reservationId;

      // Build + sign the agent payload. A build/sign failure releases the
      // reservation (nothing was spent; the signed payload never existed).
      let built: AgentPaymentBuildResult;
      try {
        built = await opts.createPaymentPayload(requirements, {
          agentId: args.agentId,
          ownerWalletAddress: args.ownerWalletAddress,
          network: args.network,
          context: args.context,
          // Capacity for this payment is already reserved (above); the
          // builder threads it to signDigest so the signing-time re-check
          // does not count this payment's own reservation twice.
          reservationId,
        });
      } catch (e) {
        if (reservationId) gate.gate.onSettleFail(reservationId);
        return { ok: false, reason: `payload: ${(e as Error).message}` };
      }
      if (!built.ok) {
        if (reservationId) gate.gate.onSettleFail(reservationId);
        return { ok: false, reason: built.reason };
      }

      // Wrap the agent-signed inner payload into the full x402 envelope.
      const paymentPayload = {
        x402Version: 2,
        accepted: requirements,
        payload: built.payload,
      };

      const decision = await authorizePayment({
        facilitator: opts.facilitator,
        paymentPayload,
        requirements,
        settle: true,
        // Agent attribution, threaded by `authorizePayment` to the
        // facilitator's settle request and recorded there (first-writer-wins).
        // `audit` carries the same identifiers into the receipt.
        attribution: { agentId: args.agentId, walletId: built.walletId },
        audit: { agentId: args.agentId, walletId: built.walletId, sender: built.sender, context: args.context },
        ...(opts.nowSeconds ? { nowSeconds: opts.nowSeconds() } : {}),
        // The permission check already ran (and reserved) above; pass the
        // reservation through so settlement accounting uses the same one.
        // Do NOT pass permissionCheck again — a second check would reserve twice.
        ...(reservationId ? { reservationId } : {}),
        onSettleSuccess: gate.gate.onSettleSuccess,
        onSettleFail: gate.gate.onSettleFail,
        onAmbiguous: gate.gate.onAmbiguous,
      });

      if (!decision.granted) return { ok: false, reason: decision.reason };
      return { ok: true, receipt: decision.receipt };
    },
  };
}
