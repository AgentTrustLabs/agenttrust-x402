/**
 * Staging facilitator isolation — regression tests.
 *
 * Covers the fail-closed facilitator configuration
 * (src/x402/facilitatorConfig.ts) and the launcher checks
 * (scripts/pairing-server.mts, scripts/x402-resource-server.mts,
 * scripts/a2a-server.mts):
 *
 *   1. The facilitator URL is REQUIRED in every launcher. There is no
 *      default to 127.0.0.1:8787 (or anywhere else). A missing URL
 *      refuses startup with an error naming AGENTTRUST_FACILITATOR_URL.
 *   2. A malformed URL (not a URL, wrong scheme, credentials, query /
 *      fragment, non-root path) refuses startup.
 *   3. Port 8787 is the production facilitator's port. It is usable
 *      ONLY when AGENTTRUST_ENV is explicitly 'local' or 'production':
 *        - AGENTTRUST_ENV=staging + port 8787 → refused.
 *        - AGENTTRUST_ENV unset + port 8787 → refused.
 *        - AGENTTRUST_ENV=local / production + port 8787 → allowed.
 *   4. AGENTTRUST_ENV, when set, must be 'local', 'staging', or
 *      'production' (case-insensitive). Anything else refuses startup.
 *   5. A staging deployment with a valid own facilitator URL
 *      (e.g. http://127.0.0.1:8788) is accepted: the pairing server
 *      gets past the config check (it then fails at the signing-service
 *      uid gate when run as root — the expected root refusal, not a
 *      facilitator error), the resource server reaches its facilitator
 *      probe, and the A2A server starts and serves.
 *
 * The only way a staging deployment can reach the production
 * facilitator is an explicit, deliberate misdeclaration
 * (AGENTTRUST_ENV=local or production in a staging env file). There
 * is no silent path: no default, no fallback, no omitted variable
 * leads to port 8787.
 *
 * Offline: the launcher subprocesses run on loopback with temp state
 * and a closed-port facilitator URL. No signing, no transactions, no
 * wallet, no real facilitator, no chain node, no CCD spend anywhere
 * in this file. The one exception is the pairing-server positive case,
 * which passes a random 64-hex secret (generated in the test, never
 * a real secret) so the launcher reaches the signing-service uid gate
 * instead of the secret check — the secret is never used to sign
 * anything, because the launcher exits before the signing service
 * spawns.
 *
 * Run with: node node_modules/tsx/dist/cli.mjs test/staging-facilitator-isolation.test.mts
 */

import { createServer } from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, ok, throws } from './helpers.mjs';
import {
  resolveFacilitatorConfig,
  resolveFacilitatorConfigFromEnv,
  PRODUCTION_FACILITATOR_PORT,
  STAGING_FACILITATOR_URL,
} from '../src/x402/facilitatorConfig.js';

const REPO_ROOT = new URL('..', import.meta.url).pathname;
const PAIRING_SCRIPT = new URL('../scripts/pairing-server.mts', import.meta.url).pathname;
const RESOURCE_SCRIPT = new URL('../scripts/x402-resource-server.mts', import.meta.url).pathname;
const A2A_SCRIPT = new URL('../scripts/a2a-server.mts', import.meta.url).pathname;

const tests: Array<[string, () => Promise<void> | void]> = [];

function test(name: string, fn: () => Promise<void> | void): void {
  tests.push([name, fn]);
}

// ─── 1. Unit: the URL is required ───────────────────────────────────────────

test('01. no URL, no env → throws naming AGENTTRUST_FACILITATOR_URL', () => {
  throws(
    () => resolveFacilitatorConfig({}),
    'AGENTTRUST_FACILITATOR_URL',
    'missing URL must refuse',
  );
  throws(
    () => resolveFacilitatorConfigFromEnv({}),
    'AGENTTRUST_FACILITATOR_URL',
    'missing URL via env record must refuse',
  );
});

test('02. no URL in staging → throws naming AGENTTRUST_FACILITATOR_URL + staging', () => {
  const err = throws(
    () => resolveFacilitatorConfig({ environment: 'staging' }),
    'AGENTTRUST_FACILITATOR_URL',
    'staging without a URL must refuse',
  );
  ok(err.message.includes('staging'), 'error names the staging environment');
  ok(err.message.includes('8788'), 'error points at the staging facilitator (8788)');
});

test('03. no URL in production or local → throws (no default anywhere)', () => {
  throws(
    () => resolveFacilitatorConfig({ environment: 'production' }),
    'AGENTTRUST_FACILITATOR_URL',
    'production without a URL must refuse',
  );
  throws(
    () => resolveFacilitatorConfig({ environment: 'local' }),
    'AGENTTRUST_FACILITATOR_URL',
    'local without a URL must refuse — there is no local default',
  );
});

test('04. empty / whitespace-only URL is missing → throws', () => {
  throws(
    () => resolveFacilitatorConfig({ facilitatorUrl: '' }),
    'AGENTTRUST_FACILITATOR_URL',
    'empty URL must refuse',
  );
  throws(
    () => resolveFacilitatorConfig({ facilitatorUrl: '   ' }),
    'AGENTTRUST_FACILITATOR_URL',
    'whitespace-only URL must refuse',
  );
});

// ─── 2. Unit: the production-port gate ──────────────────────────────────────

test('05. staging + port 8787 → throws (production facilitator)', () => {
  const err = throws(
    () => resolveFacilitatorConfig({ environment: 'staging', facilitatorUrl: 'http://127.0.0.1:8787' }),
    '8787',
    'staging must never point at the production port',
  );
  ok(err.message.toLowerCase().includes('production'), 'error names the production facilitator');
});

test('06. staging + loopback aliases on 8787 → throws', () => {
  for (const url of [
    'http://localhost:8787',
    'http://[::1]:8787',
    'http://127.0.0.1:8787/',
    'http://127.0.0.1:08787',
  ]) {
    throws(
      () => resolveFacilitatorConfig({ environment: 'staging', facilitatorUrl: url }),
      '8787',
      `staging + ${url} must refuse`,
    );
  }
});

test('07. undeclared env + port 8787 → throws (production needs an explicit env)', () => {
  throws(
    () => resolveFacilitatorConfig({ facilitatorUrl: 'http://127.0.0.1:8787' }),
    'AGENTTRUST_ENV',
    'port 8787 without an explicit environment must refuse',
  );
  throws(
    () => resolveFacilitatorConfigFromEnv({ AGENTTRUST_FACILITATOR_URL: 'http://127.0.0.1:8787' }),
    'AGENTTRUST_ENV',
    'port 8787 without AGENTTRUST_ENV must refuse',
  );
});

test('08. local / production + port 8787 → allowed (explicit declaration)', () => {
  eq(
    resolveFacilitatorConfig({ environment: 'local', facilitatorUrl: 'http://127.0.0.1:8787' }).url,
    'http://127.0.0.1:8787',
    'local may use 8787 explicitly',
  );
  eq(
    resolveFacilitatorConfig({ environment: 'production', facilitatorUrl: 'http://127.0.0.1:8787' }).url,
    'http://127.0.0.1:8787',
    'production may use 8787 explicitly',
  );
});

test('09. staging + port 8788 → allowed', () => {
  const resolved = resolveFacilitatorConfig({ environment: 'staging', facilitatorUrl: 'http://127.0.0.1:8788' });
  eq(resolved.url, 'http://127.0.0.1:8788', 'staging URL is used verbatim');
  eq(resolved.environment, 'staging', 'environment is staging');
  eq(STAGING_FACILITATOR_URL, 'http://127.0.0.1:8788', 'recommended staging URL is 8788');
  eq(PRODUCTION_FACILITATOR_PORT, 8787, 'production port constant is 8787');
});

test('10. staging + other loopback / https URLs → allowed', () => {
  eq(
    resolveFacilitatorConfig({ environment: 'staging', facilitatorUrl: 'http://localhost:8788' }).url,
    'http://localhost:8788',
    'staging localhost:8788 allowed',
  );
  eq(
    resolveFacilitatorConfig({ environment: 'staging', facilitatorUrl: 'https://127.0.0.1:8788' }).url,
    'https://127.0.0.1:8788',
    'staging https allowed',
  );
});

test('11. undeclared env + non-production URL → allowed (explicit operator choice)', () => {
  const resolved = resolveFacilitatorConfig({ facilitatorUrl: 'http://127.0.0.1:8788' });
  eq(resolved.url, 'http://127.0.0.1:8788', 'explicit non-production URL allowed without env');
  eq(resolved.environment, null, 'environment is undeclared');
});

// ─── 3. Unit: environment parsing ───────────────────────────────────────────

test('12. invalid AGENTTRUST_ENV → throws naming the variable', () => {
  for (const env of ['stagingg', 'prod', 'testnet', 'development', '1']) {
    throws(
      () => resolveFacilitatorConfig({ environment: env, facilitatorUrl: 'http://127.0.0.1:8788' }),
      'AGENTTRUST_ENV',
      `env ${JSON.stringify(env)} must refuse`,
    );
  }
});

test('13. AGENTTRUST_ENV is case-insensitive and trimmed', () => {
  eq(
    resolveFacilitatorConfig({ environment: 'Staging', facilitatorUrl: 'http://127.0.0.1:8788' }).environment,
    'staging',
    'Staging normalizes to staging',
  );
  eq(
    resolveFacilitatorConfig({ environment: '  LOCAL  ', facilitatorUrl: 'http://127.0.0.1:8787' }).environment,
    'local',
    'padded LOCAL normalizes to local',
  );
  eq(
    resolveFacilitatorConfig({ environment: '   ', facilitatorUrl: 'http://127.0.0.1:8788' }).environment,
    null,
    'whitespace-only env is undeclared',
  );
});

// ─── 4. Unit: malformed URLs ────────────────────────────────────────────────

test('14. malformed URLs → throws naming AGENTTRUST_FACILITATOR_URL', () => {
  for (const url of [
    'not-a-url',
    'ftp://127.0.0.1:8788',
    'http://127.0.0.1:8788/path',
    'http://user:pass@127.0.0.1:8788',
    'http://127.0.0.1:8788?x=1',
    'http://127.0.0.1:8788#frag',
    'http://',
    '//127.0.0.1:8788',
  ]) {
    throws(
      () => resolveFacilitatorConfig({ environment: 'staging', facilitatorUrl: url }),
      'AGENTTRUST_FACILITATOR_URL',
      `URL ${JSON.stringify(url)} must refuse`,
    );
  }
});

test('15. URL is trimmed and normalized (trailing slash removed)', () => {
  eq(
    resolveFacilitatorConfig({ environment: 'staging', facilitatorUrl: '  http://127.0.0.1:8788/  ' }).url,
    'http://127.0.0.1:8788',
    'trailing slash + whitespace normalized away',
  );
  eq(
    resolveFacilitatorConfig({ environment: 'staging', facilitatorUrl: 'http://127.0.0.1:8788' }).url,
    'http://127.0.0.1:8788',
    'plain URL unchanged',
  );
});

test('16. resolveFacilitatorConfigFromEnv reads AGENTTRUST_ENV + AGENTTRUST_FACILITATOR_URL', () => {
  const resolved = resolveFacilitatorConfigFromEnv({
    AGENTTRUST_ENV: 'staging',
    AGENTTRUST_FACILITATOR_URL: 'http://127.0.0.1:8788',
  });
  eq(resolved.environment, 'staging', 'env read');
  eq(resolved.url, 'http://127.0.0.1:8788', 'URL read');
  // Unrelated variables are ignored.
  eq(
    resolveFacilitatorConfigFromEnv({
      AGENTTRUST_ENV: 'staging',
      AGENTTRUST_FACILITATOR_URL: 'http://127.0.0.1:8788',
      AGENTTRUST_PAIRING_PORT: '4518',
      NODE_ENV: 'test',
    }).url,
    'http://127.0.0.1:8788',
    'unrelated vars ignored',
  );
});

// ─── 5. Subprocess helpers ──────────────────────────────────────────────────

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

/**
 * Env for a launcher subprocess: inherit the ambient environment, but
 * ALWAYS strip AGENTTRUST_ENV / AGENTTRUST_FACILITATOR_URL first, then
 * apply the test's overrides. A leaked ambient value must never turn
 * an "absent configuration" case into a configured one.
 */
function launcherEnv(overrides: Record<string, string>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env['AGENTTRUST_ENV'];
  delete env['AGENTTRUST_FACILITATOR_URL'];
  delete env['AGENTTRUST_X402_PAY_TO'];
  // Fail-closed role rule: the resource server needs an explicit
  // non-owner provider recipient even in isolation tests.
  return { ...env, AGENTTRUST_X402_PAY_TO: '4MyVHYbRkAU6fqQsoSDzni6mrVz1KEvhDJoMVmDmrCgPBD8b7S', AGENTTRUST_OWNER_PRIMARY_ACCOUNT: '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf', ...overrides };
}

interface Spawned {
  child: ChildProcess;
  stdout: () => string;
  stderr: () => string;
}

function spawnScript(script: string, args: string[], env: Record<string, string | undefined>): Spawned {
  const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', script, ...args], {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout?.on('data', (d) => {
    out += String(d);
  });
  child.stderr?.on('data', (d) => {
    err += String(d);
  });
  return { child, stdout: () => out, stderr: () => err };
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already exited */
      }
      resolve(null);
    }, timeoutMs);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function waitForOutput(
  spawned: Spawned,
  needle: string,
  timeoutMs: number,
): Promise<boolean> {
  const started = Date.now();
  for (;;) {
    if (spawned.stdout().includes(needle) || spawned.stderr().includes(needle)) return true;
    if (spawned.child.exitCode !== null) return false;
    if (Date.now() - started > timeoutMs) return false;
    await new Promise((r) => setTimeout(r, 200));
  }
}

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'staging-facilitator-isolation-'));
}

// ─── 6. Subprocess: pairing server ──────────────────────────────────────────

test('17. pairing server: staging + no URL → exit 1, names AGENTTRUST_FACILITATOR_URL', async () => {
  const dir = tmpDir();
  const port = await freePort();
  const { child, stdout, stderr } = spawnScript(PAIRING_SCRIPT, [], launcherEnv({
    AGENTTRUST_ENV: 'staging',
    AGENTTRUST_STATE_DB: join(dir, 'state.db'),
    AGENTTRUST_WALLET_DB: join(dir, 'wallets.db'),
    AGENTTRUST_PAIRING_PORT: String(port),
  }));
  try {
    const code = await waitForExit(child, 30_000);
    eq(code, 1, 'exits 1 (did not hang, did not start)');
    ok(stderr().includes('pairing server failed to start'), 'startup-failure line on stderr');
    ok(stderr().includes('AGENTTRUST_FACILITATOR_URL'), 'error names the missing variable');
    ok(!stdout().includes('AgentTrust pairing server on http'), 'server never started listening');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('18. pairing server: staging + 8787 → exit 1, names the production facilitator', async () => {
  const dir = tmpDir();
  const port = await freePort();
  const { child, stdout, stderr } = spawnScript(PAIRING_SCRIPT, [], launcherEnv({
    AGENTTRUST_ENV: 'staging',
    AGENTTRUST_FACILITATOR_URL: 'http://127.0.0.1:8787',
    AGENTTRUST_STATE_DB: join(dir, 'state.db'),
    AGENTTRUST_WALLET_DB: join(dir, 'wallets.db'),
    AGENTTRUST_PAIRING_PORT: String(port),
  }));
  try {
    const code = await waitForExit(child, 30_000);
    eq(code, 1, 'exits 1');
    ok(stderr().includes('production facilitator'), 'error names the production facilitator');
    ok(stderr().includes('8787'), 'error names the production port');
    ok(!stdout().includes('AgentTrust pairing server on http'), 'server never started listening');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('19. pairing server: no env + no URL → exit 1 (absent config never defaults to production)', async () => {
  const dir = tmpDir();
  const port = await freePort();
  const { child, stdout, stderr } = spawnScript(PAIRING_SCRIPT, [], launcherEnv({
    AGENTTRUST_STATE_DB: join(dir, 'state.db'),
    AGENTTRUST_WALLET_DB: join(dir, 'wallets.db'),
    AGENTTRUST_PAIRING_PORT: String(port),
  }));
  try {
    const code = await waitForExit(child, 30_000);
    eq(code, 1, 'exits 1');
    ok(stderr().includes('AGENTTRUST_FACILITATOR_URL'), 'error names the missing variable');
    ok(!stdout().includes('AgentTrust pairing server on http'), 'server never started listening');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('20. pairing server: staging + malformed URL → exit 1', async () => {
  const dir = tmpDir();
  const port = await freePort();
  const { child, stdout, stderr } = spawnScript(PAIRING_SCRIPT, [], launcherEnv({
    AGENTTRUST_ENV: 'staging',
    AGENTTRUST_FACILITATOR_URL: 'not-a-url',
    AGENTTRUST_STATE_DB: join(dir, 'state.db'),
    AGENTTRUST_WALLET_DB: join(dir, 'wallets.db'),
    AGENTTRUST_PAIRING_PORT: String(port),
  }));
  try {
    const code = await waitForExit(child, 30_000);
    eq(code, 1, 'exits 1');
    ok(stderr().includes('AGENTTRUST_FACILITATOR_URL'), 'error names the malformed variable');
    ok(!stdout().includes('AgentTrust pairing server on http'), 'server never started listening');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('21. pairing server: staging + 8788 passes the config check (fails later at the uid gate, not the facilitator)', async () => {
  const dir = tmpDir();
  const port = await freePort();
  // A random 64-hex secret (generated here, never a real secret) so the
  // launcher reaches the signing-service uid gate instead of the secret
  // check. The launcher exits before the signing service spawns, so the
  // secret is never used to sign anything.
  const secret = randomBytes(32).toString('hex');
  const { child, stdout, stderr } = spawnScript(PAIRING_SCRIPT, [], launcherEnv({
    AGENTTRUST_ENV: 'staging',
    AGENTTRUST_FACILITATOR_URL: 'http://127.0.0.1:8788',
    AGENTTRUST_SIGNING_ALLOWED_UID: '0',
    AGENTTRUST_STATE_DB: join(dir, 'state.db'),
    AGENTTRUST_WALLET_DB: join(dir, 'wallets.db'),
    AGENTTRUST_PAIRING_PORT: String(port),
    AGENT_SIGNING_SECRET: secret,
  }));
  try {
    const code = await waitForExit(child, 30_000);
    eq(code, 1, 'exits 1 (as root: the signing service refuses uid 0)');
    ok(!stderr().includes('AGENTTRUST_FACILITATOR_URL'), 'no facilitator config error — the config was accepted');
    ok(!stdout().includes('facilitator: UNREACHABLE at http://127.0.0.1:8787'), 'never probed the production facilitator');
    // The failure is the signing-service uid gate (run as root), which
    // runs AFTER the facilitator config check — so the config passed.
    ok(stderr().includes('allowedUid'), 'failure is the signing-service uid gate (got 0)');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 7. Subprocess: resource server ─────────────────────────────────────────

test('22. resource server: staging + real mode + no URL → exit 1, before any probe', async () => {
  const dir = tmpDir();
  const port = await freePort();
  const { child, stderr } = spawnScript(RESOURCE_SCRIPT, [], launcherEnv({
    AGENTTRUST_ENV: 'staging',
    AGENTTRUST_X402_HOST: '127.0.0.1',
    AGENTTRUST_X402_PORT: String(port),
    AGENTTRUST_DISCOVERY_DB: join(dir, 'discovery.db'),
  }));
  try {
    const code = await waitForExit(child, 30_000);
    eq(code, 1, 'exits 1');
    ok(stderr().includes('AGENTTRUST_FACILITATOR_URL'), 'error names the missing variable');
    ok(!stderr().includes('facilitator probe failed'), 'the config check fired before any probe');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('23. resource server: staging + 8788 reaches the probe (config accepted, facilitator unreachable)', async () => {
  const dir = tmpDir();
  const port = await freePort();
  const deadFacilitatorPort = await freePort();
  const { child, stderr } = spawnScript(RESOURCE_SCRIPT, [], launcherEnv({
    AGENTTRUST_ENV: 'staging',
    AGENTTRUST_FACILITATOR_URL: `http://127.0.0.1:${deadFacilitatorPort}`,
    AGENTTRUST_X402_HOST: '127.0.0.1',
    AGENTTRUST_X402_PORT: String(port),
    AGENTTRUST_DISCOVERY_DB: join(dir, 'discovery.db'),
  }));
  try {
    // Real mode probes the facilitator at startup and exits 2 when the
    // probe fails. Exit 2 (not 1) + 'facilitator probe failed' proves
    // the config was accepted and the server tried the STAGING URL —
    // never production.
    const code = await waitForExit(child, 30_000);
    eq(code, 2, 'exits 2 (facilitator probe failed — real mode, unchanged)');
    ok(stderr().includes('facilitator probe failed'), 'the probe ran and failed');
    ok(stderr().includes(String(deadFacilitatorPort)), 'the probe targeted the staging URL');
    ok(!stderr().includes('AGENTTRUST_FACILITATOR_URL'), 'no facilitator config error');
    ok(!stderr().includes(':8787'), 'never probed the production port');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 8. Subprocess: A2A server ──────────────────────────────────────────────

test('24. a2a server: staging + --facilitator-url 8787 → exit 1', async () => {
  const dir = tmpDir();
  const port = await freePort();
  const { child, stdout, stderr } = spawnScript(A2A_SCRIPT, [
    '--port', String(port),
    '--agent-id', '1004',
    '--state-db', join(dir, 'state.db'),
    '--facilitator-url', 'http://127.0.0.1:8787',
  ], launcherEnv({ AGENTTRUST_ENV: 'staging' }));
  try {
    const code = await waitForExit(child, 30_000);
    eq(code, 1, 'exits 1');
    ok(stderr().includes('production facilitator'), 'error names the production facilitator');
    ok(!stdout().includes('a2a server: ready'), 'server never became ready');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('25. a2a server: no --facilitator-url + no env var → exit 1', async () => {
  const dir = tmpDir();
  const port = await freePort();
  const { child, stdout, stderr } = spawnScript(A2A_SCRIPT, [
    '--port', String(port),
    '--agent-id', '1004',
    '--state-db', join(dir, 'state.db'),
  ], launcherEnv({}));
  try {
    const code = await waitForExit(child, 30_000);
    eq(code, 1, 'exits 1');
    ok(stderr().includes('AGENTTRUST_FACILITATOR_URL'), 'error names the missing variable');
    ok(!stdout().includes('a2a server: ready'), 'server never became ready');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('26. a2a server: explicit non-production URL starts and serves (no env needed)', async () => {
  const dir = tmpDir();
  const port = await freePort();
  const deadFacilitatorPort = await freePort();
  const spawned = spawnScript(A2A_SCRIPT, [
    '--port', String(port),
    '--agent-id', '1004',
    '--state-db', join(dir, 'state.db'),
    '--facilitator-url', `http://127.0.0.1:${deadFacilitatorPort}`,
  ], launcherEnv({}));
  try {
    ok(await waitForOutput(spawned, 'a2a server: ready', 30_000), 'server became ready');
    ok(spawned.stdout().includes('facilitator environment=undeclared'), 'environment is undeclared (explicit URL is enough)');
    ok(spawned.stdout().includes(`facilitator UNREACHABLE at http://127.0.0.1:${deadFacilitatorPort}`), 'probe targeted the given URL');
    ok(!spawned.stdout().includes(':8787'), 'never touched the production port');
    ok(spawned.stdout().includes('echo — free — advertised'), 'free skill advertised');
  } finally {
    if (spawned.child.exitCode === null) spawned.child.kill('SIGTERM');
    await waitForExit(spawned.child, 10_000);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('27. a2a server: staging + 8788 starts and serves', async () => {
  const dir = tmpDir();
  const port = await freePort();
  const deadFacilitatorPort = await freePort();
  const spawned = spawnScript(A2A_SCRIPT, [
    '--port', String(port),
    '--agent-id', '1004',
    '--state-db', join(dir, 'state.db'),
    '--facilitator-url', `http://127.0.0.1:${deadFacilitatorPort}`,
  ], launcherEnv({ AGENTTRUST_ENV: 'staging' }));
  try {
    ok(await waitForOutput(spawned, 'a2a server: ready', 30_000), 'server became ready');
    ok(spawned.stdout().includes('facilitator environment=staging'), 'environment is staging');
    ok(spawned.stdout().includes(`facilitator UNREACHABLE at http://127.0.0.1:${deadFacilitatorPort}`), 'probe targeted the staging URL');
    ok(!spawned.stdout().includes(':8787'), 'never touched the production port');
  } finally {
    if (spawned.child.exitCode === null) spawned.child.kill('SIGTERM');
    await waitForExit(spawned.child, 10_000);
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── runner ─────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}`);
    console.log(`     ${e instanceof Error ? e.message : e}`);
  }
}
console.log(`\nstaging-facilitator-isolation: ${passed}/${passed + failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
