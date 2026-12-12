/**
 * Agent Wallet x402 integration.
 *
 * Binds the Agent Wallet Skills to the HTTP x402 provider. The agent never
 * supplies amount, recipient, network, or resource: those come from the provider's
 * 402 challenge and are bound into the payment payload before permission authorization.
 *
 * Flow:
 *   provider.challenge() → 402 body
 *     → parse accepts[0] (requirement) + resource.url
 *     → WalletSkills.wallet_get_status (trusted context)
 *     → lifecycle + funding gates
 *     → createProviderPaymentExecutor (readiness pre-check + permission
 *       gate + atomic reservation BEFORE any signing + authorizePayment)
 *     → provider.handlePayment(X-PAYMENT header)  ← independent on-chain verification
 *     → 200 resource | 402 | 409 replay | 503 unavailable
 *
 * The provider's verification and replay store are reused unchanged. This
 * module adds no settlement path and no signer.
 */

import { randomBytes } from 'node:crypto';
import type { PaymentRequirements } from '@x402/core/types';
import type { X402Provider, ProviderOutcome } from '../x402/provider.js';
import type { WalletSkills, SkillContext } from './walletSkills.js';
import type { PermissionManager } from './permissions.js';
import { createPaymentGate } from './paymentGate.js';
import { authorizePayment, type ConsumerFacilitator } from '../payments/x402.js';
import type { AgentPaymentBuildResult, AgentPaymentPayloadFactory } from '../x402/agentSenderSigning.js';
import { asAgentPaymentBuildResult, paymentReadinessReason } from '../x402/agentSenderSigning.js';
import {
  exceedsSinglePaymentCeiling,
  resolveMaxSinglePaymentMicroCcd,
} from '../payments/paymentLimits.js';

export interface ParsedRequirement {
  resourceUrl: string;
  requirements: PaymentRequirements;
}

/** Parse the 402 challenge body into the exact requirement + resource binding. */
export function parseProviderChallenge(challenge: unknown, ceiling?: bigint): ParsedRequirement | null {
  if (!challenge || typeof challenge !== 'object') return null;
  const c = challenge as Record<string, unknown>;
  if (c['x402Version'] !== 2) return null;
  const resource = c['resource'] as { url?: unknown } | undefined;
  if (!resource || typeof resource.url !== 'string' || resource.url.length === 0) return null;
  const accepts = c['accepts'];
  if (!Array.isArray(accepts) || accepts.length === 0) return null;
  const req = accepts[0] as Record<string, unknown> | undefined;
  if (!req || typeof req !== 'object') return null;
  if (req['scheme'] !== 'exact') return null;
  if (typeof req['network'] !== 'string') return null;
  if (typeof req['amount'] !== 'string' || !/^\d+$/.test(req['amount'])) return null;
  // The single-payment ceiling applies at parse time, before any wallet
  // lookup, reservation, or signing: a challenge demanding more than the
  // ceiling is malformed for this client. A malformed ceiling
  // configuration also refuses the challenge.
  let effectiveCeiling: bigint;
  try {
    effectiveCeiling = ceiling ?? resolveMaxSinglePaymentMicroCcd();
  } catch {
    return null;
  }
  if (exceedsSinglePaymentCeiling(req['amount'], effectiveCeiling)) return null;
  if (typeof req['payTo'] !== 'string') return null;
  if (req['asset'] !== 'CCD') return null;
  return { resourceUrl: resource.url, requirements: req as unknown as PaymentRequirements };
}

export interface ProviderPaymentResult {
  ok: boolean;
  code?: string;
  reason?: string;
  payload?: unknown;
}

export interface ProviderPaymentExecutor {
  execute(args: {
    ctx: SkillContext;
    requirement: PaymentRequirements;
    resourceUrl: string;
    requestId: string;
  }): Promise<ProviderPaymentResult>;
}

export interface ProviderPaymentExecutorOptions {
  permissions: PermissionManager;
  facilitator: ConsumerFacilitator;
  /**
   * Build the agent-signed payment payload for the given requirement.
   * The real agent factory takes the agent identity as a second argument
   * and returns a rich build result (`{ ok, payload, walletId, sender }`),
   * and carries the readiness pre-check (`getPaymentReadiness`), which the
   * executor calls BEFORE any reservation. A one-argument factory that
   * returns the inner payload directly (structural doubles) is also
   * accepted: the readiness step is then skipped and the payload is used
   * as-is, without a wallet id for the envelope.
   */
  createPaymentPayload: (requirements: PaymentRequirements) => Promise<unknown>;
  nowSeconds?: () => number;
  /**
   * Pre-settlement authorization hook. Runs BEFORE the permission check,
   * signing, and any facilitator contact; a refusal aborts the payment with
   * nothing signed and nothing settled. Used for the unified policy decision
   * (payment.authorize) so policy is never evaluated after settlement.
   * This hook IS the signing-boundary call site for this executor: the
   * launcher wires it to the boundary, and no logic change is needed here.
   */
  authorize?: (args: {
    agentId: string;
    ownerWalletAddress: string;
    network: string;
    payTo: string;
    amountMicroCcd: string;
    resourceUrl: string;
  }) => { ok: true } | { ok: false; reason: string };
}

/**
 * Recognise the rich build result of the real agent payment factory
 * (shared recognition from the signing module — see
 * `asAgentPaymentBuildResult`).
 */
function asBuildResult(value: unknown): AgentPaymentBuildResult | null {
  return asAgentPaymentBuildResult(value);
}

/**
 * Build the X-PAYMENT payload bound to the provider's exact requirement and run it
 * through the existing permission gate + authorizePayment. The amount, recipient, network,
 * and resource are taken from the requirement, never from the agent.
 *
 * Authorization runs BEFORE signing: the readiness pre-check, then the permission
 * check + atomic reservation, happen first, so a refused payment is refused with
 * nothing signed and without contacting the facilitator. A build/sign failure
 * releases the reservation.
 */
export function createProviderPaymentExecutor(opts: ProviderPaymentExecutorOptions): ProviderPaymentExecutor {
  return {
    async execute(args) {
      // Pre-settlement authorization (policy) BEFORE anything else: no
      // permission reservation, no signing, no facilitator contact on a
      // refusal.
      if (opts.authorize) {
        const decision = opts.authorize({
          agentId: args.ctx.agentId,
          ownerWalletAddress: args.ctx.ownerWalletAddress,
          network: args.requirement.network,
          payTo: args.requirement.payTo,
          amountMicroCcd: String(args.requirement.amount),
          resourceUrl: args.resourceUrl,
        });
        if (!decision.ok) return { ok: false, code: decision.reason, reason: decision.reason };
      }
      const gate = createPaymentGate(opts.permissions, {
        walletAddress: args.ctx.ownerWalletAddress,
        agentId: args.ctx.agentId,
        network: args.requirement.network,
        recipient: args.requirement.payTo,
        amountMicroCcd: String(args.requirement.amount),
        context: args.resourceUrl,
      });
      if (!gate.ok) return { ok: false, code: gate.reason, reason: gate.reason };

      // The payment factory is the real agent factory when the caller wired
      // one: it carries the readiness pre-check and returns a rich build
      // result. A hand-built one-argument factory (structural doubles in
      // tests and the pairing server) carries neither; the steps below
      // degrade to the pre-existing behaviour for those callers.
      const factory = opts.createPaymentPayload as unknown as AgentPaymentPayloadFactory;

      // Payment-readiness pre-check BEFORE any reservation: a not-ready
      // wallet must not consume capacity. The factory carries the check
      // (bound to the same wallet port the builder uses). When the factory
      // is a hand-built double without the check, this step is skipped and
      // the builder's own gate still runs — after the reservation, which is
      // then released on failure (see below).
      const readinessCheck = factory.getPaymentReadiness;
      if (readinessCheck) {
        let readiness: Awaited<ReturnType<NonNullable<AgentPaymentPayloadFactory['getPaymentReadiness']>>>;
        try {
          // The intended amount is passed through so the funded + policy-cap
          // conditions are evaluated for THIS payment, not the amount-less
          // general state.
          readiness = await readinessCheck(
            {
              agentId: args.ctx.agentId,
              ownerWalletAddress: args.ctx.ownerWalletAddress,
              network: args.requirement.network,
              context: args.resourceUrl,
            },
            { amountMicroCcd: args.requirement.amount },
          );
        } catch {
          return { ok: false, code: 'wallet_not_payment_ready: readiness_unavailable', reason: 'wallet_not_payment_ready: readiness_unavailable' };
        }
        if (readiness === null) return { ok: false, code: 'wallet_not_found', reason: 'wallet_not_found' };
        if (!readiness.ready) {
          const reason = paymentReadinessReason(readiness.missing);
          return { ok: false, code: reason, reason };
        }
      }

      // Authorization + atomic reservation BEFORE any signing.
      const nowSec = opts.nowSeconds ? opts.nowSeconds() : Math.floor(Date.now() / 1000);
      const checked = gate.gate.permissionCheck({
        recipient: args.requirement.payTo,
        amountMicroCcd: String(args.requirement.amount),
        network: args.requirement.network,
        nowSeconds: nowSec,
      });
      if (!checked.ok) return { ok: false, code: checked.reason, reason: checked.reason };
      // A successful reservation always carries an id; a missing one is a
      // broken invariant, not a payment that may proceed without capacity.
      if (!checked.reservationId) return { ok: false, code: 'reservation_failed', reason: 'reservation_failed' };
      const reservationId = checked.reservationId;

      // Build + sign the agent payload. A build/sign failure releases the
      // reservation (nothing was spent; the signed payload never existed).
      let raw: unknown;
      try {
        // The real factory takes the agent identity as its second argument
        // (and threads the reservation through to the signing-time
        // re-check so this payment's own reservation is not counted
        // twice); a one-argument factory ignores the extra argument.
        raw = await factory(args.requirement, {
          agentId: args.ctx.agentId,
          ownerWalletAddress: args.ctx.ownerWalletAddress,
          network: args.requirement.network,
          context: args.resourceUrl,
          reservationId,
        });
      } catch (e) {
        gate.gate.onSettleFail(reservationId);
        return { ok: false, code: 'payload_error', reason: (e as Error).message };
      }
      const built = asBuildResult(raw);
      if (built && !built.ok) {
        gate.gate.onSettleFail(reservationId);
        return { ok: false, code: built.reason, reason: built.reason };
      }
      const innerPayload: unknown = built && built.ok ? built.payload : raw;
      const walletId: string | undefined = built && built.ok ? built.walletId : undefined;
      const sender: string | undefined = built && built.ok ? built.sender : undefined;

      const payload = {
        x402Version: 2,
        accepted: args.requirement,
        payload: innerPayload,
        resource: { url: args.resourceUrl },
        requestId: args.requestId,
        // Agent attribution for the provider path: the provider threads
        // these top-level fields to the facilitator's settle request, so a
        // payment that reaches the resource directly (not only through
        // authorizePayment) is still attributable to the paying agent.
        // walletId is present only when the factory returned it.
        agentId: args.ctx.agentId,
        ...(walletId !== undefined ? { walletId } : {}),
      };

      const decision = await authorizePayment({
        facilitator: opts.facilitator,
        paymentPayload: payload,
        requirements: args.requirement,
        settle: true,
        // Agent attribution, threaded by `authorizePayment` to the
        // facilitator's settle request and recorded there (first-writer-wins).
        // `audit` carries the same identifiers into the receipt.
        attribution: { agentId: args.ctx.agentId, ...(walletId !== undefined ? { walletId } : {}) },
        audit: {
          agentId: args.ctx.agentId,
          ...(walletId !== undefined ? { walletId } : {}),
          ...(sender !== undefined ? { sender } : {}),
          resource: args.resourceUrl,
          requestId: args.requestId,
        },
        nowSeconds: nowSec,
        // The permission check already ran (and reserved) above; pass the
        // reservation through so settlement accounting uses the same one.
        // Do NOT pass permissionCheck again — a second check would reserve twice.
        reservationId,
        onSettleSuccess: gate.gate.onSettleSuccess,
        onSettleFail: gate.gate.onSettleFail,
        onAmbiguous: gate.gate.onAmbiguous,
      });
      if (!decision.granted) {
        const reason = String(decision.reason ?? 'payment_failed').replace(/^permission:\s*/, '');
        return { ok: false, code: reason, reason: decision.reason };
      }
      return { ok: true, payload };
    },
  };
}


export interface AgentWalletX402ClientOptions {
  skills: WalletSkills;
  executor: ProviderPaymentExecutor;
  requestIdFactory?: () => string;
}

/**
 * Agent-facing client: request a protected resource through the assigned wallet.
 * The agent supplies only the trusted context; every payment term comes from the
 * provider's 402 challenge.
 */
export class AgentWalletX402Client {
  private readonly skills: WalletSkills;
  private readonly executor: ProviderPaymentExecutor;
  private readonly requestIdFactory: () => string;

  constructor(opts: AgentWalletX402ClientOptions) {
    this.skills = opts.skills;
    this.executor = opts.executor;
    this.requestIdFactory = opts.requestIdFactory ?? (() => randomBytes(16).toString('hex'));
  }

  async requestAccess(provider: X402Provider, ctx: SkillContext): Promise<ProviderOutcome> {
    // 1. provider challenge
    const challenge = provider.challenge();
    const parsed = parseProviderChallenge(challenge);
    if (!parsed) {
      return { status: 400, body: { error: 'malformed_requirement' }, reason: 'malformed' };
    }

    // 2. trusted wallet resolution + lifecycle/funding gates. This step
    // also validates the presented account against the resolved wallet's
    // owner (`owner_mismatch` when the presenter is not the authorizer),
    // so by step 3 the executor context carries the canonical owner.
    const status = await this.skills.invoke(ctx, 'wallet_get_status', {});
    if (!status.ok) {
      return { status: 402, body: { error: status.code }, reason: 'unpaid' };
    }
    const wallet = status.data as {
      lifecycle: string;
      accountAddressPresent: boolean;
      locallyProvisionedOnly: boolean;
      ownerWalletAddress: string;
    };
    if (wallet.lifecycle !== 'active' || !wallet.accountAddressPresent || wallet.locallyProvisionedOnly) {
      return {
        status: 402,
        body: { error: 'wallet_not_funded', lifecycle: wallet.lifecycle, accountAddressPresent: wallet.accountAddressPresent },
        reason: 'unpaid',
      };
    }

    // 3. execute through the provider-bound executor (permission gate + authorizePayment).
    // The gate is keyed by the resolved wallet's owner (the canonical
    // authorizer), never by the raw presented account.
    const requestId = this.requestIdFactory();
    const paid = await this.executor.execute({
      ctx: { ...ctx, ownerWalletAddress: wallet.ownerWalletAddress },
      requirement: parsed.requirements,
      resourceUrl: parsed.resourceUrl,
      requestId,
    });
    if (!paid.ok) {
      return { status: 402, body: { error: paid.code, reason: paid.reason }, reason: 'unpaid' };
    }

    // 4. provider independent verification — never trust the client
    return provider.handlePayment(JSON.stringify(paid.payload));
  }
}
