/**
 * Session authentication API (T4).
 *
 * Proves the Bearer authentication boundary in `src/pairing/server.ts`
 * (GET /api/session, POST /api/session/revoke, GET /api/session/health):
 * credentials come only from the Authorization header, identity comes only
 * from the durable T3 session record, and the session never implies payment
 * or signing authority.
 *
 * Tests use isolated temporary directories and databases only — never a
 * production database. The real-launcher test (26) runs the actual binary
 * with a temporary database and a mocked chain, so it needs no Testnet access;
 * it needs a non-root runner (the launcher's signing service refuses uid 0
 * by design) and skips otherwise.
 */

import { eq, ok } from './helpers.mjs';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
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
import { WalletSession } from '../src/pairing/walletSession.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { createPersistentStores, STATE_DB_ENV } from '../src/pairing/persistentStores.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { SqliteSessionBackend } from '../src/pairing/sessionsSqlite.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const SENDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);
const skipped: string[] = [];
const IS_ROOT = (process.getuid?.() ?? 0) === 0;
/** Test-only signing secret for the real launcher (its child signing service). */
const LAUNCHER_TEST_SECRET = randomBytes(32).toString('hex');

class TestSkipped extends Error {}
function skipIfRoot(name: string): void {
  if (IS_ROOT) {
    skipped.push(name);
    throw new TestSkipped('requires a non-root runner (uid 0 is refused by the signing service by design)');
  }
}

const BASE_CLOCK = 1_700_000_000_000;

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

function tmpDir(prefix = 'agenttrust-t4-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}
function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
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

interface ApiResult {
  status: number;
  json: any;
  cacheControl: string | null;
}

async function api(
  port: number,
  method: string,
  path: string,
  opts: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<ApiResult> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(opts.headers ?? {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json, cacheControl: res.headers.get('cache-control') };
}

const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

/** Deep equality for object/array results (`eq` in helpers.mjs is strict `!==`). */
function deepEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${label}\n  expected: ${e}\n  actual  : ${a}`);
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
  const ch = await api(port, 'POST', '/api/challenge', { body: { agentId } });
  eq(ch.status, 200, 'challenge ok');
  const sig = await signMessage(AccountAddress.fromBase58(SENDER), ch.json.message, signer as never);
  return api(port, 'POST', '/api/pair', { body: { agentId, challengeId: ch.json.challengeId, walletAddress: SENDER, signature: sig } });
}

/** Open a handler + factory on a fresh temp dir; returns everything the tests need. */
async function openHandler(dir: string): Promise<{
  s: ReturnType<typeof createPersistentStores>;
  h: ServerHandle;
  signer: ReturnType<typeof makeTestKey>['signer'];
  accountInfo: unknown;
}> {
  const s = createPersistentStores(dir);
  const { signer, accountInfo } = makeTestKey();
  const h = await startServer(handlerDeps(s, accountInfo));
  return { s, h, signer, accountInfo };
}

// ── 1–7. Authentication failures ───────────────────────────────────────────

test('01. missing Authorization header → 401', async () => {
  const dir = tmpDir();
  try {
    const { s, h } = await openHandler(dir);
    try {
      const r = await api(h.port, 'GET', '/api/session');
      eq(r.status, 401, 'status');
      deepEq(r.json, { ok: false, error: 'missing_authorization' }, 'error');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('02. wrong authorization scheme → 401', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const token = `${pair.json.session.id}.${pair.json.session.secret}`;
      for (const bad of [`Basic ${token}`, `Token ${token}`, `Bearer`, `bearer`, `${token}`]) {
        const r = await api(h.port, 'GET', '/api/session', { headers: { authorization: bad } });
        eq(r.status, 401, `scheme ${JSON.stringify(bad)} rejected`);
        ok(r.json.error === 'invalid_authorization' || r.json.error === 'missing_authorization', 'secret-free error');
        ok(!JSON.stringify(r.json).includes(token), 'error does not reflect the credential');
      }
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('03. malformed bearer token → 401', async () => {
  const dir = tmpDir();
  try {
    const { s, h } = await openHandler(dir);
    try {
      for (const bad of ['garbage', 'a.b.c', 'short.abc', 'zzzz.zzzz', 'Bearer ']) {
        const r = await api(h.port, 'GET', '/api/session', { headers: { authorization: `Bearer ${bad}` } });
        eq(r.status, 401, `token ${JSON.stringify(bad)} rejected`);
        eq(r.json.error, 'invalid_session', 'malformed token is an invalid session');
      }
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('04. unknown session → 401', async () => {
  const dir = tmpDir();
  try {
    const { s, h } = await openHandler(dir);
    try {
      const { randomBytes } = await import('node:crypto');
      const token = `${randomBytes(16).toString('hex')}.${randomBytes(32).toString('hex')}`;
      const r = await api(h.port, 'GET', '/api/session', { headers: bearer(token) });
      eq(r.status, 401, 'status');
      eq(r.json.error, 'invalid_session', 'unknown session is an invalid session');
      ok(!JSON.stringify(r.json).includes(token), 'error does not reflect the credential');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('05. wrong secret for an existing session → 401', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const { randomBytes } = await import('node:crypto');
      const wrong = `${pair.json.session.id}.${randomBytes(32).toString('hex')}`;
      const r = await api(h.port, 'GET', '/api/session', { headers: bearer(wrong) });
      eq(r.status, 401, 'status');
      eq(r.json.error, 'invalid_session', 'wrong secret is indistinguishable from unknown');
      // The real token still works (the probe did not disturb it).
      const good = await api(h.port, 'GET', '/api/session', { headers: bearer(`${pair.json.session.id}.${pair.json.session.secret}`) });
      eq(good.status, 200, 'real token still valid');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('06. expired session → 401', async () => {
  const dir = tmpDir();
  try {
    // A clock-controlled session manager, so expiry needs no waiting.
    const s = createPersistentStores(dir);
    const clock = { now: BASE_CLOCK };
    const sessions = new SessionManager({
      now: () => clock.now,
      ttlSeconds: 3600,
      backend: new SqliteSessionBackend(s.stateDbPath),
    });
    const { signer, accountInfo } = makeTestKey();
    const h = await startServer({
      store: s.store,
      session: new WalletSession(),
      config: { network: CAIP2, defaultAgentId: '1004' },
      getAccountInfo: async () => accountInfo as never,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
      permissions: s.permissions,
      sessions,
    });
    try {
      const created = sessions.createSession({
        walletAddress: SENDER,
        agentId: 'agent-1',
        network: CAIP2,
        pairingId: 'pairing-1',
      });
      clock.now += 3_601_000;
      const r = await api(h.port, 'GET', '/api/session', { headers: bearer(created.token) });
      eq(r.status, 401, 'status');
      eq(r.json.error, 'session_expired', 'expired session named, no secret');
    } finally {
      await h.close();
      sessions.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('07. revoked session → 401', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const token = `${pair.json.session.id}.${pair.json.session.secret}`;
      ok(s.sessions.revokeSession(pair.json.session.id), 'revoked via the manager');
      const r = await api(h.port, 'GET', '/api/session', { headers: bearer(token) });
      eq(r.status, 401, 'status');
      eq(r.json.error, 'session_revoked', 'revoked session named, no secret');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── 8–12. Valid session, isolation, credential placement ───────────────────

test('08. valid session → correct identity context', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const token = `${pair.json.session.id}.${pair.json.session.secret}`;
      const r = await api(h.port, 'GET', '/api/session', { headers: bearer(token) });
      eq(r.status, 200, 'status');
      eq(r.json.ok, true, 'ok');
      eq(r.json.authenticated, true, 'authenticated');
      const sess = r.json.session;
      eq(sess.id, pair.json.session.id, 'session id from the record');
      eq(sess.walletAddress, SENDER, 'wallet from the record');
      eq(sess.agentId, 'agent-1', 'agent from the record');
      eq(sess.network, CAIP2, 'network from the record');
      eq(sess.pairingId, pair.json.pairing.id, 'pairing from the record');
      eq(sess.status, 'active', 'status');
      ok(typeof sess.createdAt === 'number' && typeof sess.expiresAt === 'number', 'timestamps present');
      eq(sess.expiresAt - sess.createdAt, 3600, 'TTL honoured');
      ok(sess.remainingSeconds > 0 && sess.remainingSeconds <= 3600, 'remaining lifetime');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('09. response contains no raw credential or secret hash', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const token = `${pair.json.session.id}.${pair.json.session.secret}`;
      const r = await api(h.port, 'GET', '/api/session', { headers: bearer(token) });
      eq(r.status, 200, 'status');
      const body = JSON.stringify(r.json);
      ok(!body.includes(pair.json.session.secret), 'no raw secret in the response');
      ok(!body.includes(token), 'no bearer token in the response');
      const storedHash = s.sessions.getSession(pair.json.session.id)?.secretHash;
      if (storedHash === undefined) throw new Error('record exists');
      ok(!body.includes(storedHash), 'no secret hash in the response');
      ok(!('secret' in r.json.session) && !('secretHash' in r.json.session), 'no credential fields at all');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('10. no credential accepted through query parameters', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const token = `${pair.json.session.id}.${pair.json.session.secret}`;
      const viaQuery = await api(h.port, 'GET', `/api/session?token=${encodeURIComponent(token)}`);
      eq(viaQuery.status, 401, 'query token ignored');
      eq(viaQuery.json.error, 'missing_authorization', 'no header, no auth');
      const viaQuery2 = await api(h.port, 'GET', `/api/session?session=${encodeURIComponent(token)}`);
      eq(viaQuery2.status, 401, 'other query param ignored too');
      // A valid header still works when a (bogus) query token is also present.
      const both = await api(h.port, 'GET', `/api/session?token=garbage`, { headers: bearer(token) });
      eq(both.status, 200, 'header wins, query ignored');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('11. no credential accepted through request body', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pairA = await pairViaHttp(h.port, signer);
      eq(pairA.status, 200, 'paired A');
      const tokenA = `${pairA.json.session.id}.${pairA.json.session.secret}`;
      // A token in the body, with no header, authenticates nothing.
      const noHeader = await api(h.port, 'POST', '/api/session/revoke', { body: { token: tokenA } });
      eq(noHeader.status, 401, 'body token ignored');
      eq(noHeader.json.error, 'missing_authorization', 'no header, no auth');
      ok(s.sessions.resolveSession(tokenA).ok, 'A still valid after the rejected attempt');
      // A body naming B's id cannot revoke B: the header selects the session.
      const pairB = await pairViaHttp(h.port, signer, 'agent-2');
      eq(pairB.status, 200, 'paired B');
      const tokenB = `${pairB.json.session.id}.${pairB.json.session.secret}`;
      const revokeA = await api(h.port, 'POST', '/api/session/revoke', {
        headers: bearer(tokenA),
        body: { sessionId: pairB.json.session.id },
      });
      eq(revokeA.status, 200, 'revoke ok');
      eq(revokeA.json.revoked, true, 'revoked');
      eq(revokeA.json.sessionId, pairA.json.session.id, 'the header session was revoked, not the body id');
      ok(s.sessions.resolveSession(tokenB).ok, 'B still valid — the body id was ignored');
      deepEq(s.sessions.resolveSession(tokenA), { ok: false, reason: 'session_revoked' }, 'A revoked');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('12. session A cannot access session B’s context', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pairA = await pairViaHttp(h.port, signer, 'agent-1');
      const pairB = await pairViaHttp(h.port, signer, 'agent-2');
      eq(pairA.status, 200, 'paired A');
      eq(pairB.status, 200, 'paired B');
      const r = await api(h.port, 'GET', '/api/session', { headers: bearer(`${pairA.json.session.id}.${pairA.json.session.secret}`) });
      eq(r.status, 200, 'status');
      eq(r.json.session.id, pairA.json.session.id, 'A sees only A');
      eq(r.json.session.agentId, 'agent-1', 'A sees only agent-1');
      ok(!JSON.stringify(r.json).includes(pairB.json.session.id), 'no trace of B in A’s response');
      ok(!JSON.stringify(r.json).includes(pairB.json.session.secret), 'no trace of B’s secret either');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── 13–17. Revocation ───────────────────────────────────────────────────────

test('13. revoking session A invalidates A immediately', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const token = `${pair.json.session.id}.${pair.json.session.secret}`;
      const before = await api(h.port, 'GET', '/api/session', { headers: bearer(token) });
      eq(before.status, 200, 'valid before revoke');
      const revoke = await api(h.port, 'POST', '/api/session/revoke', { headers: bearer(token), body: {} });
      eq(revoke.status, 200, 'revoke ok');
      deepEq(revoke.json, { ok: true, revoked: true, sessionId: pair.json.session.id }, 'revoke response');
      const after = await api(h.port, 'GET', '/api/session', { headers: bearer(token) });
      eq(after.status, 401, 'invalid immediately after');
      eq(after.json.error, 'session_revoked', 'revoked');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('14. revoking A leaves session B valid', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pairA = await pairViaHttp(h.port, signer, 'agent-1');
      const pairB = await pairViaHttp(h.port, signer, 'agent-2');
      eq(pairA.status, 200, 'paired A');
      eq(pairB.status, 200, 'paired B');
      const tokenA = `${pairA.json.session.id}.${pairA.json.session.secret}`;
      const tokenB = `${pairB.json.session.id}.${pairB.json.session.secret}`;
      const revoke = await api(h.port, 'POST', '/api/session/revoke', { headers: bearer(tokenA), body: {} });
      eq(revoke.status, 200, 'revoke A ok');
      const aAfter = await api(h.port, 'GET', '/api/session', { headers: bearer(tokenA) });
      eq(aAfter.status, 401, 'A revoked');
      const bAfter = await api(h.port, 'GET', '/api/session', { headers: bearer(tokenB) });
      eq(bAfter.status, 200, 'B still valid');
      eq(bAfter.json.session.id, pairB.json.session.id, 'B is still B');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('15. replay after revocation → 401', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const token = `${pair.json.session.id}.${pair.json.session.secret}`;
      const revoke = await api(h.port, 'POST', '/api/session/revoke', { headers: bearer(token), body: {} });
      eq(revoke.status, 200, 'first revoke ok');
      const replay = await api(h.port, 'POST', '/api/session/revoke', { headers: bearer(token), body: {} });
      eq(replay.status, 401, 'replayed revoke rejected');
      eq(replay.json.error, 'session_revoked', 'revoked');
      const get = await api(h.port, 'GET', '/api/session', { headers: bearer(token) });
      eq(get.status, 401, 'replayed read rejected too');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('16. repeated revoke has deterministic behavior', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const token = `${pair.json.session.id}.${pair.json.session.secret}`;
      const first = await api(h.port, 'POST', '/api/session/revoke', { headers: bearer(token), body: {} });
      eq(first.status, 200, 'first revoke: 200');
      // Every repeat is the same 401 — the credential is dead, deterministically.
      for (let i = 0; i < 3; i += 1) {
        const again = await api(h.port, 'POST', '/api/session/revoke', { headers: bearer(token), body: {} });
        eq(again.status, 401, `repeat ${i + 1}: 401`);
        deepEq(again.json, { ok: false, error: 'session_revoked' }, `repeat ${i + 1}: same error`);
      }
      eq(s.sessions.getSession(pair.json.session.id)?.status, 'revoked', 'still exactly one revoked record');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('17. revocation survives server restart', async () => {
  const dir = tmpDir();
  try {
    const { signer, accountInfo } = makeTestKey();
    const s1 = createPersistentStores(dir);
    const h1 = await startServer(handlerDeps(s1, accountInfo));
    const pair = await pairViaHttp(h1.port, signer);
    eq(pair.status, 200, 'paired');
    const token = `${pair.json.session.id}.${pair.json.session.secret}`;
    const revoke = await api(h1.port, 'POST', '/api/session/revoke', { headers: bearer(token), body: {} });
    eq(revoke.status, 200, 'revoked');
    await h1.close();
    s1.close();
    // Restart on the same database.
    const s2 = createPersistentStores(dir);
    const h2 = await startServer(handlerDeps(s2, accountInfo));
    try {
      const r = await api(h2.port, 'GET', '/api/session', { headers: bearer(token) });
      eq(r.status, 401, 'still revoked after restart');
      eq(r.json.error, 'session_revoked', 'revoked');
      eq(s2.sessions.getSession(pair.json.session.id)?.status, 'revoked', 'record persists as revoked');
    } finally {
      await h2.close();
      s2.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── 18–21. Health, headers, errors, public routes ──────────────────────────

test('18. public health endpoint exposes no sensitive data', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const r = await api(h.port, 'GET', '/api/session/health');
      eq(r.status, 200, 'public, no auth needed');
      eq(r.json.ok, true, 'ok');
      eq(r.json.service, 'agenttrust-session', 'service');
      eq(r.json.status, 'ok', 'status');
      eq(r.json.sessionsAvailable, true, 'sessions available');
      const body = JSON.stringify(r.json);
      ok(!body.includes(pair.json.session.id), 'no session id');
      ok(!body.includes(pair.json.session.secret), 'no secret');
      ok(!body.includes(SENDER), 'no wallet address');
      ok(!body.includes(s.stateDbPath), 'no database path');
      ok(!body.toLowerCase().includes('secret'), 'no secret word');
      ok(!body.toLowerCase().includes('hash'), 'no hash word');
      ok(!body.includes('stack'), 'no stack trace');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('19. authenticated responses use Cache-Control: no-store', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const token = `${pair.json.session.id}.${pair.json.session.secret}`;
      const good = await api(h.port, 'GET', '/api/session', { headers: bearer(token) });
      eq(good.cacheControl, 'no-store', 'authenticated 200 is no-store');
      const bad = await api(h.port, 'GET', '/api/session');
      eq(bad.cacheControl, 'no-store', 'authenticated 401 is no-store too');
      const health = await api(h.port, 'GET', '/api/session/health');
      eq(health.cacheControl, 'no-store', 'health is no-store too');
      const revoke = await api(h.port, 'POST', '/api/session/revoke', { headers: bearer(token), body: {} });
      eq(revoke.cacheControl, 'no-store', 'revoke is no-store too');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('20. internal errors do not leak stack traces or secrets', async () => {
  const dir = tmpDir();
  let s: ReturnType<typeof createPersistentStores> | undefined;
  try {
    s = createPersistentStores(dir);
    const { signer, accountInfo } = makeTestKey();
    const h = await startServer(handlerDeps(s, accountInfo));
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const token = `${pair.json.session.id}.${pair.json.session.secret}`;
      // Break the session backend (closed connection) so the resolve throws.
      s.sessions.close();
      const r = await api(h.port, 'GET', '/api/session', { headers: bearer(token) });
      eq(r.status, 500, 'internal error is a 500');
      deepEq(r.json, { ok: false, error: 'internal_error' }, 'generic error only');
      const body = JSON.stringify(r.json);
      ok(!body.includes(token), 'no credential in the error');
      ok(!body.includes(pair.json.session.secret), 'no secret in the error');
      ok(!body.includes('stack'), 'no stack trace');
      ok(!body.includes('.mts'), 'no file paths');
    } finally {
      await h.close();
    }
  } finally {
    try {
      s?.close();
    } catch {
      /* the session backend was already closed by the test */
    }
    cleanup(dir);
  }
});

test('21. public discovery and pairing bootstrap remain accessible', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const config = await api(h.port, 'GET', '/api/config');
      eq(config.status, 200, 'config is public');
      const status = await api(h.port, 'GET', '/api/status');
      eq(status.status, 200, 'status is public');
      const health = await api(h.port, 'GET', '/api/session/health');
      eq(health.status, 200, 'health is public');
      const challenge = await api(h.port, 'POST', '/api/challenge', { body: { agentId: 'agent-1' } });
      eq(challenge.status, 200, 'challenge bootstrap is public');
      // The full pair bootstrap works with no Authorization header at all.
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'pair bootstrap is public');
      ok(pair.json.session, 'pair still issues a session');
      // Read-only discovery stays public.
      const perm = await api(h.port, 'GET', `/api/permission?wallet=${SENDER}&agent=agent-1`);
      eq(perm.status, 200, 'permission read is public');
      // But the authenticated route still demands a session.
      const session = await api(h.port, 'GET', '/api/session');
      eq(session.status, 401, 'session route still requires auth');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── 22–23. Authorization boundaries ─────────────────────────────────────────

test('22. session authentication alone cannot authorize payment', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const token = `${pair.json.session.id}.${pair.json.session.secret}`;
      // A grant needs a fresh ownership signature; a Bearer session is not one.
      const ch = await api(h.port, 'POST', '/api/permission/challenge', { body: { walletAddress: SENDER, agentId: 'agent-1' } });
      eq(ch.status, 200, 'grant challenge issued');
      const grant = await api(h.port, 'POST', '/api/permission/grant', {
        headers: bearer(token),
        body: {
          walletAddress: SENDER,
          agentId: 'agent-1',
          challengeId: ch.json.challengeId,
          limits: { perTxMicroCcd: '1000', dailyMicroCcd: '1000', periodMicroCcd: '10000', periodSeconds: 86400 },
          recipientAllowlist: [SENDER],
          policy: 'bounded_auto',
          // No signature: the session must not stand in for ownership proof.
        },
      });
      eq(grant.status, 422, 'grant refused without a signature, session or not');
      ok(grant.json.error !== undefined, 'a reason is given');
      eq(s.permissions.getPermission(SENDER, 'agent-1', CAIP2), undefined, 'no permission was created');
      // The session itself is untouched by the failed grant.
      const still = await api(h.port, 'GET', '/api/session', { headers: bearer(token) });
      eq(still.status, 200, 'session still valid');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('23. existing permission and TRUSTED identity gates remain enforced', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer, accountInfo } = await openHandler(dir);
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const token = `${pair.json.session.id}.${pair.json.session.secret}`;
      // (a) TRUSTED gate: a handler whose verifier rejects the agent still
      // rejects the pair, even when a valid session is presented.
      const h2 = await startServer({
        store: s.store,
        session: new WalletSession(),
        config: { network: CAIP2, defaultAgentId: '1004' },
        getAccountInfo: async () => accountInfo as never,
        verifyAgentIdentity: async () => ({ trusted: false, verdict: 'REJECTED' as const }),
        permissions: s.permissions,
        sessions: s.sessions,
      });
      try {
        const ch = await api(h2.port, 'POST', '/api/challenge', { body: { agentId: 'agent-2' } });
        eq(ch.status, 200, 'challenge ok on the untrusted handler');
        const sig = await signMessage(AccountAddress.fromBase58(SENDER), ch.json.message, signer as never);
        const badPair = await api(h2.port, 'POST', '/api/pair', {
          headers: bearer(token),
          body: { agentId: 'agent-2', challengeId: ch.json.challengeId, walletAddress: SENDER, signature: sig },
        });
        eq(badPair.status, 409, 'untrusted agent rejected');
        eq(badPair.json.error, 'agent_rejected', 'identity gate enforced, session or not');
      } finally {
        await h2.close();
      }
      // (b) Permission gate: the session does not widen or create a grant.
      eq(s.permissions.getPermission(SENDER, 'agent-1', CAIP2), undefined, 'no grant exists');
      const denied = s.permissions.checkAndReserve({
        walletAddress: SENDER,
        agentId: 'agent-1',
        network: CAIP2,
        recipient: SENDER,
        amountMicroCcd: '100',
      });
      deepEq(denied, { ok: false, reason: 'no_permission' }, 'payment path still gated');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── 24. Concurrency ─────────────────────────────────────────────────────────

test('24. concurrent resolve/revoke does not authorize requests after revocation completion', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const token = `${pair.json.session.id}.${pair.json.session.secret}`;
      // Fire 10 reads and the revoke concurrently.
      const [revoke, ...reads] = await Promise.all([
        api(h.port, 'POST', '/api/session/revoke', { headers: bearer(token), body: {} }),
        ...Array.from({ length: 10 }, () => api(h.port, 'GET', '/api/session', { headers: bearer(token) })),
      ]);
      eq(revoke.status, 200, 'revoke completed');
      for (const r of reads) {
        ok(r.status === 200 || r.status === 401, `concurrent read is 200 or 401, never ${r.status}`);
        if (r.status === 200) eq(r.json.session.id, pair.json.session.id, 'a 200 read saw the right session');
      }
      // After the revocation has completed, no request is authorized.
      const after = await Promise.all(Array.from({ length: 10 }, () => api(h.port, 'GET', '/api/session', { headers: bearer(token) })));
      for (const r of after) {
        eq(r.status, 401, 'post-revoke read is 401');
        eq(r.json.error, 'session_revoked', 'revoked');
      }
      eq(s.sessions.getSession(pair.json.session.id)?.status, 'revoked', 'durable state is revoked');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── 25–26. No-session-manager and real launcher ─────────────────────────────

test('25. a handler without a session manager fails closed (503)', async () => {
  const dir = tmpDir();
  try {
    const s = createPersistentStores(dir);
    const { signer, accountInfo } = makeTestKey();
    // No `sessions` in the deps at all.
    const h = await startServer({
      store: s.store,
      session: new WalletSession(),
      config: { network: CAIP2, defaultAgentId: '1004' },
      getAccountInfo: async () => accountInfo as never,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
      permissions: s.permissions,
    });
    try {
      const r = await api(h.port, 'GET', '/api/session', { headers: { authorization: 'Bearer x.y' } });
      eq(r.status, 503, 'no session manager → 503');
      deepEq(r.json, { ok: false, error: 'session_unavailable' }, 'error');
      const health = await api(h.port, 'GET', '/api/session/health');
      eq(health.status, 200, 'health still answers');
      eq(health.json.sessionsAvailable, false, 'health reports sessions unavailable');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('26. the real launcher serves the session API', async () => {
  skipIfRoot('26. the real launcher serves the session API');
  const dir = tmpDir();
  try {
    const port = 46200 + Math.floor(Math.random() * 500);
    // A closed port for the facilitator URL: the launcher only warns
    // when the facilitator is unreachable and still serves, so a dead
    // port proves the server starts without a live facilitator. The URL
    // itself must be named explicitly (staging-facilitator-isolation):
    // the launcher refuses to start without AGENTTRUST_FACILITATOR_URL.
    const deadFacilitatorPort = 46600 + Math.floor(Math.random() * 500);
    const dbPath = join(dir, 'pairing-permissions.db');
    // Seed a session directly in the temp DB.
    const seeded = createPersistentStores(dir);
    const created = seeded.sessions.createSession({
      walletAddress: SENDER,
      agentId: 'agent-1',
      network: CAIP2,
      pairingId: 'pairing-1',
    });
    seeded.close();
    const env = {
      ...process.env,
      [STATE_DB_ENV]: dbPath,
      AGENTTRUST_WALLET_DB: join(dir, 'wallets.db'),
      AGENTTRUST_PAIRING_PORT: String(port),
      AGENTTRUST_X402_MOCK_CHAIN: '1',
      AGENTTRUST_X402_ALLOW_MOCK: '1',
      AGENTTRUST_FACILITATOR_URL: `http://127.0.0.1:${deadFacilitatorPort}`,
      AGENTTRUST_OWNER_PRIMARY_ACCOUNT: '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf',
      AGENTTRUST_SIGNING_SECRET: LAUNCHER_TEST_SECRET,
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
    const started = await new Promise<boolean>((resolveStarted) => {
      const iv = setInterval(() => {
        if (stdout.includes('Ctrl-C to stop.')) {
          clearInterval(iv);
          resolveStarted(true);
        }
      }, 100);
      setTimeout(() => {
        clearInterval(iv);
        resolveStarted(false);
      }, 30_000);
    });
    try {
      ok(started, `launcher started (stdout: ${stdout.slice(0, 400)} stderr: ${stderr.slice(0, 400)})`);
      ok(stdout.includes('session ttl=3600s'), 'startup logs the session TTL');
      const health = await api(port, 'GET', '/api/session/health');
      eq(health.status, 200, 'health served by the real launcher');
      eq(health.json.sessionsAvailable, true, 'sessions available');
      const noAuth = await api(port, 'GET', '/api/session');
      eq(noAuth.status, 401, 'session route requires auth on the real launcher');
      const good = await api(port, 'GET', '/api/session', { headers: bearer(created.token) });
      eq(good.status, 200, 'seeded session resolves on the real launcher');
      eq(good.json.session.walletAddress, SENDER, 'identity from the durable record');
      const revoke = await api(port, 'POST', '/api/session/revoke', { headers: bearer(created.token), body: {} });
      eq(revoke.status, 200, 'revoke served by the real launcher');
      const after = await api(port, 'GET', '/api/session', { headers: bearer(created.token) });
      eq(after.status, 401, 'revoked on the real launcher');
    } finally {
      child.kill('SIGTERM');
      await new Promise<number | null>((resolveExit) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolveExit(null);
        }, 20_000);
        child.on('exit', (code) => {
          clearTimeout(timer);
          resolveExit(code);
        });
      });
    }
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
    if (e instanceof TestSkipped) {
      console.log(`SKIP ${name} — ${(e as Error).message}`);
      continue;
    }
    failed += 1;
    failures.push(name);
    console.log(`FAIL ${name}`);
    console.log(e instanceof Error ? e.stack ?? e.message : String(e));
  }
}
console.log(`\nsession-api: ${passed}/${tests.length} passed, ${failed} failed, ${skipped.length} skipped (non-root only)`);
if (failures.length > 0) console.log(`failed: ${failures.join(', ')}`);
process.exit(failed === 0 ? 0 : 1);
