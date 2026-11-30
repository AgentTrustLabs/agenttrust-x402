/**
 * Settle-token rotation and deployment-coupling regressions.
 *
 * Covers the previous-token rotation window
 * (`services/facilitator/src/auth.ts` `buildSettleAuth` /
 * `OperatorAuth`), the facilitator readiness reporting (`GET /healthz`
 * settle-auth state), the caller-side acceptance check
 * (`src/x402/settleToken.ts` `verifySettleTokenAccepted`), and the
 * launcher wiring in `scripts/x402-resource-server.mts`.
 *
 * Rollback semantics (defined here and in `auth.ts`): rolling back
 * means restoring the old token as the current token and clearing the
 * previous slot (or letting its window lapse). After a rollback the old
 * token is accepted as current and the newer token is rejected — the
 * newer token is never accepted again unless it is itself configured
 * as current (or as a previous token inside a fresh window).
 *
 *   1. buildSettleAuth rotation config: a previous digest without an
 *      expiry is a startup error; an expiry without a digest is a
 *      startup error; a malformed previous digest is a startup error;
 *      a previous digest equal to the current one is a startup error;
 *      a valid pair builds the gate (mock and real mode).
 *   2. OperatorAuth previous-token checks (injected clock): the
 *      current token is accepted; the previous token is accepted
 *      inside its window and rejected at/past its expiry (code
 *      `expired`, distinct from `invalid`); a wrong token is
 *      `invalid`; `rotationWindowActive` tracks the window; a
 *      current token past its own expiry does not block a still-valid
 *      previous token (each credential carries its own expiry).
 *   3. Facilitator HTTP (real `startFacilitator`, mock mode): current
 *      and previous tokens both reach the core (200) inside the
 *      window; past the window the previous token is refused (403,
 *      code `expired`) while the current token still works; /healthz
 *      reports `settleAuthConfigured` and `rotationWindowActive`
 *      (true in-window, false past it, false with no gate).
 *   4. Rollback: a facilitator configured current=new /
 *      previous=old accepts both; the same deployment reconfigured
 *      current=old with the previous slot cleared accepts the old
 *      token and rejects the newer one.
 *   5. verifySettleTokenAccepted against a live facilitator: correct
 *      token → accepted; wrong token → rejected with status 403; dead
 *      facilitator URL → rejected with no status.
 *   6. Launcher against a stub facilitator (loopback, /supported +
 *      /verify gate only): a wrong token fails startup with exit 2
 *      and a clear mismatch error naming
 *      AGENTTRUST_FACILITATOR_SETTLE_TOKEN, before any chain
 *      verification runs; a correct token is logged as accepted and
 *      startup proceeds past the token check (it then stops at the
 *      chain verification against the closed test node — the token
 *      check itself passed, which the log line proves).
 *
 * Synthetic fixtures only. The facilitator runs on 127.0.0.1:0 (never
 * port 8787, never the real facilitator). No chain, no broadcast, no
 * real signing, no real key material. The stub facilitator in (6)
 * implements only /supported and /verify; the launcher's chain step
 * points at a closed loopback port on purpose.
 *
 * Run: npx tsx test/settle-token-rotation.test.mts
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, ok, notOk } from './helpers.mjs';
import { OperatorAuth, buildSettleAuth, hashOperatorToken } from '../services/facilitator/src/auth.js';
import { startFacilitator } from '../services/facilitator/src/server.js';
import { verifySettleTokenAccepted } from '../src/x402/settleToken.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(root, 'scripts/x402-resource-server.mts');
const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const SPONSOR = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';

/** Distinct synthetic fixtures — never real tokens. */
const OLD_TOKEN = 'test-rotation-old-token-7d3a';
const NEW_TOKEN = 'test-rotation-new-token-1b8e';
const WRONG_TOKEN = 'x'.repeat(32);
const OLD_DIGEST = hashOperatorToken(OLD_TOKEN);
const NEW_DIGEST = hashOperatorToken(NEW_TOKEN);

/** Fixed clock so window boundaries are exact. */
const NOW = 1_800_000_000_000;
const WINDOW_MS = 3_600_000;
const EXPIRY = NOW + WINDOW_MS;

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

const throwsNamed = (fn: () => unknown, pattern: RegExp, label: string) => {
  let msg = '';
  try { fn(); } catch (e) { msg = (e as Error).message; }
  ok(pattern.test(msg), `${label}: "${msg}"`);
};

// ═══ 1. buildSettleAuth rotation config ═════════════════════════════════

test('01. buildSettleAuth: previous digest without expiry is a startup error', () => {
  throwsNamed(
    () => buildSettleAuth({ mode: 'mock', tokenSha256: NEW_DIGEST, previousTokenSha256: OLD_DIGEST }),
    /FACILITATOR_SETTLE_TOKEN_PREVIOUS_EXPIRES_AT/,
    'previous without expiry refused',
  );
  throwsNamed(
    () => buildSettleAuth({ mode: 'real', tokenSha256: NEW_DIGEST, previousTokenSha256: OLD_DIGEST }),
    /FACILITATOR_SETTLE_TOKEN_PREVIOUS_EXPIRES_AT/,
    'previous without expiry refused in real mode too',
  );
});

test('02. buildSettleAuth: expiry without a previous digest is a startup error', () => {
  throwsNamed(
    () => buildSettleAuth({ mode: 'mock', tokenSha256: NEW_DIGEST, previousExpiresAt: EXPIRY }),
    /FACILITATOR_SETTLE_TOKEN_PREVIOUS_SHA256/,
    'expiry without previous refused',
  );
});

test('03. buildSettleAuth: malformed previous digest, non-positive expiry, and previous equal to current are startup errors', () => {
  throwsNamed(
    () => buildSettleAuth({ mode: 'mock', tokenSha256: NEW_DIGEST, previousTokenSha256: 'not-a-digest', previousExpiresAt: EXPIRY }),
    /64-character hex/,
    'malformed previous digest refused',
  );
  throwsNamed(
    () => buildSettleAuth({ mode: 'mock', tokenSha256: NEW_DIGEST, previousTokenSha256: OLD_DIGEST, previousExpiresAt: 0 }),
    /epoch timestamp/,
    'zero expiry refused',
  );
  throwsNamed(
    () => buildSettleAuth({ mode: 'mock', tokenSha256: NEW_DIGEST, previousTokenSha256: NEW_DIGEST, previousExpiresAt: EXPIRY }),
    /must differ from the current/,
    'previous equal to current refused',
  );
});

test('04. buildSettleAuth: a valid previous pair builds the gate in mock and real mode', () => {
  ok(
    buildSettleAuth({ mode: 'mock', tokenSha256: NEW_DIGEST, previousTokenSha256: OLD_DIGEST, previousExpiresAt: EXPIRY }) !== null,
    'mock with a valid previous pair builds',
  );
  ok(
    buildSettleAuth({ mode: 'real', tokenSha256: NEW_DIGEST, previousTokenSha256: OLD_DIGEST, previousExpiresAt: EXPIRY }) !== null,
    'real with a valid previous pair builds',
  );
  // The pair is validated even when no gate is built (mock, unset token).
  throwsNamed(
    () => buildSettleAuth({ mode: 'mock', previousTokenSha256: OLD_DIGEST }),
    /FACILITATOR_SETTLE_TOKEN_PREVIOUS_EXPIRES_AT/,
    'previous without expiry refused even with no current token',
  );
});

// ═══ 2. OperatorAuth previous-token checks ══════════════════════════════

const rotationAuth = (nowMs: number) =>
  new OperatorAuth(
    { tokenSha256: NEW_DIGEST, expiresAt: null, previousTokenSha256: OLD_DIGEST, previousExpiresAt: EXPIRY },
    { now: () => nowMs },
  );

test('05. OperatorAuth: current accepted, previous accepted inside the window, wrong token invalid', () => {
  const auth = rotationAuth(NOW);
  eq(auth.check(`Bearer ${NEW_TOKEN}`).ok, true, 'current token accepted');
  eq(auth.check(`Bearer ${OLD_TOKEN}`).ok, true, 'previous token accepted inside the window');
  eq(auth.check(`Bearer ${WRONG_TOKEN}`).ok, false, 'wrong token refused');
  eq((auth.check(`Bearer ${WRONG_TOKEN}`) as { code?: string }).code, 'invalid', 'wrong token is invalid, not expired');
  eq(auth.rotationWindowActive(), true, 'window active inside the window');
});

test('06. OperatorAuth: previous token rejected at and past its expiry, current token unaffected', () => {
  for (const at of [EXPIRY, EXPIRY + 1, EXPIRY + 60_000]) {
    const auth = rotationAuth(at);
    eq(auth.check(`Bearer ${NEW_TOKEN}`).ok, true, `current still accepted at now=${at}`);
    const prev = auth.check(`Bearer ${OLD_TOKEN}`);
    eq(prev.ok, false, `previous refused at now=${at}`);
    eq((prev as { code?: string }).code, 'expired', `previous past the window is expired, not invalid (now=${at})`);
    eq(auth.rotationWindowActive(), false, `window inactive at now=${at}`);
  }
});

test('07. OperatorAuth: an expired current token does not block a still-valid previous token', () => {
  const auth = new OperatorAuth(
    { tokenSha256: NEW_DIGEST, expiresAt: NOW - 1, previousTokenSha256: OLD_DIGEST, previousExpiresAt: EXPIRY },
    { now: () => NOW },
  );
  eq((auth.check(`Bearer ${NEW_TOKEN}`) as { code?: string }).code, 'expired', 'expired current token is expired');
  eq(auth.check(`Bearer ${OLD_TOKEN}`).ok, true, 'previous token still accepted while its own window is open');
});

test('08. OperatorAuth: previous-token constructor rules hold for direct callers too', () => {
  throwsNamed(
    () => new OperatorAuth({ tokenSha256: NEW_DIGEST, expiresAt: null, previousTokenSha256: OLD_DIGEST }),
    /requires an expiry/,
    'direct previous without expiry refused',
  );
  throwsNamed(
    () => new OperatorAuth({ tokenSha256: NEW_DIGEST, expiresAt: null, previousExpiresAt: EXPIRY }),
    /without a previous token digest/,
    'direct expiry without previous refused',
  );
});

// ═══ 3. Facilitator HTTP: rotation window + readiness ═══════════════════

const rotationEnv = (nowMs: number): Record<string, string> => ({
  FACILITATOR_MODE: 'mock',
  FACILITATOR_HOST: '127.0.0.1',
  FACILITATOR_PORT: '0',
  FACILITATOR_SETTLE_TOKEN_SHA256: NEW_DIGEST,
  FACILITATOR_SETTLE_TOKEN_PREVIOUS_SHA256: OLD_DIGEST,
  FACILITATOR_SETTLE_TOKEN_PREVIOUS_EXPIRES_AT: String(EXPIRY),
});

const postVerify = (url: string, token?: string) =>
  fetch(`${url}/verify`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
    },
    body: '{}',
  });

test('09. facilitator: current and previous tokens both reach the core inside the window; /healthz reports the window active', async () => {
  const f = await startFacilitator(rotationEnv(NOW), { now: () => NOW });
  try {
    eq((await postVerify(f.url, NEW_TOKEN)).status, 200, 'current token reaches the core');
    eq((await postVerify(f.url, OLD_TOKEN)).status, 200, 'previous token reaches the core inside the window');
    eq((await postVerify(f.url, WRONG_TOKEN)).status, 403, 'wrong token refused');
    const h = (await (await fetch(`${f.url}/healthz`)).json()) as Record<string, unknown>;
    eq(h['settleAuthConfigured'], true, 'healthz: settle auth configured');
    eq(h['rotationWindowActive'], true, 'healthz: rotation window active');
  } finally {
    await f.close();
  }
});

test('10. facilitator: past the window the previous token is refused (403, expired) while the current token still works; /healthz reports the window closed', async () => {
  const f = await startFacilitator(rotationEnv(NOW), { now: () => EXPIRY });
  try {
    eq((await postVerify(f.url, NEW_TOKEN)).status, 200, 'current token still reaches the core');
    const prev = await postVerify(f.url, OLD_TOKEN);
    eq(prev.status, 403, 'previous token refused at the expiry boundary');
    eq(((await prev.json()) as Record<string, unknown>)['code'], 'expired', 'refusal reason is expired');
    const h = (await (await fetch(`${f.url}/healthz`)).json()) as Record<string, unknown>;
    eq(h['settleAuthConfigured'], true, 'healthz: settle auth still configured');
    eq(h['rotationWindowActive'], false, 'healthz: rotation window closed');
  } finally {
    await f.close();
  }
});

test('11. facilitator: no gate configured → /healthz reports settle auth unconfigured and no window', async () => {
  const f = await startFacilitator({ FACILITATOR_MODE: 'mock', FACILITATOR_HOST: '127.0.0.1', FACILITATOR_PORT: '0' });
  try {
    const h = (await (await fetch(`${f.url}/healthz`)).json()) as Record<string, unknown>;
    eq(h['settleAuthConfigured'], false, 'healthz: settle auth unconfigured');
    eq(h['rotationWindowActive'], false, 'healthz: no rotation window');
  } finally {
    await f.close();
  }
});

test('12. facilitator startup fails closed on a misconfigured previous-token pair', async () => {
  // Previous digest without an expiry.
  let msg = '';
  try {
    await startFacilitator({
      FACILITATOR_MODE: 'mock',
      FACILITATOR_PORT: '0',
      FACILITATOR_SETTLE_TOKEN_SHA256: NEW_DIGEST,
      FACILITATOR_SETTLE_TOKEN_PREVIOUS_SHA256: OLD_DIGEST,
    });
  } catch (e) { msg = (e as Error).message; }
  ok(/FACILITATOR_SETTLE_TOKEN_PREVIOUS_EXPIRES_AT/.test(msg), `previous without expiry refused at startup: "${msg}"`);
  // Non-numeric expiry.
  msg = '';
  try {
    await startFacilitator({
      FACILITATOR_MODE: 'mock',
      FACILITATOR_PORT: '0',
      FACILITATOR_SETTLE_TOKEN_SHA256: NEW_DIGEST,
      FACILITATOR_SETTLE_TOKEN_PREVIOUS_SHA256: OLD_DIGEST,
      FACILITATOR_SETTLE_TOKEN_PREVIOUS_EXPIRES_AT: 'not-a-timestamp',
    });
  } catch (e) { msg = (e as Error).message; }
  ok(/FACILITATOR_SETTLE_TOKEN_PREVIOUS_EXPIRES_AT/.test(msg), `non-numeric expiry refused at startup: "${msg}"`);
});

// ═══ 4. Rollback ═══════════════════════════════════════════════════════

test('13. rollback: current=new/previous=old accepts both; restoring old as current with the previous slot cleared accepts old and rejects new', async () => {
  // Before rollback: rotation in progress, both tokens work.
  const during = await startFacilitator(rotationEnv(NOW), { now: () => NOW });
  try {
    eq((await postVerify(during.url, NEW_TOKEN)).status, 200, 'during rotation: new token works');
    eq((await postVerify(during.url, OLD_TOKEN)).status, 200, 'during rotation: old token works');
  } finally {
    await during.close();
  }
  // After rollback: old token restored as current, previous slot cleared.
  const rolledBack = await startFacilitator(
    {
      FACILITATOR_MODE: 'mock',
      FACILITATOR_HOST: '127.0.0.1',
      FACILITATOR_PORT: '0',
      FACILITATOR_SETTLE_TOKEN_SHA256: OLD_DIGEST,
    },
    { now: () => NOW },
  );
  try {
    eq((await postVerify(rolledBack.url, OLD_TOKEN)).status, 200, 'after rollback: old token works as current');
    eq((await postVerify(rolledBack.url, NEW_TOKEN)).status, 403, 'after rollback: newer token rejected');
    const h = (await (await fetch(`${rolledBack.url}/healthz`)).json()) as Record<string, unknown>;
    eq(h['rotationWindowActive'], false, 'after rollback: no rotation window');
  } finally {
    await rolledBack.close();
  }
});

// ═══ 5. Caller-side acceptance check ═══════════════════════════════════

test('14. verifySettleTokenAccepted: correct token accepted, wrong token rejected (403), dead facilitator unreachable (no status)', async () => {
  const f = await startFacilitator({
    FACILITATOR_MODE: 'mock',
    FACILITATOR_HOST: '127.0.0.1',
    FACILITATOR_PORT: '0',
    FACILITATOR_SETTLE_TOKEN_SHA256: NEW_DIGEST,
  });
  try {
    const good = await verifySettleTokenAccepted({ url: f.url, token: NEW_TOKEN, timeoutMs: 5_000 });
    eq(good.ok, true, 'correct token accepted');
    eq(good.status, 400, 'acceptance answer is the empty-body 400 (gate passed, body rejected)');
    notOk(good.reason.includes(NEW_TOKEN), 'acceptance reason names no token value');
    const bad = await verifySettleTokenAccepted({ url: f.url, token: WRONG_TOKEN, timeoutMs: 5_000 });
    eq(bad.ok, false, 'wrong token rejected');
    eq(bad.status, 403, 'rejection status is 403');
    ok(/rejected/.test(bad.reason), `rejection reason names the mismatch: "${bad.reason}"`);
    notOk(bad.reason.includes(WRONG_TOKEN), 'rejection reason names no token value');
    const deadPort = await freePort();
    const dead = await verifySettleTokenAccepted({ url: `http://127.0.0.1:${deadPort}`, token: NEW_TOKEN, timeoutMs: 5_000 });
    eq(dead.ok, false, 'dead facilitator is not accepted');
    eq(dead.status, null, 'dead facilitator yields no status');
  } finally {
    await f.close();
  }
});

// ═══ 6. Launcher, both sides of the deployment ═════════════════════════

/**
 * Stub facilitator: /supported announces the exact v2 kind with a
 * sponsor, /verify enforces the bearer gate (401 without a credential,
 * 403 for a wrong one, 400 for a correct one with an empty body —
 * the gate runs before the body is read, as in the real facilitator).
 * Nothing else is implemented: the launcher's chain step is meant to
 * fail after the token check, against the closed test node.
 */
async function startStubFacilitator(acceptedToken: string): Promise<{ url: string; close: () => Promise<void> }> {
  const stub = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      let status = 404;
      let body: unknown = { error: 'not found' };
      if (req.url === '/supported') {
        status = 200;
        body = {
          kinds: [{ x402Version: 2, scheme: 'exact', network: CAIP2, extra: { feePayer: SPONSOR } }],
        };
      } else if (req.url === '/verify' && req.method === 'POST') {
        const auth = req.headers['authorization'];
        if (!auth) {
          status = 401;
          body = { error: 'unauthorized', code: 'missing' };
        } else if (auth !== `Bearer ${acceptedToken}`) {
          status = 403;
          body = { error: 'unauthorized', code: 'invalid' };
        } else {
          status = 400;
          body = { isValid: false, invalidReason: 'invalid_request' };
        }
      }
      const text = JSON.stringify(body);
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
      res.end(text);
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', () => resolve()));
  const addr = stub.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => stub.close(() => resolve())),
  };
}

const runLauncher = (
  env: Record<string, string | undefined>,
  timeoutMs = 40_000,
): Promise<{ code: number | null; out: string }> =>
  new Promise((resolve) => {
    const merged: Record<string, string> = { ...process.env } as Record<string, string>;
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete merged[k];
      else merged[k] = v;
    }
    const p = spawn(process.execPath, ['--import', 'tsx', SCRIPT], { env: merged, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (c) => { out += c; });
    p.stderr.on('data', (c) => { out += c; });
    const t = setTimeout(() => { p.kill('SIGKILL'); }, timeoutMs);
    p.on('close', (code) => { clearTimeout(t); resolve({ code, out }); });
  });

test('15. launcher: a token the facilitator rejects fails startup (exit 2) with a mismatch error, before any chain verification', async () => {
  const stub = await startStubFacilitator(NEW_TOKEN);
  const dir = mkdtempSync(join(tmpdir(), 'settle-rotation-'));
  try {
    const port = await freePort();
    const closedNodePort = await freePort();
    const r = await runLauncher({
      AGENTTRUST_X402_FACILITATOR_MODE: 'real',
      AGENTTRUST_FACILITATOR_SETTLE_TOKEN: WRONG_TOKEN,
      AGENTTRUST_X402_HOST: '127.0.0.1',
      AGENTTRUST_X402_PORT: String(port),
      AGENTTRUST_FACILITATOR_URL: stub.url,
      AGENTTRUST_NODE_HOST: '127.0.0.1',
      AGENTTRUST_NODE_PORT: String(closedNodePort),
      AGENTTRUST_DISCOVERY_DB: join(dir, 'discovery.db'),
    });
    eq(r.code, 2, `mismatched token → exit 2 (code=${r.code})`);
    ok(/facilitator settle token rejected/.test(r.out), `refusal names the rejection: ${r.out.slice(0, 400)}`);
    ok(/AGENTTRUST_FACILITATOR_SETTLE_TOKEN/.test(r.out), 'refusal names the caller token variable');
    ok(/does not match/.test(r.out), 'refusal names the mismatch');
    notOk(r.out.includes('chain verifier'), 'chain verification never ran — the token check fired first');
    notOk(r.out.includes('resource server on http://'), 'server never announced a listen address');
    notOk(r.out.includes(WRONG_TOKEN) || r.out.includes(NEW_TOKEN), 'no token value appears in launcher output');
  } finally {
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('16. launcher: a token the facilitator accepts is logged as accepted and startup proceeds past the token check', async () => {
  const stub = await startStubFacilitator(NEW_TOKEN);
  const dir = mkdtempSync(join(tmpdir(), 'settle-rotation-'));
  try {
    const port = await freePort();
    const closedNodePort = await freePort();
    const r = await runLauncher({
      AGENTTRUST_X402_FACILITATOR_MODE: 'real',
      AGENTTRUST_FACILITATOR_SETTLE_TOKEN: NEW_TOKEN,
      AGENTTRUST_X402_HOST: '127.0.0.1',
      AGENTTRUST_X402_PORT: String(port),
      AGENTTRUST_FACILITATOR_URL: stub.url,
      AGENTTRUST_NODE_HOST: '127.0.0.1',
      AGENTTRUST_NODE_PORT: String(closedNodePort),
      AGENTTRUST_DISCOVERY_DB: join(dir, 'discovery.db'),
    });
    ok(r.code !== 0 && r.code !== null, `startup stops later at the closed test node (code=${r.code})`);
    ok(/facilitator settle token accepted by the facilitator/.test(r.out), `acceptance logged: ${r.out.slice(0, 400)}`);
    notOk(/facilitator settle token rejected/.test(r.out), 'no rejection for the accepted token');
    notOk(/facilitator probe failed/.test(r.out), 'the probe succeeded — startup got past it');
    ok(/failed to start/.test(r.out), 'startup stops at the chain step, after the token check passed');
    notOk(r.out.includes(NEW_TOKEN), 'the token value appears nowhere in launcher output');
  } finally {
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ═══ runner ═════════════════════════════════════════════════════════════

let failed = 0;
let n = 0;
for (const [name, fn] of tests) {
  n++;
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}\n       ${String((e as Error)?.message ?? e).replace(/\n/g, '\n       ')}`);
  }
}
console.log(`\nsettle-token-rotation: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
