/**
 * Runtime service credentials.
 *
 * A runtime proves it may act for one agent with a bearer credential:
 *
 *     Authorization: Bearer <runtimeId>.<secret>
 *
 * - `runtimeId` is a public identifier (never a secret).
 * - `secret` is 32 random bytes, hex. Only its SHA-256 hash is ever stored;
 *   the raw secret is returned once at registration and is unrecoverable
 *   from the database afterwards (same rule as pairing sessions).
 * - Verification is constant-time against the stored hash, and the
 *   credential is bound to (runtimeId, agentId): a valid credential for
 *   runtime A can never be presented for agent B.
 *
 * This is host-agnostic: the credential travels in an HTTP header, so the
 * same contract works over loopback today and over TLS between hosts later.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** Parse `<runtimeId>.<secret>` from an Authorization header value. */
export function parseRuntimeBearer(header: string | undefined): { runtimeId: string; secret: string } | null {
  if (typeof header !== 'string') return null;
  const m = /^Bearer\s+([A-Za-z0-9_-]{8,64})\.([0-9a-f]{64})$/.exec(header.trim());
  if (!m) return null;
  return { runtimeId: m[1]!, secret: m[2]! };
}

export function hashRuntimeSecret(secretHex: string): string {
  return createHash('sha256').update(Buffer.from(secretHex, 'hex')).digest('hex');
}

/** Constant-time comparison of a presented secret against the stored hash. */
export function runtimeSecretMatches(secretHex: string, storedHashHex: string): boolean {
  const presented = Buffer.from(hashRuntimeSecret(secretHex), 'hex');
  let stored: Buffer;
  try {
    stored = Buffer.from(storedHashHex, 'hex');
  } catch {
    return false;
  }
  if (presented.length !== stored.length) return false;
  return timingSafeEqual(presented, stored);
}

/** Mint a runtime credential. Returns the raw secret ONCE plus the id and stored hash. */
export function mintRuntimeCredential(): { runtimeId: string; secret: string; secretHash: string } {
  const runtimeId = 'rt_' + randomBytes(8).toString('hex');
  const secret = randomBytes(32).toString('hex');
  return { runtimeId, secret, secretHash: hashRuntimeSecret(secret) };
}

export type RuntimeCredentialFailure = 'malformed_credential' | 'unknown_runtime' | 'credential_mismatch' | 'runtime_revoked';

/**
 * Per-credential failure limiter: after `maxFailures` failed attempts inside
 * `windowMs`, further attempts are refused with `rate_limited` until the
 * window passes. In-process state is fine here: it only throttles guesses;
 * authorization never depends on it.
 *
 * The key store itself is bounded (`maxKeys`): keys are derived from the
 * runtime id in the presented credential, which the caller chooses, so a
 * caller rotating ids must not turn the limiter into unbounded memory.
 * When the store is full of unexpired windows, expired entries are swept
 * (at most once per second, so a key-rotation flood cannot force a full
 * scan per request) and a still-full store refuses new keys. A live
 * window is never evicted to admit a new key: evicting an active counter
 * would hand back the guesses the limiter exists to refuse. The accepted
 * cost is that a key with no live window — including a legitimate runtime
 * returning after a success cleared its entry — is refused while the
 * store stays full, until the flood windows expire (at most `windowMs`).
 * Keys that already hold a window are unaffected.
 */
export class CredentialFailureLimiter {
  private readonly failures = new Map<string, { count: number; firstAt: number }>();
  private lastSweepAt = Number.NEGATIVE_INFINITY;
  constructor(
    private readonly maxFailures = 10,
    private readonly windowMs = 60_000,
    private readonly now: () => number = () => Date.now(),
    private readonly maxKeys = 4096,
  ) {}

  /** Number of keys currently tracked. Never exceeds `maxKeys`. */
  get size(): number {
    return this.failures.size;
  }

  /** Drop expired windows, throttled so floods cannot force rescans. */
  private sweepExpired(): void {
    const now = this.now();
    if (now - this.lastSweepAt < 1000) return;
    this.lastSweepAt = now;
    for (const [key, entry] of this.failures) {
      if (now - entry.firstAt > this.windowMs) this.failures.delete(key);
    }
  }

  /** True when this key is currently throttled. */
  isLimited(key: string): boolean {
    const entry = this.failures.get(key);
    if (!entry) {
      if (this.failures.size < this.maxKeys) return false;
      this.sweepExpired();
      // Store still full of live windows: refuse the new key rather
      // than grow past the cap or evict someone else's window.
      return this.failures.size >= this.maxKeys;
    }
    if (this.now() - entry.firstAt > this.windowMs) {
      this.failures.delete(key);
      return false;
    }
    return entry.count >= this.maxFailures;
  }

  recordFailure(key: string): void {
    const entry = this.failures.get(key);
    const now = this.now();
    if (!entry || now - entry.firstAt > this.windowMs) {
      if (!entry && this.failures.size >= this.maxKeys) {
        this.sweepExpired();
        if (this.failures.size >= this.maxKeys) return;
      }
      this.failures.set(key, { count: 1, firstAt: now });
      return;
    }
    entry.count += 1;
  }

  reset(key: string): void {
    this.failures.delete(key);
  }
}

/**
 * Per-key admitted-request limiter: after `maxRequests` admitted requests
 * inside `windowMs`, further requests are refused with `rate_limited`
 * until the window passes. Unlike CredentialFailureLimiter, every
 * admitted request counts — not just failures — so a caller cannot
 * hammer a paid endpoint with well-formed requests. In-process state
 * is fine here: it only throttles volume; authorization never depends
 * on it. Instantiate once per handler: a per-request instance would
 * never see a second request and could never trigger.
 *
 * The key store itself is bounded (`maxKeys`): a caller rotating keys
 * must not turn the limiter into unbounded memory. When the store is
 * full of unexpired windows, expired entries are swept (at most once
 * per second, so a key-rotation flood cannot force a full scan per
 * request) and a still-full store refuses new keys — fail closed for
 * volume, never evicting a live window to admit a new key.
 */
export class WindowedRequestLimiter {
  private readonly requests = new Map<string, { count: number; firstAt: number }>();
  private lastSweepAt = Number.NEGATIVE_INFINITY;
  constructor(
    private readonly maxRequests = 10,
    private readonly windowMs = 60_000,
    private readonly now: () => number = () => Date.now(),
    private readonly maxKeys = 4096,
  ) {}

  /** Number of keys currently tracked. Never exceeds `maxKeys`. */
  get size(): number {
    return this.requests.size;
  }

  /** Drop expired windows, throttled so floods cannot force rescans. */
  private sweepExpired(): void {
    const now = this.now();
    if (now - this.lastSweepAt < 1000) return;
    this.lastSweepAt = now;
    for (const [key, entry] of this.requests) {
      if (now - entry.firstAt > this.windowMs) this.requests.delete(key);
    }
  }

  /** True when this key is currently throttled. */
  isLimited(key: string): boolean {
    const entry = this.requests.get(key);
    if (!entry) {
      if (this.requests.size < this.maxKeys) return false;
      this.sweepExpired();
      // Store still full of live windows: refuse the new key rather
      // than grow past the cap or evict someone else's window.
      return this.requests.size >= this.maxKeys;
    }
    if (this.now() - entry.firstAt > this.windowMs) {
      this.requests.delete(key);
      return false;
    }
    return entry.count >= this.maxRequests;
  }

  record(key: string): void {
    const entry = this.requests.get(key);
    const now = this.now();
    if (!entry || now - entry.firstAt > this.windowMs) {
      if (!entry && this.requests.size >= this.maxKeys) {
        this.sweepExpired();
        if (this.requests.size >= this.maxKeys) return;
      }
      this.requests.set(key, { count: 1, firstAt: now });
      return;
    }
    entry.count += 1;
  }

  /** Milliseconds until this key's window resets; 0 when not limited. */
  retryAfterMs(key: string): number {
    const entry = this.requests.get(key);
    if (!entry) return 0;
    const remaining = entry.firstAt + this.windowMs + 1 - this.now();
    if (remaining <= 0 || entry.count < this.maxRequests) return 0;
    return remaining;
  }

  reset(key: string): void {
    this.requests.delete(key);
  }
}
