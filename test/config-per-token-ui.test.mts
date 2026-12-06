/**
 * Per-token owner gates: the three owner-authorization gates must read
 * GET /api/config?agentId=<target token>, never the bare /api/config —
 * the bare read reports the DEFAULT agent's authorizer, so a gate for
 * any other token would check the wrong owner.
 *
 * Rules pinned here:
 *   - ownerProvisionEligibility asks /api/config?agentId=<form id> and
 *     enforces the returned ownerPrimaryAccount for THAT token: the
 *     #1004 owner is a mismatch for #1500, and vice versa;
 *   - separateOwnerAuthorization and renderWalletOwnerAuthorization
 *     read the same per-token config;
 *   - fetchPairingConfig keeps the bare /api/config read: it is the
 *     global config (default agent id, network), not a per-token gate.
 *
 * Behaviour is proven by running ownerProvisionEligibility in a
 * capability-free session against a stubbed apiJsonTimeout that
 * records the exact paths requested. The other two gates need a live
 * wallet provider / DOM, so they are pinned by source.
 *
 * Fixture owners are the live ones: #1004 owner 4dWn…, #1500 owner
 * 3o2g…. No chain, no broadcast, no signing.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/config-per-token-ui.test.mts
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, ok, notOk } from './helpers.mjs';
import { CapabilityFreeSession } from './vm-sandbox.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'web', 'prototype-v5-6.html'), 'utf8');

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function extractFunctionSource(name: string): string {
  const start = html.indexOf(`function ${name}(`);
  ok(start >= 0, `function ${name} exists`);
  let depth = 0;
  for (let j = html.indexOf('{', start); j < html.length; j++) {
    if (html[j] === '{') depth++;
    else if (html[j] === '}') {
      depth--;
      if (depth === 0) return html.slice(start, j + 1);
    }
  }
  throw new Error(`unbalanced function ${name}`);
}

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const OWNER_1004 = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const OWNER_1500 = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';

const config1004 = { status: 200, body: { ok: true, ownerPrimaryAccount: OWNER_1004, network: CAIP2 } };
const config1500 = { status: 200, body: { ok: true, ownerPrimaryAccount: OWNER_1500, network: CAIP2 } };
const authorized = { status: 200, body: { ok: true, authorized: true } };
const notAuthorized = { status: 200, body: { ok: true, authorized: false } };

function tableFor(owner: string, agentId: string, auth: Record<string, unknown>) {
  return {
    [`/api/config?agentId=${agentId}`]: agentId === '1500' ? config1500 : config1004,
    [`/api/owner/authorization?walletAddress=${encodeURIComponent(owner)}&agentId=${agentId}`]: auth,
  };
}

// ── behaviour session (stubbed apiJsonTimeout inside the VM) ─────────────

const PREAMBLE = `
const __counters = { apiJsonTimeout: {} };
async function apiJsonTimeout(path) {
  __counters.apiJsonTimeout[path] = (__counters.apiJsonTimeout[path] || 0) + 1;
  const table = __state.configTable || {};
  const entry = table[path];
  if (entry !== undefined && entry !== null && entry.__error === true) throw new Error(entry.message || 'api_unreachable');
  if (!entry) throw new Error('api_unreachable');
  return entry;
}
function __snapshot() {
  return { apiJsonTimeoutCalls: __counters.apiJsonTimeout };
}
function __resetApiCounters() {
  __counters.apiJsonTimeout = {};
  return JSON.stringify({ ok: true });
}
`;

const session = new CapabilityFreeSession({
  sources: [
    PREAMBLE,
    'async ' + extractFunctionSource('ownerProvisionEligibility'),
  ],
  exports: ['ownerProvisionEligibility'],
  free: ['apiJsonTimeout'],
  controls: ['__resetApiCounters'],
});

const callsFor = (path: string) => {
  const snap = session.snapshot() as { apiJsonTimeoutCalls?: Record<string, number> };
  return snap.apiJsonTimeoutCalls?.[path] ?? 0;
};
const callEligibility = async (owner: unknown, agentId: string, table: Record<string, unknown>) => {
  session.control('__resetApiCounters');
  session.setState({ configTable: table });
  const r = await session.callAsync('ownerProvisionEligibility', [owner, agentId]);
  if (r.error) throw new Error(String(r.error));
  return r.value as Record<string, unknown>;
};

const owner1500 = { account: OWNER_1500, state: 'session-active', network: CAIP2 };
const owner1004 = { account: OWNER_1004, state: 'session-active', network: CAIP2 };

test('01. eligibility for #1500 reads the #1500 config and passes its owner', async () => {
  const out = await callEligibility(owner1500, '1500', tableFor(OWNER_1500, '1500', authorized));
  eq(out.ok, true, 'eligible');
  eq(out.agentId, '1500', 'agent id carried');
  eq(callsFor('/api/config?agentId=1500'), 1, 'per-token config read');
  eq(callsFor('/api/config'), 0, 'bare config never read');
  eq(callsFor(`/api/owner/authorization?walletAddress=${encodeURIComponent(OWNER_1500)}&agentId=1500`), 1, 'per-token authorization read');
});

test('02. eligibility for #1500 rejects the #1004 owner as a mismatch', async () => {
  // With a bare /api/config read this would have passed: the bare read
  // reports the #1004 owner. The per-token read reports 3o2g…, so the
  // #1004 owner must fail the gate.
  const out = await callEligibility(owner1004, '1500', tableFor(OWNER_1004, '1500', authorized));
  eq(out.ok, false, 'not eligible');
  eq(out.reason, 'owner_account_mismatch', 'mismatch reason');
  eq(callsFor('/api/config?agentId=1500'), 1, 'per-token config read');
});

test('03. eligibility for #1004 reads the #1004 config and passes its owner', async () => {
  const out = await callEligibility(owner1004, '1004', tableFor(OWNER_1004, '1004', authorized));
  eq(out.ok, true, 'eligible');
  eq(callsFor('/api/config?agentId=1004'), 1, 'per-token config read');
  eq(callsFor('/api/config'), 0, 'bare config never read');
});

test('04. eligibility fails closed without an active session or a valid agent id', async () => {
  const noSession = await callEligibility({ account: OWNER_1500, state: 'disconnected', network: CAIP2 }, '1500', tableFor(OWNER_1500, '1500', authorized));
  eq(noSession.reason, 'no_active_owner_session', 'no session reason');
  eq(callsFor('/api/config?agentId=1500'), 0, 'no config read without a session');
  const badId = await callEligibility(owner1500, 'abc', tableFor(OWNER_1500, 'abc', authorized));
  eq(badId.reason, 'invalid_agent_id', 'bad id reason');
  eq(callsFor('/api/config?agentId=abc'), 0, 'no config read for a bad id');
});

test('05. eligibility reports an unauthorized owner without passing', async () => {
  const out = await callEligibility(owner1500, '1500', tableFor(OWNER_1500, '1500', notAuthorized));
  eq(out.ok, false, 'not eligible');
  eq(out.reason, 'owner_not_authorized', 'not-authorized reason');
});

// ── static: the other two gates + the intentional bare read ──────────────

test('06. separateOwnerAuthorization reads the per-token config for the form agent', () => {
  const src = extractFunctionSource('separateOwnerAuthorization');
  ok(src.includes("apiJsonTimeout('/api/config?agentId=' + encodeURIComponent(targetAgentId))"), 'per-token config read');
  notOk(src.includes("apiJsonTimeout('/api/config')"), 'no bare config read left');
  ok(src.includes('String(cfgRes.body.ownerPrimaryAccount)'), 'expected signer still comes from the config');
});

test('07. renderWalletOwnerAuthorization reads the per-token config for its target', () => {
  const src = extractFunctionSource('renderWalletOwnerAuthorization');
  ok(src.includes("apiJsonTimeout('/api/config?agentId=' + encodeURIComponent(targetAgentId))"), 'per-token config read');
  notOk(src.includes("apiJsonTimeout('/api/config')"), 'no bare config read left');
  ok(src.includes("formAgentId() || String(ctx.wallet.agentId || '')"), 'target is the form agent or the wallet agent');
});

test('08. fetchPairingConfig keeps the bare global config read on purpose', () => {
  const src = extractFunctionSource('fetchPairingConfig');
  ok(src.includes("apiJsonTimeout('/api/config', undefined, 8000)"), 'global config read stays bare');
  notOk(src.includes('agentId='), 'global config read takes no agent');
});

// ── runner ──────────────────────────────────────────────────────────────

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
console.log(`\nconfig-per-token-ui: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
