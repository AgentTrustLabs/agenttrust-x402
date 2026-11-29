/**
 * Session lifecycle (T3).
 *
 * Proves the SessionManager (`src/pairing/sessions.ts`) and its SQLite
 * backend (`src/pairing/sessionsSqlite.ts`) on the shared state database:
 * unique unpredictable credentials with only a hash persisted, isolation,
 * server-side expiry, immediate durable revocation, restart restoring only
 * valid sessions, a v1→v2 schema migration that preserves existing data, and
 * the boundaries that keep a session from implying payment authorization.
 *
 * Tests use isolated temporary directories and databases only — never a
 * production database. The one subprocess test (20d) runs the real launcher
 * binary and fails it before any network call, so it needs no Testnet access.
 */

import { eq, ok } from './helpers.mjs';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import { WalletSession } from '../src/pairing/walletSession.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { MIGRATION_V1 } from '../src/pairing/persistentState.js';
import {
  createPersistentStores,
  SESSION_TTL_ENV,
  STATE_DB_ENV,
  STATE_DB_FILE,
} from '../src/pairing/persistentStores.js';
import {
  SessionManager,
  hashSessionSecret,
  parseSessionToken,
  DEFAULT_SESSION_TTL_SECONDS,
  type SessionBackend,
  type SessionEvent,
  type SessionRecord,
} from '../src/pairing/sessions.js';
import { SqliteSessionBackend } from '../src/pairing/sessionsSqlite.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const SENDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const BASE_CLOCK = 1_700_000_000_000; // fixed server time, ms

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

function tmpDir(prefix = 'agenttrust-t3-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}
function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/** A SessionManager on a durable backend, driven by a controllable server clock. */
function openSessions(dbPath: string, clock: { now: number }, ttlSeconds?: number): SessionManager {
  return new SessionManager({
    now: () => clock.now,
    ttlSeconds,
    backend: new SqliteSessionBackend(dbPath),
  });
}

const SESSION_ARGS = { walletAddress: SENDER, agentId: 'agent-1', network: CAIP2, pairingId: 'pairing-1' };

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

/** Handler deps shaped like the real launcher (store + session + permissions + sessions). */
function handlerDeps(s: ReturnType<typeof createPersistentStores>, accountInfo: unknown) {
  return {
    store: s.store,
    session: new WalletSession(),
    config: { network: CAIP2, defaultAgentId: '1004' },
    getAccountInfo: async () => accountInfo as never,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
    permissions: s.permissions,
    sessions: s.sessions,
  };
}

/** Pair over HTTP; returns the pair response (with its session credential). */
async function pairViaHttp(
  port: number,
  signer: { sign: (d: ArrayBuffer) => Promise<unknown> },
  agentId = 'agent-1',
): Promise<{ status: number; json: any }> {
  const ch = await api(port, '/api/challenge', { agentId });
  eq(ch.status, 200, 'challenge ok');
  const sig = await signMessage(AccountAddress.fromBase58(SENDER), ch.json.message, signer as never);
  return api(port, '/api/pair', { agentId, challengeId: ch.json.challengeId, walletAddress: SENDER, signature: sig });
}

/** Grant a bounded_auto permission (daily 1000) through the manager. */
async function grant(
  s: ReturnType<typeof createPersistentStores>,
  opts: { perTx?: bigint; daily?: bigint; period?: bigint } = {},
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
    recipientAllowlist: [SENDER],
    policy: 'bounded_auto',
    challenge,
    signature,
    accountInfo: accountInfo as never,
  });
  return { result, challenge };
}


/** Deep equality for object/array results (`eq` in helpers.mjs is strict `!==`). */
function deepEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${label}\n  expected: ${e}\n  actual  : ${a}`);
}

function throwsWith(fn: () => unknown, fragment: string, label: string): void {
  let err: unknown;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  ok(err instanceof Error, `${label}: threw`);
  ok((err as Error).message.includes(fragment), `${label}: message names the problem (${(err as Error).message})`);
}

// ── 1–6. Credentials, persistence, association, isolation ───────────────────

test('01. session creation produces unique unpredictable credentials', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const m = openSessions(join(dir, 'state.db'), clock);
    const a = m.createSession(SESSION_ARGS);
    const b = m.createSession(SESSION_ARGS);
    ok(a.session.id !== b.session.id, 'ids differ for identical inputs');
    ok(a.credential.secret !== b.credential.secret, 'secrets differ for identical inputs');
    ok(a.session.secretHash !== b.session.secretHash, 'hashes differ');
    ok(/^[0-9a-f]{32}$/.test(a.session.id), 'id is 16 random bytes, hex');
    ok(/^[0-9a-f]{64}$/.test(a.credential.secret), 'secret is 32 random bytes, hex');
    ok(!a.session.id.includes(SENDER) && !a.session.id.includes('agent-1'), 'id is not derived from the address or agent');
    eq(a.token, `${a.session.id}.${a.credential.secret}`, 'token is id.secret');
    ok(a.credential.secret !== a.session.secretHash, 'secret is not its own hash');
    m.close();
  } finally {
    cleanup(dir);
  }
});

test('02. raw session credentials are not persisted', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const path = join(dir, 'state.db');
    const m = openSessions(path, clock);
    const { session, credential } = m.createSession(SESSION_ARGS);
    m.close();
    // Read the raw database file directly: no column may hold the secret.
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const row = db.prepare('SELECT * FROM sessions WHERE id = ?').get(session.id) as Record<string, unknown>;
      ok(row !== undefined, 'row exists');
      for (const [key, value] of Object.entries(row)) {
        ok(value !== credential.secret, `column ${key} does not hold the raw secret`);
        ok(key !== 'secret', 'no secret column');
      }
      eq(row['secret_hash'], hashSessionSecret(credential.secret), 'stored hash is SHA-256 of the secret');
      const dump = JSON.stringify(row);
      ok(!dump.includes(credential.secret), 'no serialized form contains the secret');
      const events = db.prepare('SELECT * FROM session_events WHERE session_id = ?').all(session.id) as Record<string, unknown>[];
      eq(events.length, 1, 'one create event');
      ok(!JSON.stringify(events).includes(credential.secret), 'audit event is secret-free');
    } finally {
      db.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('03. session is associated with the correct account, network, and agent', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const m = openSessions(join(dir, 'state.db'), clock);
    const { session, token } = m.createSession(SESSION_ARGS);
    const r = m.resolveSession(token);
    ok(r.ok, 'resolves');
    const s = (r as { session: typeof session }).session;
    eq(s.walletAddress, SENDER, 'wallet');
    eq(s.agentId, 'agent-1', 'agent');
    eq(s.network, CAIP2, 'network');
    eq(s.pairingId, 'pairing-1', 'pairing');
    eq(s.status, 'active', 'status');
    eq(s.createdAt, Math.floor(BASE_CLOCK / 1000), 'createdAt from server clock');
    eq(s.expiresAt, s.createdAt + DEFAULT_SESSION_TTL_SECONDS, 'expiresAt = createdAt + default TTL');
    eq(s.revokedAt, null, 'not revoked');
    m.close();
  } finally {
    cleanup(dir);
  }
});

test('04. two independent sessions coexist', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const m = openSessions(join(dir, 'state.db'), clock);
    const a = m.createSession({ ...SESSION_ARGS, pairingId: 'pairing-a' });
    const b = m.createSession({ ...SESSION_ARGS, pairingId: 'pairing-b' });
    const ra = m.resolveSession(a.token);
    const rb = m.resolveSession(b.token);
    ok(ra.ok && rb.ok, 'both resolve');
    eq((ra as any).session.pairingId, 'pairing-a', 'A is A');
    eq((rb as any).session.pairingId, 'pairing-b', 'B is B');
    eq(m.listSessions().length, 2, 'two records');
    m.close();
  } finally {
    cleanup(dir);
  }
});

test('05. cross-session account or agent access is rejected', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const m = openSessions(join(dir, 'state.db'), clock);
    const a = m.createSession({ ...SESSION_ARGS, agentId: 'agent-1' });
    const b = m.createSession({ ...SESSION_ARGS, agentId: 'agent-2' });
    // A's token resolves to A's context, never B's.
    const ra = m.resolveSession(a.token);
    ok(ra.ok, 'A resolves');
    eq((ra as any).session.agentId, 'agent-1', 'A is agent-1, not agent-2');
    // A credential cannot be transplanted onto B's id (or vice versa).
    deepEq(m.resolveSession(`${b.session.id}.${a.credential.secret}`), { ok: false, reason: 'unknown_session' }, "A's secret on B's id fails");
    deepEq(m.resolveSession(`${a.session.id}.${b.credential.secret}`), { ok: false, reason: 'unknown_session' }, "B's secret on A's id fails");
    // Revoking A leaves B usable (isolation at the revocation boundary too).
    ok(m.revokeSession(a.session.id), 'revoke A');
    deepEq(m.resolveSession(a.token), { ok: false, reason: 'session_revoked' }, 'A revoked');
    ok(m.resolveSession(b.token).ok, 'B still valid');
    m.close();
  } finally {
    cleanup(dir);
  }
});

test('06. unknown session is rejected', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const m = openSessions(join(dir, 'state.db'), clock);
    const randomId = randomBytes(16).toString('hex');
    const randomSecret = randomBytes(32).toString('hex');
    deepEq(m.resolveSession(`${randomId}.${randomSecret}`), { ok: false, reason: 'unknown_session' }, 'well-formed but random token');
    deepEq(m.resolveSession('garbage'), { ok: false, reason: 'malformed_token' }, 'garbage');
    deepEq(m.resolveSession(''), { ok: false, reason: 'malformed_token' }, 'empty');
    deepEq(m.resolveSession(null), { ok: false, reason: 'malformed_token' }, 'null');
    deepEq(m.resolveSession(`${randomId}.nothex`), { ok: false, reason: 'malformed_token' }, 'non-hex secret');
    deepEq(m.resolveSession('short.abc'), { ok: false, reason: 'malformed_token' }, 'short id');
    ok(parseSessionToken('a.b.c') === null, 'three parts is malformed');
    m.close();
  } finally {
    cleanup(dir);
  }
});

// ── 7–9. Expiration and TTL ─────────────────────────────────────────────────

test('07. expired session is rejected', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const m = openSessions(join(dir, 'state.db'), clock, 60);
    const { token, session } = m.createSession(SESSION_ARGS);
    ok(m.resolveSession(token).ok, 'valid before expiry');
    clock.now += 61_000;
    deepEq(m.resolveSession(token), { ok: false, reason: 'session_expired' }, 'expired after TTL');
    eq(m.getSession(session.id)?.status, 'expired', 'record lazily marked expired');
    m.close();
  } finally {
    cleanup(dir);
  }
});

test('08. expiration is enforced using server time', () => {
  const dir = tmpDir();
  try {
    const path = join(dir, 'state.db');
    const clock = { now: BASE_CLOCK };
    const m = openSessions(path, clock); // default TTL 3600
    const { token, session } = m.createSession(SESSION_ARGS);
    // The token carries no timestamps: it is only id.secret.
    eq(parseSessionToken(token)?.id, session.id, 'token is id.secret, nothing else');
    ok(token.split('.').length === 2, 'no expiry field in the token');
    clock.now += 3_599_000;
    ok(m.resolveSession(token).ok, 'valid 1s before expiry');
    clock.now += 1_000; // exactly expiresAt
    ok(m.resolveSession(token).ok, 'valid at expiresAt (now > expiresAt is the boundary)');
    clock.now += 1_000; // 1s past
    deepEq(m.resolveSession(token), { ok: false, reason: 'session_expired' }, 'expired 1s past');
    // The expiry decision comes from the resolving server's clock, not the
    // token: two managers on one file with different clocks disagree, until
    // the later clock observes the expiry (which then stays a fact).
    m.close();
    const fresh = openSessions(path, { now: BASE_CLOCK });
    const freshToken = fresh.createSession({ ...SESSION_ARGS, pairingId: 'pairing-2' }).token;
    const ahead = openSessions(path, { now: BASE_CLOCK + 3_601_000 });
    const behind = openSessions(path, { now: BASE_CLOCK });
    ok(behind.resolveSession(freshToken).ok, 'a server clock before expiry still sees it valid');
    deepEq(ahead.resolveSession(freshToken), { ok: false, reason: 'session_expired' }, 'a server clock past expiry rejects it');
    deepEq(behind.resolveSession(freshToken), { ok: false, reason: 'session_expired' }, 'once observed expired, it stays expired');
    fresh.close();
    ahead.close();
    behind.close();
  } finally {
    cleanup(dir);
  }
});

test('09. invalid TTL configuration is rejected', () => {
  const dir = tmpDir();
  try {
    const path = join(dir, 'state.db');
    for (const bad of [0, -1, 59, 604801, 3600.5, NaN]) {
      throwsWith(() => new SessionManager({ ttlSeconds: bad, backend: new SqliteSessionBackend(path) }), 'invalid session TTL', `ttl ${String(bad)}`);
    }
    throwsWith(() => new SessionManager({ ttlSeconds: '3600' as unknown as number }), 'invalid session TTL', 'ttl as a string');
    for (const good of [60, 3600, 604800]) {
      const m = new SessionManager({ ttlSeconds: good });
      eq(m.getTtlSeconds(), good, `ttl ${good} accepted`);
      m.close();
    }
    // A per-call TTL is validated the same way, and creates nothing.
    const clock = { now: BASE_CLOCK };
    const m = openSessions(path, clock);
    throwsWith(() => m.createSession({ ...SESSION_ARGS, ttlSeconds: 0 }), 'invalid session TTL', 'per-call ttl 0');
    eq(m.listSessions().length, 0, 'no session created by the rejected call');
    m.close();
  } finally {
    cleanup(dir);
  }
});

// ── 10–14. Revocation and restart ───────────────────────────────────────────

test('10. revocation immediately invalidates a session', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const m = openSessions(join(dir, 'state.db'), clock);
    const { token, session } = m.createSession(SESSION_ARGS);
    ok(m.resolveSession(token).ok, 'valid before revoke');
    ok(m.revokeSession(session.id), 'revoke returns true');
    deepEq(m.resolveSession(token), { ok: false, reason: 'session_revoked' }, 'immediately invalid');
    ok(!m.revokeSession(session.id), 'second revoke returns false (already revoked)');
    const stored = m.getSession(session.id);
    eq(stored?.status, 'revoked', 'stored as revoked');
    eq(stored?.revokedAt, Math.floor(BASE_CLOCK / 1000), 'revokedAt from server clock');
    ok(!m.revokeSession('0'.repeat(32)), 'revoking an unknown id returns false');
    m.close();
  } finally {
    cleanup(dir);
  }
});

test('11. revocation survives process restart', () => {
  const dir = tmpDir();
  try {
    const path = join(dir, 'state.db');
    const clock = { now: BASE_CLOCK };
    const m1 = openSessions(path, clock);
    const { token, session } = m1.createSession(SESSION_ARGS);
    ok(m1.revokeSession(session.id), 'revoked');
    m1.close();
    // Reopen, as after a process restart.
    const m2 = openSessions(path, clock);
    deepEq(m2.resolveSession(token), { ok: false, reason: 'session_revoked' }, 'still revoked after reopen');
    eq(m2.getSession(session.id)?.status, 'revoked', 'record persists as revoked');
    ok(m2.getSession(session.id)?.revokedAt !== null, 'revokedAt persists');
    ok(m2.events(session.id).some((e) => e.action === 'revoked'), 'revocation event persisted');
    m2.close();
  } finally {
    cleanup(dir);
  }
});

test('12. revoking one session does not affect another', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const m = openSessions(join(dir, 'state.db'), clock);
    const a = m.createSession({ ...SESSION_ARGS, pairingId: 'pairing-a' });
    const b = m.createSession({ ...SESSION_ARGS, pairingId: 'pairing-b' });
    ok(m.revokeSession(a.session.id), 'revoke A');
    deepEq(m.resolveSession(a.token), { ok: false, reason: 'session_revoked' }, 'A revoked');
    ok(m.resolveSession(b.token).ok, 'B still valid');
    const listed = m.listSessions();
    eq(listed.find((s) => s.id === a.session.id)?.status, 'revoked', 'A listed as revoked');
    eq(listed.find((s) => s.id === b.session.id)?.status, 'active', 'B listed as active');
    m.close();
  } finally {
    cleanup(dir);
  }
});

test('13. restart restores valid sessions only', () => {
  const dir = tmpDir();
  try {
    const path = join(dir, 'state.db');
    const clock = { now: BASE_CLOCK };
    const m1 = openSessions(path, clock);
    const valid = m1.createSession({ ...SESSION_ARGS, pairingId: 'pairing-valid' });
    const revoked = m1.createSession({ ...SESSION_ARGS, pairingId: 'pairing-revoked' });
    const expired = m1.createSession({ ...SESSION_ARGS, pairingId: 'pairing-expired', ttlSeconds: 60 });
    ok(m1.revokeSession(revoked.session.id), 'revoke one');
    clock.now += 61_000; // the third session is now expired, still stored 'active'
    eq(m1.getSession(expired.session.id)?.status, 'active', 'expired record still stored active before any resolve');
    m1.close();
    const m2 = openSessions(path, clock);
    ok(m2.resolveSession(valid.token).ok, 'valid session restored');
    deepEq(m2.resolveSession(revoked.token), { ok: false, reason: 'session_revoked' }, 'revoked session not restored as valid');
    deepEq(m2.resolveSession(expired.token), { ok: false, reason: 'session_expired' }, 'expired session not restored as valid');
    eq(m2.getSession(expired.session.id)?.status, 'expired', 'expired record marked on resolve');
    m2.close();
  } finally {
    cleanup(dir);
  }
});

test('14. expired sessions are not restored as valid', () => {
  const dir = tmpDir();
  try {
    const path = join(dir, 'state.db');
    const clock = { now: BASE_CLOCK };
    const m1 = openSessions(path, clock);
    const { token, session } = m1.createSession({ ...SESSION_ARGS, ttlSeconds: 60 });
    clock.now += 61_000;
    m1.close(); // restart without any resolve in between
    const m2 = openSessions(path, clock);
    deepEq(m2.resolveSession(token), { ok: false, reason: 'session_expired' }, 'expired after restart');
    ok(m2.getSession(session.id) !== undefined, 'the record itself is retained for audit');
    m2.close();
  } finally {
    cleanup(dir);
  }
});

// ── 15. Migration preserves existing data ───────────────────────────────────

test('15. existing pairing and permission records remain intact after schema migration', () => {
  const dir = tmpDir();
  try {
    // Build a genuine v1 file: v1 schema, version marker 1, seeded rows.
    const path = join(dir, STATE_DB_FILE);
    const nowSec = Math.floor(Date.now() / 1000);
    const today = new Date().toISOString().slice(0, 10);
    const v1 = new DatabaseSync(path);
    v1.exec(MIGRATION_V1);
    v1.exec('PRAGMA user_version = 1');
    v1.prepare(
      `INSERT INTO pairings (id, agent_id, wallet_address, network, state, challenge_id, created_at, verified_at, paired_at, revoked_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run('pairing-1', 'agent-1', SENDER, CAIP2, 'paired', 'challenge-1', nowSec - 100, nowSec - 90, nowSec - 80, null);
    v1.prepare(
      `INSERT INTO permissions (wallet_address, agent_id, network, pairing_id, enabled, paused, revoked,
        per_tx_micro_ccd, daily_micro_ccd, period_micro_ccd, period_seconds, recipient_allowlist, policy,
        created_at, updated_at, period_start, period_spent_micro_ccd)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      SENDER, 'agent-1', CAIP2, 'pairing-1', 1, 0, 0,
      '1000', '1000', '10000', 86400, JSON.stringify([SENDER]), 'bounded_auto',
      nowSec - 100, nowSec - 100, nowSec - 100, '600',
    );
    v1.prepare(
      `INSERT INTO reservations (id, wallet_address, agent_id, network, amount_micro_ccd, created_at, status)
       VALUES (?,?,?,?,?,?,?)`,
    ).run('reservation-1', SENDER, 'agent-1', CAIP2, '300', nowSec - 50, 'pending');
    v1.prepare(
      `INSERT INTO approvals (id, wallet_address, agent_id, network, recipient, amount_micro_ccd, context, created_at, expires_at, status, token, param_hash)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run('approval-1', SENDER, 'agent-1', CAIP2, SENDER, '500', 'migration-test', nowSec - 50, nowSec + 300, 'pending', null, 'hash-1');
    v1.prepare(
      `INSERT INTO daily_spent (wallet_address, agent_id, network, day_key, amount_micro_ccd) VALUES (?,?,?,?,?)`,
    ).run(SENDER, 'agent-1', CAIP2, today, '600');
    v1.close();

    // Open through the factory: the v2 migration runs, nothing is reset.
    const s = createPersistentStores(dir);
    try {
      const version = new DatabaseSync(path, { readOnly: true });
      try {
        eq((version.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 2, 'schema now v2');
        eq((version.prepare('SELECT COUNT(*) AS n FROM pairings').get() as { n: number }).n, 1, 'pairing row count');
        eq((version.prepare('SELECT COUNT(*) AS n FROM permissions').get() as { n: number }).n, 1, 'permission row count');
        eq((version.prepare('SELECT COUNT(*) AS n FROM reservations').get() as { n: number }).n, 1, 'reservation row count');
        eq((version.prepare('SELECT COUNT(*) AS n FROM approvals').get() as { n: number }).n, 1, 'approval row count');
        eq((version.prepare('SELECT COUNT(*) AS n FROM daily_spent').get() as { n: number }).n, 1, 'daily_spent row count');
      } finally {
        version.close();
      }
      const pairing = s.store.getPairing('pairing-1');
      eq(pairing?.state, 'paired', 'pairing intact');
      eq(pairing?.walletAddress, SENDER, 'pairing wallet intact');
      const perm = s.permissions.getPermission(SENDER, 'agent-1', CAIP2);
      eq(perm?.policy, 'bounded_auto', 'permission policy intact');
      eq(perm?.limits.perTxMicroCcd, 1000n, 'perTx intact');
      eq(perm?.limits.dailyMicroCcd, 1000n, 'daily intact');
      eq(perm?.periodSpent, 600n, 'period spent intact');
      eq(s.permissions.getApproval('approval-1')?.status, 'pending', 'approval intact');
      // The seeded daily spend (600) still counts: 600 + 500 exceeds the 1000 daily limit.
      const denied = s.permissions.checkAndReserve({
        walletAddress: SENDER,
        agentId: 'agent-1',
        network: CAIP2,
        recipient: SENDER,
        amountMicroCcd: '500',
      });
      deepEq(denied, { ok: false, reason: 'daily_limit_exceeded' }, 'seeded daily accounting survives migration');
      // And the new sessions tables work on the migrated file.
      const created = s.sessions.createSession(SESSION_ARGS);
      ok(s.sessions.resolveSession(created.token).ok, 'session works on the migrated database');
    } finally {
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── 16–18. Authorization boundaries ─────────────────────────────────────────

test('16. session authentication alone cannot authorize a payment', () => {
  const dir = tmpDir();
  try {
    const s = createPersistentStores(dir);
    try {
      const created = s.sessions.createSession(SESSION_ARGS);
      ok(s.sessions.resolveSession(created.token).ok, 'session is valid');
      // Creating a session creates no permission.
      eq(s.permissions.getPermission(SENDER, 'agent-1', CAIP2), undefined, 'no permission row appears');
      const db = new DatabaseSync(s.stateDbPath, { readOnly: true });
      try {
        eq((db.prepare('SELECT COUNT(*) AS n FROM permissions').get() as { n: number }).n, 0, 'permissions table empty');
      } finally {
        db.close();
      }
      // The payment path refuses without a grant.
      deepEq(
        s.permissions.checkAndReserve({
          walletAddress: SENDER,
          agentId: 'agent-1',
          network: CAIP2,
          recipient: SENDER,
          amountMicroCcd: '100',
        }),
        { ok: false, reason: 'no_permission' },
        'reserve denied without a grant',
      );
      deepEq(
        s.permissions.isPaymentAllowed({
          walletAddress: SENDER,
          agentId: 'agent-1',
          network: CAIP2,
          recipient: SENDER,
          amountMicroCcd: '100',
        }),
        { ok: false, reason: 'no_permission' },
        'payment not allowed without a grant',
      );
      // The session record carries no payment or authorization fields.
      const resolved = s.sessions.resolveSession(created.token);
      ok(resolved.ok, 'session still resolves');
      ok(!('permission' in (resolved as any).session) && !('authorized' in (resolved as any).session), 'no payment fields on the session');
    } finally {
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('17. session authentication cannot bypass PermissionManager', async () => {
  const dir = tmpDir();
  try {
    const s = createPersistentStores(dir);
    try {
      const created = s.sessions.createSession(SESSION_ARGS);
      const { result } = await grant(s);
      ok(result.ok, 'grant ok');
      // Over the per-transaction limit: denied, session or not.
      deepEq(
        s.permissions.checkAndReserve({
          walletAddress: SENDER,
          agentId: 'agent-1',
          network: CAIP2,
          recipient: SENDER,
          amountMicroCcd: '1500',
        }),
        { ok: false, reason: 'per_tx_limit_exceeded' },
        'over-limit reserve denied with a valid session',
      );
      // Revoke the permission: the session stays valid, the payment path closes.
      ok(s.permissions.revokePermission(SENDER, 'agent-1', CAIP2), 'permission revoked');
      deepEq(
        s.permissions.checkAndReserve({
          walletAddress: SENDER,
          agentId: 'agent-1',
          network: CAIP2,
          recipient: SENDER,
          amountMicroCcd: '100',
        }),
        { ok: false, reason: 'permission_revoked' },
        'reserve denied after permission revocation',
      );
      ok(s.sessions.resolveSession(created.token).ok, 'session is independent of the permission');
    } finally {
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('18. session authentication cannot bypass TRUSTED identity checks', async () => {
  const dir = tmpDir();
  try {
    const s = createPersistentStores(dir);
    try {
      const session = s.sessions.createSession(SESSION_ARGS);
      ok(s.sessions.resolveSession(session.token).ok, 'session for agent-1 is valid');
      // Pair agent-2 while the identity verifier says it is NOT trusted.
      const { signer, accountInfo } = makeTestKey();
      const challenge = s.store.issueChallenge('agent-2', CAIP2);
      const signature = await signMessage(AccountAddress.fromBase58(SENDER), challenge.message, signer as never);
      const r = await s.store.verifyAndPair({
        agentId: 'agent-2',
        walletAddress: SENDER,
        challengeId: challenge.id,
        signature,
        accountInfo: accountInfo as never,
        network: CAIP2,
        verifyAgentIdentity: async () => ({ trusted: false, verdict: 'REJECTED' as const }),
      });
      deepEq(r, { ok: false, reason: 'agent_rejected' }, 'untrusted agent cannot pair, session or not');
      ok(s.sessions.resolveSession(session.token).ok, 'agent-1 session unaffected');
    } finally {
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── 19. Concurrency ─────────────────────────────────────────────────────────

test('19. concurrent session creation/revocation does not produce inconsistent state', async () => {
  const dir = tmpDir();
  try {
    const path = join(dir, 'state.db');
    const clock = { now: BASE_CLOCK };
    const m1 = openSessions(path, clock);
    const m2 = openSessions(path, clock);
    // 20 concurrent creates across two connections on one file.
    const created = await Promise.all(
      Array.from({ length: 20 }, async (_, i) => {
        await Promise.resolve();
        return (i % 2 === 0 ? m1 : m2).createSession({ ...SESSION_ARGS, pairingId: `pairing-${i}` });
      }),
    );
    eq(new Set(created.map((c) => c.session.id)).size, 20, 'all ids unique');
    eq(new Set(created.map((c) => c.credential.secret)).size, 20, 'all secrets unique');
    for (const c of created) ok(m1.resolveSession(c.token).ok, 'every created session resolves');
    // Two managers revoke the same session at once: exactly one wins.
    const target = created[0] as (typeof created)[number];
    const winners = await Promise.all([
      (async () => {
        await Promise.resolve();
        return m1.revokeSession(target.session.id);
      })(),
      (async () => {
        await Promise.resolve();
        return m2.revokeSession(target.session.id);
      })(),
    ]);
    eq(winners.filter(Boolean).length, 1, 'exactly one revocation wins');
    deepEq(m1.resolveSession(target.token), { ok: false, reason: 'session_revoked' }, 'target ends revoked');
    // 10 more creates and 5 revokes, concurrently.
    const more = await Promise.all([
      ...Array.from({ length: 10 }, async (_, i) => {
        await Promise.resolve();
        return (i % 2 === 0 ? m1 : m2).createSession({ ...SESSION_ARGS, pairingId: `pairing-more-${i}` });
      }),
      ...created.slice(1, 6).map(async (c) => {
        await Promise.resolve();
        return m2.revokeSession(c.session.id);
      }),
    ]);
    eq(more.length, 15, 'all concurrent operations completed');
    const all = m1.listSessions();
    eq(all.length, 30, '30 sessions total, none lost');
    eq(all.filter((x) => x.status === 'revoked').length, 6, '6 revoked');
    eq(all.filter((x) => x.status === 'active').length, 24, '24 active');
    const secretById = new Map<string, string>();
    for (const c of created) secretById.set(c.session.id, c.credential.secret);
    for (const c of more) {
      if (typeof c === 'object' && c !== null && 'session' in c) {
        secretById.set((c as { session: { id: string }; credential: { secret: string } }).session.id, (c as { credential: { secret: string } }).credential.secret);
      }
    }
    for (const x of all.filter((y) => y.status === 'active')) {
      const secret = secretById.get(x.id);
      ok(secret !== undefined, `secret known for ${x.id}`);
      ok(m2.resolveSession(`${x.id}.${secret}`).ok, 'every active session resolves');
    }
    m1.close();
    m2.close();
  } finally {
    cleanup(dir);
  }
});

// ── 20. Migration failure stays fail-closed ──────────────────────────────────

test('20. database initialization or migration failure remains fail-closed', async () => {
  // (a) A database whose schema is NEWER than this code supports.
  const dirA = tmpDir();
  try {
    const path = join(dirA, STATE_DB_FILE);
    const db = new DatabaseSync(path);
    db.exec('PRAGMA user_version = 99');
    db.close();
    throwsWith(() => createPersistentStores(dirA), 'newer than supported', 'v99 database refused');
  } finally {
    cleanup(dirA);
  }

  // (b) A corrupt database file.
  const dirB = tmpDir();
  try {
    writeFileSync(join(dirB, STATE_DB_FILE), Buffer.from('this is not a sqlite database at all, just garbage bytes'));
    throwsWith(() => createPersistentStores(dirB), 'database', 'corrupt database refused');
  } finally {
    cleanup(dirB);
  }

  // (c) An invalid session TTL fails the factory (the launcher's startup path).
  const dirC = tmpDir();
  try {
    throwsWith(() => createPersistentStores(dirC, { sessionTtlSeconds: 0 }), 'invalid session TTL', 'ttl 0 refused');
    throwsWith(() => createPersistentStores(dirC, { sessionTtlSeconds: 604801 }), 'invalid session TTL', 'ttl above max refused');
  } finally {
    cleanup(dirC);
  }

  // (d) The real launcher binary fails startup on an invalid TTL env value.
  const dirD = tmpDir();
  try {
    const port = 46000 + Math.floor(Math.random() * 1000);
    const walletDb = join(dirD, 'wallets.db');
    const env = {
      ...process.env,
      AGENTTRUST_STATE_DB: join(dirD, 'pairing-permissions.db'),
      AGENTTRUST_WALLET_DB: walletDb,
      AGENTTRUST_PAIRING_PORT: String(port),
      AGENTTRUST_X402_MOCK_CHAIN: '1',
      [SESSION_TTL_ENV]: '0',
      AGENTTRUST_OWNER_PRIMARY_ACCOUNT: '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf',
    };
    const child: ChildProcess = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/pairing-server.mts'], {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr?.on('data', (d) => {
      stderr += d.toString();
    });
    const code = await new Promise<number | null>((resolveExit) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolveExit(null);
      }, 30_000);
      child.on('exit', (c) => {
        clearTimeout(timer);
        resolveExit(c);
      });
    });
    eq(code, 1, 'launcher exits 1 on an invalid session TTL');
    ok(stderr.includes('pairing server failed to start'), 'startup failure logged');
    ok(stderr.includes('invalid session TTL'), 'TTL error named');
    ok(!stdout.includes('AgentTrust pairing server on http'), 'never starts listening');
    ok(!existsSync(walletDb), 'no wallet database created');
  } finally {
    cleanup(dirD);
  }
});

// ── Handler + launcher integration ──────────────────────────────────────────

test('21. a successful pair issues a session credential over HTTP', async () => {
  const dir = tmpDir();
  try {
    const s = createPersistentStores(dir);
    const { signer, accountInfo } = makeTestKey();
    const h = await startServer(handlerDeps(s, accountInfo));
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      ok(pair.json.session, 'session issued in the pair response');
      ok(/^[0-9a-f]{32}$/.test(pair.json.session.id), 'session id format');
      ok(/^[0-9a-f]{64}$/.test(pair.json.session.secret), 'session secret format');
      ok(typeof pair.json.session.expiresAt === 'number', 'expiresAt present');
      const token = `${pair.json.session.id}.${pair.json.session.secret}`;
      const resolved = s.sessions.resolveSession(token);
      ok(resolved.ok, 'issued session resolves');
      eq((resolved as any).session.walletAddress, SENDER, 'bound to the wallet');
      eq((resolved as any).session.agentId, 'agent-1', 'bound to the agent');
      eq((resolved as any).session.pairingId, pair.json.pairing.id, 'bound to the pairing');
      // The pairing record itself carries no session secret.
      ok(!JSON.stringify(pair.json.pairing).includes(pair.json.session.secret), 'pairing record is secret-free');
      const db = new DatabaseSync(s.stateDbPath, { readOnly: true });
      try {
        eq((db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n, 1, 'one session row');
      } finally {
        db.close();
      }
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('22. unlink revokes the sessions bound to the pairing', async () => {
  const dir = tmpDir();
  try {
    const s = createPersistentStores(dir);
    const { signer, accountInfo } = makeTestKey();
    const h = await startServer(handlerDeps(s, accountInfo));
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const token = `${pair.json.session.id}.${pair.json.session.secret}`;
      ok(s.sessions.resolveSession(token).ok, 'session valid before unlink');
      const unlink = await api(h.port, '/api/unlink', { pairingId: pair.json.pairing.id });
      eq(unlink.status, 200, 'unlink ok');
      deepEq(s.sessions.resolveSession(token), { ok: false, reason: 'session_revoked' }, 'session revoked by unlink');
      eq(s.sessions.getSession(pair.json.session.id)?.status, 'revoked', 'stored as revoked');
      ok(s.sessions.resolveSession(token).ok === false, 'revoked session stays revoked');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('23. disconnect revokes the sessions for the wallet', async () => {
  const dir = tmpDir();
  try {
    const s = createPersistentStores(dir);
    const { signer, accountInfo } = makeTestKey();
    const h = await startServer(handlerDeps(s, accountInfo));
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const token = `${pair.json.session.id}.${pair.json.session.secret}`;
      const { result } = await grant(s);
      ok(result.ok, 'grant ok');
      const bad = await api(h.port, '/api/disconnect', { walletAddress: 'not-an-address' });
      eq(bad.status, 400, 'malformed walletAddress rejected');
      ok(s.sessions.resolveSession(token).ok, 'session survives a rejected disconnect');
      const disc = await api(h.port, '/api/disconnect', { walletAddress: SENDER });
      eq(disc.status, 200, 'disconnect ok');
      deepEq(s.sessions.resolveSession(token), { ok: false, reason: 'session_revoked' }, 'session revoked by disconnect');
      eq(s.permissions.getPermission(SENDER, 'agent-1', CAIP2)?.revoked, true, 'permission invalidated too');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('24. the launcher factory constructs the session manager on the shared file', () => {
  const dir = tmpDir();
  try {
    const s = createPersistentStores(dir);
    try {
      eq(s.sessionTtlSeconds, DEFAULT_SESSION_TTL_SECONDS, 'default TTL 3600');
      const created = s.sessions.createSession(SESSION_ARGS);
      ok(s.sessions.resolveSession(created.token).ok, 'factory session resolves');
      // All three stores share one file: pairing + permission + session rows.
      const db = new DatabaseSync(s.stateDbPath, { readOnly: true });
      try {
        const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('pairings','permissions','sessions')").all() as { name: string }[]).map((r) => r.name);
        deepEq(tables.sort(), ['pairings', 'permissions', 'sessions'], 'all three tables in one file');
        eq((db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n, 1, 'session row in the shared file');
      } finally {
        db.close();
      }
    } finally {
      s.close();
    }
    const s2 = createPersistentStores(dir, { sessionTtlSeconds: 600 });
    try {
      eq(s2.sessionTtlSeconds, 600, 'configured TTL honoured');
      const created = s2.sessions.createSession(SESSION_ARGS);
      eq(created.session.expiresAt - created.session.createdAt, 600, 'session TTL honoured');
    } finally {
      s2.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── 25–36. Atomic session replacement on reconnect ────────────────────────
// One (wallet, agent, network, pairing) tuple has at most one valid session.
// A reconnect (createSession with supersede: true) revokes every still-valid
// session for the tuple in the SAME transaction that creates the new one.

/** Sessions for one tuple that are still valid (active and unexpired). */
function validSessionsForTuple(m: SessionManager, args: typeof SESSION_ARGS): SessionRecord[] {
  const nowSec = Math.floor(m.nowSeconds());
  return m
    .listSessions({
      walletAddress: args.walletAddress,
      agentId: args.agentId,
      network: args.network,
      pairingId: args.pairingId,
    })
    .filter((s) => s.status === 'active' && s.expiresAt > nowSec);
}

/** A backend that delegates to a real backend but throws on putSession when armed. */
class FailOnPutBackend implements SessionBackend {
  private armed = false;
  constructor(private readonly inner: SessionBackend) {}
  arm(): void {
    this.armed = true;
  }
  disarm(): void {
    this.armed = false;
  }
  transact<T>(fn: () => T): T {
    return this.inner.transact(fn);
  }
  getSession(id: string) {
    return this.inner.getSession(id);
  }
  listSessions(filters?: { walletAddress?: string; agentId?: string; network?: string; pairingId?: string }) {
    return this.inner.listSessions(filters);
  }
  putSession(record: SessionRecord): void {
    if (this.armed) throw new Error('simulated session creation failure');
    this.inner.putSession(record);
  }
  revokeSession(id: string, nowSec: number): boolean {
    return this.inner.revokeSession(id, nowSec);
  }
  revokeSessionsForWallet(walletAddress: string, opts: { agentId?: string; network?: string; nowSec: number }): number {
    return this.inner.revokeSessionsForWallet(walletAddress, opts);
  }
  revokeSessionsForPairing(pairingId: string, nowSec: number): number {
    return this.inner.revokeSessionsForPairing(pairingId, nowSec);
  }
  markExpired(id: string, nowSec: number): boolean {
    return this.inner.markExpired(id, nowSec);
  }
  logEvent(event: SessionEvent): void {
    this.inner.logEvent(event);
  }
  events(sessionId?: string): SessionEvent[] {
    return this.inner.events(sessionId);
  }
  close(): void {
    this.inner.close();
  }
}

test('25. a first reconnect creates a session', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const m = openSessions(join(dir, 'state.db'), clock);
    const { session, token } = m.createSession({ ...SESSION_ARGS, supersede: true });
    eq(session.status, 'active', 'active');
    ok(m.resolveSession(token).ok, 'the new credential resolves');
    eq(validSessionsForTuple(m, SESSION_ARGS).length, 1, 'exactly one valid session for the tuple');
    m.close();
  } finally {
    cleanup(dir);
  }
});

test('26. a second reconnect revokes the first session and creates a new one', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const m = openSessions(join(dir, 'state.db'), clock);
    const first = m.createSession({ ...SESSION_ARGS, supersede: true });
    const second = m.createSession({ ...SESSION_ARGS, supersede: true });
    ok(second.session.id !== first.session.id, 'new session id');
    ok(second.credential.secret !== first.credential.secret, 'new secret');
    eq(m.getSession(first.session.id)?.status, 'revoked', 'first session revoked');
    ok(m.getSession(first.session.id)?.revokedAt !== null, 'first session has a revoked_at');
    eq(m.getSession(second.session.id)?.status, 'active', 'second session active');
    eq(validSessionsForTuple(m, SESSION_ARGS).length, 1, 'exactly one valid session for the tuple');
    m.close();
  } finally {
    cleanup(dir);
  }
});

test('27. the first session credential no longer authenticates (real credential, 401 session_revoked)', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const m = openSessions(join(dir, 'state.db'), clock);
    const first = m.createSession({ ...SESSION_ARGS, supersede: true });
    const second = m.createSession({ ...SESSION_ARGS, supersede: true });
    // The REAL first credential (not a fake token) must fail as revoked.
    deepEq(m.resolveSession(first.token), { ok: false, reason: 'session_revoked' }, 'first credential → session_revoked');
    // The second credential still works.
    const r2 = m.resolveSession(second.token);
    ok(r2.ok, 'second credential still valid');
    eq((r2 as { session: SessionRecord }).session.id, second.session.id, 'second resolves to itself');
    m.close();
  } finally {
    cleanup(dir);
  }
});

test('28. a third reconnect replaces the second session', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const m = openSessions(join(dir, 'state.db'), clock);
    const first = m.createSession({ ...SESSION_ARGS, supersede: true });
    const second = m.createSession({ ...SESSION_ARGS, supersede: true });
    const third = m.createSession({ ...SESSION_ARGS, supersede: true });
    eq(m.getSession(first.session.id)?.status, 'revoked', 'first still revoked');
    eq(m.getSession(second.session.id)?.status, 'revoked', 'second now revoked');
    eq(m.getSession(third.session.id)?.status, 'active', 'third active');
    deepEq(m.resolveSession(second.token), { ok: false, reason: 'session_revoked' }, 'second credential → session_revoked');
    ok(m.resolveSession(third.token).ok, 'third credential valid');
    eq(validSessionsForTuple(m, SESSION_ARGS).length, 1, 'exactly one valid session for the tuple');
    m.close();
  } finally {
    cleanup(dir);
  }
});

test('29. disconnect revokes the latest session', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const m = openSessions(join(dir, 'state.db'), clock);
    m.createSession({ ...SESSION_ARGS, supersede: true });
    const latest = m.createSession({ ...SESSION_ARGS, supersede: true });
    ok(m.revokeSession(latest.session.id), 'disconnect revokes the latest');
    deepEq(m.resolveSession(latest.token), { ok: false, reason: 'session_revoked' }, 'latest credential → session_revoked');
    eq(validSessionsForTuple(m, SESSION_ARGS).length, 0, 'no valid session left for the tuple');
    m.close();
  } finally {
    cleanup(dir);
  }
});

test('30. a supersede never revokes another wallet, agent, network, or pairing', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const m = openSessions(join(dir, 'state.db'), clock);
    const otherWallet = m.createSession({ ...SESSION_ARGS, walletAddress: '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK' });
    const otherAgent = m.createSession({ ...SESSION_ARGS, agentId: 'agent-2' });
    const otherNetwork = m.createSession({ ...SESSION_ARGS, network: 'ccd:11111111111111111111111111111111' });
    const otherPairing = m.createSession({ ...SESSION_ARGS, pairingId: 'pairing-2' });
    // Reconnect the target tuple twice; only its own predecessor is superseded.
    m.createSession({ ...SESSION_ARGS, supersede: true });
    m.createSession({ ...SESSION_ARGS, supersede: true });
    for (const [label, s] of [
      ['other wallet', otherWallet],
      ['other agent', otherAgent],
      ['other network', otherNetwork],
      ['other pairing', otherPairing],
    ] as const) {
      eq(m.getSession(s.session.id)?.status, 'active', `${label} session untouched`);
      ok(m.resolveSession(s.token).ok, `${label} credential still valid`);
      eq(m.events(s.session.id).filter((e) => e.action === 'revoked').length, 0, `${label} has no revoke event`);
    }
    m.close();
  } finally {
    cleanup(dir);
  }
});

test('31. a failed new session rolls the supersede revocation back', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const path = join(dir, 'state.db');
    const failing = new FailOnPutBackend(new SqliteSessionBackend(path));
    const m = new SessionManager({ now: () => clock.now, backend: failing });
    const first = m.createSession({ ...SESSION_ARGS, supersede: true });
    ok(m.resolveSession(first.token).ok, 'first session valid before the failed reconnect');
    failing.arm();
    let threw = false;
    try {
      m.createSession({ ...SESSION_ARGS, supersede: true });
    } catch (e) {
      threw = true;
      ok((e as Error).message.includes('simulated session creation failure'), 'the creation failure surfaces');
    }
    ok(threw, 'the failed reconnect throws');
    failing.disarm();
    // The rollback: the first session is still active, with no revoke event,
    // and no replacement session was created.
    eq(m.getSession(first.session.id)?.status, 'active', 'first session still active after rollback');
    eq(m.getSession(first.session.id)?.revokedAt, null, 'no revoked_at after rollback');
    ok(m.resolveSession(first.token).ok, 'first credential still authenticates after rollback');
    eq(m.events(first.session.id).filter((e) => e.action === 'revoked').length, 0, 'no revoke event after rollback');
    eq(validSessionsForTuple(m, SESSION_ARGS).length, 1, 'exactly one valid session (the original)');
    // And a retry after the failure works.
    const retry = m.createSession({ ...SESSION_ARGS, supersede: true });
    ok(m.resolveSession(retry.token).ok, 'retry creates a valid session');
    eq(m.getSession(first.session.id)?.status, 'revoked', 'the retry then supersedes the first');
    m.close();
  } finally {
    cleanup(dir);
  }
});

test('32. two concurrent reconnects leave exactly one valid session for the tuple', async () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const path = join(dir, 'state.db');
    // Two manager instances on the same file, as two concurrent server
    // processes would. BEGIN IMMEDIATE + busy_timeout serializes their
    // transactions; the second sees the first commit and supersedes it.
    const m1 = new SessionManager({ now: () => clock.now, backend: new SqliteSessionBackend(path) });
    const m2 = new SessionManager({ now: () => clock.now, backend: new SqliteSessionBackend(path) });
    try {
      const [a, b] = await Promise.all([
        (async () => m1.createSession({ ...SESSION_ARGS, supersede: true }))(),
        (async () => m2.createSession({ ...SESSION_ARGS, supersede: true }))(),
      ]);
      eq(validSessionsForTuple(m1, SESSION_ARGS).length, 1, 'exactly one valid session for the tuple');
      const valid = validSessionsForTuple(m1, SESSION_ARGS)[0]!;
      const superseded = valid.id === a.session.id ? b : a;
      eq(m1.getSession(superseded.session.id)?.status, 'revoked', 'the loser is revoked');
      deepEq(m1.resolveSession(superseded.token), { ok: false, reason: 'session_revoked' }, 'the loser credential → session_revoked');
      ok(m1.resolveSession(valid.id === a.session.id ? a.token : b.token).ok, 'the winner credential valid');
    } finally {
      m1.close();
      m2.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('33. audit events and timestamps are consistent across a replacement', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const m = openSessions(join(dir, 'state.db'), clock);
    const first = m.createSession({ ...SESSION_ARGS, supersede: true });
    clock.now += 5_000;
    const second = m.createSession({ ...SESSION_ARGS, supersede: true });
    // The superseded session: created, then revoked by the reconnect.
    const firstEvents = m.events(first.session.id);
    deepEq(
      firstEvents.map((e) => e.action),
      ['created', 'revoked'],
      'first session: created → revoked',
    );
    eq(firstEvents[1]!.detail, 'superseded_by_reconnect', 'revoke reason recorded');
    eq(firstEvents[0]!.at, Math.floor(BASE_CLOCK / 1000), 'created at t0');
    eq(firstEvents[1]!.at, Math.floor((BASE_CLOCK + 5_000) / 1000), 'revoked at t0+5s');
    ok(firstEvents[1]!.at >= firstEvents[0]!.at, 'revoked after created');
    // The new session: a single created event, at the reconnect time.
    const secondEvents = m.events(second.session.id);
    deepEq(
      secondEvents.map((e) => e.action),
      ['created'],
      'second session: created only',
    );
    eq(secondEvents[0]!.at, Math.floor((BASE_CLOCK + 5_000) / 1000), 'second created at t0+5s');
    // No credential anywhere in the audit trail.
    for (const e of [...firstEvents, ...secondEvents]) {
      ok(!JSON.stringify(e).includes(first.credential.secret), 'no secret in first events');
      ok(!JSON.stringify(e).includes(second.credential.secret), 'no secret in second events');
    }
    m.close();
  } finally {
    cleanup(dir);
  }
});

test('34. an already-expired session is not superseded; expiry semantics are unchanged', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const m = openSessions(join(dir, 'state.db'), clock);
    // A short-lived session, then the clock moves past its expiry.
    const old = m.createSession({ ...SESSION_ARGS, ttlSeconds: 60, supersede: true });
    clock.now += 61_000;
    // Reconnect: the expired session is left alone (not revoked by supersede).
    const fresh = m.createSession({ ...SESSION_ARGS, supersede: true });
    eq(m.getSession(old.session.id)?.status, 'active', 'expired session left with its stored status (not revoked)');
    eq(m.events(old.session.id).filter((e) => e.action === 'revoked').length, 0, 'no supersede revoke event for the expired session');
    ok(m.resolveSession(fresh.token).ok, 'the new session is valid');
    // Resolving the expired one still returns session_expired (existing
    // semantics) and lazily marks it expired.
    deepEq(m.resolveSession(old.token), { ok: false, reason: 'session_expired' }, 'expired credential → session_expired, not revoked');
    eq(m.getSession(old.session.id)?.status, 'expired', 'lazily marked expired on resolve');
    eq(validSessionsForTuple(m, SESSION_ARGS).length, 1, 'exactly one valid session (the new one)');
    m.close();
  } finally {
    cleanup(dir);
  }
});

test('35. without supersede the old behaviour is kept (two sessions coexist)', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const m = openSessions(join(dir, 'state.db'), clock);
    const a = m.createSession(SESSION_ARGS);
    const b = m.createSession(SESSION_ARGS);
    ok(m.resolveSession(a.token).ok, 'first still valid without supersede');
    ok(m.resolveSession(b.token).ok, 'second still valid without supersede');
    eq(validSessionsForTuple(m, SESSION_ARGS).length, 2, 'two valid sessions without supersede');
    m.close();
  } finally {
    cleanup(dir);
  }
});

test('36. listSessions can filter by pairingId', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const m = openSessions(join(dir, 'state.db'), clock);
    m.createSession({ ...SESSION_ARGS, pairingId: 'pairing-a' });
    m.createSession({ ...SESSION_ARGS, pairingId: 'pairing-b' });
    eq(m.listSessions({ pairingId: 'pairing-a' }).length, 1, 'one session for pairing-a');
    eq(m.listSessions({ pairingId: 'pairing-a' })[0]!.pairingId, 'pairing-a', 'the right pairing');
    eq(m.listSessions({ pairingId: 'pairing-b' }).length, 1, 'one session for pairing-b');
    eq(m.listSessions({ pairingId: 'pairing-none' }).length, 0, 'none for an unknown pairing');
    m.close();
  } finally {
    cleanup(dir);
  }
});

test('37. expiry boundary (L2): at now === expiresAt the session is live and superseded; one second later it is expired and left alone', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const m = openSessions(join(dir, 'state.db'), clock);
    // --- At the boundary (now === expiresAt): still live, and superseded. ---
    const first = m.createSession({ ...SESSION_ARGS, ttlSeconds: 60, supersede: true });
    const exp1 = first.session.expiresAt;
    clock.now = exp1 * 1000; // nowSec === expiresAt exactly
    ok(m.resolveSession(first.token).ok, 'at now === expiresAt the session is still live (resolveSession)');
    const second = m.createSession({ ...SESSION_ARGS, supersede: true });
    eq(m.getSession(first.session.id)?.status, 'revoked', 'the boundary session is superseded (same rule as resolveSession)');
    deepEq(m.resolveSession(first.token), { ok: false, reason: 'session_revoked' }, 'first credential → session_revoked');
    ok(m.resolveSession(second.token).ok, 'second credential valid');
    // --- One second past the boundary: expired, and not superseded. ---
    const third = m.createSession({ ...SESSION_ARGS, ttlSeconds: 60, supersede: true });
    const exp3 = third.session.expiresAt;
    clock.now = (exp3 + 1) * 1000; // nowSec === expiresAt + 1
    deepEq(m.resolveSession(third.token), { ok: false, reason: 'session_expired' }, 'one second past expiry → session_expired');
    const fourth = m.createSession({ ...SESSION_ARGS, supersede: true });
    eq(m.getSession(third.session.id)?.status, 'expired', 'the expired session is lazily marked expired, not revoked');
    eq(m.events(third.session.id).filter((e) => e.action === 'revoked').length, 0, 'no supersede revoke event for the expired session');
    ok(m.resolveSession(fourth.token).ok, 'the new session is valid');
    m.close();
  } finally {
    cleanup(dir);
  }
});

/**
 * A backend whose transact advances the test clock before running fn,
 * simulating time passing while the transaction waits for the write lock.
 * Proves createSession reads its clock inside the transaction (L3), not
 * before it: if the timestamps used the pre-transact time, createdAt would
 * be BASE_CLOCK, not BASE_CLOCK + 10s. Deterministic — no timing, no sleep.
 */
class AdvancingClockBackend implements SessionBackend {
  constructor(
    private readonly inner: SessionBackend,
    private readonly advanceMs: number,
    private readonly clock: { now: number },
  ) {}
  transact<T>(fn: () => T): T {
    this.clock.now += this.advanceMs;
    return this.inner.transact(fn);
  }
  getSession(id: string) {
    return this.inner.getSession(id);
  }
  listSessions(filters?: { walletAddress?: string; agentId?: string; network?: string; pairingId?: string }) {
    return this.inner.listSessions(filters);
  }
  putSession(record: SessionRecord): void {
    this.inner.putSession(record);
  }
  revokeSession(id: string, nowSec: number): boolean {
    return this.inner.revokeSession(id, nowSec);
  }
  revokeSessionsForWallet(walletAddress: string, opts: { agentId?: string; network?: string; nowSec: number }): number {
    return this.inner.revokeSessionsForWallet(walletAddress, opts);
  }
  revokeSessionsForPairing(pairingId: string, nowSec: number): number {
    return this.inner.revokeSessionsForPairing(pairingId, nowSec);
  }
  markExpired(id: string, nowSec: number): boolean {
    return this.inner.markExpired(id, nowSec);
  }
  logEvent(event: SessionEvent): void {
    this.inner.logEvent(event);
  }
  events(sessionId?: string): SessionEvent[] {
    return this.inner.events(sessionId);
  }
  close(): void {
    this.inner.close();
  }
}

test('38. timestamps are computed inside the transaction, after the lock (L3)', () => {
  const dir = tmpDir();
  try {
    const clock = { now: BASE_CLOCK };
    const path = join(dir, 'state.db');
    // The clock is BASE_CLOCK when createSession is called, but the
    // transaction runs 10s later (simulated lock wait). Timestamps must
    // reflect the transaction time, not the call time.
    const backend = new AdvancingClockBackend(new SqliteSessionBackend(path), 10_000, clock);
    const m = new SessionManager({ now: () => clock.now, backend });
    const { session, token } = m.createSession({ ...SESSION_ARGS, supersede: true });
    const txSec = Math.floor((BASE_CLOCK + 10_000) / 1000);
    eq(session.createdAt, txSec, 'createdAt uses the time inside the transaction');
    eq(session.expiresAt, txSec + DEFAULT_SESSION_TTL_SECONDS, 'expiresAt follows the transaction-time createdAt');
    eq(m.events(session.id)[0]!.at, txSec, 'created event uses the transaction time');
    ok(m.resolveSession(token).ok, 'the session created at the transaction time resolves');
    m.close();
  } finally {
    cleanup(dir);
  }
});

// ── Runner ──────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
const failures: string[] = [];
for (const [name, fn] of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed += 1;
    failures.push(name);
    console.log(`FAIL ${name}`);
    console.log(e instanceof Error ? e.stack ?? e.message : String(e));
  }
}
console.log(`\nsession-lifecycle: ${passed}/${passed + failed} passed, ${failed} failed`);
if (failures.length > 0) console.log(`failed: ${failures.join(', ')}`);
process.exit(failed === 0 ? 0 : 1);
