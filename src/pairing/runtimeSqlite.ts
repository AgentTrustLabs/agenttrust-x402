/**
 * SQLite-backed runtime registry (PR5).
 *
 * One connection to the shared state database (AGENTTRUST_STATE_DB). The
 * `agent_runtimes` and `runtime_events` tables come from the v3 migration in
 * persistentState.ts. Mutations are single writer transactions, so a
 * heartbeat's sequence advance and lease extension are atomic against
 * concurrent heartbeats from other instances.
 *
 * Nothing secret is stored except the credential's SHA-256 hash; the raw
 * secret never reaches this file, any log, or any API response.
 */
import { openStateDb } from './persistentState.js';
import type { DatabaseSync } from 'node:sqlite';
import type { RuntimeBackend, RuntimeEventRecord, RuntimeInstanceRecord } from './runtimeRegistry.js';

function toInstance(row: Record<string, unknown>): RuntimeInstanceRecord {
  return {
    runtimeId: String(row['runtime_id']),
    agentId: String(row['agent_id']),
    ownerWalletAddress: String(row['owner_wallet_address']),
    network: String(row['network']),
    runtimeVersion: String(row['runtime_version']),
    protocolVersion: String(row['protocol_version']),
    capabilities: JSON.parse(String(row['capabilities'])) as string[],
    secretHash: String(row['secret_hash']),
    status: row['status'] === 'revoked' ? 'revoked' : 'active',
    registeredAt: Number(row['registered_at']),
    startedAt: Number(row['started_at']),
    lastHeartbeatAt: row['last_heartbeat_at'] === null ? null : Number(row['last_heartbeat_at']),
    leaseExpiresAt: row['lease_expires_at'] === null ? null : Number(row['lease_expires_at']),
    lastSequence: row['last_sequence'] === null ? null : Number(row['last_sequence']),
    lastHealth: (row['last_health'] as RuntimeInstanceRecord['lastHealth']) ?? null,
    lastDetail: row['last_detail'] === null ? null : String(row['last_detail']),
    updatedAt: Number(row['updated_at']),
    revokedAt: row['revoked_at'] === null ? null : Number(row['revoked_at']),
  };
}

export class SqliteRuntimeBackend implements RuntimeBackend {
  private readonly db: DatabaseSync;
  private txDepth = 0;

  constructor(path: string) {
    this.db = openStateDb(path);
  }

  close(): void {
    this.db.close();
  }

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

  getInstance(runtimeId: string): RuntimeInstanceRecord | undefined {
    const row = this.db.prepare('SELECT * FROM agent_runtimes WHERE runtime_id = ?').get(runtimeId) as Record<string, unknown> | undefined;
    return row ? toInstance(row) : undefined;
  }

  listInstances(filter: { agentId?: string; ownerWalletAddress?: string }): RuntimeInstanceRecord[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.agentId !== undefined) {
      where.push('agent_id = ?');
      params.push(filter.agentId);
    }
    if (filter.ownerWalletAddress !== undefined) {
      where.push('owner_wallet_address = ?');
      params.push(filter.ownerWalletAddress);
    }
    const sql = 'SELECT * FROM agent_runtimes' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY registered_at, runtime_id';
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map(toInstance);
  }

  putInstance(record: RuntimeInstanceRecord): void {
    this.db
      .prepare(
        `INSERT INTO agent_runtimes (
           runtime_id, agent_id, owner_wallet_address, network, runtime_version, protocol_version,
           capabilities, secret_hash, status, registered_at, started_at, last_heartbeat_at,
           lease_expires_at, last_sequence, last_health, last_detail, updated_at, revoked_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(runtime_id) DO UPDATE SET
           runtime_version = excluded.runtime_version,
           protocol_version = excluded.protocol_version,
           capabilities = excluded.capabilities,
           status = excluded.status,
           started_at = excluded.started_at,
           last_heartbeat_at = excluded.last_heartbeat_at,
           lease_expires_at = excluded.lease_expires_at,
           last_sequence = excluded.last_sequence,
           last_health = excluded.last_health,
           last_detail = excluded.last_detail,
           updated_at = excluded.updated_at,
           revoked_at = excluded.revoked_at`,
      )
      .run(
        record.runtimeId, record.agentId, record.ownerWalletAddress, record.network,
        record.runtimeVersion, record.protocolVersion, JSON.stringify(record.capabilities),
        record.secretHash, record.status, record.registeredAt, record.startedAt,
        record.lastHeartbeatAt, record.leaseExpiresAt, record.lastSequence,
        record.lastHealth, record.lastDetail, record.updatedAt, record.revokedAt,
      );
  }

  logEvent(event: RuntimeEventRecord): void {
    this.db
      .prepare(
        `INSERT INTO runtime_events (at, runtime_id, agent_id, owner_wallet_address, network, action, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(event.at, event.runtimeId, event.agentId, event.ownerWalletAddress, event.network, event.action, event.detail.slice(0, 512));
  }

  eventsForOwner(ownerWalletAddress: string, limit: number): RuntimeEventRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM runtime_events WHERE owner_wallet_address = ? ORDER BY seq DESC LIMIT ?')
      .all(ownerWalletAddress, limit) as Record<string, unknown>[];
    return rows.map((row) => ({
      at: Number(row['at']),
      runtimeId: String(row['runtime_id']),
      agentId: String(row['agent_id']),
      ownerWalletAddress: String(row['owner_wallet_address']),
      network: String(row['network']),
      action: row['action'] as RuntimeEventRecord['action'],
      detail: String(row['detail']),
    }));
  }
}
