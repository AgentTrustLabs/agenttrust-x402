/**
 * SQLite-backed permission state.
 *
 * Durable implementation of the `PermissionBackend` interface from
 * `permissions.ts`. Shares the state database (see `persistentState.ts`)
 * with the pairing backend; each backend opens its own connection to the
 * same file, which is safe under WAL + `busy_timeout`.
 *
 * Durability contract:
 *   - Grants (limits, allowlist, policy, flags), daily/period spending
 *     totals, reservations, and approval tokens all survive close/reopen.
 *   - A restart never resets spending: totals are read from the database,
 *     and re-granting preserves the existing accounting (the grant upsert
 *     touches only the permission row, never the child tables).
 *   - Reservations keep finalize / release / retain semantics, and the
 *     status transitions are part of the same transaction as the spending
 *     update, so a crash cannot finalize without recording the spend.
 *   - A consumed approval cannot be replayed after restart: consumption is
 *     a conditional `UPDATE ... WHERE status = 'approved' AND expires_at >= ?`
 *     whose affected-row count is the single-use proof. Two concurrent
 *     consumes (even from two connections) leave exactly one winner.
 *   - `checkAndReserve`'s read-check-write runs inside one `BEGIN IMMEDIATE`
 *     transaction, so two concurrent reservations cannot together exceed a
 *     limit.
 *   - Money is integer microCCD stored as TEXT (decimal). No float, no JS
 *     number, anywhere in the amount path.
 *   - Challenges are NOT stored here (see `persistentState.ts`): they are
 *     ephemeral 300-second nonces held in memory by `PermissionManager`.
 *
 * Fail-closed: every method throws on a storage error; callers never fall
 * back to in-memory state. No private key material is ever stored here.
 */

import { openStateDb } from './persistentState.js';
import type { DatabaseSync } from 'node:sqlite';
import {
  reservationExpiresAt,
  type ActivityEvent,
  type AgentPermission,
  type PaymentApproval,
  type PermissionBackend,
} from './permissions.js';

export class SqlitePermissionBackend implements PermissionBackend {
  private readonly db: DatabaseSync;
  private txDepth = 0;

  /** `path` is the SQLite file, or `:memory:` for tests that never reopen. */
  constructor(path: string) {
    this.db = openStateDb(path);
    this.ensureExpiresAtColumn();
    this.ensureReservationExpiresAtColumn();
  }

  /**
   * The `permissions.expires_at` column is added here (guarded by
   * PRAGMA table_info) rather than in `persistentState.ts`: the schema
   * file is owned by another module, and the column is
   * additive — existing databases gain it on first open, new databases
   * get it from the same path. A future migration that adds the column
   * in `persistentState.ts` is safe: this check skips the ALTER when
   * the column already exists.
   */
  private ensureExpiresAtColumn(): void {
    const cols = this.db.prepare('PRAGMA table_info(permissions)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'expires_at')) {
      this.db.exec('ALTER TABLE permissions ADD COLUMN expires_at INTEGER');
    }
  }

  /**
   * Same guarded-add pattern for `reservations.expires_at`: the
   * reservation expiry (unix seconds) is stored with the record, so
   * the expiry survives a process restart and the startup reclaim can
   * act on rows written by an earlier process. Legacy rows (NULL)
   * fall back to createdAt + TTL when assembled.
   */
  private ensureReservationExpiresAtColumn(): void {
    const cols = this.db.prepare('PRAGMA table_info(reservations)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'expires_at')) {
      this.db.exec('ALTER TABLE reservations ADD COLUMN expires_at INTEGER');
    }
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

  getPermission(walletAddress: string, agentId: string, network: string): AgentPermission | undefined {
    return this.transact(() => {
      const row = this.db
        .prepare('SELECT * FROM permissions WHERE wallet_address = ? AND agent_id = ? AND network = ?')
        .get(walletAddress, agentId, network) as Record<string, unknown> | undefined;
      if (!row) return undefined;
      return this.assemble(row);
    });
  }

  listPermissions(walletAddress?: string): AgentPermission[] {
    return this.transact(() => {
      const rows =
        walletAddress === undefined
          ? (this.db.prepare('SELECT * FROM permissions ORDER BY created_at').all() as Record<string, unknown>[])
          : (this.db
              .prepare('SELECT * FROM permissions WHERE wallet_address = ? ORDER BY created_at')
              .all(walletAddress) as Record<string, unknown>[]);
      return rows.map((r) => this.assemble(r));
    });
  }

  /**
   * Full upsert of a permission and its children (daily spent, reservations,
   * approvals). Upsert-only: nothing is ever deleted, so an approval that
   * exists without a permission row is untouched. Callers run this inside
   * `transact` for multi-step flows; standalone it starts its own
   * transaction (depth-aware).
   */
  savePermission(p: AgentPermission): void {
    this.transact(() => {
      this.db
        .prepare(
          `INSERT INTO permissions
             (wallet_address, agent_id, network, pairing_id, enabled, paused, revoked,
              per_tx_micro_ccd, daily_micro_ccd, period_micro_ccd, period_seconds,
              recipient_allowlist, policy, expires_at, created_at, updated_at, period_start, period_spent_micro_ccd)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(wallet_address, agent_id, network) DO UPDATE SET
             pairing_id=excluded.pairing_id,
             enabled=excluded.enabled, paused=excluded.paused, revoked=excluded.revoked,
             per_tx_micro_ccd=excluded.per_tx_micro_ccd,
             daily_micro_ccd=excluded.daily_micro_ccd,
             period_micro_ccd=excluded.period_micro_ccd,
             period_seconds=excluded.period_seconds,
             recipient_allowlist=excluded.recipient_allowlist,
             policy=excluded.policy,
             expires_at=excluded.expires_at,
             updated_at=excluded.updated_at,
             period_start=excluded.period_start,
             period_spent_micro_ccd=excluded.period_spent_micro_ccd`,
        )
        .run(
          p.walletAddress,
          p.agentId,
          p.network,
          p.pairingId,
          p.enabled ? 1 : 0,
          p.paused ? 1 : 0,
          p.revoked ? 1 : 0,
          p.limits.perTxMicroCcd === null ? null : p.limits.perTxMicroCcd.toString(),
          p.limits.dailyMicroCcd === null ? null : p.limits.dailyMicroCcd.toString(),
          p.limits.periodMicroCcd === null ? null : p.limits.periodMicroCcd.toString(),
          p.limits.periodSeconds,
          p.recipientAllowlist === null ? null : JSON.stringify(p.recipientAllowlist),
          p.policy,
          p.expiresAt ?? null,
          p.createdAt,
          p.updatedAt,
          p.periodStart,
          p.periodSpent.toString(),
        );
      const upsertDaily = this.db.prepare(
        `INSERT INTO daily_spent (wallet_address, agent_id, network, day_key, amount_micro_ccd)
         VALUES (?,?,?,?,?)
         ON CONFLICT(wallet_address, agent_id, network, day_key) DO UPDATE SET
           amount_micro_ccd=excluded.amount_micro_ccd`,
      );
      for (const [dayKey, amount] of p.dailySpent) {
        upsertDaily.run(p.walletAddress, p.agentId, p.network, dayKey, amount.toString());
      }
      const upsertReservation = this.db.prepare(
        `INSERT INTO reservations (id, wallet_address, agent_id, network, amount_micro_ccd, created_at, expires_at, status)
         VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET
           amount_micro_ccd=excluded.amount_micro_ccd,
           created_at=excluded.created_at,
           expires_at=excluded.expires_at,
           status=excluded.status`,
      );
      for (const [id, r] of p.reservations) {
        upsertReservation.run(
          id,
          p.walletAddress,
          p.agentId,
          p.network,
          r.amount.toString(),
          r.createdAt,
          r.expiresAt ?? reservationExpiresAt(r.createdAt),
          r.status,
        );
      }
      for (const a of p.approvals.values()) {
        this.upsertApprovalRow(a);
      }
    });
  }

  getApproval(id: string): PaymentApproval | undefined {
    const row = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? toApproval(row) : undefined;
  }

  findApprovalByToken(token: string): PaymentApproval | undefined {
    const row = this.db.prepare('SELECT * FROM approvals WHERE token = ?').get(token) as
      | Record<string, unknown>
      | undefined;
    return row ? toApproval(row) : undefined;
  }

  listApprovals(walletAddress: string, agentId: string, network: string): PaymentApproval[] {
    const rows = this.db
      .prepare('SELECT * FROM approvals WHERE wallet_address = ? AND agent_id = ? AND network = ? ORDER BY created_at')
      .all(walletAddress, agentId, network) as Record<string, unknown>[];
    return rows.map(toApproval);
  }

  saveApproval(a: PaymentApproval): void {
    this.transact(() => {
      this.upsertApprovalRow(a);
    });
  }

  /**
   * Atomic single-use transition: the status moves only if it is still
   * `expectedStatus` and the approval has not expired (`now <= expires_at`).
   * Returns true only when exactly one row moved — that row count is the
   * proof no concurrent caller consumed the same approval first.
   */
  transitionApproval(
    id: string,
    expectedStatus: PaymentApproval['status'],
    toStatus: PaymentApproval['status'],
    token: string | null,
    now: number,
  ): boolean {
    const info = this.db
      .prepare(
        `UPDATE approvals SET status = ?, token = ?
         WHERE id = ? AND status = ? AND expires_at >= ?`,
      )
      .run(toStatus, token, id, expectedStatus, now);
    return info.changes === 1;
  }

  logActivity(e: ActivityEvent): void {
    this.db
      .prepare(
        `INSERT INTO permission_activity (at, kind, wallet_address, agent_id, network, detail)
         VALUES (?,?,?,?,?,?)`,
      )
      .run(e.at, e.kind, e.walletAddress, e.agentId, e.network, e.detail);
  }

  activity(limit = 100): ActivityEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM permission_activity ORDER BY seq DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[];
    return rows
      .map((r) => ({
        at: Number(r['at']),
        kind: r['kind'] as ActivityEvent['kind'],
        walletAddress: String(r['wallet_address']),
        agentId: String(r['agent_id']),
        network: String(r['network']),
        detail: String(r['detail']),
      }))
      .reverse();
  }

  private upsertApprovalRow(a: PaymentApproval): void {
    this.db
      .prepare(
        `INSERT INTO approvals
           (id, wallet_address, agent_id, network, recipient, amount_micro_ccd,
            context, created_at, expires_at, status, token, param_hash)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET
           status=excluded.status,
           token=excluded.token,
           expires_at=excluded.expires_at`,
      )
      .run(
        a.id,
        a.walletAddress,
        a.agentId,
        a.network,
        a.recipient,
        a.amountMicroCcd,
        a.context,
        a.createdAt,
        a.expiresAt,
        a.status,
        a.token,
        a.paramHash,
      );
  }

  /** Assemble a full permission object (row + children) from one permission row. */
  private assemble(row: Record<string, unknown>): AgentPermission {
    const walletAddress = String(row['wallet_address']);
    const agentId = String(row['agent_id']);
    const network = String(row['network']);
    const dailySpent = new Map<string, bigint>();
    for (const r of this.db
      .prepare('SELECT day_key, amount_micro_ccd FROM daily_spent WHERE wallet_address = ? AND agent_id = ? AND network = ?')
      .all(walletAddress, agentId, network) as Record<string, unknown>[]) {
      dailySpent.set(String(r['day_key']), BigInt(String(r['amount_micro_ccd'])));
    }
    const reservations = new Map<string, { amount: bigint; createdAt: number; expiresAt: number; status: 'pending' | 'finalized' | 'released' | 'retained' }>();
    for (const r of this.db
      .prepare('SELECT id, amount_micro_ccd, created_at, expires_at, status FROM reservations WHERE wallet_address = ? AND agent_id = ? AND network = ?')
      .all(walletAddress, agentId, network) as Record<string, unknown>[]) {
      const createdAt = Number(r['created_at']);
      reservations.set(String(r['id']), {
        amount: BigInt(String(r['amount_micro_ccd'])),
        createdAt,
        // Legacy rows (NULL) fall back to createdAt + TTL.
        expiresAt: r['expires_at'] === null || r['expires_at'] === undefined ? reservationExpiresAt(createdAt) : Number(r['expires_at']),
        status: r['status'] as 'pending' | 'finalized' | 'released' | 'retained',
      });
    }
    const approvals = new Map<string, PaymentApproval>();
    for (const a of this.listApprovals(walletAddress, agentId, network)) {
      approvals.set(a.id, a);
    }
    return {
      pairingId: String(row['pairing_id']),
      agentId,
      walletAddress,
      network,
      enabled: Number(row['enabled']) === 1,
      paused: Number(row['paused']) === 1,
      revoked: Number(row['revoked']) === 1,
      limits: {
        perTxMicroCcd: row['per_tx_micro_ccd'] === null ? null : BigInt(String(row['per_tx_micro_ccd'])),
        dailyMicroCcd: row['daily_micro_ccd'] === null ? null : BigInt(String(row['daily_micro_ccd'])),
        periodMicroCcd: row['period_micro_ccd'] === null ? null : BigInt(String(row['period_micro_ccd'])),
        periodSeconds: (row['period_seconds'] as number | null) ?? null,
      },
      recipientAllowlist:
        row['recipient_allowlist'] === null ? null : (JSON.parse(String(row['recipient_allowlist'])) as string[]),
      policy: row['policy'] as AgentPermission['policy'],
      expiresAt: row['expires_at'] === null || row['expires_at'] === undefined ? null : Number(row['expires_at']),
      createdAt: Number(row['created_at']),
      updatedAt: Number(row['updated_at']),
      dailySpent,
      periodStart: Number(row['period_start']),
      periodSpent: BigInt(String(row['period_spent_micro_ccd'])),
      reservations,
      approvals,
    };
  }
}

function toApproval(row: Record<string, unknown>): PaymentApproval {
  return {
    id: String(row['id']),
    walletAddress: String(row['wallet_address']),
    agentId: String(row['agent_id']),
    network: String(row['network']),
    recipient: String(row['recipient']),
    amountMicroCcd: String(row['amount_micro_ccd']),
    context: String(row['context']),
    createdAt: Number(row['created_at']),
    expiresAt: Number(row['expires_at']),
    status: row['status'] as PaymentApproval['status'],
    token: (row['token'] as string | null) ?? null,
    paramHash: String(row['param_hash']),
  };
}
