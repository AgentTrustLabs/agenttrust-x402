/**
 * Launcher persistence (T2.1).
 *
 * Proves the pairing-server launcher's wiring — `createPersistentStores()` in
 * `src/pairing/persistentStores.ts`, the function `scripts/pairing-server.mts`
 * calls — uses the SQLite-backed stores from T2 on one shared file, instead
 * of silently defaulting to in-memory stores.
 *
 * Tests use isolated temporary directories and databases only — never a
 * production database, never the agent-wallet store (`wallets.db`). The one
 * subprocess test (08b) runs the real launcher binary and fails it before any
 * network call, so it needs no Testnet access.
 */

import { eq, ok } from './helpers.mjs';
import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore, type PairingRecord } from '../src/pairing/pairing.js';
import { SqlitePairingBackend } from '../src/pairing/pairingSqlite.js';
import { SqlitePermissionBackend } from '../src/pairing/permissionsSqlite.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { createPairingHandler } from '../src/pairing/server.js';
import {
  createPersistentStores,
  resolveStateDbPath,
  STATE_DB_ENV,
  STATE_DB_FILE,
} from '../src/pairing/persistentStores.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const SENDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const BASE_CLOCK = 1_000_000_000_000;

function makeTestKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      const sig = sign(null, Buffer.from(digest), privateKey);
      return { 0: { 0: sig.toString('hex') } };
    },
    getSignatureCount() {
      return 1n;
    },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address: SENDER, verifyKey: rawPub }) };
}

function tmpDir(prefix = 'agenttrust-t21-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}
function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/** Pair agent-1 to SENDER through a freshly signed challenge. */
async function seedPairing(store: PairingStore, agentId = 'agent-1'): Promise<PairingRecord> {
  const { signer, accountInfo } = makeTestKey();
  const challenge = store.issueChallenge(agentId, CAIP2);
  const signature = await signMessage(AccountAddress.fromBase58(SENDER), challenge.message, signer as never);
  const r = await store.verifyAndPair({
    agentId,
    walletAddress: SENDER,
    challengeId: challenge.id,
    signature,
    accountInfo: accountInfo as never,
    network: CAIP2,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
  });
  ok(r.ok, 'seed pairing ok');
  return (r as { pairing: PairingRecord }).pairing;
}

interface ServerHandle {
  port: number;
  close: () => Promise<void>;
}

async function startServer(deps: Parameters<typeof createPairingHandler>[0]): Promise<ServerHandle> {
  const server = createServer(createPairingHandler(deps));
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise()));
  const port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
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

/** Handler deps shaped like the real launcher (store + session + permissions). */
function handlerDeps(s: ReturnType<typeof createPersistentStores>, accountInfo: unknown) {
  return {
    store: s.store,
    session: new WalletSession(),
    config: { network: CAIP2, defaultAgentId: '1004' },
    getAccountInfo: async () => accountInfo as never,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
    permissions: s.permissions,
  };
}

/** Grant a bounded_auto permission (daily 1000) through the manager. */
async function grant(
  s: ReturnType<typeof createPersistentStores>,
  opts: { perTx?: bigint; daily?: bigint; period?: bigint; policy?: 'manual' | 'bounded_auto' } = {},
): Promise<{ result: any; challenge: any }> {
  const challenge = s.permissions.issueChallenge({
    walletAddress: SENDER,
    agentId: 'agent-1',
    network: CAIP2,
    action: 'grant',
  });
  const { signer, accountInfo } = makeTestKey();
  const signature = await signMessage(AccountAddress.fromBase58(SENDER), challenge.message, signer as never);
  const result = await s.permissions.grantPermission({
    walletAddress: SENDER,
    agentId: 'agent-1',
    network: CAIP2,
    pairingId: 'pairing-1',
    limits: {
      perTxMicroCcd: opts.perTx ?? 1000n,
      dailyMicroCcd: opts.daily ?? 1000n,
      periodMicroCcd: opts.period ?? 10000n,
      periodSeconds: 86400,
    },
    recipientAllowlist: ['4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d'],
    policy: opts.policy ?? 'bounded_auto',
    challenge,
    signature,
    accountInfo: accountInfo as never,
  });
  return { result, challenge };
}

/** Request + approve an approval; returns its token. */
async function approve(
  s: ReturnType<typeof createPersistentStores>,
  amount: bigint,
  ttlSeconds = 300,
): Promise<{ id: string; token: string }> {
  const req = s.permissions.requestApproval({
    walletAddress: SENDER,
    agentId: 'agent-1',
    network: CAIP2,
    recipient: SENDER,
    amountMicroCcd: amount.toString(),
    context: 'launcher-test',
    ttlSeconds,
  });
  const id = req.id;
  const challenge = s.permissions.issueChallenge({
    walletAddress: SENDER,
    agentId: 'agent-1',
    network: CAIP2,
    action: 'approve',
  });
  const { signer, accountInfo } = makeTestKey();
  const signature = await signMessage(AccountAddress.fromBase58(SENDER), challenge.message, signer as never);
  const approved = await s.permissions.approveApproval({
    approvalId: id,
    walletAddress: SENDER,
    agentId: 'agent-1',
    network: CAIP2,
    recipient: SENDER,
    amountMicroCcd: amount.toString(),
    context: 'launcher-test',
    challenge,
    signature,
    accountInfo: accountInfo as never,
  });
  ok(approved.ok, 'approval approved');
  return { id, token: (approved as { token: string }).token };
}

// ── 1. the factory constructs persistent backends on one file ───────────────

test('01. launcher factory constructs both persistent backends on one file', async () => {
  const dir = tmpDir();
  try {
    const s = createPersistentStores(dir);
    eq(s.stateDbPath, join(dir, STATE_DB_FILE), 'default path under the state dir');
    ok(existsSync(s.stateDbPath), 'state file created on open');
    // Both domains live in the one file: write one pairing + one grant, then
    // read the file directly (bypassing the stores entirely).
    await seedPairing(s.store);
    const { result } = await grant(s);
    ok(result.ok, 'grant ok');
    const db = new DatabaseSync(s.stateDbPath, { readOnly: true });
    try {
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(
        (r) => r.name,
      );
      for (const t of ['pairings', 'pairing_events', 'permissions', 'daily_spent', 'reservations', 'approvals', 'permission_activity', 'sessions', 'session_events']) {
        ok(tables.includes(t), `table ${t} exists`);
      }
      eq((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 2, 'schema version 2 (T3 sessions)');
      eq((db.prepare('SELECT COUNT(*) AS n FROM pairings').get() as { n: number }).n, 1, 'one pairing row in the file');
      eq((db.prepare('SELECT COUNT(*) AS n FROM permissions').get() as { n: number }).n, 1, 'one permission row in the same file');
    } finally {
      db.close();
    }
    s.close();
  } finally {
    cleanup(dir);
  }
});

test('02. both stores share the same file across a reopen', async () => {
  const dir = tmpDir();
  try {
    const s1 = createPersistentStores(dir);
    const pairing = await seedPairing(s1.store);
    const { result } = await grant(s1);
    ok(result.ok, 'grant ok');
    s1.close();

    const s2 = createPersistentStores(dir);
    eq(s2.stateDbPath, s1.stateDbPath, 'same file after reopen');
    eq(s2.store.getPairing(pairing.id)?.state, 'paired', 'pairing survived');
    const p = s2.permissions.getPermission(SENDER, 'agent-1', CAIP2);
    ok(p !== undefined, 'grant survived');
    eq(p!.limits.dailyMicroCcd, 1000n, 'daily limit survived');
    s2.close();
  } finally {
    cleanup(dir);
  }
});

// ── 2. restart recovery through the server lifecycle ─────────────────────────

test('03. pairing survives a server restart (HTTP, launcher wiring)', async () => {
  const dir = tmpDir();
  try {
    const { signer, accountInfo } = makeTestKey();
    const s1 = createPersistentStores(dir);
    const h1 = await startServer(handlerDeps(s1, accountInfo));
    const ch1 = await api(h1.port, '/api/challenge', { agentId: 'agent-1' });
    eq(ch1.status, 200, 'challenge ok');
    const sig1 = await signMessage(AccountAddress.fromBase58(SENDER), ch1.json.message, signer as never);
    const pair1 = await api(h1.port, '/api/pair', { agentId: 'agent-1', challengeId: ch1.json.challengeId, walletAddress: SENDER, signature: sig1 });
    eq(pair1.status, 200, 'paired over HTTP');
    await h1.close();
    s1.close();

    const s2 = createPersistentStores(dir);
    const h2 = await startServer(handlerDeps(s2, accountInfo));
    const ch2 = await api(h2.port, '/api/challenge', { agentId: 'agent-1' });
    eq(ch2.status, 200, 'challenge ok after restart');
    const sig2 = await signMessage(AccountAddress.fromBase58(SENDER), ch2.json.message, signer as never);
    const pair2 = await api(h2.port, '/api/pair', { agentId: 'agent-1', challengeId: ch2.json.challengeId, walletAddress: SENDER, signature: sig2 });
    eq(pair2.status, 200, 'second pair recovers after restart');
    eq(pair2.json.ok, true, 'pair ok');
    eq(pair2.json.pairing.id, pair1.json.pairing.id, 'same pairing reused');
    await h2.close();
    s2.close();
  } finally {
    cleanup(dir);
  }
});

test('04. permission grant survives a server restart (read through HTTP)', async () => {
  const dir = tmpDir();
  try {
    const s1 = createPersistentStores(dir);
    const { result } = await grant(s1);
    ok(result.ok, 'grant ok');
    s1.close();

    const s2 = createPersistentStores(dir);
    const { accountInfo } = makeTestKey();
    const h2 = await startServer(handlerDeps(s2, accountInfo));
    const res = await api(h2.port, `/api/permission?wallet=${SENDER}&agent=agent-1`);
    eq(res.status, 200, 'permission read ok');
    ok(res.json.permission !== null, 'grant visible through the restarted server');
    eq(res.json.permission.limits.perTxMicroCcd, '1000', 'per-tx limit');
    eq(res.json.permission.limits.dailyMicroCcd, '1000', 'daily limit');
    eq(res.json.permission.policy, 'bounded_auto', 'policy');
    await h2.close();
    s2.close();
  } finally {
    cleanup(dir);
  }
});

test('05. spending accounting survives a server restart', async () => {
  const dir = tmpDir();
  try {
    const s1 = createPersistentStores(dir);
    const { result } = await grant(s1);
    ok(result.ok, 'grant ok');
    const r = s1.permissions.checkAndReserve({
      walletAddress: SENDER, agentId: 'agent-1', network: CAIP2, recipient: SENDER, amountMicroCcd: '600',
    });
    ok(r.ok, 'reserved 600');
    eq(s1.permissions.finalizeReservation(SENDER, 'agent-1', CAIP2, (r as { reservationId: string }).reservationId), true, 'finalized');
    s1.close();

    const s2 = createPersistentStores(dir);
    const p = s2.permissions.getPermission(SENDER, 'agent-1', CAIP2)!;
    eq(p.periodSpent, 600n, 'spent 600 survived');
    const denied = s2.permissions.checkAndReserve({
      walletAddress: SENDER, agentId: 'agent-1', network: CAIP2, recipient: SENDER, amountMicroCcd: '500',
    });
    eq(denied.ok, false, '500 over the remaining 400 is denied');
    eq((denied as { reason: string }).reason, 'daily_limit_exceeded', 'reason');
    const okReserve = s2.permissions.checkAndReserve({
      walletAddress: SENDER, agentId: 'agent-1', network: CAIP2, recipient: SENDER, amountMicroCcd: '400',
    });
    ok(okReserve.ok, 'the remaining 400 is still reservable');
    s2.close();
  } finally {
    cleanup(dir);
  }
});

test('06. reservations keep finalized, released and retained states after restart', async () => {
  const dir = tmpDir();
  try {
    const s1 = createPersistentStores(dir);
    const { result } = await grant(s1, { perTx: 10000n, daily: 10000n, period: 100000n });
    ok(result.ok, 'grant ok');
    const reserve = (amount: string) => {
      const r = s1.permissions.checkAndReserve({
        walletAddress: SENDER, agentId: 'agent-1', network: CAIP2, recipient: SENDER, amountMicroCcd: amount,
      });
      ok(r.ok, `reserved ${amount}`);
      return (r as { reservationId: string }).reservationId;
    };
    const idFinal = reserve('100');
    const idReleased = reserve('200');
    const idRetained = reserve('300');
    eq(s1.permissions.finalizeReservation(SENDER, 'agent-1', CAIP2, idFinal), true, 'finalized');
    eq(s1.permissions.releaseReservation(SENDER, 'agent-1', CAIP2, idReleased), true, 'released');
    eq(s1.permissions.retainReservation(SENDER, 'agent-1', CAIP2, idRetained), true, 'retained');
    s1.close();

    const s2 = createPersistentStores(dir);
    const p = s2.permissions.getPermission(SENDER, 'agent-1', CAIP2)!;
    eq(p.reservations.get(idFinal)?.status, 'finalized', 'finalized persisted');
    eq(p.reservations.get(idReleased)?.status, 'released', 'released persisted');
    eq(p.reservations.get(idRetained)?.status, 'retained', 'retained persisted');
    // The retained reservation still occupies capacity after restart.
    const denied = s2.permissions.checkAndReserve({
      walletAddress: SENDER, agentId: 'agent-1', network: CAIP2, recipient: SENDER, amountMicroCcd: '9700',
    });
    eq(denied.ok, false, '9700 denied: 100 spent + 300 retained already occupy capacity');
    eq((denied as { reason: string }).reason, 'daily_limit_exceeded', 'reason');
    s2.close();
  } finally {
    cleanup(dir);
  }
});

test('07. a consumed approval cannot be reused after restart', async () => {
  const dir = tmpDir();
  try {
    const s1 = createPersistentStores(dir);
    const { result } = await grant(s1, { policy: 'manual' });
    ok(result.ok, 'grant ok');
    const { id, token } = await approve(s1, 100n);
    const first = s1.permissions.consumeApproval(token, {
      walletAddress: SENDER, agentId: 'agent-1', network: CAIP2, recipient: SENDER, amountMicroCcd: '100', context: 'launcher-test',
    });
    ok(first.ok, 'first consume ok');
    s1.close();

    const s2 = createPersistentStores(dir);
    const again = s2.permissions.consumeApproval(token, {
      walletAddress: SENDER, agentId: 'agent-1', network: CAIP2, recipient: SENDER, amountMicroCcd: '100', context: 'launcher-test',
    });
    eq(again.ok, false, 'second consume refused after restart');
    eq((again as { reason: string }).reason, 'approval_not_approved', 'reason');
    eq(s2.permissions.getApproval(id)?.status, 'consumed', 'status persisted as consumed');
    s2.close();
  } finally {
    cleanup(dir);
  }
});

// ── 3. fail-closed startup ───────────────────────────────────────────────────

test('08a. a database open failure aborts the factory (no in-memory fallback)', async () => {
  const dir = tmpDir();
  try {
    // (i) The resolved path names an existing directory.
    const dbDir = join(dir, STATE_DB_FILE);
    mkdirSync(dbDir);
    let threw = false;
    try {
      createPersistentStores(dir);
    } catch (e) {
      threw = true;
      ok((e as Error).message.includes('points to a directory'), 'clear directory error');
    }
    ok(threw, 'factory threw on a directory path');
    rmSync(dbDir, { recursive: true, force: true });

    // (ii) A schema version newer than supported.
    const dbPath = join(dir, STATE_DB_FILE);
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA user_version = 99');
    db.close();
    threw = false;
    try {
      createPersistentStores(dir);
    } catch (e) {
      threw = true;
      ok((e as Error).message.includes('newer than supported'), 'clear version error');
    }
    ok(threw, 'factory threw on a newer schema version');
    // The refused file was left untouched: no tables were created.
    const check = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const tables = (check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
      eq(tables.length, 0, 'no tables created in the refused file');
    } finally {
      check.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('08b. the real launcher aborts startup on a bad state database (subprocess)', async () => {
  const dir = tmpDir();
  let child: ChildProcess | undefined;
  try {
    const badPath = join(dir, 'state.db');
    mkdirSync(badPath); // a directory, not a file
    // A free port for the launcher (it never gets to listen; still pick a real one).
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', () => r()));
    const port = (probe.address() as AddressInfo).port;
    probe.close();
    const walletDb = join(dir, 'wallets.db');

    child = spawn('npx', ['tsx', 'scripts/pairing-server.mts'], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        AGENTTRUST_STATE_DB: badPath,
        AGENTTRUST_OWNER_PRIMARY_ACCOUNT: '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf',
        AGENTTRUST_PAIRING_PORT: String(port),
        AGENTTRUST_WALLET_DB: walletDb,
        AGENTTRUST_X402_MOCK_CHAIN: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => (stdout += String(d)));
    child.stderr?.on('data', (d) => (stderr += String(d)));
    const exitCode = await new Promise<number | null>((resolveExit) => {
      const timer = setTimeout(() => {
        child?.kill('SIGKILL');
        resolveExit(null);
      }, 30000);
      child!.on('exit', (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
    });
    ok(exitCode !== null, 'launcher exited within 30s (did not hang)');
    eq(exitCode, 1, 'exit code 1');
    ok(stderr.includes('pairing server failed to start'), 'startup-failure line on stderr');
    ok(stderr.includes('points to a directory'), 'clear directory error on stderr');
    ok(!stdout.includes('AgentTrust pairing server on http'), 'server never started listening');
    ok(!existsSync(walletDb), 'no wallet database created on the failed start');
  } finally {
    try {
      child?.kill('SIGKILL');
    } catch {
      /* already exited */
    }
    cleanup(dir);
  }
});

// ── 4. path resolution + shutdown ────────────────────────────────────────────

test('09. the configured database path is resolved consistently', async () => {
  const dirA = tmpDir('agenttrust-t21-a-');
  const dirB = tmpDir('agenttrust-t21-b-');
  const saved = process.env[STATE_DB_ENV];
  try {
    // Default: <stateDir>/pairing-permissions.db.
    delete process.env[STATE_DB_ENV];
    eq(resolveStateDbPath(dirA), join(dirA, STATE_DB_FILE), 'default path');
    // Explicit absolute override (nested parent created on demand).
    const nested = join(dirB, 'nested', 'state.db');
    process.env[STATE_DB_ENV] = nested;
    eq(resolveStateDbPath(dirA), nested, 'absolute override wins');
    eq(existsSync(join(dirB, 'nested')), true, 'nested parent created');
    // A relative override resolves against the working directory.
    process.env[STATE_DB_ENV] = 'rel-state.db';
    eq(resolveStateDbPath(dirA), resolve('rel-state.db'), 'relative override resolves against cwd');
    // An empty override falls back to the default.
    process.env[STATE_DB_ENV] = '   ';
    eq(resolveStateDbPath(dirA), join(dirA, STATE_DB_FILE), 'blank override falls back to default');
    // The factory honours the override end to end.
    process.env[STATE_DB_ENV] = nested;
    const s = createPersistentStores(dirA);
    eq(s.stateDbPath, nested, 'factory used the override');
    ok(existsSync(nested), 'override file created');
    s.close();
  } finally {
    if (saved === undefined) delete process.env[STATE_DB_ENV];
    else process.env[STATE_DB_ENV] = saved;
    cleanup(dirA);
    cleanup(dirB);
  }
});

test('10. shutdown closes the database cleanly', async () => {
  const dir = tmpDir();
  try {
    const s = createPersistentStores(dir);
    await seedPairing(s.store);
    const { result } = await grant(s);
    ok(result.ok, 'grant ok');
    // Writes went to the WAL while the connections are open.
    ok(existsSync(s.stateDbPath + '-wal'), 'WAL file present while open');
    s.close();
    // A clean close checkpoints the WAL and removes it.
    ok(!existsSync(s.stateDbPath + '-wal'), 'WAL removed after close');
    ok(!existsSync(s.stateDbPath + '-shm'), 'SHM removed after close');
    // Closing twice is safe (the launcher's shutdown and failure paths must
    // never double-close a connection).
    s.close();
    // Reopen: nothing was lost by the close.
    const s2 = createPersistentStores(dir);
    eq(s2.store.listPairings('agent-1').filter((p) => p.state === 'paired').length, 1, 'pairing intact after close');
    ok(s2.permissions.getPermission(SENDER, 'agent-1', CAIP2) !== undefined, 'grant intact after close');
    s2.close();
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
console.log(`\npairing-server-persistence: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
