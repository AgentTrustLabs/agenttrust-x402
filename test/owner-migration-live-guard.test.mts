/**
 * Live-execution guard regression tests.
 *
 * Covers the guard that permits live state paths only with an
 * explicit opt-in, a pinned expected owner, and a plan confirmation
 * from a prior dry-run against the same data:
 *
 *   1. The plan hash is a canonical SHA-256 over the plan identity
 *      (agent, source and target owners, network, wallet id, sender,
 *      per-table counts): deterministic, sensitive to every field,
 *      and free of timestamps, random ids and modes.
 *   2. The live-path predicate and the gate decision are pure
 *      functions: testable without touching any live path.
 *   3. A live path still refuses in every mode without the opt-in,
 *      and with the opt-in but no pin.
 *   4. On scratch copies, an apply with the correct flag, hash and
 *      pin applies; a wrong hash, a hash from changed data, or a
 *      wrong pin refuses before any write.
 *   5. Rollback needs a fresh dry-run hash, not the pre-apply one.
 *   6. The guard covers every live state directory on the host
 *      (staging included), and a path that reaches a live file
 *      through a symlink, a symlinked parent, or a hard link is
 *      still a live path: matching is by canonical path and by
 *      device + inode, never by environment name or flag.
 *
 * Every fixture lives under a fresh temp dir. A live path appears
 * only as a string the guard refuses: no live database is ever
 * opened, and no key material is involved.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/owner-migration-live-guard.test.mts
 */

import { eq, ok, ROOT } from './helpers.mjs';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { openStateDb } from '../src/pairing/persistentState.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import {
  runOwnerMigration,
  OwnerMigrationError,
  computePlanHash,
  isLivePath,
  authorizeLiveExecution,
  LIVE_PATH_GUARDS,
} from '../src/pairing/ownerMigration.js';

const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const OLD_OWNER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const NEW_OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SENDER_1004 = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const WALLET_ID = 'w_10d170ca7938666a2fcf26e4';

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

/**
 * Minimal fixture with known plan counts: 1 permission, 2 daily
 * spent, 1 reservation, 1 approval, 1 active grant for the old
 * owner, 1 provisioning attempt — all for agent 1004.
 */
function buildFixtures(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'owner-migration-guard-'));
  const statePath = join(dir, 'e2e.sqlite');
  const walletPath = join(dir, 'wallets.db');
  const provPath = join(dir, 'provisioning.db');

  const sdb = openStateDb(statePath);
  sdb.exec(OLD_AUTH_SCHEMA);
  const ins = (sql: string, ...p: unknown[]) => sdb.prepare(sql).run(...p);
  ins(`INSERT INTO permissions (wallet_address, agent_id, network, pairing_id, enabled, paused, revoked,
       per_tx_micro_ccd, daily_micro_ccd, period_micro_ccd, period_seconds, recipient_allowlist, policy,
       created_at, updated_at, period_start, period_spent_micro_ccd)
       VALUES (?,'1004','${NETWORK}','pair-1004',1,0,0,'1','10','100',604800,?,'bounded_auto',1795400000,1795400000,1795400000,'0')`,
    OLD_OWNER, JSON.stringify([NEW_OWNER]));
  ins(`INSERT INTO daily_spent (wallet_address, agent_id, network, day_key, amount_micro_ccd) VALUES (?,'1004','${NETWORK}','2026-12-01','1')`, OLD_OWNER);
  ins(`INSERT INTO daily_spent (wallet_address, agent_id, network, day_key, amount_micro_ccd) VALUES (?,'1004','${NETWORK}','2026-12-02','2')`, OLD_OWNER);
  ins(`INSERT INTO reservations (id, wallet_address, agent_id, network, amount_micro_ccd, created_at, status) VALUES ('res-1',?,'1004','${NETWORK}','1',1795471000,'finalized')`, OLD_OWNER);
  ins(`INSERT INTO approvals (id, wallet_address, agent_id, network, recipient, amount_micro_ccd, context, created_at, expires_at, status, token, param_hash)
       VALUES ('appr-1004',?,'1004','${NETWORK}',?,'1','ctx-1004',1795471000,1795474600,'pending',NULL,'ph-1004')`, OLD_OWNER, NEW_OWNER);
  const authId = createHash('sha256').update(`${OLD_OWNER}:1004:${NETWORK}:challenge-1`).digest('hex');
  ins(`INSERT INTO owner_authorizations (id, wallet_address, agent_id, network, state, challenge_id, created_at, authorized_at, revoked_at, expires_at, scope)
       VALUES (?,?,?,?, 'active','challenge-1',1795471000,1795471072,NULL,1803247072,'provisioning + permissions')`,
    authId, OLD_OWNER, '1004', NETWORK);
  sdb.close();

  const wstore = new WalletStore({ path: walletPath });
  wstore.close();
  const wdb = new DatabaseSync(walletPath);
  wdb.prepare(`INSERT INTO agent_wallets (wallet_id, agent_id, owner_wallet_address, network, genesis_hash, account_address,
      signing_public_key, status, funding_status, balance_micro_ccd, created_at, updated_at,
      deployment_status, recovery_credential_status, credential_index, threshold, recovery_public_key,
      pending_signing_public_key, agent_credential_id, recovery_credential_id, recovery_identity_credential_index)
    VALUES ('${WALLET_ID}','1004',?,? ,?,?,'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899','active','funded','19509732071',1795400000,1795400000,'deployed','installed',3,1,'00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff',NULL,NULL,NULL,NULL)`)
    .run(OLD_OWNER, NETWORK, GENESIS, SENDER_1004);
  wdb.close();

  const pdb = new DatabaseSync(provPath);
  pdb.exec(PROV_SCHEMA);
  pdb.prepare(`INSERT INTO provisioning_attempts (attempt_id, wallet_id, agent_id, owner_wallet_address, network, state,
      identity_credential_index, recovery_identity_credential_index, expected_account_address, credential_id,
      sign_digest_hex, agent_public_key_hex, recovery_public_key_hex, tx_hash, build_json, failure_reason, created_at, updated_at)
    VALUES ('att-1004-1','${WALLET_ID}','1004',?,?,'submitted',3,4,?,NULL,NULL,NULL,NULL,NULL,NULL,NULL,1795400000,1795400000)`)
    .run(OLD_OWNER, NETWORK, SENDER_1004);
  pdb.close();
  return { dir, statePath, walletPath, provPath };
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

/** The plan hash the fixture's known counts must produce. */
function expectedFixtureHash(): string {
  return computePlanHash({
    agentId: '1004',
    fromOwner: OLD_OWNER,
    toOwner: NEW_OWNER,
    network: NETWORK,
    walletId: WALLET_ID,
    accountAddress: SENDER_1004,
    permissions: 1,
    dailySpent: 2,
    reservations: 1,
    approvals: 1,
    ownerAuthActiveFrom: 1,
    ownerAuthRevokedFrom: false,
    provisioningAttempts: 1,
  });
}

function walletOwner(f: Fixture): string | null {
  const wdb = new DatabaseSync(f.walletPath, { readOnly: true });
  try {
    const row = wdb.prepare(`SELECT owner_wallet_address FROM agent_wallets WHERE agent_id = '1004'`).get() as Record<string, unknown> | undefined;
    return row === undefined ? null : String(row['owner_wallet_address']);
  } finally {
    wdb.close();
  }
}

function hasMigrationRecordTable(f: Fixture): boolean {
  const sdb = new DatabaseSync(f.statePath, { readOnly: true });
  try {
    const row = sdb.prepare(`SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'owner_migrations'`).get() as { c: number };
    return Number(row.c) > 0;
  } finally {
    sdb.close();
  }
}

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

function runCli(args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn('node', ['node_modules/tsx/dist/cli.mjs', 'scripts/migrate-owner.mts', ...args], { cwd: ROOT });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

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

function runCliWithRegistry(args: string[], registryUrl: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn('node', ['node_modules/tsx/dist/cli.mjs', 'scripts/migrate-owner.mts', ...args], {
      cwd: ROOT,
      env: { ...process.env, AGENTTRUST_REGISTRY_URL: registryUrl },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

function planHashFromStdout(stdout: string): string {
  const m = stdout.match(/plan hash: ([0-9a-f]{64})/);
  if (m === null) throw new Error(`no plan hash line in CLI output:\n${stdout}`);
  return m[1]!;
}

// ── 1. plan hash ─────────────────────────────────────────────────────────────

test('01. plan hash is deterministic and matches the canonical string', () => {
  const input = {
    agentId: '1004',
    fromOwner: OLD_OWNER,
    toOwner: NEW_OWNER,
    network: NETWORK,
    walletId: WALLET_ID,
    accountAddress: SENDER_1004,
    permissions: 1,
    dailySpent: 2,
    reservations: 1,
    approvals: 1,
    ownerAuthActiveFrom: 1,
    ownerAuthRevokedFrom: false,
    provisioningAttempts: 1,
  };
  const canonical = [
    'agent-migration-plan/v1',
    `agent_id=${input.agentId}`,
    `from_owner=${input.fromOwner}`,
    `to_owner=${input.toOwner}`,
    `network=${input.network}`,
    `wallet_id=${input.walletId}`,
    `account_address=${input.accountAddress}`,
    `permissions=${input.permissions}`,
    `daily_spent=${input.dailySpent}`,
    `reservations=${input.reservations}`,
    `approvals=${input.approvals}`,
    `owner_auth_active_from=${input.ownerAuthActiveFrom}`,
    `owner_auth_revoked_from=0`,
    `provisioning_attempts=${input.provisioningAttempts}`,
  ].join('\n');
  const expected = createHash('sha256').update(canonical, 'utf8').digest('hex');
  eq(computePlanHash(input), expected, 'hash matches the independently built canonical string');
  eq(computePlanHash(input), computePlanHash({ ...input }), 'hash is deterministic across calls');
  eq(computePlanHash(input).length, 64, 'hash is a 64-hex SHA-256');
});

test('02. plan hash changes when any plan field changes', () => {
  const base = {
    agentId: '1004',
    fromOwner: OLD_OWNER,
    toOwner: NEW_OWNER,
    network: NETWORK,
    walletId: WALLET_ID,
    accountAddress: SENDER_1004,
    permissions: 1,
    dailySpent: 2,
    reservations: 1,
    approvals: 1,
    ownerAuthActiveFrom: 1,
    ownerAuthRevokedFrom: false,
    provisioningAttempts: 1,
  };
  const h = computePlanHash(base);
  ok(computePlanHash({ ...base, permissions: 2 }) !== h, 'permissions count changes the hash');
  ok(computePlanHash({ ...base, dailySpent: 0 }) !== h, 'daily spent count changes the hash');
  ok(computePlanHash({ ...base, provisioningAttempts: 0 }) !== h, 'provisioning count changes the hash');
  ok(computePlanHash({ ...base, toOwner: OLD_OWNER }) !== h, 'target owner changes the hash');
  ok(computePlanHash({ ...base, fromOwner: NEW_OWNER }) !== h, 'source owner changes the hash');
  ok(computePlanHash({ ...base, accountAddress: null }) !== h, 'sender address changes the hash');
  ok(computePlanHash({ ...base, ownerAuthRevokedFrom: true }) !== h, 'grant state changes the hash');
  ok(computePlanHash({ ...base, agentId: '1500' }) !== h, 'agent id changes the hash');
});

test('03. plan hash rejects a line break in a string field', () => {
  const base = {
    agentId: '1004',
    fromOwner: OLD_OWNER,
    toOwner: NEW_OWNER,
    network: NETWORK,
    walletId: WALLET_ID,
    accountAddress: SENDER_1004,
    permissions: 1,
    dailySpent: 2,
    reservations: 1,
    approvals: 1,
    ownerAuthActiveFrom: 1,
    ownerAuthRevokedFrom: false,
    provisioningAttempts: 1,
  };
  let threw = false;
  try {
    computePlanHash({ ...base, network: 'ccd:bad\nnetwork' });
  } catch {
    threw = true;
  }
  ok(threw, 'line break in the network rejects the hash input');
});

// ── 2. live-path predicate and gate decision ─────────────────────────────────

test('04. live-path predicate matches the known directories and nothing else', () => {
  for (const guard of LIVE_PATH_GUARDS) {
    ok(isLivePath(join(guard, 'e2e.sqlite')), `file under ${guard} is live`);
    ok(isLivePath(guard.slice(0, -1)), `the directory ${guard} itself is live`);
  }
  ok(!isLivePath('/tmp/owner-migration-guard-x/e2e.sqlite'), 'scratch temp dir is not live');
  ok(!isLivePath('/home/ubuntu/agenttrust-e2e-staging/state-evil/e2e.sqlite'), 'lookalike prefix dir is not live');
  ok(!isLivePath('/home/hatch/agenttrust-state2/e2e.sqlite'), 'lookalike suffix dir is not live');
  ok(!isLivePath('/home/ubuntu/agenttrust-e2e-staging/e2e.sqlite'), 'the staging parent without the state dir is not live');
});

test('05. gate decision matrix is pure and needs no live path', () => {
  const hash = 'a'.repeat(64);
  const wrong = 'b'.repeat(64);
  const gate = (over: Record<string, unknown>) => authorizeLiveExecution({
    livePath: false, allowLive: false, mode: 'dry-run', confirmLive: null, planHash: hash, expectOwner: null, ...over,
  });
  ok(gate({}).ok, 'scratch path with no flags passes');
  eq(gate({ confirmLive: wrong }).ok, false, 'scratch path with a wrong confirmation refuses');
  eq((gate({ confirmLive: wrong }) as { ok: false; reason: string }).reason, 'live_plan_hash_mismatch', 'wrong confirmation reason');
  ok(gate({ confirmLive: hash }).ok, 'scratch path with the right confirmation passes');
  eq((gate({ livePath: true }) as { ok: false; reason: string }).reason, 'live_path_refused', 'live path without the opt-in refuses');
  eq((gate({ livePath: true, allowLive: true }) as { ok: false; reason: string }).reason, 'live_expect_owner_required', 'live path with the opt-in but no pin refuses');
  ok(gate({ livePath: true, allowLive: true, expectOwner: NEW_OWNER }).ok, 'live dry-run with opt-in and pin passes without confirmation');
  eq((gate({ livePath: true, allowLive: true, expectOwner: NEW_OWNER, confirmLive: wrong }) as { ok: false; reason: string }).reason, 'live_plan_hash_mismatch', 'live dry-run with a wrong confirmation refuses');
  eq((gate({ livePath: true, allowLive: true, expectOwner: NEW_OWNER, mode: 'apply' }) as { ok: false; reason: string }).reason, 'live_plan_hash_required', 'live apply without confirmation refuses');
  eq((gate({ livePath: true, allowLive: true, expectOwner: NEW_OWNER, mode: 'apply', confirmLive: wrong }) as { ok: false; reason: string }).reason, 'live_plan_hash_mismatch', 'live apply with a wrong confirmation refuses');
  ok(gate({ livePath: true, allowLive: true, expectOwner: NEW_OWNER, mode: 'apply', confirmLive: hash }).ok, 'live apply with the right confirmation passes');
  eq((gate({ livePath: true, allowLive: true, expectOwner: NEW_OWNER, mode: 'rollback' }) as { ok: false; reason: string }).reason, 'live_plan_hash_required', 'live rollback without confirmation refuses');
  ok(gate({ livePath: true, allowLive: true, expectOwner: NEW_OWNER, mode: 'rollback', confirmLive: hash }).ok, 'live rollback with the right confirmation passes');
});

// ── 3. live-path refusal at the module boundary ──────────────────────────────

test('06. live paths refuse in every mode without the opt-in', async () => {
  const f = buildFixtures();
  try {
    for (const mode of ['dry-run', 'apply', 'rollback'] as const) {
      await expectRefusal(`live state path (${mode})`, () => runOwnerMigration({
        ...baseOpts(f, mode),
        stateDbPath: '/home/ubuntu/agenttrust-e2e-staging/state/e2e.sqlite',
      }), 'live_path_refused');
      await expectRefusal(`live wallet path (${mode})`, () => runOwnerMigration({
        ...baseOpts(f, mode),
        walletDbPath: '/home/agenttrust-owner/wallets.db',
      }), 'live_path_refused');
    }
    await expectRefusal('live provisioning path', () => runOwnerMigration({
      ...baseOpts(f, 'apply'),
      provisioningDbPath: '/home/hatch/agenttrust-state/provisioning.db',
    }), 'live_path_refused');
  } finally {
    cleanup(f);
  }
});

test('07. live path with the opt-in but no pin refuses', async () => {
  const f = buildFixtures();
  try {
    await expectRefusal('live path, opt-in, no pin', () => runOwnerMigration({
      ...baseOpts(f, 'dry-run'),
      stateDbPath: '/home/ubuntu/agenttrust-e2e-staging/state/e2e.sqlite',
      allowLive: true,
    }), 'live_expect_owner_required');
  } finally {
    cleanup(f);
  }
});

// ── 4. hash flow on scratch copies ───────────────────────────────────────────

test('08. dry-run reports the plan hash for the fixture counts', async () => {
  const f = buildFixtures();
  try {
    const first = await runOwnerMigration(baseOpts(f, 'dry-run'));
    eq(first.outcome, 'planned', 'dry-run outcome');
    eq(first.planHash, expectedFixtureHash(), 'dry-run hash matches the fixture counts');
    const second = await runOwnerMigration(baseOpts(f, 'dry-run'));
    eq(second.planHash, first.planHash, 'dry-run hash is stable across runs');
    eq(hasMigrationRecordTable(f), false, 'dry-run wrote no record table');
  } finally {
    cleanup(f);
  }
});

test('09. apply with the right flag, hash and pin applies', async () => {
  const f = buildFixtures();
  try {
    const dry = await runOwnerMigration(baseOpts(f, 'dry-run'));
    const applied = await runOwnerMigration({
      ...baseOpts(f, 'apply'),
      allowLive: true,
      confirmLive: dry.planHash,
      expectOwner: NEW_OWNER,
    });
    eq(applied.outcome, 'applied', 'apply outcome');
    eq(applied.planHash, dry.planHash, 'apply hash equals the dry-run hash');
    eq(walletOwner(f), NEW_OWNER, 'wallet row re-keyed to the new owner');
  } finally {
    cleanup(f);
  }
});

test('10. apply with a wrong confirmation refuses and writes nothing', async () => {
  const f = buildFixtures();
  try {
    await expectRefusal('wrong confirmation', () => runOwnerMigration({
      ...baseOpts(f, 'apply'),
      allowLive: true,
      confirmLive: '0'.repeat(64),
      expectOwner: NEW_OWNER,
    }), 'live_plan_hash_mismatch');
    eq(walletOwner(f), OLD_OWNER, 'wallet row still at the old owner');
    eq(hasMigrationRecordTable(f), false, 'refused apply wrote no record table');
  } finally {
    cleanup(f);
  }
});

test('11. apply with a hash from changed data refuses and writes nothing', async () => {
  const f = buildFixtures();
  try {
    const dry = await runOwnerMigration(baseOpts(f, 'dry-run'));
    // The data changes after the dry-run: one more daily-spent row
    // for the agent at the old owner, so the recomputed hash differs.
    const sdb = new DatabaseSync(f.statePath);
    try {
      sdb.prepare(`INSERT INTO daily_spent (wallet_address, agent_id, network, day_key, amount_micro_ccd) VALUES (?,'1004','${NETWORK}','2026-12-03','3')`)
        .run(OLD_OWNER);
    } finally {
      sdb.close();
    }
    await expectRefusal('stale hash', () => runOwnerMigration({
      ...baseOpts(f, 'apply'),
      allowLive: true,
      confirmLive: dry.planHash,
      expectOwner: NEW_OWNER,
    }), 'live_plan_hash_mismatch');
    eq(walletOwner(f), OLD_OWNER, 'wallet row still at the old owner');
    eq(hasMigrationRecordTable(f), false, 'refused apply wrote no record table');
  } finally {
    cleanup(f);
  }
});

test('12. apply with the right hash but a wrong pin refuses at the registry check', async () => {
  const f = buildFixtures();
  try {
    const dry = await runOwnerMigration(baseOpts(f, 'dry-run'));
    await expectRefusal('wrong pin', () => runOwnerMigration({
      ...baseOpts(f, 'apply'),
      allowLive: true,
      confirmLive: dry.planHash,
      expectOwner: OLD_OWNER,
    }), 'registry_owner_unexpected');
    eq(walletOwner(f), OLD_OWNER, 'wallet row still at the old owner');
    eq(hasMigrationRecordTable(f), false, 'refused apply wrote no record table');
  } finally {
    cleanup(f);
  }
});

// ── 5. rollback needs a fresh hash ───────────────────────────────────────────

test('13. rollback with a fresh dry-run hash succeeds; the pre-apply hash refuses', async () => {
  const f = buildFixtures();
  try {
    const preApply = await runOwnerMigration(baseOpts(f, 'dry-run'));
    const applied = await runOwnerMigration({
      ...baseOpts(f, 'apply'),
      allowLive: true,
      confirmLive: preApply.planHash,
      expectOwner: NEW_OWNER,
    });
    eq(applied.outcome, 'applied', 'apply outcome');
    // The pre-apply hash is stale now: the rows moved, so the
    // recomputed hash differs and the rollback refuses.
    await expectRefusal('stale hash on rollback', () => runOwnerMigration({
      ...baseOpts(f, 'rollback'),
      allowLive: true,
      confirmLive: preApply.planHash,
      expectOwner: NEW_OWNER,
    }), 'live_plan_hash_mismatch');
    eq(walletOwner(f), NEW_OWNER, 'wallet row still at the new owner after the refused rollback');
    // A fresh dry-run against the migrated data produces the hash
    // the rollback confirms.
    const fresh = await runOwnerMigration(baseOpts(f, 'dry-run'));
    eq(fresh.outcome, 'already-migrated', 'fresh dry-run sees the migrated state');
    ok(fresh.planHash !== preApply.planHash, 'fresh hash differs from the pre-apply hash');
    const rolled = await runOwnerMigration({
      ...baseOpts(f, 'rollback'),
      allowLive: true,
      confirmLive: fresh.planHash,
      expectOwner: NEW_OWNER,
    });
    eq(rolled.outcome, 'rolled-back', 'rollback outcome');
    eq(walletOwner(f), OLD_OWNER, 'wallet row back at the old owner');
  } finally {
    cleanup(f);
  }
});

// ── 6. CLI refusal on live paths ─────────────────────────────────────────────

test('14. CLI refuses a live path without flags, and with the opt-in but no pin', async () => {
  const args = ['--agent-id', '1004', '--from', OLD_OWNER,
    '--state-db', '/home/ubuntu/agenttrust-e2e-staging/state/e2e.sqlite',
    '--wallet-db', '/home/ubuntu/agenttrust-e2e-staging/state/wallets.db'];
  const bare = await runCli([...args, '--dry-run']);
  eq(bare.status, 1, 'CLI dry-run on a live path exits 1');
  ok(bare.stderr.includes('live_path_refused'), 'CLI dry-run names the refusal');
  const noPin = await runCli([...args, '--allow-live', '--dry-run']);
  eq(noPin.status, 1, 'CLI dry-run with the opt-in but no pin exits 1');
  ok(noPin.stderr.includes('live_expect_owner_required'), 'CLI dry-run names the pin refusal');
});

// ── 7. CLI end to end on scratch copies ──────────────────────────────────────

test('15. CLI scratch dry-run prints a hash that the apply confirms', async () => {
  const f = buildFixtures();
  const registry = await startStubRegistry();
  try {
    const base = ['--agent-id', '1004', '--from', OLD_OWNER,
      '--state-db', f.statePath, '--wallet-db', f.walletPath,
      '--provisioning-db', f.provPath, '--expect-owner', NEW_OWNER];
    const dry = await runCliWithRegistry([...base, '--dry-run'], registry.url);
    eq(dry.status, 0, `CLI dry-run exit 0 (stderr: ${dry.stderr.slice(0, 300)})`);
    ok(dry.stdout.includes('outcome: planned'), 'CLI dry-run plans');
    const hash = planHashFromStdout(dry.stdout);
    eq(hash, expectedFixtureHash(), 'CLI dry-run hash matches the fixture counts');
    const applied = await runCliWithRegistry([...base, '--allow-live', '--confirm-live', hash, '--apply'], registry.url);
    eq(applied.status, 0, `CLI apply exit 0 (stderr: ${applied.stderr.slice(0, 300)})`);
    ok(applied.stdout.includes('outcome: applied'), 'CLI apply applied');
    eq(walletOwner(f), NEW_OWNER, 'CLI apply moved the wallet owner');
  } finally {
    await registry.close();
    cleanup(f);
  }
});

test('16. CLI scratch apply with a wrong confirmation exits 1 and writes nothing', async () => {
  const f = buildFixtures();
  const registry = await startStubRegistry();
  try {
    const base = ['--agent-id', '1004', '--from', OLD_OWNER,
      '--state-db', f.statePath, '--wallet-db', f.walletPath,
      '--provisioning-db', f.provPath, '--expect-owner', NEW_OWNER];
    const applied = await runCliWithRegistry([...base, '--allow-live', '--confirm-live', '0'.repeat(64), '--apply'], registry.url);
    eq(applied.status, 1, 'CLI apply with a wrong confirmation exits 1');
    ok(applied.stderr.includes('live_plan_hash_mismatch'), 'CLI names the mismatch refusal');
    eq(walletOwner(f), OLD_OWNER, 'wallet row still at the old owner');
    eq(hasMigrationRecordTable(f), false, 'refused CLI apply wrote no record table');
  } finally {
    await registry.close();
    cleanup(f);
  }
});

// ── 8. staging directory and link bypasses ─────────────────────────────────

test('17. the staging state directory is a live path in every mode', async () => {
  // Predicate first: before the fix this line fails and the test never
  // opens a live database at all.
  ok(isLivePath('/home/ubuntu/agenttrust-d1d3-staging/state/e2e.sqlite'), 'staging state DB is live');
  ok(isLivePath('/home/ubuntu/agenttrust-d1d3-staging/state/wallets.db'), 'staging wallet DB is live');
  ok(isLivePath('/home/ubuntu/agenttrust-d1d3-staging/state/'), 'staging state dir itself is live');
  const f = buildFixtures();
  try {
    for (const mode of ['dry-run', 'apply', 'rollback'] as const) {
      await expectRefusal(`staging state path (${mode})`, () => runOwnerMigration({
        ...baseOpts(f, mode),
        stateDbPath: '/home/ubuntu/agenttrust-d1d3-staging/state/e2e.sqlite',
      }), 'live_path_refused');
      await expectRefusal(`staging wallet path (${mode})`, () => runOwnerMigration({
        ...baseOpts(f, mode),
        walletDbPath: '/home/ubuntu/agenttrust-d1d3-staging/state/wallets.db',
      }), 'live_path_refused');
    }
  } finally {
    cleanup(f);
  }
});

test('18. a symlink pointing into a live directory is a live path', async () => {
  const f = buildFixtures();
  const linkPath = join(f.dir, 'linked-e2e.sqlite');
  symlinkSync('/home/ubuntu/agenttrust-d1d3-staging/state/e2e.sqlite', linkPath);
  try {
    // Predicate first: before the fix this line fails and the test never
    // opens the linked database.
    ok(isLivePath(linkPath), 'symlink to the staging state DB is live');
    await expectRefusal('symlinked live state path (dry-run)', () => runOwnerMigration({
      ...baseOpts(f, 'dry-run'),
      stateDbPath: linkPath,
    }), 'live_path_refused');
  } finally {
    cleanup(f);
  }
});

test('19. a hard link to a live database file is a live path', async () => {
  // Hermetic: the guard list is pointed at a fixture state directory
  // this test creates, so the hard link targets a file the test owns
  // instead of a database that only exists on one host. Same inode as
  // the guarded file, non-live lexical path: only the data-identity
  // check can catch this.
  const dir = mkdtempSync(join(tmpdir(), 'owner-migration-guard-hardlink-'));
  const guardState = join(dir, 'live', 'state');
  mkdirSync(guardState, { recursive: true });
  const guardedDb = join(guardState, 'e2e.sqlite');
  writeFileSync(guardedDb, 'fixture');
  const linkPath = join(dir, 'hardlinked-e2e.sqlite');
  linkSync(guardedDb, linkPath);
  const copyPath = join(dir, 'copied-e2e.sqlite');
  writeFileSync(copyPath, 'fixture');
  try {
    ok(isLivePath(linkPath, [`${guardState}/`]), 'hard link to a guarded state DB is live');
    ok(!isLivePath(copyPath, [`${guardState}/`]), 'a scratch copy with a different inode is not live');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('20. CLI refuses a staging path, and a symlinked staging path', async () => {
  const args = ['--agent-id', '1004', '--from', OLD_OWNER,
    '--state-db', '/home/ubuntu/agenttrust-d1d3-staging/state/e2e.sqlite',
    '--wallet-db', '/home/ubuntu/agenttrust-d1d3-staging/state/wallets.db'];
  const bare = await runCli([...args, '--dry-run']);
  eq(bare.status, 1, 'CLI dry-run on a staging path exits 1');
  ok(bare.stderr.includes('live_path_refused'), 'CLI staging dry-run names the refusal');
  const f = buildFixtures();
  try {
    const linkPath = join(f.dir, 'linked-state.sqlite');
    symlinkSync('/home/ubuntu/agenttrust-d1d3-staging/state/e2e.sqlite', linkPath);
    const linked = await runCli(['--agent-id', '1004', '--from', OLD_OWNER,
      '--state-db', linkPath, '--wallet-db', f.walletPath, '--dry-run']);
    eq(linked.status, 1, 'CLI dry-run on a symlinked staging path exits 1');
    ok(linked.stderr.includes('live_path_refused'), 'CLI symlinked dry-run names the refusal');
  } finally {
    cleanup(f);
  }
});

test('21. a live path spelled through a symlinked parent is live', async () => {
  // A directory symlink over the staging parent: the lexical path never
  // mentions the guard directory, but the resolved path does.
  const dir = mkdtempSync(join(tmpdir(), 'owner-migration-guard-link-'));
  const parentLink = join(dir, 'staging-link');
  symlinkSync('/home/ubuntu/agenttrust-d1d3-staging', parentLink);
  try {
    ok(isLivePath(join(parentLink, 'state', 'e2e.sqlite')), 'path through a symlinked parent is live');
    ok(!isLivePath(join(dir, 'unrelated.sqlite')), 'a non-live file next to the link is not live');
    // Hermetic variant: the link target does not exist at all (the
    // fresh-host case). The resolved spelling must still land under
    // the guard directory instead of falling back to the lexical one.
    const missingParent = join(dir, 'missing-live');
    const missingLink = join(dir, 'missing-link');
    symlinkSync(missingParent, missingLink);
    const missingGuard = `${join(missingParent, 'state')}/`;
    ok(isLivePath(join(missingLink, 'state', 'e2e.sqlite'), [missingGuard]),
      'path through a symlinked parent to a missing target is live');
    ok(!isLivePath(join(dir, 'unrelated.sqlite'), [missingGuard]),
      'a non-live file next to the missing-target link is not live');
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
console.log(`\nowner-migration-live-guard: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
