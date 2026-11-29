/**
 * Create Agent & Provision Wallet message + authorization gating (Testnet).
 *
 * `createAgentAndProvision` is extracted VERBATIM from web/prototype-v5-6.html
 * and executed in a sandbox with fake DOM + fetch. No launcher restart,
 * no owner signing, no provisioning, no payment, no database mutation.
 *
 * Proves: the UI distinguishes a newly created wallet (created: true)
 * from a reused one (created: false), and provisioning never starts
 * when the owner is not authorized for the Agent ID entered.
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, ok, notOk } from './helpers.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'web', 'prototype-v5-6.html'), 'utf8');

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const OWNER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';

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

function makeEl(id: string) {
  return { id, hidden: true, textContent: '', innerHTML: '', value: '' };
}

type ApiCall = { path: string; body?: any };

function makeSandbox(opts: {
  authorizedByAgent: Record<string, boolean>;
  provisionCreated: boolean;
  provisionWalletId: string;
  sessionAgentId?: string;
  explicitId?: boolean;
}) {
  const els: Record<string, any> = {};
  for (const id of ['create-agent-status', 'create-agent-id-input']) els[id] = makeEl(id);
  els['create-agent-id-input'].value = '1004';
  const doc = { getElementById: (id: string) => els[id] ?? null };
  const calls: ApiCall[] = [];
  const api = async (path: string, init?: any) => {
    calls.push({ path, body: init?.body ? JSON.parse(init.body) : undefined });
    if (path === '/api/config') return { status: 200, body: { ok: true, network: CAIP2, defaultAgentId: '1004', ownerPrimaryAccount: OWNER, providerAccount: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d' } };
    if (path.startsWith('/api/owner/authorization')) {
      const m = path.match(/agentId=([^&]*)/);
      const id = m ? decodeURIComponent(m[1]) : '';
      return { status: 200, body: { ok: true, authorized: opts.authorizedByAgent[id] === true } };
    }
    if (path === '/api/challenge') return { status: 200, body: { ok: true, challengeId: 'c'.repeat(64), message: 'pair challenge' } };
    if (path === '/api/pair') return { status: 200, body: { ok: true } };
    if (path === '/api/wallet/challenge') return { status: 200, body: { ok: true, challengeId: 'p'.repeat(64), message: 'provision challenge' } };
    if (path === '/api/wallet/provision') {
      return { status: 200, body: { ok: true, created: opts.provisionCreated, wallet: { walletId: opts.provisionWalletId, status: 'active' } } };
    }
    throw new Error('unexpected path ' + path);
  };
  const ownerIdentity = () => ({ account: OWNER, network: CAIP2, agentId: opts.sessionAgentId ?? '1004', state: 'session-active' });
  const signOwnerMessage = async () => ({ signature: 'fake' });
  const escapeHtml = new Function(`return (${extractFunctionSource('escapeHtml')});`)() as (v: unknown) => string;
  const eligibilitySrc = extractFunctionSource('ownerProvisionEligibility');
  const ownerProvisionEligibility = new Function('apiJsonTimeout', `return (${eligibilitySrc});`)(api);
  let loadAgentsCalls = 0;
  const loadAgentsPage = async () => { loadAgentsCalls++; };
  const createSrc = extractFunctionSource('createAgentAndProvision');
  const factory = new Function(
    'document', 'apiJsonTimeout', 'ownerIdentity', 'ownerProvisionEligibility', 'signOwnerMessage', 'escapeHtml', 'confirmedAccountAddress', 'loadAgentsPage', 'createAgentIdExplicit',
    `return (${createSrc});`,
  ) as any;
  // No confirmed on-chain account yet, so the pending-deployment suffix is shown.
  // createAgentIdExplicit mirrors the form input handler: true when the
  // user typed the Agent ID (all tests below do), false for the guard test.
  const fn = factory(doc, api, ownerIdentity, ownerProvisionEligibility, signOwnerMessage, escapeHtml, () => null, loadAgentsPage, opts.explicitId ?? true);
  return { fn, calls, els, loadAgentsCalls: () => loadAgentsCalls };
}

test('40. created:true is announced as a new wallet', async () => {
  const s = makeSandbox({ authorizedByAgent: { '1004': true }, provisionCreated: true, provisionWalletId: 'w_new123' });
  await s.fn('1004');
  const msg = String(s.els['create-agent-status'].innerHTML);
  ok(msg.includes('created'), 'message says created');
  ok(msg.includes('w_new123'), 'message names the new wallet');
  ok(msg.includes('provisioned'), 'message says provisioned');
  notOk(msg.includes('reusing'), 'message does not say reusing');
  notOk(msg.includes('No new wallet was created'), 'message does not deny creation');
  ok(s.calls.some((c) => c.path === '/api/wallet/provision'), 'provision endpoint called');
});

test('41. created:false is announced as a reuse, never as a new wallet', async () => {
  const s = makeSandbox({ authorizedByAgent: { '1004': true }, provisionCreated: false, provisionWalletId: 'w_10d170ca7938666a2fcf26e4' });
  await s.fn('1004');
  const msg = String(s.els['create-agent-status'].innerHTML);
  ok(msg.includes('already has a wallet'), 'message says the agent already has a wallet');
  ok(msg.includes('reusing existing wallet'), 'message says reusing');
  ok(msg.includes('w_10d170ca7938666a2fcf26e4'), 'message names the reused wallet');
  ok(msg.includes('No new wallet was created'), 'message states no new wallet was created');
  notOk(msg.includes('Agent #1004 created'), 'message does NOT claim a creation');
});

test('42. owner not authorized for 1005 stops before any pairing or provisioning', async () => {
  const s = makeSandbox({ authorizedByAgent: { '1004': true, '1005': false }, provisionCreated: true, provisionWalletId: 'w_new123' });
  await s.fn('1005');
  const msg = String(s.els['create-agent-status'].innerHTML);
  ok(msg.includes('agent #1005'), 'refusal names agent 1005');
  ok(msg.includes('not active'), 'refusal says authorization is not active');
  notOk(s.calls.some((c) => c.path === '/api/challenge'), 'no pairing challenge when not authorized');
  notOk(s.calls.some((c) => c.path === '/api/pair'), 'no pair when not authorized');
  notOk(s.calls.some((c) => c.path === '/api/wallet/provision'), 'no provision when not authorized');
  eq(s.loadAgentsCalls(), 0, 'agent list not refreshed after a refused create');
});

test('43. owner authorized for 1005 provisions 1005 (session still 1004)', async () => {
  const s = makeSandbox({ authorizedByAgent: { '1004': true, '1005': true }, provisionCreated: true, provisionWalletId: 'w_new1005', sessionAgentId: '1004' });
  await s.fn('1005');
  const msg = String(s.els['create-agent-status'].innerHTML);
  ok(msg.includes('Agent #1005 created'), 'message names agent 1005 as created');
  ok(msg.includes('w_new1005'), 'message names the new wallet');
  const prov = s.calls.find((c) => c.path === '/api/wallet/provision');
  ok(prov, 'provision endpoint called for 1005');
  eq(prov!.body.agentId, '1005', 'provision request carries agent 1005');
  eq(s.loadAgentsCalls(), 1, 'agent list refreshed after a successful create');
});

test('44. no explicitly typed Agent ID stops before any pairing or provisioning', async () => {
  const s = makeSandbox({ authorizedByAgent: { '1004': true }, provisionCreated: true, provisionWalletId: 'w_new123', explicitId: false });
  await s.fn('1004');
  ok(String(s.els['create-agent-status'].innerHTML).includes('Select an agent explicitly'), 'user told to type the Agent ID explicitly');
  eq(s.calls.length, 0, 'no API call without an explicitly typed ID');
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (err) { failed++; console.error(`FAIL ${name}`); console.error(err); }
}
console.log(`\nagent-a-create-agent-provision-message: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
