/**
 * Durable A2A task records (SQLite, via node:sqlite).
 *
 * The A2A spec (§3.7) leaves persistence as an implementation choice and
 * warns clients MUST NOT rely on it unless negotiated. AgentTrust DOES
 * persist: every task and every state transition is recorded durably in the
 * same state DB file the pairing server uses (explicit path, see the
 * launcher), so a task and its payment evidence
 * survive a restart and are queryable alongside the wallet/permission
 * records.
 *
 * Tables (created idempotently; additive, never destructive):
 *   a2a_tasks — one row per task: ids, agents, wallet, skill, payment
 *     status + evidence (digest, tx hash, block, facilitator record ref),
 *     the offered requirements (for settlement verification), the A2A task
 *     state, and the full serialized A2A Task JSON.
 *   a2a_task_events — one row per state transition (from → to, payment
 *     status, detail, timestamp): the durable audit trail of the lifecycle.
 *
 * Payment status values: not_required (free skill) | required (merchant
 * demanded payment) | submitted (client sent a signed payload) | settled
 * (facilitator confirmed settlement + tx hash) | failed (payment refused,
 * rejected, invalid, or unsettled).
 */

import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { openSharedDatabase } from '../core/sharedDatabase.js';
import type { Task, TaskState } from './types.js';

export type A2APaymentStatus = 'not_required' | 'required' | 'submitted' | 'settled' | 'failed';

export interface A2ATaskRecord {
  taskId: string;
  contextId: string | null;
  callerAgentId: string;
  providerAgentId: string;
  walletId: string | null;
  skillId: string;
  paymentStatus: A2APaymentStatus;
  paymentDigest: string | null;
  txHash: string | null;
  block: number | null;
  facilitatorRecordRef: string | null;
  taskState: TaskState;
  /**
   * How the settled payment's caller-asserted attribution was checked:
   * 'verified' = the facilitator's own payment list carries this payment
   * under the asserted agent/wallet (or its detail record matched);
   * 'caller-asserted' = no such confirmation exists (list unavailable,
   * or no matching row) — the attribution is what the caller claimed,
   * never verified. Null = no attribution was asserted or no settlement.
   */
  attributionStatus: 'verified' | 'caller-asserted' | null;
  /** Offered PaymentRequirements JSON (paid tasks only) — needed to verify the settlement. */
  requirementsJson: string | null;
  /** Full serialized A2A Task JSON. */
  taskJson: string;
  createdAt: string;
  updatedAt: string;
}

export interface A2ATaskEvent {
  seq: number;
  taskId: string;
  fromState: string | null;
  toState: string;
  paymentStatus: A2APaymentStatus;
  detail: string;
  createdAt: string;
}

export interface A2ATaskStoreOptions {
  /** Path to the SQLite file (the pairing server's state DB), or ':memory:' for tests. */
  path: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS a2a_tasks (
  task_id                TEXT PRIMARY KEY,
  context_id             TEXT,
  caller_agent_id        TEXT NOT NULL,
  provider_agent_id      TEXT NOT NULL,
  wallet_id              TEXT,
  skill_id               TEXT NOT NULL,
  payment_status         TEXT NOT NULL,
  payment_digest         TEXT,
  tx_hash                TEXT,
  block                  INTEGER,
  facilitator_record_ref TEXT,
  task_state             TEXT NOT NULL,
  attribution_status     TEXT,
  requirements_json      TEXT,
  task_json              TEXT NOT NULL,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_a2a_tasks_caller ON a2a_tasks(caller_agent_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_a2a_tasks_provider ON a2a_tasks(provider_agent_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_a2a_tasks_state ON a2a_tasks(task_state, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_a2a_tasks_payment ON a2a_tasks(payment_status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_a2a_tasks_digest ON a2a_tasks(payment_digest);
CREATE TABLE IF NOT EXISTS a2a_task_events (
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id        TEXT NOT NULL,
  from_state     TEXT,
  to_state       TEXT NOT NULL,
  payment_status TEXT NOT NULL,
  detail         TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  FOREIGN KEY (task_id) REFERENCES a2a_tasks(task_id)
);
CREATE INDEX IF NOT EXISTS idx_a2a_task_events_task ON a2a_task_events(task_id, seq);
`;

function rowToRecord(row: Record<string, unknown>): A2ATaskRecord {
  return {
    taskId: String(row['task_id']),
    contextId: (row['context_id'] as string | null) ?? null,
    callerAgentId: String(row['caller_agent_id']),
    providerAgentId: String(row['provider_agent_id']),
    walletId: (row['wallet_id'] as string | null) ?? null,
    skillId: String(row['skill_id']),
    paymentStatus: row['payment_status'] as A2APaymentStatus,
    paymentDigest: (row['payment_digest'] as string | null) ?? null,
    txHash: (row['tx_hash'] as string | null) ?? null,
    block: (row['block'] as number | null) ?? null,
    facilitatorRecordRef: (row['facilitator_record_ref'] as string | null) ?? null,
    taskState: row['task_state'] as TaskState,
    attributionStatus: (row['attribution_status'] as 'verified' | 'caller-asserted' | null) ?? null,
    requirementsJson: (row['requirements_json'] as string | null) ?? null,
    taskJson: String(row['task_json']),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
  };
}

export class A2ATaskStore {
  private readonly db: DatabaseSync;

  constructor(opts: A2ATaskStoreOptions) {
    this.db = openSharedDatabase(opts.path);
    // Multi-process access: the pairing server mounts this same store (on
    // the same state DB file) while the A2A server writes to it, so the
    // two processes may both hold the file open. Mirror the pairing
    // server's connection settings (src/pairing/persistentState.ts): WAL
    // so readers never block writers, synchronous FULL for durability,
    // and busy_timeout so a contending writer waits instead of failing at
    // once with "database is locked".
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = FULL');
    this.db.exec('PRAGMA busy_timeout = 5000');
    // node:sqlite leaves foreign keys off by default, so the task_events
    // reference to a2a_tasks would otherwise accept orphan rows. There is
    // no delete path today, but an event for a missing task must fail
    // instead of silently orphaning. The pragma is per-connection, so it
    // is set here for every store open.
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec(SCHEMA);
    // Additive column for databases created before it existed in the
    // schema (CREATE TABLE IF NOT EXISTS never alters an existing
    // table). A duplicate-column failure means the column is already
    // there; any other failure is real and must surface.
    try {
      this.db.exec('ALTER TABLE a2a_tasks ADD COLUMN attribution_status TEXT');
    } catch (e) {
      if (!/duplicate column/i.test((e as Error).message)) throw e;
    }
  }

  close(): void {
    this.db.close();
  }

  /**
   * Run a function inside one SQLite transaction (node:sqlite has no
   * `transaction()` helper — BEGIN/COMMIT via exec). Rolls back on any error.
   */
  private runInTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* nothing to roll back */
      }
      throw e;
    }
  }

  /** Create a task row + its initial event, atomically. */
  create(input: {
    task: Task;
    callerAgentId: string;
    providerAgentId: string;
    walletId?: string | null;
    skillId: string;
    paymentStatus: A2APaymentStatus;
    requirementsJson?: string | null;
    now?: string;
  }): A2ATaskRecord {
    const now = input.now ?? new Date().toISOString();
    const record: A2ATaskRecord = {
      taskId: input.task.id,
      contextId: input.task.contextId ?? null,
      callerAgentId: input.callerAgentId,
      providerAgentId: input.providerAgentId,
      walletId: input.walletId ?? null,
      skillId: input.skillId,
      paymentStatus: input.paymentStatus,
      paymentDigest: null,
      txHash: null,
      block: null,
      facilitatorRecordRef: null,
      taskState: input.task.status.state,
      attributionStatus: null,
      requirementsJson: input.requirementsJson ?? null,
      taskJson: JSON.stringify(input.task),
      createdAt: now,
      updatedAt: now,
    };
    const insert = this.db.prepare(
      `INSERT INTO a2a_tasks
         (task_id, context_id, caller_agent_id, provider_agent_id, wallet_id, skill_id,
          payment_status, payment_digest, tx_hash, block, facilitator_record_ref,
          task_state, requirements_json, task_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const event = this.db.prepare(
      `INSERT INTO a2a_task_events (task_id, from_state, to_state, payment_status, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    this.runInTx(() => {
      insert.run(
        record.taskId, record.contextId, record.callerAgentId, record.providerAgentId,
        record.walletId, record.skillId, record.paymentStatus, record.paymentDigest,
        record.txHash, record.block, record.facilitatorRecordRef, record.taskState,
        record.requirementsJson, record.taskJson, record.createdAt, record.updatedAt,
      );
      event.run(record.taskId, null, record.taskState, record.paymentStatus, 'task created', now);
    });
    return record;
  }

  get(taskId: string): A2ATaskRecord | null {
    const row = this.db
      .prepare('SELECT * FROM a2a_tasks WHERE task_id = ?')
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? rowToRecord(row) : null;
  }

  /** Parse the stored full A2A Task JSON for a row (null when unparseable). */
  taskOf(record: A2ATaskRecord): Task | null {
    try {
      const parsed: unknown = JSON.parse(record.taskJson);
      return parsed && typeof parsed === 'object' ? (parsed as Task) : null;
    } catch {
      return null;
    }
  }

  /**
   * Update a task row (state and/or payment evidence) + append a transition
   * event, atomically. `task` replaces the stored full Task JSON when given.
   * Returns the updated record, or null when the task does not exist.
   *
   * Unconditional: the caller is responsible for having checked the state
   * first. State transitions that must not lose a race (completion,
   * cancellation, the payment-submission claim) use {@link updateIf}.
   */
  update(
    taskId: string,
    patch: {
      task?: Task;
      taskState?: TaskState;
      paymentStatus?: A2APaymentStatus;
      paymentDigest?: string | null;
      txHash?: string | null;
      block?: number | null;
      facilitatorRecordRef?: string | null;
      walletId?: string | null;
      attributionStatus?: 'verified' | 'caller-asserted' | null;
      requirementsJson?: string | null;
      detail: string;
      now?: string;
    },
  ): A2ATaskRecord | null {
    const current = this.get(taskId);
    if (!current) return null;
    const now = patch.now ?? new Date().toISOString();
    return this.runInTx(() => this.writeUpdate(current, patch, now));
  }

  /**
   * Conditional update (compare-and-swap): apply `patch` only when the
   * stored row still matches every `expected` predicate. The read and the
   * write run inside one BEGIN IMMEDIATE transaction, so two writers
   * serialize — the second sees the first's committed state and its
   * predicate fails instead of overwriting it. Returns the updated record,
   * or null when the task does not exist or an expectation failed (the
   * caller then re-reads the record to learn the winning state). The
   * transition event is appended only when the update applied.
   */
  updateIf(
    taskId: string,
    patch: {
      task?: Task;
      taskState?: TaskState;
      paymentStatus?: A2APaymentStatus;
      paymentDigest?: string | null;
      txHash?: string | null;
      block?: number | null;
      facilitatorRecordRef?: string | null;
      walletId?: string | null;
      attributionStatus?: 'verified' | 'caller-asserted' | null;
      requirementsJson?: string | null;
      detail: string;
      now?: string;
    },
    expected: {
      taskState?: TaskState | TaskState[];
      paymentStatus?: A2APaymentStatus | A2APaymentStatus[];
    },
  ): A2ATaskRecord | null {
    const now = patch.now ?? new Date().toISOString();
    return this.runInTx(() => {
      const current = this.get(taskId);
      if (!current) return null;
      const matches = <T>(value: T, want: T | T[] | undefined): boolean =>
        want === undefined || (Array.isArray(want) ? want.includes(value) : want === value);
      if (!matches(current.taskState, expected.taskState)) return null;
      if (!matches(current.paymentStatus, expected.paymentStatus)) return null;
      return this.writeUpdate(current, patch, now);
    });
  }

  /** Build the next record from a patch and write it + the event. Caller holds the transaction. */
  private writeUpdate(
    current: A2ATaskRecord,
    patch: {
      task?: Task;
      taskState?: TaskState;
      paymentStatus?: A2APaymentStatus;
      paymentDigest?: string | null;
      txHash?: string | null;
      block?: number | null;
      facilitatorRecordRef?: string | null;
      walletId?: string | null;
      attributionStatus?: 'verified' | 'caller-asserted' | null;
      requirementsJson?: string | null;
      detail: string;
    },
    now: string,
  ): A2ATaskRecord {
    const next: A2ATaskRecord = {
      ...current,
      taskState: patch.taskState ?? current.taskState,
      paymentStatus: patch.paymentStatus ?? current.paymentStatus,
      paymentDigest: patch.paymentDigest !== undefined ? patch.paymentDigest : current.paymentDigest,
      txHash: patch.txHash !== undefined ? patch.txHash : current.txHash,
      block: patch.block !== undefined ? patch.block : current.block,
      facilitatorRecordRef:
        patch.facilitatorRecordRef !== undefined ? patch.facilitatorRecordRef : current.facilitatorRecordRef,
      walletId: patch.walletId !== undefined ? patch.walletId : current.walletId,
      attributionStatus:
        patch.attributionStatus !== undefined ? patch.attributionStatus : current.attributionStatus,
      requirementsJson: patch.requirementsJson !== undefined ? patch.requirementsJson : current.requirementsJson,
      taskJson: patch.task !== undefined ? JSON.stringify(patch.task) : current.taskJson,
      updatedAt: now,
    };
    const upd = this.db.prepare(
      `UPDATE a2a_tasks SET task_state = ?, payment_status = ?, payment_digest = ?,
         tx_hash = ?, block = ?, facilitator_record_ref = ?, wallet_id = ?,
         attribution_status = ?, requirements_json = ?, task_json = ?, updated_at = ? WHERE task_id = ?`,
    );
    const event = this.db.prepare(
      `INSERT INTO a2a_task_events (task_id, from_state, to_state, payment_status, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    upd.run(
      next.taskState, next.paymentStatus, next.paymentDigest, next.txHash, next.block,
      next.facilitatorRecordRef, next.walletId, next.attributionStatus, next.requirementsJson, next.taskJson,
      next.updatedAt, current.taskId,
    );
    event.run(current.taskId, current.taskState, next.taskState, next.paymentStatus, patch.detail, now);
    return next;
  }

  /** Record payment evidence on a task (digest, tx hash, block, facilitator ref). */
  recordPayment(
    taskId: string,
    payment: {
      paymentStatus: A2APaymentStatus;
      paymentDigest?: string | null;
      txHash?: string | null;
      block?: number | null;
      facilitatorRecordRef?: string | null;
      attributionStatus?: 'verified' | 'caller-asserted' | null;
      detail: string;
      now?: string;
    },
  ): A2ATaskRecord | null {
    return this.update(taskId, {
      paymentStatus: payment.paymentStatus,
      paymentDigest: payment.paymentDigest,
      txHash: payment.txHash,
      block: payment.block,
      facilitatorRecordRef: payment.facilitatorRecordRef,
      attributionStatus: payment.attributionStatus,
      detail: payment.detail,
      now: payment.now,
    });
  }

  /** Queryable list: newest first. All filters are exact matches. */
  list(opts: {
    callerAgentId?: string;
    providerAgentId?: string;
    taskState?: TaskState;
    paymentStatus?: A2APaymentStatus;
    contextId?: string;
    limit?: number;
    offset?: number;
  } = {}): { records: A2ATaskRecord[]; total: number } {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (opts.callerAgentId !== undefined) {
      where.push('caller_agent_id = ?');
      params.push(opts.callerAgentId);
    }
    if (opts.providerAgentId !== undefined) {
      where.push('provider_agent_id = ?');
      params.push(opts.providerAgentId);
    }
    if (opts.taskState !== undefined) {
      where.push('task_state = ?');
      params.push(opts.taskState);
    }
    if (opts.paymentStatus !== undefined) {
      where.push('payment_status = ?');
      params.push(opts.paymentStatus);
    }
    if (opts.contextId !== undefined) {
      where.push('context_id = ?');
      params.push(opts.contextId);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS n FROM a2a_tasks ${whereSql}`)
      .get(...params) as Record<string, unknown>;
    const total = Number(totalRow['n'] ?? 0);
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const offset = Math.max(opts.offset ?? 0, 0);
    const rows = this.db
      .prepare(`SELECT * FROM a2a_tasks ${whereSql} ORDER BY updated_at DESC, task_id ASC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Array<Record<string, unknown>>;
    return { records: rows.map(rowToRecord), total };
  }

  /** The durable transition history for one task, oldest first. */
  events(taskId: string): A2ATaskEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM a2a_task_events WHERE task_id = ? ORDER BY seq ASC')
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      seq: Number(r['seq']),
      taskId: String(r['task_id']),
      fromState: (r['from_state'] as string | null) ?? null,
      toState: String(r['to_state']),
      paymentStatus: r['payment_status'] as A2APaymentStatus,
      detail: String(r['detail']),
      createdAt: String(r['created_at']),
    }));
  }
}
