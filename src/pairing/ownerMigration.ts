/**
 * Owner migration for one agent.
 *
 * Re-keys the wallet record and the permission-family rows of a single
 * agent from the recorded owner to the registry owner, resolved live from
 * the registry for that token. The target owner is never a flag and never
 * a configured constant: it comes from the injected registry resolver,
 * and the run refuses before any write when resolution fails, the
 * resolved owner equals the source, or the resolved owner differs from
 * an explicitly expected value.
 *
 * Live paths need an explicit live-execution guard on top of that.
 * A path under a known live state directory refuses in every mode
 * unless the operator passes --allow-live together with an
 * --expect-owner pin; a live apply or rollback additionally requires
 * --confirm-live with the plan hash printed by a prior dry-run
 * against the same data, recomputed at execution time — a stale plan
 * from different data cannot authorize the run. A live dry-run needs
 * no confirmation: it opens the databases read-only and writes
 * nothing, so it is the safe step that produces the hash. See
 * computePlanHash and authorizeLiveExecution.
 *
 * Two files, no shared transaction. The apply order is deliberate:
 *
 *   1. migration record (state DB, own transaction) — the run is
 *      recorded before any row moves, so an interrupted run is detected
 *      and resumed instead of repeated blindly;
 *   2. wallet DB phase (one transaction) — a single-row update with the
 *      smallest failure surface;
 *   3. state DB phase (one transaction) — permission, daily spent,
 *      reservation and approval re-keys, the owner-authorization
 *      supersede, and the record flip to applied. The supersede moves
 *      the old owner's row to 'superseded' with provenance; NO grant
 *      row is created for the new owner — after migration the new
 *      owner has no owner authorization until they complete authorize
 *      with a valid signature through the existing holder-signed
 *      authorize flow.
 *   4. provisioning DB phase (one transaction, best-effort consistency)
 *      — only when the file exists; a missing file is a recorded skip,
 *      never a created file.
 *
 * The wallet phase runs first because its failure surface is one row:
 * when the state phase then fails, its transaction rolls back whole and
 * the only drift is that one wallet row, whose compensating revert is a
 * single update. Either split state fails closed for payments (no
 * permission row answers for the wallet record's owner), and every
 * split state is detectable from the record plus row state and resumable
 * by re-running apply — resume decisions are made from row state, never
 * from the recorded phase alone.
 *
 * Crash windows: between the record write and the wallet phase, no row
 * has moved; between the wallet commit and the state phase, the wallet
 * names the new owner while the state still keys the old one (payments
 * fail closed for both owners); inside either phase transaction, a crash
 * rolls the phase back whole. Between the state commit and the
 * provisioning phase, the core migration is applied and only the
 * consistency copy is stale; a re-run completes it.
 *
 * The owner-authorization row for the old owner is never revoked by this
 * module: it moves to the distinct non-active state 'superseded' with
 * the migration id and timestamp recorded on the row, and it stays in
 * the database as history with every other column preserved. A holder
 * signed revoke stays a holder action through the existing revoke flow.
 * Rollback restores a row this migration superseded to 'active' and
 * re-keys the rows back; it creates no grant row and deletes no grant
 * row it did not itself create. A grant row a holder has since created
 * for the new owner blocks rollback outright: rollback refuses before
 * any write with `rollback_refused_holder_grant_active`. The one
 * exception is a row left over from earlier code that created grants automatically, whose
 * challenge starts with `owner-migration:`: that row was created by
 * the migration itself, so rollback may still delete it, as before.
 *
 * Nothing here touches pairings, sessions, pairing events, permission
 * activity, wallet events or provisioning events: those name the pairing
 * signer or are append-only history, not the owner. No other agent's
 * rows move: every statement filters by agent id and owner, and the
 * other-agent guard asserts the row counts for every other agent are
 * identical before and after each phase.
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ensureOwnerAuthorizationSchema,
  supportsSupersededState,
} from './ownerAuthorization.js';

export type OwnerMigrationMode = 'dry-run' | 'apply' | 'rollback';

/** Registry owner resolution, injected so tests can substitute a fixture. */
export type RegistryOwnerResolver = (
  agentId: string,
  network: string,
) => Promise<{ ok: true; ownerAccount: string } | { ok: false; reason: string }>;

export interface OwnerMigrationOptions {
  agentId: string;
  fromOwner: string;
  stateDbPath: string;
  walletDbPath: string;
  provisioningDbPath?: string | null;
  /** Network of the agent's rows. Defaults to the wallet row's network. */
  network?: string | null;
  /** Optional pin: the resolved registry owner must equal this. */
  expectOwner?: string | null;
  /**
   * Explicit live-execution opt-in (see the live-execution guard):
   * without it, a path under a live state directory refuses in every
   * mode, including dry-run.
   */
  allowLive?: boolean;
  /**
   * Plan confirmation for a live apply/rollback: the plan hash printed
   * by a prior dry-run against the same data. Required on live paths
   * for apply/rollback; when supplied on any path it must equal the
   * hash recomputed from the current data, so a stale plan from
   * different data cannot authorize the run.
   */
  confirmLive?: string | null;
  mode: OwnerMigrationMode;
  resolveRegistryOwner: RegistryOwnerResolver;
  now?: () => number;
  /**
   * Test-only fault injection: when set, the named phase throws an
   * `OwnerMigrationError` with reason `fault_injected_<phase>` without
   * committing that phase's writes, and the operation reports failure.
   * Never set by the CLI (no flag, no env) and never reachable from any
   * HTTP route: only a direct caller of runOwnerMigration — i.e. a test
   * — can pass it. Phase names are the apply phases (record, wallet,
   * state, provisioning) and the rollback phases (state-rollback,
   * wallet-rollback, provisioning-rollback, record-flip). 'record' is
   * the apply record phase only; in rollback mode it never fires.
   */
  injectFaultAt?: OwnerMigrationFaultPhase;
}

/** Phases the test-only fault hook can target (see injectFaultAt). */
export type OwnerMigrationFaultPhase =
  | 'record'
  | 'wallet'
  | 'state'
  | 'provisioning'
  | 'state-rollback'
  | 'wallet-rollback'
  | 'provisioning-rollback'
  | 'record-flip';

export interface MigrationCountLine {
  table: string;
  keyedFromBefore: number;
  keyedToBefore: number;
  keyedFromAfter: number;
  keyedToAfter: number;
  note: string;
}

export type OwnerMigrationOutcome =
  | 'planned'
  | 'applied'
  | 'already-migrated'
  | 'rolled-back'
  | 'nothing-to-rollback';

export interface OwnerMigrationReport {
  migrationId: string | null;
  agentId: string;
  fromOwner: string;
  toOwner: string;
  network: string;
  mode: OwnerMigrationMode;
  outcome: OwnerMigrationOutcome;
  reason: string | null;
  /**
   * Canonical plan hash (see computePlanHash): the dry-run prints it,
   * and a live apply/rollback must confirm it.
   */
  planHash: string;
  counts: MigrationCountLine[];
  phases: Array<{ phase: string; result: string }>;
  otherAgentsUnchanged: boolean;
  provisioning: string;
  notes: string[];
}

/** Refusal or failure with a stable machine-readable reason. */
export class OwnerMigrationError extends Error {
  readonly reason: string;
  /** True when at least one phase committed before the failure. */
  readonly partial: boolean;
  constructor(reason: string, message: string, partial = false) {
    super(message);
    this.name = 'OwnerMigrationError';
    this.reason = reason;
    this.partial = partial;
  }
}

function refuse(reason: string, message: string): never {
  throw new OwnerMigrationError(reason, message, false);
}

function failPartial(reason: string, message: string): never {
  throw new OwnerMigrationError(reason, message, true);
}

/**
 * Challenge prefix of the grant row earlier code created
 * automatically (`owner-migration:<migrationId>`). Current code never
 * creates such a row; the prefix survives only so rollback can tell a
 * leftover migration-created row (deletable) from a holder-signed grant
 * (rollback refuses, see rollbackMigration).
 */
const LEGACY_MIGRATION_CHALLENGE_PREFIX = 'owner-migration:';

const FAULT_PHASES: ReadonlySet<string> = new Set([
  'record',
  'wallet',
  'state',
  'provisioning',
  'state-rollback',
  'wallet-rollback',
  'provisioning-rollback',
  'record-flip',
]);

/**
 * The test-only fault error for one phase. `partial` reports whether
 * this run already committed a phase before the fault: false for the
 * first phase of a run (record in apply, state-rollback in rollback),
 * true once an earlier phase of this run committed.
 */
function faultError(phase: OwnerMigrationFaultPhase, partial: boolean): OwnerMigrationError {
  return new OwnerMigrationError(`fault_injected_${phase}`, `test-only fault injected at ${phase}`, partial);
}

function isFaultError(e: unknown): e is OwnerMigrationError {
  return e instanceof OwnerMigrationError && e.reason.startsWith('fault_injected_');
}

/** Throws the injected fault when the caller asked to fault this phase. */
function maybeInjectFault(ctx: Ctx, phase: OwnerMigrationFaultPhase, partial: boolean): void {
  if (ctx.opts.injectFaultAt === phase) throw faultError(phase, partial);
}

/**
 * Paths a migration must never write to without the live-execution
 * guard. A resolved --state-db / --wallet-db / --provisioning-db
 * under any of these is a live path.
 *
 * The list is explicit and complete for the deployments on this host:
 * the d1d3 staging state directory, the e2e staging (production)
 * state directory, the owner-private directory, and the hatch state
 * directory. A future deployment directory is NOT covered until it is
 * added here — the guard can only protect paths it knows, so adding a
 * new live state directory without adding it to this list fails open
 * for that directory.
 *
 * Matching is by canonical path and by data identity, never by
 * environment name or by a flag the operator could pass:
 *
 *   - Canonical path: symlinks are resolved (including a dangling
 *     final link) and symlinked parents are resolved through the
 *     longest existing ancestor, so a symlink, a `..` spelling, or a
 *     symlinked parent directory pointing into a live directory is
 *     still a live path. `resolve()` alone does none of this.
 *   - Data identity: a hard link to a live database file has a
 *     non-live lexical path but is the same file, so the guard also
 *     compares device + inode against every file directly under a
 *     live state directory. A scratch copy is a different inode and
 *     is unaffected.
 *
 * Live-execution guard, two stages, both refusing before any write:
 *
 * Stage 1 — before any database is opened or the registry is called:
 * a live path without --allow-live refuses with
 * `live_path_refused`, and a live path with --allow-live but no
 * --expect-owner pin refuses with `live_expect_owner_required`.
 * The pin's value is checked where the registry owner is resolved:
 * it must equal the registry owner at execution time
 * (`registry_owner_unexpected`).
 *
 * Stage 2 — after the plan is computed from the current data: a live
 * apply/rollback additionally requires --confirm-live to equal the
 * plan hash recomputed from the current data
 * (`live_plan_hash_required` / `live_plan_hash_mismatch`). A live
 * dry-run needs no confirmation: it opens the databases read-only
 * and writes nothing, so planning against live data is safe — and
 * it is the step that produces the hash the apply confirms. When
 * --confirm-live is supplied on any path it is checked against the
 * recomputed hash, so the same confirmation logic is exercised on
 * scratch copies.
 *
 * The plan hash covers exactly the plan identity: agent, source and
 * registry-resolved target owners, network, wallet id, sender
 * address, and the per-table row counts. It excludes the mode (the
 * same dry-run hash authorizes an apply or a rollback from the same
 * data), timestamps, random ids, and the other-agent guard counts
 * (asserted within the run, not part of the plan identity).
 */
export const LIVE_PATH_GUARDS = Object.freeze([
  '/home/ubuntu/agenttrust-d1d3-staging/state/',
  '/home/ubuntu/agenttrust-e2e-staging/state/',
  '/home/agenttrust-owner/',
  '/home/hatch/agenttrust-state/',
]);

/**
 * Canonical form of a path for guard matching. Symlinks are resolved
 * — the final component through a readlink loop, which also handles a
 * dangling link whose target does not exist — and symlinked parents
 * are resolved through the longest existing ancestor. Never throws
 * for a missing path: it falls back to the lexical form.
 */
function canonicalPath(p: string): string {
  let current = resolve(p);
  // Resolve one symlink at a time, wherever it sits in the path. The
  // longest prefix that exists (by lstat, so a dangling link counts)
  // decides: if it is a symlink, substitute its target and retry with
  // the remaining tail. realpathSync alone cannot do this — it throws
  // on a dangling link, so a symlinked parent whose target does not
  // exist yet would fall back to the lexical spelling and slip past
  // the guard. A prefix that exists and is not a symlink is resolved
  // with realpathSync (covering symlinks above it); a fully missing
  // tail stays lexical under that resolved ancestor.
  for (let depth = 0; depth < 40; depth++) {
    let prefix = current;
    const tail: string[] = [];
    let st;
    for (;;) {
      try {
        st = lstatSync(prefix);
        break;
      } catch {
        const parent = dirname(prefix);
        if (parent === prefix) return current;
        tail.unshift(basename(prefix));
        prefix = parent;
      }
    }
    if (st.isSymbolicLink()) {
      current = resolve(dirname(prefix), readlinkSync(prefix), ...tail);
      continue;
    }
    try {
      const real = realpathSync(prefix);
      return tail.length === 0 ? real : join(real, ...tail);
    } catch {
      return tail.length === 0 ? prefix : join(prefix, ...tail);
    }
  }
  return current;
}

/**
 * True when the path names a live database (or a live state
 * directory itself): the canonical path is under a guard directory,
 * or the file is the same file — same device + inode — as a file
 * directly under a guard directory (a hard link to a live database).
 * A missing path is decided by the prefix check alone; unreadable
 * guard directories are skipped, never fatal. The guard list is a
 * parameter only so tests can point the predicate at fixture
 * directories they create and remove themselves; production callers
 * always use the default live directories.
 */
export function isLivePath(p: string, guards: readonly string[] = LIVE_PATH_GUARDS): boolean {
  const abs = canonicalPath(p);
  for (const g of guards) {
    const guard = `${canonicalPath(g)}/`;
    if (abs === guard.slice(0, -1) || abs.startsWith(guard)) return true;
  }
  try {
    const st = statSync(abs);
    if (!st.isFile()) return false;
    const identity = `${st.dev}:${st.ino}`;
    for (const g of guards) {
      let entries: string[];
      try {
        entries = readdirSync(g);
      } catch {
        continue;
      }
      for (const entry of entries) {
        try {
          const fst = statSync(join(g, entry));
          if (fst.isFile() && `${fst.dev}:${fst.ino}` === identity) return true;
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* missing path: the prefix check above already decided */
  }
  return false;
}

/** Version tag of the canonical plan-hash input. */
export const PLAN_HASH_VERSION = 'agent-migration-plan/v1';

/** The plan identity a plan hash is computed from. */
export interface PlanHashInput {
  agentId: string;
  fromOwner: string;
  toOwner: string;
  network: string;
  walletId: string;
  accountAddress: string | null;
  permissions: number;
  dailySpent: number;
  reservations: number;
  approvals: number;
  ownerAuthActiveFrom: number;
  ownerAuthRevokedFrom: boolean;
  provisioningAttempts: number;
}

/**
 * Canonical SHA-256 of a plan identity. Fixed field order, one
 * `key=value` line per field joined by `\n`, no timestamps, no random
 * ids, no mode: the same data always hashes the same way, and any
 * change to the data changes the hash. A line break in a string field
 * would break the canonical form, so it is rejected outright.
 */
export function computePlanHash(input: PlanHashInput): string {
  const strings = [
    input.agentId,
    input.fromOwner,
    input.toOwner,
    input.network,
    input.walletId,
    input.accountAddress ?? '',
  ];
  for (const v of strings) {
    if (v.includes('\n') || v.includes('\r')) {
      throw new Error('plan hash input must not contain a line break');
    }
  }
  const lines = [
    PLAN_HASH_VERSION,
    `agent_id=${input.agentId}`,
    `from_owner=${input.fromOwner}`,
    `to_owner=${input.toOwner}`,
    `network=${input.network}`,
    `wallet_id=${input.walletId}`,
    `account_address=${input.accountAddress ?? ''}`,
    `permissions=${input.permissions}`,
    `daily_spent=${input.dailySpent}`,
    `reservations=${input.reservations}`,
    `approvals=${input.approvals}`,
    `owner_auth_active_from=${input.ownerAuthActiveFrom}`,
    `owner_auth_revoked_from=${input.ownerAuthRevokedFrom ? 1 : 0}`,
    `provisioning_attempts=${input.provisioningAttempts}`,
  ];
  return createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex');
}

export interface LiveExecutionGateInput {
  /** True when any database path of this run is a live path. */
  livePath: boolean;
  allowLive: boolean;
  mode: OwnerMigrationMode;
  confirmLive?: string | null;
  planHash: string;
  expectOwner?: string | null;
}

export type LiveExecutionGateResult =
  | { ok: true }
  | { ok: false; reason: string; message: string };

/**
 * Pure live-execution gate decision (stage 2). No filesystem or
 * registry access: given whether the run touches a live path, the
 * operator's flags, the mode, and the plan hash recomputed from the
 * current data, it decides whether the run may proceed. Stage 1
 * (validateInputs) applies the flag and pin-presence refusals before
 * any database is opened; this function re-checks them here so the
 * full decision is testable in isolation.
 */
export function authorizeLiveExecution(args: LiveExecutionGateInput): LiveExecutionGateResult {
  const confirm = args.confirmLive ?? null;
  if (!args.livePath) {
    if (confirm !== null && confirm !== args.planHash) {
      return { ok: false, reason: 'live_plan_hash_mismatch', message: 'the supplied plan confirmation does not match the plan hash recomputed from the current data; re-run the dry-run against the current data' };
    }
    return { ok: true };
  }
  if (!args.allowLive) {
    return { ok: false, reason: 'live_path_refused', message: 'refusing a live path without --allow-live' };
  }
  if (args.expectOwner === null || args.expectOwner === undefined || args.expectOwner === '') {
    return { ok: false, reason: 'live_expect_owner_required', message: 'a live path requires --expect-owner pinning the registry owner' };
  }
  if (args.mode === 'dry-run') {
    // Read-only planning: no confirmation needed, but a supplied one
    // must still match the data it was computed from.
    if (confirm !== null && confirm !== args.planHash) {
      return { ok: false, reason: 'live_plan_hash_mismatch', message: 'the supplied plan confirmation does not match the plan hash recomputed from the current data; re-run the dry-run against the current data' };
    }
    return { ok: true };
  }
  if (confirm === null || confirm === '') {
    return { ok: false, reason: 'live_plan_hash_required', message: 'a live apply/rollback requires --confirm-live with the plan hash printed by a prior dry-run against the same data' };
  }
  if (confirm !== args.planHash) {
    return { ok: false, reason: 'live_plan_hash_mismatch', message: 'the supplied plan confirmation does not match the plan hash recomputed from the current data; re-run the dry-run against the current data' };
  }
  return { ok: true };
}

const ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{50,60}$/;

/** State tables re-keyed by (wallet_address, agent_id, network). */
const STATE_TABLES = ['permissions', 'daily_spent', 'reservations', 'approvals'] as const;

const MIGRATION_RECORD_SCHEMA = `
CREATE TABLE IF NOT EXISTS owner_migrations (
  migration_id TEXT PRIMARY KEY,
  agent_id     TEXT NOT NULL,
  from_owner   TEXT NOT NULL,
  to_owner     TEXT NOT NULL,
  network      TEXT NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('applying', 'applied', 'rolled_back', 'failed')),
  phase        TEXT NOT NULL,
  steps_json   TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS ix_owner_migrations_agent ON owner_migrations (agent_id, network);
`;

function isTokenId(agentId: string): boolean {
  if (!/^[0-9]+$/.test(agentId)) return false;
  const n = Number(agentId);
  return Number.isSafeInteger(n) && n >= 1 && n <= 0xffffffff;
}

function openDb(path: string, readOnly: boolean): DatabaseSync {
  const db = new DatabaseSync(path, readOnly ? { readOnly: true } : {});
  db.exec('PRAGMA synchronous = FULL');
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare(`SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(name) as { c: number } | undefined;
  return Number(row?.c ?? 0) > 0;
}

function countKeyed(
  db: DatabaseSync,
  table: string,
  ownerColumn: string,
  owner: string,
  agentId: string,
  network: string,
): number {
  const row = db
    .prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${ownerColumn} = ? AND agent_id = ? AND network = ?`)
    .get(owner, agentId, network) as { c: number } | undefined;
  return Number(row?.c ?? 0);
}

function countOtherAgents(db: DatabaseSync, table: string, agentId: string): number {
  const row = db
    .prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE agent_id != ?`)
    .get(agentId) as { c: number } | undefined;
  return Number(row?.c ?? 0);
}

function transact(db: DatabaseSync, fn: () => void): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    fn();
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
}

function describeError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

interface MigrationRecord {
  migrationId: string;
  agentId: string;
  fromOwner: string;
  toOwner: string;
  network: string;
  state: 'applying' | 'applied' | 'rolled_back' | 'failed';
  phase: string;
  stepsJson: string;
  createdAt: number;
  completedAt: number | null;
}

function findRecord(
  db: DatabaseSync,
  agentId: string,
  fromOwner: string,
  toOwner: string,
  network: string,
): MigrationRecord | null {
  if (!tableExists(db, 'owner_migrations')) return null;
  const row = db
    .prepare(
      `SELECT * FROM owner_migrations
        WHERE agent_id = ? AND from_owner = ? AND to_owner = ? AND network = ?
        ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(agentId, fromOwner, toOwner, network) as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  return {
    migrationId: String(row['migration_id']),
    agentId: String(row['agent_id']),
    fromOwner: String(row['from_owner']),
    toOwner: String(row['to_owner']),
    network: String(row['network']),
    state: row['state'] as MigrationRecord['state'],
    phase: String(row['phase']),
    stepsJson: String(row['steps_json']),
    createdAt: Number(row['created_at']),
    completedAt: row['completed_at'] === null ? null : Number(row['completed_at']),
  };
}

/** Caller holds the transaction. Inserts or replaces the record row. */
function writeRecord(
  db: DatabaseSync,
  rec: MigrationRecord,
): void {
  db.exec(MIGRATION_RECORD_SCHEMA);
  db.prepare(
    `INSERT INTO owner_migrations
       (migration_id, agent_id, from_owner, to_owner, network, state, phase, steps_json, created_at, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(migration_id) DO UPDATE SET
       state = excluded.state, phase = excluded.phase, steps_json = excluded.steps_json,
       completed_at = excluded.completed_at`,
  ).run(
    rec.migrationId, rec.agentId, rec.fromOwner, rec.toOwner, rec.network,
    rec.state, rec.phase, rec.stepsJson, rec.createdAt, rec.completedAt,
  );
}

function findRecordById(db: DatabaseSync, migrationId: string): MigrationRecord | null {
  if (!tableExists(db, 'owner_migrations')) return null;
  const row = db
    .prepare(`SELECT * FROM owner_migrations WHERE migration_id = ?`)
    .get(migrationId) as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  return {
    migrationId: String(row['migration_id']),
    agentId: String(row['agent_id']),
    fromOwner: String(row['from_owner']),
    toOwner: String(row['to_owner']),
    network: String(row['network']),
    state: row['state'] as MigrationRecord['state'],
    phase: String(row['phase']),
    stepsJson: String(row['steps_json']),
    createdAt: Number(row['created_at']),
    completedAt: row['completed_at'] === null ? null : Number(row['completed_at']),
  };
}

function parseSteps(stepsJson: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(stepsJson);
    if (parsed !== null && typeof parsed === 'object') return parsed as Record<string, unknown>;
  } catch { /* corrupt steps are reported, never trusted */ }
  return {};
}

interface Plan {
  permissions: number;
  dailySpent: number;
  reservations: number;
  approvals: number;
  ownerAuthActiveFrom: number;
  ownerAuthRevokedFrom: boolean;
  provisioningAttempts: number;
  otherAgents: Record<string, number>;
}

/** Planned row count for a state table (table names differ from plan keys). */
function planCountForTable(plan: Plan, table: string): number {
  switch (table) {
    case 'permissions': return plan.permissions;
    case 'daily_spent': return plan.dailySpent;
    case 'reservations': return plan.reservations;
    case 'approvals': return plan.approvals;
    default: throw new Error(`unknown state table ${table}`);
  }
}

/**
 * Record-plan key for a state table. The record stores the plan under
 * camelCase keys (dailySpent) while the table is snake_case
 * (daily_spent): reading the record with the table name would miss
 * every multi-word table and a resumed rollback would compare against
 * a wrong expected count.
 */
function planKeyForTable(table: string): string {
  return table === 'daily_spent' ? 'dailySpent' : table;
}

interface Snapshot {
  keyed: Record<string, { from: number; to: number }>;
  walletOwner: string | null;
  ownerAuthActiveWallet: string | null;
  ownerAuthSupersededFrom: boolean;
  provisioningFrom: number;
  provisioningTo: number;
}

function captureSnapshot(
  stateDb: DatabaseSync,
  walletDb: DatabaseSync,
  provisioningDb: DatabaseSync | null,
  agentId: string,
  fromOwner: string,
  toOwner: string,
  network: string,
): Snapshot {
  const keyed: Record<string, { from: number; to: number }> = {};
  for (const table of STATE_TABLES) {
    keyed[table] = {
      from: countKeyed(stateDb, table, 'wallet_address', fromOwner, agentId, network),
      to: countKeyed(stateDb, table, 'wallet_address', toOwner, agentId, network),
    };
  }
  const walletRows = walletDb
    .prepare(`SELECT owner_wallet_address FROM agent_wallets WHERE agent_id = ? AND network = ?`)
    .all(agentId, network) as Record<string, unknown>[];
  return {
    keyed,
    walletOwner: walletRows.length === 1 ? String(walletRows[0]!['owner_wallet_address']) : null,
    ownerAuthActiveWallet: activeOwnerAuthWallet(stateDb, agentId, network),
    ownerAuthSupersededFrom: ownerAuthRowState(stateDb, fromOwner, agentId, network).state === 'superseded',
    provisioningFrom: provisioningDb !== null && tableExists(provisioningDb, 'provisioning_attempts')
      ? countKeyed(provisioningDb, 'provisioning_attempts', 'owner_wallet_address', fromOwner, agentId, network)
      : 0,
    provisioningTo: provisioningDb !== null && tableExists(provisioningDb, 'provisioning_attempts')
      ? countKeyed(provisioningDb, 'provisioning_attempts', 'owner_wallet_address', toOwner, agentId, network)
      : 0,
  };
}

interface CurrentState {
  walletOwner: string | null;
  walletId: string | null;
  accountAddress: string | null;
  /** Per state table: 'from' | 'to' | 'empty' | 'mixed'. */
  keying: Record<string, 'from' | 'to' | 'empty' | 'mixed'>;
  ownerAuthActiveWallet: string | null;
  ownerAuthSupersededFrom: boolean;
  ownerAuthRevokedFrom: boolean;
  provisioningFrom: number;
  provisioningTo: number;
  coreMigrated: boolean;
  coreAtFrom: boolean;
  mixedState: boolean;
}

interface Ctx {
  opts: OwnerMigrationOptions;
  nowSec: number;
  stateDb: DatabaseSync;
  walletDb: DatabaseSync;
  provisioningDb: DatabaseSync | null;
  provisioningPresent: boolean;
  network: string;
  walletId: string;
  accountAddress: string | null;
  toOwner: string;
  plan: Plan;
  planHash: string;
  record: MigrationRecord | null;
  snapshot: Snapshot;
  supportsSuperseded: boolean;
}

function newMigrationId(agentId: string, fromOwner: string, toOwner: string, nowSec: number): string {
  return `mig-${agentId}-${fromOwner.slice(0, 8)}-${toOwner.slice(0, 8)}-${nowSec}-${randomBytes(4).toString('hex')}`;
}

function buildSteps(ctx: Ctx, extra: Record<string, unknown>): string {
  return JSON.stringify({
    plan: {
      walletId: ctx.walletId,
      accountAddress: ctx.accountAddress,
      permissions: ctx.plan.permissions,
      dailySpent: ctx.plan.dailySpent,
      reservations: ctx.plan.reservations,
      approvals: ctx.plan.approvals,
      ownerAuthActiveFrom: ctx.plan.ownerAuthActiveFrom,
      ownerAuthRevokedFrom: ctx.plan.ownerAuthRevokedFrom,
      provisioningAttempts: ctx.plan.provisioningAttempts,
    },
    otherAgents: ctx.plan.otherAgents,
    ...extra,
  });
}

function activeOwnerAuthWallet(db: DatabaseSync, agentId: string, network: string): string | null {
  if (!tableExists(db, 'owner_authorizations')) return null;
  const row = db
    .prepare(
      `SELECT wallet_address FROM owner_authorizations WHERE agent_id = ? AND network = ? AND state = 'active'`,
    )
    .get(agentId, network) as Record<string, unknown> | undefined;
  return row === undefined ? null : String(row['wallet_address']);
}

function ownerAuthRowState(
  db: DatabaseSync,
  wallet: string,
  agentId: string,
  network: string,
): { state: string | null; supersededBy: string | null; challengeId: string | null } {
  if (!tableExists(db, 'owner_authorizations')) return { state: null, supersededBy: null, challengeId: null };
  // The provenance column predates the rebuild: a table whose CHECK still
  // lists only active/revoked has no superseded_by column, so probe the
  // columns instead of selecting it unconditionally.
  const cols = new Set(
    (db.prepare(`PRAGMA table_info(owner_authorizations)`).all() as Array<{ name: string }>)
      .map((c) => c.name),
  );
  const extra = cols.has('superseded_by') ? ', superseded_by' : '';
  const row = db
    .prepare(
      `SELECT state, challenge_id${extra} FROM owner_authorizations WHERE wallet_address = ? AND agent_id = ? AND network = ?`,
    )
    .get(wallet, agentId, network) as Record<string, unknown> | undefined;
  if (row === undefined) return { state: null, supersededBy: null, challengeId: null };
  return {
    state: String(row['state']),
    supersededBy: extra !== '' && typeof row['superseded_by'] === 'string' ? (row['superseded_by'] as string) : null,
    challengeId: typeof row['challenge_id'] === 'string' ? (row['challenge_id'] as string) : null,
  };
}

function readCurrentState(ctx: Ctx): CurrentState {
  const { stateDb, walletDb, agentId, network } = {
    stateDb: ctx.stateDb,
    walletDb: ctx.walletDb,
    agentId: ctx.opts.agentId,
    network: ctx.network,
  };
  const fromOwner = ctx.opts.fromOwner;
  const toOwner = ctx.toOwner;
  const walletRows = walletDb
    .prepare(`SELECT * FROM agent_wallets WHERE agent_id = ? AND network = ?`)
    .all(agentId, network) as Record<string, unknown>[];
  let walletOwner: string | null = null;
  let walletId: string | null = null;
  let accountAddress: string | null = null;
  if (walletRows.length === 1) {
    const r = walletRows[0]!;
    walletOwner = String(r['owner_wallet_address']);
    walletId = String(r['wallet_id']);
    accountAddress = r['account_address'] === null ? null : String(r['account_address']);
  } else if (walletRows.length > 1) {
    refuse('wallet_row_ambiguous', `agent ${agentId} has ${walletRows.length} wallet rows on ${network}; refusing`);
  }
  const keying: CurrentState['keying'] = {};
  for (const table of STATE_TABLES) {
    const from = countKeyed(stateDb, table, 'wallet_address', fromOwner, agentId, network);
    const to = countKeyed(stateDb, table, 'wallet_address', toOwner, agentId, network);
    keying[table] = from > 0 && to > 0 ? 'mixed' : to > 0 ? 'to' : from > 0 ? 'from' : 'empty';
  }
  const ownerAuthActiveWallet = activeOwnerAuthWallet(stateDb, agentId, network);
  const fromRow = ownerAuthRowState(stateDb, fromOwner, agentId, network);
  const provisioningFrom = ctx.provisioningDb !== null && tableExists(ctx.provisioningDb, 'provisioning_attempts')
    ? countKeyed(ctx.provisioningDb, 'provisioning_attempts', 'owner_wallet_address', fromOwner, agentId, network)
    : 0;
  const provisioningTo = ctx.provisioningDb !== null && tableExists(ctx.provisioningDb, 'provisioning_attempts')
    ? countKeyed(ctx.provisioningDb, 'provisioning_attempts', 'owner_wallet_address', toOwner, agentId, network)
    : 0;
  const tables = Object.values(keying);
  const allTo = tables.every((k) => k === 'to' || k === 'empty');
  const allFrom = tables.every((k) => k === 'from' || k === 'empty');
  const anyMixed = tables.some((k) => k === 'mixed');
  // Core migrated means the wallet and every state table name the new
  // owner and the old owner's row is out of 'active'. No grant row for
  // the new owner is required or expected: migration creates none, and
  // a holder-signed grant the new owner later creates through the
  // authorize flow is equally consistent with "migrated".
  const coreMigrated =
    walletOwner === toOwner &&
    allTo &&
    (fromRow.state === 'superseded' || fromRow.state === 'revoked' || fromRow.state === null) &&
    ownerAuthActiveWallet !== fromOwner;
  const coreAtFrom =
    walletOwner === fromOwner &&
    allFrom &&
    ownerAuthActiveWallet !== toOwner &&
    (fromRow.state === 'active' || fromRow.state === 'revoked' || fromRow.state === null);
  return {
    walletOwner,
    walletId,
    accountAddress,
    keying,
    ownerAuthActiveWallet,
    ownerAuthSupersededFrom: fromRow.state === 'superseded',
    ownerAuthRevokedFrom: fromRow.state === 'revoked',
    provisioningFrom,
    provisioningTo,
    coreMigrated,
    coreAtFrom,
    mixedState: anyMixed || (!allTo && !allFrom),
  };
}

function snapshotOtherAgents(ctx: Ctx): Record<string, number> {
  const out: Record<string, number> = {};
  for (const table of STATE_TABLES) {
    out[`state:${table}`] = countOtherAgents(ctx.stateDb, table, ctx.opts.agentId);
  }
  out['state:owner_authorizations'] = countOtherAgents(ctx.stateDb, 'owner_authorizations', ctx.opts.agentId);
  out['wallet:agent_wallets'] = countOtherAgents(ctx.walletDb, 'agent_wallets', ctx.opts.agentId);
  if (ctx.provisioningDb !== null && tableExists(ctx.provisioningDb, 'provisioning_attempts')) {
    out['provisioning:provisioning_attempts'] = countOtherAgents(ctx.provisioningDb, 'provisioning_attempts', ctx.opts.agentId);
  }
  return out;
}

function assertOtherAgentsUnchanged(ctx: Ctx): void {
  const now = snapshotOtherAgents(ctx);
  for (const [key, before] of Object.entries(ctx.plan.otherAgents)) {
    if (now[key] !== before) {
      throw new Error(`other-agent guard tripped on ${key}: ${before} rows before, ${now[key]} after`);
    }
  }
}

function countLines(ctx: Ctx, projected: boolean): MigrationCountLine[] {
  const lines: MigrationCountLine[] = [];
  const from = ctx.opts.fromOwner;
  const to = ctx.toOwner;
  const snap = ctx.snapshot;
  const live = projected ? null : readCurrentState(ctx);
  for (const table of STATE_TABLES) {
    const before = snap.keyed[table]!;
    const after = projected
      ? { from: 0, to: planCountForTable(ctx.plan, table) }
      : {
          from: countKeyed(ctx.stateDb, table, 'wallet_address', from, ctx.opts.agentId, ctx.network),
          to: countKeyed(ctx.stateDb, table, 'wallet_address', to, ctx.opts.agentId, ctx.network),
        };
    lines.push({
      table,
      keyedFromBefore: before.from,
      keyedToBefore: before.to,
      keyedFromAfter: after.from,
      keyedToAfter: after.to,
      note: 're-keyed wallet_address, all other columns unchanged',
    });
  }
  lines.push({
    table: 'agent_wallets',
    keyedFromBefore: snap.walletOwner === from ? 1 : 0,
    keyedToBefore: snap.walletOwner === to ? 1 : 0,
    keyedFromAfter: projected ? 0 : (live!.walletOwner === from ? 1 : 0),
    keyedToAfter: projected ? 1 : (live!.walletOwner === to ? 1 : 0),
    note: 'owner_wallet_address only; wallet_id, sender, keys, status, balance unchanged',
  });
  lines.push({
    table: 'owner_authorizations (active)',
    keyedFromBefore: snap.ownerAuthActiveWallet === from ? 1 : 0,
    keyedToBefore: snap.ownerAuthActiveWallet === to ? 1 : 0,
    keyedFromAfter: projected ? 0 : (live!.ownerAuthActiveWallet === from ? 1 : 0),
    keyedToAfter: projected ? 0 : (live!.ownerAuthActiveWallet === to ? 1 : 0),
    note: 'old row superseded; no grant is created — the new owner authorizes through the holder-signed authorize flow',
  });
  lines.push({
    table: 'owner_authorizations (superseded)',
    keyedFromBefore: snap.ownerAuthSupersededFrom ? 1 : 0,
    keyedToBefore: 0,
    keyedFromAfter: projected ? 1 : (live!.ownerAuthSupersededFrom ? 1 : 0),
    keyedToAfter: 0,
    note: 'old row kept as history; state only, never revoked',
  });
  if (ctx.provisioningPresent) {
    lines.push({
      table: 'provisioning_attempts',
      keyedFromBefore: snap.provisioningFrom,
      keyedToBefore: snap.provisioningTo,
      keyedFromAfter: projected ? 0 : live!.provisioningFrom,
      keyedToAfter: projected ? snap.provisioningFrom : live!.provisioningTo,
      note: 'consistency only; lookups are by wallet_id',
    });
  }
  return lines;
}

function makeReport(
  ctx: Ctx,
  outcome: OwnerMigrationOutcome,
  opts: {
    migrationId: string | null;
    phases: Array<{ phase: string; result: string }>;
    provisioning: string;
    notes: string[];
  },
  projected: boolean = ctx.opts.mode === 'dry-run',
): OwnerMigrationReport {
  const afterOther = snapshotOtherAgents(ctx);
  const otherAgentsUnchanged = Object.entries(ctx.plan.otherAgents)
    .every(([key, before]) => afterOther[key] === before);
  return {
    migrationId: opts.migrationId,
    agentId: ctx.opts.agentId,
    fromOwner: ctx.opts.fromOwner,
    toOwner: ctx.toOwner,
    network: ctx.network,
    mode: ctx.opts.mode,
    outcome,
    reason: null,
    counts: countLines(ctx, projected),
    phases: opts.phases,
    otherAgentsUnchanged,
    provisioning: opts.provisioning,
    notes: opts.notes,
    planHash: ctx.planHash,
  };
}

function markRecordFailed(ctx: Ctx, migrationId: string, phase: string, error: unknown): void {
  try {
    transact(ctx.stateDb, () => {
      const rec = findRecordById(ctx.stateDb, migrationId);
      if (rec === null) return;
      writeRecord(ctx.stateDb, {
        ...rec,
        state: 'failed',
        phase,
        stepsJson: buildSteps(ctx, { error: describeError(error) }),
        completedAt: null,
      });
    });
  } catch { /* the failure record must not mask the original error */ }
}

function runProvisioningPhase(ctx: Ctx, direction: 'apply' | 'rollback'): number {
  if (ctx.provisioningDb === null) return 0;
  // Test-only fault hook: the fault is thrown before any provisioning
  // write, so the caller's failure path runs exactly as for a real
  // provisioning failure (apply reports provisioning 'failed' with the
  // core applied; rollback fails the phase).
  if (ctx.opts.injectFaultAt === (direction === 'apply' ? 'provisioning' : 'provisioning-rollback')) {
    throw faultError(direction === 'apply' ? 'provisioning' : 'provisioning-rollback', true);
  }
  const db = ctx.provisioningDb;
  if (!tableExists(db, 'provisioning_attempts')) return 0;
  const from = direction === 'apply' ? ctx.opts.fromOwner : ctx.toOwner;
  const to = direction === 'apply' ? ctx.toOwner : ctx.opts.fromOwner;
  let moved = 0;
  transact(db, () => {
    const expected = countKeyed(db, 'provisioning_attempts', 'owner_wallet_address', from, ctx.opts.agentId, ctx.network);
    const res = db
      .prepare(`UPDATE provisioning_attempts SET owner_wallet_address = ? WHERE owner_wallet_address = ? AND agent_id = ? AND network = ?`)
      .run(to, from, ctx.opts.agentId, ctx.network);
    if (Number(res.changes) !== expected) {
      throw new Error(`provisioning counts changed: expected ${expected} rows, moved ${Number(res.changes)}`);
    }
    moved = Number(res.changes);
    assertOtherAgentsUnchanged(ctx);
  });
  return moved;
}

function validateInputs(opts: OwnerMigrationOptions): void {
  if (!isTokenId(opts.agentId)) refuse('invalid_agent_id', `agent id ${opts.agentId} is not a safe CIS-8004 token id`);
  if (!ADDRESS_RE.test(opts.fromOwner)) refuse('invalid_from_owner', 'expected current owner is not a valid account address');
  if (opts.expectOwner !== null && opts.expectOwner !== undefined && !ADDRESS_RE.test(opts.expectOwner)) {
    refuse('invalid_expect_owner', 'expected owner pin is not a valid account address');
  }
  if (opts.network !== null && opts.network !== undefined && opts.network.length === 0) {
    refuse('invalid_network', 'network must not be empty');
  }
  // Live-execution guard, stage 1: before any database is opened or
  // the registry is called. A live path without --allow-live refuses
  // in every mode, including dry-run; a live path with --allow-live
  // but no --expect-owner pin refuses as well. The plan-hash
  // confirmation (stage 2) is checked after the plan is computed.
  const dbPaths = [opts.stateDbPath, opts.walletDbPath, opts.provisioningDbPath];
  const livePath = dbPaths.find(
    (p): p is string => p !== null && p !== undefined && isLivePath(p),
  );
  if (livePath !== undefined && opts.allowLive !== true) {
    refuse('live_path_refused', `refusing path under a live state directory without --allow-live: ${resolve(livePath)}`);
  }
  if (
    livePath !== undefined &&
    (opts.expectOwner === null || opts.expectOwner === undefined || opts.expectOwner === '')
  ) {
    refuse('live_expect_owner_required', 'a live path requires --expect-owner pinning the registry owner');
  }
  if (opts.injectFaultAt !== undefined && !FAULT_PHASES.has(opts.injectFaultAt)) {
    refuse('invalid_inject_fault', `unknown fault phase ${opts.injectFaultAt}`);
  }
  if (!existsSync(resolve(opts.stateDbPath))) refuse('state_db_not_found', `state DB does not exist: ${resolve(opts.stateDbPath)}`);
  if (!existsSync(resolve(opts.walletDbPath))) refuse('wallet_db_not_found', `wallet DB does not exist: ${resolve(opts.walletDbPath)}`);
}

export async function runOwnerMigration(opts: OwnerMigrationOptions): Promise<OwnerMigrationReport> {
  const nowSec = Math.floor((opts.now ?? Date.now)() / 1000);
  validateInputs(opts);
  const readOnly = opts.mode === 'dry-run';
  const stateDb = openDb(opts.stateDbPath, readOnly);
  const walletDb = openDb(opts.walletDbPath, readOnly);
  let provisioningDb: DatabaseSync | null = null;
  let provisioningPresent = false;
  try {
    if (opts.provisioningDbPath !== null && opts.provisioningDbPath !== undefined) {
      if (existsSync(resolve(opts.provisioningDbPath))) {
        provisioningPresent = true;
        provisioningDb = openDb(opts.provisioningDbPath, readOnly);
      }
    }
    if (!tableExists(stateDb, 'permissions')) refuse('state_db_missing_permissions', 'state DB has no permissions table');
    if (!tableExists(walletDb, 'agent_wallets')) refuse('wallet_db_missing_agent_wallets', 'wallet DB has no agent_wallets table');

    // Wallet row first: it names the network when --network was not given.
    // The row may already name the registry owner — a re-run after a
    // successful apply, or a resume after a crash between the phases — so
    // the lookup is by agent, not by the expected owner.
    const walletRows = walletDb
      .prepare(`SELECT * FROM agent_wallets WHERE agent_id = ?`)
      .all(opts.agentId) as Record<string, unknown>[];
    const narrowed = opts.network !== null && opts.network !== undefined
      ? walletRows.filter((r) => String(r['network']) === opts.network)
      : walletRows;
    if (narrowed.length === 0) refuse('wallet_row_missing', `no wallet row for agent ${opts.agentId}`);
    if (narrowed.length > 1) refuse('wallet_row_ambiguous', `agent ${opts.agentId} has ${narrowed.length} wallet rows; pass --network to narrow it`);
    const walletRow = narrowed[0]!;
    const network = String(walletRow['network']);
    const walletId = String(walletRow['wallet_id']);
    const accountAddress = walletRow['account_address'] === null ? null : String(walletRow['account_address']);
    const currentWalletOwner = String(walletRow['owner_wallet_address']);

    // Target owner: registry only, before any write.
    const resolved = await opts.resolveRegistryOwner(opts.agentId, network);
    if (!resolved.ok) refuse('registry_resolution_failed', `registry owner resolution failed: ${resolved.reason}`);
    const toOwner = resolved.ownerAccount;
    if (typeof toOwner !== 'string' || toOwner.trim() === '') refuse('registry_owner_empty', 'registry record names no owner');
    if (opts.expectOwner !== null && opts.expectOwner !== undefined && opts.expectOwner !== toOwner) {
      refuse('registry_owner_unexpected', `registry owner ${toOwner} differs from the expected owner ${opts.expectOwner}`);
    }
    // The wallet-side check comes first: a wrong --from is reported as
    // the wallet row not matching it, not as an owner equality.
    const walletAtSource = currentWalletOwner === opts.fromOwner;
    const walletAtTarget = currentWalletOwner === toOwner;
    if (!walletAtSource && !walletAtTarget) {
      refuse('wallet_owner_unexpected', `wallet row for agent ${opts.agentId} is owned by ${currentWalletOwner}, neither the expected current owner nor the registry owner`);
    }
    if (walletAtSource && toOwner === opts.fromOwner) {
      refuse('registry_owner_equals_source', 'registry owner equals the expected current owner; nothing to migrate');
    }

    // State counts, target collisions, owner-authorization pre-state.
    const plan: Plan = {
      permissions: countKeyed(stateDb, 'permissions', 'wallet_address', opts.fromOwner, opts.agentId, network),
      dailySpent: countKeyed(stateDb, 'daily_spent', 'wallet_address', opts.fromOwner, opts.agentId, network),
      reservations: countKeyed(stateDb, 'reservations', 'wallet_address', opts.fromOwner, opts.agentId, network),
      approvals: countKeyed(stateDb, 'approvals', 'wallet_address', opts.fromOwner, opts.agentId, network),
      ownerAuthActiveFrom: 0,
      ownerAuthRevokedFrom: false,
      provisioningAttempts: 0,
      otherAgents: {},
    };
    const permissionTo = countKeyed(stateDb, 'permissions', 'wallet_address', toOwner, opts.agentId, network);
    if (plan.permissions < 1 && permissionTo < 1) {
      refuse('permission_row_missing', `agent ${opts.agentId} has no permission row for either owner`);
    }
    // Target collisions only apply to a fresh apply: once the wallet names
    // the target owner, rows keyed by the target are the applied state.
    if (walletAtSource) {
      if (countKeyed(walletDb, 'agent_wallets', 'owner_wallet_address', toOwner, opts.agentId, network) > 0) {
        refuse('target_wallet_exists', `a wallet row already exists for agent ${opts.agentId} owned by ${toOwner}`);
      }
      if (permissionTo > 0) {
        refuse('target_permission_exists', `a permission row already exists for agent ${opts.agentId} owned by ${toOwner}`);
      }
      for (const table of ['daily_spent', 'reservations', 'approvals'] as const) {
        if (countKeyed(stateDb, table, 'wallet_address', toOwner, opts.agentId, network) > 0) {
          refuse('target_rows_exist', `${table} rows already exist for agent ${opts.agentId} owned by ${toOwner}`);
        }
      }
    }
    if (tableExists(stateDb, 'owner_authorizations')) {
      const activeWallet = activeOwnerAuthWallet(stateDb, opts.agentId, network);
      if (activeWallet !== null && activeWallet !== opts.fromOwner && activeWallet !== toOwner) {
        refuse('owner_auth_active_for_unexpected_wallet', `agent ${opts.agentId} has a live owner grant for ${activeWallet}, neither the expected current owner nor the registry owner`);
      }
      const fromRow = ownerAuthRowState(stateDb, opts.fromOwner, opts.agentId, network);
      plan.ownerAuthActiveFrom = fromRow.state === 'active' ? 1 : 0;
      plan.ownerAuthRevokedFrom = fromRow.state === 'revoked';
      const toRow = ownerAuthRowState(stateDb, toOwner, opts.agentId, network);
      if (walletAtSource && (toRow.state === 'active' || toRow.state === 'superseded')) {
        refuse('target_owner_auth_exists', `an owner grant row already exists for agent ${opts.agentId} owned by ${toOwner}`);
      }
    }
    if (provisioningDb !== null && tableExists(provisioningDb, 'provisioning_attempts')) {
      plan.provisioningAttempts = countKeyed(provisioningDb, 'provisioning_attempts', 'owner_wallet_address', opts.fromOwner, opts.agentId, network);
      // A rollback resumes with the wallet already back at the source
      // owner while the provisioning rows are still at the target
      // owner (its provisioning phase has not run yet): those rows are
      // the rollback's input, not a collision. The check applies to
      // apply/dry-run only.
      if (opts.mode !== 'rollback' && walletAtSource && countKeyed(provisioningDb, 'provisioning_attempts', 'owner_wallet_address', toOwner, opts.agentId, network) > 0) {
        refuse('target_rows_exist', `provisioning rows already exist for agent ${opts.agentId} owned by ${toOwner}`);
      }
    }

    const snapshot = captureSnapshot(stateDb, walletDb, provisioningDb, opts.agentId, opts.fromOwner, toOwner, network);
    const planHash = computePlanHash({
      agentId: opts.agentId,
      fromOwner: opts.fromOwner,
      toOwner,
      network,
      walletId,
      accountAddress,
      permissions: plan.permissions,
      dailySpent: plan.dailySpent,
      reservations: plan.reservations,
      approvals: plan.approvals,
      ownerAuthActiveFrom: plan.ownerAuthActiveFrom,
      ownerAuthRevokedFrom: plan.ownerAuthRevokedFrom,
      provisioningAttempts: plan.provisioningAttempts,
    });
    const ctx: Ctx = {
      opts,
      nowSec,
      stateDb,
      walletDb,
      provisioningDb,
      provisioningPresent,
      network,
      walletId,
      accountAddress,
      toOwner,
      plan,
      planHash,
      record: findRecord(stateDb, opts.agentId, opts.fromOwner, toOwner, network),
      snapshot,
      supportsSuperseded: tableExists(stateDb, 'owner_authorizations')
        ? supportsSupersededState(stateDb)
        : true,
    };
    ctx.plan.otherAgents = snapshotOtherAgents(ctx);

    // Live-execution guard, stage 2: after the plan is computed from
    // the current data. A live apply/rollback needs --confirm-live to
    // equal the recomputed hash; a live dry-run needs no confirmation
    // (it writes nothing), and a confirmation supplied on any path
    // must match. Refuses before any write.
    const anyLivePath = [opts.stateDbPath, opts.walletDbPath, opts.provisioningDbPath].some(
      (p) => p !== null && p !== undefined && isLivePath(p),
    );
    const gate = authorizeLiveExecution({
      livePath: anyLivePath,
      allowLive: opts.allowLive === true,
      mode: opts.mode,
      confirmLive: opts.confirmLive ?? null,
      planHash,
      expectOwner: opts.expectOwner ?? null,
    });
    if (!gate.ok) refuse(gate.reason, gate.message);

    if (opts.mode === 'dry-run') return dryRun(ctx);
    if (opts.mode === 'apply') return applyMigration(ctx);
    return rollbackMigration(ctx);
  } finally {
    try { stateDb.close(); } catch { /* ignore */ }
    try { walletDb.close(); } catch { /* ignore */ }
    if (provisioningDb !== null) {
      try { provisioningDb.close(); } catch { /* ignore */ }
    }
  }
}

function dryRun(ctx: Ctx): OwnerMigrationReport {
  const current = readCurrentState(ctx);
  if (current.coreMigrated) {
    const pendingProvisioning = ctx.provisioningPresent && current.provisioningFrom > 0;
    return makeReport(ctx, 'already-migrated', {
      migrationId: ctx.record?.migrationId ?? null,
      phases: [
        { phase: 'record', result: 'already-applied' },
        { phase: 'wallet', result: 'already-applied' },
        { phase: 'state', result: 'already-applied' },
        { phase: 'provisioning', result: pendingProvisioning ? 'planned' : (ctx.provisioningPresent ? 'already-applied' : 'skipped-missing') },
      ],
      provisioning: pendingProvisioning ? 'planned' : (ctx.provisioningPresent ? 'already-applied' : 'skipped-missing'),
      notes: [
        'dry run: already migrated; no changes planned',
        ...(pendingProvisioning ? [`provisioning consistency still pending (${current.provisioningFrom} rows); an apply would complete it`] : []),
      ],
    }, false);
  }
  const notes: string[] = [
    `dry run: no writes performed`,
    `wallet ${ctx.walletId} (sender ${ctx.accountAddress ?? 'none'}) moves owner ${ctx.opts.fromOwner} -> ${ctx.toOwner}`,
    `permission rows to re-key: ${ctx.plan.permissions}; daily spent: ${ctx.plan.dailySpent}; reservations: ${ctx.plan.reservations}; approvals: ${ctx.plan.approvals}`,
  ];
  if (ctx.plan.ownerAuthActiveFrom === 1) {
    notes.push('old owner grant row moves active -> superseded (kept as history, never revoked)');
  } else if (ctx.plan.ownerAuthRevokedFrom) {
    notes.push('old owner grant row is already holder-revoked; it stays revoked, no supersede step');
  } else {
    notes.push('no owner grant row for the old owner; nothing to supersede');
  }
  notes.push('no grant row is created for the new owner: after migration the new owner has no owner authorization until they complete authorize with a valid signature through the holder-signed authorize flow');
  if (!ctx.supportsSuperseded) {
    notes.push('owner_authorizations table predates the superseded state; apply rebuilds the table first (data preserved)');
  }
  if (!ctx.provisioningPresent) {
    notes.push('provisioning DB absent; consistency step skipped and no file created');
  } else if (ctx.plan.provisioningAttempts === 0) {
    notes.push('provisioning DB present; no rows for this agent');
  } else {
    notes.push(`provisioning rows to re-key: ${ctx.plan.provisioningAttempts}`);
  }
  notes.push(`other-agent rows guarded: ${Object.values(ctx.plan.otherAgents).reduce((a, b) => a + b, 0)} across ${Object.keys(ctx.plan.otherAgents).length} tables (must be unchanged)`);
  return makeReport(ctx, 'planned', {
    migrationId: null,
    phases: [
      { phase: 'record', result: 'planned' },
      { phase: 'wallet', result: 'planned' },
      { phase: 'state', result: 'planned' },
      { phase: 'provisioning', result: ctx.provisioningPresent ? 'planned' : 'skipped-missing' },
    ],
    provisioning: ctx.provisioningPresent ? 'planned' : 'skipped-missing',
    notes,
  });
}

function applyMigration(ctx: Ctx): OwnerMigrationReport {
  const phases: Array<{ phase: string; result: string }> = [];
  const notes: string[] = [];
  const current = readCurrentState(ctx);

  // Core already migrated: only the consistency copy may be pending.
  if (current.coreMigrated) {
    let provisioning = 'not-requested';
    if (ctx.provisioningPresent && current.provisioningFrom > 0) {
      try {
        const moved = runProvisioningPhase(ctx, 'apply');
        provisioning = 'updated';
        notes.push(`core already migrated; provisioning consistency completed on this run (${moved} rows)`);
      } catch (e) {
        if (isFaultError(e)) throw e;
        failPartial('provisioning_update_failed', `core already migrated but the provisioning update failed: ${describeError(e)}`);
      }
    } else if (ctx.provisioningPresent) {
      provisioning = 'skipped-no-rows';
    } else if (ctx.opts.provisioningDbPath) {
      provisioning = 'skipped-missing';
    }
    phases.push(
      { phase: 'record', result: 'already-applied' },
      { phase: 'wallet', result: 'already-applied' },
      { phase: 'state', result: 'already-applied' },
      { phase: 'provisioning', result: provisioning },
    );
    return makeReport(ctx, 'already-migrated', {
      migrationId: ctx.record?.migrationId ?? null,
      phases,
      provisioning,
      notes,
    });
  }
  if (current.mixedState) {
    refuse('migration_state_inconsistent', 'rows for this agent are split between the two owners; inspect before re-running');
  }
  if (ctx.record !== null && ctx.record.state === 'applied') {
    refuse('migration_record_inconsistent', `migration record ${ctx.record.migrationId} is applied but the rows are not at the target owner`);
  }

  // One id per attempt chain: a resumed open record keeps its id so the
  // supersede provenance and the rollback lookup stay consistent.
  let migrationId: string;
  if (ctx.record !== null && (ctx.record.state === 'applying' || ctx.record.state === 'failed')) {
    migrationId = ctx.record.migrationId;
    const prevSteps = parseSteps(ctx.record.stepsJson);
    const prevPlan = prevSteps['plan'] as Record<string, unknown> | undefined;
    if (
      prevPlan !== undefined &&
      (prevPlan['walletId'] !== ctx.walletId || prevPlan['accountAddress'] !== ctx.accountAddress)
    ) {
      refuse('migration_record_inconsistent', `open migration record ${migrationId} names a different wallet row`);
    }
    notes.push(`resuming open migration ${migrationId} (was ${ctx.record.state})`);
  } else {
    migrationId = newMigrationId(ctx.opts.agentId, ctx.opts.fromOwner, ctx.toOwner, ctx.nowSec);
  }

  // Phase 1: record the run before any row moves.
  // Test-only fault hook: throws before the record write, so a fresh
  // run writes nothing at all.
  maybeInjectFault(ctx, 'record', false);
  transact(ctx.stateDb, () => {
    writeRecord(ctx.stateDb, {
      migrationId,
      agentId: ctx.opts.agentId,
      fromOwner: ctx.opts.fromOwner,
      toOwner: ctx.toOwner,
      network: ctx.network,
      state: 'applying',
      phase: 'wallet',
      stepsJson: buildSteps(ctx, {}),
      createdAt: ctx.nowSec,
      completedAt: null,
    });
  });
  phases.push({ phase: 'record', result: 'done' });

  // Phase 2: wallet row. One row, looked up by wallet id.
  try {
    transact(ctx.walletDb, () => {
      // Test-only fault hook: throws inside the transaction, so the
      // wallet write rolls back whole.
      maybeInjectFault(ctx, 'wallet', true);
      const row = ctx.walletDb
        .prepare(`SELECT * FROM agent_wallets WHERE wallet_id = ?`)
        .get(ctx.walletId) as Record<string, unknown> | undefined;
      if (row === undefined) throw new Error(`wallet row ${ctx.walletId} disappeared during migration`);
      const owner = String(row['owner_wallet_address']);
      if (owner === ctx.toOwner) {
        if (String(row['account_address'] ?? '') !== String(ctx.accountAddress ?? '')) {
          throw new Error(`wallet row ${ctx.walletId} changed during migration`);
        }
        // Already moved by an interrupted run; skip.
      } else if (owner === ctx.opts.fromOwner) {
        const res = ctx.walletDb
          .prepare(`UPDATE agent_wallets SET owner_wallet_address = ?, updated_at = ? WHERE wallet_id = ? AND owner_wallet_address = ?`)
          .run(ctx.toOwner, ctx.nowSec, ctx.walletId, ctx.opts.fromOwner);
        if (Number(res.changes) !== 1) throw new Error(`wallet update moved ${Number(res.changes)} rows, expected 1`);
      } else {
        throw new Error(`wallet row ${ctx.walletId} names unexpected owner ${owner}`);
      }
      assertOtherAgentsUnchanged(ctx);
    });
  } catch (e) {
    // A test-only fault keeps its own named reason: the record is
    // marked failed, then the fault error is rethrown as-is instead of
    // being wrapped as a wallet failure.
    if (isFaultError(e)) {
      markRecordFailed(ctx, migrationId, 'wallet', e);
      throw e;
    }
    markRecordFailed(ctx, migrationId, 'wallet', e);
    failPartial('wallet_update_failed', `wallet phase failed: ${describeError(e)}`);
  }
  phases.push({ phase: 'wallet', result: 'done' });

  transact(ctx.stateDb, () => {
    const rec = findRecordById(ctx.stateDb, migrationId);
    if (rec !== null) {
      writeRecord(ctx.stateDb, { ...rec, phase: 'state', stepsJson: buildSteps(ctx, {}) });
    }
  });

  // Phase 3: state rows and the record flip — one transaction. No grant
  // row is created for the new owner: migration only supersedes the old
  // row, and the new owner authorizes afterwards through the
  // holder-signed authorize flow.
  try {
    transact(ctx.stateDb, () => {
      // Test-only fault hook: throws inside the transaction, so the
      // re-keys and the record flip roll back whole.
      maybeInjectFault(ctx, 'state', true);
      ensureOwnerAuthorizationSchema(ctx.stateDb);
      for (const table of STATE_TABLES) {
        const from = countKeyed(ctx.stateDb, table, 'wallet_address', ctx.opts.fromOwner, ctx.opts.agentId, ctx.network);
        const expected = planCountForTable(ctx.plan, table);
        if (from !== expected) {
          throw new Error(`state counts changed for ${table}: expected ${expected}, found ${from}`);
        }
        const res = ctx.stateDb
          .prepare(`UPDATE ${table} SET wallet_address = ? WHERE wallet_address = ? AND agent_id = ? AND network = ?`)
          .run(ctx.toOwner, ctx.opts.fromOwner, ctx.opts.agentId, ctx.network);
        if (Number(res.changes) !== expected) {
          throw new Error(`${table} re-key moved ${Number(res.changes)} rows, expected ${expected}`);
        }
      }
      const activeWallet = activeOwnerAuthWallet(ctx.stateDb, ctx.opts.agentId, ctx.network);
      if (activeWallet !== null && activeWallet !== ctx.opts.fromOwner) {
        throw new Error(`live owner grant for ${activeWallet} appeared during migration`);
      }
      const fromRow = ownerAuthRowState(ctx.stateDb, ctx.opts.fromOwner, ctx.opts.agentId, ctx.network);
      if (fromRow.state === 'active') {
        const res = ctx.stateDb
          .prepare(`UPDATE owner_authorizations SET state = 'superseded', superseded_at = ?, superseded_by = ? WHERE wallet_address = ? AND agent_id = ? AND network = ? AND state = 'active'`)
          .run(ctx.nowSec, `owner-migration:${migrationId}`, ctx.opts.fromOwner, ctx.opts.agentId, ctx.network);
        if (Number(res.changes) !== 1) throw new Error(`supersede moved ${Number(res.changes)} rows, expected 1`);
      } else if (fromRow.state !== null && fromRow.state !== 'revoked') {
        throw new Error(`old owner grant row is in unexpected state ${fromRow.state}`);
      }
      assertOtherAgentsUnchanged(ctx);
      const rec = findRecordById(ctx.stateDb, migrationId);
      if (rec === null) throw new Error('migration record missing inside the state phase');
      writeRecord(ctx.stateDb, {
        ...rec,
        state: 'applied',
        phase: 'done',
        stepsJson: buildSteps(ctx, {}),
        completedAt: ctx.nowSec,
      });
    });
  } catch (e) {
    // A test-only fault keeps its own named reason: the record is
    // marked failed, then the fault error is rethrown as-is instead of
    // being wrapped as a state failure.
    if (isFaultError(e)) {
      markRecordFailed(ctx, migrationId, 'state', e);
      throw e;
    }
    markRecordFailed(ctx, migrationId, 'state', e);
    failPartial('state_update_failed', `state phase failed: ${describeError(e)}`);
  }
  phases.push({ phase: 'state', result: 'done' });

  // Phase 4: provisioning consistency. Best-effort: the core migration is
  // already applied, so a failure here is reported, not rolled back.
  let provisioning = 'not-requested';
  if (ctx.provisioningPresent) {
    try {
      const moved = runProvisioningPhase(ctx, 'apply');
      provisioning = moved > 0 ? 'updated' : 'skipped-no-rows';
      if (moved > 0) notes.push(`provisioning rows re-keyed: ${moved}`);
    } catch (e) {
      provisioning = 'failed';
      // The named reason is part of the report so the operator can tell
      // a fault or a named failure from an anonymous one.
      const reason = e instanceof OwnerMigrationError ? `${e.reason}: ` : '';
      notes.push(`provisioning update failed after the core migration applied: ${reason}${describeError(e)}; re-run apply to retry it`);
    }
  } else if (ctx.opts.provisioningDbPath) {
    provisioning = 'skipped-missing';
    notes.push('provisioning DB absent; consistency step skipped and no file created');
  }
  phases.push({ phase: 'provisioning', result: provisioning });

  return makeReport(ctx, 'applied', {
    migrationId,
    phases,
    provisioning,
    notes,
  });
}

function rollbackMigration(ctx: Ctx): OwnerMigrationReport {
  const phases: Array<{ phase: string; result: string }> = [];
  const notes: string[] = [];
  const current = readCurrentState(ctx);
  const rec = ctx.record;

  if (rec === null || rec.state !== 'applied') {
    if (current.coreAtFrom && current.provisioningTo === 0) {
      return makeReport(ctx, 'nothing-to-rollback', {
        migrationId: rec?.migrationId ?? null,
        phases: [{ phase: 'rollback', result: 'nothing-to-rollback' }],
        provisioning: ctx.provisioningPresent ? 'skipped-no-rows' : 'skipped-missing',
        notes: ['no applied migration record and the rows already name the original owner'],
      });
    }
    refuse('rollback_no_applied_migration', 'no applied migration record for this agent and owner pair; refusing to guess what to revert');
  }
  const migrationId = rec.migrationId;
  const prevSteps = parseSteps(rec.stepsJson);
  const prevPlan = prevSteps['plan'] as Record<string, unknown> | undefined;
  if (current.mixedState) {
    refuse('migration_state_inconsistent', 'rows for this agent are split between the two owners; inspect before rolling back');
  }
  if (current.walletOwner !== ctx.toOwner && current.walletOwner !== ctx.opts.fromOwner) {
    refuse('rollback_precondition_failed', `wallet row names unexpected owner ${current.walletOwner ?? 'none'}`);
  }

  // Rollback creates and deletes no grant row of its own. A
  // post-migration HOLDER-signed grant for the new owner blocks
  // rollback outright: deleting it would destroy a holder's own
  // authorization, and restoring the old row while it is live would
  // leave two live grants. Refuse before any write. A legacy
  // migration-challenge row (challenge starting with
  // `owner-migration:`, only producible by the earlier code that
  // created the grant automatically) is the one row rollback may
  // still delete, in the state phase below, as before.
  const newOwnerRow = ownerAuthRowState(ctx.stateDb, ctx.toOwner, ctx.opts.agentId, ctx.network);
  if (newOwnerRow.state === 'active') {
    const challenge = newOwnerRow.challengeId;
    if (challenge === null || !challenge.startsWith(LEGACY_MIGRATION_CHALLENGE_PREFIX)) {
      refuse(
        'rollback_refused_holder_grant_active',
        `the new owner holds an active holder-signed owner grant for agent ${ctx.opts.agentId}; revoke it through the holder flow before rolling back`,
      );
    }
  }

  // Phase 1: state rows back, grant row restored.
  if (!current.coreAtFrom) {
    try {
      transact(ctx.stateDb, () => {
        // Test-only fault hook: throws inside the transaction, so the
        // re-keys and the grant restore roll back whole.
        maybeInjectFault(ctx, 'state-rollback', false);
        ensureOwnerAuthorizationSchema(ctx.stateDb);
        for (const table of STATE_TABLES) {
          const planKey = planKeyForTable(table);
          const expected = prevPlan !== undefined && typeof prevPlan[planKey] === 'number'
            ? (prevPlan[planKey] as number)
            : countKeyed(ctx.stateDb, table, 'wallet_address', ctx.toOwner, ctx.opts.agentId, ctx.network);
          const toCount = countKeyed(ctx.stateDb, table, 'wallet_address', ctx.toOwner, ctx.opts.agentId, ctx.network);
          if (toCount === 0) {
            // Already reverted by an interrupted rollback; verify the rows
            // are back where the plan expects them instead of moving zero.
            const fromCount = countKeyed(ctx.stateDb, table, 'wallet_address', ctx.opts.fromOwner, ctx.opts.agentId, ctx.network);
            if (fromCount !== expected) {
              throw new Error(`${table} rollback: expected ${expected} rows at the original owner, found ${fromCount}`);
            }
            continue;
          }
          const res = ctx.stateDb
            .prepare(`UPDATE ${table} SET wallet_address = ? WHERE wallet_address = ? AND agent_id = ? AND network = ?`)
            .run(ctx.opts.fromOwner, ctx.toOwner, ctx.opts.agentId, ctx.network);
          if (Number(res.changes) !== expected) {
            throw new Error(`${table} rollback moved ${Number(res.changes)} rows, expected ${expected}`);
          }
        }
        // Order matters: the partial unique index admits one 'active' row
        // per (agent, network), so a legacy migration-created grant row
        // is removed BEFORE the old row is restored to 'active'
        // (mirror of apply, which supersedes before inserting). A
        // holder-signed grant never reaches this point: the pre-check
        // above refused the rollback before any write.
        const toRow = ownerAuthRowState(ctx.stateDb, ctx.toOwner, ctx.opts.agentId, ctx.network);
        if (toRow.state === 'active') {
          if (toRow.challengeId !== `${LEGACY_MIGRATION_CHALLENGE_PREFIX}${migrationId}`) {
            throw new Error(`new owner grant row carries a legacy migration challenge from another migration (${toRow.challengeId ?? 'none'}); refusing to delete a grant this migration did not create`);
          }
          const res = ctx.stateDb
            .prepare(`DELETE FROM owner_authorizations WHERE wallet_address = ? AND agent_id = ? AND network = ? AND state = 'active'`)
            .run(ctx.toOwner, ctx.opts.agentId, ctx.network);
          if (Number(res.changes) !== 1) throw new Error(`grant removal moved ${Number(res.changes)} rows, expected 1`);
        } else if (toRow.state === null) {
          notes.push('new owner grant row already absent; nothing to remove');
        } else if (toRow.state === 'revoked' || toRow.state === 'superseded') {
          // Dead grant: a holder grant the holder already revoked, or a
          // superseded one, authorizes nothing. Only a LIVE holder
          // grant refuses the rollback (pre-check above); a dead one is
          // nothing to remove, so the rollback proceeds.
          notes.push(`new owner grant row is already ${toRow.state}; nothing live to remove`);
        } else {
          throw new Error(`new owner grant row is in unexpected state ${toRow.state}`);
        }
        const fromRow = ownerAuthRowState(ctx.stateDb, ctx.opts.fromOwner, ctx.opts.agentId, ctx.network);
        if (fromRow.state === 'superseded') {
          if (fromRow.supersededBy !== `owner-migration:${migrationId}`) {
            throw new Error(`old owner grant row was superseded by ${fromRow.supersededBy ?? 'unknown'}, not this migration`);
          }
          const res = ctx.stateDb
            .prepare(`UPDATE owner_authorizations SET state = 'active', superseded_at = NULL, superseded_by = NULL WHERE wallet_address = ? AND agent_id = ? AND network = ? AND state = 'superseded'`)
            .run(ctx.opts.fromOwner, ctx.opts.agentId, ctx.network);
          if (Number(res.changes) !== 1) throw new Error(`grant restore moved ${Number(res.changes)} rows, expected 1`);
        } else if (fromRow.state === 'revoked') {
          notes.push('old owner grant row is holder-revoked; left revoked, not restored to active');
        } else if (fromRow.state === 'active') {
          notes.push('old owner grant row is already active; nothing to restore');
        } else {
          throw new Error('old owner grant row is missing; refusing to recreate a holder grant');
        }
        assertOtherAgentsUnchanged(ctx);
      });
    } catch (e) {
      if (e instanceof OwnerMigrationError) throw e;
      markRecordFailed(ctx, migrationId, 'rollback-state', e);
      failPartial('state_update_failed', `rollback state phase failed: ${describeError(e)}`);
    }
    phases.push({ phase: 'state-rollback', result: 'done' });
  } else {
    phases.push({ phase: 'state-rollback', result: 'already-reverted' });
  }

  // Phase 2: wallet row back.
  if (current.walletOwner === ctx.toOwner) {
    try {
      transact(ctx.walletDb, () => {
        // Test-only fault hook: throws inside the transaction, so the
        // wallet write rolls back whole.
        maybeInjectFault(ctx, 'wallet-rollback', true);
        const row = ctx.walletDb
          .prepare(`SELECT * FROM agent_wallets WHERE wallet_id = ?`)
          .get(ctx.walletId) as Record<string, unknown> | undefined;
        if (row === undefined) throw new Error(`wallet row ${ctx.walletId} disappeared during rollback`);
        if (String(row['owner_wallet_address']) !== ctx.toOwner) throw new Error('wallet row changed during rollback');
        const res = ctx.walletDb
          .prepare(`UPDATE agent_wallets SET owner_wallet_address = ?, updated_at = ? WHERE wallet_id = ? AND owner_wallet_address = ?`)
          .run(ctx.opts.fromOwner, ctx.nowSec, ctx.walletId, ctx.toOwner);
        if (Number(res.changes) !== 1) throw new Error(`wallet rollback moved ${Number(res.changes)} rows, expected 1`);
        assertOtherAgentsUnchanged(ctx);
      });
    } catch (e) {
      if (e instanceof OwnerMigrationError) throw e;
      failPartial('wallet_update_failed', `rollback wallet phase failed: ${describeError(e)}`);
    }
    phases.push({ phase: 'wallet-rollback', result: 'done' });
  } else {
    phases.push({ phase: 'wallet-rollback', result: 'already-reverted' });
  }

  // Phase 3: provisioning consistency back.
  let provisioning = 'not-requested';
  if (ctx.provisioningPresent) {
    try {
      const moved = runProvisioningPhase(ctx, 'rollback');
      provisioning = moved > 0 ? 'updated' : 'skipped-no-rows';
    } catch (e) {
      // A test-only fault keeps its own named reason.
      if (isFaultError(e)) throw e;
      failPartial('provisioning_update_failed', `rollback provisioning phase failed: ${describeError(e)}`);
    }
  } else if (ctx.opts.provisioningDbPath) {
    provisioning = 'skipped-missing';
  }
  phases.push({ phase: 'provisioning-rollback', result: provisioning });

  transact(ctx.stateDb, () => {
    // Test-only fault hook: throws inside the transaction, so the
    // record flip rolls back whole while the reverted rows stay
    // reverted; a re-run flips the record.
    maybeInjectFault(ctx, 'record-flip', true);
    const r = findRecordById(ctx.stateDb, migrationId);
    if (r !== null) {
      writeRecord(ctx.stateDb, {
        ...r,
        state: 'rolled_back',
        phase: 'done',
        stepsJson: buildSteps(ctx, { rolledBack: true }),
        completedAt: ctx.nowSec,
      });
    }
  });
  phases.push({ phase: 'record', result: 'done' });

  return makeReport(ctx, 'rolled-back', {
    migrationId,
    phases,
    provisioning,
    notes,
  });
}
