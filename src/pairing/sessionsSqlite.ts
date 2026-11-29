/**
 * SQLite-backed session state (T3).
 *
 * One connection to the same shared state database as the pairing and
 * permission backends (`AGENTTRUST_STATE_DB`). The `sessions` and
 * `session_events` tables come from the v2 migration (`persistentState.ts`).
 * Only the secret's SHA-256 hash is stored — the raw secret never reaches
 * this file. Multi-statement mutations run inside one transaction, so a
 * session record and its audit event are written atomically.
 */
import { openStateDb } from './persistentState.js';
import type { DatabaseSync } from 'node:sqlite';
import type { SessionBackend, SessionEvent, SessionRecord } from './sessions.js';

export class SqliteSessionBackend implements SessionBackend {
  private readonly db: DatabaseSync;
  private txDepth = 0;

  /** `path` is the SQLite file, or `:memory:` for tests that never reopen. */
  constructor(path: string) {
    this.db = openStateDb(path);
  }

  close(): void {
    this.db.close();
  }

  /**
   * Run `fn` inside a single writer transaction. Nested calls join the
   * outer transaction (SQLite has no nested transactions); a throw anywhere
   * rolls the whole thing back.
   */
  transact<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      this.txDepth = 0;
      return out;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      this.txDepth = 0;
      throw e;
    }
  }

  getSession(id: string): SessionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? toRecord(row) : undefined;
  }

  listSessions(filters: {
    walletAddress?: string;
    agentId?: string;
    network?: string;
    pairingId?: string;
  } = {}): SessionRecord[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filters.walletAddress !== undefined) {
      where.push('wallet_address = ?');
      params.push(filters.walletAddress);
    }
    if (filters.agentId !== undefined) {
      where.push('agent_id = ?');
      params.push(filters.agentId);
    }
    if (filters.network !== undefined) {
      where.push('network = ?');
      params.push(filters.network);
    }
    if (filters.pairingId !== undefined) {
      where.push('pairing_id = ?');
      params.push(filters.pairingId);
    }
    const sql = `SELECT * FROM sessions${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at`;
    return (this.db.prepare(sql).all(...params) as Record<string, unknown>[]).map(toRecord);
  }

  putSession(record: SessionRecord): void {
    this.db
      .prepare(
        `INSERT INTO sessions
           (id, secret_hash, wallet_address, agent_id, network, pairing_id,
            status, created_at, expires_at, revoked_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET
           secret_hash=excluded.secret_hash,
           wallet_address=excluded.wallet_address,
           agent_id=excluded.agent_id,
           network=excluded.network,
           pairing_id=excluded.pairing_id,
           status=excluded.status,
           created_at=excluded.created_at,
           expires_at=excluded.expires_at,
           revoked_at=excluded.revoked_at`,
      )
      .run(
        record.id,
        record.secretHash,
        record.walletAddress,
        record.agentId,
        record.network,
        record.pairingId,
        record.status,
        record.createdAt,
        record.expiresAt,
        record.revokedAt,
      );
  }

  revokeSession(id: string, nowSec: number): boolean {
    const out = this.db
      .prepare(`UPDATE sessions SET status = 'revoked', revoked_at = ? WHERE id = ? AND status = 'active'`)
      .run(nowSec, id) as { changes: number };
    return out.changes === 1;
  }

  revokeSessionsForWallet(
    walletAddress: string,
    opts: { agentId?: string; network?: string; nowSec: number },
  ): number {
    const where: string[] = ['wallet_address = ?', "status = 'active'"];
    const params: (string | number)[] = [walletAddress];
    if (opts.agentId !== undefined) {
      where.push('agent_id = ?');
      params.push(opts.agentId);
    }
    if (opts.network !== undefined) {
      where.push('network = ?');
      params.push(opts.network);
    }
    const out = this.db
      .prepare(`UPDATE sessions SET status = 'revoked', revoked_at = ? WHERE ${where.join(' AND ')}`)
      .run(opts.nowSec, ...params) as { changes: number };
    return out.changes;
  }

  revokeSessionsForPairing(pairingId: string, nowSec: number): number {
    const out = this.db
      .prepare(`UPDATE sessions SET status = 'revoked', revoked_at = ? WHERE pairing_id = ? AND status = 'active'`)
      .run(nowSec, pairingId) as { changes: number };
    return out.changes;
  }

  markExpired(id: string, _nowSec: number): boolean {
    const out = this.db
      .prepare(`UPDATE sessions SET status = 'expired' WHERE id = ? AND status = 'active'`)
      .run(id) as { changes: number };
    return out.changes === 1;
  }

  logEvent(event: SessionEvent): void {
    this.db
      .prepare(
        `INSERT INTO session_events
           (at, session_id, wallet_address, agent_id, network, action, detail)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(event.at, event.sessionId, event.walletAddress, event.agentId, event.network, event.action, event.detail);
  }

  events(sessionId?: string): SessionEvent[] {
    const rows =
      sessionId === undefined
        ? (this.db.prepare('SELECT * FROM session_events ORDER BY seq').all() as Record<string, unknown>[])
        : (this.db
            .prepare('SELECT * FROM session_events WHERE session_id = ? ORDER BY seq')
            .all(sessionId) as Record<string, unknown>[]);
    return rows.map((r) => ({
      at: r['at'] as number,
      sessionId: r['session_id'] as string,
      walletAddress: r['wallet_address'] as string,
      agentId: r['agent_id'] as string,
      network: r['network'] as string,
      action: r['action'] as string,
      detail: r['detail'] as string,
    }));
  }
}

function toRecord(row: Record<string, unknown>): SessionRecord {
  return {
    id: row['id'] as string,
    secretHash: row['secret_hash'] as string,
    walletAddress: row['wallet_address'] as string,
    agentId: row['agent_id'] as string,
    network: row['network'] as string,
    pairingId: row['pairing_id'] as string,
    status: row['status'] as SessionRecord['status'],
    createdAt: row['created_at'] as number,
    expiresAt: row['expires_at'] as number,
    revokedAt: row['revoked_at'] as number | null,
  };
}
