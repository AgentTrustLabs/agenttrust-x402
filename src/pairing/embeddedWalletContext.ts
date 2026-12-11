/**
 * Embedded wallet context — the iframe side of the parent/context bridge.
 *
 * Runs server-side, next to the vault: the iframe document served by the
 * signing-page service is a thin UI over this context (it forwards the
 * parent's postMessage as a same-origin fetch, renders the approval page,
 * and posts the context's answer back to the parent origin). No key
 * material ever reaches the iframe document or the parent window.
 *
 * Flow:
 *   1. `handleRequest` — validates the incoming request (origin
 *      allow-list, session binding, single-use nonce, expiry, transaction
 *      validation in the same order as the local sender signer). A valid
 *      request becomes a pending approval and mints a single-use
 *      approval token bound to a canonical hash of the exact request.
 *      The token is returned to the CALLER (the same-origin approval
 *      page) and is revealed to the parent only after the human clicks
 *      a decision there, so the parent cannot approve its own request
 *      before that click.
 *   2. `decideApproval` — consumes the token for an explicit user
 *      decision presented with the request hash and a verified owner
 *      approver (resolved server-side from a live session by the HTTP
 *      layer; body claims never reach this context as identity).
 *      `reject` ends the request with no signature.
 *      `approve` re-validates the transaction, recomputes the digest and
 *      total energy with the same SDK calls the local sender signer uses,
 *      and signs the digest through the injected signer port (the agent
 *      wallet manager's `signDigest` boundary, with its wallet/agent/
 *      owner/network, status, permission-gate, custody-state, and
 *      signing-binding checks). Only the signed transaction JSON leaves.
 *
 * Protections (mirroring the parent client — neither side trusts the
 * other):
 *   - explicit approval: no request is ever signed without a consumed
 *     approval token and an `approve` decision. There is no auto-sign.
 *   - origin validation: requests from origins outside the allow-list
 *     are refused.
 *   - replay protection: a nonce is accepted once; a second request
 *     with the same nonce is refused.
 *   - timeout: a request (and its approval token) expires
 *     `requestTimeoutMs` after receipt; a late decision is refused.
 *   - session isolation: the context is bound to one session id and one
 *     wallet at creation; a request or decision for another session or
 *     wallet is refused.
 */

import { AccountTransactionV1, Transaction } from '@concordium/web-sdk';
import { createHash, timingSafeEqual } from 'node:crypto';
import { randomHex } from './hdDerivation.js';
import {
  validateSenderTransaction,
  SIMPLE_TRANSFER_BASE_COST,
  DEFAULT_MAX_TOTAL_ENERGY,
} from '../x402/localSenderSigning.js';
import type { AgenticWalletManager } from './agenticWallet.js';
import { authorizeSigning } from './signingBoundary.js';
import {
  EMBEDDED_WALLET_APPROVAL_REQUIRED_TYPE,
  EMBEDDED_WALLET_RESPONSE_TYPE,
  DEFAULT_SIGNING_REQUEST_TIMEOUT_MS,
  type EmbeddedWalletSignResponse,
} from './embeddedWalletClient.js';

export interface ContextSignerPort {
  /** Sign one digest. Mirrors the manager `signDigest` result shape. */
  signDigest(args: {
    digest: Uint8Array;
    /** The validated transfer transaction the digest was recomputed from. */
    transaction: unknown;
    params: { recipient: string; amountMicroCcd: string; context?: string };
    /**
     * Reservation already made for this payment (a prepared checkout
     * reserves capacity before signing). Passed to the manager so the
     * signing-time capacity re-check does not count this payment's own
     * capacity twice. Absent when the signer is called without a prior
     * reservation (direct parent-client signing).
     */
    reservationId?: string;
  }): { ok: true; signature: { 0: { 0: string } }; publicKeyHex: string } | { ok: false; reason: string };
}

/** Adapt an `AgenticWalletManager` to the context signer port (binding checks included). */
export function managerSignerPort(
  manager: AgenticWalletManager,
  identity: { walletId: string; agentId: string; ownerWalletAddress: string; network: string },
): ContextSignerPort {
  return {
    signDigest(args) {
      return manager.signDigest({
        walletId: identity.walletId,
        agentId: identity.agentId,
        ownerWalletAddress: identity.ownerWalletAddress,
        network: identity.network,
        digest: args.digest,
        transaction: args.transaction,
        ...(args.reservationId ? { reservationId: args.reservationId } : {}),
        params: args.params,
      });
    },
  };
}

export interface EmbeddedWalletContextOptions {
  /** Origins allowed to ask this context to sign. Exact strings, no wildcard. */
  allowedOrigins: string[];
  /** The session this context is bound to. */
  sessionId: string;
  /** The wallet this context may sign for. */
  walletId: string;
  /** Expected sender address (the wallet's on-chain account). */
  expectedSender: string;
  /** Policy engine for the approve path. Absent = every approve refuses with `policy_unavailable`. */
  policy?: unknown;
  /** Agent id of the wallet (for the policy decision). */
  agentId?: string;
  /** Owner account of the wallet (for the policy decision — never the request body). */
  ownerWalletAddress?: string;
  /**
   * Pairing signer account for this context's pairing. The verified
   * approver may be the wallet owner or this signer (the account whose
   * ownership signature created the pairing); the two roles are kept
   * distinct and neither is ever taken from a request body.
   */
  pairingSignerAddress?: string;
  /** Network the wallet lives on (for the policy decision). */
  network?: string;
  /** Digest signer (the manager boundary). */
  signer: ContextSignerPort;
  /** Clock in milliseconds. Defaults to `Date.now`. Injected for tests. */
  now?: () => number;
  /** Request/approval-token lifetime (ms). Defaults to 120_000. */
  requestTimeoutMs?: number;
  /** Cap on the SDK-recomputed total energy (NRG). Defaults to 100_000. */
  maxTotalEnergy?: bigint;
  /**
   * Resolve the capacity reservation for a prepared checkout by its
   * signing digest, when one exists. The context passes the resolved
   * reservation id to the signer so the signing-time capacity re-check
   * does not count the payment's own reserved capacity twice. When no
   * reservation resolves (direct signing, no prepared checkout), the
   * signer is called without one and the full capacity check applies.
   */
  resolveReservationId?: (digestHex: string) => string | undefined;
}

export interface SigningRequestSummary {
  sender: string;
  recipient: string;
  amountMicroCcd: string;
  sponsor: string;
  expiry: number;
  /** SDK-recomputed total energy (NRG) of the unsigned transaction. */
  energy: number;
}

export type HandleRequestResult =
  | {
      ok: true;
      approvalRequired: true;
      requestId: string;
      sessionId: string;
      nonce: string;
      /** Single-use approval token. Same-origin page only until the human decision click. */
      approvalToken: string;
      /** Canonical hash binding action, requester, target, expiry, and nonce. */
      requestHash: string;
      /** Unix-milliseconds expiry of the pending request and its token. */
      expiresAt: number;
      summary: SigningRequestSummary;
    }
  | { ok: false; reason: string };

/** Verified approver identity, resolved from a live session server-side. */
export interface ApprovalApprover {
  walletAddress: string;
  agentId: string;
  network: string;
  pairingId: string;
  /** Public session id (never the session secret). */
  sessionId: string;
}

/** Secret-free record of one consumed decision. */
export interface ApprovalAuditRecord {
  requestId: string;
  requestHash: string;
  action: 'wallet.sign';
  decision: 'approve' | 'reject';
  approved: boolean;
  approverWalletAddress: string;
  approverSessionId: string;
  agentId: string;
  network: string;
  pairingId: string;
  walletId: string;
  sender: string;
  recipient: string;
  amountMicroCcd: string;
  nonce: string;
  origin: string;
  expiresAt: number;
  decidedAt: number;
}

export type DecideApprovalResult =
  | { ok: true; response: EmbeddedWalletSignResponse; approval: ApprovalAuditRecord }
  | { ok: false; reason: string };

interface PendingRequest {
  requestId: string;
  sessionId: string;
  nonce: string;
  origin: string;
  txJson: Record<string, unknown>;
  approvalToken: string;
  requestHash: string;
  expiresAt: number;
  summary: SigningRequestSummary;
  /** Claimed synchronously by the first decision; released only on a policy refusal. */
  state: 'pending' | 'deciding';
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
  return `{${entries.join(',')}}`;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function hashEquals(a: string, b: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(a) || !/^[0-9a-f]{64}$/i.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function energyToBigint(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    try {
      return BigInt(value);
    } catch {
      return null;
    }
  }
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

function txSummary(txJson: Record<string, unknown>): SigningRequestSummary | null {
  const header = txJson['header'];
  const payload = txJson['payload'];
  if (!isPlainObject(header) || !isPlainObject(payload)) return null;
  const sponsor = header['sponsor'];
  const sponsorAccount = isPlainObject(sponsor)
    ? (sponsor['account'] ?? sponsor['address'])
    : undefined;
  const energy = computeEnergy(txJson);
  if (energy === null) return null;
  return {
    sender: String(header['sender'] ?? ''),
    recipient: String(payload['toAddress'] ?? ''),
    amountMicroCcd: String(payload['amount'] ?? ''),
    sponsor: typeof sponsorAccount === 'string' ? sponsorAccount : '',
    expiry: typeof header['expiry'] === 'number' ? header['expiry'] : 0,
    energy: Number(energy),
  };
}

/** SDK-recomputed total energy of the unsigned transaction, or null. */
function computeEnergy(txJson: Record<string, unknown>): bigint | null {
  try {
    const signable = Transaction.signableFromJSON(txJson as never);
    return energyToBigint(Transaction.getEnergyCost(signable as never));
  } catch {
    return null;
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

export interface EmbeddedWalletContext {
  /** Validate an incoming signing request and mint its approval token. */
  handleRequest(req: {
    origin: string;
    requestId: string;
    sessionId: string;
    nonce: string;
    txJson: unknown;
  }): HandleRequestResult;
  /**
   * Consume an approval token with an explicit user decision. The
   * approver must be a verified session identity bound to this
   * context's agent, network, and pairing, and the presented hash must
   * equal the minted request hash; anything else fails closed without
   * consuming the token.
   */
  decideApproval(args: {
    approvalToken: string;
    decision: 'approve' | 'reject';
    requestHash: string;
    approver: ApprovalApprover;
    origin?: string;
  }): Promise<DecideApprovalResult>;
  /** Pending (undecided, unexpired) request count. */
  pendingCount(): number;
  /** Consumed-decision audit records, oldest first. Secret-free. */
  auditTrail(): ApprovalAuditRecord[];
}

export function createEmbeddedWalletContext(opts: EmbeddedWalletContextOptions): EmbeddedWalletContext {
  const now = opts.now ?? Date.now;
  const requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_SIGNING_REQUEST_TIMEOUT_MS;
  const maxTotalEnergy = opts.maxTotalEnergy ?? DEFAULT_MAX_TOTAL_ENERGY;
  const pending = new Map<string, PendingRequest>();
  const byToken = new Map<string, string>();
  const seenNonces = new Map<string, number>();
  const audit: ApprovalAuditRecord[] = [];

  function prune(): void {
    const t = now();
    for (const [nonce, expiresAt] of seenNonces) {
      if (expiresAt <= t) seenNonces.delete(nonce);
    }
    for (const [requestId, req] of pending) {
      if (req.expiresAt <= t) {
        pending.delete(requestId);
        byToken.delete(req.approvalToken);
      }
    }
  }

  function refuse(requestId: string, sessionId: string, nonce: string, reason: string): EmbeddedWalletSignResponse {
    return {
      type: EMBEDDED_WALLET_RESPONSE_TYPE,
      requestId,
      sessionId,
      nonce,
      approved: false,
      reason,
    };
  }

  function handleRequest(req: {
    origin: string;
    requestId: string;
    sessionId: string;
    nonce: string;
    txJson: unknown;
  }): HandleRequestResult {
    prune();
    // Origin validation.
    if (!opts.allowedOrigins.includes(req.origin)) {
      return { ok: false, reason: 'origin_not_allowed' };
    }
    // Session isolation: this context serves exactly one session.
    if (req.sessionId !== opts.sessionId) {
      return { ok: false, reason: 'session_mismatch' };
    }
    if (typeof req.requestId !== 'string' || req.requestId.length === 0) {
      return { ok: false, reason: 'invalid_request' };
    }
    if (typeof req.nonce !== 'string' || req.nonce.length === 0) {
      return { ok: false, reason: 'invalid_request' };
    }
    // Replay protection: a nonce is accepted once.
    if (seenNonces.has(req.nonce)) {
      return { ok: false, reason: 'nonce_replayed' };
    }
    seenNonces.set(req.nonce, now() + requestTimeoutMs);
    if (pending.has(req.requestId)) {
      return { ok: false, reason: 'request_already_pending' };
    }
    // Transaction validation BEFORE anything is stored or signed: same
    // checks, same order as the local sender signer.
    const invalid = validateSenderTransaction(req.txJson, {
      expectedSender: opts.expectedSender,
      maxTotalEnergy,
      now,
    });
    if (invalid !== null) {
      return { ok: false, reason: `invalid_transaction: ${invalid}` };
    }
    // The pending request is immutable from minting: a deep copy is
    // frozen so later mutation of the caller's object cannot change
    // what the human approves or what gets signed.
    const txJson = deepFreeze(
      JSON.parse(JSON.stringify(req.txJson)) as Record<string, unknown>,
    );
    const summary = txSummary(txJson);
    if (summary === null) {
      return { ok: false, reason: 'invalid_transaction: cannot summarize transaction' };
    }
    const digestHex = computeDigest(txJson);
    if (digestHex === null) {
      return { ok: false, reason: 'invalid_transaction: cannot compute signing digest' };
    }
    const expiresAt = now() + requestTimeoutMs;
    const requestHash = createHash('sha256').update(stableStringify({
      action: 'wallet.sign',
      agentId: opts.agentId ?? '',
      amountMicroCcd: summary.amountMicroCcd,
      digest: digestHex,
      expiry: summary.expiry,
      expiresAt,
      network: opts.network ?? '',
      nonce: req.nonce,
      origin: req.origin,
      ownerWalletAddress: opts.ownerWalletAddress ?? '',
      pairingId: req.sessionId,
      recipient: summary.recipient,
      requestId: req.requestId,
      sender: summary.sender,
      sponsor: summary.sponsor,
      walletId: opts.walletId,
    })).digest('hex');
    const approvalToken = randomHex(32);
    const entry: PendingRequest = {
      requestId: req.requestId,
      sessionId: req.sessionId,
      nonce: req.nonce,
      origin: req.origin,
      txJson,
      approvalToken,
      requestHash,
      expiresAt,
      summary,
      state: 'pending',
    };
    pending.set(req.requestId, entry);
    byToken.set(approvalToken, req.requestId);
    return {
      ok: true,
      approvalRequired: true,
      requestId: req.requestId,
      sessionId: req.sessionId,
      nonce: req.nonce,
      approvalToken,
      requestHash,
      expiresAt,
      summary,
    };
  }

  function approverMatches(approver: ApprovalApprover | undefined): boolean {
    if (!approver) return false;
    if (!opts.ownerWalletAddress || !opts.agentId || !opts.network) return false;
    if (approver.agentId !== opts.agentId) return false;
    if (approver.network !== opts.network) return false;
    if (approver.pairingId !== opts.sessionId) return false;
    // Requester and approver stay separated: the agent wallet account
    // that will sign can never be its own approver.
    if (approver.walletAddress === opts.expectedSender) return false;
    return approver.walletAddress === opts.ownerWalletAddress
      || (opts.pairingSignerAddress !== undefined
        && approver.walletAddress === opts.pairingSignerAddress);
  }

  async function decideApproval(args: {
    approvalToken: string;
    decision: 'approve' | 'reject';
    requestHash: string;
    approver: ApprovalApprover;
    origin?: string;
  }): Promise<DecideApprovalResult> {
    // Look the token up BEFORE pruning: an expired-but-still-present
    // request must report `signing_request_expired`, not "unknown token".
    const requestId = byToken.get(args.approvalToken);
    if (!requestId) {
      prune();
      return { ok: false, reason: 'unknown_approval_token' };
    }
    const entry = pending.get(requestId);
    if (!entry) {
      prune();
      return { ok: false, reason: 'unknown_approval_token' };
    }
    if (entry.state !== 'pending') {
      return { ok: false, reason: 'approval_in_progress' };
    }
    // Identity, binding, and origin checks run before the claim and do
    // not consume the token: a refused attempt leaves the legitimate
    // approver able to decide the same request.
    if (!approverMatches(args.approver)) {
      return { ok: false, reason: 'approver_mismatch' };
    }
    if (typeof args.requestHash !== 'string' || !hashEquals(args.requestHash, entry.requestHash)) {
      return { ok: false, reason: 'request_hash_mismatch' };
    }
    if (args.origin !== undefined && args.origin !== entry.origin) {
      return { ok: false, reason: 'origin_mismatch' };
    }
    if (now() > entry.expiresAt) {
      pending.delete(requestId);
      byToken.delete(args.approvalToken);
      return { ok: false, reason: 'signing_request_expired' };
    }
    // Atomic claim: synchronous, before any await, so a concurrent
    // decision on the same token can never also sign. The claim is
    // released only when the policy gate refuses, preserving the
    // retry-after-policy-fix behaviour; every other outcome consumes.
    entry.state = 'deciding';
    if (args.decision === 'approve') {
      const auth = await authorizeSigning({
        policy: opts.policy,
        request: {
          agentId: opts.agentId ?? '',
          owner: opts.ownerWalletAddress ?? '',
          action: 'wallet.sign',
          resource: opts.walletId,
          network: opts.network ?? '',
          amountMicroCcd: entry.summary.amountMicroCcd,
          recipient: entry.summary.recipient,
        },
      });
      if (!auth.ok) {
        entry.state = 'pending';
        if (auth.decisionId !== null && auth.error === 'policy_denied') {
          return { ok: false, reason: 'policy_denied' };
        }
        return { ok: false, reason: 'policy_unavailable' };
      }
      if (auth.decision.result === 'REQUIRE_APPROVAL') {
        // This path has no approval-token mechanism; a policy demanding
        // owner approval cannot be satisfied here, so it fails closed.
        entry.state = 'pending';
        return { ok: false, reason: 'approval_required' };
      }
    }
    // Single-use + expiry, decided together at consumption.
    pending.delete(requestId);
    byToken.delete(args.approvalToken);
    if (now() > entry.expiresAt) {
      return { ok: false, reason: 'signing_request_expired' };
    }
    const record = (approved: boolean): ApprovalAuditRecord => ({
      requestId: entry.requestId,
      requestHash: entry.requestHash,
      action: 'wallet.sign',
      decision: args.decision,
      approved,
      approverWalletAddress: args.approver.walletAddress,
      approverSessionId: args.approver.sessionId,
      agentId: opts.agentId ?? '',
      network: opts.network ?? '',
      pairingId: entry.sessionId,
      walletId: opts.walletId,
      sender: entry.summary.sender,
      recipient: entry.summary.recipient,
      amountMicroCcd: entry.summary.amountMicroCcd,
      nonce: entry.nonce,
      origin: entry.origin,
      expiresAt: entry.expiresAt,
      decidedAt: now(),
    });
    if (args.decision === 'reject') {
      const approval = record(false);
      audit.push(approval);
      return {
        ok: true,
        response: refuse(entry.requestId, entry.sessionId, entry.nonce, 'user_rejected'),
        approval,
      };
    }
    // Re-validate at decision time: the transaction must still be valid.
    const invalid = validateSenderTransaction(entry.txJson, {
      expectedSender: opts.expectedSender,
      maxTotalEnergy,
      now,
    });
    if (invalid !== null) {
      const approval = record(false);
      audit.push(approval);
      return {
        ok: true,
        response: refuse(entry.requestId, entry.sessionId, entry.nonce, `invalid_transaction: ${invalid}`),
        approval,
      };
    }
    const digestHex = computeDigest(entry.txJson);
    const energy = computeEnergy(entry.txJson);
    if (digestHex === null || energy === null) {
      const approval = record(false);
      audit.push(approval);
      return {
        ok: true,
        response: refuse(entry.requestId, entry.sessionId, entry.nonce, 'invalid_transaction: cannot compute signing digest'),
        approval,
      };
    }
    if (energy <= 0n || energy > maxTotalEnergy) {
      const approval = record(false);
      audit.push(approval);
      return {
        ok: true,
        response: refuse(entry.requestId, entry.sessionId, entry.nonce, 'invalid_transaction: recomputed energy out of range'),
        approval,
      };
    }
    // Sign the digest through the manager boundary (binding, permission,
    // custody, and signing-binding checks run there). The digest commits
    // to the pre-finalized transaction, exactly as the local sender
    // signer computes it. When this digest belongs to a prepared
    // checkout, its reservation id is passed so the signing-time
    // capacity re-check excludes the capacity that checkout already
    // reserved — without it, a daily/period limit below twice the
    // amount would make every prepared checkout unsignable.
    const reservationId = opts.resolveReservationId?.(digestHex);
    let signed: ReturnType<ContextSignerPort['signDigest']>;
    try {
      signed = opts.signer.signDigest({
        digest: Uint8Array.from(Buffer.from(digestHex, 'hex')),
        transaction: entry.txJson,
        params: {
          recipient: entry.summary.recipient,
          amountMicroCcd: entry.summary.amountMicroCcd,
          context: 'embedded-wallet',
        },
        ...(reservationId ? { reservationId } : {}),
      });
    } catch (e) {
      const approval = record(false);
      audit.push(approval);
      return {
        ok: true,
        response: refuse(entry.requestId, entry.sessionId, entry.nonce, `signing_failed: ${(e as Error)?.message ?? e}`),
        approval,
      };
    }
    if (!signed.ok) {
      const approval = record(false);
      audit.push(approval);
      return {
        ok: true,
        response: refuse(entry.requestId, entry.sessionId, entry.nonce, signed.reason),
        approval,
      };
    }
    const signedTransaction: Record<string, unknown> = {
      ...entry.txJson,
      signatures: { sender: signed.signature, sponsor: {} },
    };
    const approval = record(true);
    audit.push(approval);
    return {
      ok: true,
      response: {
        type: EMBEDDED_WALLET_RESPONSE_TYPE,
        requestId: entry.requestId,
        sessionId: entry.sessionId,
        nonce: entry.nonce,
        approved: true,
        signedTransaction,
        digest: digestHex,
        energy: Number(energy),
      },
      approval,
    };
  }

  return {
    handleRequest,
    decideApproval,
    pendingCount: () => {
      prune();
      return pending.size;
    },
    auditTrail: () => audit.map((r) => ({ ...r })),
  };
}

export { EMBEDDED_WALLET_APPROVAL_REQUIRED_TYPE, SIMPLE_TRANSFER_BASE_COST };
