/**
 * Security hardening regressions (Phase C, base d52042c4).
 *
 * One suite per hardening fix in SECURITY-FIXES.md:
 *   1. loopback enforcement (facilitator all modes + pairing launcher)
 *   2. bearer gate for POST /settle + POST /verify
 *   3. strict-0600 sponsor export validation
 *   4. redacted signing-ipc-client receipt (asserted in
 *      separate-process-signing.test.mts test 01, which runs the real
 *      client against the mock IPC service — not duplicated here)
 *   5. TEST_SIGNING_SEED_HEX test-mode gate
 *   6. pinned compiler in build-peercred.sh
 *   8. capability-free execution for extracted page code
 *      (CapabilityFreeSession: AST gate + JSON-only boundary, no
 *      `new Function` remains in the five affected test files)
 *
 * Synthetic fixtures only. No chain, no broadcast, no real signing,
 * no real key material. Subprocess probes use --ignore-scripts-style
 * invocations (npx tsx / sh) and never install anything.
 *
 * Run: npx tsx test/security-hardening.test.mts
 */

import { spawn, spawnSync } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { eq, ok, notOk } from './helpers.mjs';
import { loadConfig, ConfigurationError } from '../services/facilitator/src/config.js';
import { isLoopbackHost, isLoopbackPeerAddress } from '../services/facilitator/src/loopback.js';
import { buildSettleAuth, hashOperatorToken } from '../services/facilitator/src/auth.js';
import { startFacilitator, inspectWalletFile } from '../services/facilitator/src/server.js';
import { CapabilityFreeSession } from './vm-sandbox.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SETTLE_TOKEN = 'test-settle-token-hardening';
const SETTLE_DIGEST = hashOperatorToken(SETTLE_TOKEN);

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const tmp = (tag: string) => {
  const dir = mkdtempSync(join(tmpdir(), `agenttrust-hardening-${tag}-`));
  return { dir, rm: () => rmSync(dir, { recursive: true, force: true }) };
};

/** Run a command and capture exit code + combined output (with a kill timeout). */
const runCaptured = (cmd: string, args: string[], env: Record<string, string | undefined>, timeoutMs = 30_000): Promise<{ code: number | null; out: string }> =>
  new Promise((resolve) => {
    // Drop explicitly-undefined keys: spawn rejects non-string env values.
    const merged: Record<string, string> = { ...process.env } as Record<string, string>;
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete merged[k];
      else merged[k] = v;
    }
    const p = spawn(cmd, args, { env: merged, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (c) => (out += c));
    p.stderr.on('data', (c) => (out += c));
    const t = setTimeout(() => { p.kill('SIGKILL'); }, timeoutMs);
    p.on('close', (code) => { clearTimeout(t); resolve({ code, out }); });
  });

// ═══ 1. loopback enforcement ════════════════════════════════════════════

test('01. isLoopbackHost accepts only the three exact loopback values', () => {
  for (const h of ['127.0.0.1', '::1', 'localhost', '  LOCALHOST  ']) ok(isLoopbackHost(h), `${h} is loopback`);
  for (const h of ['0.0.0.0', '192.168.1.5', '10.0.0.1', '', '   ', '127.1', '[::1]', 'localhost.', 'example.com', undefined]) {
    notOk(isLoopbackHost(h), `${String(h)} is not loopback`);
  }
});

test('02. isLoopbackPeerAddress accepts loopback peers only (incl. IPv4-mapped)', () => {
  ok(isLoopbackPeerAddress('127.0.0.1'), '127.0.0.1 peer');
  ok(isLoopbackPeerAddress('::1'), '::1 peer');
  ok(isLoopbackPeerAddress('::ffff:127.0.0.1'), 'mapped loopback peer');
  notOk(isLoopbackPeerAddress('192.168.1.5'), 'LAN peer refused');
  notOk(isLoopbackPeerAddress(undefined), 'unknown peer refused');
});

test('03. facilitator loadConfig refuses a non-loopback host in mock AND real mode', () => {
  for (const host of ['0.0.0.0', '192.168.1.5', '']) {
    for (const mode of ['mock', 'real'] as const) {
      let msg = '';
      try { loadConfig({ FACILITATOR_MODE: mode, FACILITATOR_HOST: host }); } catch (e) { msg = (e as Error).message; }
      ok(/loopback/.test(msg), `${mode} + HOST=${JSON.stringify(host)} refused: "${msg}"`);
    }
  }
  eq(loadConfig({ FACILITATOR_MODE: 'mock', FACILITATOR_HOST: '127.0.0.1' }).host, '127.0.0.1', 'loopback mock accepted');
  eq(loadConfig({ FACILITATOR_MODE: 'mock', FACILITATOR_HOST: '::1' }).host, '::1', '::1 mock accepted');
});

test('04. facilitator startup with HOST=0.0.0.0 exits before binding', async () => {
  let msg = '';
  try {
    await startFacilitator({ FACILITATOR_MODE: 'mock', FACILITATOR_HOST: '0.0.0.0', FACILITATOR_PORT: '0' });
  } catch (e) { msg = (e as Error).message; }
  ok(msg.includes('loopback'), `startup refused without binding: "${msg}"`);
});

test('05. pairing launcher refuses a non-loopback host before any network I/O', async () => {
  const r = await runCaptured('npx', ['tsx', `${root}/scripts/pairing-server.mts`], { AGENTTRUST_PAIRING_HOST: '0.0.0.0' });
  ok(r.code !== 0 && r.code !== null, `pairing launcher exited non-zero (code=${r.code})`);
  ok(/loopback/.test(r.out), `refusal names the loopback rule: ${r.out.slice(0, 300)}`);
  notOk(r.out.includes('pairing server on http://'), 'server never announced a listen address');
});

// ═══ 2. bearer gate for /settle + /verify ═══════════════════════════════

test('06. buildSettleAuth: real mode requires a token, mock mode allows it unset', () => {
  let msg = '';
  try { buildSettleAuth({ mode: 'real' }); } catch (e) { msg = (e as Error).message; }
  ok(/FACILITATOR_SETTLE_TOKEN_SHA256/.test(msg), `real mode without token refused: "${msg}"`);
  eq(buildSettleAuth({ mode: 'mock' }), null, 'mock without token: no gate');
  ok(buildSettleAuth({ mode: 'mock', tokenSha256: SETTLE_DIGEST }) !== null, 'mock with token: gate built');
  ok(buildSettleAuth({ mode: 'real', tokenSha256: SETTLE_DIGEST }) !== null, 'real with token: gate built');
});

test('07. mock facilitator with a configured token gates /verify and /settle (401/403/200)', async () => {
  const f = await startFacilitator({
    FACILITATOR_MODE: 'mock',
    FACILITATOR_PORT: '0',
    FACILITATOR_SETTLE_TOKEN_SHA256: SETTLE_DIGEST,
  });
  try {
    const post = (path: string, headers: Record<string, string> = {}) =>
      fetch(`${f.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
    eq((await post('/verify')).status, 401, 'no credential → 401');
    eq((await post('/verify', { authorization: 'NotBearer ' + 'z'.repeat(32) })).status, 401, 'malformed credential → 401');
    eq((await post('/verify', { authorization: 'Bearer ' + 'z'.repeat(32) })).status, 403, 'wrong credential → 403');
    const good = await post('/verify', { authorization: `Bearer ${SETTLE_TOKEN}` });
    eq(good.status, 200, 'valid credential reaches the core');
    eq((await post('/settle')).status, 401, 'settle without credential → 401');
    eq((await post('/settle', { authorization: `Bearer ${SETTLE_TOKEN}` })).status, 200, 'settle with credential reaches the core');
  } finally {
    await f.close();
  }
});

test('08. mock facilitator without a token keeps the previous unauthenticated behaviour', async () => {
  const f = await startFacilitator({ FACILITATOR_MODE: 'mock', FACILITATOR_PORT: '0' });
  try {
    const res = await fetch(`${f.url}/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    eq(res.status, 200, 'mock without token: /verify still answers');
  } finally {
    await f.close();
  }
});

test('09. real-mode facilitator startup fails closed without a settle token', async () => {
  // A dummy socket satisfies the signing-service probe so the token
  // gate is what refuses startup; the node client is stubbed so no
  // network is contacted. The token check runs before listen, after
  // the probe/verifyNode/owner gates, so their errors keep precedence.
  const { createServer } = { createServer: createNetServer };
  const w = tmp('settle-token');
  const sock = join(w.dir, 'sign.sock');
  const srv = createServer(() => {});
  await new Promise<void>((resolve) => srv.listen(sock, () => resolve()));
  const fakeNode = {
    getConsensusStatus: async () => ({ genesisBlock: '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796' }),
    getAccountInfo: async () => ({
      accountAddress: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
      accountThreshold: 1, accountNonce: 1n, accountIndex: 1n,
      accountCredentials: { '0': { v: 0, value: { type: 'initial', contents: { credentialPublicKeys: { threshold: 1, keys: { '0': { schemeId: 'Ed25519', verifyKey: 'a'.repeat(64) } } } } } } },
    }),
    sendTransaction: async () => 'a'.repeat(64),
    getBlockItemStatus: async () => ({ status: 'received' }),
  };
  let msg = '';
  try {
    await startFacilitator({
      FACILITATOR_MODE: 'real',
      FACILITATOR_PORT: '0',
      FACILITATOR_SPONSOR_ADDRESS: '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK',
      FACILITATOR_NETWORK: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
      FACILITATOR_SENDER_VERIFICATION: 'sdk',
      FACILITATOR_NODE_HOST: '127.0.0.1',
      FACILITATOR_NODE_PORT: '1',
      FACILITATOR_DB_PATH: join(w.dir, 'f.db'),
      FACILITATOR_SIGNING_SERVICE_SOCKET: sock,
      FACILITATOR_SIGNING_SERVICE_UID: '1001',
      FACILITATOR_AUTHZ_SOCKET: join(w.dir, 'authz.sock'),
    }, { nodeClient: fakeNode as never });
  } catch (e) { msg = (e as Error).message; }
  finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    w.rm();
  }
  ok(/FACILITATOR_SETTLE_TOKEN_SHA256/.test(msg), `real-mode startup refused on the missing token: "${msg}"`);
});

// ═══ 3. strict-0600 sponsor export ══════════════════════════════════════

test('10. inspectWalletFile accepts 0600 and rejects 0640, 0666, and 0610', () => {
  const w = tmp('wallet-file');
  const file = join(w.dir, 'sponsor.export');
  writeFileSync(file, '{"placeholder":true}');
  try {
    for (const [mode, wantOk, reason] of [
      [0o600, true, '0600 accepted'],
      [0o640, false, 'group-readable rejected'],
      [0o666, false, 'world-readable/writable rejected'],
      [0o610, false, 'group-execute-only rejected by the strict catch-all'],
      [0o644, false, 'world-readable rejected'],
    ] as const) {
      chmodSync(file, mode);
      const r = inspectWalletFile(file);
      eq(r.ok, wantOk, `${reason} (mode=0o${mode.toString(8)}, got ok=${r.ok} reason=${r.reason ?? ''})`);
      if (!wantOk) ok(/0600|readable/.test(String(r.reason)), `reason names the rule: "${r.reason}"`);
    }
  } finally {
    w.rm();
  }
});

test('11. sponsor launcher refuses a 0640 export before touching its contents', async () => {
  const w = tmp('sponsor-launcher');
  const file = join(w.dir, 'sponsor.export');
  writeFileSync(file, '{"not": "a real export"}');
  chmodSync(file, 0o640);
  const env = {
    FACILITATOR_SPONSOR_WALLET_FILE: file,
    FACILITATOR_SIGNING_SERVICE_SOCKET: join(w.dir, 'sign.sock'),
    FACILITATOR_SPONSOR_ADDRESS: '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK',
    FACILITATOR_NETWORK: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
    FACILITATOR_SIGNING_SERVICE_UID: '1001',
    SIGNING_OWNER_PUBLIC_KEY: 'aa'.repeat(32),
    SIGNING_OWNER_SOCKET: join(w.dir, 'owner.sock'),
    SIGNING_OWNER_UID: '1001',
  };
  try {
    const bad = await runCaptured('npx', ['tsx', `${root}/scripts/sponsor-wallet-service.mts`], env);
    ok(bad.code !== 0 && bad.code !== null, `0640 launcher exited non-zero (code=${bad.code})`);
    ok(/group-readable|0600/.test(bad.out), `0640 refusal names the permission rule: ${bad.out.slice(0, 300)}`);
    chmodSync(file, 0o600);
    const good = await runCaptured('npx', ['tsx', `${root}/scripts/sponsor-wallet-service.mts`], env);
    ok(good.code !== 0 && good.code !== null, `0600 launcher still exits (bad fixture export cannot load, code=${good.code})`);
    notOk(/group-readable|must be mode 0600/.test(good.out), `0600 passes the permission gate and fails later at load: ${good.out.slice(0, 300)}`);
    ok(/failed to load wallet export/.test(good.out), `0600 failure is the loader, not the permission gate: ${good.out.slice(0, 300)}`);
  } finally {
    w.rm();
  }
});

// ═══ 5. TEST_SIGNING_SEED_HEX test-mode gate ════════════════════════════

test('12. signing-service refuses a set TEST_SIGNING_SEED_HEX outside test mode', async () => {
  const seedEnv = (extra: Record<string, string | undefined>) => ({
    TEST_SIGNING_SEED_HEX: 'ab'.repeat(32),
    AGENTTRUST_TEST_MODE: undefined,
    NODE_ENV: undefined,
    ...extra,
  });
  const args = ['tsx', `${root}/scripts/signing-service.mts`, '/tmp/nope.sock', '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK', 'ccd:4221332d34e1694168c2a0c0b3fd0f27', '1001'];
  const refused = await runCaptured('npx', args, seedEnv({}));
  eq(refused.code, 2, `seed without test mode → exit 2 (got ${refused.code}): ${refused.out.slice(0, 300)}`);
  ok(/TEST_SIGNING_SEED_HEX/.test(refused.out), 'refusal names the seed variable');
  const marked = await runCaptured('npx', args, seedEnv({ AGENTTRUST_TEST_MODE: '1' }));
  eq(marked.code, 2, `seed with AGENTTRUST_TEST_MODE=1 passes the gate (got ${marked.code})`);
  ok(/SIGNING_OWNER_PUBLIC_KEY/.test(marked.out), `marked run fails later on the missing Owner config, not the seed: ${marked.out.slice(0, 300)}`);
  const nodeEnv = await runCaptured('npx', args, seedEnv({ NODE_ENV: 'test' }));
  eq(nodeEnv.code, 2, `seed with NODE_ENV=test passes the gate (got ${nodeEnv.code})`);
  ok(/SIGNING_OWNER_PUBLIC_KEY/.test(nodeEnv.out), 'NODE_ENV=test run also fails later on the Owner config');
});

// ═══ 6. pinned compiler in build-peercred.sh ════════════════════════════

test('13. build-peercred.sh refuses a non-allowlisted $CC and builds with cc', () => {
  const script = `${root}/scripts/build-peercred.sh`;
  const bin = `${root}/scripts/authz-peercred`;
  const run = (env: Record<string, string | undefined>) =>
    spawnSync('sh', [script], { env: { ...process.env, ...env }, encoding: 'utf8' });
  const bad = run({ CC: '/bin/false' });
  notOk(bad.status === 0, 'CC=/bin/false must fail');
  ok(/not in the allowlist/.test(bad.stderr), `refusal names the allowlist: ${bad.stderr.slice(0, 200)}`);
  const withArgs = run({ CC: 'gcc -m64' });
  notOk(withArgs.status === 0, 'CC with arguments must fail');
  ok(/arguments are not accepted/.test(withArgs.stderr), `refusal names the argument rule: ${withArgs.stderr.slice(0, 200)}`);
  const smuggled = run({ CC: '/tmp/evil-cc' });
  notOk(smuggled.status === 0, 'CC outside the toolchain dirs must fail');
  rmSync(bin, { force: true });
  const good = run({ CC: 'cc' });
  eq(good.status, 0, `CC=cc builds: ${good.stderr.slice(0, 200)}`);
  ok(existsSync(bin), 'peercred binary built');
});

// ═══ 8. vm sandbox for extracted page code ══════════════════════════════

test('14. vm harness: extracted code runs with no Node access and no string codegen', () => {
  // The old vmHarness passed host-realm objects into
  // the vm and was proven escapable (`document.constructor.constructor(
  // 'return process')()` returned the live host process). The
  // capability-free session replaces it: no host value ever enters the
  // vm, arguments/results cross as JSON only, and every source is
  // AST-gated before it runs.
  const session = new CapabilityFreeSession({
    sources: [
      'function plusOne(x) { return x + 1; }',
      'function probeThis() { return [typeof this.process, typeof this.require, typeof this.Buffer]; }',
      'function escapeHtml(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;"); }',
    ],
    exports: ['plusOne', 'probeThis', 'escapeHtml'],
  });
  eq(session.callSync('plusOne', [41]).value, 42, 'plain function works');
  eq(
    (session.callSync('probeThis', []).value as string[]).join(','),
    'undefined,undefined,undefined',
    'no process/require/Buffer reachable via this (null-prototype receiver)',
  );
  // Node identifiers are rejected statically at session construction —
  // the source never runs.
  for (const id of ['process', 'require', 'Buffer']) {
    let threw = '';
    try {
      new CapabilityFreeSession({ sources: [`function p() { return typeof ${id}; }`], exports: ['p'] });
    } catch (e) { threw = (e as Error).message; }
    ok(
      threw.includes(`free identifier '${id}' is not allowlisted`),
      `source referencing ${id} is rejected at the gate: "${threw}"`,
    );
  }
  let threw = '';
  try {
    new CapabilityFreeSession({ sources: ['function p(x) { return eval("1"); }'], exports: ['p'] });
  } catch (e) { threw = (e as Error).message; }
  ok(
    /identifier 'eval' \(dynamic evaluation\) is not allowed/.test(threw),
    `eval is rejected at the gate: "${threw}"`,
  );
  eq(session.callSync('escapeHtml', ['a&b<c']).value, 'a&amp;b&lt;c', 'extracted-function shape works through the harness');
});

test('15. no `new Function` remains in the five page-extraction test files', () => {
  for (const f of [
    'test/agent-a-website-evidence.test.mts',
    'test/agent-a-website-page-consistency.test.mts',
    'test/live-registry-card.test.mts',
    'test/live-tx-kpi.test.mts',
    'test/payment-list-view.test.mts',
  ]) {
    const src = readFileSync(join(root, f), 'utf8');
    notOk(src.includes('new Function'), `${f} still contains new Function`);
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
console.log(`\nsecurity-hardening: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
