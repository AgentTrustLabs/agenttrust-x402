/**
 * Owner migration regression tests.
 *
 * Covers the one-agent owner re-key (wallet record, permission-family
 * rows, owner grant, provisioning copy) end to end against scratch
 * databases only: every fixture lives under a fresh temp dir, the live
 * state paths are never opened, and no key material is involved.
 *
 *   1. Dry run plans without writing.
 *   2. Apply re-keys every row for the agent and preserves every value
 *      the re-key must not change; other agents and history are untouched.
 *      The old grant is superseded with provenance and NO grant row is
 *      created for the new owner: the new owner has no owner
 *      authorization until they complete authorize with a valid
 *      signature through the holder-signed authorize flow.
 *   3. A second apply is an already-migrated no-op.
 *   4. Each conflict refuses before any write, with its own reason.
 *   5. Rollback restores the pre-migration rows exactly; a second
 *      rollback is a nothing-to-rollback no-op.
 *   6. Gate: after migration the new owner passes `wallet_get_status`
 *      and the old owner fails it with `owner_mismatch`, while the
 *      control agent still accepts its own owner; the owner grant
 *      store and the authorize route agree.
 *   7. Wallet-record gate: the exact-triple lookup the A2A launcher
 *      uses misses for the new owner before migration and hits the
 *      same active sender row after; a dry-run leaves every database
 *      file byte-identical.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/owner-migration.test.mts
 */

import { eq, ok, ROOT } from './helpers.mjs';
import { createHash, generateKeyPairSync, sign as edSign } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { openStateDb } from '../src/pairing/persistentState.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { OwnerAuthorizationStore } from '../src/pairing/ownerAuthorization.js';
import { ProvisioningStore, type AgentCredentialDeploymentBuild } from '../src/pairing/agentProvisioning.js';
import { runOwnerMigration, OwnerMigrationError } from '../src/pairing/ownerMigration.js';
import { createPersistentStores } from '../src/pairing/persistentStores.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { AgenticWalletManager } from '../src/pairing/agenticWallet.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { WalletSkills } from '../src/pairing/walletSkills.js';

const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const OLD_OWNER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const NEW_OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SENDER_1004 = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const SENDER_1500 = '4jaNVVejGDeKv9N5zTks1Xt64o2jbt1ZPBEamNiajuhjT5xXHe';
const OTHER = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const GRANT_TTL = 90 * 24 * 3600;

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const OLD_AUTH_SCHEMA = `
CREATE TABLE owner_authorizations (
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
CREATE UNIQUE INDEX ux_owner_auth_active
  ON owner_authorizations(agent_id, network) WHERE state = 'active';
`;

const PROV_SCHEMA = `
CREATE TABLE provisioning_attempts (
  attempt_id               TEXT PRIMARY KEY,
  wallet_id                TEXT NOT NULL,
  agent_id                 TEXT NOT NULL,
  owner_wallet_address     TEXT NOT NULL,
  network                  TEXT NOT NULL,
  state                    TEXT NOT NULL,
  identity_credential_index INTEGER NOT NULL,
  recovery_identity_credential_index INTEGER,
  expected_account_address TEXT,
  credential_id            TEXT,
  sign_digest_hex          TEXT,
  agent_public_key_hex     TEXT,
  recovery_public_key_hex  TEXT,
  tx_hash                  TEXT,
  build_json               TEXT,
  failure_reason           TEXT,
  created_at               INTEGER NOT NULL,
  updated_at               INTEGER NOT NULL
);
CREATE TABLE provisioning_events (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  attempt_id  TEXT NOT NULL,
  wallet_id   TEXT NOT NULL,
  event       TEXT NOT NULL,
  detail      TEXT NOT NULL
);
`;

interface Fixture {
  dir: string;
  statePath: string;
  walletPath: string;
  provPath: string;
}

function buildFixtures(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'owner-migration-'));
  const statePath = join(dir, 'e2e.sqlite');
  const walletPath = join(dir, 'wallets.db');
  const provPath = join(dir, 'provisioning.db');

  const sdb = openStateDb(statePath);
  sdb.exec(`ALTER TABLE permissions ADD COLUMN expires_at INTEGER`);
  sdb.exec(OLD_AUTH_SCHEMA);
  const ins = (sql: string, ...p: unknown[]) => sdb.prepare(sql).run(...p);
  ins(`INSERT INTO pairings (id, agent_id, wallet_address, network, state, challenge_id, created_at, verified_at, paired_at, revoked_at)
       VALUES ('pair-1004','1004',?,'${NETWORK}','paired','chal-pair',1795400000,1795400001,1795400002,NULL)`, NEW_OWNER);
  ins(`INSERT INTO pairings (id, agent_id, wallet_address, network, state, challenge_id, created_at, verified_at, paired_at, revoked_at)
       VALUES ('pair-1500','1500',?,'${NETWORK}','paired','chal-pair-1500',1795400000,1795400001,1795400002,NULL)`, OLD_OWNER);
  ins(`INSERT INTO pairing_events (pairing_id, agent_id, wallet_address, network, action, detail, at)
       VALUES ('pair-1004','1004',?,'${NETWORK}','paired','ok',1795400002)`, NEW_OWNER);
  ins(`INSERT INTO permissions (wallet_address, agent_id, network, pairing_id, enabled, paused, revoked,
       per_tx_micro_ccd, daily_micro_ccd, period_micro_ccd, period_seconds, recipient_allowlist, policy,
       created_at, updated_at, period_start, period_spent_micro_ccd, expires_at)
       VALUES (?,'1004','${NETWORK}','pair-1004',1,0,0,'1','10','100',604800,?,'bounded_auto',1795400000,1795400000,1795400000,'0',NULL)`,
    OLD_OWNER, JSON.stringify([NEW_OWNER]));
  ins(`INSERT INTO permissions (wallet_address, agent_id, network, pairing_id, enabled, paused, revoked,
       per_tx_micro_ccd, daily_micro_ccd, period_micro_ccd, period_seconds, recipient_allowlist, policy,
       created_at, updated_at, period_start, period_spent_micro_ccd, expires_at)
       VALUES (?,'1500','${NETWORK}','pair-1500',1,0,0,'5','50','500',604800,NULL,'manual',1795400000,1795400000,1795400000,'0',1795678972)`,
    OLD_OWNER);
  ins(`INSERT INTO daily_spent (wallet_address, agent_id, network, day_key, amount_micro_ccd) VALUES (?,'1004','${NETWORK}','2026-12-01','1')`, OLD_OWNER);
  ins(`INSERT INTO daily_spent (wallet_address, agent_id, network, day_key, amount_micro_ccd) VALUES (?,'1004','${NETWORK}','2026-12-02','2')`, OLD_OWNER);
  ins(`INSERT INTO daily_spent (wallet_address, agent_id, network, day_key, amount_micro_ccd) VALUES (?,'1500','${NETWORK}','2026-12-01','7')`, OLD_OWNER);
  ins(`INSERT INTO reservations (id, wallet_address, agent_id, network, amount_micro_ccd, created_at, status) VALUES ('res-1',?,'1004','${NETWORK}','1',1795471000,'finalized')`, OLD_OWNER);
  ins(`INSERT INTO reservations (id, wallet_address, agent_id, network, amount_micro_ccd, created_at, status) VALUES ('res-2',?,'1004','${NETWORK}','1',1795471001,'finalized')`, OLD_OWNER);
  ins(`INSERT INTO reservations (id, wallet_address, agent_id, network, amount_micro_ccd, created_at, status) VALUES ('res-3',?,'1500','${NETWORK}','3',1795471002,'pending')`, OLD_OWNER);
  ins(`INSERT INTO approvals (id, wallet_address, agent_id, network, recipient, amount_micro_ccd, context, created_at, expires_at, status, token, param_hash)
       VALUES ('appr-1004',?,'1004','${NETWORK}',?,'1','ctx-1004',1795471000,1795474600,'pending',NULL,'ph-1004')`, OLD_OWNER, NEW_OWNER);
  ins(`INSERT INTO approvals (id, wallet_address, agent_id, network, recipient, amount_micro_ccd, context, created_at, expires_at, status, token, param_hash)
       VALUES ('appr-1500',?,'1500','${NETWORK}',?,'3','ctx',1795471000,1795474600,'pending',NULL,'ph')`, OLD_OWNER, NEW_OWNER);
  ins(`INSERT INTO permission_activity (at, kind, wallet_address, agent_id, network, detail) VALUES (1795400000,'permission_granted',?,'1004','${NETWORK}','policy=bounded_auto')`, OLD_OWNER);
  ins(`INSERT INTO sessions (id, secret_hash, wallet_address, agent_id, network, pairing_id, status, created_at, expires_at, revoked_at)
       VALUES ('sess-1004','hash-1004',?,'1004','${NETWORK}','pair-1004','active',1795400000,1795486400,NULL)`, NEW_OWNER);
  ins(`INSERT INTO session_events (session_id, wallet_address, agent_id, network, action, detail, at)
       VALUES ('sess-1004',?,'1004','${NETWORK}','created','ok',1795400000)`, NEW_OWNER);
  const authId = (w: string, a: string) =>
    createHash('sha256').update(`${w}:${a}:${NETWORK}:challenge-1`).digest('hex');
  ins(`INSERT INTO owner_authorizations (id, wallet_address, agent_id, network, state, challenge_id, created_at, authorized_at, revoked_at, expires_at, scope)
       VALUES (?,?,?,?, 'active','challenge-1',1795471000,1795471072,NULL,1803247072,'provisioning + permissions')`,
    authId(OLD_OWNER, '1004'), OLD_OWNER, '1004', NETWORK);
  ins(`INSERT INTO owner_authorizations (id, wallet_address, agent_id, network, state, challenge_id, created_at, authorized_at, revoked_at, expires_at, scope)
       VALUES (?,?,?,?, 'active','challenge-1500',1795471000,1795471072,NULL,1803247072,'provisioning + permissions')`,
    authId(OLD_OWNER, '1500'), OLD_OWNER, '1500', NETWORK);
  sdb.close();

  const wstore = new WalletStore({ path: walletPath });
  wstore.close();
  const wdb = new DatabaseSync(walletPath);
  wdb.prepare(`INSERT INTO agent_wallets (wallet_id, agent_id, owner_wallet_address, network, genesis_hash, account_address,
      signing_public_key, status, funding_status, balance_micro_ccd, created_at, updated_at,
      deployment_status, recovery_credential_status, credential_index, threshold, recovery_public_key,
      pending_signing_public_key, agent_credential_id, recovery_credential_id, recovery_identity_credential_index)
    VALUES ('w_10d170ca7938666a2fcf26e4','1004',?,? ,?,?,'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899','active','funded','19509732071',1795400000,1795400000,'deployed','installed',3,1,'00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff',NULL,NULL,NULL,NULL)`)
    .run(OLD_OWNER, NETWORK, GENESIS, SENDER_1004);
  wdb.prepare(`INSERT INTO agent_wallets (wallet_id, agent_id, owner_wallet_address, network, genesis_hash, account_address,
      signing_public_key, status, funding_status, balance_micro_ccd, created_at, updated_at,
      deployment_status, recovery_credential_status, credential_index, threshold, recovery_public_key,
      pending_signing_public_key, agent_credential_id, recovery_credential_id, recovery_identity_credential_index)
    VALUES ('w_1500aaaa','1500',?,? ,?,?,'bbccddeeff00112233445566778899aabbccddeeff00112233445566778899aa','active','funded','100',1795400000,1795400000,'deployed','installed',4,1,'112233445566778899aabbccddeeff00112233445566778899aabbccddeeff00',NULL,NULL,NULL,NULL)`)
    .run(OLD_OWNER, NETWORK, GENESIS, SENDER_1500);
  wdb.prepare(`INSERT INTO wallet_events (at, wallet_id, agent_id, owner_wallet_address, network, event, detail)
    VALUES (1795400000,'w_10d170ca7938666a2fcf26e4','1004',?,?,'wallet_provisioned','ok')`).run(OLD_OWNER, NETWORK);
  wdb.close();

  const pdb = new DatabaseSync(provPath);
  pdb.exec(PROV_SCHEMA);
  pdb.prepare(`INSERT INTO provisioning_attempts (attempt_id, wallet_id, agent_id, owner_wallet_address, network, state,
      identity_credential_index, recovery_identity_credential_index, expected_account_address, credential_id,
      sign_digest_hex, agent_public_key_hex, recovery_public_key_hex, tx_hash, build_json, failure_reason, created_at, updated_at)
    VALUES ('att-1004-1','w_10d170ca7938666a2fcf26e4','1004',?,?,'submitted',3,4,?,NULL,NULL,NULL,NULL,NULL,NULL,NULL,1795400000,1795400000)`)
    .run(OLD_OWNER, NETWORK, SENDER_1004);
  pdb.prepare(`INSERT INTO provisioning_attempts (attempt_id, wallet_id, agent_id, owner_wallet_address, network, state,
      identity_credential_index, recovery_identity_credential_index, expected_account_address, credential_id,
      sign_digest_hex, agent_public_key_hex, recovery_public_key_hex, tx_hash, build_json, failure_reason, created_at, updated_at)
    VALUES ('att-1500-1','w_1500aaaa','1500',?,?,'submitted',4,5,?,NULL,NULL,NULL,NULL,NULL,NULL,NULL,1795400000,1795400000)`)
    .run(OLD_OWNER, NETWORK, SENDER_1500);
  pdb.prepare(`INSERT INTO provisioning_events (at, attempt_id, wallet_id, event, detail) VALUES (1795400000,'att-1004-1','w_10d170ca7938666a2fcf26e4','submitted','ok')`).run();
  pdb.close();
  return { dir, statePath, walletPath, provPath };
}

function q(db: DatabaseSync, sql: string, ...p: unknown[]) {
  return db.prepare(sql).all(...p) as Record<string, unknown>[];
}
function q1(db: DatabaseSync, sql: string, ...p: unknown[]) {
  return db.prepare(sql).get(...p) as Record<string, unknown> | undefined;
}

function dumpAll(f: Fixture): Record<string, unknown> {
  const sdb = new DatabaseSync(f.statePath, { readOnly: true });
  const wdb = new DatabaseSync(f.walletPath, { readOnly: true });
  const pdb = new DatabaseSync(f.provPath, { readOnly: true });
  try {
    const stripUpdated = (rows: Record<string, unknown>[]) =>
      rows.map((r) => {
        const c = { ...r };
        delete c['updated_at'];
        return c;
      });
    // The table rebuild that admits the new grant state adds two
    // provenance columns (null for untouched rows); strip them so the
    // comparison is about row values, not about the schema evolution.
    const stripProvenance = (rows: Record<string, unknown>[]) =>
      rows.map((r) => {
        const c = { ...r };
        delete c['superseded_at'];
        delete c['superseded_by'];
        return c;
      });
    return {
      permissions: q(sdb, `SELECT * FROM permissions ORDER BY wallet_address, agent_id`),
      daily_spent: q(sdb, `SELECT * FROM daily_spent ORDER BY wallet_address, agent_id, day_key`),
      reservations: q(sdb, `SELECT * FROM reservations ORDER BY id`),
      approvals: q(sdb, `SELECT * FROM approvals ORDER BY id`),
      owner_authorizations: stripProvenance(q(sdb, `SELECT * FROM owner_authorizations ORDER BY id`)),
      pairings: q(sdb, `SELECT * FROM pairings ORDER BY id`),
      sessions: q(sdb, `SELECT * FROM sessions ORDER BY id`),
      pairing_events: q(sdb, `SELECT * FROM pairing_events ORDER BY pairing_id`),
      permission_activity: q(sdb, `SELECT * FROM permission_activity ORDER BY at`),
      session_events: q(sdb, `SELECT * FROM session_events ORDER BY session_id`),
      agent_wallets: stripUpdated(q(wdb, `SELECT * FROM agent_wallets ORDER BY wallet_id`)),
      wallet_events: q(wdb, `SELECT * FROM wallet_events ORDER BY wallet_id`),
      provisioning_attempts: q(pdb, `SELECT * FROM provisioning_attempts ORDER BY attempt_id`),
      provisioning_events: q(pdb, `SELECT * FROM provisioning_events ORDER BY seq`),
    };
  } finally {
    sdb.close();
    wdb.close();
    pdb.close();
  }
}

const fixtureResolver = async () => ({ ok: true as const, ownerAccount: NEW_OWNER });
const baseOpts = (f: Fixture, mode: 'dry-run' | 'apply' | 'rollback') => ({
  agentId: '1004',
  fromOwner: OLD_OWNER,
  stateDbPath: f.statePath,
  walletDbPath: f.walletPath,
  provisioningDbPath: f.provPath,
  mode,
  resolveRegistryOwner: fixtureResolver,
});

async function expectRefusal(name: string, fn: () => Promise<unknown>, reason: string) {
  try {
    await fn();
    eq(name, 'no error thrown', `OwnerMigrationError(${reason})`);
  } catch (e) {
    const got = e instanceof OwnerMigrationError ? e.reason : `non-migration error: ${String(e)}`;
    eq(got, reason, name);
    ok(e instanceof OwnerMigrationError ? !e.partial : true, `${name} refused before any write`);
  }
}

function cleanup(f: Fixture) {
  rmSync(f.dir, { recursive: true, force: true });
}

// ── 1. dry run ───────────────────────────────────────────────────────────────

test('01. dry run plans the migration and writes nothing', async () => {
  const f = buildFixtures();
  try {
    const before = dumpAll(f);
    const r = await runOwnerMigration(baseOpts(f, 'dry-run'));
    eq(r.outcome, 'planned', 'dry outcome');
    eq(r.toOwner, NEW_OWNER, 'dry target owner');
    eq(r.provisioning, 'planned', 'dry provisioning planned');
    ok(r.otherAgentsUnchanged, 'dry other agents unchanged');
    const after = dumpAll(f);
    eq(JSON.stringify(after), JSON.stringify(before), 'dry run changed no row');
    const sdb = new DatabaseSync(f.statePath, { readOnly: true });
    try {
      eq(q(sdb, `SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name='owner_migrations'`)[0]!['c'], 0, 'dry run created no record table');
    } finally {
      sdb.close();
    }
  } finally {
    cleanup(f);
  }
});

// ── 2. happy path ────────────────────────────────────────────────────────────

test('02. apply re-keys the wallet row and preserves everything else on it', async () => {
  const f = buildFixtures();
  try {
    const r = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(r.outcome, 'applied', 'apply outcome');
    ok(typeof r.migrationId === 'string' && r.migrationId.length > 0, 'migration id present');
    eq(r.provisioning, 'updated', 'provisioning updated');
    ok(r.otherAgentsUnchanged, 'other agents unchanged');
    const wdb = new DatabaseSync(f.walletPath, { readOnly: true });
    try {
      const w = q1(wdb, `SELECT * FROM agent_wallets WHERE agent_id='1004'`);
      eq(w!['owner_wallet_address'], NEW_OWNER, 'wallet owner moved');
      eq(w!['wallet_id'], 'w_10d170ca7938666a2fcf26e4', 'wallet id unchanged');
      eq(w!['account_address'], SENDER_1004, 'wallet sender unchanged');
      eq(w!['credential_index'], 3, 'credential index unchanged');
      eq(w!['threshold'], 1, 'threshold unchanged');
      eq(String(w!['balance_micro_ccd']), '19509732071', 'balance unchanged');
      eq(w!['status'], 'active', 'status unchanged');
      const w1500 = q1(wdb, `SELECT * FROM agent_wallets WHERE agent_id='1500'`);
      eq(w1500!['owner_wallet_address'], OLD_OWNER, '1500 wallet untouched');
      eq(w1500!['account_address'], SENDER_1500, '1500 sender untouched');
    } finally {
      wdb.close();
    }
  } finally {
    cleanup(f);
  }
});

test('03. apply re-keys the permission family with values preserved', async () => {
  const f = buildFixtures();
  try {
    const r = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(r.outcome, 'applied', 'apply outcome');
    const sdb = new DatabaseSync(f.statePath, { readOnly: true });
    try {
      const p = q1(sdb, `SELECT * FROM permissions WHERE agent_id='1004'`);
      eq(p!['wallet_address'], NEW_OWNER, 'permission re-keyed');
      eq(String(p!['per_tx_micro_ccd']), '1', 'per-tx limit kept');
      eq(String(p!['daily_micro_ccd']), '10', 'daily limit kept');
      eq(String(p!['period_micro_ccd']), '100', 'period limit kept');
      eq(p!['period_seconds'], 604800, 'period kept');
      eq(p!['recipient_allowlist'], JSON.stringify([NEW_OWNER]), 'allowlist kept');
      eq(p!['policy'], 'bounded_auto', 'policy kept');
      eq(p!['expires_at'], null, 'expiry kept null');
      eq(p!['enabled'], 1, 'enabled kept');
      eq(q(sdb, `SELECT * FROM permissions WHERE agent_id='1004' AND wallet_address=?`, OLD_OWNER).length, 0, 'no permission row left at old owner');
      const daily = q(sdb, `SELECT day_key, amount_micro_ccd FROM daily_spent WHERE agent_id='1004' ORDER BY day_key`)
        .map((r) => ({ day_key: r['day_key'], amount_micro_ccd: String(r['amount_micro_ccd']) }));
      eq(JSON.stringify(daily), JSON.stringify([
        { day_key: '2026-12-01', amount_micro_ccd: '1' },
        { day_key: '2026-12-02', amount_micro_ccd: '2' },
      ]), 'daily spent re-keyed with amounts kept');
      const res = q(sdb, `SELECT id, status FROM reservations WHERE agent_id='1004' ORDER BY id`);
      eq(JSON.stringify(res), JSON.stringify([
        { id: 'res-1', status: 'finalized' },
        { id: 'res-2', status: 'finalized' },
      ]), 'reservations re-keyed, finalized status kept');
      const appr = q1(sdb, `SELECT * FROM approvals WHERE agent_id='1004'`);
      eq(appr!['wallet_address'], NEW_OWNER, 'approval re-keyed');
      eq(appr!['recipient'], NEW_OWNER, 'approval recipient kept');
      eq(String(appr!['amount_micro_ccd']), '1', 'approval amount kept');
      eq(appr!['status'], 'pending', 'approval status kept');
      const p1500 = q1(sdb, `SELECT * FROM permissions WHERE agent_id='1500'`);
      eq(p1500!['wallet_address'], OLD_OWNER, '1500 permission untouched');
      eq(p1500!['expires_at'], 1795678972, '1500 expiry untouched');
      eq(String(q(sdb, `SELECT * FROM daily_spent WHERE agent_id='1500'`)[0]!['amount_micro_ccd']), '7', '1500 daily untouched');
      eq(q(sdb, `SELECT * FROM reservations WHERE agent_id='1500'`)[0]!['status'], 'pending', '1500 reservation untouched');
    } finally {
      sdb.close();
    }
    const pdb = new DatabaseSync(f.provPath, { readOnly: true });
    try {
      const att = q1(pdb, `SELECT * FROM provisioning_attempts WHERE agent_id='1004'`);
      eq(att!['owner_wallet_address'], NEW_OWNER, 'provisioning re-keyed');
      eq(att!['wallet_id'], 'w_10d170ca7938666a2fcf26e4', 'provisioning wallet id kept');
      eq(att!['state'], 'submitted', 'provisioning state kept');
      eq(q1(pdb, `SELECT * FROM provisioning_attempts WHERE agent_id='1500'`)!['owner_wallet_address'], OLD_OWNER, '1500 provisioning untouched');
    } finally {
      pdb.close();
    }
  } finally {
    cleanup(f);
  }
});

test('04. apply supersedes the old grant with provenance and creates no grant for the new owner', async () => {
  const f = buildFixtures();
  try {
    const r = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(r.outcome, 'applied', 'apply outcome');
    const sdb = new DatabaseSync(f.statePath, { readOnly: true });
    try {
      const oldRow = q1(sdb, `SELECT * FROM owner_authorizations WHERE wallet_address=? AND agent_id='1004'`, OLD_OWNER);
      eq(oldRow!['state'], 'superseded', 'old grant superseded, not revoked');
      eq(oldRow!['revoked_at'], null, 'old grant never revoked');
      eq(oldRow!['superseded_by'], `owner-migration:${r.migrationId}`, 'superseded provenance names the migration');
      ok(typeof oldRow!['superseded_at'] === 'number', 'superseded timestamp set');
      eq(oldRow!['authorized_at'], 1795471072, 'old grant authorizedAt preserved');
      eq(oldRow!['expires_at'], 1803247072, 'old grant expiresAt preserved');
      eq(oldRow!['challenge_id'], 'challenge-1', 'old grant challenge preserved');
      // No grant row is created for the new owner: migration only
      // supersedes the old row. The new owner has no owner
      // authorization until they complete authorize with a valid
      // signature through the holder-signed authorize flow.
      eq(q(sdb, `SELECT * FROM owner_authorizations WHERE wallet_address=? AND agent_id='1004'`, NEW_OWNER).length, 0, 'no grant row created for the new owner');
      const row1500 = q1(sdb, `SELECT * FROM owner_authorizations WHERE agent_id='1500'`);
      eq(row1500!['wallet_address'], OLD_OWNER, '1500 grant untouched');
      eq(row1500!['state'], 'active', '1500 grant still active');
      const rec = q1(sdb, `SELECT * FROM owner_migrations WHERE migration_id=?`, r.migrationId);
      eq(rec!['state'], 'applied', 'record applied');
      eq(rec!['from_owner'], OLD_OWNER, 'record from owner');
      eq(rec!['to_owner'], NEW_OWNER, 'record to owner');
      ok(typeof rec!['completed_at'] === 'number', 'record completed');
    } finally {
      sdb.close();
    }
  } finally {
    cleanup(f);
  }
});

test('05. apply leaves pairings, sessions and history untouched', async () => {
  const f = buildFixtures();
  try {
    const before = dumpAll(f);
    const r = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(r.outcome, 'applied', 'apply outcome');
    const after = dumpAll(f);
    for (const k of ['pairings', 'sessions', 'pairing_events', 'permission_activity', 'session_events', 'wallet_events', 'provisioning_events'] as const) {
      eq(JSON.stringify(after[k]), JSON.stringify(before[k]), `${k} untouched`);
    }
  } finally {
    cleanup(f);
  }
});

// ── 3. idempotency ───────────────────────────────────────────────────────────

test('06. a second apply is an already-migrated no-op with the same record', async () => {
  const f = buildFixtures();
  try {
    const first = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(first.outcome, 'applied', 'first apply');
    const afterFirst = dumpAll(f);
    const second = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(second.outcome, 'already-migrated', 'second apply outcome');
    eq(second.migrationId, first.migrationId, 'same migration record');
    eq(JSON.stringify(dumpAll(f)), JSON.stringify(afterFirst), 'second apply changed no row');
    const dry = await runOwnerMigration(baseOpts(f, 'dry-run'));
    eq(dry.outcome, 'already-migrated', 'dry run after apply reports already-migrated');
  } finally {
    cleanup(f);
  }
});

// ── 4. conflicts ─────────────────────────────────────────────────────────────

test('07. wrong --from refuses before any write', async () => {
  const f = buildFixtures();
  try {
    const before = dumpAll(f);
    await expectRefusal('wrong from', () => runOwnerMigration({
      ...baseOpts(f, 'apply'), fromOwner: OTHER,
    }), 'wallet_owner_unexpected');
    eq(JSON.stringify(dumpAll(f)), JSON.stringify(before), 'wrong-from refusal wrote nothing');
  } finally {
    cleanup(f);
  }
});

test('08. registry resolution failure refuses before any write', async () => {
  const f = buildFixtures();
  try {
    const before = dumpAll(f);
    await expectRefusal('registry failure', () => runOwnerMigration({
      ...baseOpts(f, 'apply'),
      resolveRegistryOwner: async () => ({ ok: false as const, reason: 'registry unreachable' }),
    }), 'registry_resolution_failed');
    eq(JSON.stringify(dumpAll(f)), JSON.stringify(before), 'registry-failure refusal wrote nothing');
  } finally {
    cleanup(f);
  }
});

test('09. registry owner equal to the source refuses', async () => {
  const f = buildFixtures();
  try {
    await expectRefusal('owner equals source', () => runOwnerMigration({
      ...baseOpts(f, 'apply'),
      resolveRegistryOwner: async () => ({ ok: true as const, ownerAccount: OLD_OWNER }),
    }), 'registry_owner_equals_source');
  } finally {
    cleanup(f);
  }
});

test('10. expect-owner pin mismatch refuses', async () => {
  const f = buildFixtures();
  try {
    await expectRefusal('pin mismatch', () => runOwnerMigration({
      ...baseOpts(f, 'apply'), expectOwner: OTHER,
    }), 'registry_owner_unexpected');
  } finally {
    cleanup(f);
  }
});

test('11. target rows already present refuse', async () => {
  const f = buildFixtures();
  try {
    const sdb = new DatabaseSync(f.statePath);
    sdb.prepare(`INSERT INTO permissions (wallet_address, agent_id, network, pairing_id, enabled, paused, revoked,
      per_tx_micro_ccd, daily_micro_ccd, period_micro_ccd, period_seconds, recipient_allowlist, policy,
      created_at, updated_at, period_start, period_spent_micro_ccd, expires_at)
      VALUES (?,'1004','${NETWORK}','pair-1004',1,0,0,'9','9','9',604800,NULL,'manual',1795400000,1795400000,1795400000,'0',NULL)`).run(NEW_OWNER);
    sdb.close();
    await expectRefusal('target permission exists', () => runOwnerMigration(baseOpts(f, 'apply')), 'target_permission_exists');
  } finally {
    cleanup(f);
  }
  const f2 = buildFixtures();
  try {
    const sdb = new DatabaseSync(f2.statePath);
    sdb.prepare(`INSERT INTO daily_spent (wallet_address, agent_id, network, day_key, amount_micro_ccd) VALUES (?,'1004','${NETWORK}','2026-12-03','5')`).run(NEW_OWNER);
    sdb.close();
    await expectRefusal('target daily rows exist', () => runOwnerMigration(baseOpts(f2, 'apply')), 'target_rows_exist');
  } finally {
    cleanup(f2);
  }
  const f3 = buildFixtures();
  try {
    const sdb = new DatabaseSync(f3.statePath);
    // The old-check fixture cannot hold a superseded row, so retire the
    // old grant first, then plant a live grant for the new owner.
    sdb.prepare(`UPDATE owner_authorizations SET state='revoked', revoked_at=1795472000 WHERE wallet_address=? AND agent_id='1004'`).run(OLD_OWNER);
    sdb.prepare(`INSERT INTO owner_authorizations (id, wallet_address, agent_id, network, state, challenge_id, created_at, authorized_at, revoked_at, expires_at, scope)
      VALUES ('preexisting-new','${NEW_OWNER}','1004','${NETWORK}','active','challenge-x',1795471000,1795471072,NULL,1803247072,'provisioning + permissions')`).run();
    sdb.close();
    await expectRefusal('target grant exists', () => runOwnerMigration(baseOpts(f3, 'apply')), 'target_owner_auth_exists');
  } finally {
    cleanup(f3);
  }
});

test('12. missing wallet row refuses', async () => {
  const f = buildFixtures();
  try {
    const wdb = new DatabaseSync(f.walletPath);
    wdb.prepare(`DELETE FROM agent_wallets WHERE agent_id='1004'`).run();
    wdb.close();
    await expectRefusal('missing wallet row', () => runOwnerMigration(baseOpts(f, 'apply')), 'wallet_row_missing');
  } finally {
    cleanup(f);
  }
});

test('13. missing permission row refuses', async () => {
  const f = buildFixtures();
  try {
    const sdb = new DatabaseSync(f.statePath);
    sdb.prepare(`DELETE FROM permissions WHERE agent_id='1004'`).run();
    sdb.close();
    await expectRefusal('missing permission row', () => runOwnerMigration(baseOpts(f, 'apply')), 'permission_row_missing');
  } finally {
    cleanup(f);
  }
});

test('14. live state paths are refused in every mode', async () => {
  const f = buildFixtures();
  try {
    await expectRefusal('live state path', () => runOwnerMigration({
      ...baseOpts(f, 'dry-run'),
      stateDbPath: '/home/ubuntu/agenttrust-e2e-staging/state/e2e.sqlite',
    }), 'live_path_refused');
    await expectRefusal('live wallet path', () => runOwnerMigration({
      ...baseOpts(f, 'apply'),
      walletDbPath: '/home/ubuntu/agenttrust-e2e-staging/state/wallets.db',
    }), 'live_path_refused');
  } finally {
    cleanup(f);
  }
});

test('15. a bad agent id refuses', async () => {
  const f = buildFixtures();
  try {
    await expectRefusal('bad agent id', () => runOwnerMigration({
      ...baseOpts(f, 'apply'), agentId: 'not-a-token',
    }), 'invalid_agent_id');
  } finally {
    cleanup(f);
  }
});

test('16. a missing provisioning file is a recorded skip, never a created file', async () => {
  const f = buildFixtures();
  try {
    const missing = join(f.dir, 'no-such-provisioning.db');
    const r = await runOwnerMigration({ ...baseOpts(f, 'apply'), provisioningDbPath: missing });
    eq(r.outcome, 'applied', 'apply outcome without provisioning file');
    eq(r.provisioning, 'skipped-missing', 'provisioning skipped-missing');
    eq(existsSync(missing), false, 'provisioning file not created');
  } finally {
    cleanup(f);
  }
});

// ── 5. rollback ──────────────────────────────────────────────────────────────

test('17. rollback restores the pre-migration rows exactly', async () => {
  const f = buildFixtures();
  try {
    const before = dumpAll(f);
    const applied = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(applied.outcome, 'applied', 'apply outcome');
    const rolled = await runOwnerMigration(baseOpts(f, 'rollback'));
    eq(rolled.outcome, 'rolled-back', 'rollback outcome');
    eq(rolled.migrationId, applied.migrationId, 'rollback names the same migration');
    eq(JSON.stringify(dumpAll(f)), JSON.stringify(before), 'rollback restored every row exactly');
    const sdb = new DatabaseSync(f.statePath, { readOnly: true });
    try {
      const rec = q1(sdb, `SELECT * FROM owner_migrations WHERE migration_id=?`, applied.migrationId);
      eq(rec!['state'], 'rolled_back', 'record rolled back');
      const oldRow = q1(sdb, `SELECT * FROM owner_authorizations WHERE wallet_address=? AND agent_id='1004'`, OLD_OWNER);
      eq(oldRow!['state'], 'active', 'old grant active again');
      eq(oldRow!['superseded_at'], null, 'old grant superseded timestamp cleared');
      eq(oldRow!['superseded_by'], null, 'old grant superseded provenance cleared');
      eq(oldRow!['authorized_at'], 1795471072, 'old grant authorizedAt preserved through the round trip');
      eq(q(sdb, `SELECT * FROM owner_authorizations WHERE wallet_address=? AND agent_id='1004'`, NEW_OWNER).length, 0, 'no grant row for the new owner after rollback (migration creates none, rollback deletes none)');
      eq(q(sdb, `SELECT * FROM permissions WHERE agent_id='1004'`)[0]!['wallet_address'], OLD_OWNER, 'permission back at old owner');
    } finally {
      sdb.close();
    }
    const again = await runOwnerMigration(baseOpts(f, 'rollback'));
    eq(again.outcome, 'nothing-to-rollback', 'second rollback is a no-op');
    const reapplied = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(reapplied.outcome, 'applied', 'apply after rollback succeeds');
    ok(reapplied.migrationId !== applied.migrationId, 'apply after rollback gets a fresh migration id');
  } finally {
    cleanup(f);
  }
});

test('18. rollback with nothing to roll back is a no-op', async () => {
  const f = buildFixtures();
  try {
    const before = dumpAll(f);
    const r = await runOwnerMigration(baseOpts(f, 'rollback'));
    eq(r.outcome, 'nothing-to-rollback', 'rollback outcome on a fresh fixture');
    eq(JSON.stringify(dumpAll(f)), JSON.stringify(before), 'nothing-to-rollback wrote nothing');
  } finally {
    cleanup(f);
  }
});

// ── 6. gates ─────────────────────────────────────────────────────────────────

function openGateStack(f: Fixture) {
  const walletStore = new WalletStore({ path: f.walletPath });
  const mgr = new AgenticWalletManager({
    store: walletStore,
    keyStore: new InMemoryWalletKeyStore(),
    permissions: new PermissionManager({ now: () => 1796000000000 }),
    now: () => 1796000000000,
  });
  const skills = new WalletSkills({ wallets: mgr });
  return { walletStore, mgr, skills };
}

test('19. wallet_get_status accepts the new owner and rejects the old owner after migration', async () => {
  const f = buildFixtures();
  try {
    let gate = openGateStack(f);
    const preNew = await gate.skills.invoke({ agentId: '1004', ownerWalletAddress: NEW_OWNER, network: NETWORK }, 'wallet_get_status', {});
    eq(preNew.ok, false, 'new owner rejected before migration');
    eq(preNew.code, 'owner_mismatch', 'new owner rejected with owner_mismatch before migration');
    const preOld = await gate.skills.invoke({ agentId: '1004', ownerWalletAddress: OLD_OWNER, network: NETWORK }, 'wallet_get_status', {});
    eq(preOld.ok, true, 'old owner accepted before migration');
    gate.walletStore.close();
    const r = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(r.outcome, 'applied', 'apply outcome');
    gate = openGateStack(f);
    try {
      const postNew = await gate.skills.invoke({ agentId: '1004', ownerWalletAddress: NEW_OWNER, network: NETWORK }, 'wallet_get_status', {});
      eq(postNew.ok, true, 'new owner accepted after migration');
      eq((postNew.data as { ownerWalletAddress: string }).ownerWalletAddress, NEW_OWNER, 'status names the new owner');
      eq((postNew.data as { walletId: string }).walletId, 'w_10d170ca7938666a2fcf26e4', 'status names the same wallet id');
      eq((postNew.data as { accountAddress: string }).accountAddress, SENDER_1004, 'status keeps the same sender');
      const postOld = await gate.skills.invoke({ agentId: '1004', ownerWalletAddress: OLD_OWNER, network: NETWORK }, 'wallet_get_status', {});
      eq(postOld.ok, false, 'old owner rejected after migration');
      eq(postOld.code, 'owner_mismatch', 'old owner rejected with owner_mismatch after migration');
      const cNew = await gate.skills.invoke({ agentId: '1500', ownerWalletAddress: NEW_OWNER, network: NETWORK }, 'wallet_get_status', {});
      eq(cNew.ok, false, 'new owner is not the control agent owner');
      eq(cNew.code, 'owner_mismatch', 'control agent rejects the new owner');
      const cOld = await gate.skills.invoke({ agentId: '1500', ownerWalletAddress: OLD_OWNER, network: NETWORK }, 'wallet_get_status', {});
      eq(cOld.ok, true, 'control agent still accepts its own owner');
      eq((cOld.data as { accountAddress: string }).accountAddress, SENDER_1500, 'control agent sender unchanged');
    } finally {
      gate.walletStore.close();
    }
  } finally {
    cleanup(f);
  }
});

test('20. after migration the new owner creates the first grant via authorize; the old owner stays blocked', async () => {
  const f = buildFixtures();
  try {
    const applied = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(applied.outcome, 'applied', 'apply outcome');
    // No allowed-owner gate here: this test exercises the clash check
    // itself (the gate is covered at the route level in test 22).
    const store = new OwnerAuthorizationStore({ path: f.statePath });
    try {
      const probe = new DatabaseSync(f.statePath, { readOnly: true });
      const noRowYet = q1(probe, `SELECT * FROM owner_authorizations WHERE wallet_address=? AND agent_id='1004'`, NEW_OWNER);
      probe.close();
      eq(noRowYet, undefined, 'migration created no grant row for the new owner');
      // First authorize by the new owner creates the FIRST grant: this
      // is a fresh grant, not a renewal of anything the migration made.
      const first = store.authorize({ walletAddress: NEW_OWNER, agentId: '1004', network: NETWORK, challengeId: 'challenge-first', currentOwner: NEW_OWNER });
      eq(first.ok, true, 'new owner first authorize succeeds');
      if (first.ok) {
        eq(first.idempotent, false, 'first grant is fresh, not a renewal');
        eq(first.record.challengeId, 'challenge-first', 'first grant records the holder challenge');
        eq(first.record.state, 'active', 'first grant active');
        eq(first.record.scope, 'provisioning + permissions', 'first grant scope');
        eq(Number(first.record.expiresAt) - Number(first.record.authorizedAt), GRANT_TTL, 'first grant 90-day expiry');
      }
      const renewed = store.authorize({ walletAddress: NEW_OWNER, agentId: '1004', network: NETWORK, challengeId: 'challenge-renew', currentOwner: NEW_OWNER });
      eq(renewed.ok, true, 'new owner second authorize succeeds');
      if (renewed.ok) {
        eq(renewed.idempotent, true, 'second authorize of a live grant is idempotent');
        eq(renewed.record.challengeId, 'challenge-first', 'idempotent authorize leaves the first grant row untouched');
      }
      const oldAttempt = store.authorize({ walletAddress: OLD_OWNER, agentId: '1004', network: NETWORK, challengeId: 'challenge-old', currentOwner: NEW_OWNER });
      eq(oldAttempt.ok, false, 'old owner authorize refused after migration');
      if (!oldAttempt.ok) eq(oldAttempt.reason, 'owner_already_authorized', 'old owner refusal reason');
      const noOwner = store.authorize({ walletAddress: OLD_OWNER, agentId: '1004', network: NETWORK, challengeId: 'challenge-old-2' });
      eq(noOwner.ok, false, 'old owner authorize refused without a current owner');
      if (!noOwner.ok) eq(noOwner.reason, 'owner_already_authorized', 'no-owner refusal reason');
      const wrongCurrent = store.authorize({ walletAddress: NEW_OWNER, agentId: '1004', network: NETWORK, challengeId: 'challenge-x', currentOwner: OLD_OWNER });
      eq(wrongCurrent.ok, true, 'new owner still authorizes when the caller names a stale current owner');
    } finally {
      store.close();
    }
  } finally {
    cleanup(f);
  }
});

test('21. without a migration grant, the current owner displaces a stale grant inline', async () => {
  const f = buildFixtures();
  try {
    // No allowed-owner gate here: this test exercises the clash check
    // itself (the gate is covered at the route level in test 22).
    const store = new OwnerAuthorizationStore({ path: f.statePath });
    try {
      const displaced = store.authorize({ walletAddress: NEW_OWNER, agentId: '1004', network: NETWORK, challengeId: 'challenge-displace', currentOwner: NEW_OWNER });
      eq(displaced.ok, true, 'current owner displaces the stale grant');
      if (displaced.ok) {
        eq(displaced.idempotent, false, 'displacement is a fresh grant, not idempotent');
        eq(displaced.record.state, 'active', 'displaced grant active');
      }
      const sdb = new DatabaseSync(f.statePath, { readOnly: true });
      try {
        const oldRow = q1(sdb, `SELECT * FROM owner_authorizations WHERE wallet_address=? AND agent_id='1004'`, OLD_OWNER);
        eq(oldRow!['state'], 'superseded', 'stale row superseded inline');
        eq(oldRow!['superseded_by'], 'authorize:challenge-displace', 'inline supersede provenance names the challenge');
        eq(oldRow!['revoked_at'], null, 'inline supersede is not a revoke');
      } finally {
        sdb.close();
      }
      const third = store.authorize({ walletAddress: OTHER, agentId: '1004', network: NETWORK, challengeId: 'challenge-third', currentOwner: NEW_OWNER });
      eq(third.ok, false, 'a third wallet is still blocked while the current owner holds a grant');
      if (!third.ok) eq(third.reason, 'owner_already_authorized', 'third wallet refusal reason');
    } finally {
      store.close();
    }
  } finally {
    cleanup(f);
  }
});

// ── 7. handler-level authorize on a migrated fixture ─────────────────────────

async function makeTestKey(address: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      const sig = edSign(null, Buffer.from(digest), privateKey);
      return { 0: { 0: sig.toString('hex') } };
    },
    getSignatureCount() {
      return 1n;
    },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address, verifyKey: rawPub }) };
}

async function api(port: number, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

test('22. handler authorize on a migrated fixture: new owner creates the first grant, old owner is refused', async () => {
  const f = buildFixtures();
  try {
    const applied = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(applied.outcome, 'applied', 'apply outcome');
    // The launcher points the stores at the state file through the
    // environment override; do the same so the handler reads the
    // migrated fixture instead of a fresh default file.
    process.env.AGENTTRUST_STATE_DB = f.statePath;
    const stores = createPersistentStores(f.dir, { ownerAuthorizationAllowedOwner: NEW_OWNER });
    delete process.env.AGENTTRUST_STATE_DB;
    const walletStore = new WalletStore({ path: f.walletPath });
    const mgr = new AgenticWalletManager({ store: walletStore, keyStore: new InMemoryWalletKeyStore(), permissions: new PermissionManager({ now: () => 1796000000000 }), now: () => 1796000000000 });
    const newKey = await makeTestKey(NEW_OWNER);
    const oldKey = await makeTestKey(OLD_OWNER);
    const accounts = new Map<string, unknown>([
      [NEW_OWNER, newKey.accountInfo],
      [OLD_OWNER, oldKey.accountInfo],
    ]);
    const server = createServer(createPairingHandler({
      store: stores.store,
      session: new WalletSession(),
      sessions: stores.sessions,
      config: { network: NETWORK, defaultAgentId: '1004', ownerPrimaryAccount: NEW_OWNER },
      getAccountInfo: async (address: string) => (accounts.get(address) as never) ?? null,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
      permissions: stores.permissions,
      ownerAuthorizations: stores.ownerAuthorizations,
      walletManager: mgr,
    }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    try {
      const readNew = await api(port, `/api/owner/authorization?walletAddress=${NEW_OWNER}&agentId=1004`);
      eq(readNew.status, 200, 'read new owner status');
      eq(readNew.json.authorized, false, 'migration creates no grant: the new owner is not authorized yet');
      eq(readNew.json.state, 'none', 'migration creates no grant: the new owner reads no row');
      const readOld = await api(port, `/api/owner/authorization?walletAddress=${OLD_OWNER}&agentId=1004`);
      eq(readOld.json.authorized, false, 'old owner no longer authorized');
      eq(readOld.json.state, 'superseded', 'old owner reads superseded');
      eq(readOld.json.supersededBy, `owner-migration:${applied.migrationId}`, 'read reports the supersede provenance');
      // New owner, fixture-signed challenge: no grant exists, so the
      // authorize creates the FIRST grant (fresh, not idempotent).
      const ch = await api(port, '/api/owner/challenge', { ownerWalletAddress: NEW_OWNER, agentId: '1004', action: 'authorize' });
      eq(ch.status, 200, 'challenge issued for the new owner');
      const signature = await signMessage(AccountAddress.fromBase58(NEW_OWNER), ch.json.message, newKey.signer as never);
      const out = await api(port, '/api/owner/authorize', { ownerWalletAddress: NEW_OWNER, agentId: '1004', challengeId: ch.json.challengeId, signature });
      eq(out.status, 200, 'new owner authorize status');
      eq(out.json.ok, true, 'new owner authorize ok');
      eq(out.json.idempotent, false, 'new owner authorize creates the first grant, not a renewal');
      eq(out.json.authorization.state, 'active', 'first grant is active');
      eq(Number(out.json.authorization.expiresAt) - Number(out.json.authorization.authorizedAt), GRANT_TTL, 'first grant 90-day expiry');
      const readNewAfter = await api(port, `/api/owner/authorization?walletAddress=${NEW_OWNER}&agentId=1004`);
      eq(readNewAfter.json.authorized, true, 'new owner authorized after the first grant');
      eq(readNewAfter.json.state, 'active', 'new owner grant reads active after authorize');
      // Old owner, fixture-signed challenge: signature verifies against
      // the fixture account, but the owner gate refuses the grant.
      const chOld = await api(port, '/api/owner/challenge', { ownerWalletAddress: OLD_OWNER, agentId: '1004', action: 'authorize' });
      eq(chOld.status, 200, 'challenge issued for the old owner');
      const sigOld = await signMessage(AccountAddress.fromBase58(OLD_OWNER), chOld.json.message, oldKey.signer as never);
      const outOld = await api(port, '/api/owner/authorize', { ownerWalletAddress: OLD_OWNER, agentId: '1004', challengeId: chOld.json.challengeId, signature: sigOld });
      eq(outOld.status, 422, 'old owner authorize refused');
      eq(outOld.json.error, 'owner_account_mismatch', 'old owner refusal reason');
      const readOldAfter = await api(port, `/api/owner/authorization?walletAddress=${OLD_OWNER}&agentId=1004`);
      eq(readOldAfter.json.authorized, false, 'old owner still not authorized after the refused attempt');
      eq(readOldAfter.json.state, 'superseded', 'old owner still superseded after the refused attempt');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      stores.close();
      walletStore.close();
    }
  } finally {
    cleanup(f);
  }
});

// ── 8. CLI end to end with a store-built provisioning fixture ───────────────

function readMigrationRecord(f: Fixture): Record<string, unknown> | null {
  const sdb = new DatabaseSync(f.statePath, { readOnly: true });
  try {
    if (Number(q(sdb, `SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name='owner_migrations'`)[0]!['c']) === 0) return null;
    return q1(sdb, `SELECT * FROM owner_migrations ORDER BY created_at DESC, rowid DESC LIMIT 1`) ?? null;
  } finally {
    sdb.close();
  }
}

/**
 * Provisioning fixture built with the application's OWN provisioning
 * store code: `new ProvisioningStore` creates the real file and the
 * real schema, `createPreparedAttempt` inserts realistic rows, and
 * `transition` moves the 1004 attempt to 'submitted'. No live database
 * file is ever copied into the worktree.
 */
function buildStoreProvisioningFixture(): Fixture {
  const f = buildFixtures();
  rmSync(f.provPath, { force: true });
  const pstore = new ProvisioningStore({ path: f.provPath });
  try {
    const buildFor = (agentId: string, expectedAccount: string, credentialIndex: number): AgentCredentialDeploymentBuild => ({
      credentialIndex,
      expiryEpochSeconds: 1796000000,
      deployment: { expiry: undefined, unsignedCdi: { fixture: 'unsigned-cdi', agent: agentId } },
      signDigestHex: 'ab'.repeat(32),
      expectedAccountAddress: expectedAccount,
      credentialId: `cred-${agentId}`,
      deploymentJsonBytes: 123,
      blockEnergyNRG: 100n,
      transactionFeeMicroCcd: 0n,
      maxEnergyNRG: null,
      estimatedFeeMicroCcd: null,
      randomness: '00'.repeat(16),
    } as unknown as AgentCredentialDeploymentBuild);
    const att1004 = pstore.createPreparedAttempt({
      walletId: 'w_10d170ca7938666a2fcf26e4',
      agentId: '1004',
      ownerWalletAddress: OLD_OWNER,
      network: NETWORK,
      identityCredentialIndex: 3 as never,
      agentPublicKeyHex: 'aa'.repeat(32),
      recoveryPublicKeyHex: 'bb'.repeat(32),
      build: buildFor('1004', SENDER_1004, 3),
      nowSec: 1795400000,
    });
    pstore.transition(att1004.attemptId, 'submitted', { nowSec: 1795400001 });
    pstore.createPreparedAttempt({
      walletId: 'w_1500aaaa',
      agentId: '1500',
      ownerWalletAddress: OLD_OWNER,
      network: NETWORK,
      identityCredentialIndex: 4 as never,
      agentPublicKeyHex: 'cc'.repeat(32),
      recoveryPublicKeyHex: 'dd'.repeat(32),
      build: buildFor('1500', SENDER_1500, 4),
      nowSec: 1795400000,
    });
  } finally {
    pstore.close();
  }
  return f;
}

/** Minimal stub of the registry MCP endpoint: answers `agent_of` only. */
async function startStubRegistry(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += String(c); });
    req.on('end', () => {
      let id: unknown = 1;
      try {
        id = (JSON.parse(body) as { id?: unknown }).id ?? 1;
      } catch { /* a malformed body still gets the record */ }
      const record = {
        token_id: 1004,
        owner_account: NEW_OWNER,
        agent_uri: null,
        metadata_hash_hex: null,
        agent_wallet: SENDER_1004,
        status: 'active',
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(record) }], isError: false },
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/**
 * Runs the migration CLI as a child process. Async `spawn`, not
 * `spawnSync`: the stub registry server lives in this process, and a
 * synchronous spawn would block the event loop so the server could
 * never answer the CLI's request (the CLI would time out).
 */
function runCli(f: Fixture, mode: 'dry-run' | 'apply' | 'rollback', registryUrl: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [
      join(ROOT, 'node_modules/tsx/dist/cli.mjs'),
      join(ROOT, 'scripts/migrate-owner.mts'),
      '--agent-id', '1004', '--from', OLD_OWNER,
      '--state-db', f.statePath, '--wallet-db', f.walletPath,
      '--provisioning-db', f.provPath,
      `--${mode}`,
    ], { cwd: ROOT, env: { ...process.env, AGENTTRUST_REGISTRY_URL: registryUrl } });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (c) => { stdout += String(c); });
    child.stderr?.on('data', (c) => { stderr += String(c); });
    child.on('error', rejectPromise);
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

test('23. CLI end to end against a store-built provisioning fixture re-keys provisioning and rolls back', async () => {
  const f = buildStoreProvisioningFixture();
  const registry = await startStubRegistry();
  try {
    const before = dumpAll(f);
    const dry = await runCli(f, 'dry-run', registry.url);
    eq(dry.status, 0, 'CLI dry run exit 0');
    ok(dry.stdout.includes('outcome: planned'), 'CLI dry run plans');
    ok(dry.stdout.includes('owner_authorizations (active): from 1 -> 0, to 0 -> 0'), 'dry run reports active grants 1->0 / 0->0');
    ok(dry.stdout.includes('owner_authorizations (superseded): from 0 -> 1, to 0 -> 0'), 'dry run reports superseded 0->1');
    eq(JSON.stringify(dumpAll(f)), JSON.stringify(before), 'CLI dry run changed no row');

    const applied = await runCli(f, 'apply', registry.url);
    eq(applied.status, 0, `CLI apply exit 0 (stderr: ${applied.stderr.slice(0, 300)})`);
    ok(applied.stdout.includes('outcome: applied'), 'CLI apply applied');
    const after = dumpAll(f);
    const byId = (rows: Record<string, unknown>[]) => new Map(rows.map((r) => [String(r['attempt_id']), r]));
    const beforeProv = byId(before.provisioning_attempts as Record<string, unknown>[]);
    const afterProv = byId(after.provisioning_attempts as Record<string, unknown>[]);
    eq(afterProv.size, beforeProv.size, 'provisioning row count kept');
    for (const [id, b] of beforeProv) {
      const a = afterProv.get(id)!;
      eq(a['owner_wallet_address'], b['agent_id'] === '1004' ? NEW_OWNER : OLD_OWNER, `provisioning ${id} re-keyed to the right owner`);
      for (const k of Object.keys(b)) {
        if (k === 'owner_wallet_address') continue;
        eq(String(a[k]), String(b[k]), `provisioning ${id} column ${k} preserved`);
      }
    }
    const wdb = new DatabaseSync(f.walletPath, { readOnly: true });
    try {
      eq(q1(wdb, `SELECT * FROM agent_wallets WHERE agent_id='1004'`)!['owner_wallet_address'], NEW_OWNER, 'CLI apply moved the wallet owner');
    } finally {
      wdb.close();
    }

    const rolled = await runCli(f, 'rollback', registry.url);
    eq(rolled.status, 0, `CLI rollback exit 0 (stderr: ${rolled.stderr.slice(0, 300)})`);
    ok(rolled.stdout.includes('outcome: rolled-back'), 'CLI rollback rolled back');
    eq(JSON.stringify(dumpAll(f)), JSON.stringify(before), 'CLI rollback restored every row exactly');
  } finally {
    await registry.close();
    cleanup(f);
  }
});

test('24. CLI reports exit 2 when the core applies but provisioning fails, and a re-run completes it', async () => {
  const f = buildStoreProvisioningFixture();
  const registry = await startStubRegistry();
  try {
    // A BEFORE UPDATE trigger that aborts every provisioning write:
    // the core migration applies, the consistency step fails.
    const pdb = new DatabaseSync(f.provPath);
    pdb.exec(`CREATE TRIGGER prov_block_update BEFORE UPDATE ON provisioning_attempts BEGIN SELECT RAISE(ABORT, 'provisioning write blocked for test'); END;`);
    pdb.close();
    const r = await runCli(f, 'apply', registry.url);
    eq(r.status, 2, `CLI exit 2 when provisioning fails after the core applies (stdout: ${r.stdout.slice(0, 300)}; stderr: ${r.stderr.slice(0, 300)})`);
    ok(r.stdout.includes('outcome: applied'), 'core still reports applied');
    ok(r.stdout.includes('provisioning: failed'), 'report names the failed provisioning step');
    const rec = readMigrationRecord(f);
    eq(rec!['state'], 'applied', 'record applied despite the provisioning failure');
    const pdb2 = new DatabaseSync(f.provPath, { readOnly: true });
    try {
      eq(q1(pdb2, `SELECT * FROM provisioning_attempts WHERE agent_id='1004'`)!['owner_wallet_address'], OLD_OWNER, 'provisioning row still at the source owner');
    } finally {
      pdb2.close();
    }
    // Drop the trigger and re-run: the already-migrated path completes provisioning.
    const pdb3 = new DatabaseSync(f.provPath);
    pdb3.exec(`DROP TRIGGER prov_block_update`);
    pdb3.close();
    const retry = await runCli(f, 'apply', registry.url);
    eq(retry.status, 0, `re-run exit 0 after the provisioning failure clears (stderr: ${retry.stderr.slice(0, 300)})`);
    ok(retry.stdout.includes('outcome: already-migrated'), 're-run reports already-migrated');
    ok(retry.stdout.includes('provisioning: updated'), 're-run completes provisioning');
    const pdb4 = new DatabaseSync(f.provPath, { readOnly: true });
    try {
      eq(q1(pdb4, `SELECT * FROM provisioning_attempts WHERE agent_id='1004'`)!['owner_wallet_address'], NEW_OWNER, 'provisioning row re-keyed on the re-run');
    } finally {
      pdb4.close();
    }
  } finally {
    await registry.close();
    cleanup(f);
  }
});

// ── 9. fault injection ───────────────────────────────────────────────────────

async function expectFault(name: string, fn: () => Promise<unknown>, reason: string, partial: boolean) {
  try {
    await fn();
    eq(name, 'no error thrown', `OwnerMigrationError(${reason})`);
  } catch (e) {
    const got = e instanceof OwnerMigrationError ? e.reason : `non-migration error: ${String(e)}`;
    eq(got, reason, name);
    if (e instanceof OwnerMigrationError) eq(e.partial, partial, `${name} partial flag`);
  }
}

/** Distinct owners holding agent-1004 rows per table, plus grant/record state. */
function summarizeSides(f: Fixture) {
  const sdb = new DatabaseSync(f.statePath, { readOnly: true });
  const wdb = new DatabaseSync(f.walletPath, { readOnly: true });
  const pdb = new DatabaseSync(f.provPath, { readOnly: true });
  try {
    const ownersOf = (db: DatabaseSync, table: string, col: string) =>
      q(db, `SELECT DISTINCT ${col} AS o FROM ${table} WHERE agent_id='1004'`).map((r) => String(r['o'])).sort();
    return {
      wallet: String(q1(wdb, `SELECT owner_wallet_address AS o FROM agent_wallets WHERE agent_id='1004'`)!['o']),
      permissions: ownersOf(sdb, 'permissions', 'wallet_address'),
      dailySpent: ownersOf(sdb, 'daily_spent', 'wallet_address'),
      reservations: ownersOf(sdb, 'reservations', 'wallet_address'),
      approvals: ownersOf(sdb, 'approvals', 'wallet_address'),
      provisioning: ownersOf(pdb, 'provisioning_attempts', 'owner_wallet_address'),
      oldGrant: String(q1(sdb, `SELECT state AS s FROM owner_authorizations WHERE wallet_address=? AND agent_id='1004'`, OLD_OWNER)!['s']),
      newGrantRows: q(sdb, `SELECT * FROM owner_authorizations WHERE wallet_address=? AND agent_id='1004'`, NEW_OWNER).length,
    };
  } finally {
    sdb.close();
    wdb.close();
    pdb.close();
  }
}

/** Full-dump copy with the 1004 rows of the named tables re-keyed from one owner to the other. */
function rekeyDump(dump: Record<string, unknown>, tables: string[], fromOwner: string, toOwner: string): Record<string, unknown> {
  const out = JSON.parse(JSON.stringify(dump)) as Record<string, unknown>;
  for (const t of tables) {
    for (const r of out[t] as Record<string, unknown>[]) {
      if (r['agent_id'] !== '1004') continue;
      if (r['wallet_address'] === fromOwner) r['wallet_address'] = toOwner;
      if (r['owner_wallet_address'] === fromOwner) r['owner_wallet_address'] = toOwner;
    }
  }
  return out;
}

const CORE_TABLES = ['agent_wallets', 'permissions', 'daily_spent', 'reservations', 'approvals'];

/**
 * Dump with every table's rows sorted by their JSON form. dumpAll orders
 * some tables by wallet_address, so a re-key changes row order without
 * changing any row: order-sensitive comparison would report a false
 * difference after a re-key.
 */
function canonDump(dump: Record<string, unknown>): Record<string, unknown> {
  const out = JSON.parse(JSON.stringify(dump)) as Record<string, unknown>;
  for (const [k, v] of Object.entries(out)) {
    if (Array.isArray(v)) {
      (out[k] as unknown[]) = [...v].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
    }
  }
  return out;
}

function expectSides(sides: ReturnType<typeof summarizeSides>, wallet: string, stateOwner: string, provOwner: string, oldGrant: string) {
  eq(sides.wallet, wallet, 'wallet side');
  for (const k of ['permissions', 'dailySpent', 'reservations', 'approvals'] as const) {
    eq(JSON.stringify(sides[k]), JSON.stringify([stateOwner]), `${k} side is uniform at one owner`);
  }
  eq(JSON.stringify(sides.provisioning), JSON.stringify([provOwner]), 'provisioning side is uniform at one owner');
  eq(sides.oldGrant, oldGrant, 'old grant state');
  eq(sides.newGrantRows, 0, 'no grant row for the new owner');
}

test('25. fault at record: apply fails with a named reason and writes nothing', async () => {
  const f = buildFixtures();
  try {
    const before = dumpAll(f);
    await expectFault('record fault', () => runOwnerMigration({ ...baseOpts(f, 'apply'), injectFaultAt: 'record' }), 'fault_injected_record', false);
    eq(JSON.stringify(dumpAll(f)), JSON.stringify(before), 'record fault wrote no row');
    eq(readMigrationRecord(f), null, 'record fault left no migration record');
    const retried = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(retried.outcome, 'applied', 're-run after clearing the fault applies cleanly');
    expectSides(summarizeSides(f), NEW_OWNER, NEW_OWNER, NEW_OWNER, 'superseded');
  } finally {
    cleanup(f);
  }
});

test('26. fault at wallet: apply fails with a named reason, every row still at the source owner', async () => {
  const f = buildFixtures();
  try {
    const before = dumpAll(f);
    await expectFault('wallet fault', () => runOwnerMigration({ ...baseOpts(f, 'apply'), injectFaultAt: 'wallet' }), 'fault_injected_wallet', true);
    eq(JSON.stringify(dumpAll(f)), JSON.stringify(before), 'wallet fault left every row at the source owner');
    const rec = readMigrationRecord(f);
    eq(rec!['state'], 'failed', 'record reflects the failed wallet phase');
    eq(rec!['phase'], 'wallet', 'record names the failed phase');
    expectSides(summarizeSides(f), OLD_OWNER, OLD_OWNER, OLD_OWNER, 'active');
    const retried = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(retried.outcome, 'applied', 're-run after clearing the fault applies cleanly');
    eq(retried.migrationId, rec!['migration_id'], 're-run resumes the same migration id');
    expectSides(summarizeSides(f), NEW_OWNER, NEW_OWNER, NEW_OWNER, 'superseded');
  } finally {
    cleanup(f);
  }
});

test('27. fault at state: wallet committed, state still at the source owner, never mixed', async () => {
  const f = buildFixtures();
  try {
    const before = dumpAll(f);
    await expectFault('state fault', () => runOwnerMigration({ ...baseOpts(f, 'apply'), injectFaultAt: 'state' }), 'fault_injected_state', true);
    // Row-for-row: only the wallet row moved; every state table is
    // uniformly at the source owner, so no table is ever mixed.
    eq(JSON.stringify(canonDump(dumpAll(f))), JSON.stringify(canonDump(rekeyDump(before, ['agent_wallets'], OLD_OWNER, NEW_OWNER))), 'state fault moved only the wallet row');
    const rec = readMigrationRecord(f);
    eq(rec!['state'], 'failed', 'record reflects the failed state phase');
    eq(rec!['phase'], 'state', 'record names the failed phase');
    expectSides(summarizeSides(f), NEW_OWNER, OLD_OWNER, OLD_OWNER, 'active');
    const retried = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(retried.outcome, 'applied', 're-run after clearing the fault applies cleanly');
    eq(retried.migrationId, rec!['migration_id'], 're-run resumes the same migration id');
    expectSides(summarizeSides(f), NEW_OWNER, NEW_OWNER, NEW_OWNER, 'superseded');
  } finally {
    cleanup(f);
  }
});

test('28. fault at provisioning: core applied, consistency failed, re-run completes it', async () => {
  const f = buildFixtures();
  try {
    const before = dumpAll(f);
    const r = await runOwnerMigration({ ...baseOpts(f, 'apply'), injectFaultAt: 'provisioning' });
    eq(r.outcome, 'applied', 'provisioning fault still reports the core applied');
    eq(r.provisioning, 'failed', 'provisioning fault reports the consistency step failed');
    ok(r.notes.some((n) => n.includes('fault_injected_provisioning')), 'report names the fault reason');
    // Row-for-row: core tables re-keyed, provisioning uniformly at the
    // source owner, old grant superseded — never mixed.
    const expected = rekeyDump(before, CORE_TABLES, OLD_OWNER, NEW_OWNER);
    for (const row of expected['owner_authorizations'] as Record<string, unknown>[]) {
      if (row['wallet_address'] === OLD_OWNER && row['agent_id'] === '1004') row['state'] = 'superseded';
    }
    eq(JSON.stringify(canonDump(dumpAll(f))), JSON.stringify(canonDump(expected)), 'provisioning fault left provisioning at the source owner and the core applied');
    const rec = readMigrationRecord(f);
    eq(rec!['state'], 'applied', 'record applied despite the provisioning failure');
    expectSides(summarizeSides(f), NEW_OWNER, NEW_OWNER, OLD_OWNER, 'superseded');
    const retried = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(retried.outcome, 'already-migrated', 're-run after clearing the fault reports already-migrated');
    eq(retried.provisioning, 'updated', 're-run completes the provisioning consistency step');
    expectSides(summarizeSides(f), NEW_OWNER, NEW_OWNER, NEW_OWNER, 'superseded');
  } finally {
    cleanup(f);
  }
});

test('29. fault at state-rollback: rollback fails with a named reason, every row still at the target owner', async () => {
  const f = buildFixtures();
  try {
    const before = dumpAll(f);
    const applied = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(applied.outcome, 'applied', 'apply outcome');
    const appliedDump = dumpAll(f);
    await expectFault('state-rollback fault', () => runOwnerMigration({ ...baseOpts(f, 'rollback'), injectFaultAt: 'state-rollback' }), 'fault_injected_state-rollback', false);
    eq(JSON.stringify(dumpAll(f)), JSON.stringify(appliedDump), 'state-rollback fault left every row at the target owner');
    const rec = readMigrationRecord(f);
    eq(rec!['state'], 'applied', 'record still applied after the failed rollback');
    expectSides(summarizeSides(f), NEW_OWNER, NEW_OWNER, NEW_OWNER, 'superseded');
    const retried = await runOwnerMigration(baseOpts(f, 'rollback'));
    eq(retried.outcome, 'rolled-back', 're-run after clearing the fault rolls back cleanly');
    eq(retried.migrationId, applied.migrationId, 're-run rolls back the same migration');
    eq(JSON.stringify(dumpAll(f)), JSON.stringify(before), 're-run restored every row exactly');
  } finally {
    cleanup(f);
  }
});

test('30. fault at wallet-rollback: state reverted, wallet still at the target owner, never mixed', async () => {
  const f = buildFixtures();
  try {
    const before = dumpAll(f);
    const applied = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(applied.outcome, 'applied', 'apply outcome');
    const appliedDump = dumpAll(f);
    await expectFault('wallet-rollback fault', () => runOwnerMigration({ ...baseOpts(f, 'rollback'), injectFaultAt: 'wallet-rollback' }), 'fault_injected_wallet-rollback', true);
    // Row-for-row: state tables back at the source owner with the old
    // grant active again; wallet and provisioning still at the target
    // owner; no table mixed.
    const expected = rekeyDump(appliedDump, ['permissions', 'daily_spent', 'reservations', 'approvals'], NEW_OWNER, OLD_OWNER);
    for (const row of expected['owner_authorizations'] as Record<string, unknown>[]) {
      if (row['wallet_address'] === OLD_OWNER && row['agent_id'] === '1004') row['state'] = 'active';
    }
    eq(JSON.stringify(canonDump(dumpAll(f))), JSON.stringify(canonDump(expected)), 'wallet-rollback fault left the wallet at the target owner and the state reverted');
    const rec = readMigrationRecord(f);
    eq(rec!['state'], 'applied', 'record still applied after the failed rollback');
    expectSides(summarizeSides(f), NEW_OWNER, OLD_OWNER, NEW_OWNER, 'active');
    const retried = await runOwnerMigration(baseOpts(f, 'rollback'));
    eq(retried.outcome, 'rolled-back', 're-run after clearing the fault rolls back cleanly');
    eq(retried.migrationId, applied.migrationId, 're-run rolls back the same migration');
    eq(JSON.stringify(dumpAll(f)), JSON.stringify(before), 're-run restored every row exactly');
  } finally {
    cleanup(f);
  }
});

test('31. fault at provisioning-rollback: core reverted, provisioning still at the target owner, never mixed', async () => {
  const f = buildFixtures();
  try {
    const before = dumpAll(f);
    const applied = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(applied.outcome, 'applied', 'apply outcome');
    const appliedDump = dumpAll(f);
    await expectFault('provisioning-rollback fault', () => runOwnerMigration({ ...baseOpts(f, 'rollback'), injectFaultAt: 'provisioning-rollback' }), 'fault_injected_provisioning-rollback', true);
    // Row-for-row: wallet and state tables back at the source owner
    // with the old grant active; provisioning uniformly at the target
    // owner; no table mixed.
    const expected = rekeyDump(appliedDump, CORE_TABLES, NEW_OWNER, OLD_OWNER);
    for (const row of expected['owner_authorizations'] as Record<string, unknown>[]) {
      if (row['wallet_address'] === OLD_OWNER && row['agent_id'] === '1004') row['state'] = 'active';
    }
    eq(JSON.stringify(canonDump(dumpAll(f))), JSON.stringify(canonDump(expected)), 'provisioning-rollback fault left provisioning at the target owner and the core reverted');
    const rec = readMigrationRecord(f);
    eq(rec!['state'], 'applied', 'record still applied after the failed rollback');
    expectSides(summarizeSides(f), OLD_OWNER, OLD_OWNER, NEW_OWNER, 'active');
    const retried = await runOwnerMigration(baseOpts(f, 'rollback'));
    eq(retried.outcome, 'rolled-back', 're-run after clearing the fault rolls back cleanly');
    eq(retried.migrationId, applied.migrationId, 're-run rolls back the same migration');
    eq(JSON.stringify(dumpAll(f)), JSON.stringify(before), 're-run restored every row exactly');
  } finally {
    cleanup(f);
  }
});

test('32. fault at record-flip: rows reverted, record still applied, re-run flips the record', async () => {
  const f = buildFixtures();
  try {
    const before = dumpAll(f);
    const applied = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(applied.outcome, 'applied', 'apply outcome');
    await expectFault('record-flip fault', () => runOwnerMigration({ ...baseOpts(f, 'rollback'), injectFaultAt: 'record-flip' }), 'fault_injected_record-flip', true);
    // Every row is back at the source owner (the record table is not
    // part of dumpAll); only the record still says applied.
    eq(JSON.stringify(dumpAll(f)), JSON.stringify(before), 'record-flip fault left every row reverted');
    const rec = readMigrationRecord(f);
    eq(rec!['state'], 'applied', 'record still applied after the failed flip');
    expectSides(summarizeSides(f), OLD_OWNER, OLD_OWNER, OLD_OWNER, 'active');
    const retried = await runOwnerMigration(baseOpts(f, 'rollback'));
    eq(retried.outcome, 'rolled-back', 're-run after clearing the fault rolls back cleanly');
    eq(retried.migrationId, applied.migrationId, 're-run rolls back the same migration');
    eq(readMigrationRecord(f)!['state'], 'rolled_back', 're-run flipped the record to rolled_back');
    eq(JSON.stringify(dumpAll(f)), JSON.stringify(before), 're-run restored every row exactly');
  } finally {
    cleanup(f);
  }
});

// ── 10. rollback refusal for a holder grant; legacy row still deletable ─────

test('33. rollback refuses a post-migration holder grant with zero writes, and still deletes a legacy migration-challenge row', async () => {
  const f = buildFixtures();
  try {
    const applied = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(applied.outcome, 'applied', 'apply outcome');
    const store = new OwnerAuthorizationStore({ path: f.statePath });
    const granted = store.authorize({ walletAddress: NEW_OWNER, agentId: '1004', network: NETWORK, challengeId: 'challenge-holder', currentOwner: NEW_OWNER });
    eq(granted.ok, true, 'holder authorize creates the post-migration grant');
    if (granted.ok) eq(granted.idempotent, false, 'holder grant is a fresh grant');
    store.close();
    const atRefusal = dumpAll(f);
    await expectRefusal('holder grant blocks rollback', () => runOwnerMigration(baseOpts(f, 'rollback')), 'rollback_refused_holder_grant_active');
    eq(JSON.stringify(dumpAll(f)), JSON.stringify(atRefusal), 'refused rollback wrote nothing');
    eq(readMigrationRecord(f)!['state'], 'applied', 'record still applied after the refused rollback');
    // The holder revokes their own grant through the holder flow; the
    // dead row is nothing to remove, so rollback then succeeds.
    const store2 = new OwnerAuthorizationStore({ path: f.statePath });
    const revoked = store2.revoke(NEW_OWNER, '1004', NETWORK);
    eq(revoked.changed, true, 'holder revoke clears the blocking grant');
    store2.close();
    const rolled = await runOwnerMigration(baseOpts(f, 'rollback'));
    eq(rolled.outcome, 'rolled-back', 'rollback succeeds once the holder grant is revoked');
  } finally {
    cleanup(f);
  }

  // Legacy branch: a grant row carrying the migration challenge, as the
  // earlier code would have created it, is still deleted by rollback.
  const g = buildFixtures();
  try {
    const applied = await runOwnerMigration(baseOpts(g, 'apply'));
    eq(applied.outcome, 'applied', 'apply outcome');
    const legacyId = createHash('sha256').update(`${NEW_OWNER}:1004:${NETWORK}:owner-migration:${applied.migrationId}`).digest('hex');
    const sdb = new DatabaseSync(g.statePath);
    sdb.prepare(`INSERT INTO owner_authorizations
        (id, wallet_address, agent_id, network, state, challenge_id, created_at, authorized_at, revoked_at, expires_at, scope, superseded_at, superseded_by)
        VALUES (?, ?, '1004', ?, 'active', ?, ?, ?, NULL, ?, ?, NULL, NULL)`)
      .run(legacyId, NEW_OWNER, NETWORK, `owner-migration:${applied.migrationId}`, 1795471000, 1795471000, 1795471000 + GRANT_TTL, 'provisioning + permissions');
    sdb.close();
    const rolled = await runOwnerMigration(baseOpts(g, 'rollback'));
    eq(rolled.outcome, 'rolled-back', 'rollback with a legacy grant row succeeds');
    const probe = new DatabaseSync(g.statePath, { readOnly: true });
    try {
      eq(q(probe, `SELECT * FROM owner_authorizations WHERE wallet_address=? AND agent_id='1004'`, NEW_OWNER).length, 0, 'legacy grant row deleted by rollback');
      eq(q1(probe, `SELECT * FROM owner_authorizations WHERE wallet_address=? AND agent_id='1004'`, OLD_OWNER)!['state'], 'active', 'old grant active again');
    } finally {
      probe.close();
    }
  } finally {
    cleanup(g);
  }
});

// ── 9. wallet-record gate (exact-triple lookup) and dry-run identity ───

test('34. exact-triple wallet lookup misses for the new owner before migration and hits after; the sender row is preserved, never revoked', async () => {
  const f = buildFixtures();
  try {
    // The A2A launcher gates paid skills on this exact lookup:
    // walletStore.find(owner, agentId, network). Before migration it
    // must miss for the registry owner; after migration it must hit
    // the same wallet row, still active, same sender.
    const pre = new WalletStore({ path: f.walletPath });
    try {
      eq(pre.find(NEW_OWNER, '1004', NETWORK), null, 'no wallet row for the new owner before migration');
      const preOld = pre.find(OLD_OWNER, '1004', NETWORK);
      ok(preOld !== null, 'wallet row for the old owner exists before migration');
      eq(preOld!.walletId, 'w_10d170ca7938666a2fcf26e4', 'old-owner row is the expected wallet');
      eq(preOld!.accountAddress, SENDER_1004, 'old-owner row names the expected sender');
      eq(preOld!.status, 'active', 'old-owner row is active before migration');
    } finally {
      pre.close();
    }
    const r = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(r.outcome, 'applied', 'apply outcome');
    const post = new WalletStore({ path: f.walletPath });
    try {
      const postNew = post.find(NEW_OWNER, '1004', NETWORK);
      ok(postNew !== null, 'wallet row for the new owner exists after migration');
      eq(postNew!.walletId, 'w_10d170ca7938666a2fcf26e4', 'same wallet id after migration');
      eq(postNew!.accountAddress, SENDER_1004, 'same sender after migration');
      eq(postNew!.status, 'active', 'row still active after migration, never revoked');
      eq(postNew!.fundingStatus, 'funded', 'funding unchanged after migration');
      eq(post.find(OLD_OWNER, '1004', NETWORK), null, 'no wallet row for the old owner after migration');
      const control = post.find(OLD_OWNER, '1500', NETWORK);
      ok(control !== null, 'control agent row untouched');
      eq(control!.accountAddress, SENDER_1500, 'control agent sender unchanged');
    } finally {
      post.close();
    }
  } finally {
    cleanup(f);
  }
});

test('35. dry-run leaves every database file byte-identical', async () => {
  const f = buildFixtures();
  try {
    const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');
    const before = [f.statePath, f.walletPath, f.provPath].map(sha);
    const r = await runOwnerMigration(baseOpts(f, 'dry-run'));
    eq(r.outcome, 'planned', 'dry-run outcome');
    const after = [f.statePath, f.walletPath, f.provPath].map(sha);
    eq(JSON.stringify(after), JSON.stringify(before), 'dry-run changed no database file');
  } finally {
    cleanup(f);
  }
});

// ── runner ───────────────────────────────────────────────────────────────────
let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name} — ${(e as Error).message}`);
  }
}
console.log(`\nowner-migration: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
