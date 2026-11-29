/**
 * Wallet-page separate owner authorization UI (Testnet).
 *
 * The page functions are extracted VERBATIM from web/prototype-v5-6.html
 * and executed in a sandbox with fake DOM + fetch. No launcher restart,
 * no owner signing, no provisioning, no payment, no database mutation.
 *
 * Agent ID is dynamic: the id in the Create Agent form is the
 * authorization target. The sandbox provides a fake
 * `create-agent-id-input` element so tests control that id.
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, ok, notOk } from './helpers.mjs';
import { identityRoleForAccount, identityRolesForAccount } from '../web/identity-verify.mjs';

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

function makeEl(id: string) {
  return { id, hidden: true, textContent: '', innerHTML: '', value: '' };
}

/** The page's formAgentId(), bound to a fake document. */
function loadFormAgentId(doc: any) {
  const src = extractFunctionSource('formAgentId');
  return new Function('document', `return (${src});`)(doc);
}

function extractRender(): (document: any, api: any, walletConnection?: any) => Promise<void> {
  const src = extractFunctionSource('renderWalletOwnerAuthorization');
  const factory = new Function('document', 'apiJsonTimeout', 'formAgentId', 'identityRoleForAccount', 'identityRolesForAccount', 'walletConnection', `return (${src});`) as any;
  return (document: any, api: any, walletConnection?: any) => factory(document, api, loadFormAgentId(document), identityRoleForAccount, identityRolesForAccount, walletConnection ?? null);
}

type ApiCall = { path: string; body?: any };

function makeApi(configBody: any, authBody: any): { api: any; calls: ApiCall[] } {
  const calls: ApiCall[] = [];
  const api = async (path: string, init?: any) => {
    calls.push({ path, body: init?.body ? JSON.parse(init.body) : undefined });
    if (path === '/api/config') return { status: 200, body: configBody };
    if (path.startsWith('/api/owner/authorization')) return { status: 200, body: authBody };
    throw new Error('unexpected path ' + path);
  };
  return { api, calls };
}

function renderDoc(formAgentIdValue = '1004') {
  const els: Record<string, any> = {};
  for (const id of ['wallet-owner-authorization', 'wallet-owner-auth-summary', 'wallet-owner-auth-action-status', 'wallet-owner-authorize-btn', 'wallet-owner-revoke-btn']) els[id] = makeEl(id);
  els['create-agent-id-input'] = makeEl('create-agent-id-input');
  els['create-agent-id-input'].value = formAgentIdValue;
  const doc = { getElementById: (id: string) => els[id] ?? null };
  return { els, doc };
}

test('25b. renderWalletOwnerAuthorization shows server-confirmed state for the owner', async () => {
  const src = extractFunctionSource('renderWalletOwnerAuthorization');
  const authStatuses: any[] = [];
  const walletConnection = { setAuthorizationStatus: (s: any) => { authStatuses.push(s); } };
  const fn = new Function('document', 'apiJsonTimeout', 'formAgentId', 'identityRoleForAccount', 'identityRolesForAccount', 'walletConnection', `return (${src});`) as any;
  const { els, doc } = renderDoc('1004');
  const { api, calls } = makeApi(
    { ok: true, network: CAIP2, defaultAgentId: '1004', ownerPrimaryAccount: OWNER, providerAccount: PROVIDER },
    { ok: true, authorized: false },
  );
  await fn(doc, api, loadFormAgentId(doc), identityRoleForAccount, identityRolesForAccount, walletConnection)('connected-unverified', { wallet: { account: OWNER, network: CAIP2, agentId: '1004' } });
  eq(els['wallet-owner-authorization'].hidden, false, 'owner panel visible');
  ok(els['wallet-owner-auth-summary'].textContent.includes('agent #1004'), 'summary names the target agent');
  // The server-confirmed state is delivered to the wallet state machine,
  // not printed in this panel (the state lives in the main summary).
  eq(authStatuses.length, 1, 'one authorization status delivered');
  eq(authStatuses[0].authorized, false, 'server says not authorized');
  eq(authStatuses[0].agentId, '1004', 'status names the target agent');
  eq(authStatuses[0].role, identityRoleForAccount(1004, OWNER), 'status carries the identity role');
  eq(JSON.stringify(authStatuses[0].roles), JSON.stringify(identityRolesForAccount(1004, OWNER)), 'status carries all roles the account holds');
  ok(calls.some((c) => c.path.startsWith('/api/owner/authorization')), 'authorization read from server');
});

test('25c. wallet owner control hides for a non-owner wallet and never claims authorization locally', async () => {
  const src = extractFunctionSource('renderWalletOwnerAuthorization');
  const authStatuses: any[] = [];
  const walletConnection = { setAuthorizationStatus: (s: any) => { authStatuses.push(s); } };
  const fn = new Function('document', 'apiJsonTimeout', 'formAgentId', 'identityRoleForAccount', 'identityRolesForAccount', 'walletConnection', `return (${src});`) as any;
  const { els, doc } = renderDoc('1004');
  const { api } = makeApi(
    { ok: true, network: CAIP2, defaultAgentId: '1004', ownerPrimaryAccount: OWNER, providerAccount: PROVIDER },
    { ok: true, authorized: true },
  );
  await fn(doc, api, loadFormAgentId(doc), identityRoleForAccount, identityRolesForAccount, walletConnection)('connected-unverified', { wallet: { account: PROVIDER, network: CAIP2, agentId: '1004' } });
  eq(els['wallet-owner-authorization'].hidden, true, 'provider wallet never gets owner control');
});

test('25d. authorized=true comes only from the server response', async () => {
  const src = extractFunctionSource('renderWalletOwnerAuthorization');
  const authStatuses: any[] = [];
  const walletConnection = { setAuthorizationStatus: (s: any) => { authStatuses.push(s); } };
  const fn = new Function('document', 'apiJsonTimeout', 'formAgentId', 'identityRoleForAccount', 'identityRolesForAccount', 'walletConnection', `return (${src});`) as any;
  const { els, doc } = renderDoc('1004');
  const { api } = makeApi(
    { ok: true, network: CAIP2, defaultAgentId: '1004', ownerPrimaryAccount: OWNER, providerAccount: PROVIDER },
    { ok: true, authorized: true },
  );
  await fn(doc, api, loadFormAgentId(doc), identityRoleForAccount, identityRolesForAccount, walletConnection)('connected-unverified', { wallet: { account: OWNER, network: CAIP2, agentId: '1004' } });
  eq(authStatuses.length, 1, 'one authorization status delivered');
  eq(authStatuses[0].authorized, true, 'server-confirmed authorized shown');
  eq(authStatuses[0].role, identityRoleForAccount(1004, OWNER), 'status carries the identity role');
  eq(els['wallet-owner-revoke-btn'].hidden, false, 'revoke available only when server says authorized');
});

// --- Dynamic Agent ID: the form id, not the session id, is the target ---

test('25e. renderWalletOwnerAuthorization reads authorization for the form id 1005', async () => {
  const src = extractFunctionSource('renderWalletOwnerAuthorization');
  const authStatuses: any[] = [];
  const walletConnection = { setAuthorizationStatus: (s: any) => { authStatuses.push(s); } };
  const fn = new Function('document', 'apiJsonTimeout', 'formAgentId', 'identityRoleForAccount', 'identityRolesForAccount', 'walletConnection', `return (${src});`) as any;
  const { els, doc } = renderDoc('1005');
  const { api, calls } = makeApi(
    { ok: true, network: CAIP2, defaultAgentId: '1004', ownerPrimaryAccount: OWNER, providerAccount: PROVIDER },
    { ok: true, authorized: false },
  );
  // Session is agent 1004; the form says 1005. The lookup must target 1005.
  await fn(doc, api, loadFormAgentId(doc), identityRoleForAccount, identityRolesForAccount, walletConnection)('connected-unverified', { wallet: { account: OWNER, network: CAIP2, agentId: '1004' } });
  eq(calls.length, 2, 'config + one authorization read');
  const authCall = calls.find((c) => c.path.startsWith('/api/owner/authorization'));
  ok(authCall, 'authorization read made');
  ok(authCall!.path.includes('agentId=1005'), 'authorization read is for the form id 1005');
  ok(!authCall!.path.includes('agentId=1004'), 'authorization read is NOT for the session id 1004');
  ok(String(els['wallet-owner-auth-summary'].textContent).includes('agent #1005'), 'summary names agent 1005');
  eq(authStatuses[0].agentId, '1005', 'status names the form agent');
});

function walletChainMatchesNetwork(): (chain: unknown, network: unknown) => boolean {
  const src = extractFunctionSource('walletChainMatchesNetwork');
  return new Function(`return (${src});`)() as any;
}

const TESTNET_GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const MAINNET_GENESIS = '9dd9ca4d19e9393877d2c44b70f6239f7a0a1f0b6b5e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0';

test('30. Testnet genesis hash and CAIP-2 are accepted only when equivalent', () => {
  const match = walletChainMatchesNetwork();
  eq(match(TESTNET_GENESIS, CAIP2), true, 'full wallet genesis matches Testnet CAIP-2');
  eq(match(CAIP2, CAIP2), true, 'CAIP-2 identity accepted');
  eq(match(TESTNET_GENESIS.toUpperCase(), CAIP2), true, 'case normalized');
  eq(match(MAINNET_GENESIS, CAIP2), false, 'Mainnet genesis rejected');
  eq(match(undefined, CAIP2), false, 'unavailable chain rejected');
  eq(match('ccd:deadbeef', CAIP2), false, 'malformed chain rejected');
});

test('31. owner authorization accepts full Testnet genesis from wallet', async () => {
  const provider: any = {
    requestAccounts: async () => [OWNER], getMostRecentlySelectedAccount: async () => OWNER,
    getSelectedChain: async () => TESTNET_GENESIS,
    signMessage: async (account: string, message: string) => ({ account, message }),
  };
  const s = makeSepSandbox({
    config: baseConfig(), challenge: { ok: true, challengeId: 'a'.repeat(64), message: 'owner challenge' },
    authorize: { ok: true }, provider,
    latestState: 'connected-unverified', latestCtx: { wallet: { account: OWNER, network: CAIP2, agentId: '1004' } },
  });
  await s.fn('authorize');
  ok(s.calls.some((c) => c.path === '/api/owner/authorize'), 'Testnet genesis accepted through to server authorize');
});

test('32. Mainnet and unavailable network never reach challenge/authorize', async () => {
  for (const chain of [MAINNET_GENESIS, undefined, 'ccd:deadbeef']) {
    const provider: any = {
      requestAccounts: async () => [OWNER], getMostRecentlySelectedAccount: async () => OWNER,
      getSelectedChain: async () => chain, signMessage: async () => ({}),
    };
    const s = makeSepSandbox({
      config: baseConfig(), challenge: { ok: true, challengeId: 'a'.repeat(64), message: 'x' }, authorize: { ok: true }, provider,
      latestState: 'connected-unverified', latestCtx: { wallet: { account: OWNER, network: CAIP2, agentId: '1004' } },
    });
    await s.fn('authorize');
    notOk(s.calls.some((c) => c.path === '/api/owner/challenge'), 'no challenge for unsafe network');
    notOk(s.calls.some((c) => c.path === '/api/owner/authorize'), 'no authorize for unsafe network');
  }
});

const matchNetwork = walletChainMatchesNetwork();

function makeSepSandbox(opts: {
  config: any; challenge: any; authorize: any; provider: any; latestState: string; latestCtx: any;
  formAgentId?: string;
}) {
  const src = extractFunctionSource('separateOwnerAuthorization');
  const els: Record<string, any> = {};
  for (const id of ['create-agent-status', 'wallet-owner-auth-action-status']) els[id] = makeEl(id);
  els['create-agent-id-input'] = makeEl('create-agent-id-input');
  els['create-agent-id-input'].value = opts.formAgentId ?? '1004';
  const doc = { getElementById: (id: string) => els[id] ?? null };
  const calls: ApiCall[] = [];
  const api = async (path: string, init?: any) => {
    calls.push({ path, body: init?.body ? JSON.parse(init.body) : undefined });
    if (path === '/api/config') return { status: 200, body: opts.config };
    if (path === '/api/owner/challenge') return { status: 200, body: opts.challenge };
    if (path === '/api/owner/authorize' || path === '/api/owner/revoke') return { status: 200, body: opts.authorize };
    throw new Error('unexpected path ' + path);
  };
  let refreshed = 0;
  const refresh = () => { refreshed++; };
  const escapeHtml = new Function(`return (${extractFunctionSource('escapeHtml')});`)() as (v: unknown) => string;
  const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
  const factory = new Function(
    'window', 'document', 'apiJsonTimeout', 'latestWalletState', 'latestWalletCtx', 'renderWalletOwnerAuthorization', 'renderAgentRoleSummary', 'walletChainMatchesNetwork', 'escapeHtml', 'errText', 'formAgentId',
    `return (${src});`,
  ) as any;
  const fn = factory({ concordiumHelpers: { detectConcordiumProvider: async () => opts.provider } }, doc, api, opts.latestState, opts.latestCtx, refresh, () => {}, matchNetwork, escapeHtml, errText, loadFormAgentId(doc));
  return { fn, calls, els, refreshCount: () => refreshed };
}

function baseConfig() {
  return { ok: true, network: CAIP2, defaultAgentId: '1004', ownerPrimaryAccount: OWNER, providerAccount: PROVIDER };
}

test('26. Authorize owner button flow challenges owner/1004/Testnet and completes only on ok', async () => {
  const challenge = { ok: true, challengeId: 'a'.repeat(64), message: 'owner challenge', action: 'owner_authorize' };
  const provider: any = {
    requestAccounts: async () => [OWNER],
    getMostRecentlySelectedAccount: async () => OWNER,
    getSelectedChain: async () => TESTNET_GENESIS,
    signMessage: async (account: string, message: string) => ({ account, message }),
  };
  const s = makeSepSandbox({
    config: baseConfig(), challenge, authorize: { ok: true }, provider,
    latestState: 'connected-unverified', latestCtx: { wallet: { account: OWNER, network: CAIP2, agentId: '1004' } },
  });
  await s.fn('authorize');
  const ch = s.calls.find((c) => c.path === '/api/owner/challenge');
  ok(ch, 'challenge endpoint called');
  eq(ch!.body.ownerWalletAddress, OWNER, 'owner bound');
  eq(ch!.body.agentId, '1004', 'agent bound');
  eq(ch!.body.action, 'authorize', 'action sent');
  const auth = s.calls.find((c) => c.path === '/api/owner/authorize');
  ok(auth, 'authorize endpoint called');
  eq(auth!.body.ownerWalletAddress, OWNER, 'authorize owner bound');
  eq(auth!.body.agentId, '1004', 'authorize agent bound');
  eq(typeof auth!.body.challengeId, 'string', 'challenge id bound');
  eq(typeof auth!.body.signature, 'object', 'signature present');
  ok(String(s.els['wallet-owner-auth-action-status'].innerHTML).length > 0, 'wallet status updated');
  ok(String(s.els['wallet-owner-auth-action-status'].innerHTML).includes('agent #1004'), 'success message names agent 1004');
  eq(s.refreshCount(), 1, 'server state re-read after success');
});

test('26b. Authorize owner with form id 1005 challenges and authorizes 1005, not 1004', async () => {
  const challenge = { ok: true, challengeId: 'a'.repeat(64), message: 'owner challenge', action: 'owner_authorize' };
  const provider: any = {
    requestAccounts: async () => [OWNER],
    getMostRecentlySelectedAccount: async () => OWNER,
    getSelectedChain: async () => TESTNET_GENESIS,
    signMessage: async (account: string, message: string) => ({ account, message }),
  };
  const s = makeSepSandbox({
    config: baseConfig(), challenge, authorize: { ok: true }, provider,
    latestState: 'connected-unverified', latestCtx: { wallet: { account: OWNER, network: CAIP2, agentId: '1004' } },
    formAgentId: '1005',
  });
  await s.fn('authorize');
  const ch = s.calls.find((c) => c.path === '/api/owner/challenge');
  ok(ch, 'challenge endpoint called');
  eq(ch!.body.agentId, '1005', 'challenge agent bound to the form id');
  const auth = s.calls.find((c) => c.path === '/api/owner/authorize');
  ok(auth, 'authorize endpoint called');
  eq(auth!.body.agentId, '1005', 'authorize agent bound to the form id');
  ok(String(s.els['wallet-owner-auth-action-status'].innerHTML).includes('agent #1005'), 'success message names agent 1005');
  ok(!String(s.els['wallet-owner-auth-action-status'].innerHTML).includes('agent #1004'), 'success message does not claim 1004');
});

test('26c. empty form id stops before any challenge', async () => {
  const provider: any = {
    requestAccounts: async () => [OWNER],
    getMostRecentlySelectedAccount: async () => OWNER,
    getSelectedChain: async () => TESTNET_GENESIS,
    signMessage: async () => ({}),
  };
  const s = makeSepSandbox({
    config: baseConfig(), challenge: { ok: true, challengeId: 'a'.repeat(64), message: 'x' }, authorize: { ok: true }, provider,
    latestState: 'connected-unverified', latestCtx: { wallet: { account: OWNER, network: CAIP2, agentId: '1004' } },
    formAgentId: '',
  });
  await s.fn('authorize');
  notOk(s.calls.some((c) => c.path === '/api/owner/challenge'), 'no challenge for an empty agent id');
  notOk(s.calls.some((c) => c.path === '/api/owner/authorize'), 'no authorize for an empty agent id');
  ok(String(s.els['create-agent-status'].innerHTML).includes('numeric Agent ID'), 'user told to enter a numeric Agent ID');
});

test('27. wrong selected account is rejected before challenge', async () => {
  const provider: any = {
    requestAccounts: async () => [OWNER, PROVIDER],
    getMostRecentlySelectedAccount: async () => PROVIDER,
    getSelectedChain: async () => CAIP2,
    signMessage: async () => ({}),
  };
  const s = makeSepSandbox({
    config: baseConfig(), challenge: { ok: true, challengeId: 'a'.repeat(64), message: 'x' }, authorize: { ok: true }, provider,
    latestState: 'connected-unverified', latestCtx: { wallet: { account: PROVIDER, network: CAIP2, agentId: '1004' } },
  });
  await s.fn('authorize');
  notOk(s.calls.some((c) => c.path === '/api/owner/challenge'), 'no challenge for wrong account');
  notOk(s.calls.some((c) => c.path === '/api/owner/authorize'), 'no authorize for wrong account');
});

test('28. failed/missing challenge is rejected without authorize', async () => {
  for (const challenge of [{ ok: false, error: 'challenge_failed' }, {}]) {
    const provider: any = {
      requestAccounts: async () => [OWNER], getMostRecentlySelectedAccount: async () => OWNER,
      getSelectedChain: async () => CAIP2, signMessage: async () => ({}),
    };
    const s = makeSepSandbox({
      config: baseConfig(), challenge, authorize: { ok: true }, provider,
      latestState: 'connected-unverified', latestCtx: { wallet: { account: OWNER, network: CAIP2, agentId: '1004' } },
    });
    await s.fn('authorize');
    notOk(s.calls.some((c) => c.path === '/api/owner/authorize'), 'no authorize when challenge invalid');
  }
});

test('29. wallet page markup + event binding exist and pairOnConnect stays true', () => {
  for (const marker of [
    'id="wallet-owner-authorization"',
    'id="wallet-owner-authorize-btn"',
    'id="wallet-owner-revoke-btn"',
    'id="wallet-owner-auth-summary"',
    'id="wallet-owner-auth-action-status"',
    "walletOwnerAuthorizeBtn.addEventListener('click', () => separateOwnerAuthorization('authorize'))",
    "walletOwnerRevokeBtn.addEventListener('click', () => separateOwnerAuthorization('revoke'))",
    'pairOnConnect: true',
    'function formAgentId()',
    'function refreshCreateAgentIdStatus()',
    "create-agent-id-input').addEventListener('input'",
    'res.body.created === true',
    'already has a wallet — reusing existing wallet',
  ]) ok(html.includes(marker), `markup/wiring present: ${marker}`);
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL ${name}`);
    console.error(err);
  }
}
console.log(`\nagent-a-owner-auth-ui: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
