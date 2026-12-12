/**
 * Owner-authorization `superseded` state regression tests (d1d3).
 *
 * The d1d3 owner_authorizations schema predates the `superseded`
 * state: its CHECK lists only ('active', 'revoked') and it has no
 * superseded_at / superseded_by columns. The embedded-wallet lineage
 * already carries the state (CHECK + columns + a safe rebuild for
 * existing databases). This suite pins the port:
 *
 *   1. A legacy database upgrades on open: the CHECK admits
 *      'superseded', the provenance columns exist, and every row is
 *      preserved. Before the upgrade, inserting 'superseded'
 *      violates the CHECK.
 *   2. Reopening an upgraded database is a no-op: rows are identical
 *      across opens.
 *   3. A superseded row authorizes nothing, is reported as
 *      superseded with its provenance, and does not block a fresh
 *      grant for the new owner.
 *   4. A fresh database is created with the superseded state from
 *      the start.
 *   5. The rebuild refuses when another table references
 *      owner_authorizations, and leaves the legacy table untouched.
 *   6. Revoke still works after the upgrade; a revoked row is never
 *      read as superseded.
 *   7. A second live grant is still refused after the upgrade.
 *
 * Every fixture lives under a fresh temp dir. No live database is
 * ever opened, and no key material is involved.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/owner-authorization-superseded.test.mts
 */

import { eq, ok } from './helpers.mjs';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStateDb } from '../src/pairing/persistentState.js';
import {
  OwnerAuthorizationStore,
  ensureOwnerAuthorizationSchema,
  supportsSupersededState,
} from '../src/pairing/ownerAuthorization.js';

const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const OLD_OWNER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const NEW_OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const OTHER = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
const AUTHORIZED_AT = 1795471072;
const EXPIRES_AT = AUTHORIZED_AT + 90 * 24 * 3600;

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

const AUTH_COLUMNS = 'id, wallet_address, agent_id, network, state, challenge_id, created_at, authorized_at, revoked_at, expires_at, scope';

function authId(wallet: string, agent: string, challenge: string): string {
  return createHash('sha256').update(`${wallet}:${agent}:${NETWORK}:${challenge}`).digest('hex');
}

function buildLegacyDb(dir: string): string {
  const path = join(dir, 'e2e.sqlite');
  const db = openStateDb(path);
  db.exec(OLD_AUTH_SCHEMA);
  const ins = (sql: string, ...p: unknown[]) => db.prepare(sql).run(...p);
  ins(`INSERT INTO owner_authorizations (${AUTH_COLUMNS})
       VALUES (?, ?, '1004', ?, 'active', 'challenge-1', 1795471000, ?, NULL, ?, 'provisioning + permissions')`,
    authId(OLD_OWNER, '1004', 'challenge-1'), OLD_OWNER, NETWORK, AUTHORIZED_AT, EXPIRES_AT);
  ins(`INSERT INTO owner_authorizations (${AUTH_COLUMNS})
       VALUES (?, ?, '1500', ?, 'active', 'challenge-1500', 1795471000, ?, NULL, ?, 'provisioning + permissions')`,
    authId(OLD_OWNER, '1500', 'challenge-1500'), OLD_OWNER, NETWORK, AUTHORIZED_AT, EXPIRES_AT);
  ins(`INSERT INTO owner_authorizations (${AUTH_COLUMNS})
       VALUES (?, ?, '1004', ?, 'revoked', 'challenge-old', 1795400000, ?, ?, ?, 'provisioning + permissions')`,
    authId(OTHER, '1004', 'challenge-old'), OTHER, NETWORK, 1795400000, 1795401000, 1795400000 + 90 * 24 * 3600);
  db.close();
  return path;
}

function dumpAuth(db: DatabaseSync): Record<string, unknown>[] {
  return db.prepare(`SELECT ${AUTH_COLUMNS} FROM owner_authorizations ORDER BY id`).all() as Record<string, unknown>[];
}

function tableSql(db: DatabaseSync): string {
  const row = db.prepare(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'owner_authorizations'`,
  ).get() as { sql: string } | undefined;
  return row?.sql ?? '';
}

function hasColumn(db: DatabaseSync, name: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(owner_authorizations)`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === name);
}

function cleanup(dir: string) {
  rmSync(dir, { recursive: true, force: true });
}

test('01. a legacy database upgrades on open: CHECK admits superseded, columns exist, rows preserved', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owner-auth-superseded-'));
  try {
    const path = buildLegacyDb(dir);
    const raw = new DatabaseSync(path);
    try {
      eq(supportsSupersededState(raw), false, 'legacy table does not support superseded yet');
      let threw = false;
      try {
        raw.prepare(`INSERT INTO owner_authorizations (${AUTH_COLUMNS})
          VALUES (?, ?, '1004', ?, 'superseded', 'challenge-sup', 1795471000, ?, NULL, ?, 'provisioning + permissions')`)
          .run(authId(OLD_OWNER, '1004', 'challenge-sup'), OLD_OWNER, NETWORK, AUTHORIZED_AT, EXPIRES_AT);
      } catch {
        threw = true;
      }
      ok(threw, 'inserting superseded into the legacy table violates its CHECK');
      const before = dumpAuth(raw);
      eq(before.length, 3, 'three legacy rows before the upgrade');
      ensureOwnerAuthorizationSchema(raw);
      ok(tableSql(raw).includes(`'superseded'`), 'upgraded CHECK lists superseded');
      ok(hasColumn(raw, 'superseded_at'), 'upgraded table has superseded_at');
      ok(hasColumn(raw, 'superseded_by'), 'upgraded table has superseded_by');
      eq(supportsSupersededState(raw), true, 'upgraded table reports superseded support');
      eq(JSON.stringify(dumpAuth(raw)), JSON.stringify(before), 'upgrade preserved every row value');
    } finally {
      raw.close();
    }
    // The store constructor runs the same upgrade path on open.
    const store = new OwnerAuthorizationStore({ path });
    try {
      const active = store.getActive(OLD_OWNER, '1004', NETWORK);
      ok(active !== null, 'legacy active grant still reads as active after the upgrade');
      eq(active!.state, 'active', 'grant state is active');
      eq(active!.supersededAt, null, 'untouched row has no superseded timestamp');
      eq(active!.supersededBy, null, 'untouched row has no superseded provenance');
    } finally {
      store.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('02. reopening an upgraded database is a no-op: rows identical across opens', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owner-auth-superseded-'));
  try {
    const path = buildLegacyDb(dir);
    const first = new OwnerAuthorizationStore({ path });
    first.close();
    const probe = new DatabaseSync(path, { readOnly: true });
    let afterFirst: Record<string, unknown>[];
    try {
      afterFirst = dumpAuth(probe);
      ok(supportsSupersededState(probe), 'table supports superseded after the first open');
    } finally {
      probe.close();
    }
    const second = new OwnerAuthorizationStore({ path });
    second.close();
    const probe2 = new DatabaseSync(path, { readOnly: true });
    try {
      eq(JSON.stringify(dumpAuth(probe2)), JSON.stringify(afterFirst), 'second open changed no row');
      ok(supportsSupersededState(probe2), 'table still supports superseded after the second open');
    } finally {
      probe2.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('03. a superseded row authorizes nothing, is reported as superseded, and does not block a fresh grant', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owner-auth-superseded-'));
  try {
    const path = buildLegacyDb(dir);
    const upgrade = new OwnerAuthorizationStore({ path });
    upgrade.close();
    const raw = new DatabaseSync(path);
    try {
      raw.prepare(`UPDATE owner_authorizations SET state = 'superseded', superseded_at = ?, superseded_by = ?
        WHERE wallet_address = ? AND agent_id = '1004' AND network = ?`)
        .run(1795472000, 'owner-migration:mig-test', OLD_OWNER, NETWORK);
    } finally {
      raw.close();
    }
    const store = new OwnerAuthorizationStore({ path });
    try {
      eq(store.isAuthorized(OLD_OWNER, '1004', NETWORK), false, 'superseded row authorizes nothing');
      eq(store.getActive(OLD_OWNER, '1004', NETWORK), null, 'superseded row is not the active grant');
      const sup = store.getSuperseded(OLD_OWNER, '1004', NETWORK);
      ok(sup !== null, 'superseded row is reported as superseded');
      eq(sup!.state, 'superseded', 'reported state is superseded');
      eq(sup!.supersededAt, 1795472000, 'superseded timestamp preserved');
      eq(sup!.supersededBy, 'owner-migration:mig-test', 'superseded provenance preserved');
      eq(sup!.revokedAt, null, 'supersede is not a revoke');
      const first = store.authorize({ walletAddress: NEW_OWNER, agentId: '1004', network: NETWORK, challengeId: 'challenge-first' });
      eq(first.ok, true, 'new owner creates the first grant while the old row is superseded');
      if (first.ok) {
        eq(first.idempotent, false, 'first grant is fresh, not a renewal');
        eq(first.record.state, 'active', 'first grant active');
      }
      const still = store.getSuperseded(OLD_OWNER, '1004', NETWORK);
      ok(still !== null && still.state === 'superseded', 'old row stays superseded after the new grant');
    } finally {
      store.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('04. a fresh database is created with the superseded state from the start', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owner-auth-superseded-'));
  try {
    const path = join(dir, 'e2e.sqlite');
    const store = new OwnerAuthorizationStore({ path });
    try {
      const probe = new DatabaseSync(path, { readOnly: true });
      try {
        ok(supportsSupersededState(probe), 'fresh table supports superseded');
        ok(tableSql(probe).includes(`'superseded'`), 'fresh CHECK lists superseded');
      } finally {
        probe.close();
      }
      const first = store.authorize({ walletAddress: NEW_OWNER, agentId: '1004', network: NETWORK, challengeId: 'challenge-fresh' });
      eq(first.ok, true, 'authorize works on a fresh database');
      eq(store.getSuperseded(NEW_OWNER, '1004', NETWORK), null, 'no superseded row on a fresh database');
    } finally {
      store.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('05. the rebuild refuses when another table references owner_authorizations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owner-auth-superseded-'));
  try {
    const path = buildLegacyDb(dir);
    const raw = new DatabaseSync(path);
    try {
      raw.exec(`CREATE TABLE auth_children (
        id TEXT PRIMARY KEY,
        auth_id TEXT REFERENCES owner_authorizations(id)
      )`);
    } finally {
      raw.close();
    }
    let threw = false;
    let message = '';
    try {
      const store = new OwnerAuthorizationStore({ path });
      store.close();
    } catch (e) {
      threw = true;
      message = e instanceof Error ? e.message : String(e);
    }
    ok(threw, 'store open refuses a referenced table');
    ok(message.includes('refusing to rebuild'), `refusal names the rebuild (${message.slice(0, 120)})`);
    const probe = new DatabaseSync(path, { readOnly: true });
    try {
      eq(supportsSupersededState(probe), false, 'legacy table left un-upgraded after the refusal');
      eq(dumpAuth(probe).length, 3, 'legacy rows untouched after the refusal');
    } finally {
      probe.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('06. revoke still works after the upgrade; a revoked row is never read as superseded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owner-auth-superseded-'));
  try {
    const path = buildLegacyDb(dir);
    const store = new OwnerAuthorizationStore({ path });
    try {
      const revoked = store.revoke(OLD_OWNER, '1004', NETWORK);
      eq(revoked.changed, true, 'revoke changes the active grant');
      eq(store.isAuthorized(OLD_OWNER, '1004', NETWORK), false, 'revoked row authorizes nothing');
      eq(store.getActive(OLD_OWNER, '1004', NETWORK), null, 'revoked row is not active');
      eq(store.getSuperseded(OLD_OWNER, '1004', NETWORK), null, 'revoked row is not superseded');
      const probe = new DatabaseSync(path, { readOnly: true });
      try {
        const row = probe.prepare(`SELECT state, revoked_at, superseded_at FROM owner_authorizations WHERE wallet_address = ? AND agent_id = '1004'`)
          .get(OLD_OWNER) as Record<string, unknown>;
        eq(row['state'], 'revoked', 'stored state is revoked');
        ok(row['revoked_at'] !== null, 'revoked timestamp set');
        eq(row['superseded_at'], null, 'no superseded timestamp on a revoked row');
      } finally {
        probe.close();
      }
    } finally {
      store.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('07. a second live grant is still refused after the upgrade', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owner-auth-superseded-'));
  try {
    const path = buildLegacyDb(dir);
    const store = new OwnerAuthorizationStore({ path });
    try {
      const clash = store.authorize({ walletAddress: NEW_OWNER, agentId: '1004', network: NETWORK, challengeId: 'challenge-clash' });
      eq(clash.ok, false, 'second live grant refused while the first is active');
      if (!clash.ok) {
        eq(clash.reason, 'owner_already_authorized', 'refusal reason unchanged');
        eq(clash.detail, OLD_OWNER, 'refusal names the live grant holder');
      }
      const control = store.getActive(OLD_OWNER, '1500', NETWORK);
      ok(control !== null, 'control agent grant untouched by the upgrade');
    } finally {
      store.close();
    }
  } finally {
    cleanup(dir);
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
console.log(`\nowner-authorization-superseded: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
