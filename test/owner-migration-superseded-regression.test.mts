/**
 * Owner-migration superseded-row regression tests.
 *
 * A grant row the migration moves to 'superseded' must stay dead at
 * every layer, and the control agent must come through the whole
 * sequence untouched:
 *
 *   1. Store layer: a superseded row authorizes nothing
 *      (isAuthorized false, getActive null), is reported as superseded
 *      (getSuperseded), never blocks the new owner's first grant, and
 *      a revoke of it changes nothing.
 *   2. Store layer with the configured primary-account gate: the old
 *      owner's re-authorize is refused with owner_account_mismatch.
 *   3. Restart/reload: after the database is closed completely and
 *      reopened with the current code, the superseded row is still
 *      rejected (not resurrected) and the new owner's first authorize
 *      still works; the widened schema survives the reopen.
 *   4. Server startup: opening a migrated database through the
 *      launcher's own persistent-stores path does not fail and does
 *      not downgrade the schema, on two consecutive startups.
 *   5. End-to-end restart on a real pairing server at an ephemeral
 *      port: owner/authorization, x402/access as both presenters,
 *      per-agent config, status, and permission answers, then the
 *      server stops and the port is free again.
 *   6. Control agent: every row for the untouched agent is identical
 *      before and after the full migrate + authorize + revoke cycle.
 *
 * Fixtures only: every database lives under a fresh temp dir, the
 * live state paths are never opened, and no key material is involved
 * beyond ephemeral test keys. The fixture mirrors the live shape
 * (agent 1004 moving owner, agent 1500 as the untouched control).
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/owner-migration-superseded-regression.test.mts
 */

import { eq, ok } from './helpers.mjs';
import { createHash, generateKeyPairSync, sign as edSign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { openStateDb } from '../src/pairing/persistentState.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import {
  OwnerAuthorizationStore,
  supportsSupersededState,
} from '../src/pairing/ownerAuthorization.js';
import { runOwnerMigration, OwnerMigrationError } from '../src/pairing/ownerMigration.js';
import { createPersistentStores } from '../src/pairing/persistentStores.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { AgenticWalletManager } from '../src/pairing/agenticWallet.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { WalletSkills } from '../src/pairing/walletSkills.js';
import {
  AgentWalletX402Client,
  createProviderPaymentExecutor,
} from '../src/pairing/walletX402Client.js';
import { createX402Provider, ReplayStore } from '../src/x402/provider.js';
import {
  buildPaymentRequirements,
  buildPaymentRequired,
  preflightPaymentPayload,
} from '../src/payments/x402.js';
import { mockFacilitator } from '../src/commerce/simulation.js';

const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const OLD_OWNER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const NEW_OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SENDER_1004 = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const SENDER_1500 = '4jaNVVejGDeKv9N5zTks1Xt64o2jbt1ZPBEamNiajuhjT5xXHe';
const OTHER = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const GRANT_TTL = 90 * 24 * 3600;
const RESOURCE_URL = 'https://example.com/protected';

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
  const dir = mkdtempSync(join(tmpdir(), 'owner-migration-superseded-'));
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

function cleanup(f: Fixture) {
  rmSync(f.dir, { recursive: true, force: true });
}

/**
 * The untouched control agent, read straight from the databases:
 * owner, sender, permission (including its expiry), grant, and
 * provisioning copy must all still name the original owner.
 */
function assertControlAgent1500(f: Fixture, label: string) {
  const sdb = new DatabaseSync(f.statePath, { readOnly: true });
  const wdb = new DatabaseSync(f.walletPath, { readOnly: true });
  const pdb = new DatabaseSync(f.provPath, { readOnly: true });
  try {
    const w = q1(wdb, `SELECT * FROM agent_wallets WHERE agent_id='1500'`);
    eq(w!['owner_wallet_address'], OLD_OWNER, `${label}: 1500 wallet owner`);
    eq(w!['account_address'], SENDER_1500, `${label}: 1500 sender`);
    eq(w!['wallet_id'], 'w_1500aaaa', `${label}: 1500 wallet id`);
    const p = q1(sdb, `SELECT * FROM permissions WHERE agent_id='1500'`);
    eq(p!['wallet_address'], OLD_OWNER, `${label}: 1500 permission owner`);
    eq(p!['expires_at'], 1795678972, `${label}: 1500 permission expiry`);
    eq(p!['policy'], 'manual', `${label}: 1500 permission policy`);
    const g = q1(sdb, `SELECT * FROM owner_authorizations WHERE agent_id='1500'`);
    eq(g!['wallet_address'], OLD_OWNER, `${label}: 1500 grant owner`);
    eq(g!['state'], 'active', `${label}: 1500 grant still active`);
    const att = q1(pdb, `SELECT * FROM provisioning_attempts WHERE agent_id='1500'`);
    eq(att!['owner_wallet_address'], OLD_OWNER, `${label}: 1500 provisioning owner`);
    eq(att!['expected_account_address'], SENDER_1500, `${label}: 1500 provisioning sender`);
  } finally {
    sdb.close();
    wdb.close();
    pdb.close();
  }
}

/** The stored owner_authorizations DDL still admits the superseded state. */
function assertSchemaStillWidened(f: Fixture, label: string) {
  const db = new DatabaseSync(f.statePath, { readOnly: true });
  try {
    ok(supportsSupersededState(db), `${label}: stored schema still admits the superseded state`);
    const row = q1(db, `SELECT sql FROM sqlite_master WHERE type='table' AND name='owner_authorizations'`);
    ok(String(row!['sql']).includes(`'superseded'`), `${label}: stored CHECK still lists superseded`);
  } finally {
    db.close();
  }
}

// ── 1. store layer ───────────────────────────────────────────────────────────

test('01. superseded row authorizes nothing, is reported as superseded, and revoke changes nothing', async () => {
  const f = buildFixtures();
  try {
    const applied = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(applied.outcome, 'applied', 'apply outcome');
    const store = new OwnerAuthorizationStore({ path: f.statePath });
    try {
      eq(store.isAuthorized(OLD_OWNER, '1004', NETWORK), false, 'superseded row does not authorize');
      eq(store.getActive(OLD_OWNER, '1004', NETWORK), null, 'superseded row has no active grant');
      eq(store.getExpired(OLD_OWNER, '1004', NETWORK), null, 'superseded row is not reported as expired');
      eq(store.getRevoked(OLD_OWNER, '1004', NETWORK), null, 'superseded row is not reported as revoked');
      const sup = store.getSuperseded(OLD_OWNER, '1004', NETWORK);
      ok(sup !== null, 'superseded row is reported as superseded');
      eq(sup!.state, 'superseded', 'superseded row state');
      eq(sup!.supersededBy, `owner-migration:${applied.migrationId}`, 'superseded provenance names the migration');
      ok(typeof sup!.supersededAt === 'number', 'superseded timestamp set');
      eq(sup!.revokedAt, null, 'superseded row was never revoked');
      eq(sup!.authorizedAt, 1795471072, 'superseded row keeps its original authorizedAt');
      // A revoke aimed at the superseded row changes nothing: the row
      // stays superseded with its provenance intact.
      const revoked = store.revoke(OLD_OWNER, '1004', NETWORK);
      eq(revoked.ok, true, 'revoke call succeeds');
      eq(revoked.changed, false, 'revoke of a superseded row changes nothing');
      const still = store.getSuperseded(OLD_OWNER, '1004', NETWORK);
      ok(still !== null && still.state === 'superseded', 'row still superseded after the revoke attempt');
      eq(still!.supersededBy, `owner-migration:${applied.migrationId}`, 'provenance intact after the revoke attempt');
      eq(store.getActive(OLD_OWNER, '1004', NETWORK), null, 'still no active grant after the revoke attempt');
      // The clash check does not treat the superseded row as a live
      // grant: the new owner's first authorize succeeds.
      const first = store.authorize({ walletAddress: NEW_OWNER, agentId: '1004', network: NETWORK, challengeId: 'challenge-first', currentOwner: NEW_OWNER });
      eq(first.ok, true, 'new owner first authorize succeeds past the superseded row');
      if (first.ok) {
        eq(first.idempotent, false, 'first grant is fresh, not a renewal');
        eq(first.record.state, 'active', 'first grant active');
        eq(Number(first.record.expiresAt) - Number(first.record.authorizedAt), GRANT_TTL, 'first grant 90-day expiry');
      }
      // And now the old owner is refused by the live grant, not by the
      // superseded row.
      const oldAttempt = store.authorize({ walletAddress: OLD_OWNER, agentId: '1004', network: NETWORK, challengeId: 'challenge-old', currentOwner: NEW_OWNER });
      eq(oldAttempt.ok, false, 'old owner authorize refused once the new owner holds a grant');
      if (!oldAttempt.ok) eq(oldAttempt.reason, 'owner_already_authorized', 'old owner refusal reason');
      // Control agent: its grant still authorizes through the same store.
      eq(store.isAuthorized(OLD_OWNER, '1500', NETWORK), true, 'control agent still authorized');
      const active1500 = store.getActive(OLD_OWNER, '1500', NETWORK);
      ok(active1500 !== null && active1500.state === 'active', 'control agent grant still active');
      eq(store.getSuperseded(OLD_OWNER, '1500', NETWORK), null, 'control agent has no superseded row');
    } finally {
      store.close();
    }
    assertControlAgent1500(f, 'store layer');
  } finally {
    cleanup(f);
  }
});

test('02. with the configured primary gate, the old owner re-authorize is refused as owner_account_mismatch', async () => {
  const f = buildFixtures();
  try {
    const applied = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(applied.outcome, 'applied', 'apply outcome');
    const store = new OwnerAuthorizationStore({ path: f.statePath, allowedOwner: NEW_OWNER });
    try {
      const oldAttempt = store.authorize({ walletAddress: OLD_OWNER, agentId: '1004', network: NETWORK, challengeId: 'challenge-old', currentOwner: NEW_OWNER });
      eq(oldAttempt.ok, false, 'old owner re-authorize refused');
      if (!oldAttempt.ok) eq(oldAttempt.reason, 'owner_account_mismatch', 'old owner refusal reason');
      eq(store.isAuthorized(OLD_OWNER, '1004', NETWORK), false, 'refused attempt authorized nothing');
      eq(store.getActive(OLD_OWNER, '1004', NETWORK), null, 'refused attempt created no active grant');
      const sup = store.getSuperseded(OLD_OWNER, '1004', NETWORK);
      ok(sup !== null && sup.state === 'superseded', 'row still superseded after the refused attempt');
      eq(sup!.supersededBy, `owner-migration:${applied.migrationId}`, 'provenance intact after the refused attempt');
      const first = store.authorize({ walletAddress: NEW_OWNER, agentId: '1004', network: NETWORK, challengeId: 'challenge-first', currentOwner: NEW_OWNER });
      eq(first.ok, true, 'new owner first authorize succeeds');
      // A third wallet is refused while the new owner holds the grant.
      const third = store.authorize({ walletAddress: OTHER, agentId: '1004', network: NETWORK, challengeId: 'challenge-third', currentOwner: NEW_OWNER });
      eq(third.ok, false, 'third wallet refused');
      if (!third.ok) eq(third.reason, 'owner_account_mismatch', 'third wallet refusal reason');
      eq(store.isAuthorized(OLD_OWNER, '1500', NETWORK), true, 'control agent still authorized');
    } finally {
      store.close();
    }
    assertControlAgent1500(f, 'primary gate');
  } finally {
    cleanup(f);
  }
});

// ── 2. restart / reload ──────────────────────────────────────────────────────

test('03. close the database completely and reopen: superseded stays rejected, new-owner first authorize still works', async () => {
  const f = buildFixtures();
  try {
    const applied = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(applied.outcome, 'applied', 'apply outcome');
    // Every handle is closed before the reopen: this is a restart, not
    // a second read through an already-open connection.
    const firstOpen = new OwnerAuthorizationStore({ path: f.statePath });
    eq(firstOpen.isAuthorized(OLD_OWNER, '1004', NETWORK), false, 'superseded rejected before close');
    firstOpen.close();
    assertSchemaStillWidened(f, 'before reopen');
    const reopened = new OwnerAuthorizationStore({ path: f.statePath, allowedOwner: NEW_OWNER });
    try {
      eq(reopened.isAuthorized(OLD_OWNER, '1004', NETWORK), false, 'superseded still rejected after reopen');
      eq(reopened.getActive(OLD_OWNER, '1004', NETWORK), null, 'no active grant for the old owner after reopen');
      const sup = reopened.getSuperseded(OLD_OWNER, '1004', NETWORK);
      ok(sup !== null && sup.state === 'superseded', 'row still superseded after reopen');
      eq(sup!.supersededBy, `owner-migration:${applied.migrationId}`, 'provenance survives the reopen');
      eq(reopened.countActive(), 1, 'exactly one active grant remains after reopen (the control agent)');
      const oldAttempt = reopened.authorize({ walletAddress: OLD_OWNER, agentId: '1004', network: NETWORK, challengeId: 'challenge-old-reload', currentOwner: NEW_OWNER });
      eq(oldAttempt.ok, false, 'old owner re-authorize refused after reopen');
      if (!oldAttempt.ok) eq(oldAttempt.reason, 'owner_account_mismatch', 'old owner refusal reason after reopen');
      const first = reopened.authorize({ walletAddress: NEW_OWNER, agentId: '1004', network: NETWORK, challengeId: 'challenge-first-reload', currentOwner: NEW_OWNER });
      eq(first.ok, true, 'new owner first authorize works after reopen');
      if (first.ok) {
        eq(first.idempotent, false, 'first grant after reopen is fresh, not a renewal');
        eq(first.record.state, 'active', 'first grant after reopen is active');
      }
      const again = reopened.authorize({ walletAddress: NEW_OWNER, agentId: '1004', network: NETWORK, challengeId: 'challenge-second-reload', currentOwner: NEW_OWNER });
      eq(again.ok, true, 'second authorize after reopen succeeds');
      if (again.ok) eq(again.idempotent, true, 'second authorize after reopen is idempotent');
      eq(reopened.isAuthorized(OLD_OWNER, '1500', NETWORK), true, 'control agent still authorized after reopen');
      eq(reopened.countActive(), 2, 'two active grants after the new owner authorizes (1004 + control)');
    } finally {
      reopened.close();
    }
    assertSchemaStillWidened(f, 'after reopen');
    assertControlAgent1500(f, 'reload');
  } finally {
    cleanup(f);
  }
});

// ── 3. server startup against a migrated database ───────────────────────────

test('04. launcher startup path opens a migrated database twice without failing or downgrading the schema', async () => {
  const f = buildFixtures();
  try {
    const applied = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(applied.outcome, 'applied', 'apply outcome');
    for (let startup = 1; startup <= 2; startup++) {
      process.env.AGENTTRUST_STATE_DB = f.statePath;
      let stores: ReturnType<typeof createPersistentStores> | null = null;
      try {
        stores = createPersistentStores(f.dir, { ownerAuthorizationAllowedOwner: NEW_OWNER });
      } finally {
        delete process.env.AGENTTRUST_STATE_DB;
      }
      try {
        eq(stores!.stateDbPath, f.statePath, `startup ${startup}: stores point at the migrated file`);
        eq(stores!.ownerAuthorizations.isAuthorized(OLD_OWNER, '1004', NETWORK), false, `startup ${startup}: superseded row does not authorize`);
        eq(stores!.ownerAuthorizations.getActive(OLD_OWNER, '1004', NETWORK), null, `startup ${startup}: no active grant for the old owner`);
        const sup = stores!.ownerAuthorizations.getSuperseded(OLD_OWNER, '1004', NETWORK);
        ok(sup !== null && sup.state === 'superseded', `startup ${startup}: row still superseded`);
        eq(sup!.supersededBy, `owner-migration:${applied.migrationId}`, `startup ${startup}: provenance intact`);
        eq(stores!.ownerAuthorizations.isAuthorized(OLD_OWNER, '1500', NETWORK), true, `startup ${startup}: control agent still authorized`);
        const perm = stores!.permissions.getPermission(NEW_OWNER, '1004', NETWORK);
        ok(perm !== null && perm.policy === 'bounded_auto', `startup ${startup}: migrated permission reads back`);
        eq(stores!.permissions.getPermission(OLD_OWNER, '1004', NETWORK), undefined, `startup ${startup}: no permission left at the old owner`);
        const perm1500 = stores!.permissions.getPermission(OLD_OWNER, '1500', NETWORK);
        ok(perm1500 !== null && perm1500.expiresAt === 1795678972, `startup ${startup}: control permission reads back with its expiry`);
      } finally {
        stores!.close();
      }
      assertSchemaStillWidened(f, `startup ${startup}`);
    }
    assertControlAgent1500(f, 'startup path');
  } finally {
    cleanup(f);
  }
});

// ── 4. end-to-end restart on a real server at an ephemeral port ─────────────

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

async function api(port: number, path: string, body?: unknown, token?: string): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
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

/** True when nothing answers on the port (connection refused). */
function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, 2000);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(false);
    });
    socket.once('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve(e.code === 'ECONNREFUSED');
    });
  });
}

async function pickFreePort(candidates: number[]): Promise<number> {
  for (const port of candidates) {
    if (await portIsFree(port)) return port;
  }
  throw new Error(`no free port among ${candidates.join(', ')}`);
}

async function authorizeFlow(
  port: number,
  signer: any,
  address: string,
  agentId: string,
  action: 'authorize' | 'revoke',
) {
  const ch = await api(port, '/api/owner/challenge', { ownerWalletAddress: address, agentId, action });
  if (ch.status !== 200 || !ch.json.ok) return { challenge: ch, result: null as any };
  const signature = await signMessage(AccountAddress.fromBase58(address), ch.json.message, signer as never);
  const url = action === 'revoke' ? '/api/owner/revoke' : '/api/owner/authorize';
  const result = await api(port, url, { ownerWalletAddress: address, agentId, challengeId: ch.json.challengeId, signature });
  return { challenge: ch, result };
}

test('05. real pairing server on a migrated scratch copy at an ephemeral port answers every layer, then stops and frees the port', async () => {
  const f = buildFixtures();
  try {
    const applied = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(applied.outcome, 'applied', 'apply outcome');
    process.env.AGENTTRUST_STATE_DB = f.statePath;
    const stores = createPersistentStores(f.dir, { ownerAuthorizationAllowedOwner: NEW_OWNER });
    delete process.env.AGENTTRUST_STATE_DB;
    const walletStore = new WalletStore({ path: f.walletPath });
    const mgr = new AgenticWalletManager({
      store: walletStore,
      keyStore: new InMemoryWalletKeyStore(),
      permissions: new PermissionManager({ now: () => 1796000000000 }),
      now: () => 1796000000000,
    });
    const skills = new WalletSkills({ wallets: mgr, permissions: stores.permissions });
    const facilitator = mockFacilitator('ok');
    const requirements = buildPaymentRequirements({
      payTo: NEW_OWNER,
      amountMicroCcd: '1',
      resourceUrl: RESOURCE_URL,
      network: NETWORK,
      maxTimeoutSeconds: 60,
    });
    const goodChain = {
      async readTransfer(_h: string) {
        return {
          status: 'finalized',
          sender: SENDER_1004,
          sponsor: NEW_OWNER,
          recipient: NEW_OWNER,
          amount: '1',
          network: NETWORK,
          blockHash: 'bb'.repeat(32),
        } as never;
      },
    };
    const provider = createX402Provider(
      { requirements, resourceUrl: RESOURCE_URL, resource: { body: 'PROTECTED-CONTENT', url: RESOURCE_URL }, now: () => Date.now() },
      { facilitator, chain: goodChain },
      { preflight: preflightPaymentPayload, buildRequired: buildPaymentRequired, replayStore: new ReplayStore() },
    );
    const providerExecutor = createProviderPaymentExecutor({
      permissions: stores.permissions,
      facilitator,
      createPaymentPayload: async (_reqs: unknown) => ({
        signedTransaction: { version: 1, header: { sender: SENDER_1004, expiry: Math.floor(Date.now() / 1000) + 600 } },
      }),
      nowSeconds: () => Math.floor(Date.now() / 1000),
    });
    const client = new AgentWalletX402Client({ skills, executor: providerExecutor, requestIdFactory: () => 'req-regression-1' });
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
      config: { network: NETWORK, defaultAgentId: '1004', ownerPrimaryAccount: NEW_OWNER, provisioningAuthorizer: NEW_OWNER },
      getAccountInfo: async (address: string) => (accounts.get(address) as never) ?? null,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
      permissions: stores.permissions,
      ownerAuthorizations: stores.ownerAuthorizations,
      walletManager: mgr,
      resolveProvisioningAuthorizer: async (agentId: string) =>
        agentId === '1500' ? OLD_OWNER : agentId === '1004' ? NEW_OWNER : null,
      x402: { provider, client },
    }));
    // Ephemeral port, never a live-service port: pick a free high port
    // first, then listen on exactly that port.
    const port = await pickFreePort([4531, 4532, 4533, 4534, 4535, 4536, 4537, 4538, 4539, 4540]);
    ok(port !== 4518 && port !== 4521 && port !== 4522, `ephemeral port ${port} is not a live-service port`);
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', () => resolve()));
    eq((server.address() as AddressInfo).port, port, 'server listens on the chosen ephemeral port');
    try {
      // Owner authorization reads.
      const readOld = await api(port, `/api/owner/authorization?walletAddress=${OLD_OWNER}&agentId=1004`);
      eq(readOld.status, 200, 'read old owner status');
      eq(readOld.json.authorized, false, 'old owner not authorized');
      eq(readOld.json.state, 'superseded', 'old owner reads superseded');
      eq(readOld.json.superseded, true, 'old owner superseded flag');
      eq(readOld.json.supersededBy, `owner-migration:${applied.migrationId}`, 'old owner supersede provenance');
      const readNew = await api(port, `/api/owner/authorization?walletAddress=${NEW_OWNER}&agentId=1004`);
      eq(readNew.status, 200, 'read new owner status');
      eq(readNew.json.authorized, false, 'migration creates no grant: new owner not authorized yet');
      eq(readNew.json.state, 'none', 'migration creates no grant: new owner reads no row');
      const readControl = await api(port, `/api/owner/authorization?walletAddress=${OLD_OWNER}&agentId=1500`);
      eq(readControl.status, 200, 'read control agent status');
      eq(readControl.json.authorized, true, 'control agent still authorized');
      eq(readControl.json.state, 'active', 'control agent grant still active');

      // x402 access as both presenters, each with a live session bound
      // to the tuple it presents.
      const sessionFor = (walletAddress: string, agentId: string) =>
        stores.sessions.createSession({ walletAddress, agentId, network: NETWORK, pairingId: 'migration-test' }).token;
      const accessOld = await api(port, '/api/x402/access', { agentId: '1004', ownerWalletAddress: OLD_OWNER, network: NETWORK }, sessionFor(OLD_OWNER, '1004'));
      eq(accessOld.status, 402, 'old presenter gets 402');
      eq(accessOld.json.outcome.body.error, 'owner_mismatch', 'old presenter refused with owner_mismatch');
      const accessNew = await api(port, '/api/x402/access', { agentId: '1004', ownerWalletAddress: NEW_OWNER, network: NETWORK }, sessionFor(NEW_OWNER, '1004'));
      eq(accessNew.status, 200, 'new presenter reaches the gate and the resource is returned');
      eq(accessNew.json.ok, true, 'new presenter access ok');
      eq(accessNew.json.outcome.body.resource.body, 'PROTECTED-CONTENT', 'new presenter receives the protected resource');
      // Control agent through the same gate: its owner passes the
      // owner check and reaches the permission gate, which refuses
      // on the fixture permission's expiry (it expired before the
      // run by design) — not on the presenter.
      const accessControl = await api(port, '/api/x402/access', { agentId: '1500', ownerWalletAddress: OLD_OWNER, network: NETWORK }, sessionFor(OLD_OWNER, '1500'));
      eq(accessControl.status, 402, 'control agent owner gets 402 from its expired permission');
      eq(accessControl.json.outcome.body.error, 'permission_expired', 'control agent owner reaches the permission gate, not an owner refusal');
      const accessControlWrong = await api(port, '/api/x402/access', { agentId: '1500', ownerWalletAddress: NEW_OWNER, network: NETWORK }, sessionFor(NEW_OWNER, '1500'));
      eq(accessControlWrong.status, 402, 'wrong presenter for the control agent gets 402');
      eq(accessControlWrong.json.outcome.body.error, 'owner_mismatch', 'wrong presenter for the control agent refused with owner_mismatch');

      // Per-agent config, status, permission.
      const cfgDefault = await api(port, '/api/config');
      eq(cfgDefault.status, 200, 'config default status');
      eq(cfgDefault.json.ownerPrimaryAccount, NEW_OWNER, 'config default names the new owner');
      eq(cfgDefault.json.provisioningAuthorizer, NEW_OWNER, 'config default authorizer is the new owner');
      const cfg1004 = await api(port, '/api/config?agentId=1004');
      eq(cfg1004.status, 200, 'config 1004 status');
      eq(cfg1004.json.ownerPrimaryAccount, NEW_OWNER, 'config 1004 names the new owner');
      eq(cfg1004.json.provisioningAuthorizer, NEW_OWNER, 'config 1004 authorizer is the new owner');
      const cfg1500 = await api(port, '/api/config?agentId=1500');
      eq(cfg1500.status, 200, 'config 1500 status');
      eq(cfg1500.json.ownerPrimaryAccount, OLD_OWNER, 'config 1500 still names the original owner');
      eq(cfg1500.json.provisioningAuthorizer, OLD_OWNER, 'config 1500 authorizer is still the original owner');
      const status = await api(port, '/api/status');
      eq(status.status, 200, 'status status');
      eq(status.json.session.agentPaired, true, 'restarted server still reports the pairing');
      eq(status.json.session.permissionGranted, true, 'restarted server still reports the migrated permission');
      const permNew = await api(port, `/api/permission?wallet=${NEW_OWNER}&agent=1004`);
      eq(permNew.status, 200, 'permission read status');
      ok(permNew.json.permission !== null, 'permission reads back at the new owner');
      eq(permNew.json.permission.policy, 'bounded_auto', 'permission policy kept');
      eq(permNew.json.permission.limits.perTxMicroCcd, '1', 'permission per-tx limit kept');
      eq(JSON.stringify(permNew.json.permission.recipientAllowlist), JSON.stringify([NEW_OWNER]), 'permission allowlist kept');
      const permOld = await api(port, `/api/permission?wallet=${OLD_OWNER}&agent=1004`);
      eq(permOld.json.permission, null, 'no permission left at the old owner');
      const perm1500 = await api(port, `/api/permission?wallet=${OLD_OWNER}&agent=1500`);
      ok(perm1500.json.permission !== null, 'control permission reads back');
      eq(perm1500.json.permission.expiresAt, 1795678972, 'control permission expiry kept');
      eq(perm1500.json.permission.policy, 'manual', 'control permission policy kept');

      // New owner's first authorize through the signed-challenge flow.
      const { challenge, result } = await authorizeFlow(port, newKey.signer, NEW_OWNER, '1004', 'authorize');
      eq(challenge.status, 200, 'challenge issued for the new owner');
      eq(result.status, 200, 'new owner authorize status');
      eq(result.json.ok, true, 'new owner authorize ok');
      eq(result.json.idempotent, false, 'new owner authorize creates the first grant, not a renewal');
      eq(result.json.authorization.state, 'active', 'first grant is active');
      eq(Number(result.json.authorization.expiresAt) - Number(result.json.authorization.authorizedAt), GRANT_TTL, 'first grant 90-day expiry');
      const readNewAfter = await api(port, `/api/owner/authorization?walletAddress=${NEW_OWNER}&agentId=1004`);
      eq(readNewAfter.json.authorized, true, 'new owner authorized after the first grant');
      eq(readNewAfter.json.state, 'active', 'new owner grant reads active after authorize');

      // Old owner's re-authorize is refused with the gate reason.
      const oldFlow = await authorizeFlow(port, oldKey.signer, OLD_OWNER, '1004', 'authorize');
      eq(oldFlow.challenge.status, 200, 'challenge issued for the old owner');
      eq(oldFlow.result.status, 422, 'old owner authorize refused');
      eq(oldFlow.result.json.error, 'owner_account_mismatch', 'old owner refusal reason');
      const readOldAfter = await api(port, `/api/owner/authorization?walletAddress=${OLD_OWNER}&agentId=1004`);
      eq(readOldAfter.json.authorized, false, 'old owner still not authorized after the refused attempt');
      eq(readOldAfter.json.state, 'superseded', 'old owner still superseded after the refused attempt');

      // Revoke of the superseded row changes nothing and reports superseded.
      const revokeFlow = await authorizeFlow(port, oldKey.signer, OLD_OWNER, '1004', 'revoke');
      eq(revokeFlow.challenge.status, 200, 'revoke challenge issued for the old owner');
      eq(revokeFlow.result.status, 200, 'revoke of a superseded row answers 200');
      eq(revokeFlow.result.json.ok, true, 'revoke answer ok');
      eq(revokeFlow.result.json.revoked, false, 'revoke of a superseded row reports nothing revoked');
      eq(revokeFlow.result.json.state, 'superseded', 'revoke of a superseded row reports superseded, not revoked');
      const readOldFinal = await api(port, `/api/owner/authorization?walletAddress=${OLD_OWNER}&agentId=1004`);
      eq(readOldFinal.json.state, 'superseded', 'old owner still superseded after the revoke attempt');
      eq(readOldFinal.json.supersededBy, `owner-migration:${applied.migrationId}`, 'provenance intact after the revoke attempt');
      const readNewFinal = await api(port, `/api/owner/authorization?walletAddress=${NEW_OWNER}&agentId=1004`);
      eq(readNewFinal.json.state, 'active', 'new owner grant still active after the old owner revoke attempt');
      const readControlFinal = await api(port, `/api/owner/authorization?walletAddress=${OLD_OWNER}&agentId=1500`);
      eq(readControlFinal.json.state, 'active', 'control agent still active at the end');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      stores.close();
      walletStore.close();
    }
    // The server stopped: the port must answer nothing.
    eq(await portIsFree(port), true, `ephemeral port ${port} is free after the server stops`);
    assertControlAgent1500(f, 'ephemeral server');
  } finally {
    cleanup(f);
  }
});

// ── 5. control agent through the full cycle ────────────────────────────────

test('06. control agent rows are byte-identical after migrate + new-owner authorize + old-owner revoke', async () => {
  const f = buildFixtures();
  try {
    const dump1500 = () => {
      const sdb = new DatabaseSync(f.statePath, { readOnly: true });
      const wdb = new DatabaseSync(f.walletPath, { readOnly: true });
      const pdb = new DatabaseSync(f.provPath, { readOnly: true });
      try {
        const strip = (rows: Record<string, unknown>[]) =>
          rows.map((r) => {
            const c = { ...r };
            delete c['superseded_at'];
            delete c['superseded_by'];
            return c;
          });
        return {
          wallet: q(wdb, `SELECT * FROM agent_wallets WHERE agent_id='1500'`),
          events: q(wdb, `SELECT * FROM wallet_events WHERE agent_id='1500'`),
          permissions: q(sdb, `SELECT * FROM permissions WHERE agent_id='1500'`),
          daily: q(sdb, `SELECT * FROM daily_spent WHERE agent_id='1500'`),
          reservations: q(sdb, `SELECT * FROM reservations WHERE agent_id='1500'`),
          approvals: q(sdb, `SELECT * FROM approvals WHERE agent_id='1500'`),
          grants: strip(q(sdb, `SELECT * FROM owner_authorizations WHERE agent_id='1500'`)),
          pairings: q(sdb, `SELECT * FROM pairings WHERE agent_id='1500'`),
          provisioning: q(pdb, `SELECT * FROM provisioning_attempts WHERE agent_id='1500'`),
        };
      } finally {
        sdb.close();
        wdb.close();
        pdb.close();
      }
    };
    const before = dump1500();
    const applied = await runOwnerMigration(baseOpts(f, 'apply'));
    eq(applied.outcome, 'applied', 'apply outcome');
    const store = new OwnerAuthorizationStore({ path: f.statePath, allowedOwner: NEW_OWNER });
    try {
      const first = store.authorize({ walletAddress: NEW_OWNER, agentId: '1004', network: NETWORK, challengeId: 'challenge-first', currentOwner: NEW_OWNER });
      eq(first.ok, true, 'new owner first authorize succeeds');
      const revoked = store.revoke(OLD_OWNER, '1004', NETWORK);
      eq(revoked.changed, false, 'revoke of the superseded row changes nothing');
      const oldAttempt = store.authorize({ walletAddress: OLD_OWNER, agentId: '1004', network: NETWORK, challengeId: 'challenge-old', currentOwner: NEW_OWNER });
      eq(oldAttempt.ok, false, 'old owner re-authorize refused');
    } finally {
      store.close();
    }
    eq(JSON.stringify(dump1500()), JSON.stringify(before), 'control agent rows byte-identical after the full cycle');
    assertControlAgent1500(f, 'full cycle');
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
console.log(`\nowner-migration-superseded-regression: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
