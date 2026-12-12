/**
 * Durable OWNER AUTHORIZATION, deliberately separate from provider pairing.
 *
 * Provider pairing answers "which wallet represents the CIS-8004 agent in this
 * launcher?". Owner authorization answers "which primary account may manage
 * that agent's wallet provisioning?" They are independent: authorizing an owner
 * never creates/edits a pairing; unlinking a pairing never revokes owner auth.
 *
 * One launcher, one state directory, one SQLite file: the table is created on
 * the existing state DB and rows are keyed (wallet, agent, network).
 */

import { createHash } from 'node:crypto';
import { openStateDb } from './persistentState.js';
import type { DatabaseSync } from 'node:sqlite';

/**
 * Owner-grant policy: an owner-authorization
 * grant lasts 90 days from its ORIGINAL authorizedAt and covers exactly
 * "provisioning + permissions" for that (agent, network). Expiry is
 * computed as authorizedAt + TTL — a grant is never silently extended or
 * renewed; a fresh grant needs a fresh signed owner challenge. An expired
 * grant authorizes nothing (fail-closed) until re-authorized.
 */
export const OWNER_GRANT_TTL_DAYS = 90;
export const OWNER_GRANT_TTL_SECONDS = OWNER_GRANT_TTL_DAYS * 24 * 3600;
export const OWNER_GRANT_SCOPE = 'provisioning + permissions';

/** Expiry (epoch seconds) for a grant authorized at `authorizedAt`. Pure. */
export function grantExpiryFor(authorizedAt: number): number {
  return authorizedAt + OWNER_GRANT_TTL_SECONDS;
}

/** True when the grant authorized at `authorizedAt` has lapsed at `nowSec`. Pure. */
export function isGrantExpired(authorizedAt: number | null, nowSec: number): boolean {
  return authorizedAt !== null && nowSec >= grantExpiryFor(authorizedAt);
}

export interface OwnerAuthorizationRow {
  id: string;
  walletAddress: string;
  agentId: string;
  network: string;
  state: 'active' | 'revoked' | 'superseded';
  challengeId: string;
  createdAt: number;
  authorizedAt: number | null;
  revokedAt: number | null;
  /** Epoch seconds; authorizedAt + 90 days. Computed for legacy rows
   * that predate the column — the stored value is never rewritten here. */
  expiresAt: number | null;
  /** Explicit scope, always 'provisioning + permissions'. */
  scope: string;
  /** Epoch seconds when the row left 'active' for 'superseded'; null otherwise. */
  supersededAt: number | null;
  /** Provenance of the supersession: `owner-migration:<id>` or
   * `authorize:<challengeId>`; null while the row never left 'active'. */
  supersededBy: string | null;
}

export interface OwnerAuthorizationStoreOptions {
  /** Path to the existing launcher state database (same file as pairings). */
  path: string;
  /** Expected owner primary account (default: canonical walletRoles value). */
  allowedOwner?: string;
  now?: () => number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS owner_authorizations (
  id             TEXT PRIMARY KEY,
  wallet_address TEXT NOT NULL,
  agent_id       TEXT NOT NULL,
  network        TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN ('active', 'revoked', 'superseded')),
  challenge_id   TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  authorized_at  INTEGER,
  revoked_at     INTEGER,
  expires_at     INTEGER,
  scope          TEXT,
  superseded_at  INTEGER,
  superseded_by  TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_owner_auth_active
  ON owner_authorizations(agent_id, network) WHERE state = 'active';
`;

/** Migration for databases created before the expiry/scope columns. */
const MIGRATIONS = [
  `ALTER TABLE owner_authorizations ADD COLUMN expires_at INTEGER`,
  `ALTER TABLE owner_authorizations ADD COLUMN scope TEXT`,
];

/**
 * Whether the stored owner_authorizations table already accepts the
 * 'superseded' state (its CHECK lists it). Read-only: inspects the
 * stored DDL in sqlite_master.
 */
export function supportsSupersededState(db: DatabaseSync): boolean {
  const row = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'owner_authorizations'`)
    .get() as { sql: string | null } | undefined;
  if (row === undefined || row.sql === null) return false;
  return row.sql.includes(`'superseded'`);
}

/**
 * Rebuild owner_authorizations so its state CHECK admits 'superseded' and
 * each row carries superseded_at / superseded_by. SQLite cannot ALTER a
 * CHECK constraint, so the table is rebuilt (create new, copy, drop,
 * rename, re-create the partial unique index) — all inside the caller's
 * transaction; this function manages no transaction itself. No-op when
 * the table is absent (schema creation owns that case) or already
 * supports the state. Refuses when another table references this one.
 * Callers run the additive column migrations first, so the copied
 * columns (expires_at, scope) always exist here.
 */
export function ensureSupersededStateSupport(db: DatabaseSync): void {
  const table = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'owner_authorizations'`)
    .get() as { sql: string | null } | undefined;
  if (table === undefined || table.sql === null) return;
  if (table.sql.includes(`'superseded'`)) return;
  const inbound = db
    .prepare(`SELECT name FROM sqlite_master WHERE sql LIKE '%REFERENCES owner_authorizations%'`)
    .all() as Array<{ name: string }>;
  if (inbound.length > 0) {
    throw new Error(
      `refusing to rebuild owner_authorizations: referenced by ${inbound.map((r) => r.name).join(', ')}`,
    );
  }
  db.exec(`
    CREATE TABLE owner_authorizations_new (
      id             TEXT PRIMARY KEY,
      wallet_address TEXT NOT NULL,
      agent_id       TEXT NOT NULL,
      network        TEXT NOT NULL,
      state          TEXT NOT NULL CHECK (state IN ('active', 'revoked', 'superseded')),
      challenge_id   TEXT NOT NULL,
      created_at     INTEGER NOT NULL,
      authorized_at  INTEGER,
      revoked_at     INTEGER,
      expires_at     INTEGER,
      scope          TEXT,
      superseded_at  INTEGER,
      superseded_by  TEXT
    );
    INSERT INTO owner_authorizations_new
      (id, wallet_address, agent_id, network, state, challenge_id, created_at,
       authorized_at, revoked_at, expires_at, scope, superseded_at, superseded_by)
      SELECT id, wallet_address, agent_id, network, state, challenge_id, created_at,
       authorized_at, revoked_at, expires_at, scope, NULL, NULL
       FROM owner_authorizations;
    DROP TABLE owner_authorizations;
    ALTER TABLE owner_authorizations_new RENAME TO owner_authorizations;
    CREATE UNIQUE INDEX ux_owner_auth_active
      ON owner_authorizations(agent_id, network) WHERE state = 'active';
  `);
}

/**
 * Create or upgrade the owner_authorizations table on `db`: base schema,
 * additive column migrations, then the 'superseded' rebuild when the
 * stored CHECK predates it. The caller holds the transaction when one is
 * needed; this function manages none.
 */
export function ensureOwnerAuthorizationSchema(db: DatabaseSync): void {
  db.exec(SCHEMA);
  for (const sql of MIGRATIONS) {
    try { db.exec(sql); } catch { /* column already exists */ }
  }
  ensureSupersededStateSupport(db);
}

/**
 * Read the stored grant state exactly: only 'active' authorizes, and an
 * unknown stored value fails closed instead of defaulting to active.
 * (The previous read coerced any non-'revoked' value to 'active', so a
 * 'superseded' row written by newer code would have read as an active
 * grant here.)
 */
function readOwnerAuthorizationState(value: unknown): OwnerAuthorizationRow['state'] {
  if (value === 'active' || value === 'revoked' || value === 'superseded') return value;
  throw new Error(`unknown owner authorization state: ${String(value)}`);
}

function rowToRecord(r: Record<string, unknown>): OwnerAuthorizationRow {
  const authorizedAt = r['authorized_at'] === null || r['authorized_at'] === undefined ? null : Number(r['authorized_at']);
  // Legacy rows predate the columns: expiry is computed from the ORIGINAL
  // authorizedAt (never rewritten), scope defaults to the owner-grant policy value.
  const expiresAt =
    r['expires_at'] === null || r['expires_at'] === undefined
      ? authorizedAt === null ? null : grantExpiryFor(authorizedAt)
      : Number(r['expires_at']);
  const scope =
    typeof r['scope'] === 'string' && (r['scope'] as string).length > 0
      ? (r['scope'] as string)
      : OWNER_GRANT_SCOPE;
  return {
    id: String(r['id']),
    walletAddress: String(r['wallet_address']),
    agentId: String(r['agent_id']),
    network: String(r['network']),
    state: readOwnerAuthorizationState(r['state']),
    challengeId: String(r['challenge_id']),
    createdAt: Number(r['created_at']),
    authorizedAt,
    revokedAt: r['revoked_at'] === null ? null : Number(r['revoked_at']),
    expiresAt,
    scope,
    supersededAt: r['superseded_at'] === null || r['superseded_at'] === undefined ? null : Number(r['superseded_at']),
    supersededBy: typeof r['superseded_by'] === 'string' ? (r['superseded_by'] as string) : null,
  };
}

export class OwnerAuthorizationStore {
  private readonly db: DatabaseSync;
  private readonly allowedOwner: string | undefined;
  private readonly now: () => number;
  private readonly consumed = new Set<string>();

  constructor(opts: OwnerAuthorizationStoreOptions) {
    if (!opts.path || opts.path.length === 0) throw new Error('owner authorization store requires a state DB path');
    this.db = openStateDb(opts.path);
    this.allowedOwner = opts.allowedOwner;
    this.now = opts.now ?? (() => Date.now());
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        ensureOwnerAuthorizationSchema(this.db);
        this.db.exec('COMMIT');
      } catch (e) {
        try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw e;
      }
    }
    catch (e) { this.db.close(); throw e; }
  }

  close(): void { this.db.close(); }

  private authorizeRow(walletAddress: string, agentId: string, network: string, challengeId: string, currentOwner?: string):
    { ok: true; record: OwnerAuthorizationRow } | { ok: false; reason: string; detail?: string } {
    const nowSec = Math.floor(this.now() / 1000);
    const active = this.db.prepare(
      "SELECT * FROM owner_authorizations WHERE wallet_address = ? AND agent_id = ? AND network = ? AND state = 'active'",
    ).get(walletAddress, agentId, network) as Record<string, unknown> | undefined;
    if (active !== undefined) {
      const existing = rowToRecord(active);
      if (!isGrantExpired(existing.authorizedAt, nowSec)) {
        // Idempotent retry: same owner already authorized, same tuple,
        // grant still within its 90-day TTL.
        return { ok: true, record: existing };
      }
      // The existing grant has LAPSED. This is not a silent extension:
      // the caller just passed a fresh signed owner challenge, so the grant
      // is renewed from NOW with a new 90-day expiry (new authorizedAt).
      // Renew only while the row is still 'active': a row superseded
      // after the read above (another process) is history and is never
      // renewed in place — fall through to the fresh-grant path below,
      // which inserts a new row and leaves the superseded row untouched.
      const renewed = this.db.prepare(
        `UPDATE owner_authorizations SET challenge_id = ?, created_at = ?, authorized_at = ?, expires_at = ?, scope = ?, revoked_at = NULL
         WHERE id = ? AND state = 'active'`,
      ).run(challengeId, nowSec, nowSec, grantExpiryFor(nowSec), OWNER_GRANT_SCOPE, existing.id);
      if (Number(renewed.changes) > 0) {
        const refreshed = this.db.prepare(
          "SELECT * FROM owner_authorizations WHERE id = ?",
        ).get(existing.id) as Record<string, unknown>;
        return { ok: true, record: rowToRecord(refreshed) };
      }
    }
    if (this.allowedOwner !== undefined && walletAddress.toLowerCase() !== this.allowedOwner.toLowerCase()) {
      return { ok: false, reason: 'owner_account_mismatch' };
    }
    const clash = this.db.prepare(
      "SELECT id, wallet_address FROM owner_authorizations WHERE agent_id = ? AND network = ? AND state = 'active'",
    ).get(agentId, network) as Record<string, unknown> | undefined;
    if (clash !== undefined) {
      const clashWallet = String(clash['wallet_address']);
      const clashIsCurrentOwner =
        currentOwner !== undefined && clashWallet.toLowerCase() === currentOwner.toLowerCase();
      // A live grant for the CURRENT owner blocks a new grant. A row for a
      // wallet that is no longer the current owner is stale: it must not
      // block the current owner. The row leaves 'active' here, in the same
      // transaction as the new grant, with the displacing challenge as its
      // provenance — never a fabricated holder signature for the old owner.
      // The partial unique index still admits only one 'active' row per
      // (agent, network), so supersede-then-insert is one transaction and
      // the index itself stays the backstop for the invariant.
      if (currentOwner === undefined || clashIsCurrentOwner) {
        return { ok: false, reason: 'owner_already_authorized', detail: clashWallet };
      }
      if (walletAddress.toLowerCase() !== currentOwner.toLowerCase()) {
        return { ok: false, reason: 'owner_already_authorized', detail: clashWallet };
      }
      const id = createHash('sha256').update(`${walletAddress}:${agentId}:${network}:${challengeId}`).digest('hex');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare(
          `UPDATE owner_authorizations SET state = 'superseded', superseded_at = ?, superseded_by = ? WHERE id = ? AND state = 'active'`,
        ).run(nowSec, `authorize:${challengeId}`, String(clash['id']));
        this.db.prepare(
          `INSERT INTO owner_authorizations
             (id, wallet_address, agent_id, network, state, challenge_id, created_at, authorized_at, revoked_at, expires_at, scope)
           VALUES (?, ?, ?, ?, 'active', ?, ?, ?, NULL, ?, ?)`,
        ).run(id, walletAddress, agentId, network, challengeId, nowSec, nowSec, grantExpiryFor(nowSec), OWNER_GRANT_SCOPE);
        this.db.exec('COMMIT');
      } catch (e) {
        try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw e;
      }
      const row = this.db.prepare(
        "SELECT * FROM owner_authorizations WHERE id = ?",
      ).get(id) as Record<string, unknown>;
      return { ok: true, record: rowToRecord(row) };
    }
    const id = createHash('sha256').update(`${walletAddress}:${agentId}:${network}:${challengeId}`).digest('hex');
    this.db.prepare(
      `INSERT INTO owner_authorizations
         (id, wallet_address, agent_id, network, state, challenge_id, created_at, authorized_at, revoked_at, expires_at, scope)
       VALUES (?, ?, ?, ?, 'active', ?, ?, ?, NULL, ?, ?)`,
    ).run(id, walletAddress, agentId, network, challengeId, nowSec, nowSec, grantExpiryFor(nowSec), OWNER_GRANT_SCOPE);
    const row = this.db.prepare(
      "SELECT * FROM owner_authorizations WHERE id = ?",
    ).get(id) as Record<string, unknown>;
    return { ok: true, record: rowToRecord(row) };
  }

  /** Authorize after the signed challenge passed verification.
   * `currentOwner` is the wallet record's owner for this agent, resolved
   * by the caller from the wallet record — never read from the wallet
   * database inside this store. When it is absent the conflict check
   * behaves exactly as before (any live grant for the agent clashes).
   * When it is present, a live grant for a wallet that is no longer the
   * current owner is stale and does not block the current owner. */
  authorize(input: { walletAddress: string; agentId: string; network: string; challengeId: string; currentOwner?: string }):
    { ok: true; record: OwnerAuthorizationRow; idempotent: boolean } | { ok: false; reason: string; detail?: string } {
    if (!/^[1-9A-HJ-NP-Za-km-z]{50,60}$/.test(input.walletAddress)) return { ok: false, reason: 'invalid_owner_wallet' };
    if (typeof input.agentId !== 'string' || input.agentId.length === 0) return { ok: false, reason: 'invalid_agent_id' };
    if (input.network.length === 0) return { ok: false, reason: 'invalid_network' };
    if (typeof input.challengeId !== 'string' || input.challengeId.length === 0) return { ok: false, reason: 'invalid_challenge_id' };
    if (input.currentOwner !== undefined && !/^[1-9A-HJ-NP-Za-km-z]{50,60}$/.test(input.currentOwner)) return { ok: false, reason: 'invalid_current_owner' };
    const existing = this.db.prepare(
      "SELECT * FROM owner_authorizations WHERE wallet_address = ? AND agent_id = ? AND network = ? AND state = 'active'",
    ).get(input.walletAddress, input.agentId, input.network) as Record<string, unknown> | undefined;
    if (existing !== undefined) {
      const record = rowToRecord(existing);
      // An expired grant is NOT idempotent — fall through so the fresh
      // signed challenge renews it (authorizeRow refreshes the dates).
      if (!isGrantExpired(record.authorizedAt, Math.floor(this.now() / 1000))) {
        return { ok: true, record, idempotent: true };
      }
    }
    const result = this.authorizeRow(input.walletAddress, input.agentId, input.network, input.challengeId, input.currentOwner);
    if (!result.ok) return result;
    return { ok: true, record: result.record, idempotent: false };
  }

  /** Single-use in-memory challenge consumption (state DB stores the grant). */
  consumeChallenge(challengeId: string): boolean {
    if (this.consumed.has(challengeId)) return false;
    this.consumed.add(challengeId);
    return true;
  }

  /** Count rows in state='active'. Expiry is enforced at read time by
   * `getActive` / `isAuthorized`, not here: a lapsed-but-unrevoked row
   * still counts. The launcher uses this for its startup state report. */
  countActive(): number {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS c FROM owner_authorizations WHERE state = 'active'",
    ).get() as { c: number };
    return Number(row.c);
  }

  /** An expired grant authorizes nothing, even though its row is
   * still state='active' until revoked or renewed. Fail-closed. */
  isAuthorized(walletAddress: string, agentId: string, network: string): boolean {
    return this.getActive(walletAddress, agentId, network) !== null;
  }

  getActive(walletAddress: string, agentId: string, network: string): OwnerAuthorizationRow | null {
    const row = this.db.prepare(
      "SELECT * FROM owner_authorizations WHERE wallet_address = ? AND agent_id = ? AND network = ? AND state = 'active'",
    ).get(walletAddress, agentId, network) as Record<string, unknown> | undefined;
    if (row === undefined) return null;
    const record = rowToRecord(row);
    if (isGrantExpired(record.authorizedAt, Math.floor(this.now() / 1000))) return null;
    return record;
  }

  /**
   * The lapsed grant for (wallet, agent, network), if one exists: a row in
   * state='active' whose 90-day TTL has passed. Reporting only — the UI
   * uses it to say "expired on …" instead of "never authorized". It never
   * authorizes anything (getActive/isAuthorized return null/false for it).
   */
  getExpired(walletAddress: string, agentId: string, network: string): OwnerAuthorizationRow | null {
    const row = this.db.prepare(
      "SELECT * FROM owner_authorizations WHERE wallet_address = ? AND agent_id = ? AND network = ? AND state = 'active'",
    ).get(walletAddress, agentId, network) as Record<string, unknown> | undefined;
    if (row === undefined) return null;
    const record = rowToRecord(row);
    if (!isGrantExpired(record.authorizedAt, Math.floor(this.now() / 1000))) return null;
    return record;
  }

  /**
   * The revoked grant for (wallet, agent, network), if one exists.
   * Reporting only — a revoked row authorizes nothing, and unlike an
   * expired grant it can never be renewed into the same row: the read
   * path uses it to say "revoked" instead of "never authorized".
   */
  getRevoked(walletAddress: string, agentId: string, network: string): OwnerAuthorizationRow | null {
    const row = this.db.prepare(
      "SELECT * FROM owner_authorizations WHERE wallet_address = ? AND agent_id = ? AND network = ? AND state = 'revoked'",
    ).get(walletAddress, agentId, network) as Record<string, unknown> | undefined;
    if (row === undefined) return null;
    return rowToRecord(row);
  }

  /**
   * The superseded grant for (wallet, agent, network), if one exists.
   * Reporting only — a superseded row authorizes nothing and, unlike an
   * expired grant, can never be renewed into the same row: the read path
   * uses it to say "superseded" instead of "never authorized".
   */
  getSuperseded(walletAddress: string, agentId: string, network: string): OwnerAuthorizationRow | null {
    const row = this.db.prepare(
      "SELECT * FROM owner_authorizations WHERE wallet_address = ? AND agent_id = ? AND network = ? AND state = 'superseded'",
    ).get(walletAddress, agentId, network) as Record<string, unknown> | undefined;
    if (row === undefined) return null;
    return rowToRecord(row);
  }

  /** Revoke only owner authorization; provider pairing rows are untouched. */
  revoke(walletAddress: string, agentId: string, network: string): { ok: boolean; changed: boolean } {
    const nowSec = Math.floor(this.now() / 1000);
    const res = this.db.prepare(
      "UPDATE owner_authorizations SET state='revoked', revoked_at=? WHERE wallet_address=? AND agent_id=? AND network=? AND state='active'",
    ).run(nowSec, walletAddress, agentId, network);
    return { ok: true, changed: Number(res.changes) > 0 };
  }
}
