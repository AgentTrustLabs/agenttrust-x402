/**
 * Wallet page — four separate statuses (Phase 2 fix).
 *
 * The old single "CONNECTED — UNVERIFIED" badge folded three different
 * facts (extension connected, no Path S record, no pairing session) into
 * one label, and the Verify button said "owner identity" even for an
 * operator. These tests pin the split:
 *
 *   WALLET       — extension connection only (deriveWalletStatuses)
 *   IDENTITY     — Path S record only (VERIFIED / REJECTED / UNVERIFIED)
 *   PAIRING      — pairing session only (ACTIVE / NOT PAIRED / FAILED…)
 *   AUTHORIZATION — GET /api/owner/authorization result only
 *                   (authorizationStatusLabel); an operator is never
 *                   labeled an owner.
 *
 * Plus the #/agents discovery facts: owner 3o2g… sees 1500 as OWNER,
 * owner 4dWn… sees 1004 as OWNER with operator 3o2g… known, and the
 * operator-not-owner cannot discover the operated agent via the
 * owner-indexed discovery source (documented limitation — the test
 * asserts the honest behaviour, not the wish).
 *
 * UNIT/MOCK ONLY: fake provider, fake fetch, fake DOM. No browser, no
 * real wallet, no network, no transaction, no signature by a real key.
 * The pairing-FAILED wiring test drives the real verifyAndPair guard
 * (challenge 404 → CHALLENGE_FAILED) with a fake fetch — no pairing is
 * completed and no signature is requested.
 */

import { eq, ok, notOk } from './helpers.mjs';
import { readFileSync } from 'node:fs';
import {
  deriveWalletStatuses,
  authorizationStatusLabel,
  authorizationShortLabel,
  shortAccountAddress,
  networkDisplayName,
  walletAgentContextText,
  verifyButtonView,
  headerWalletView,
  bindWalletUI,
} from '../web/wallet-connect.mjs';
import { discoverAgents } from '../web/discovery.mjs';
import {
  OWNER_3O2G,
  OWNER_4DWN,
  buildMockFetch,
  buildAuthChecker,
} from './fixtures/wallet-discovery-fixtures.mjs';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const TESTNET_GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OPERATOR_1004 = OWNER_3O2G;
const OWNER_1004 = OWNER_4DWN;

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

const VERIFIED_IDENTITY = {
  status: 'VERIFIED',
  role: 'operator',
  agentTokenId: 1004,
  verifiedAt: '2026-11-29T05:02:47.069Z',
  verificationExpiresAt: '2027-02-27T05:02:47.069Z',
  lastError: null,
  explanation: null,
};

function ctxFor(state, over = {}) {
  return {
    state,
    lastError: null,
    notice: null,
    wallet: { account: OPERATOR_1004, chain: TESTNET_GENESIS, agentId: '1004', network: CAIP2 },
    session: null,
    challenge: null,
    identity: null,
    authorization: null,
    revocation: null,
    hasCredential: false,
    ...over,
  };
}

// ─── 1. deriveWalletStatuses ───────────────────────────────────────────────

test('01. connected-unverified splits: WALLET CONNECTED, IDENTITY UNVERIFIED, PAIRING NOT PAIRED', () => {
  const s = deriveWalletStatuses('connected-unverified', ctxFor('connected-unverified'));
  eq(s.wallet.value, 'CONNECTED', 'wallet connected');
  eq(s.identity.value, 'UNVERIFIED', 'identity unverified');
  eq(s.pairing.value, 'NOT PAIRED', 'pairing not paired');
  ok(s.wallet.source.includes('extension'), 'wallet source is the extension');
  ok(s.identity.source.includes('Path S'), 'identity source is the Path S record');
  ok(s.pairing.source.includes('/api/session'), 'pairing source is the session');
});

test('02. pairing FAILED keeps WALLET CONNECTED and carries the real failure code', () => {
  const s = deriveWalletStatuses(
    'connected-unverified',
    ctxFor('connected-unverified', { lastError: 'challenge_failed' }),
  );
  eq(s.wallet.value, 'CONNECTED', 'wallet stays connected after a failed pairing');
  eq(s.pairing.value, 'FAILED', 'pairing failed');
  eq(s.pairing.code, 'challenge_failed', 'real failure code carried');
  ok(s.pairing.detail.includes('challenge_failed'), 'detail names the code');
  ok(s.pairing.detail.includes('still connected'), 'detail says the wallet is still connected');
});

test('03. session-active: WALLET CONNECTED, PAIRING ACTIVE', () => {
  const s = deriveWalletStatuses(
    'session-active',
    ctxFor('session-active', {
      session: { id: 's1', pairingId: 'p1', status: 'active', expiresAt: 1796000000, remainingSeconds: 3600 },
    }),
  );
  eq(s.wallet.value, 'CONNECTED', 'wallet connected');
  eq(s.pairing.value, 'ACTIVE', 'pairing active');
});

test('04. disconnected: WALLET DISCONNECTED, PAIRING NONE, IDENTITY UNVERIFIED', () => {
  const s = deriveWalletStatuses('disconnected', ctxFor('disconnected', { wallet: null }));
  eq(s.wallet.value, 'DISCONNECTED', 'wallet disconnected');
  eq(s.pairing.value, 'NONE', 'no pairing');
  eq(s.identity.value, 'UNVERIFIED', 'identity unverified');
});

test('05. VERIFIED identity carries role + agent + dates + the account-control-only disclaimer', () => {
  const s = deriveWalletStatuses(
    'connected-unverified',
    ctxFor('connected-unverified', { identity: { ...VERIFIED_IDENTITY } }),
  );
  eq(s.identity.value, 'VERIFIED', 'identity verified');
  eq(s.identity.role, 'operator', 'role operator');
  eq(s.identity.agentTokenId, 1004, 'agent 1004');
  eq(s.identity.verifiedAt, '2026-11-29T05:02:47.069Z', 'verifiedAt carried');
  eq(s.identity.verificationExpiresAt, '2027-02-27T05:02:47.069Z', 'expiresAt carried');
  ok(s.identity.detail.includes('Proves control of this account only'), 'disclaimer: account control only');
  ok(s.identity.detail.includes('not KYC'), 'disclaimer: not KYC');
  ok(s.identity.detail.includes('not permission'), 'disclaimer: not permission');
  // Independence: identity VERIFIED does not imply a pairing or a wallet change.
  eq(s.wallet.value, 'CONNECTED', 'wallet independent of identity');
  eq(s.pairing.value, 'NOT PAIRED', 'pairing independent of identity');
});

test('06. REJECTED identity is still unverified, with the reason code', () => {
  const s = deriveWalletStatuses(
    'connected-unverified',
    ctxFor('connected-unverified', {
      identity: { status: 'REJECTED', role: 'operator', agentTokenId: 1004, lastError: 'invalid_signature' },
    }),
  );
  eq(s.identity.value, 'REJECTED', 'rejected shown as rejected');
  ok(s.identity.detail.includes('invalid_signature'), 'reason code in detail');
  ok(s.identity.detail.includes('Unverified'), 'rejected counts as unverified');
});

// ─── 2. authorizationStatusLabel ────────────────────────────────────────────

test('07. AUTHORIZED grant for an operator names the grant, never labels the operator an owner', () => {
  const a = authorizationStatusLabel({ authorized: true, role: 'operator', agentId: '1004', authorizedAt: 1795471072 });
  eq(a.value, 'AUTHORIZED', 'authorized');
  eq(a.role, 'operator', 'role stays operator');
  ok(a.detail.includes('IPC owner-authorization grant'), 'grant named as the IPC owner-authorization grant');
  ok(a.detail.includes('NOT identity verification'), 'grant distinguished from identity verification');
  ok(a.detail.includes('operator (operator, not owner)'), 'operator explicitly not an owner');
  notOk(a.detail.includes('owner identity'), 'never "owner identity" wording');
});

test('08. AUTHORIZED grant for a token-owner names the token-owner role', () => {
  const a = authorizationStatusLabel({ authorized: true, role: 'token-owner', agentId: '1004' });
  eq(a.value, 'AUTHORIZED', 'authorized');
  ok(a.detail.includes('token-owner'), 'token-owner role named');
});

test('09. NOT AUTHORIZED and UNKNOWN are distinct from identity state', () => {
  const denied = authorizationStatusLabel({ authorized: false, role: 'token-owner', agentId: '1004' });
  eq(denied.value, 'NOT AUTHORIZED', 'not authorized');
  ok(denied.detail.includes('no IPC owner-authorization grant'), 'no grant');
  ok(denied.detail.includes('nothing about identity verification'), 'says nothing about identity');
  const unknown = authorizationStatusLabel({});
  eq(unknown.value, 'UNKNOWN', 'unknown when the server did not answer');
  const unknownNull = authorizationStatusLabel({ authorized: null, role: 'operator', agentId: '1004' });
  eq(unknownNull.value, 'UNKNOWN', 'null authorized is unknown, not denied');
});

// ─── 3. verifyButtonView ────────────────────────────────────────────────────

test('10. verify button names the action + role, never "owner identity" for an operator', () => {
  const v = verifyButtonView('connected-unverified', ctxFor('connected-unverified'));
  eq(v.disabled, false, 'enabled for operator');
  eq(v.text, 'Verify account control — operator (agent 1004)', 'operator label');
  ok(v.title.includes('account control only'), 'title: account control only');
  const owner = verifyButtonView(
    'connected-unverified',
    ctxFor('connected-unverified', {
      wallet: { account: OWNER_1004, chain: TESTNET_GENESIS, agentId: '1004', network: CAIP2 },
    }),
  );
  eq(owner.text, 'Verify account control — token-owner (agent 1004)', 'token-owner label');
  notOk(v.text.includes('owner identity'), 'no "owner identity" wording on the operator button');
  notOk(owner.text.includes('owner identity'), 'no "owner identity" wording on the owner button');
});

test('11. verify button: disconnected and role-less states', () => {
  const off = verifyButtonView('disconnected', ctxFor('disconnected', { wallet: null }));
  eq(off.disabled, true, 'disabled when disconnected');
  eq(off.text, 'Verify account control', 'plain label when disconnected');
  eq(off.title, 'Connect the wallet first.', 'title asks to connect first');
  const noRole = verifyButtonView(
    'connected-unverified',
    ctxFor('connected-unverified', {
      wallet: { account: '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB', chain: TESTNET_GENESIS, agentId: '1004', network: CAIP2 },
    }),
  );
  eq(noRole.disabled, true, 'disabled with no role');
  ok(noRole.title.includes('no verifiable role'), 'title names the missing role');
  const busy = verifyButtonView('connected-unverified', ctxFor('connected-unverified'), true);
  eq(busy.disabled, true, 'disabled while verifying');
  eq(busy.text, 'Verifying account control…', 'verifying label');
});

// ─── 4. bindWalletUI wiring ─────────────────────────────────────────────────

function fakeEl() {
  const listeners = {};
  const el = {
    hidden: false,
    disabled: false,
    textContent: '',
    title: '',
    listeners,
    addEventListener(type, fn) {
      (listeners[type] ??= []).push(fn);
    },
    setAttribute() {},
    async click() {
      for (const fn of listeners.click ?? []) await fn();
    },
  };
  return el;
}

function setupWorld({ account, challengeStatus = 404, pairOnConnect = false, identityStatus = null } = {}) {
  const seen = [];
  const fetchFn = async (url, init) => {
    const path = String(url);
    seen.push({ method: init?.method ?? 'GET', path });
    if (path === '/api/config') {
      return { status: 200, json: async () => ({ network: CAIP2, defaultAgentId: '1004' }) };
    }
    if (path === '/api/challenge') {
      return { status: challengeStatus, json: async () => null };
    }
    if (path.startsWith('/identity/status')) {
      if (!identityStatus) return { status: 404, json: async () => null };
      return { status: 200, json: async () => identityStatus };
    }
    return { status: 404, json: async () => null };
  };
  const provider = {
    connect: async () => account,
    requestAccounts: async () => [account],
    getMostRecentlySelectedAccount: async () => account,
    getSelectedChain: async () => TESTNET_GENESIS,
    signMessage: async () => {
      throw new Error('must not sign in this test');
    },
    on() {},
    removeListener() {},
  };
  const connectButton = fakeEl();
  const disconnectButton = fakeEl();
  const verifyButton = fakeEl();
  const statusEl = fakeEl();
  let changeCount = 0;
  let latestCtx = null;
  const connection = bindWalletUI(
    { connectButton, disconnectButton, verifyButton, statusEl },
    {
      pairOnConnect,
      fetchFn,
      detectProvider: async () => provider,
      onStateChange: (_state, ctx) => {
        changeCount++;
        latestCtx = ctx;
      },
    },
  );
  return {
    connection,
    connectButton,
    verifyButton,
    statusEl,
    seen,
    changeCount: () => changeCount,
    getCtx: () => latestCtx,
  };
}

test('12. status block renders the four statuses from their own sources (operator, no pairing)', async () => {
  const w = setupWorld({ account: OPERATOR_1004 });
  await w.connectButton.click();
  eq(w.connection.getState(), 'connected-unverified', 'connected without pairing');
  const text = String(w.statusEl.textContent);
  ok(text.includes('Wallet: CONNECTED — Browser Wallet extension connection'), 'wallet line');
  ok(text.includes('Identity: UNVERIFIED — Path S identity record'), 'identity line');
  ok(text.includes('Pairing: NOT PAIRED — Pairing session'), 'pairing line');
  ok(text.includes('Authorization: UNKNOWN — IPC owner-authorization grant'), 'authorization line');
  ok(text.includes('Agent: 1004 (page context: defaultAgentId'), 'agent labeled by its source');
  notOk(text.includes('Wallet: connected-unverified'), 'old folded line is gone');
  eq(w.verifyButton.textContent, 'Verify account control — operator (agent 1004)', 'operator verify label');
});

test('13. pairing FAILED (challenge 404) keeps WALLET CONNECTED and shows the code separately', async () => {
  const w = setupWorld({ account: OPERATOR_1004, pairOnConnect: true, challengeStatus: 404 });
  await w.connectButton.click();
  eq(w.connection.getState(), 'connected-unverified', 'failed pairing lands back in connected-unverified');
  const text = String(w.statusEl.textContent);
  ok(text.includes('Wallet: CONNECTED — Browser Wallet extension connection'), 'wallet stays connected');
  ok(text.includes('Pairing: FAILED (challenge_failed)'), 'pairing failed with the real code');
  ok(w.seen.some((c) => c.path === '/api/challenge'), 'challenge was attempted');
  notOk(w.seen.some((c) => c.path === '/api/verify' || c.path === '/api/pair'), 'no verify/pair after a failed challenge');
});

test('14. setAuthorizationStatus feeds the AUTHORIZATION row and fires only on change', async () => {
  const w = setupWorld({ account: OPERATOR_1004 });
  await w.connectButton.click();
  const before = w.changeCount();
  w.connection.setAuthorizationStatus({ authorized: true, role: 'operator', agentId: '1004', authorizedAt: 1795471072 });
  ok(w.changeCount() > before, 'first report re-renders');
  ok(String(w.statusEl.textContent).includes('Authorization: AUTHORIZED'), 'authorization row shows AUTHORIZED');
  const afterFirst = w.changeCount();
  w.connection.setAuthorizationStatus({ authorized: true, role: 'operator', agentId: '1004', authorizedAt: 1795471072 });
  eq(w.changeCount(), afterFirst, 'identical report does not re-render (no loop)');
  w.connection.setAuthorizationStatus({ authorized: false, role: 'operator', agentId: '1004', authorizedAt: null });
  ok(String(w.statusEl.textContent).includes('Authorization: NOT AUTHORIZED'), 'changed report re-renders');
});

// ─── 5. discovery at #/agents ───────────────────────────────────────────────

const authBoth = buildAuthChecker({
  [`${OWNER_3O2G}:1500`]: 'authorized',
  [`${OWNER_4DWN}:1004`]: 'not_authorized',
});

test('15. discovery for 3o2g… returns Agent 1500 as OWNER (and only 1500)', async () => {
  const fetchImpl = buildMockFetch('live');
  const result = await discoverAgents(fetchImpl, {
    owner: OWNER_3O2G,
    network: 'testnet',
    caip2: CAIP2,
    checkAuthorization: authBoth,
  });
  eq(result.agents.length, 1, 'one agent');
  eq(result.agents[0].tokenId, 1500, 'agent 1500');
  eq(result.agents[0].relationship.isOwner, true, '1500 OWNER');
  eq(result.agents[0].relationship.isOperator, true, '1500 also OPERATOR (same account)');
  eq(result.agents[0].relationship.authorization, 'authorized', '1500 AUTHORIZED');
});

test('16. discovery for 4dWn… returns Agent 1004 as OWNER with operator 3o2g… known', async () => {
  const fetchImpl = buildMockFetch('live');
  const result = await discoverAgents(fetchImpl, {
    owner: OWNER_4DWN,
    network: 'testnet',
    caip2: CAIP2,
    checkAuthorization: authBoth,
  });
  eq(result.agents.length, 1, 'one agent');
  eq(result.agents[0].tokenId, 1004, 'agent 1004');
  eq(result.agents[0].relationship.isOwner, true, '1004 OWNER');
  eq(result.agents[0].relationship.isOperator, false, 'owner is not the operator');
  eq(result.agents[0].operatorAccount, OWNER_3O2G, 'operator account is 3o2g…');
  eq(result.agents[0].operatorKnown, true, 'operator known');
  eq(result.agents[0].relationship.authorization, 'not_authorized', '1004 NOT AUTHORIZED');
});

test('17. DOCUMENTED LIMITATION: operator-not-owner cannot discover the operated agent (owner-indexed source)', async () => {
  // 3o2g… OPERATES agent 1004 (role table / live badge-check), but the
  // indexer query is owner-indexed: owner=3o2g… returns only the agents
  // 3o2g… OWNS (1500). 1004 is invisible to this query — the honest
  // behaviour is to show only 1500, never to claim 1004 was found.
  const fetchImpl = buildMockFetch('live');
  const result = await discoverAgents(fetchImpl, {
    owner: OWNER_3O2G,
    network: 'testnet',
    caip2: CAIP2,
    checkAuthorization: authBoth,
  });
  const ids = result.agents.map((a) => a.tokenId);
  notOk(ids.includes(1004), '1004 NOT returned for its operator (owner-indexed limitation)');
  eq(JSON.stringify(ids), JSON.stringify([1500]), 'only owned agents listed');
});

test('18. discovery requests no signature: only indexer / badge-check / card reads', async () => {
  const fetchImpl = buildMockFetch('live');
  await discoverAgents(fetchImpl, {
    owner: OWNER_3O2G,
    network: 'testnet',
    caip2: CAIP2,
    checkAuthorization: authBoth,
  });
  ok(fetchImpl.calls.length > 0, 'discovery made read calls');
  for (const url of fetchImpl.calls) {
    ok(
      url.startsWith('https://agent-registry-indexer.concordium.com/agents') ||
        url.startsWith('https://agent-registry-mcp.concordium.com/v1/badge-check/') ||
        url.startsWith('https://api.sabokun.my.id/'),
      `read-only discovery URL: ${url}`,
    );
    notOk(/challenge|verify-signature|sign|pair/i.test(url), `no signing endpoint: ${url}`);
  }
});

// ─── 6. page source: the four-status wiring shipped in the served HTML ─────

test('19. Wallet page ships ONE main summary, agent context + My Agents link, no duplicated panels', () => {
  const html = readFileSync(new URL('../web/prototype-v5-6.html', import.meta.url), 'utf8');
  ok(html.includes('id="wallet-main-summary"'), 'main summary present');
  for (const id of ['wallet-four-wallet', 'wallet-four-identity', 'wallet-four-pairing', 'wallet-four-authorization']) {
    eq(html.split(`id="${id}"`).length - 1, 1, `four-status row present exactly once: ${id}`);
  }
  for (const id of ['wallet-four-wallet-expl', 'wallet-four-identity-expl', 'wallet-four-pairing-expl', 'wallet-four-authorization-expl']) {
    eq(html.split(`id="${id}"`).length - 1, 1, `one short explanation per status: ${id}`);
  }
  for (const id of ['wallet-session-status', 'wallet-session-note', 'wallet-field-session', 'wallet-field-address', 'wallet-field-network', 'wallet-field-agent', 'wallet-field-balance', 'wallet-field-signing', 'wallet-four-note', 'wallet-owner-auth-status']) {
    notOk(html.includes(`id="${id}"`), `duplicating panel removed: ${id}`);
  }
  ok(html.includes('id="wallet-agent-context"'), 'agent context line present');
  ok(html.includes('Identity verification context:'), 'agent context label present');
  ok(html.includes('href="#/agents"'), 'My Agents link present');
  ok(html.includes('My Agents does multi-agent discovery separately'), 'multi-agent discovery note present');
  notOk(/only agent/i.test(html), 'no "only agent" wording anywhere on the page');
  notOk(html.includes('Agent (page context: defaultAgentId)'), 'old sourced-agent label gone from the main view');
  ok(html.includes("'connected-unverified': ['CONNECTED — NOT PAIRED', 'badge-pending']"), 'badge distinguishes pairing: CONNECTED — NOT PAIRED');
  notOk(html.includes("'connected-unverified': ['CONNECTED', 'badge-pending']"), 'plain CONNECTED badge is gone for the unpaired state');
  notOk(html.includes("'connected-unverified': ['CONNECTED — UNVERIFIED'"), 'folded badge is gone');
  notOk(html.includes('CONNECTED — wallet connected, pairing not verified'), 'folded status text is gone');
  ok(html.includes('Verify account control'), 'verify button relabeled');
  notOk(html.includes('Verify owner identity'), 'old conflating verify label is gone');
  ok(html.includes('Discovery is owner-indexed'), 'operator-discovery limitation stated on the Agents page');
  ok(html.includes('NOT identity verification'), 'authorization scope note present');
});

// ─── 7. wallet UX redesign: short displays, scoped authorization, agent context ──

test('20. short account + network displays: shortened address, Testnet/Mainnet names', () => {
  eq(shortAccountAddress(OPERATOR_1004), '3o2g…y2Zf', 'shortened account');
  eq(shortAccountAddress(OWNER_1004), '4dWn…Zg4d', 'shortened owner account');
  eq(shortAccountAddress('short'), 'short', 'short values pass through');
  eq(shortAccountAddress(null), null, 'null passes through');
  eq(networkDisplayName(CAIP2), 'Testnet', 'testnet CAIP-2 reads Testnet');
  eq(networkDisplayName('ccd:9dd9ca4d19e9393877d2c44b70f89acb'), 'Mainnet', 'mainnet CAIP-2 reads Mainnet');
  eq(networkDisplayName('ccd:deadbeefdeadbeefdeadbeefdeadbeef'), 'ccd:deadbeefdeadbeefdeadbeefdeadbeef', 'unknown network returned verbatim, never guessed');
  eq(networkDisplayName(null), null, 'null network');
});

test('21. authorization short label always carries its scope (provisioning, agent #)', () => {
  eq(authorizationShortLabel({ authorized: true, role: 'operator', agentId: '1004' }), 'Provisioning authorization — Agent #1004.', 'authorized, scoped');
  eq(authorizationShortLabel({ authorized: false, role: 'operator', agentId: '1004' }), 'No provisioning authorization for Agent #1004.', 'not authorized, scoped');
  eq(authorizationShortLabel({}), 'Provisioning authorization not confirmed for this agent.', 'unknown, scoped');
  eq(authorizationShortLabel({ authorized: true, role: 'token-owner', agentId: '1500' }), 'Provisioning authorization — Agent #1500.', 'scope follows the agent, not hardcoded 1004');
  notOk(authorizationShortLabel({ authorized: true, role: 'operator', agentId: '1004' }).includes('OWNER'), 'operator grant never reads as OWNER');
});

test('22. agent context reads "Identity verification context: Agent #1004 — Operator"', () => {
  eq(
    walletAgentContextText({ role: 'operator', agentTokenId: 1004 }, '1004'),
    'Identity verification context: Agent #1004 — Operator',
    'operator context, exact string',
  );
  eq(
    walletAgentContextText({ role: 'token-owner', agentTokenId: 1004 }, '1004'),
    'Identity verification context: Agent #1004 — Token-owner',
    'token-owner context',
  );
  eq(
    walletAgentContextText({ role: 'token-owner', agentTokenId: 1500 }, '1500'),
    'Identity verification context: Agent #1500 — Token-owner',
    'context follows the record agent, not hardcoded 1004',
  );
  eq(
    walletAgentContextText({ role: null, agentTokenId: null }, '1004'),
    'Identity verification context: Agent #1004 — no verified role',
    'no role, agent known',
  );
  eq(
    walletAgentContextText(null, null),
    'Identity verification context: no agent connected',
    'nothing connected',
  );
});

test('23. Advanced Details is collapsed by default and holds the diagnostics, timestamps and endpoints', () => {
  const html = readFileSync(new URL('../web/prototype-v5-6.html', import.meta.url), 'utf8');
  const open = html.match(/<details[^>]*id="wallet-advanced-details"[^>]*>/);
  ok(open, 'Advanced Details block present');
  notOk(/\bopen\b/.test(open[0]), 'collapsed by default (no open attribute)');
  const start = html.indexOf('id="wallet-advanced-details"');
  const pre = html.indexOf('id="wallet-status"', start);
  const end = html.indexOf('</details>', start);
  ok(pre > start && pre < end, 'raw diagnostic dump lives inside Advanced Details');
  ok(html.includes('id="wallet-advanced-verified"'), 'verified timestamp relocated to Advanced Details');
  ok(html.includes('id="wallet-advanced-expires"'), 'expiry timestamp relocated to Advanced Details');
  ok(html.includes('id="wallet-advanced-auth-detail"'), 'long authorization disclaimer relocated to Advanced Details');
  ok(html.includes('/identity/status'), 'identity endpoint named in Advanced Details');
  ok(html.includes('GET /api/owner/authorization'), 'authorization endpoint named in Advanced Details');
  ok(html.includes('GET /api/session'), 'session endpoint named in Advanced Details');
  ok(html.includes('/api/config (defaultAgentId'), 'config source named in Advanced Details');
  // The main summary itself carries no ISO timestamps and no endpoint paths.
  const summary = html.slice(html.indexOf('id="wallet-main-summary"'), html.indexOf('id="wallet-advanced-details"'));
  notOk(/\d{4}-\d{2}-\d{2}T\d{2}:/.test(summary), 'no ISO timestamps in the main summary');
  notOk(summary.includes('/api/'), 'no endpoint paths in the main summary');
});

test('24. all six buttons present, each with a short description', () => {
  const html = readFileSync(new URL('../web/prototype-v5-6.html', import.meta.url), 'utf8');
  for (const id of ['header-connect-btn', 'header-disconnect-btn', 'verify-identity-btn', 'wallet-owner-authorize-btn', 'wallet-owner-revoke-btn', 'connect-wallet-secondary-btn']) {
    ok(html.includes(`id="${id}"`), `button present: ${id}`);
  }
  ok(html.includes('id="header-connect-btn" title="Connect the Concordium Browser Wallet on Testnet."'), 'connect has a description');
  ok(html.includes('id="header-disconnect-btn" title="Revoke this site\'s session. The wallet extension stays connected."'), 'disconnect has a description');
  ok(html.includes('Signs a challenge to prove control of this account. Proves account control only.'), 'verify has a description');
  ok(html.includes('title="Grant the IPC owner authorization for this agent. Provider pairing is not changed."'), 'authorize has a description');
  ok(html.includes('title="Revoke the IPC owner authorization for this agent. Provider pairing is not changed."'), 'revoke has a description');
  ok(html.includes('title="WalletConnect is not implemented; this opens an explanatory note."'), 'inspect has a description');
});

test('25. disconnected wallet detail tells the user where Connect lives (no dead session note)', () => {
  const s = deriveWalletStatuses('disconnected', ctxFor('disconnected', { wallet: null }));
  ok(s.wallet.detail.includes('Use Connect Wallet in the header above'), 'connect hint in the wallet explanation');
});

test('26. verify button is not hardcoded to agent 1004: 1500 token-owner labels correctly', () => {
  const v = verifyButtonView(
    'connected-unverified',
    ctxFor('connected-unverified', {
      wallet: { account: OPERATOR_1004, chain: TESTNET_GENESIS, agentId: '1500', network: CAIP2 },
    }),
  );
  eq(v.disabled, false, 'enabled for 1500 token-owner');
  // R-M06: 3o2g holds BOTH roles for agent 1500 (token-owner + operator), so the button
  // names both; the challenge still requests the single primary role (token-owner).
  eq(v.text, 'Verify account control — token-owner + operator (agent 1500)', '1500 dual-role label');
});

test('27. mobile overflow fix is shipped in the page CSS', () => {
  const html = readFileSync(new URL('../web/prototype-v5-6.html', import.meta.url), 'utf8');
  ok(html.includes('#page-wallet .vault-chassis > * { min-width: 0; }'), 'grid children shrink below min-content');
  ok(html.includes('#page-wallet .router-balance-card { min-width: 0; }'), 'balance card shrinks');
  ok(html.includes('#page-wallet #wallet-status {'), 'diagnostic dump gets a wrap rule');
  ok(html.includes('overflow-wrap: anywhere;'), 'long values wrap anywhere');
  ok(html.includes('word-break: break-all;'), 'unbroken tokens break');
  // The main summary shows the shortened account, never the full 50-char
  // address as static content.
  const summary = html.slice(html.indexOf('id="wallet-main-summary"'), html.indexOf('id="wallet-advanced-details"'));
  notOk(summary.includes(OPERATOR_1004), 'no full account address in the main summary');
  notOk(summary.includes(CAIP2), 'no full CAIP-2 network value in the main summary');
});

test('28. no signature is requested on load/refresh: restoreWallet never signs', async () => {
  let signCalls = 0;
  const provider = {
    requestAccounts: async () => [OPERATOR_1004],
    getMostRecentlySelectedAccount: async () => OPERATOR_1004,
    getSelectedChain: async () => TESTNET_GENESIS,
    signMessage: async () => {
      signCalls++;
      throw new Error('must not sign on restore');
    },
    on() {},
    removeListener() {},
  };
  const fetchFn = async (url) => {
    if (String(url) === '/api/config') {
      return { status: 200, json: async () => ({ network: CAIP2, defaultAgentId: '1004' }) };
    }
    return { status: 404, json: async () => null };
  };
  const connection = bindWalletUI(
    { connectButton: fakeEl(), disconnectButton: fakeEl(), verifyButton: fakeEl(), statusEl: fakeEl() },
    { fetchFn, detectProvider: async () => provider },
  );
  await connection.restoreWallet();
  eq(signCalls, 0, 'restoreWallet made no signature call');
});

test('29. relocated, not deleted: owner-identity-wallet naming and the session-challenge-signing field', () => {
  const html = readFileSync(new URL('../web/prototype-v5-6.html', import.meta.url), 'utf8');
  const summary = html.slice(html.indexOf('id="wallet-main-summary"'), html.indexOf('id="wallet-advanced-details"'));
  ok(/owner identity wallet/i.test(summary), 'card still named the owner identity wallet, in the summary');
  ok(html.includes('Session Challenge Signing'), 'signing field label present');
  const adv = html.slice(html.indexOf('id="wallet-advanced-details"'), html.indexOf('</details>', html.indexOf('id="wallet-advanced-details"')));
  ok(adv.includes('Session Challenge Signing'), 'signing field lives in Advanced Details, not the main summary');
  notOk(summary.includes('Session Challenge Signing'), 'signing field does not duplicate into the main summary');
  ok(html.includes('id="wallet-advanced-signing"'), 'signing value element present');
  const ui = html.slice(html.indexOf('function updateWalletMainUI'), html.indexOf('function updateWalletHeaderUI'));
  ok(ui.includes("fSigning.textContent = state === 'session-active' ? 'Enabled (session active)' : 'Disabled (no session)'"), 'signing value only ever reflects the session state');
});

test('30. headerWalletView carries the pairing state: paired only with a session', () => {
  const paired = headerWalletView('session-active', ctxFor('session-active', {
    session: { id: 's1', pairingId: 'p1', status: 'active', expiresAt: 1796000000, remainingSeconds: 3600 },
  }));
  eq(paired.control, 'connected', 'session-active shows the connected control');
  eq(paired.pairingState, 'paired', 'session-active is paired');
  const unpaired = headerWalletView('connected-unverified', ctxFor('connected-unverified'));
  eq(unpaired.control, 'connected', 'connected-unverified still shows the connected control');
  eq(unpaired.pairingState, 'not-paired', 'connected-unverified is not-paired');
  const off = headerWalletView('disconnected', ctxFor('disconnected', { wallet: null }));
  eq(off.pairingState, null, 'disconnected carries no pairing state');
});

test('31. authorization row names the role source as the verified role table (1004/1500 only)', () => {
  const a = authorizationStatusLabel({ authorized: true, role: 'operator', agentId: '1004', authorizedAt: 1795471072 });
  ok(a.detail.includes('role from the verified role table (1004/1500 only)'), 'role source is the verified role table');
  notOk(a.detail.includes('Recorded Path S role'), 'no "Recorded Path S role" wording remains');
  const none = authorizationStatusLabel({ authorized: false, role: null, agentId: '1500' });
  ok(none.detail.includes('No role in the verified role table (1004/1500 only)'), 'missing role names the table too');
});

test('32. connect() re-reads /identity/status after connect, so a stored VERIFIED record renders without a Verify click', async () => {
  const w = setupWorld({
    account: OPERATOR_1004,
    identityStatus: {
      status: 'VERIFIED', role: 'operator', agentTokenId: 1004,
      verifiedAt: '2026-11-29T05:02:47.069Z', verificationExpiresAt: '2027-02-27T05:02:47.069Z',
    },
  });
  await w.connectButton.click();
  eq(w.connection.getState(), 'connected-unverified', 'connected without pairing');
  ok(w.seen.some((c) => String(c.path).startsWith('/identity/status')), 'identity status was re-read on connect');
  eq(w.getCtx().identity.status, 'VERIFIED', 'stored VERIFIED record is in the context');
  ok(String(w.statusEl.textContent).includes('Identity: VERIFIED — Path S identity record'), 'identity row shows VERIFIED without any Verify click');
});

test('33. Agent Wallets names Verify+Pair, archive carries no LIVE badge, and 1004 is never a silent default', () => {
  const html = readFileSync(new URL('../web/prototype-v5-6.html', import.meta.url), 'utf8');
  // Agent Wallets (R-M14): the exact required wording for the
  // never-paired/restored case, plus distinct expired/revoked messages.
  ok(html.includes('Wallet connected, but there is no pairing session. Click Connect Wallet in the header to verify and pair (one signature in your wallet), then refresh this panel. Connecting the extension alone does not open a session.'), 'Agent Wallets names Verify+Pair with the exact required wording');
  ok(html.includes('Your pairing session expired'), 'expired session has its own message');
  ok(html.includes('Your pairing session was revoked'), 'revoked session has its own message');
  ok(html.includes('last pairing attempt failed (code: '), 'failed pairing surfaces its real code');
  notOk(html.includes('No active owner session — connect your Concordium Wallet from the header to see your agent wallets.'), 'old connect-when-connected message is gone');
  // Archive (R-H07): LIVE badges are gone from every archive surface.
  const dashArchive = html.slice(html.indexOf('Earlier settlements — 11 November 2026'), html.indexOf('id="dashboard-tx-table-mount"'));
  ok(dashArchive.includes('ARCHIVE — finality not confirmed'), 'dashboard archive panel is labelled ARCHIVE');
  notOk(dashArchive.includes('badge-live'), 'no LIVE badge in the dashboard archive panel');
  notOk(html.includes('see Transactions for all 7'), '"all 7" is gone');
  notOk(html.includes('for all 7'), 'no "all 7" anywhere');
  // 1004 defaults (R-H09): no silent default in either form.
  notOk(html.includes('value="1004"'), 'no form silently defaults to 1004');
  ok(html.includes('page context / provider agent, not your agent'), '1004 defaults carry the page-context qualifier in the primary view');
  ok(html.includes('never submitted silently'), 'forms state the no-silent-submit rule');
});

// ─── runner ──────────────────────────────────────────────────────────────

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name} — ${e.message}`);
  }
}
console.log(`\nwallet-four-status: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
