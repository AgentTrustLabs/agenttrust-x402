/**
 * Durable pairing + permission state (SQLite, via node:sqlite).
 *
 * Shared infrastructure for the pairing and permission backends. This is a
 * SEPARATE database file from the agent-wallet store (`wallets.db`, owned by
 * `walletStore.ts`): the two stores must never share a file, so a migration
 * failure here cannot touch `WalletStore` tables or records, and vice versa.
 *
 * Conventions (same as `walletStore.ts`, plus the stricter migration rules
 * T2 requires):
 *   - WAL mode, `synchronous = FULL`, parameterized SQL only.
 *   - `busy_timeout = 5000` so a second connection waits for a writer instead
 *     of failing with SQLITE_BUSY on a short transaction.
 *   - Schema is VERSIONED via `PRAGMA user_version`. Initialization is a
 *     single transaction: read the version, apply every missing migration in
 *     order, set the version, commit. Re-opening an up-to-date database is a
 *     no-op (idempotent). A failure rolls the whole migration back, so no
 *     partially applied schema is ever left behind. A database whose version
 *     is NEWER than this code supports is refused (fail-closed).
 *   - Money is integer microCCD stored as TEXT (decimal), never a float and
 *     never a JS number. Booleans are INTEGER 0/1. The recipient allowlist is
 *     JSON TEXT (or NULL for "any recipient").
 *   - No foreign keys: approvals may exist without a permission row
 *     (`requestApproval` stores them for lookup before any grant), so a
 *     foreign-key constraint on the approvals table would be wrong.
 *
 * Challenges are deliberately NOT persisted (see `pairing.ts` /
 * `permissions.ts`): they are 300-second single-use nonces. A restart drops
 * every outstanding challenge, and any verify / pair / grant attempt naming
 * a pre-restart challenge fails closed as an unknown challenge. That is
 * safe: a consumed challenge cannot replay after restart because it no
 * longer exists, and the durable authorization (the pairing record, the
 * permission grant) is what the guards read — and that IS persisted.
 *
 * Intended database location (not wired anywhere yet — no caller opens this
 * database in production; the pairing server still constructs in-memory
 * stores): `AGENTTRUST_STATE_DB`, default `<repo>/pairing-permissions.db`.
 * The backends take an explicit path, so tests always use an isolated
 * temporary file and never touch a production database.
 */

import type { DatabaseSync } from 'node:sqlite';
import { openSharedDatabase } from '../core/sharedDatabase.js';

/** Current schema version. Bump when a new migration is appended. */
export const STATE_SCHEMA_VERSION = 7;

/** v1 schema, exported so the migration test can build a genuine v1 file. */
export const MIGRATION_V1 = `
CREATE TABLE IF NOT EXISTS pairings (
  id             TEXT PRIMARY KEY,
  agent_id       TEXT NOT NULL,
  wallet_address TEXT NOT NULL,
  network        TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN ('connected', 'verified', 'paired', 'revoked')),
  challenge_id   TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  verified_at    INTEGER,
  paired_at      INTEGER,
  revoked_at     INTEGER
);
-- At most one ACTIVE pairing per (agent, network). This is the durable
-- backstop for the already-paired guard: two concurrent verifyAndPair calls
-- for the same agent cannot both insert a 'paired' row.
CREATE UNIQUE INDEX IF NOT EXISTS ux_pairings_active_agent
  ON pairings (agent_id, network) WHERE state = 'paired';
CREATE INDEX IF NOT EXISTS ix_pairings_agent ON pairings (agent_id);
CREATE INDEX IF NOT EXISTS ix_pairings_wallet ON pairings (wallet_address);

-- Pairing audit events, append-only, secret-free by construction.
CREATE TABLE IF NOT EXISTS pairing_events (
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  at             INTEGER NOT NULL,
  pairing_id     TEXT NOT NULL,
  agent_id       TEXT NOT NULL,
  wallet_address TEXT NOT NULL,
  network        TEXT NOT NULL,
  action         TEXT NOT NULL,
  detail         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_pairing_events_pairing ON pairing_events (pairing_id);

-- One permission row per (wallet, agent, network).
CREATE TABLE IF NOT EXISTS permissions (
  wallet_address       TEXT NOT NULL,
  agent_id             TEXT NOT NULL,
  network              TEXT NOT NULL,
  pairing_id           TEXT NOT NULL,
  enabled              INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  paused               INTEGER NOT NULL CHECK (paused IN (0, 1)),
  revoked              INTEGER NOT NULL CHECK (revoked IN (0, 1)),
  per_tx_micro_ccd     TEXT,
  daily_micro_ccd      TEXT,
  period_micro_ccd     TEXT,
  period_seconds       INTEGER,
  recipient_allowlist  TEXT,
  policy               TEXT NOT NULL CHECK (policy IN ('manual', 'bounded_auto')),
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL,
  period_start         INTEGER NOT NULL,
  period_spent_micro_ccd TEXT NOT NULL,
  PRIMARY KEY (wallet_address, agent_id, network)
);

-- Daily spent accounting, keyed by UTC day. Amounts are bigint decimals.
CREATE TABLE IF NOT EXISTS daily_spent (
  wallet_address     TEXT NOT NULL,
  agent_id           TEXT NOT NULL,
  network            TEXT NOT NULL,
  day_key            TEXT NOT NULL,
  amount_micro_ccd   TEXT NOT NULL,
  PRIMARY KEY (wallet_address, agent_id, network, day_key)
);

CREATE TABLE IF NOT EXISTS reservations (
  id               TEXT PRIMARY KEY,
  wallet_address   TEXT NOT NULL,
  agent_id         TEXT NOT NULL,
  network          TEXT NOT NULL,
  amount_micro_ccd TEXT NOT NULL,
  created_at       INTEGER NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('pending', 'finalized', 'released', 'retained'))
);
CREATE INDEX IF NOT EXISTS ix_reservations_perm
  ON reservations (wallet_address, agent_id, network);

-- Approval tokens. A row may exist before any permission row (requestApproval
-- stores it for lookup), so there is no foreign key to permissions.
CREATE TABLE IF NOT EXISTS approvals (
  id               TEXT PRIMARY KEY,
  wallet_address   TEXT NOT NULL,
  agent_id         TEXT NOT NULL,
  network          TEXT NOT NULL,
  recipient        TEXT NOT NULL,
  amount_micro_ccd TEXT NOT NULL,
  context          TEXT NOT NULL,
  created_at       INTEGER NOT NULL,
  expires_at       INTEGER NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'consumed', 'expired')),
  token            TEXT,
  param_hash       TEXT NOT NULL
);
-- A single-use token, once issued, must belong to exactly one approval.
CREATE UNIQUE INDEX IF NOT EXISTS ux_approvals_token ON approvals (token) WHERE token IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_approvals_perm
  ON approvals (wallet_address, agent_id, network);

-- Permission activity log, append-only, secret-free by construction.
CREATE TABLE IF NOT EXISTS permission_activity (
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  at             INTEGER NOT NULL,
  kind           TEXT NOT NULL,
  wallet_address TEXT NOT NULL,
  agent_id       TEXT NOT NULL,
  network        TEXT NOT NULL,
  detail         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_permission_activity_perm
  ON permission_activity (wallet_address, agent_id, network);
`;

/**
 * v2 (T3): authenticated wallet sessions.
 *
 * Only the SHA-256 hash of the bearer secret is stored — never the secret
 * itself (the secret is returned once, at creation, and is otherwise
 * unrecoverable from the database). The public session id is a random
 * identifier, not a secret; the bearer token is `<id>.<secret>`.
 * `status` is the stored lifecycle state; the effective validity is
 * `status = 'active' AND now <= expires_at` (checked server-side on every
 * resolve, so an expired record is rejected even before it is marked).
 * Sessions are never deleted: revoked and expired rows remain for audit,
 * exactly like pairing and permission records.
 */
const MIGRATION_V2 = `
CREATE TABLE IF NOT EXISTS sessions (
  id             TEXT PRIMARY KEY,
  secret_hash    TEXT NOT NULL,
  wallet_address TEXT NOT NULL,
  agent_id       TEXT NOT NULL,
  network        TEXT NOT NULL,
  pairing_id     TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('active', 'revoked', 'expired')),
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL,
  revoked_at     INTEGER
);
-- A bearer secret belongs to exactly one session.
CREATE UNIQUE INDEX IF NOT EXISTS ux_sessions_secret_hash ON sessions (secret_hash);
CREATE INDEX IF NOT EXISTS ix_sessions_wallet ON sessions (wallet_address);
CREATE INDEX IF NOT EXISTS ix_sessions_agent ON sessions (agent_id);
CREATE INDEX IF NOT EXISTS ix_sessions_pairing ON sessions (pairing_id);

-- Session lifecycle events, append-only, secret-free by construction.
CREATE TABLE IF NOT EXISTS session_events (
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  at             INTEGER NOT NULL,
  session_id     TEXT NOT NULL,
  wallet_address TEXT NOT NULL,
  agent_id       TEXT NOT NULL,
  network        TEXT NOT NULL,
  action         TEXT NOT NULL,
  detail         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_session_events_session ON session_events (session_id);
`;

/**
 * v3: agent runtime registry.
 *
 * `agent_runtimes` is the PERSISTENT liveness record for independent
 * runtimes: one row per runtime instance, keyed by the public runtime id.
 * Only the SHA-256 hash of the runtime credential secret is stored — the
 * raw secret never reaches the database (the runtime holds it; the
 * control plane verifies by hash, constant-time). Rows are never deleted:
 * offline/revoked runtimes remain as historical evidence.
 *
 * `runtime_events` is the append-only, secret-free lifecycle log
 * (registered / heartbeat / rejected / revoked / deregistered / expired).
 * Status fields (last heartbeat, lease expiry, last sequence) are written
 * only by authenticated heartbeats; lease expiry is computed server-side.
 */
const MIGRATION_V3 = `
CREATE TABLE IF NOT EXISTS agent_runtimes (
  runtime_id            TEXT PRIMARY KEY,
  agent_id              TEXT NOT NULL,
  owner_wallet_address  TEXT NOT NULL,
  network               TEXT NOT NULL,
  runtime_version       TEXT NOT NULL,
  protocol_version      TEXT NOT NULL,
  capabilities          TEXT NOT NULL,
  secret_hash           TEXT NOT NULL,
  status                TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  registered_at         INTEGER NOT NULL,
  started_at            INTEGER NOT NULL,
  last_heartbeat_at     INTEGER,
  lease_expires_at      INTEGER,
  last_sequence         INTEGER,
  last_health           TEXT CHECK (last_health IN ('ok', 'degraded', 'unhealthy')),
  last_detail           TEXT,
  updated_at            INTEGER NOT NULL,
  revoked_at            INTEGER
);
CREATE INDEX IF NOT EXISTS ix_runtimes_agent ON agent_runtimes (agent_id);
CREATE INDEX IF NOT EXISTS ix_runtimes_owner ON agent_runtimes (owner_wallet_address);

CREATE TABLE IF NOT EXISTS runtime_events (
  seq                   INTEGER PRIMARY KEY AUTOINCREMENT,
  at                    INTEGER NOT NULL,
  runtime_id            TEXT NOT NULL,
  agent_id              TEXT NOT NULL,
  owner_wallet_address  TEXT NOT NULL,
  network               TEXT NOT NULL,
  action                TEXT NOT NULL CHECK (action IN ('registered', 'heartbeat', 'rejected', 'revoked', 'deregistered', 'expired')),
  detail                TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_runtime_events_owner ON runtime_events (owner_wallet_address);
CREATE INDEX IF NOT EXISTS ix_runtime_events_runtime ON runtime_events (runtime_id);
`;

/**
 * v4: skills registry.
 *
 * `skill_manifests` holds one row per (skill_id, version): the canonical
 * manifest JSON, its SHA-256 integrity hash, lifecycle status, and the
 * publisher account. `skill_grants` binds an agent to an exact skill
 * version: runtime execution checks a live grant immediately before every
 * run, so revocation takes effect on the next execution. Neither table is
 * ever deleted from; lifecycle/grant changes are status flips.
 */
const MIGRATION_V4 = `
CREATE TABLE IF NOT EXISTS skill_manifests (
  skill_id        TEXT NOT NULL,
  version         TEXT NOT NULL,
  manifest_json   TEXT NOT NULL,
  integrity_hash  TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('draft', 'validated', 'active', 'disabled', 'revoked')),
  publisher       TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (skill_id, version)
);
CREATE INDEX IF NOT EXISTS ix_skill_manifests_status ON skill_manifests (status);

CREATE TABLE IF NOT EXISTS skill_grants (
  agent_id        TEXT NOT NULL,
  skill_id        TEXT NOT NULL,
  version         TEXT NOT NULL,
  granted_by      TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  revoked_at      INTEGER,
  PRIMARY KEY (agent_id, skill_id, version)
);
CREATE INDEX IF NOT EXISTS ix_skill_grants_agent ON skill_grants (agent_id);
`;

/**
 * v5: workflow definitions, instances and step executions.
 *
 * Definitions are immutable once stored (workflow_id + version). Instances
 * carry the coordinator (agent/owner) and an idempotency key unique per
 * owner, so a retried start returns the same instance instead of a second
 * execution. Step rows link 1:1 to durable A2A task records in the task
 * store; the engine never deletes rows (history is the audit trail).
 */
const MIGRATION_V5 = `
CREATE TABLE IF NOT EXISTS workflow_definitions (
  workflow_id   TEXT NOT NULL,
  version       TEXT NOT NULL,
  owner         TEXT NOT NULL,
  definition_json TEXT NOT NULL,
  integrity_hash  TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (workflow_id, version)
);

CREATE TABLE IF NOT EXISTS workflow_instances (
  instance_id     TEXT PRIMARY KEY,
  workflow_id     TEXT NOT NULL,
  version         TEXT NOT NULL,
  owner           TEXT NOT NULL,
  coordinator_agent_id TEXT NOT NULL,
  network         TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled', 'reconciling')),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  UNIQUE (owner, idempotency_key)
);
CREATE INDEX IF NOT EXISTS ix_workflow_instances_owner ON workflow_instances (owner, created_at);

CREATE TABLE IF NOT EXISTS workflow_steps (
  instance_id   TEXT NOT NULL,
  step_id       TEXT NOT NULL,
  agent_id      TEXT NOT NULL,
  skill_id      TEXT NOT NULL,
  skill_version TEXT NOT NULL,
  integrity_hash TEXT,
  task_id       TEXT,
  state         TEXT NOT NULL,
  attempt       INTEGER NOT NULL DEFAULT 0,
  output_text   TEXT,
  detail        TEXT NOT NULL DEFAULT '',
  started_at    INTEGER,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (instance_id, step_id)
);
CREATE INDEX IF NOT EXISTS ix_workflow_steps_instance ON workflow_steps (instance_id);
`;

/** Migrations in version order. Index i applies version i + 1. */
/**
 * v6: unified policy documents and the append-only decision audit trail.
 *
 * Policies are immutable per (policy_id, version); a change writes a new
 * version row. Decisions record every ALLOW/DENY/REQUIRE_APPROVAL outcome
 * with the policy version that produced it. Neither table stores secrets.
 */
const MIGRATION_V6 = `
CREATE TABLE IF NOT EXISTS policies (
  policy_id       TEXT NOT NULL,
  version         TEXT NOT NULL,
  owner           TEXT NOT NULL,
  agent_id        TEXT NOT NULL,
  action          TEXT NOT NULL,
  policy_json     TEXT NOT NULL,
  integrity_hash  TEXT NOT NULL,
  status          TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  PRIMARY KEY (policy_id, version)
);
CREATE INDEX IF NOT EXISTS ix_policies_owner_agent ON policies (owner, agent_id, action);

CREATE TABLE IF NOT EXISTS policy_decisions (
  decision_id      TEXT PRIMARY KEY,
  owner            TEXT NOT NULL,
  agent_id         TEXT NOT NULL,
  runtime_id       TEXT,
  action           TEXT NOT NULL,
  resource         TEXT NOT NULL,
  network          TEXT NOT NULL,
  amount_micro_ccd TEXT,
  recipient        TEXT,
  result           TEXT NOT NULL CHECK (result IN ('ALLOW', 'DENY', 'REQUIRE_APPROVAL')),
  reason_code      TEXT NOT NULL,
  policy_id        TEXT,
  policy_version   TEXT,
  approval_id      TEXT,
  digest           TEXT NOT NULL,
  decided_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_policy_decisions_owner ON policy_decisions (owner, decided_at);
`;

/**
 * v7: interoperable identity — agent keys, external pairing challenges and
 * pairings, and scoped inter-agent credentials. Secrets are never stored:
 * challenges keep only a nonce hash, credentials only a secret hash.
 */
const MIGRATION_V7 = `
CREATE TABLE IF NOT EXISTS agent_keys (
  agent_id        TEXT NOT NULL,
  kid             TEXT NOT NULL,
  public_key_pem  TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  created_at      INTEGER NOT NULL,
  revoked_at      INTEGER,
  PRIMARY KEY (agent_id, kid)
);

CREATE TABLE IF NOT EXISTS pairing_challenges (
  challenge_id    TEXT PRIMARY KEY,
  initiator_id    TEXT NOT NULL,
  recipient_id    TEXT NOT NULL,
  network         TEXT NOT NULL,
  nonce_hash      TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending', 'consumed', 'expired')),
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_pairing_challenges_pair ON pairing_challenges (initiator_id, recipient_id, status);

CREATE TABLE IF NOT EXISTS external_pairings (
  pairing_id      TEXT PRIMARY KEY,
  initiator_id    TEXT NOT NULL,
  recipient_id    TEXT NOT NULL,
  network         TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  kid_initiator   TEXT NOT NULL,
  kid_recipient   TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  revoked_at      INTEGER,
  UNIQUE (initiator_id, recipient_id, network)
);

CREATE TABLE IF NOT EXISTS scoped_credentials (
  credential_id   TEXT PRIMARY KEY,
  pairing_id      TEXT NOT NULL,
  issuer_id       TEXT NOT NULL,
  subject_id      TEXT NOT NULL,
  audience_id     TEXT NOT NULL,
  network         TEXT NOT NULL,
  actions_json    TEXT NOT NULL,
  resources_json  TEXT NOT NULL,
  secret_hash     TEXT NOT NULL,
  max_uses        INTEGER NOT NULL,
  uses            INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  revoked_at      INTEGER
);
CREATE INDEX IF NOT EXISTS ix_scoped_credentials_pairing ON scoped_credentials (pairing_id, status);
`;

const MIGRATIONS: string[] = [MIGRATION_V1, MIGRATION_V2, MIGRATION_V3, MIGRATION_V4, MIGRATION_V5, MIGRATION_V6, MIGRATION_V7];

/**
 * Open (or create) the state database at `path` (`:memory:` is allowed for
 * unit tests that do not need reopen), apply pending migrations, and return
 * the connection. Throws on a newer-than-supported schema version or on any
 * migration failure (the failed migration is rolled back).
 */
export function openStateDb(path: string): DatabaseSync {
  const db = openSharedDatabase(path);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = FULL');
    db.exec('PRAGMA busy_timeout = 5000');
    migrate(db);
  } catch (e) {
    // A failed open must not leak the connection (notably the
    // newer-than-supported version refusal).
    try {
      db.close();
    } catch {
      /* ignore */
    }
    throw e;
  }
  return db;
}

function migrate(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
    const current = row?.user_version ?? 0;
    if (current > STATE_SCHEMA_VERSION) {
      throw new Error(
        `state DB schema version ${current} is newer than supported ${STATE_SCHEMA_VERSION}; refusing to open`,
      );
    }
    for (let v = current; v < STATE_SCHEMA_VERSION; v += 1) {
      const sql = MIGRATIONS[v];
      if (sql === undefined) throw new Error(`missing migration for schema version ${v + 1}`);
      db.exec(sql);
    }
    db.exec(`PRAGMA user_version = ${STATE_SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw e;
  }
}
