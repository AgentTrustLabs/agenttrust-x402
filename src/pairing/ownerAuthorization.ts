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
  revoked_at     INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_owner_auth_active
  ON owner_authorizations(agent_id, network) WHERE state = 'active';
`;

function rowToRecord(r: Record<string, unknown>): OwnerAuthorizationRow {
  return {
    id: String(r['id']),
    walletAddress: String(r['wallet_address']),
    agentId: String(r['agent_id']),
    network: String(r['network']),
    state: r['state'] === 'revoked' ? 'revoked' : 'active',
    challengeId: String(r['challenge_id']),
    createdAt: Number(r['created_at']),
    authorizedAt: r['authorized_at'] === null ? null : Number(r['authorized_at']),
    revokedAt: r['revoked_at'] === null ? null : Number(r['revoked_at']),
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
    try { this.db.exec(SCHEMA); }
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
      // Idempotent retry: same owner already authorized, same tuple.
      return { ok: true, record: rowToRecord(active) };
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
         (id, wallet_address, agent_id, network, state, challenge_id, created_at, authorized_at, revoked_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?, ?, NULL)`,
    ).run(id, walletAddress, agentId, network, challengeId, nowSec, nowSec);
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
    if (existing !== undefined) return { ok: true, record: rowToRecord(existing), idempotent: true };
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

  isAuthorized(walletAddress: string, agentId: string, network: string): boolean {
    const row = this.db.prepare(
      "SELECT 1 AS ok FROM owner_authorizations WHERE wallet_address = ? AND agent_id = ? AND network = ? AND state = 'active'",
    ).get(walletAddress, agentId, network);
    return row !== undefined;
  }

  getActive(walletAddress: string, agentId: string, network: string): OwnerAuthorizationRow | null {
    const row = this.db.prepare(
      "SELECT * FROM owner_authorizations WHERE wallet_address = ? AND agent_id = ? AND network = ? AND state = 'active'",
    ).get(walletAddress, agentId, network) as Record<string, unknown> | undefined;
    return row === undefined ? null : rowToRecord(row);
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
