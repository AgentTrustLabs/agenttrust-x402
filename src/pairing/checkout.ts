/**
 * Checkout orchestration for the embedded wallet (`/prepare` → approval →
 * signing → `/confirm`).
 *
 * This is a THIN layer over the existing payment core — it builds no second
 * payment path and forks no settlement logic:
 *
 *   - `/prepare` builds the unsigned transaction with the shared
 *     `buildUnsignedAgentPayment` (the same steps 1–5 `buildAgentPaymentPayload`
 *     runs, minus signing) after the payment-readiness gate and the
 *     permission gate (`createPaymentGate`, which reserves capacity).
 *     Terms come from the provider's 402 challenge by default; an
 *     explicit `{ payTo, amountMicroCcd, resourceUrl }` prepares a
 *     dashboard send instead — the sponsor still comes from the
 *     challenge, never from the caller.
 *   - Approval + signing happen outside this module, in the embedded-wallet
 *     approval page: the caller takes the prepared unsigned transaction to
 *     `parentClient.signTransaction()`, the user approves or rejects that
 *     exact transaction, and the signed transaction comes back.
 *   - `/confirm` binds the signed transaction to the prepared checkout
 *     (same sender/nonce/expiry/recipient/amount/sponsor, same recomputed
 *     digest and energy — a tampered transaction is refused and its
 *     reservation released), then settles through the existing
 *     `authorizePayment` (permission reservation lifecycle included) and
 *     independently verifies finality through the existing
 *     `provider.handlePayment` (facilitator verify + settle, independent
 *     on-chain read, replay claim) — the same pair the agent-wallet x402
 *     client already runs, in the same order.
 *
 * Statuses (never a false success):
 *   - `prepared`  — unsigned transaction built, capacity reserved, awaiting signing.
 *   - `finalized` — the provider independently confirmed a finalized, matching
 *     transaction on chain. Only this status is a success.
 *   - `pending`   — the facilitator settled and returned a hash, but the
 *     provider's on-chain read did not report it finalized yet. No
 *     transaction hash and no explorer link are returned until the
 *     chain verification confirms finalization; the payment must be
 *     re-checked (payment detail / Transactions page), never assumed paid.
 *   - `rejected`  — a definite failure (mismatch, verify/settle rejection,
 *     expired, cancelled, replay). The reservation is released.
 *   - `unknown`   — an ambiguous outcome (settle threw, success without a
 *     hash, on-chain verification unavailable). The reservation is
 *     retained; the outcome must be resolved by hash lookup, never by
 *     re-confirming or by assuming success.
 *   - `expired`   — the prepared transaction expired before confirmation.
 *
 * No signing, no key material, no broadcast in this module. The facilitator
 * is injected; tests use the shared mock, production wires the real one.
 * A checkout is single-use: confirm consumes it, and a second confirm is
 * refused as `checkout_already_confirmed`.
 */

import { AccountAddress, AccountTransactionV1, Transaction } from '@concordium/web-sdk';
import {
  authorizePayment,
  buildPaymentRequirements,
  buildPaymentRequired,
  explorerUrl,
  preflightPaymentPayload,
  type ConsumerFacilitator,
} from '../payments/x402.js';
import { agreedPayToProblem } from '../core/walletRoles.js';
import {
  buildUnsignedAgentPayment,
  createAgentPaymentPayloadFactory,
  type AgentNonceProvider,
  type AgentWalletSignerPort,
} from '../x402/agentSenderSigning.js';
import {
  createX402Provider,
  type ChainVerifier,
  type X402Provider,
} from '../x402/provider.js';
import { createPaymentGate } from './paymentGate.js';
import type { PermissionManager } from './permissions.js';
import { parseProviderChallenge } from './walletX402Client.js';
import { randomHex } from './hdDerivation.js';

/** Checkout lifecycle status. Only `finalized` is a success. */
export type CheckoutStatus =
  | 'prepared'
  | 'finalized'
  | 'pending'
  | 'rejected'
  | 'unknown'
  | 'expired';

/** Public checkout view: safe to return over the API. No reservation, no callbacks. */
export interface CheckoutView {
  checkoutId: string;
  status: CheckoutStatus;
  agentId: string;
  ownerWalletAddress: string;
  walletId: string;
  network: string;
  resourceUrl: string;
  requirements: Record<string, unknown>;
  /** The unsigned V1 sponsored transaction JSON (public data). */
  txJson: Record<string, unknown>;
  digest: string;
  /** SDK-recomputed total energy (NRG), decimal string. */
  energy: string;
  nonce: number;
  /** Unix-seconds expiry of the prepared transaction. */
  expiry: number;
  sender: string;
  sponsor: string;
  amountMicroCcd: string;
  payTo: string;
  createdAt: number;
  /** Unix-milliseconds expiry of the checkout (== tx expiry). */
  expiresAt: number;
  /** Settlement transaction hash, only once chain verification confirmed finalization. Never set from a settle hash alone. */
  transaction?: string;
  /** Explorer URL for the settlement transaction, only once chain verification confirmed finalization of a non-simulated settlement. */
  explorerUrl?: string;
  blockHash?: string;
  /** Failure reason, when the status is rejected, unknown, or expired. */
  reason?: string;
}

export type PrepareResult =
  | { ok: true; checkout: CheckoutView }
  | { ok: false; reason: string };

export type ConfirmResult =
  | {
      ok: true;
      status: 'finalized';
      checkout: CheckoutView;
      receipt: {
        transaction: string;
        blockHash: string | null;
        amount: string;
        asset: string;
        payTo: string;
        network: string;
        explorerUrl?: string;
      };
    }
  | { ok: false; status: CheckoutStatus; reason: string; checkout?: CheckoutView };

export type CancelResult =
  | { ok: true; status: 'rejected'; reason: 'cancelled'; checkout: CheckoutView }
  | { ok: false; reason: string };

/**
 * Outcome of reconciling a checkout left `pending` or `unknown` after
 * confirm. `ok: true` means the chain read confirmed the payment and
 * the reservation became recorded spending. Any other outcome leaves
 * the checkout (and its reservation) unchanged, except a chain read
 * that definitively refutes the payment, which releases the
 * reservation and rejects the checkout.
 */
export type ReconcileResult =
  | { ok: true; status: 'finalized'; checkout: CheckoutView }
  | { ok: false; reason: string; status?: CheckoutStatus; checkout?: CheckoutView };

export interface CheckoutServiceOptions {
  /** Agent-wallet port (the manager boundary in production). */
  wallets: AgentWalletSignerPort;
  /** Node nonce provider. Never invents a nonce. */
  getNextNonce: AgentNonceProvider;
  /** Facilitator for `authorizePayment` verify + settle. */
  facilitator: ConsumerFacilitator;
  /** x402 provider for the 402 challenge and independent chain verification. */
  provider: X402Provider;
  /**
   * Independent on-chain reader for checkouts whose terms are NOT the
   * provider's configured requirement (dashboard send). When absent,
   * only challenge-term checkouts are accepted. The injected provider
   * is used for challenge terms; explicit-term checkouts get a
   * dedicated per-checkout provider built from the same facilitator +
   * this chain reader, so `handlePayment` still runs unchanged.
   */
  chain?: ChainVerifier;
  /** Permission manager for the payment gate. */
  permissions: PermissionManager;
  /**
   * Paired check, resolved by the caller from the pairing store:
   * an ACTIVE pairing exists for (agent, network). It takes no
   * presented account — the presenter is validated against the
   * resolved wallet's owner below, never against the pairing.
   */
  isPaired: (agentId: string, network: string) => boolean;
  /** Clock in milliseconds. Defaults to `Date.now`. Injected for tests. */
  now?: () => number;
  /** Cap on the SDK-recomputed total energy (NRG). Defaults to 100_000. */
  maxTotalEnergy?: bigint;
}

export interface CheckoutService {
  /**
   * Build a prepared checkout. Terms come from the provider's 402
   * challenge by default; an explicit `{ payTo, amountMicroCcd,
   * resourceUrl }` (all three, or none) prepares a send to those
   * terms instead — the sponsor (`extra.feePayer`) still comes from
   * the provider's challenge, never from the caller.
   */
  prepare(input: {
    agentId: string;
    ownerWalletAddress: string;
    network: string;
    payTo?: string;
    amountMicroCcd?: string;
    resourceUrl?: string;
  }): Promise<PrepareResult>;
  confirm(input: {
    checkoutId: string;
    signedTransaction: unknown;
  }): Promise<ConfirmResult>;
  cancel(input: { checkoutId: string }): CancelResult;
  /**
   * Cancel every still-prepared checkout for one agent on one network,
   * releasing each reservation. A checkout already mid-confirm is left
   * alone: its settle was authorized while the pairing was active, and
   * the confirm refuses any second attempt. Returns how many were
   * cancelled.
   */
  cancelPreparedForAgent(agentId: string, network: string): number;
  get(checkoutId: string): CheckoutView | null;
  /**
   * Reconcile a checkout left `pending` or `unknown` after confirm:
   * read the settlement hash on chain and finalize the reservation
   * (chain-confirmed) or release it (chain-refuted). A checkout that
   * is still unresolved on chain is left unchanged — the reservation
   * expiry bounds how long it can hold capacity. No HTTP route is
   * wired for this yet; the service method is the reconciliation hook
   * for the operator / a later caller.
   */
  reconcileCheckout(input: { checkoutId: string }): Promise<ReconcileResult>;
  /**
   * Capacity reservation for a still-prepared checkout with this
   * signing digest, when one exists. The approval-page context uses it
   * so signing does not count the checkout's own reserved capacity
   * twice. Returns undefined for any other digest (no prepared
   * checkout), including after the checkout is confirmed, expired, or
   * cancelled.
   */
  reservationIdForDigest(digest: string): string | undefined;
}

interface InternalCheckout extends CheckoutView {
  reservationId: string;
  /** True when the checkout's terms are explicit (dashboard send): confirm verifies through a dedicated per-checkout provider, not the shared one. */
  dedicatedProvider: boolean;
  onSettleSuccess: (reservationId: string) => void;
  onSettleFail: (reservationId: string) => void;
  onAmbiguous: (reservationId: string) => void;
  /** True while a confirm is in flight (concurrent second confirm loses). */
  confirming: boolean;
  /**
   * Settlement hash returned by `authorizePayment` at confirm, kept
   * internal (never in the public view) so `reconcileCheckout` can
   * read it on chain later. A settle hash alone is never presented
   * as a chain transaction.
   */
  settleTxHash?: string;
  /** True when the settle that produced `settleTxHash` was simulated. */
  settleSimulated?: boolean;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isValidAddress(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  try {
    AccountAddress.fromBase58(value);
    return true;
  } catch {
    return false;
  }
}

/** Hex signing digest of the unsigned transaction, or null. */
function computeDigest(txJson: Record<string, unknown>): string | null {
  try {
    const signable = Transaction.signableFromJSON(txJson as never);
    const unsigned = Transaction.preFinalized(signable as never);
    return Buffer.from(AccountTransactionV1.signDigest(unsigned as never)).toString('hex');
  } catch {
    return null;
  }
}

/** SDK-recomputed total energy of the transaction, or null. */
function computeEnergy(txJson: Record<string, unknown>): bigint | null {
  try {
    const signable = Transaction.signableFromJSON(txJson as never);
    const raw = Transaction.getEnergyCost(signable as never);
    if (typeof raw === 'bigint') return raw;
    if (typeof raw === 'number') return BigInt(raw);
    if (raw && typeof raw === 'object') {
      const v = (raw as { value?: unknown }).value;
      if (typeof v === 'bigint') return v;
      if (typeof v === 'string' || typeof v === 'number') return BigInt(v);
    }
    return null;
  } catch {
    return null;
  }
}

function publicView(c: InternalCheckout): CheckoutView {
  const {
    reservationId: _reservationId,
    dedicatedProvider: _dedicatedProvider,
    onSettleSuccess: _onSettleSuccess,
    onSettleFail: _onSettleFail,
    onAmbiguous: _onAmbiguous,
    confirming: _confirming,
    settleTxHash: _settleTxHash,
    settleSimulated: _settleSimulated,
    ...view
  } = c;
  return view;
}

/**
 * Check a signed transaction against the prepared checkout. Returns an
 * error reason, or null when the signed transaction is the prepared
 * transaction with a sender signature filled in. The digest recompute
 * binds every field the digest commits to; the field checks name the
 * mismatch when the digest alone cannot.
 */
function signedTransactionMismatch(
  prepared: InternalCheckout,
  signed: unknown,
): string | null {
  if (!isPlainObject(signed)) return 'signed transaction must be a JSON object';
  if (signed['version'] !== 1) return 'only V1 sponsored transactions are supported';
  const header = signed['header'];
  const payload = signed['payload'];
  const signatures = signed['signatures'];
  if (!isPlainObject(header) || !isPlainObject(payload) || !isPlainObject(signatures)) {
    return 'signed transaction is missing header, payload, or signatures';
  }
  if (header['sender'] !== prepared.sender) return 'sender mismatch';
  if (header['nonce'] !== prepared.nonce) return 'nonce mismatch';
  if (header['expiry'] !== prepared.expiry) return 'expiry mismatch';
  if (payload['toAddress'] !== prepared.payTo) return 'recipient mismatch';
  if (String(payload['amount']) !== prepared.amountMicroCcd) return 'amount mismatch';
  const sponsor = header['sponsor'];
  const sponsorAccount = isPlainObject(sponsor)
    ? (sponsor['account'] ?? sponsor['address'])
    : undefined;
  if (sponsorAccount !== prepared.sponsor) return 'sponsor mismatch';
  // The sender slot must be filled (this is the signed transaction) and
  // the sponsor slot must still be empty (the facilitator signs later).
  if (!isPlainObject(signatures['sender']) || Object.keys(signatures['sender']).length === 0) {
    return 'sender signature missing';
  }
  if (!isPlainObject(signatures['sponsor']) || Object.keys(signatures['sponsor']).length !== 0) {
    return 'sponsor slot must be empty';
  }
  // Recompute digest + energy from the unsigned form: the signature must
  // be for the exact transaction that was prepared.
  const unsignedForm: Record<string, unknown> = {
    ...signed,
    signatures: { sender: {}, sponsor: {} },
  };
  const digest = computeDigest(unsignedForm);
  if (digest === null || digest !== prepared.digest) return 'digest mismatch';
  const energy = computeEnergy(unsignedForm);
  if (energy === null || energy.toString() !== prepared.energy) return 'energy mismatch';
  return null;
}

function isAmbiguousReason(reason: string): boolean {
  return /settle threw|timeout|ambiguous|no transaction hash/i.test(reason);
}

export function createCheckoutService(opts: CheckoutServiceOptions): CheckoutService {
  const now = opts.now ?? Date.now;
  const checkouts = new Map<string, InternalCheckout>();

  /** Terminal records are kept for one hour for status reads, then dropped. */
  const TERMINAL_KEEP_MS = 3_600_000;

  function prune(): void {
    const t = now();
    for (const [id, c] of checkouts) {
      if (c.status === 'prepared' && c.expiresAt <= t) {
        // Expired before confirmation: release the reservation and keep
        // the record as `expired` so a late confirm names the expiry
        // instead of reporting an unknown checkout.
        c.status = 'expired';
        c.reason = 'checkout_expired';
        c.onSettleFail(c.reservationId);
      } else if (c.status !== 'prepared' && t - c.createdAt > TERMINAL_KEEP_MS) {
        checkouts.delete(id);
      }
    }
  }

  /**
   * Drop any settlement hash / explorer link from the record. A checkout
   * that did not reach chain-confirmed finalization must not present a
   * settle hash as a chain transaction or link to it.
   */
  function clearSettlement(record: InternalCheckout): void {
    record.transaction = undefined;
    record.explorerUrl = undefined;
  }

  async function prepare(input: {
    agentId: string;
    ownerWalletAddress: string;
    network: string;
    payTo?: string;
    amountMicroCcd?: string;
    resourceUrl?: string;
  }): Promise<PrepareResult> {
    prune();
    const { agentId, ownerWalletAddress, network } = input;
    if (typeof agentId !== 'string' || agentId.length < 1 || agentId.length > 64) {
      return { ok: false, reason: 'invalid agentId' };
    }
    if (!isValidAddress(ownerWalletAddress)) {
      return { ok: false, reason: 'invalid ownerWalletAddress' };
    }
    if (typeof network !== 'string' || network.length === 0) {
      return { ok: false, reason: 'invalid network' };
    }
    if (!opts.isPaired(agentId, network)) {
      return { ok: false, reason: 'agent_not_paired' };
    }

    // Wallet resolution by agent id, then the presented-account check:
    // the presenter must be the wallet's provisioning authorizer. This
    // runs BEFORE any readiness read, reservation, or nonce fetch, so a
    // wrong presenter learns nothing and reserves nothing. The builder
    // re-checks the same equality; the permission gate below is keyed by
    // the resolved wallet's owner (the canonical authorizer), never by
    // the raw presented account.
    let found: ReturnType<AgentWalletSignerPort['findWallet']>;
    try {
      found = opts.wallets.findWallet(agentId, network);
    } catch (e) {
      return { ok: false, reason: `wallet_lookup_failed: ${(e as Error)?.message ?? e}` };
    }
    if (!found.ok) return { ok: false, reason: found.reason };
    const canonicalOwner = found.wallet.ownerWalletAddress;
    if (canonicalOwner !== ownerWalletAddress) {
      return { ok: false, reason: 'owner_mismatch' };
    }

    // Payment terms: the provider's 402 challenge by default; explicit
    // terms (all three, or none) for a dashboard send. Either way the
    // sponsor comes from the challenge's `extra.feePayer`, never from
    // the caller — the caller names the recipient and amount, never who
    // pays the fee. Explicit terms need a chain reader for the
    // dedicated confirm provider; without one they fail here, early,
    // instead of after signing.
    const hasExplicitTerms =
      input.payTo !== undefined || input.amountMicroCcd !== undefined || input.resourceUrl !== undefined;
    if (hasExplicitTerms && !opts.chain) {
      return { ok: false, reason: 'checkout_chain_unavailable' };
    }
    const challenge = parseProviderChallenge(opts.provider.challenge());
    if (!challenge) return { ok: false, reason: 'requirement_unavailable' };
    const challengeFeePayer = (challenge.requirements.extra as Record<string, unknown> | undefined)?.['feePayer'];
    let requirements: ReturnType<typeof buildPaymentRequirements>;
    let resourceUrl: string;
    let dedicatedProvider = false;
    if (hasExplicitTerms) {
      if (!isValidAddress(input.payTo)) return { ok: false, reason: 'invalid payTo' };
      // An explicit caller-supplied recipient must be the agreed
      // provider recipient, not merely a well-formed address: a valid
      // address nobody agreed would otherwise route a real payment
      // to the wrong account.
      const explicitPayToProblem = agreedPayToProblem(input.payTo);
      if (explicitPayToProblem !== null) return { ok: false, reason: `invalid payTo: ${explicitPayToProblem}` };
      if (typeof input.amountMicroCcd !== 'string' || !/^\d+$/.test(input.amountMicroCcd) || BigInt(input.amountMicroCcd) <= 0n) {
        return { ok: false, reason: 'invalid amountMicroCcd' };
      }
      if (typeof input.resourceUrl !== 'string' || input.resourceUrl.length === 0 || input.resourceUrl.length > 512) {
        return { ok: false, reason: 'invalid resourceUrl' };
      }
      if (typeof challengeFeePayer !== 'string' || !isValidAddress(challengeFeePayer)) {
        return { ok: false, reason: 'missing_fee_payer' };
      }
      try {
        requirements = buildPaymentRequirements({
          payTo: input.payTo,
          amountMicroCcd: input.amountMicroCcd,
          resourceUrl: input.resourceUrl,
          network,
          feePayer: challengeFeePayer,
          maxTimeoutSeconds: challenge.requirements.maxTimeoutSeconds,
        });
      } catch (e) {
        return { ok: false, reason: (e as Error).message };
      }
      resourceUrl = input.resourceUrl;
      dedicatedProvider = true;
    } else {
      // The payment terms come from the provider's 402 challenge, never
      // from the caller — the same rule the agent-wallet x402 client
      // enforces. A caller cannot prepare a checkout for other terms.
      requirements = challenge.requirements;
      resourceUrl = challenge.resourceUrl;
      // The challenge recipient must be the agreed provider recipient:
      // the launcher guard covers the configured value, but a challenge
      // naming any other account must still fail closed here.
      const challengePayToProblem = agreedPayToProblem(requirements.payTo);
      if (challengePayToProblem !== null) return { ok: false, reason: `invalid payTo: ${challengePayToProblem}` };
    }

    // Readiness BEFORE any reservation or nonce fetch: a not-ready wallet
    // costs no capacity and no node call. The intended amount is passed
    // through, so funded + policy caps are amount-precise. A manual
    // spending policy is not payment-ready by the manager's own rule
    // (readiness `policy` requires `bounded_auto`): the per-checkout
    // approval for this flow is the embedded-wallet approval page, not
    // a permission-policy token.
    const factory = createAgentPaymentPayloadFactory({
      wallets: opts.wallets,
      getNextNonce: opts.getNextNonce,
      now,
      ...(opts.maxTotalEnergy ? { maxTotalEnergy: opts.maxTotalEnergy } : {}),
    });
    const getReadiness = factory.getPaymentReadiness;
    if (typeof getReadiness !== 'function') {
      return { ok: false, reason: 'wallet_not_payment_ready: readiness_unavailable' };
    }
    let readiness;
    try {
      readiness = await getReadiness(
        { agentId, ownerWalletAddress, network, context: resourceUrl },
        { amountMicroCcd: String(requirements.amount) },
      );
    } catch {
      return { ok: false, reason: 'wallet_not_payment_ready: readiness_unavailable' };
    }
    if (readiness === null) return { ok: false, reason: 'wallet_not_found' };
    if (!readiness.ready) {
      return { ok: false, reason: `wallet_not_payment_ready: ${readiness.missing.join(',')}` };
    }

    // Unsigned transaction from the shared builder (steps 1–5). Signing
    // is deliberately NOT done here: it happens in the embedded-wallet
    // approval page, after an explicit user decision on this exact
    // transaction. The build runs BEFORE the reservation below: the
    // builder's own readiness re-check counts reserved capacity, so a
    // reservation made first would make a daily/period limit below
    // twice the amount fail its own build (reserved + amount). The
    // gate after the build is the authoritative capacity check.
    const unsigned = await buildUnsignedAgentPayment(
      requirements,
      { agentId, ownerWalletAddress, network, context: resourceUrl },
      {
        wallets: opts.wallets,
        getNextNonce: opts.getNextNonce,
        now,
        ...(opts.maxTotalEnergy ? { maxTotalEnergy: opts.maxTotalEnergy } : {}),
      },
    );
    if (!unsigned.ok) {
      return { ok: false, reason: unsigned.reason };
    }

    // Permission gate: limits + allowlist, then reserve capacity. The
    // reservation is released on every failure after this point, and
    // finalized / retained by the `authorizePayment` callbacks at confirm.
    const gate = createPaymentGate(opts.permissions, {
      walletAddress: canonicalOwner,
      agentId,
      network,
      recipient: requirements.payTo,
      amountMicroCcd: String(requirements.amount),
      context: resourceUrl,
    });
    if (!gate.ok) return { ok: false, reason: gate.reason };
    const checked = gate.gate.permissionCheck({
      recipient: requirements.payTo,
      amountMicroCcd: String(requirements.amount),
      network,
      nowSeconds: Math.floor(now() / 1000),
    });
    if (!checked.ok) return { ok: false, reason: checked.reason };
    if (!checked.reservationId) return { ok: false, reason: 'reservation_failed' };
    const reservationId = checked.reservationId;

    const checkoutId = randomHex(16);
    const sponsor = (requirements.extra as Record<string, unknown> | undefined)?.['feePayer'];
    const record: InternalCheckout = {
      checkoutId,
      status: 'prepared',
      agentId,
      ownerWalletAddress,
      walletId: unsigned.walletId,
      network,
      resourceUrl,
      requirements: requirements as unknown as Record<string, unknown>,
      txJson: unsigned.txJson,
      digest: unsigned.digest,
      energy: unsigned.energy.toString(),
      nonce: unsigned.nonce,
      expiry: unsigned.expiry,
      sender: unsigned.sender,
      sponsor: typeof sponsor === 'string' ? sponsor : '',
      amountMicroCcd: String(requirements.amount),
      payTo: requirements.payTo,
      createdAt: now(),
      expiresAt: unsigned.expiry * 1000,
      reservationId,
      dedicatedProvider,
      onSettleSuccess: gate.gate.onSettleSuccess,
      onSettleFail: gate.gate.onSettleFail,
      onAmbiguous: gate.gate.onAmbiguous,
      confirming: false,
    };
    checkouts.set(checkoutId, record);
    return { ok: true, checkout: publicView(record) };
  }

  async function confirm(input: {
    checkoutId: string;
    signedTransaction: unknown;
  }): Promise<ConfirmResult> {
    prune();
    const { checkoutId, signedTransaction } = input;
    if (typeof checkoutId !== 'string' || checkoutId.length === 0) {
      return { ok: false, status: 'rejected', reason: 'invalid checkoutId' };
    }
    const record = checkouts.get(checkoutId);
    if (!record) return { ok: false, status: 'rejected', reason: 'unknown_checkout' };
    if (record.status === 'expired') {
      return { ok: false, status: 'expired', reason: 'checkout_expired', checkout: publicView(record) };
    }
    if (record.status !== 'prepared' || record.confirming) {
      return { ok: false, status: record.status, reason: 'checkout_already_confirmed', checkout: publicView(record) };
    }
    if (now() > record.expiresAt) {
      record.status = 'expired';
      record.reason = 'checkout_expired';
      record.onSettleFail(record.reservationId);
      return { ok: false, status: 'expired', reason: 'checkout_expired', checkout: publicView(record) };
    }
    // Single-use: mark confirming synchronously so a concurrent second
    // confirm loses instead of settling twice.
    record.confirming = true;

    // Current pairing + authorization, re-checked at confirm time: the
    // pairing may have been revoked and the permission invalidated (or
    // the grant narrowed) since prepare, and a prepared checkout must
    // never settle on prepare-time authorization alone. The permission
    // re-check excludes this checkout's own reservation, so it is not
    // counted twice, and the reservation itself must still be pending.
    // This runs synchronously — after `confirming` is set and before
    // any await — so a revocation that lands first (which cancels this
    // checkout) and this confirm cannot interleave: at most one wins.
    // On refusal the reservation is released.
    const currentAuthorization = (): { ok: true } | { ok: false; reason: string } => {
      if (!opts.isPaired(record.agentId, record.network)) {
        return { ok: false, reason: 'agent_not_paired' };
      }
      const allowed = opts.permissions.isPaymentAllowed({
        walletAddress: record.ownerWalletAddress,
        agentId: record.agentId,
        network: record.network,
        recipient: record.payTo,
        amountMicroCcd: record.amountMicroCcd,
        excludeReservationId: record.reservationId,
      });
      if (!allowed.ok) return { ok: false, reason: allowed.reason ?? 'authorization_revoked' };
      const permission = opts.permissions.getPermission(record.ownerWalletAddress, record.agentId, record.network);
      const reservation = permission?.reservations.get(record.reservationId);
      if (!reservation || reservation.status !== 'pending') {
        return { ok: false, reason: 'reservation_released' };
      }
      return { ok: true };
    };
    const current = currentAuthorization();
    if (!current.ok) {
      record.confirming = false;
      record.status = 'rejected';
      record.reason = current.reason;
      record.onSettleFail(record.reservationId);
      return { ok: false, status: 'rejected', reason: record.reason, checkout: publicView(record) };
    }

    const mismatch = signedTransactionMismatch(record, signedTransaction);
    if (mismatch !== null) {
      record.confirming = false;
      record.status = 'rejected';
      record.reason = `signed_transaction_mismatch: ${mismatch}`;
      record.onSettleFail(record.reservationId);
      return { ok: false, status: 'rejected', reason: record.reason, checkout: publicView(record) };
    }
    const signed = signedTransaction as Record<string, unknown>;

    const envelope = {
      x402Version: 2,
      accepted: record.requirements,
      payload: { signedTransaction: signed },
      resource: { url: record.resourceUrl },
      requestId: record.checkoutId,
      agentId: record.agentId,
      walletId: record.walletId,
    };

    // Settlement leg, exactly as the agent-wallet x402 client runs it:
    // `authorizePayment` (permission reservation lifecycle + facilitator
    // verify + settle, with attribution so the payment lands in this
    // agent's dashboard history), then the provider's independent
    // on-chain verification + replay claim. The permission check here
    // re-validates the CURRENT pairing and authorization (see above)
    // and returns the reservation made at prepare only when they still
    // hold — it never re-reserves, so the capacity is counted once.
    // The digest match above already bound the signed transaction to
    // the prepared terms.
    const decision = await authorizePayment({
      facilitator: opts.facilitator,
      paymentPayload: envelope,
      requirements: record.requirements as never,
      settle: true,
      attribution: { agentId: record.agentId, walletId: record.walletId },
      audit: {
        agentId: record.agentId,
        walletId: record.walletId,
        checkoutId: record.checkoutId,
        resource: record.resourceUrl,
      },
      // The service clock (injected in tests, real time in production):
      // expiry is judged against the same clock that built the checkout.
      nowSeconds: Math.floor(now() / 1000),
      // Re-validated at the last synchronous moment before any
      // facilitator call: the check above already passed in this same
      // synchronous stretch, so this only fires if the authorization
      // changed in between — which cannot happen without an await —
      // but the settle must never run on an unconditional pass. The
      // prepare-time reservation is returned only when the current
      // authorization still holds: nothing is re-reserved.
      permissionCheck: () => {
        const check = currentAuthorization();
        if (!check.ok) return { ok: false as const, reason: check.reason };
        return { ok: true as const, reservationId: record.reservationId };
      },
      // Re-checked immediately before the settle HTTP call: a pairing
      // revoked while verify was awaited refuses the settle (the
      // reservation is released inside `authorizePayment`; verify does
      // not settle, so nothing can have landed).
      preSettleCheck: () => currentAuthorization(),
      // Capacity becomes recorded spending only when the provider's
      // independent chain verification confirms the payment (below):
      // a facilitator settle alone — real or simulated — only retains
      // the reservation. Finalizing at settle would record spending
      // for a payment the chain never confirmed.
      onSettleSuccess: record.onAmbiguous,
      onSettleFail: record.onSettleFail,
      onAmbiguous: record.onAmbiguous,
    });
    if (!decision.granted) {
      record.confirming = false;
      const ambiguous = isAmbiguousReason(decision.reason);
      record.status = ambiguous ? 'unknown' : 'rejected';
      record.reason = decision.reason;
      // A refusal from the authorization check inside `authorizePayment`
      // leaves the reservation untouched (no settle ran): release it
      // here, so no capacity stays held for a checkout that can never
      // settle. Every other refusal path already released or retained
      // it inside `authorizePayment`.
      if (decision.reason.startsWith('permission: ')) {
        record.onSettleFail(record.reservationId);
      }
      clearSettlement(record);
      return { ok: false, status: record.status, reason: decision.reason, checkout: publicView(record) };
    }
    const txHash = decision.receipt!.transaction;
    // Keep the settle hash internally (never in the public view) so
    // `reconcileCheckout` can read it on chain later: a `pending` or
    // `unknown` checkout may still confirm, and its reservation must
    // be finalized or released from that chain read — not left held.
    record.settleTxHash = txHash;
    record.settleSimulated = decision.receipt!.simulated === true;
    // A settle hash is not a chain transaction: the hash and any explorer
    // link are attached only below, after the independent chain
    // verification confirms finalization — and never for a simulated
    // settlement, whose hash was derived locally and can never exist
    // on chain.

    // Independent chain verification — the facilitator's word is not
    // enough. A hash that is not finalized is `pending`, never success;
    // an unavailable chain read is `unknown`, never success. Challenge
    // terms verify through the shared provider; explicit terms through
    // a dedicated per-checkout provider built from the same facilitator
    // + chain reader, running the same `handlePayment`.
    const verifier = record.dedicatedProvider
      ? createX402Provider(
          {
            requirements: record.requirements as never,
            resourceUrl: record.resourceUrl,
            resource: { body: 'CHECKOUT', url: record.resourceUrl },
            now,
          },
          { facilitator: opts.facilitator, chain: opts.chain! },
          { preflight: preflightPaymentPayload, buildRequired: buildPaymentRequired },
        )
      : opts.provider;
    let outcome: Awaited<ReturnType<X402Provider['handlePayment']>>;
    try {
      outcome = await verifier.handlePayment(JSON.stringify(envelope));
    } catch {
      record.confirming = false;
      record.status = 'unknown';
      record.reason = 'on-chain verification unavailable';
      clearSettlement(record);
      return { ok: false, status: 'unknown', reason: record.reason, checkout: publicView(record) };
    }
    record.confirming = false;
    if (outcome.status === 200) {
      // Chain-confirmed: only now does the reservation become recorded
      // spending. Until this point the reservation was retained, so a
      // payment the chain never confirmed never counts as spent.
      record.onSettleSuccess(record.reservationId);
      record.status = 'finalized';
      // The hash becomes the checkout's chain transaction only now, and
      // only for a non-simulated settlement: a simulated hash was
      // derived locally, never submitted, so it must never be presented
      // as a chain transaction or given an explorer link — even when the
      // chain read reports finalized.
      const simulated = decision.receipt!.simulated === true;
      let explorer: string | undefined;
      if (!simulated) {
        record.transaction = txHash;
        explorer = explorerUrl(record.network, txHash);
        if (explorer) record.explorerUrl = explorer;
      }
      const payment = (outcome.body as { payment?: Record<string, unknown> }).payment ?? {};
      record.blockHash = typeof payment['blockHash'] === 'string' ? (payment['blockHash'] as string) : undefined;
      return {
        ok: true,
        status: 'finalized',
        checkout: publicView(record),
        receipt: {
          transaction: txHash,
          blockHash: record.blockHash ?? null,
          amount: record.amountMicroCcd,
          asset: 'CCD',
          payTo: record.payTo,
          network: record.network,
          ...(explorer ? { explorerUrl: explorer } : {}),
        },
      };
    }
    if (outcome.status === 402 && outcome.reason === 'not_finalized') {
      // The provider reports the chain status in the body: a chain
      // `rejected` transaction is definitively failed, not pending.
      const chainStatus = (outcome.body as { status?: unknown }).status;
      if (chainStatus === 'rejected') {
        // Definitive failure: the payment will never settle, so the
        // reservation is released — capacity is freed and nothing is
        // recorded as spent. (Settle only retained it; leaving it
        // retained would hold capacity for a payment that can never
        // confirm.)
        record.onSettleFail(record.reservationId);
        record.status = 'rejected';
        record.reason = 'transaction rejected on chain';
        clearSettlement(record);
        return { ok: false, status: 'rejected', reason: record.reason, checkout: publicView(record) };
      }
      // The reservation stays retained, not released: the payment may
      // still land, and `reconcileCheckout` finalizes or releases it
      // from a later chain read (the reservation expiry bounds the
      // hold). Only the settlement display fields are cleared.
      record.status = 'pending';
      record.reason = 'transaction not finalized';
      clearSettlement(record);
      return { ok: false, status: 'pending', reason: record.reason, checkout: publicView(record) };
    }
    if (outcome.status === 503) {
      // The reservation stays retained: the chain read was
      // unavailable, so the payment is neither confirmed nor refuted.
      // `reconcileCheckout` retries the read; the reservation expiry
      // bounds the hold.
      record.status = 'unknown';
      record.reason = 'on-chain verification unavailable';
      clearSettlement(record);
      return { ok: false, status: 'unknown', reason: record.reason, checkout: publicView(record) };
    }
    if (outcome.status === 409) {
      // The payment was already consumed by the provider: the funds
      // moved for this payment, so the reservation becomes recorded
      // spending — the same accounting settle used to do immediately.
      record.onSettleSuccess(record.reservationId);
      record.status = 'rejected';
      record.reason = 'payment already consumed';
      clearSettlement(record);
      return { ok: false, status: 'rejected', reason: record.reason, checkout: publicView(record) };
    }
    const body = outcome.body as Record<string, unknown>;
    // Any other provider rejection is definitive for this checkout:
    // release the reservation so no capacity stays held.
    record.onSettleFail(record.reservationId);
    record.status = 'rejected';
    record.reason = `provider rejected: ${String(body['error'] ?? body['reason'] ?? outcome.reason)}`;
    clearSettlement(record);
    return { ok: false, status: 'rejected', reason: record.reason, checkout: publicView(record) };
  }

  /**
   * Reconcile a checkout left `pending` or `unknown` after confirm by
   * reading its settlement hash on chain. Chain-confirmed finalizes
   * the reservation (recorded spending, hash + explorer attached —
   * never for a simulated settle); chain-refuted releases it and
   * rejects the checkout. Anything unresolved on chain (pending,
   * unavailable, unreadable, or a read that omits the fields needed
   * to match) leaves the checkout and its reservation unchanged: the
   * reservation expiry bounds how long it can hold capacity, and the
   * caller retries later. Finalizing is a no-op when the reservation
   * was already reclaimed by expiry; the checkout still reflects the
   * chain outcome.
   */
  async function reconcileCheckout(input: { checkoutId: string }): Promise<ReconcileResult> {
    prune();
    const record = checkouts.get(input.checkoutId);
    if (!record) return { ok: false, reason: 'unknown_checkout' };
    if (record.status !== 'pending' && record.status !== 'unknown') {
      return { ok: false, reason: 'checkout_not_reconcilable', status: record.status };
    }
    if (typeof record.settleTxHash !== 'string' || record.settleTxHash === '') {
      return { ok: false, reason: 'no_settle_attempt', status: record.status };
    }
    if (!opts.chain) return { ok: false, reason: 'no_chain_reader', status: record.status };
    let summary: Awaited<ReturnType<ChainVerifier['readTransfer']>>;
    try {
      summary = await opts.chain.readTransfer(record.settleTxHash);
    } catch {
      return { ok: false, reason: 'chain_read_unavailable', status: record.status };
    }
    if (summary.status === 'rejected' || summary.failed === true) {
      record.onSettleFail(record.reservationId);
      record.status = 'rejected';
      record.reason = 'transaction rejected on chain';
      clearSettlement(record);
      return { ok: false, status: 'rejected', reason: record.reason, checkout: publicView(record) };
    }
    if (summary.status !== 'finalized') {
      return { ok: false, reason: 'still_unresolved', status: record.status };
    }
    const mismatch =
      (summary.recipient !== undefined && summary.recipient !== record.payTo) ||
      (summary.amount !== undefined && String(summary.amount) !== record.amountMicroCcd) ||
      (summary.network !== undefined && summary.network !== record.network);
    if (mismatch) {
      record.onSettleFail(record.reservationId);
      record.status = 'rejected';
      record.reason = 'chain_mismatch';
      clearSettlement(record);
      return { ok: false, status: 'rejected', reason: record.reason, checkout: publicView(record) };
    }
    if (summary.recipient === undefined || summary.amount === undefined) {
      return { ok: false, reason: 'still_unresolved', status: record.status };
    }
    record.onSettleSuccess(record.reservationId);
    record.status = 'finalized';
    if (!record.settleSimulated) {
      record.transaction = record.settleTxHash;
      const explorer = explorerUrl(record.network, record.settleTxHash);
      if (explorer) record.explorerUrl = explorer;
    }
    return { ok: true, status: 'finalized', checkout: publicView(record) };
  }

  /**
   * Move one still-prepared checkout to cancelled and release its
   * reservation. The caller has already checked status + confirming.
   */
  function cancelPrepared(record: InternalCheckout): void {
    record.status = 'rejected';
    record.reason = 'cancelled';
    record.onSettleFail(record.reservationId);
  }

  function cancel(input: { checkoutId: string }): CancelResult {
    prune();
    const record = checkouts.get(input.checkoutId);
    if (!record) return { ok: false, reason: 'unknown_checkout' };
    if (record.status === 'expired') {
      return { ok: false, reason: 'checkout_expired' };
    }
    if (record.status !== 'prepared' || record.confirming) {
      return { ok: false, reason: 'checkout_already_confirmed' };
    }
    cancelPrepared(record);
    return { ok: true, status: 'rejected', reason: 'cancelled', checkout: publicView(record) };
  }

  function cancelPreparedForAgent(agentId: string, network: string): number {
    prune();
    let cancelled = 0;
    for (const record of checkouts.values()) {
      if (record.agentId !== agentId || record.network !== network) continue;
      if (record.status !== 'prepared' || record.confirming) continue;
      cancelPrepared(record);
      cancelled++;
    }
    return cancelled;
  }

  function get(checkoutId: string): CheckoutView | null {
    prune();
    const record = checkouts.get(checkoutId);
    return record ? publicView(record) : null;
  }

  function reservationIdForDigest(digest: string): string | undefined {
    prune();
    for (const c of checkouts.values()) {
      if (c.status === 'prepared' && c.digest === digest) return c.reservationId;
    }
    return undefined;
  }

  return { prepare, confirm, cancel, cancelPreparedForAgent, get, reservationIdForDigest, reconcileCheckout };
}
