/**
 * SQLite-backed pairing state.
 *
 * Durable implementation of the `PairingBackend` interface from
 * `pairing.ts`. Shares the state database (see `persistentState.ts`) with
 * the permission backend; each backend opens its own connection to the same
 * file, which is safe under WAL + `busy_timeout`.
 *
 * Durability contract:
 *   - Pairing records and the audit event log survive close/reopen.
 *   - Revocation is a state change on the row, never a delete: a revoked
 *     pairing stays revoked after restart.
 *   - The already-paired guard is enforced by the partial unique index
 *     `ux_pairings_active_agent` as well as by the read check, so two
 *     concurrent verifyAndPair calls for the same agent cannot both land.
 *   - `putPairing` is an upsert on the record id, mirroring the in-memory
 *     `Map.set` semantics: re-pairing the same agent/address/network in the
 *     same second (the id is content-derived) replaces the revoked record,
 *     exactly as the in-memory store did. The audit event log preserves the
 *     history of both pairings.
 *   - Challenges are NOT stored here (see `persistentState.ts`): they are
 *     ephemeral 300-second nonces held in memory by `PairingStore`, and a
 *     restart invalidates them fail-closed.
 *
 * Fail-closed: every method throws on a storage error; callers never fall
 * back to in-memory state. No private key material is ever stored here —
 * only public addresses, network ids, and audit events.
 */

import { openStateDb } from './persistentState.js';
import type { DatabaseSync } from 'node:sqlite';
import type { PairingBackend, PairingEvent, PairingRecord } from './pairing.js';

export class SqlitePairingBackend implements PairingBackend {
  private readonly db: DatabaseSync;

  /** `path` is the SQLite file, or `:memory:` for tests that never reopen. */
  constructor(path: string) {
    this.db = openStateDb(path);
  }

  close(): void {
    this.db.close();
  }

  getPairing(id: string): PairingRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM pairings WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? toRecord(row) : undefined;
  }

  listPairings(agentId?: string): PairingRecord[] {
    const rows =
      agentId === undefined
        ? (this.db.prepare('SELECT * FROM pairings ORDER BY created_at').all() as Record<string, unknown>[])
        : (this.db
            .prepare('SELECT * FROM pairings WHERE agent_id = ? ORDER BY created_at')
            .all(agentId) as Record<string, unknown>[]);
    return rows.map(toRecord);
  }

  findPaired(agentId: string, network: string): PairingRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM pairings WHERE agent_id = ? AND network = ? AND state = 'paired' LIMIT 1")
      .get(agentId, network) as Record<string, unknown> | undefined;
    return row ? toRecord(row) : undefined;
  }

  putPairing(p: PairingRecord): void {
    this.db
      .prepare(
        `INSERT INTO pairings
           (id, agent_id, wallet_address, network, state, challenge_id,
            created_at, verified_at, paired_at, revoked_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET
           agent_id=excluded.agent_id,
           wallet_address=excluded.wallet_address,
           network=excluded.network,
           state=excluded.state,
           challenge_id=excluded.challenge_id,
           created_at=excluded.created_at,
           verified_at=excluded.verified_at,
           paired_at=excluded.paired_at,
           revoked_at=excluded.revoked_at`,
      )
      .run(
        p.id,
        p.agentId,
        p.walletAddress,
        p.network,
        p.state,
        p.challengeId,
        p.createdAt,
        p.verifiedAt,
        p.pairedAt,
        p.revokedAt,
      );
  }

  logEvent(e: PairingEvent): void {
    this.db
      .prepare(
        `INSERT INTO pairing_events (at, pairing_id, agent_id, wallet_address, network, action, detail)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(e.at, e.pairingId, e.agentId, e.walletAddress, e.network, e.action, e.detail);
  }

  audit(): PairingEvent[] {
    const rows = this.db.prepare('SELECT * FROM pairing_events ORDER BY seq').all() as Record<string, unknown>[];
    return rows.map((r) => ({
      at: Number(r['at']),
      pairingId: String(r['pairing_id']),
      agentId: String(r['agent_id']),
      walletAddress: String(r['wallet_address']),
      network: String(r['network']),
      action: r['action'] as PairingEvent['action'],
      detail: String(r['detail']),
    }));
  }
}

function toRecord(row: Record<string, unknown>): PairingRecord {
  return {
    id: String(row['id']),
    agentId: String(row['agent_id']),
    walletAddress: String(row['wallet_address']),
    network: String(row['network']),
    state: row['state'] as PairingRecord['state'],
    challengeId: String(row['challenge_id']),
    createdAt: Number(row['created_at']),
    verifiedAt: (row['verified_at'] as number | null) ?? null,
    pairedAt: (row['paired_at'] as number | null) ?? null,
    revokedAt: (row['revoked_at'] as number | null) ?? null,
  };
}
