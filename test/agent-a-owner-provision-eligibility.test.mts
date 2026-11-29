/** Owner authorization may unlock provisioning without provider re-pairing.
 *  Agent ID is dynamic: the id the user entered in the Create Agent form
 *  is the authorization target. No launcher restart, no owner signing,
 *  no provisioning, no payment, no database mutation. */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, ok } from './helpers.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'web', 'prototype-v5-6.html'), 'utf8');
const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const OWNER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const PROVIDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function extractFunctionSource(name: string): string {
  const fnStart = html.indexOf(`function ${name}(`);
  ok(fnStart >= 0, `function ${name} exists`);
  const start = html.slice(Math.max(0, fnStart - 6), fnStart) === 'async ' ? fnStart - 6 : fnStart;
  let depth = 0;
  for (let j = html.indexOf('{', fnStart); j < html.length; j++) {
    if (html[j] === '{') depth++;
    else if (html[j] === '}') {
      depth--;
      if (depth === 0) return html.slice(start, j + 1);
    }
  }
  throw new Error(`unbalanced function ${name}`);
}

function loadEligibility() {
  const src = extractFunctionSource('ownerProvisionEligibility');
  return new Function('apiJsonTimeout', `return (${src});`) as any;
}

function ownerObj(account = OWNER, agentId = '1004', state = 'connected-unverified') {
  return { account, network: CAIP2, agentId, state };
}

// api stub: authorization answered per agent id; records the authorization urls asked.
function makeApi(authorizedByAgent: Record<string, boolean>, cfgOwner = OWNER) {
  const authUrls: string[] = [];
  const api = async (path: string) => {
    if (path === '/api/config') return { status: 200, body: { ok: true, network: CAIP2, defaultAgentId: '1004', ownerPrimaryAccount: cfgOwner, providerAccount: PROVIDER } };
    if (path.startsWith('/api/owner/authorization')) {
      authUrls.push(path);
      const m = path.match(/agentId=([^&]*)/);
      const id = m ? decodeURIComponent(m[1]) : '';
      return { status: 200, body: { ok: true, authorized: authorizedByAgent[id] === true } };
    }
    throw new Error('unexpected path ' + path);
  };
  return { api, authUrls };
}

test('01. connected owner + server authorization is enough to provision', async () => {
  const fn = loadEligibility();
  const { api } = makeApi({ '1004': true });
  const r = await fn(api)(ownerObj(), '1004');
  eq(r.ok, true, 'eligible without a pairing session');
});

test('02. server says not authorized → provisioning refused', async () => {
  const fn = loadEligibility();
  const { api } = makeApi({ '1004': false });
  const r = await fn(api)(ownerObj(), '1004');
  eq(r.ok, false, 'refused');
  eq(r.reason, 'owner_not_authorized', 'named reason');
});

test('03. wrong account never qualifies', async () => {
  const fn = loadEligibility();
  const { api } = makeApi({ '1004': true });
  const r = await fn(api)(ownerObj(PROVIDER), '1004');
  eq(r.ok, false, 'provider not eligible');
});

test('04. disconnected wallet never qualifies', async () => {
  const fn = loadEligibility();
  const { api } = makeApi({ '1004': true });
  const r = await fn(api)(ownerObj(OWNER, '1004', 'disconnected'), '1004');
  eq(r.ok, false, 'disconnected refused');
});

// --- Dynamic Agent ID (Agent B readiness) ---

test('05. agent 1005 asks the server for authorization of 1005, not 1004', async () => {
  const fn = loadEligibility();
  const { api, authUrls } = makeApi({ '1005': true });
  const r = await fn(api)(ownerObj(), '1005');
  eq(r.ok, true, 'eligible for 1005 when server authorizes 1005');
  eq(authUrls.length, 1, 'exactly one authorization read');
  ok(authUrls[0].includes('agentId=1005'), 'authorization read is for 1005');
  ok(!authUrls[0].includes('agentId=1004'), 'authorization read is NOT for 1004');
});

test('06. agent 1005 refused when the owner is not authorized for 1005', async () => {
  const fn = loadEligibility();
  const { api } = makeApi({ '1004': true, '1005': false });
  const r = await fn(api)(ownerObj(), '1005');
  eq(r.ok, false, 'refused for 1005');
  eq(r.reason, 'owner_not_authorized', 'named reason for 1005');
});

test('07. changing the id does not reuse the previous id authorization status', async () => {
  const fn = loadEligibility();
  const { api } = makeApi({ '1004': true, '1005': false });
  const r1004 = await fn(api)(ownerObj(), '1004');
  eq(r1004.ok, true, '1004 authorized');
  const r1005 = await fn(api)(ownerObj(), '1005');
  eq(r1005.ok, false, '1005 not authorized despite 1004 being authorized');
  eq(r1005.reason, 'owner_not_authorized', 'named reason for 1005');
});

test('08. non-numeric agent id is rejected before any server read', async () => {
  const fn = loadEligibility();
  const { api, authUrls } = makeApi({ '1004': true });
  const r = await fn(api)(ownerObj(), 'agent-b');
  eq(r.ok, false, 'refused');
  eq(r.reason, 'invalid_agent_id', 'named reason');
  eq(authUrls.length, 0, 'no server read for an invalid id');
});

test('09. session agent id does not gate the target id', async () => {
  const fn = loadEligibility();
  const { api, authUrls } = makeApi({ '1005': true });
  // Owner connected as agent 1004 (session), creating agent 1005.
  const r = await fn(api)(ownerObj(OWNER, '1004'), '1005');
  eq(r.ok, true, 'eligible for 1005 even though the session is 1004');
  ok(authUrls[0].includes('agentId=1005'), 'authorization read is for the target 1005');
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (err) { failed++; console.error(`FAIL ${name}`); console.error(err); }
}
console.log(`\nagent-a-owner-provision-eligibility: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
