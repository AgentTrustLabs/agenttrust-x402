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
 * D4 owner-grant policy (user decision, Phase 6): an owner-authorization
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
  state: 'active' | 'revoked';
  challengeId: string;
  createdAt: number;
  authorizedAt: number | null;
  revokedAt: number | null;
  /** D4: epoch seconds; authorizedAt + 90 days. Computed for legacy rows
   * that predate the column — the stored value is never rewritten here. */
  expiresAt: number | null;
  /** D4: explicit scope, always 'provisioning + permissions'. */
  scope: string;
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
  state          TEXT NOT NULL CHECK (state IN ('active', 'revoked')),
  challenge_id   TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  authorized_at  INTEGER,
  revoked_at     INTEGER,
  expires_at     INTEGER,
  scope          TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_owner_auth_active
  ON owner_authorizations(agent_id, network) WHERE state = 'active';
`;

/** D4 migration for databases created before the expiry/scope columns. */
const MIGRATIONS = [
  `ALTER TABLE owner_authorizations ADD COLUMN expires_at INTEGER`,
  `ALTER TABLE owner_authorizations ADD COLUMN scope TEXT`,
];

function rowToRecord(r: Record<string, unknown>): OwnerAuthorizationRow {
  const authorizedAt = r['authorized_at'] === null || r['authorized_at'] === undefined ? null : Number(r['authorized_at']);
  // Legacy rows predate the columns: expiry is computed from the ORIGINAL
  // authorizedAt (never rewritten), scope defaults to the D4 policy value.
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
    state: r['state'] === 'revoked' ? 'revoked' : 'active',
    challengeId: String(r['challenge_id']),
    createdAt: Number(r['created_at']),
    authorizedAt,
    revokedAt: r['revoked_at'] === null ? null : Number(r['revoked_at']),
    expiresAt,
    scope,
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
      this.db.exec(SCHEMA);
      for (const sql of MIGRATIONS) {
        try { this.db.exec(sql); } catch { /* column already exists */ }
      }
    }
    catch (e) { this.db.close(); throw e; }
  }

  close(): void { this.db.close(); }

  private authorizeRow(walletAddress: string, agentId: string, network: string, challengeId: string):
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
      // D4: the existing grant has LAPSED. This is not a silent extension:
      // the caller just passed a fresh signed owner challenge, so the grant
      // is renewed from NOW with a new 90-day expiry (new authorizedAt).
      this.db.prepare(
        `UPDATE owner_authorizations SET challenge_id = ?, created_at = ?, authorized_at = ?, expires_at = ?, scope = ?, revoked_at = NULL
         WHERE id = ?`,
      ).run(challengeId, nowSec, nowSec, grantExpiryFor(nowSec), OWNER_GRANT_SCOPE, existing.id);
      const refreshed = this.db.prepare(
        "SELECT * FROM owner_authorizations WHERE id = ?",
      ).get(existing.id) as Record<string, unknown>;
      return { ok: true, record: rowToRecord(refreshed) };
    }
    if (this.allowedOwner !== undefined && walletAddress.toLowerCase() !== this.allowedOwner.toLowerCase()) {
      return { ok: false, reason: 'owner_account_mismatch' };
    }
    const clash = this.db.prepare(
      "SELECT wallet_address FROM owner_authorizations WHERE agent_id = ? AND network = ? AND state = 'active'",
    ).get(agentId, network) as Record<string, unknown> | undefined;
    if (clash !== undefined) {
      return { ok: false, reason: 'owner_already_authorized', detail: String(clash['wallet_address']) };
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

  /** Authorize after the signed challenge passed verification. */
  authorize(input: { walletAddress: string; agentId: string; network: string; challengeId: string }):
    { ok: true; record: OwnerAuthorizationRow; idempotent: boolean } | { ok: false; reason: string; detail?: string } {
    if (!/^[1-9A-HJ-NP-Za-km-z]{50,60}$/.test(input.walletAddress)) return { ok: false, reason: 'invalid_owner_wallet' };
    if (typeof input.agentId !== 'string' || input.agentId.length === 0) return { ok: false, reason: 'invalid_agent_id' };
    if (input.network.length === 0) return { ok: false, reason: 'invalid_network' };
    if (typeof input.challengeId !== 'string' || input.challengeId.length === 0) return { ok: false, reason: 'invalid_challenge_id' };
    const existing = this.db.prepare(
      "SELECT * FROM owner_authorizations WHERE wallet_address = ? AND agent_id = ? AND network = ? AND state = 'active'",
    ).get(input.walletAddress, input.agentId, input.network) as Record<string, unknown> | undefined;
    if (existing !== undefined) {
      const record = rowToRecord(existing);
      // D4: an expired grant is NOT idempotent — fall through so the fresh
      // signed challenge renews it (authorizeRow refreshes the dates).
      if (!isGrantExpired(record.authorizedAt, Math.floor(this.now() / 1000))) {
        return { ok: true, record, idempotent: true };
      }
    }
    const result = this.authorizeRow(input.walletAddress, input.agentId, input.network, input.challengeId);
    if (!result.ok) return result;
    return { ok: true, record: result.record, idempotent: false };
  }

  /** Single-use in-memory challenge consumption (state DB stores the grant). */
  consumeChallenge(challengeId: string): boolean {
    if (this.consumed.has(challengeId)) return false;
    this.consumed.add(challengeId);
    return true;
  }

  /** D4: an expired grant authorizes nothing, even though its row is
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

  /** Revoke only owner authorization; provider pairing rows are untouched. */
  revoke(walletAddress: string, agentId: string, network: string): { ok: boolean; changed: boolean } {
    const nowSec = Math.floor(this.now() / 1000);
    const res = this.db.prepare(
      "UPDATE owner_authorizations SET state='revoked', revoked_at=? WHERE wallet_address=? AND agent_id=? AND network=? AND state='active'",
    ).run(nowSec, walletAddress, agentId, network);
    return { ok: true, changed: Number(res.changes) > 0 };
  }
}
