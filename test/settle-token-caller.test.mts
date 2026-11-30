/**
 * Settle-token caller regressions.
 *
 * Covers `src/x402/settleToken.ts` and the launcher wiring in
 * `scripts/x402-resource-server.mts`: the resource server presents the
 * facilitator's bearer token on /verify + /settle in real mode, and
 * fails closed at startup when the token is unset or malformed.
 *
 *   1. resolveSettleToken: real+unset/empty/whitespace → throw (required);
 *      real+malformed → throw; real+valid → returned verbatim; mock →
 *      null for any input (a set token is ignored, documented).
 *   2. Correct token → /verify and /settle HTTP 200 against a REAL
 *      startFacilitator in mock mode (digest-configured), driven by a
 *      createHttpFacilitator client with the Authorization header.
 *   3. Header recorder: a stub server records the Authorization header
 *      the client actually sends on /verify and /settle.
 *   4. Token unset in real mode → launcher subprocess exits non-zero
 *      BEFORE listen (dead facilitator URL: the token error, not a
 *      probe error).
 *   5. Malformed token (too short, illegal char, whitespace-padded) →
 *      launcher exits non-zero with the malformed message.
 *   6. Wrong token → 403; no header → 401 (raw fetch, mock facilitator).
 *   7. The synthetic token string appears nowhere in any captured
 *      subprocess stdout/stderr.
 *   8. Mock mode with no token still starts and serves 402 + Discovery
 *      (mirrors mock-facilitator-mode.test.mts test 10; only the
 *      no-token-still-works assertion, not its full coverage) — and a
 *      token set in mock mode is ignored and never logged.
 *
 * Synthetic fixtures only. The facilitator runs on 127.0.0.1:0 (never
 * port 8787, never the real facilitator). No chain, no broadcast, no
 * real signing, no real key material.
 *
 * Run: npx tsx test/settle-token-caller.test.mts
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, ok, notOk } from './helpers.mjs';
import { hashOperatorToken } from '../services/facilitator/src/auth.js';
import { startFacilitator } from '../services/facilitator/src/server.js';
import { createHttpFacilitator } from '../src/payments/x402Sdk.js';
import { buildPaymentRequirements } from '../src/payments/x402.js';
import { SETTLE_TOKEN_RE, resolveSettleToken } from '../src/x402/settleToken.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(root, 'scripts/x402-resource-server.mts');
const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const RECIPIENT = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
const SPONSOR = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const RESOURCE_PATH = '/protected';

/** Distinct synthetic fixture — never a real token. */
const TOKEN = 'test-settle-token-caller-9f2c';
const TOKEN_DIGEST = hashOperatorToken(TOKEN);
const WRONG_TOKEN = 'z'.repeat(32);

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

/** Spawn the real launcher, capture combined output, resolve on exit (kill after timeoutMs). */
const runLauncher = (
  env: Record<string, string | undefined>,
  timeoutMs = 20_000,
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

/** Poll an HTTP URL until it answers or the child exits / the deadline passes. */
async function waitForHttp(url: string, child: ChildProcess, deadlineMs = 20_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`launcher exited early (code=${child.exitCode}) before ${url} answered`);
    }
    try {
      await fetch(url);
      return;
    } catch {
      if (Date.now() - started > deadlineMs) {
        throw new Error(`launcher did not answer ${url} within ${deadlineMs}ms`);
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

/** Requirements exactly as the resource-server script builds them (real mode). */
const requirementsFor = (resourceUrl: string) =>
  buildPaymentRequirements({
    payTo: RECIPIENT,
    amountMicroCcd: '1',
    resourceUrl,
    network: CAIP2,
    maxTimeoutSeconds: 300,
    feePayer: SPONSOR,
  });

/** Structurally valid stub payload (mirrors mock-facilitator-mode.test.mts). */
const stubPayload = (requirements: unknown, resourceUrl: string, requestId: string) => ({
  x402Version: 2,
  accepted: requirements,
  payload: { signedTransaction: { version: 1, header: { expiry: Math.floor(Date.now() / 1000) + 200 } } },
  resource: { url: resourceUrl },
  requestId,
});

// ═══ 1. resolveSettleToken (pure) ════════════════════════════════════════

test('01. resolveSettleToken: real+unset/empty/whitespace throws the required error', () => {
  for (const raw of [undefined, '', '   ']) {
    let msg = '';
    try { resolveSettleToken(raw, 'real'); } catch (e) { msg = (e as Error).message; }
    ok(/AGENTTRUST_FACILITATOR_SETTLE_TOKEN is required in real mode/.test(msg), `${JSON.stringify(raw)} → required: "${msg}"`);
    notOk(msg.includes(TOKEN), 'required error names no token value');
  }
});

test('02. resolveSettleToken: real+malformed throws, never echoing the value', () => {
  for (const raw of ['short', 'a'.repeat(15), 'a'.repeat(513), 'has space!', ` ${TOKEN} `, `${TOKEN}\n`, 'bad/token?x']) {
    let msg = '';
    try { resolveSettleToken(raw, 'real'); } catch (e) { msg = (e as Error).message; }
    ok(/AGENTTRUST_FACILITATOR_SETTLE_TOKEN is malformed/.test(msg), `${JSON.stringify(raw.slice(0, 20))} → malformed: "${msg}"`);
    notOk(msg.includes(raw.trim()), 'malformed error echoes no part of the value');
    notOk(/length|characters long|len=/.test(msg), 'malformed error states no length');
  }
});

test('03. resolveSettleToken: real+valid returns it verbatim; mock always returns null', () => {
  eq(resolveSettleToken(TOKEN, 'real'), TOKEN, 'valid token returned verbatim');
  eq(resolveSettleToken('a'.repeat(16), 'real'), 'a'.repeat(16), '16-char boundary accepted');
  eq(resolveSettleToken('a'.repeat(512), 'real'), 'a'.repeat(512), '512-char boundary accepted');
  eq(resolveSettleToken(undefined, 'mock'), null, 'mock + unset → null');
  eq(resolveSettleToken(TOKEN, 'mock'), null, 'mock + valid token → null (ignored)');
  eq(resolveSettleToken('!!! garbage !!!', 'mock'), null, 'mock + garbage → null (ignored, not an error)');
  eq(SETTLE_TOKEN_RE.source, /^[A-Za-z0-9._~+/=-]{16,512}$/.source, 'regex is the server TOKEN_RE, verbatim');
});

// ═══ 2–3. correct token end-to-end against a real mock facilitator ══════

test('04. correct token → /verify and /settle 200 via createHttpFacilitator', async () => {
  const f = await startFacilitator({
    FACILITATOR_MODE: 'mock',
    FACILITATOR_HOST: '127.0.0.1',
    FACILITATOR_PORT: '0',
    FACILITATOR_SETTLE_TOKEN_SHA256: TOKEN_DIGEST,
  });
  try {
    const client = createHttpFacilitator({ url: f.url, headers: { Authorization: `Bearer ${TOKEN}` } });
    const requirements = requirementsFor('http://127.0.0.1/protected');
    const payload = stubPayload(requirements, 'http://127.0.0.1/protected', 'req-caller-verify-1');
    const verify = await client.verify(payload as never, requirements);
    eq((verify as Record<string, unknown>)['isValid'], true, 'verify isValid with the correct token');
    const settle = await client.settle(payload as never, requirements);
    eq(typeof (settle as Record<string, unknown>)['success'], 'boolean', 'settle answers HTTP 200 with a success flag');
  } finally {
    await f.close();
  }
});

test('05. header recorder: the client sends `Bearer <token>` on /verify and /settle', async () => {
  const seen: Array<{ path: string; auth: string | undefined }> = [];
  const stub = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push({ path: req.url ?? '', auth: req.headers['authorization'] });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/verify') res.end(JSON.stringify({ isValid: true, payer: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d' }));
      else res.end(JSON.stringify({ success: true, transaction: 'ab'.repeat(32), network: CAIP2 }));
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', () => resolve()));
  try {
    const addr = stub.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const client = createHttpFacilitator({ url: `http://127.0.0.1:${port}`, headers: { Authorization: `Bearer ${TOKEN}` } });
    const requirements = requirementsFor('http://127.0.0.1/protected');
    const payload = stubPayload(requirements, 'http://127.0.0.1/protected', 'req-caller-header-1');
    await client.verify(payload as never, requirements);
    await client.settle(payload as never, requirements);
    eq(seen.length, 2, 'two calls recorded');
    for (const { path, auth } of seen) {
      eq(auth, `Bearer ${TOKEN}`, `${path} carried the exact Authorization header`);
    }
  } finally {
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  }
});

// ═══ 4–5. launcher fails closed before any probe ════════════════════════

test('06. token unset in real mode → launcher exits non-zero with the token error, not a probe error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'settle-caller-'));
  const deadPort = await freePort();
  const port = await freePort();
  try {
    const r = await runLauncher({
      AGENTTRUST_X402_FACILITATOR_MODE: 'real',
      AGENTTRUST_FACILITATOR_SETTLE_TOKEN: undefined,
      AGENTTRUST_X402_HOST: '127.0.0.1',
      AGENTTRUST_X402_PORT: String(port),
      AGENTTRUST_FACILITATOR_URL: `http://127.0.0.1:${deadPort}`,
      AGENTTRUST_DISCOVERY_DB: join(dir, 'discovery.db'),
    });
    ok(r.code !== 0 && r.code !== null, `unset-token launcher exited non-zero (code=${r.code})`);
    ok(/AGENTTRUST_FACILITATOR_SETTLE_TOKEN is required in real mode/.test(r.out), `refusal names the token: ${r.out.slice(0, 300)}`);
    notOk(r.out.includes('facilitator probe failed'), 'no probe ran — the token gate fired first');
    notOk(r.out.includes('resource server on http://'), 'server never announced a listen address');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('07. malformed token (too short, illegal char, whitespace-padded) → launcher exits non-zero, value never echoed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'settle-caller-'));
  const deadPort = await freePort();
  try {
    for (const bad of ['short', 'has space!', ` ${TOKEN} `]) {
      const port = await freePort();
      const r = await runLauncher({
        AGENTTRUST_X402_FACILITATOR_MODE: 'real',
        AGENTTRUST_FACILITATOR_SETTLE_TOKEN: bad,
        AGENTTRUST_X402_HOST: '127.0.0.1',
        AGENTTRUST_X402_PORT: String(port),
        AGENTTRUST_FACILITATOR_URL: `http://127.0.0.1:${deadPort}`,
        AGENTTRUST_DISCOVERY_DB: join(dir, 'discovery.db'),
      });
      ok(r.code !== 0 && r.code !== null, `${JSON.stringify(bad)} → non-zero (code=${r.code})`);
      ok(/AGENTTRUST_FACILITATOR_SETTLE_TOKEN is malformed/.test(r.out), `${JSON.stringify(bad)} → malformed message: ${r.out.slice(0, 300)}`);
      notOk(r.out.includes('facilitator probe failed'), 'no probe ran — the token gate fired first');
      notOk(r.out.includes(TOKEN), 'the token value appears nowhere in launcher output');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ═══ 6. gate responses (raw fetch) ══════════════════════════════════════

test('08. wrong token → 403, no header → 401 on /verify and /settle', async () => {
  const f = await startFacilitator({
    FACILITATOR_MODE: 'mock',
    FACILITATOR_HOST: '127.0.0.1',
    FACILITATOR_PORT: '0',
    FACILITATOR_SETTLE_TOKEN_SHA256: TOKEN_DIGEST,
  });
  try {
    const post = (path: string, headers: Record<string, string> = {}) =>
      fetch(`${f.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
    eq((await post('/verify')).status, 401, 'verify without credential → 401');
    eq((await post('/verify', { authorization: `Bearer ${WRONG_TOKEN}` })).status, 403, 'verify with wrong credential → 403');
    eq((await post('/settle')).status, 401, 'settle without credential → 401');
    eq((await post('/settle', { authorization: `Bearer ${WRONG_TOKEN}` })).status, 403, 'settle with wrong credential → 403');
    const good = await post('/verify', { authorization: `Bearer ${TOKEN}` });
    eq(good.status, 200, 'verify with the correct credential reaches the core');
  } finally {
    await f.close();
  }
});

// ═══ 8. mock mode needs no token ════════════════════════════════════════

test('09. mock mode with no token still starts and serves 402 + Discovery; a set token is ignored and never logged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'settle-caller-'));
  const deadPort = await freePort();
  try {
    for (const tokenEnv of [undefined, TOKEN] as const) {
      const port = await freePort();
      const dbPath = join(dir, `discovery-${tokenEnv === undefined ? 'notoken' : 'token'}.db`);
      // Build env explicitly: spawn rejects non-string values, so an
      // unset token is a deleted key, never an `undefined` value.
      const env: Record<string, string> = {
        ...process.env,
        AGENTTRUST_X402_FACILITATOR_MODE: 'mock',
        AGENTTRUST_X402_ALLOW_MOCK: '1',
        AGENTTRUST_X402_HOST: '127.0.0.1',
        AGENTTRUST_X402_PORT: String(port),
        AGENTTRUST_FACILITATOR_URL: `http://127.0.0.1:${deadPort}`,
        AGENTTRUST_DISCOVERY_DB: dbPath,
      } as Record<string, string>;
      if (tokenEnv === undefined) delete env['AGENTTRUST_FACILITATOR_SETTLE_TOKEN'];
      else env['AGENTTRUST_FACILITATOR_SETTLE_TOKEN'] = tokenEnv;
      const child = spawn(process.execPath, ['--import', 'tsx', SCRIPT], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (d) => { stdout += String(d); });
      child.stderr?.on('data', (d) => { stderr += String(d); });
      const base = `http://127.0.0.1:${port}`;
      try {
        await waitForHttp(`${base}${RESOURCE_PATH}`, child, 20_000);
        ok(child.exitCode === null, `mock server still running (token=${tokenEnv === undefined ? 'unset' : 'set'})`);
        eq((await fetch(`${base}${RESOURCE_PATH}`)).status, 402, 'challenge status');
        eq((await fetch(`${base}/api/services`)).status, 200, 'Discovery list status');
        ok(stdout.includes('mock'), 'startup log names mock mode');
        notOk(stdout.includes(TOKEN) || stderr.includes(TOKEN), 'the token value appears nowhere in mock-mode output');
        notOk(stdout.includes('facilitator settle token'), 'no settle-token log line in mock mode');
      } finally {
        if (child.exitCode === null) {
          child.kill('SIGTERM');
          await new Promise((r) => setTimeout(r, 500));
          if (child.exitCode === null) child.kill('SIGKILL');
        }
        rmSync(dbPath, { force: true });
      }
    }
  } finally {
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
console.log(`\nsettle-token-caller: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
