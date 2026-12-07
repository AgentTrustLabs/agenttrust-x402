/**
 * Payment-recipient configuration guard — regression tests.
 *
 * Covers the fail-closed guard in `src/core/walletRoles.ts`
 * (`agreedPayToProblem` / `assertAgreedPayTo`) and its wiring into
 * both launchers (`scripts/pairing-server.mts`,
 * `scripts/x402-resource-server.mts`):
 *
 *   1. The guard passes on the agreed recipient.
 *   2. The guard fails closed on a mismatched recipient — including
 *      an arbitrary well-formed address in no forbidden role, which
 *      the role-only check does not reject, so the agreed-value
 *      comparison is the deciding check.
 *   3. The guard fails closed on an absent/unconfigured recipient
 *      and on a recipient in a wrong role (operator grantor, sponsor, retired).
 *   4. The registry-advertised recipient fails the guard, and the
 *      same requirement built with the agreed recipient passes.
 *   5. Launcher level: the pairing server refuses to start on an
 *      unagreed recipient (and with the variable unset — there is no
 *      default recipient) and proceeds past the guard on the agreed
 *      one; the resource server refuses an explicitly configured
 *      unagreed recipient in mock mode, starts in mock mode on the
 *      agreed recipient, and with the variable unset serves a mock
 *      402 naming the agreed recipient.
 *
 * The guard never rewrites an address and never supplies a fallback:
 * every refusal names the env var and the reason, and the operator
 * fixes it by setting AGENTTRUST_X402_PAY_TO explicitly.
 *
 * Offline: unit checks are pure; launcher checks spawn the scripts
 * on loopback with temp state dirs and a dead node/facilitator, so
 * no real server, facilitator, or chain node is ever contacted and
 * no payment is attempted. No keys, secrets, or seed phrases.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/payto-config-guard.test.mts
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, ok, notOk, throws } from './helpers.mjs';
import {
  PROVIDER_PAY_TO,
  OPERATOR_GRANTOR,
  SPONSOR_FEE_PAYER,
  RETIRED_HISTORICAL_PAY_TO,
  providerPayToProblem,
  agreedPayToProblem,
  assertAgreedPayTo,
  isSameAccount,
} from '../src/core/walletRoles.js';
import { AGENTTRUST_PAY_TO, agenttrustServiceInput } from '../src/discovery/firstProvider.js';
import { buildServicePaymentRequirements } from '../src/discovery/registry.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// A well-formed address in no forbidden role — the former pairing
// server unset-env default (the launcher now has no default at all).
// The role-only check accepts it; only the agreed-value comparison
// rejects it.
const PAIRING_DEFAULT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
// An arbitrary well-formed address in no forbidden role.
const OTHER_ACCOUNT = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';

// ─── 1. Agreed configuration passes ─────────────────────────────────────────

test('guard passes on the agreed recipient', () => {
  eq(agreedPayToProblem(PROVIDER_PAY_TO), null, 'exact agreed value passes');
  eq(agreedPayToProblem(`  ${PROVIDER_PAY_TO}  `), null, 'surrounding whitespace is trimmed and passes');
  assertAgreedPayTo(PROVIDER_PAY_TO);
});

test('account equality is byte-exact (Concordium addresses are case-sensitive base58)', () => {
  ok(isSameAccount(PROVIDER_PAY_TO, PROVIDER_PAY_TO), 'identical values match');
  ok(isSameAccount(`  ${PROVIDER_PAY_TO}  `, PROVIDER_PAY_TO), 'surrounding whitespace is trimmed');
  notOk(isSameAccount(PROVIDER_PAY_TO.replace('W', 'w'), PROVIDER_PAY_TO), 'a case-variant does not match');
  notOk(isSameAccount(PROVIDER_PAY_TO, OTHER_ACCOUNT), 'different accounts do not match');
  notOk(isSameAccount(undefined, PROVIDER_PAY_TO), 'non-strings do not match');
});

test('guard rejects a case-variant of the agreed recipient', () => {
  // Same letters, one case flipped: a different account, so the
  // agreed-value comparison must refuse it instead of folding case.
  const variant = PROVIDER_PAY_TO.replace('W', 'w');
  notOk(variant === PROVIDER_PAY_TO, 'the variant really differs from the agreed recipient');
  eq(
    agreedPayToProblem(variant),
    'provider payTo does not match the agreed provider recipient',
    'case-variant is a mismatch, not the agreed recipient',
  );
  throws(() => assertAgreedPayTo(variant), 'does not match', 'throwing form rejects the case-variant');
  // A case-variant of a wrong-role address is still refused — it just
  // fails on the mismatch instead of the role, because it names a
  // different account than the role address.
  eq(
    agreedPayToProblem(OPERATOR_GRANTOR.replace('g', 'G')),
    'provider payTo does not match the agreed provider recipient',
    'case-variant of the operator grantor account is not the grantor, and not the agreed recipient either',
  );
});

// ─── 2. Mismatch fails closed ───────────────────────────────────────────────

test('guard fails closed on a mismatched recipient', () => {
  eq(
    agreedPayToProblem(OTHER_ACCOUNT),
    'provider payTo does not match the agreed provider recipient',
    'an unrelated well-formed address fails with the mismatch reason',
  );
  throws(
    () => assertAgreedPayTo(OTHER_ACCOUNT),
    'AGENTTRUST_X402_PAY_TO',
    'throwing form names the env var to fix',
  );
  throws(
    () => assertAgreedPayTo(OTHER_ACCOUNT),
    'does not match the agreed provider recipient',
    'throwing form carries the mismatch reason',
  );
});

test('guard fails closed on an address in no forbidden role — and the role-only check alone would not', () => {
  // This is the load-bearing case: providerPayToProblem accepts the
  // address (it is not the owner, the sponsor, or the retired
  // recipient), so without the agreed-value comparison the guard
  // would let the configuration through.
  eq(providerPayToProblem(PAIRING_DEFAULT), null, 'role-only check accepts the address');
  eq(
    agreedPayToProblem(PAIRING_DEFAULT),
    'provider payTo does not match the agreed provider recipient',
    'agreed-value check rejects it',
  );
  throws(() => assertAgreedPayTo(PAIRING_DEFAULT), 'does not match', 'throwing form rejects it');
});

// ─── 3. Absent / wrong-role configuration fails closed ──────────────────────

test('guard fails closed on an absent or unconfigured recipient', () => {
  for (const absent of [undefined, null, '', '   ', 123] as const) {
    eq(agreedPayToProblem(absent), 'provider payTo is not configured', `${JSON.stringify(absent)} → not configured`);
    throws(() => assertAgreedPayTo(absent), 'not configured', `${JSON.stringify(absent)} throws`);
  }
});

test('guard fails closed on a recipient in a wrong role, with the role reason', () => {
  eq(agreedPayToProblem(OPERATOR_GRANTOR), 'provider payTo is the operator grantor', 'operator grantor fails');
  eq(agreedPayToProblem(SPONSOR_FEE_PAYER), 'provider payTo is the sponsor / fee payer', 'sponsor fails');
  eq(
    agreedPayToProblem(RETIRED_HISTORICAL_PAY_TO),
    'provider payTo is the retired historical payTo',
    'retired recipient fails',
  );
  // The role reasons surface verbatim through the agreed check, i.e.
  // the guard wires the existing role validator in rather than
  // re-implementing it.
  eq(providerPayToProblem(OPERATOR_GRANTOR), agreedPayToProblem(OPERATOR_GRANTOR), 'grantor reason is the role reason');
  eq(providerPayToProblem(SPONSOR_FEE_PAYER), agreedPayToProblem(SPONSOR_FEE_PAYER), 'sponsor reason is the role reason');
  eq(
    providerPayToProblem(RETIRED_HISTORICAL_PAY_TO),
    agreedPayToProblem(RETIRED_HISTORICAL_PAY_TO),
    'retired reason is the role reason',
  );
});

// ─── 4. Registry-advertised recipient ───────────────────────────────────────

test('registry-advertised recipient is the agreed recipient and passes the guard', () => {
  const advertised = buildServicePaymentRequirements(
    agenttrustServiceInput('https://example.com/protected') as never,
  );
  eq(advertised.payTo, AGENTTRUST_PAY_TO, 'registry input advertises its own recipient');
  eq(advertised.payTo, PROVIDER_PAY_TO, 'the advertised recipient is the agreed recipient');
  eq(agreedPayToProblem(advertised.payTo), null, 'advertised recipient passes the guard');
  // A registry record advertising any other recipient still fails it.
  const otherInput = agenttrustServiceInput('https://example.com/protected');
  const other = buildServicePaymentRequirements({
    ...otherInput,
    pricing: { ...otherInput.pricing, payTo: OTHER_ACCOUNT },
  } as never);
  eq(other.payTo, OTHER_ACCOUNT, 'other requirement carries the other recipient');
  notOk(agreedPayToProblem(other.payTo) === null, 'other recipient fails the guard');
});

// ─── launcher harness ───────────────────────────────────────────────────────

const PAIRING_SCRIPT = new URL('../scripts/pairing-server.mts', import.meta.url).pathname;
const RESOURCE_SCRIPT = new URL('../scripts/x402-resource-server.mts', import.meta.url).pathname;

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

interface Spawned {
  child: ChildProcess;
  getOut: () => string;
}

/** Spawn a launcher with an explicit env (no inherited payTo). */
function spawnLauncher(script: string, env: Record<string, string | undefined>): Spawned {
  const merged: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) merged[k] = v;
  }
  delete merged['AGENTTRUST_X402_PAY_TO'];
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete merged[k];
    else merged[k] = v;
  }
  const child = spawn(process.execPath, ['--import', 'tsx', script], {
    env: merged,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout?.on('data', (d) => { out += String(d); });
  child.stderr?.on('data', (d) => { out += String(d); });
  return { child, getOut: () => out };
}

async function waitForExit(child: ChildProcess, deadlineMs: number): Promise<number | null> {
  const started = Date.now();
  for (;;) {
    if (child.exitCode !== null) return child.exitCode;
    if (Date.now() - started > deadlineMs) return null;
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function waitForHttp(url: string, child: ChildProcess, deadlineMs: number): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`launcher exited early with code ${child.exitCode}`);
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

function kill(child: ChildProcess): void {
  if (child.exitCode === null) child.kill('SIGKILL');
}

// ─── 5. Pairing-server launcher ─────────────────────────────────────────────

test('pairing server refuses to start with the payTo env unset', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'payto-guard-pairing-'));
  const port = await freePort();
  const { child, getOut } = spawnLauncher(PAIRING_SCRIPT, {
    AGENTTRUST_PAIRING_HOST: '127.0.0.1',
    // PR2: the local agent identity is required (no default agent).
    AGENTTRUST_PAIRING_AGENT_ID: '1004',
    AGENTTRUST_PAIRING_PORT: String(port),
    AGENTTRUST_STATE_DB: join(dir, 'state.db'),
    AGENTTRUST_WALLET_DB: join(dir, 'wallets.db'),
    AGENTTRUST_VAULT_DIR: join(dir, 'vault'),
  });
  try {
    const code = await waitForExit(child, 20_000);
    eq(code, 1, 'exits 1 (startup refusal)');
    const out = getOut();
    ok(out.includes('AGENTTRUST_X402_PAY_TO'), 'refusal names the env var to fix');
    // No default recipient: an unset variable refuses as unconfigured,
    // not as a mismatch against a former literal default.
    ok(out.includes('provider payTo is not configured'), 'refusal carries the unconfigured reason');
    notOk(out.includes('pairing server on http://'), 'server never announced a listen address');
  } finally {
    kill(child);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pairing server refuses to start on an explicitly configured sponsor recipient', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'payto-guard-pairing-'));
  const port = await freePort();
  const { child, getOut } = spawnLauncher(PAIRING_SCRIPT, {
    AGENTTRUST_PAIRING_HOST: '127.0.0.1',
    // PR2: the local agent identity is required (no default agent).
    AGENTTRUST_PAIRING_AGENT_ID: '1004',
    AGENTTRUST_PAIRING_PORT: String(port),
    AGENTTRUST_X402_PAY_TO: SPONSOR_FEE_PAYER,
    AGENTTRUST_STATE_DB: join(dir, 'state.db'),
    AGENTTRUST_WALLET_DB: join(dir, 'wallets.db'),
    AGENTTRUST_VAULT_DIR: join(dir, 'vault'),
  });
  try {
    const code = await waitForExit(child, 20_000);
    eq(code, 1, 'exits 1 (startup refusal)');
    const out = getOut();
    ok(out.includes('AGENTTRUST_X402_PAY_TO'), 'refusal names the env var to fix');
    ok(out.includes('sponsor / fee payer'), 'refusal carries the role reason');
    notOk(out.includes('pairing server on http://'), 'server never announced a listen address');
  } finally {
    kill(child);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pairing server with the agreed recipient proceeds past the guard (fails later at the dead node, not at payTo)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'payto-guard-pairing-'));
  const port = await freePort();
  const deadNodePort = await freePort();
  const { child, getOut } = spawnLauncher(PAIRING_SCRIPT, {
    AGENTTRUST_PAIRING_HOST: '127.0.0.1',
    // PR2: the local agent identity is required (no default agent).
    AGENTTRUST_PAIRING_AGENT_ID: '1004',
    AGENTTRUST_PAIRING_PORT: String(port),
    AGENTTRUST_X402_PAY_TO: PROVIDER_PAY_TO,
    // Skip the chain-node check so startup reaches the account
    // provider's node check against a closed port instead.
    AGENTTRUST_X402_MOCK_CHAIN: '1',
    AGENTTRUST_NODE_HOST: '127.0.0.1',
    AGENTTRUST_NODE_PORT: String(deadNodePort),
    AGENTTRUST_STATE_DB: join(dir, 'state.db'),
    AGENTTRUST_WALLET_DB: join(dir, 'wallets.db'),
    AGENTTRUST_VAULT_DIR: join(dir, 'vault'),
  });
  try {
    const code = await waitForExit(child, 30_000);
    ok(code !== 0 && code !== null, `startup stops later at the dead node (code=${code})`);
    const out = getOut();
    notOk(out.includes('AGENTTRUST_X402_PAY_TO'), 'no payTo refusal — the guard passed');
    notOk(out.includes('does not match the agreed provider recipient'), 'no mismatch reason');
    ok(out.includes('failed to start'), 'startup failed after the guard, at a later step');
  } finally {
    kill(child);
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 6. Resource-server launcher (mock mode) ────────────────────────────────

async function mockResourceEnv(over: Record<string, string | undefined> = {}): Promise<{ dir: string; port: number; env: Record<string, string | undefined> }> {
  const dir = mkdtempSync(join(tmpdir(), 'payto-guard-resource-'));
  const port = await freePort();
  const deadFacilitatorPort = await freePort();
  return {
    dir,
    port,
    env: {
      AGENTTRUST_X402_FACILITATOR_MODE: 'mock',
      AGENTTRUST_X402_ALLOW_MOCK: '1',
      AGENTTRUST_X402_HOST: '127.0.0.1',
      AGENTTRUST_X402_PORT: String(port),
      AGENTTRUST_FACILITATOR_URL: `http://127.0.0.1:${deadFacilitatorPort}`,
      AGENTTRUST_DISCOVERY_DB: join(dir, 'discovery.db'),
      NODE_ENV: 'test',
      ...over,
    },
  };
}

test('resource server in mock mode refuses an explicitly configured sponsor recipient', async () => {
  const { dir, env } = await mockResourceEnv({ AGENTTRUST_X402_PAY_TO: SPONSOR_FEE_PAYER });
  const { child, getOut } = spawnLauncher(RESOURCE_SCRIPT, env);
  try {
    const code = await waitForExit(child, 20_000);
    eq(code, 1, 'exits 1 (startup refusal)');
    const out = getOut();
    ok(out.includes('AGENTTRUST_X402_PAY_TO'), 'refusal names the env var to fix');
    ok(out.includes('sponsor / fee payer'), 'refusal carries the role reason');
    notOk(out.includes('resource server on http://'), 'server never announced a listen address');
  } finally {
    kill(child);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resource server in mock mode starts on the agreed recipient and serves a 402 naming it', async () => {
  const { dir, port, env } = await mockResourceEnv({ AGENTTRUST_X402_PAY_TO: PROVIDER_PAY_TO });
  const { child, getOut } = spawnLauncher(RESOURCE_SCRIPT, env);
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitForHttp(`${base}/protected`, child, 20_000);
    ok(child.exitCode === null, 'server is still running');
    const challenge = await fetch(`${base}/protected`);
    eq(challenge.status, 402, 'challenge status');
    const body = await challenge.text();
    ok(body.includes(PROVIDER_PAY_TO), '402 challenge names the agreed recipient');
    notOk(getOut().includes('AGENTTRUST_X402_PAY_TO'), 'no payTo refusal in startup output');
  } finally {
    kill(child);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resource server in mock mode with the payTo env unset still starts (mock chain can never finalize)', async () => {
  const { dir, port, env } = await mockResourceEnv();
  const { child } = spawnLauncher(RESOURCE_SCRIPT, env);
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitForHttp(`${base}/protected`, child, 20_000);
    ok(child.exitCode === null, 'server is still running');
    const challenge = await fetch(`${base}/protected`);
    eq(challenge.status, 402, 'challenge status');
    ok(
      (await challenge.text()).includes(PROVIDER_PAY_TO),
      'unset-env mock 402 names the agreed recipient, never a retired one',
    );
    eq((await fetch(`${base}/api/services`)).status, 200, 'Discovery list status');
  } finally {
    kill(child);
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
console.log(`\npayto-config-guard: ${passed}/${passed + failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
