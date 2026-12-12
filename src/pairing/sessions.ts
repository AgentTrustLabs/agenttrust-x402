/**
 * Authenticated wallet sessions (T3).
 *
 * A session is a time-limited authenticated context for one verified
 * (wallet, agent, network, pairing) tuple. It is evidence of authentication
 * only — it is NOT permission to do anything:
 *
 *   - It does not authorize a payment (that needs a PermissionManager grant
 *     plus an explicit approval).
 *   - It does not bypass PermissionManager, the TRUSTED identity requirement,
 *     or network checks.
 *   - It does not grant broader permissions than the paired agent has.
 *   - It does not authorize signing merely because it is active.
 *
 * Credentials:
 *   - The session id is a public, random 128-bit identifier (16 bytes, hex).
 *     It is NOT a secret and is NOT derived from the account address, the
 *     agent id, a timestamp, or a counter.
 *   - The bearer secret is 32 random bytes (256-bit, hex). It is returned
 *     exactly once, at creation. Only its SHA-256 hash is stored — the raw
 *     secret is never persisted and never logged. The bearer token presented
 *     by a client is `<id>.<secret>`.
 *   - Resolution hashes the presented secret and compares it to the stored
 *     hash in constant time. A wrong secret and an unknown id fail with the
 *     same reason (`unknown_session`), so a probe learns nothing.
 *
 * Lifecycle (all times are Unix seconds from the SERVER clock — the manager's
 * injected `now`, never a client-provided timestamp):
 *   - `createdAt` / `expiresAt` are set at creation from `ttlSeconds`
 *     (default 3600s, configurable, validated: integer, 60..604800).
 *   - Expiry is enforced on every resolve. It does not slide: making a
 *     request never extends the lifetime.
 *   - Revocation is a durable conditional update (active → revoked) and is
 *     visible immediately, because the manager holds NO cache — every resolve
 *     reads the backend.
 *   - Expired and revoked records are never deleted; they remain for audit.
 *   - A restart restores only sessions that are still active and unexpired:
 *     resolve re-checks `expiresAt` against server time, so an expired record
 *     is rejected even if its stored status is still 'active' (the resolve
 *     then lazily marks it 'expired' for the audit trail).
 *
 * The global `WalletSession` (`walletSession.ts`) is NOT this: it is a
 * single, in-memory, per-process view of the currently-connected wallet,
 * used only by `/api/status` and as the wallet key for the disconnect/unlink
 * endpoints. The SessionManager is the session authority; the handler's
 * disconnect/unlink flows revoke durable sessions in addition to clearing
 * that view.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export type SessionStatus = 'active' | 'revoked' | 'expired';

export interface SessionRecord {
  id: string;
  /** SHA-256 of the bearer secret, hex. The raw secret is never stored. */
  secretHash: string;
  walletAddress: string;
  agentId: string;
  network: string;
  pairingId: string;
  status: SessionStatus;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

export interface SessionEvent {
  at: number;
  sessionId: string;
  walletAddress: string;
  agentId: string;
  network: string;
  action: string;
  detail: string;
}

/** The bearer credential, returned exactly once, at creation. */
export interface SessionCredential {
  id: string;
  /** 32 random bytes, hex. Never persisted, never logged. */
  secret: string;
}

export type SessionResolveResult =
  | { ok: true; session: SessionRecord }
  | {
      ok: false;
      reason: 'malformed_token' | 'unknown_session' | 'session_revoked' | 'session_expired';
    };

/** Conservative default: one hour. */
export const DEFAULT_SESSION_TTL_SECONDS = 3600;
/** Shortest and longest TTL the configuration accepts. */
export const MIN_SESSION_TTL_SECONDS = 60;
export const MAX_SESSION_TTL_SECONDS = 604800; // 7 days

export function validateSessionTtl(ttlSeconds: unknown): number {
  if (typeof ttlSeconds !== 'number' || !Number.isInteger(ttlSeconds)) {
    throw new Error(
      `invalid session TTL ${String(ttlSeconds)}: must be an integer number of seconds between ${MIN_SESSION_TTL_SECONDS} and ${MAX_SESSION_TTL_SECONDS}`,
    );
  }
  if (ttlSeconds < MIN_SESSION_TTL_SECONDS || ttlSeconds > MAX_SESSION_TTL_SECONDS) {
    throw new Error(
      `invalid session TTL ${ttlSeconds}: must be between ${MIN_SESSION_TTL_SECONDS} and ${MAX_SESSION_TTL_SECONDS} seconds`,
    );
  }
  return ttlSeconds;
}

/** SHA-256 of the raw secret bytes, hex. */
export function hashSessionSecret(secretHex: string): string {
  return createHash('sha256').update(Buffer.from(secretHex, 'hex')).digest('hex');
}

/**
 * The single expiry rule for sessions, shared by `resolveSession` and the
 * supersede filter in `createSession`: a session is live while the server
 * clock has not passed its expiry (`nowSec <= expiresAt`). At
 * `nowSec === expiresAt` it is still live; it expires only once
 * `nowSec > expiresAt`. Keeping this in one place keeps the two call sites
 * from drifting apart at the boundary (review finding L2).
 */
export function isLiveAt(nowSec: number, expiresAt: number): boolean {
  return nowSec <= expiresAt;
}

/** Split a bearer token into its id and secret, or return null when malformed. */
export function parseSessionToken(token: unknown): { id: string; secret: string } | null {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [id, secret] = parts as [string, string];
  if (!/^[0-9a-f]{32}$/.test(id) || !/^[0-9a-f]{64}$/.test(secret)) return null;
  return { id, secret };
}

export interface SessionBackend {
  /**
   * Run `fn` inside a single writer transaction (nested calls join the
   * outer one). A throw anywhere rolls the whole thing back.
   */
  transact<T>(fn: () => T): T;
  getSession(id: string): SessionRecord | undefined;
  listSessions(filters?: {
    walletAddress?: string;
    agentId?: string;
    network?: string;
    pairingId?: string;
  }): SessionRecord[];
  putSession(record: SessionRecord): void;
  /**
   * active → revoked, atomically. Returns true only when this call performed
   * the transition (a second revoke of the same session returns false).
   */
  revokeSession(id: string, nowSec: number): boolean;
  /** Revoke every active session for a wallet (optionally scoped). Returns the count. */
  revokeSessionsForWallet(
    walletAddress: string,
    opts: { agentId?: string; network?: string; nowSec: number },
  ): number;
  /** Revoke every active session bound to a pairing. Returns the count. */
  revokeSessionsForPairing(pairingId: string, nowSec: number): number;
  /**
   * active → expired, atomically (only when the record is still active).
   * Returns true only when this call performed the transition.
   */
  markExpired(id: string, nowSec: number): boolean;
  logEvent(event: SessionEvent): void;
  events(sessionId?: string): SessionEvent[];
  close(): void;
}

/** In-memory backend (the default): the same contract, no durability. */
export class InMemorySessionBackend implements SessionBackend {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly eventLog: SessionEvent[] = [];

  transact<T>(fn: () => T): T {
    return fn();
  }

  getSession(id: string): SessionRecord | undefined {
    const s = this.sessions.get(id);
    return s === undefined ? undefined : { ...s };
  }

  listSessions(filters: {
    walletAddress?: string;
    agentId?: string;
    network?: string;
    pairingId?: string;
  } = {}): SessionRecord[] {
    return [...this.sessions.values()]
      .filter(
        (s) =>
          (filters.walletAddress === undefined || s.walletAddress === filters.walletAddress) &&
          (filters.agentId === undefined || s.agentId === filters.agentId) &&
          (filters.network === undefined || s.network === filters.network) &&
          (filters.pairingId === undefined || s.pairingId === filters.pairingId),
      )
      .map((s) => ({ ...s }));
  }

  putSession(record: SessionRecord): void {
    this.sessions.set(record.id, { ...record });
  }

  revokeSession(id: string, nowSec: number): boolean {
    const s = this.sessions.get(id);
    if (!s || s.status !== 'active') return false;
    this.sessions.set(id, { ...s, status: 'revoked', revokedAt: nowSec });
    return true;
  }

  revokeSessionsForWallet(
    walletAddress: string,
    opts: { agentId?: string; network?: string; nowSec: number },
  ): number {
    let count = 0;
    for (const [id, s] of this.sessions) {
      if (
        s.walletAddress === walletAddress &&
        s.status === 'active' &&
        (opts.agentId === undefined || s.agentId === opts.agentId) &&
        (opts.network === undefined || s.network === opts.network)
      ) {
        this.sessions.set(id, { ...s, status: 'revoked', revokedAt: opts.nowSec });
        count += 1;
      }
    }
    return count;
  }

  revokeSessionsForPairing(pairingId: string, nowSec: number): number {
    let count = 0;
    for (const [id, s] of this.sessions) {
      if (s.pairingId === pairingId && s.status === 'active') {
        this.sessions.set(id, { ...s, status: 'revoked', revokedAt: nowSec });
        count += 1;
      }
    }
    return count;
  }

  markExpired(id: string, nowSec: number): boolean {
    const s = this.sessions.get(id);
    if (!s || s.status !== 'active') return false;
    this.sessions.set(id, { ...s, status: 'expired' });
    return true;
  }

  logEvent(event: SessionEvent): void {
    this.eventLog.push({ ...event });
  }

  events(sessionId?: string): SessionEvent[] {
    return this.eventLog
      .filter((e) => sessionId === undefined || e.sessionId === sessionId)
      .map((e) => ({ ...e }));
  }

  close(): void {
    /* nothing to release */
  }
}

export interface SessionManagerOptions {
  now?: () => number;
  /** Seconds until a created session expires. Default 3600. Validated. */
  ttlSeconds?: number;
  backend?: SessionBackend;
}

export class SessionManager {
  private readonly now: () => number;
  private readonly ttlSeconds: number;
  private readonly backend: SessionBackend;

  constructor(opts: SessionManagerOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.ttlSeconds = validateSessionTtl(opts.ttlSeconds ?? DEFAULT_SESSION_TTL_SECONDS);
    this.backend = opts.backend ?? new InMemorySessionBackend();
  }

  /** Unix seconds on the manager's (server) clock. */
  nowSeconds(): number {
    return Math.floor(this.now() / 1000);
  }

  /** The TTL this manager issues sessions with. */
  getTtlSeconds(): number {
    return this.ttlSeconds;
  }

  /** Release the backend (closes the SQLite connection when durable). */
  close(): void {
    this.backend.close();
  }

  /**
   * Create a session for a verified (wallet, agent, network, pairing) tuple.
   * The credential is returned here and nowhere else: the database keeps only
   * the secret's hash. `ttlSeconds` overrides the manager default for this
   * one session and is validated the same way.
   *
   * `supersede` (default false) is the reconnect policy: when true, every
   * still-valid session for the same (wallet, agent, network, pairing) tuple
   * is revoked in the SAME transaction that creates this session, each with
   * a durable 'superseded_by_reconnect' audit event. One tuple then has at
   * most one valid session. A failure to create the new session rolls the
   * revocations back (the SQLite backend's transaction), so a failed
   * reconnect never orphans the session it was meant to replace. Sessions
   * already past expiry are left alone: they are invalid by expiry and keep
   * the existing expiry semantics. The pair endpoint passes `supersede: true`;
   * direct callers that manage their own lifecycle pass nothing.
   *
   * All timestamps are computed inside the transaction, after BEGIN
   * IMMEDIATE has acquired the writer lock (review finding L3), so
   * `createdAt` / `expiresAt` / `revokedAt` and the expiry filter use the
   * time the transaction runs, not the time `createSession` was called.
   * The id and secret are random, not time-dependent, so they are generated
   * up front.
   */
  createSession(args: {
    walletAddress: string;
    agentId: string;
    network: string;
    pairingId: string;
    ttlSeconds?: number;
    supersede?: boolean;
  }): { session: SessionRecord; credential: SessionCredential; token: string } {
    const ttl = validateSessionTtl(args.ttlSeconds ?? this.ttlSeconds);
    const id = randomBytes(16).toString('hex');
    const secret = randomBytes(32).toString('hex');
    const record = this.backend.transact(() => {
      const nowSec = this.nowSeconds();
      const rec: SessionRecord = {
        id,
        secretHash: hashSessionSecret(secret),
        walletAddress: args.walletAddress,
        agentId: args.agentId,
        network: args.network,
        pairingId: args.pairingId,
        status: 'active',
        createdAt: nowSec,
        expiresAt: nowSec + ttl,
        revokedAt: null,
      };
      if (args.supersede) {
        // Atomic replacement. The find runs inside the transaction
        // (BEGIN IMMEDIATE holds the writer lock), so a concurrent
        // reconnect sees this commit first and supersedes this session
        // instead of coexisting with it.
        const predecessors = this.backend
          .listSessions({
            walletAddress: args.walletAddress,
            agentId: args.agentId,
            network: args.network,
            pairingId: args.pairingId,
          })
          // The same expiry rule as resolveSession (isLiveAt): a session
          // is a predecessor while it is still live, including at
          // nowSec === expiresAt. Sessions already past expiry are left
          // alone and keep the existing expiry semantics.
          .filter((s) => s.status === 'active' && isLiveAt(nowSec, s.expiresAt));
        for (const old of predecessors) {
          if (this.backend.revokeSession(old.id, nowSec)) {
            this.backend.logEvent({
              at: nowSec,
              sessionId: old.id,
              walletAddress: old.walletAddress,
              agentId: old.agentId,
              network: old.network,
              action: 'revoked',
              detail: 'superseded_by_reconnect',
            });
          }
        }
      }
      this.backend.putSession(rec);
      this.backend.logEvent({
        at: nowSec,
        sessionId: id,
        walletAddress: args.walletAddress,
        agentId: args.agentId,
        network: args.network,
        action: 'created',
        detail: `ttl=${ttl}`,
      });
      return rec;
    });
    return { session: { ...record }, credential: { id, secret }, token: `${id}.${secret}` };
  }

  /**
   * Resolve a bearer token to its session. Reads the backend on every call —
   * there is no cache, so a revocation is visible immediately. Expiry is
   * decided from the server clock; an expired record is rejected even when
   * its stored status is still 'active', and is then lazily marked 'expired'.
   */
  resolveSession(token: unknown): SessionResolveResult {
    const parsed = parseSessionToken(token);
    if (!parsed) return { ok: false, reason: 'malformed_token' };
    const record = this.backend.getSession(parsed.id);
    if (!record) return { ok: false, reason: 'unknown_session' };
    // The id and the secret fail identically: a probe learns nothing.
    const presented = Buffer.from(hashSessionSecret(parsed.secret), 'hex');
    const stored = /^[0-9a-f]{64}$/.test(record.secretHash) ? Buffer.from(record.secretHash, 'hex') : null;
    if (stored === null || stored.length !== presented.length || !timingSafeEqual(stored, presented)) {
      return { ok: false, reason: 'unknown_session' };
    }
    if (record.status === 'revoked') return { ok: false, reason: 'session_revoked' };
    const nowSec = this.nowSeconds();
    if (record.status === 'expired' || !isLiveAt(nowSec, record.expiresAt)) {
      if (record.status === 'active') {
        this.backend.transact(() => {
          this.backend.markExpired(record.id, nowSec);
          this.backend.logEvent({
            at: nowSec,
            sessionId: record.id,
            walletAddress: record.walletAddress,
            agentId: record.agentId,
            network: record.network,
            action: 'expired',
            detail: `expiresAt=${record.expiresAt}`,
          });
        });
      }
      return { ok: false, reason: 'session_expired' };
    }
    return { ok: true, session: { ...record } };
  }

  /** Revoke one session by its public id. True only when this call revoked it. */
  revokeSession(id: string): boolean {
    const record = this.backend.getSession(id);
    if (!record) return false;
    const nowSec = this.nowSeconds();
    return this.backend.transact(() => {
      const revoked = this.backend.revokeSession(id, nowSec);
      if (revoked) {
        this.backend.logEvent({
          at: nowSec,
          sessionId: id,
          walletAddress: record.walletAddress,
          agentId: record.agentId,
          network: record.network,
          action: 'revoked',
          detail: '',
        });
      }
      return revoked;
    });
  }

  /**
   * Revoke every active session for a wallet (optionally scoped to one agent
   * and/or network). Used by wallet disconnect: the sessions die with the
   * wallet context. Returns how many were revoked.
   */
  revokeSessionsForWallet(walletAddress: string, opts: { agentId?: string; network?: string } = {}): number {
    const nowSec = this.nowSeconds();
    return this.backend.transact(() => {
      const actives = this.backend
        .listSessions({ walletAddress, agentId: opts.agentId, network: opts.network })
        .filter((s) => s.status === 'active');
      const count = this.backend.revokeSessionsForWallet(walletAddress, { ...opts, nowSec });
      for (const s of actives) {
        this.backend.logEvent({
          at: nowSec,
          sessionId: s.id,
          walletAddress: s.walletAddress,
          agentId: s.agentId,
          network: s.network,
          action: 'revoked',
          detail: 'wallet_disconnect',
        });
      }
      return count;
    });
  }

  /** Revoke every active session bound to a pairing. Used by unlink. Returns the count. */
  revokeSessionsForPairing(pairingId: string): number {
    const nowSec = this.nowSeconds();
    return this.backend.transact(() => {
      const actives = this.backend.listSessions().filter((s) => s.pairingId === pairingId && s.status === 'active');
      const count = this.backend.revokeSessionsForPairing(pairingId, nowSec);
      for (const s of actives) {
        this.backend.logEvent({
          at: nowSec,
          sessionId: s.id,
          walletAddress: s.walletAddress,
          agentId: s.agentId,
          network: s.network,
          action: 'revoked',
          detail: 'pairing_unlinked',
        });
      }
      return count;
    });
  }

  /** Read one session record by id (audit, not authentication — no secret check). */
  getSession(id: string): SessionRecord | undefined {
    return this.backend.getSession(id);
  }

  /** List session records (audit). */
  listSessions(filters?: {
    walletAddress?: string;
    agentId?: string;
    network?: string;
    pairingId?: string;
  }): SessionRecord[] {
    return this.backend.listSessions(filters);
  }

  /** Lifecycle events for one session (or all). Audit, secret-free. */
  events(sessionId?: string): SessionEvent[] {
    return this.backend.events(sessionId);
  }

  /**
   * Append one audit event for a verified session. The caller supplies
   * only secret-free detail (hashes, decisions, public addresses); the
   * session secret is never part of an event.
   */
  recordEvent(session: SessionRecord, action: string, detail: string): void {
    this.backend.logEvent({
      at: this.nowSeconds(),
      sessionId: session.id,
      walletAddress: session.walletAddress,
      agentId: session.agentId,
      network: session.network,
      action,
      detail,
    });
  }
}
