/**
 * Payment executor wiring for `wallet_request_payment`.
 *
 * This is the seam between the skills layer and the EXISTING payment pipeline. It
 * does not implement a second payment path: it builds the x402 requirements with the
 * shared `buildPaymentRequirements`, builds the client payload with the injected
 * factory, and calls the existing `authorizePayment` with the permission
 * `createPaymentGate` callbacks.
 *
 * No signing, no settlement bypass, no private keys. The facilitator is injected;
 * in tests it is the shared mock, in production it is whatever the caller wired.
 *
 * Order matters, and it is fixed: reserve BEFORE signing. The permission
 * gate runs (full check + `checkAndReserve`) before the signing factory
 * is called, and the reservation id is threaded to the factory, so the
 * factory's signing-time permission re-check excludes this payment's
 * own capacity instead of double-counting it. A payment the gate
 * refuses never reaches the factory: no signature exists for it. A
 * build/sign failure releases the reservation it just made.
 *
 * Finality: a facilitator settle alone is never reported as executed.
 * After `authorizePayment` grants, the executor classifies the outcome
 * (see `PaymentFinality`): a simulated receipt is `simulated` without
 * any chain read (its hash can never exist on chain); a live settle is
 * `finalized` only when the injected chain reader returns a finalized
 * transfer matching recipient, amount, and network; anything else —
 * no reader supplied, a pending/unavailable read, or a failed read —
 * is `settled_unverified`. A finalized transfer that definitively
 * mismatches or is rejected on chain fails the execution instead.
 * The reader is optional so existing callers keep working, but
 * without one no payment from this executor may be reported as
 * executed.
 */

import { randomBytes } from 'node:crypto';
import { buildPaymentRequirements } from '../payments/x402.js';
import { authorizePayment, type ConsumerFacilitator } from '../payments/x402.js';
import type { ChainVerifier } from '../x402/provider.js';
import { createPaymentGate } from './paymentGate.js';
import type { PermissionManager } from './permissions.js';
import type { PaymentExecutor } from './walletSkills.js';
import { asAgentPaymentBuildResult } from '../x402/agentSenderSigning.js';
import type { AgentPaymentIdentity } from '../x402/agentSenderSigning.js';

export interface WalletPaymentExecutorOptions {
  permissions: PermissionManager;
  facilitator: ConsumerFacilitator;
  /**
   * Build the client payment payload for the given requirements. Receives
   * the reservation id made for this payment as a second argument, so the
   * factory's signing-time permission re-check excludes this payment's
   * own capacity. May return either the full client payment payload (the
   * envelope) or the real factory's rich build result
   * (`{ ok, payload, walletId, sender }` / `{ ok: false, reason }`):
   * a rich ok:true result is wrapped into the client envelope here, and
   * a rich ok:false result releases the reservation and refuses.
   */
  createPaymentPayload: (
    requirements: ReturnType<typeof buildPaymentRequirements>,
    identity: AgentPaymentIdentity,
  ) => Promise<unknown>;
  /**
   * Policy authorize hook (same shape as the external-pay executor's
   * `opts.authorize`). Runs BEFORE reservation and before the factory is
   * invoked: a refusal returns `{ok:false, reason}` with no reservation,
   * no factory call, no signature. The launcher wires it to the signing
   * boundary; when absent the permission gate alone decides.
   */
  authorize?: (args: {
    agentId: string;
    ownerWalletAddress: string;
    network: string;
    recipient: string;
    amountMicroCcd: string;
    resourceUrl: string;
  }) => { ok: true } | { ok: false; reason: string } | Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Optional fee payer / timeout overrides forwarded to the requirements. */
  feePayer?: string;
  maxTimeoutSeconds?: number;
  nowSeconds?: () => number;
  /**
   * Independent on-chain reader used to confirm a live settle before
   * the payment is reported as executed. When absent the executor
   * reports `settled_unverified` for every live settle: settle-only
   * success is not chain finality.
   */
  chain?: ChainVerifier;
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

      const resourceUrl = `agenttrust://agent/${args.agentId}/payment`;
      let requirements: ReturnType<typeof buildPaymentRequirements>;
      try {
        requirements = buildPaymentRequirements({
          payTo: args.recipient,
          amountMicroCcd: args.amountMicroCcd,
          resourceUrl,
          network: args.network,
          ...(opts.feePayer ? { feePayer: opts.feePayer } : {}),
          ...(opts.maxTimeoutSeconds ? { maxTimeoutSeconds: opts.maxTimeoutSeconds } : {}),
        });
      } catch (e) {
        return { ok: false, reason: (e as Error).message };
      }

      const nowSec = opts.nowSeconds ? opts.nowSeconds() : Math.floor(Date.now() / 1000);

      // 0. Policy authorize hook, before reservation and before the
      // factory: a refusal means no reservation, no factory call, no
      // signature. The hook applies regardless of which factory is
      // injected, so a future factory swap cannot drop the gate.
      if (opts.authorize) {
        const authorized = await opts.authorize({
          agentId: args.agentId,
          ownerWalletAddress: args.ownerWalletAddress,
          network: args.network,
          recipient: args.recipient,
          amountMicroCcd: args.amountMicroCcd,
          resourceUrl,
        });
        if (!authorized.ok) return { ok: false, reason: authorized.reason };
      }

      // 1. Reserve first, before any signing. The gate runs the full
      // permission check and reserves capacity in one synchronous step;
      // a refusal means no signature is ever produced for this payment.
      const reserved = gate.gate.permissionCheck({
        recipient: args.recipient,
        amountMicroCcd: args.amountMicroCcd,
        network: args.network,
        nowSeconds: nowSec,
      });
      if (!reserved.ok) {
        return { ok: false, reason: `permission: ${reserved.reason}` };
      }
      const reservationId = reserved.reservationId;
      const identity: AgentPaymentIdentity = {
        agentId: args.agentId,
        ownerWalletAddress: args.ownerWalletAddress,
        network: args.network,
        context: args.context,
        reservationId,
      };

      // 2. Sign, with the reservation already held. The factory's
      // signing-time re-check excludes this reservation, so the
      // payment is not double-counted. A build/sign failure releases
      // the reservation: nothing was signed, nothing is owed.
      let paymentPayload: unknown;
      try {
        const built = await opts.createPaymentPayload(requirements, identity);
        const buildResult = asAgentPaymentBuildResult(built);
        if (buildResult && !buildResult.ok) {
          if (reservationId) gate.gate.onSettleFail(reservationId);
          return { ok: false, reason: buildResult.reason };
        }
        paymentPayload = buildResult && buildResult.ok
          ? {
              x402Version: 2,
              accepted: requirements,
              payload: buildResult.payload,
              resource: { url: resourceUrl },
              requestId: randomBytes(16).toString('hex'),
              agentId: args.agentId,
              ...(buildResult.walletId ? { walletId: buildResult.walletId } : {}),
            }
          : built;
      } catch (e) {
        if (reservationId) gate.gate.onSettleFail(reservationId);
        return { ok: false, reason: `payload: ${(e as Error).message}` };
      }

      // 3. Settle. The reservation id is threaded through; the
      // permission check is NOT passed twice (the reservation above
      // already holds the capacity).
      const decision = await authorizePayment({
        facilitator: opts.facilitator,
        paymentPayload,
        requirements,
        settle: true,
        audit: { agentId: args.agentId, context: args.context },
        nowSeconds: nowSec,
        ...(reservationId ? { reservationId } : {}),
        onSettleSuccess: gate.gate.onSettleSuccess,
        onSettleFail: gate.gate.onSettleFail,
        onAmbiguous: gate.gate.onAmbiguous,
      });

      if (!decision.granted) return { ok: false, reason: decision.reason };
      const receipt = decision.receipt as { simulated?: boolean; transaction?: string } | null;
      if (!receipt) return { ok: false, reason: 'settle succeeded but returned no receipt' };
      // A simulated settle has no chain transaction: its hash is
      // derived locally, so no chain read could ever confirm it.
      // Report it as simulated and skip the read entirely.
      if (receipt.simulated === true) return { ok: true, receipt, finality: 'simulated' as const };
      // Without a chain reader there is nothing that can confirm the
      // settle: report it as unverified, never as executed.
      if (!opts.chain) return { ok: true, receipt, finality: 'settled_unverified' as const };
      return verifySettledOnChain(opts.chain, receipt, {
        recipient: args.recipient,
        amountMicroCcd: args.amountMicroCcd,
        network: args.network,
      });
    },
  };
}

/**
 * Confirm a live (non-simulated) settle against an independent chain
 * read. `finalized` requires the read to report a finalized transfer
 * whose recipient, amount, and network match the payment; a field
 * the read omits cannot confirm a match, so it leaves the payment
 * unverified rather than confirmed. A read that fails or reports
 * pending/unavailable is unverified, not an error in the payment.
 * A finalized transfer that is rejected on chain, or whose present
 * fields contradict the payment, fails the execution outright.
 */
async function verifySettledOnChain(
  chain: ChainVerifier,
  receipt: { transaction?: string },
  expected: { recipient: string; amountMicroCcd: string; network: string },
): Promise<import('./walletSkills.js').PaymentExecutorResult> {
  if (typeof receipt.transaction !== 'string' || receipt.transaction === '') {
    return { ok: false, reason: 'settle succeeded but returned no transaction hash', receipt };
  }
  let summary: Awaited<ReturnType<ChainVerifier['readTransfer']>>;
  try {
    summary = await chain.readTransfer(receipt.transaction);
  } catch {
    return { ok: true, receipt, finality: 'settled_unverified', reason: 'chain_verification_unavailable' };
  }
  if (summary.status === 'rejected' || summary.failed === true) {
    return { ok: false, reason: 'chain_rejected', receipt };
  }
  if (summary.status !== 'finalized') {
    return { ok: true, receipt, finality: 'settled_unverified' };
  }
  if (summary.recipient !== undefined && summary.recipient !== expected.recipient) {
    return { ok: false, reason: 'chain_mismatch', receipt };
  }
  if (summary.amount !== undefined && String(summary.amount) !== expected.amountMicroCcd) {
    return { ok: false, reason: 'chain_mismatch', receipt };
  }
  if (summary.network !== undefined && summary.network !== expected.network) {
    return { ok: false, reason: 'chain_mismatch', receipt };
  }
  if (summary.recipient === undefined || summary.amount === undefined) {
    return { ok: true, receipt, finality: 'settled_unverified' };
  }
  return { ok: true, receipt, finality: 'finalized' };
}
