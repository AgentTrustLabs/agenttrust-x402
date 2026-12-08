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

import { DatabaseSync } from 'node:sqlite';

/** Current schema version. Bump when a new migration is appended. */
export const STATE_SCHEMA_VERSION = 3;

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

/** Migrations in version order. Index i applies version i + 1. */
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

// NOTE: upstream migrations v3-v6 (runtime registry, skills
// registry, workflow engine, policy engine) are not in this
// tree yet; the identity migration above is applied third
// here (schema version 3). When those land, reorder this
// array to v1-v7 and bump the version to 7.
const MIGRATIONS: string[] = [MIGRATION_V1, MIGRATION_V2, MIGRATION_V7];

/**
 * Open (or create) the state database at `path` (`:memory:` is allowed for
 * unit tests that do not need reopen), apply pending migrations, and return
 * the connection. Throws on a newer-than-supported schema version or on any
 * migration failure (the failed migration is rolled back).
 */
export function openStateDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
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
