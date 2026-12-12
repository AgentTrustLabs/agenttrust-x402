/**
 * Parent-side client for the embedded wallet context.
 *
 * The parent page embeds the wallet context (an iframe document served by
 * the local signing-page service) and asks it to sign a transaction. The
 * client never holds a key: it sends the unsigned transaction JSON and
 * receives only the signed transaction JSON back.
 *
 * Flow:
 *   parentClient.signTransaction(txJson)
 *     → validate the transaction locally first (same validation order as
 *       the local sender signer: identity, energy, nonce, expiry,
 *       sponsor, empty signature slots — nothing is posted for a
 *       transaction that would be refused)
 *     → postMessage a single-use request to the context origin
 *     → the context shows the approval page and signs ONLY after an
 *       explicit user decision
 *     → the signed transaction comes back on the same single-use request
 *
 * Protections, all enforced here (the context enforces them again on its
 * side — neither side trusts the other):
 *   - explicit approval: the request carries `requireApproval: true` and
 *     a response with `approved: false` is a refusal, never a signature.
 *   - origin validation: responses from any origin other than the
 *     configured context origin are ignored.
 *   - replay protection: every request carries a fresh random nonce and
 *     request id; a pending request is consumed on the first matching
 *     response and never answered twice.
 *   - timeout: a request that is not answered within `requestTimeoutMs`
 *     expires and can never be answered late.
 *   - session isolation: every request carries the caller's session id;
 *     a response for another session is refused.
 *
 * No key material ever appears in a request, a response, a log line, or
 * an error string. The only payloads are the (public) transaction JSON
 * and the signed transaction JSON.
 *
 * Transport is injected: the caller supplies `postMessage` (in a browser,
 * `iframe.contentWindow.postMessage`) and feeds incoming messages to
 * `handleMessage`. This module has no DOM dependency, so it is testable
 * without a browser.
 */

import { randomBytes } from 'node:crypto';
import {
  validateSenderTransaction,
  type LocalSenderSigningOptions,
} from '../x402/localSenderSigning.js';

export const EMBEDDED_WALLET_REQUEST_TYPE = 'embedded-wallet/sign-transaction/request';
export const EMBEDDED_WALLET_RESPONSE_TYPE = 'embedded-wallet/sign-transaction/response';
export const EMBEDDED_WALLET_APPROVAL_REQUIRED_TYPE = 'embedded-wallet/sign-transaction/approval-required';
export const EMBEDDED_WALLET_DECISION_TYPE = 'embedded-wallet/sign-transaction/decision';

/** Default signing-request lifetime (ms). */
export const DEFAULT_SIGNING_REQUEST_TIMEOUT_MS = 120_000;

export interface EmbeddedWalletSignRequest {
  type: typeof EMBEDDED_WALLET_REQUEST_TYPE;
  requestId: string;
  sessionId: string;
  /** Single-use challenge. The response must echo it exactly. */
  nonce: string;
  /** The unsigned V1 sponsored transaction JSON. Public data only. */
  txJson: Record<string, unknown>;
  /** The context must obtain an explicit user decision before signing. */
  requireApproval: true;
}

export interface EmbeddedWalletSignResponse {
  type: typeof EMBEDDED_WALLET_RESPONSE_TYPE;
  requestId: string;
  sessionId: string;
  /** Must equal the request nonce. */
  nonce: string;
  approved: boolean;
  /** Present only when approved. Sponsor slot stays empty. */
  signedTransaction?: Record<string, unknown>;
  /** Hex signing digest, present only when approved. */
  digest?: string;
  /** SDK-recomputed total energy (NRG), present only when approved. */
  energy?: number;
  /** Refusal reason when approved is false. Never contains key material. */
  reason?: string;
}

/** Decision intent posted by the approval frame after the human click. */
export interface EmbeddedWalletDecisionIntent {
  type: typeof EMBEDDED_WALLET_DECISION_TYPE;
  requestId: string;
  sessionId: string;
  nonce: string;
  decision: 'approve' | 'reject';
  approvalToken: string;
  requestHash: string;
  origin: string;
}

export type EmbeddedWalletSignResult =
  | {
      ok: true;
      signedTransaction: Record<string, unknown>;
      digest: string;
      energy: bigint;
      requestId: string;
    }
  | { ok: false; reason: string };

export interface ParentClientOptions {
  /** The exact origin the wallet context is served from (no wildcard). */
  expectedOrigin: string;
  /** The caller's session id. Bound into every request and response. */
  sessionId: string;
  /** Transport: post a message to the context frame. */
  postMessage: (message: EmbeddedWalletSignRequest, targetOrigin: string) => void;
  /**
   * Submit a human decision intent to the decision endpoint with the
   * caller's authenticated owner session. Required for approval: a
   * decision intent with no submitter fails closed, because the frame
   * holds the token but never the session credential.
   */
  submitDecision?: (intent: EmbeddedWalletDecisionIntent) => Promise<EmbeddedWalletSignResponse>;
  /** Clock in milliseconds. Defaults to `Date.now`. Injected for tests. */
  now?: () => number;
  /** Signing-request lifetime (ms). Defaults to 120_000. */
  requestTimeoutMs?: number;
  /** Timer factory. Defaults to the global `setTimeout`. Injected for tests. */
  setTimer?: (fn: () => void, ms: number) => { unref?: () => void };
  /** Timer clearer. Defaults to the global `clearTimeout`. */
  clearTimer?: (t: unknown) => void;
}

export interface ParentClient {
  /** Sign a V1 sponsored transaction via the embedded wallet context. */
  signTransaction(
    txJson: unknown,
    opts: Pick<LocalSenderSigningOptions, 'expectedSender' | 'maxTotalEnergy'>,
  ): Promise<EmbeddedWalletSignResult>;
  /** Feed an incoming `message` event. Returns true when it was consumed. */
  handleMessage(event: { origin: string; data: unknown }): boolean;
  /** Pending (unanswered, unexpired) request count. */
  pendingCount(): number;
  /** Expire every pending request immediately. */
  dispose(): void;
}

interface PendingRequest {
  nonce: string;
  sessionId: string;
  deadline: number;
  timer: unknown;
  resolve: (r: EmbeddedWalletSignResult) => void;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Create a parent-side client bound to one context origin and one session.
 * The client refuses to post a transaction that fails local validation,
 * so a malformed or refused transaction never reaches the context.
 */
export function createParentClient(opts: ParentClientOptions): ParentClient {
  const now = opts.now ?? Date.now;
  const requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_SIGNING_REQUEST_TIMEOUT_MS;
  const setTimer = opts.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((t: unknown) => clearTimeout(t as never));
  const pending = new Map<string, PendingRequest>();

  function consume(requestId: string): PendingRequest | undefined {
    const entry = pending.get(requestId);
    if (!entry) return undefined;
    pending.delete(requestId);
    clearTimer(entry.timer);
    return entry;
  }

  function fail(requestId: string, reason: string): void {
    const entry = consume(requestId);
    if (entry) entry.resolve({ ok: false, reason });
  }

  async function signTransaction(
    txJson: unknown,
    signOpts: Pick<LocalSenderSigningOptions, 'expectedSender' | 'maxTotalEnergy'>,
  ): Promise<EmbeddedWalletSignResult> {
    // Validate BEFORE posting: same checks, same order as the local sender
    // signer. A refused transaction produces no message and no signature.
    const invalid = validateSenderTransaction(txJson, {
      expectedSender: signOpts.expectedSender,
      maxTotalEnergy: signOpts.maxTotalEnergy,
      now,
    });
    if (invalid !== null) return { ok: false, reason: `invalid_transaction: ${invalid}` };

    const requestId = randomBytes(16).toString('hex');
    const nonce = randomBytes(16).toString('hex');
    const message: EmbeddedWalletSignRequest = {
      type: EMBEDDED_WALLET_REQUEST_TYPE,
      requestId,
      sessionId: opts.sessionId,
      nonce,
      txJson: txJson as Record<string, unknown>,
      requireApproval: true,
    };
    const result = await new Promise<EmbeddedWalletSignResult>((resolve) => {
      const deadline = now() + requestTimeoutMs;
      const timer = setTimer(() => {
        const entry = pending.get(requestId);
        if (!entry) return;
        pending.delete(requestId);
        entry.resolve({ ok: false, reason: 'signing_request_expired' });
      }, requestTimeoutMs);
      pending.set(requestId, { nonce, sessionId: opts.sessionId, deadline, timer, resolve });
      opts.postMessage(message, opts.expectedOrigin);
    });
    return result;
  }

  function handleMessage(event: { origin: string; data: unknown }): boolean {
    // Origin validation first: anything from another origin is ignored.
    if (event.origin !== opts.expectedOrigin) return false;
    const data = event.data;
    if (!isPlainObject(data)) return false;
    if (data['type'] === EMBEDDED_WALLET_DECISION_TYPE) {
      return handleDecisionIntent(data);
    }
    if (data['type'] !== EMBEDDED_WALLET_RESPONSE_TYPE) return false;
    const requestId = data['requestId'];
    if (typeof requestId !== 'string') return false;
    const entry = pending.get(requestId);
    if (!entry) return false; // unknown or already-consumed request: replay
    if (data['sessionId'] !== entry.sessionId) {
      fail(requestId, 'session_mismatch');
      return true;
    }
    if (data['nonce'] !== entry.nonce) {
      fail(requestId, 'nonce_mismatch');
      return true;
    }
    if (now() > entry.deadline) {
      fail(requestId, 'signing_request_expired');
      return true;
    }
    if (data['approved'] !== true) {
      const reason = typeof data['reason'] === 'string' && data['reason'].length > 0
        ? data['reason']
        : 'user_rejected';
      fail(requestId, reason);
      return true;
    }
    const signedTransaction = data['signedTransaction'];
    const digest = data['digest'];
    const energy = data['energy'];
    if (!isPlainObject(signedTransaction) || typeof digest !== 'string' || typeof energy !== 'number') {
      fail(requestId, 'malformed_response');
      return true;
    }
    const resolved = consume(requestId);
    if (resolved) {
      resolved.resolve({
        ok: true,
        signedTransaction,
        digest,
        energy: BigInt(energy),
        requestId,
      });
    }
    return true;
  }

  function handleDecisionIntent(data: Record<string, unknown>): boolean {
    const requestId = data['requestId'];
    if (typeof requestId !== 'string') return false;
    const entry = pending.get(requestId);
    if (!entry) return false;
    if (data['sessionId'] !== entry.sessionId) { fail(requestId, 'session_mismatch'); return true; }
    if (data['nonce'] !== entry.nonce) { fail(requestId, 'nonce_mismatch'); return true; }
    if (now() > entry.deadline) { fail(requestId, 'signing_request_expired'); return true; }
    const decision = data['decision'];
    const approvalToken = data['approvalToken'];
    const requestHash = data['requestHash'];
    const origin = data['origin'];
    if (
      (decision !== 'approve' && decision !== 'reject') ||
      typeof approvalToken !== 'string' || typeof requestHash !== 'string' ||
      typeof origin !== 'string' || !opts.submitDecision
    ) {
      fail(requestId, 'decision_unavailable');
      return true;
    }
    const intent: EmbeddedWalletDecisionIntent = {
      type: EMBEDDED_WALLET_DECISION_TYPE,
      requestId,
      sessionId: entry.sessionId,
      nonce: entry.nonce,
      decision,
      approvalToken,
      requestHash,
      origin,
    };
    opts.submitDecision(intent).then(
      (response) => {
        handleMessage({ origin: opts.expectedOrigin, data: response });
      },
      () => fail(requestId, 'decision_failed'),
    );
    return true;
  }

  return {
    signTransaction,
    handleMessage,
    pendingCount: () => pending.size,
    dispose: () => {
      for (const requestId of [...pending.keys()]) fail(requestId, 'signing_request_expired');
    },
  };
}
