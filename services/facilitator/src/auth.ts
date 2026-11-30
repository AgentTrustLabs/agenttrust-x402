/**
 * Operator authentication for state-changing endpoints.
 *
 * `/reconcile` can move money-adjacent state, so it is operator-only: a bearer token supplied
 * via configuration as a **SHA-256 digest**, never the token itself. Comparing digests means
 * the process never holds the plaintext, and a config leak does not directly yield a usable
 * credential.
 *
 * Also supported: an expiry, so a credential can be time-boxed for a maintenance window.
 *
 * What is NOT supported, deliberately: no default token, no "if unset, allow", no fallback to
 * an empty string, no query-string token (those end up in logs).
 */

import { createHash, timingSafeEqual } from 'node:crypto';

export interface OperatorAuthConfig {
  /** SHA-256 hex digest of the accepted token. */
  tokenSha256: string;
  /** Optional absolute expiry, epoch ms. */
  expiresAt: number | null;
  /**
   * SHA-256 hex digest of the previous token, accepted only inside its
   * rotation window (see `previousExpiresAt`). Lets a credential be
   * replaced without dropping callers that still hold the old one, for a
   * bounded time. Never the token itself.
   */
  previousTokenSha256?: string | null;
  /**
   * Absolute expiry of the previous-token window, epoch ms. Required
   * whenever `previousTokenSha256` is set: a previous token without a
   * bound would stay accepted without limit. Once `now >= previousExpiresAt`
   * the previous token is rejected exactly like a wrong token, except a
   * digest match past the window reports `expired` so the operator can
   * tell a stale credential from a wrong one.
   *
   * Rollback semantics: rolling back means restoring the old token as the
   * current token (`tokenSha256`) and clearing the previous slot (or
   * letting its window lapse). After a rollback the old token is accepted
   * as current and the newer token is rejected.
   */
  previousExpiresAt?: number | null;
}

export type AuthFailure =
  | { ok: false; code: 'missing' }
  | { ok: false; code: 'malformed' }
  | { ok: false; code: 'invalid' }
  | { ok: false; code: 'expired' }
  | { ok: false; code: 'not_configured' };

export type AuthResult = { ok: true } | AuthFailure;

const TOKEN_RE = /^[A-Za-z0-9._~+/=-]{16,512}$/;

export class OperatorAuth {
  private readonly expected: Buffer;
  private readonly expiresAt: number | null;
  private readonly previous: Buffer | null;
  private readonly previousExpiresAt: number | null;
  private readonly now: () => number;

  constructor(config: OperatorAuthConfig, opts: { now?: () => number } = {}) {
    if (!/^[0-9a-f]{64}$/i.test(config.tokenSha256)) {
      throw new Error('operator token digest must be a 64-character hex SHA-256');
    }
    this.expected = Buffer.from(config.tokenSha256.toLowerCase(), 'hex');
    this.expiresAt = config.expiresAt;
    if (config.previousTokenSha256 !== undefined && config.previousTokenSha256 !== null) {
      if (!/^[0-9a-f]{64}$/i.test(config.previousTokenSha256)) {
        throw new Error('previous operator token digest must be a 64-character hex SHA-256');
      }
      if (config.previousExpiresAt === undefined || config.previousExpiresAt === null) {
        throw new Error('a previous operator token requires an expiry — an unbounded previous token is not accepted');
      }
      if (!Number.isFinite(config.previousExpiresAt) || config.previousExpiresAt <= 0) {
        throw new Error('previous operator token expiry must be an epoch timestamp in ms');
      }
      if (config.previousTokenSha256.toLowerCase() === config.tokenSha256.toLowerCase()) {
        throw new Error('previous operator token digest must differ from the current token digest');
      }
      this.previous = Buffer.from(config.previousTokenSha256.toLowerCase(), 'hex');
      this.previousExpiresAt = config.previousExpiresAt;
    } else {
      if (config.previousExpiresAt !== undefined && config.previousExpiresAt !== null) {
        throw new Error('a previous operator token expiry without a previous token digest is not accepted');
      }
      this.previous = null;
      this.previousExpiresAt = null;
    }
    this.now = opts.now ?? (() => Date.now());
  }

  /**
   * Whether the previous-token window is currently open: a previous
   * token is configured and its expiry is still in the future. Readiness
   * reporting only — no secret material, only a boolean.
   */
  rotationWindowActive(): boolean {
    return this.previous !== null && this.previousExpiresAt !== null && this.now() < this.previousExpiresAt;
  }

  /**
   * Validate an `Authorization: Bearer <token>` header.
   *
   * Every failure mode is distinct so the caller can log the *reason* without ever logging the
   * credential.
   */
  check(headerValue: string | undefined | null): AuthResult {
    if (!headerValue) return { ok: false, code: 'missing' };

    const m = /^Bearer[ \t]+(.+)$/i.exec(headerValue.trim());
    if (!m) return { ok: false, code: 'malformed' };

    const token = m[1]!.trim();
    if (!TOKEN_RE.test(token)) return { ok: false, code: 'malformed' };

    const got = createHash('sha256').update(token).digest();
    if (got.length !== this.expected.length) return { ok: false, code: 'invalid' };
    // Constant-time compare: a timing oracle on a 256-bit digest is not a practical attack,
    // but this costs nothing and removes the question.
    //
    // Each credential carries its own expiry: the current token's expiry
    // applies only to a current-token match, and the previous token's
    // window only to a previous-token match, so an expired current token
    // never blocks a still-valid previous token (and vice versa).
    if (timingSafeEqual(got, this.expected)) {
      return this.expiresAt !== null && this.now() >= this.expiresAt
        ? { ok: false, code: 'expired' }
        : { ok: true };
    }
    // Previous token: accepted only while its window is open. A digest
    // match past the window is `expired` (stale credential), not
    // `invalid`, so the operator can tell the two apart; anything else
    // is `invalid`.
    if (this.previous !== null && got.length === this.previous.length && timingSafeEqual(got, this.previous)) {
      return this.previousExpiresAt !== null && this.now() < this.previousExpiresAt
        ? { ok: true }
        : { ok: false, code: 'expired' };
    }
    return { ok: false, code: 'invalid' };
  }
}

/** Build from config, failing closed when reconcile is enabled without a credential. */
export function buildOperatorAuth(config: {
  reconcileEnabled: boolean;
  tokenSha256?: string | undefined;
  expiresAt?: number | null | undefined;
}, opts: { now?: () => number } = {}): OperatorAuth | null {
  if (!config.reconcileEnabled) return null;
  if (!config.tokenSha256) {
    throw new Error(
      'FACILITATOR_RECONCILE_ENABLED=1 requires FACILITATOR_OPERATOR_TOKEN_SHA256; ' +
        'refusing to expose an unauthenticated state-changing endpoint',
    );
  }
  return new OperatorAuth({ tokenSha256: config.tokenSha256, expiresAt: config.expiresAt ?? null }, opts);
}

/** Hash a token so an operator can generate the configured digest without editing code. */
export function hashOperatorToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Bearer gate for POST /settle and POST /verify (security hardening, d52042c4).
 *
 * Design note — residual question, stated explicitly rather than solved
 * silently: the x402 protocol defines NO caller credential for the
 * facilitator. The payment itself is authorized by the sender's
 * signature (verified against the on-chain key by the SDK in real mode)
 * plus a consumed Owner authorization certificate — that authorization
 * is unchanged by this gate. What this gate adds is a network-boundary
 * credential for the HTTP surface: a shared-secret bearer token, held
 * as a SHA-256 digest exactly like the /reconcile operator token, so a
 * process that merely reaches the socket cannot trigger settlements or
 * use /verify as an oracle. Legitimate callers (the gateway, the x402
 * resource server) present it as `Authorization: Bearer <token>`; the
 * HTTP client (`src/payments/x402Sdk.ts` `createHttpFacilitator`) already
 * accepts arbitrary headers via `opts.headers`, so no client change was
 * needed. A deployment that moves the facilitator behind a reverse
 * proxy with its own authentication may find this gate redundant — that
 * is an operator decision to record, not a reason to leave the direct
 * socket unauthenticated.
 *
 * Enforcement:
 *   - real mode: a token digest is REQUIRED. An unset token is a
 *     startup error (fail-closed); there is no unauthenticated real
 *     facilitator.
 *   - mock mode: the token is optional. Unset means no bearer gate —
 *     mock mode is test-only, loopback-only, and cannot sign — but a
 *     configured token is enforced the same way, so tests can exercise
 *     the gate.
 *   - rotation: `previousTokenSha256` plus `previousExpiresAt` accept
 *     the token being replaced, only while `now < previousExpiresAt`.
 *     A previous digest without an expiry is a startup error — an
 *     unbounded previous token would defeat the rotation bound — as is
 *     an expiry without a digest, a malformed digest, or a previous
 *     digest equal to the current one. Past the window the previous
 *     token is rejected; see `OperatorAuth` for the rollback semantics
 *     (restore the old token as current, clear the previous slot).
 */
export function buildSettleAuth(config: {
  mode: 'mock' | 'real';
  tokenSha256?: string | undefined;
  previousTokenSha256?: string | undefined;
  previousExpiresAt?: number | null | undefined;
}, opts: { now?: () => number } = {}): OperatorAuth | null {
  // The previous-token pair is validated even when no gate is built
  // (mock mode, unset token): a malformed rotation configuration is a
  // startup error in every mode, never silently ignored. The same rules
  // are enforced again by `OperatorAuth` for direct callers.
  const prev = config.previousTokenSha256 ?? null;
  const prevExp = config.previousExpiresAt ?? null;
  if (prev !== null) {
    if (!/^[0-9a-f]{64}$/i.test(prev)) {
      throw new Error('previous settle token digest must be a 64-character hex SHA-256 (FACILITATOR_SETTLE_TOKEN_PREVIOUS_SHA256)');
    }
    if (prevExp === null) {
      throw new Error('FACILITATOR_SETTLE_TOKEN_PREVIOUS_SHA256 requires FACILITATOR_SETTLE_TOKEN_PREVIOUS_EXPIRES_AT — an unbounded previous token is not accepted');
    }
    if (!Number.isFinite(prevExp) || prevExp <= 0) {
      throw new Error('FACILITATOR_SETTLE_TOKEN_PREVIOUS_EXPIRES_AT must be an epoch timestamp in ms');
    }
    if (config.tokenSha256 !== undefined && prev.toLowerCase() === config.tokenSha256.toLowerCase()) {
      throw new Error('previous settle token digest must differ from the current token digest');
    }
  } else if (prevExp !== null) {
    throw new Error('FACILITATOR_SETTLE_TOKEN_PREVIOUS_EXPIRES_AT without FACILITATOR_SETTLE_TOKEN_PREVIOUS_SHA256 is not accepted');
  }
  if (!config.tokenSha256) {
    if (config.mode === 'real') {
      throw new Error(
        'real mode requires FACILITATOR_SETTLE_TOKEN_SHA256 — ' +
          'POST /settle and POST /verify must not be exposed without a bearer token; ' +
          'configure the SHA-256 digest of the shared secret (see hashOperatorToken)',
      );
    }
    return null;
  }
  return new OperatorAuth(
    {
      tokenSha256: config.tokenSha256,
      expiresAt: null,
      ...(prev !== null ? { previousTokenSha256: prev } : {}),
      ...(prevExp !== null ? { previousExpiresAt: prevExp } : {}),
    },
    opts,
  );
}
