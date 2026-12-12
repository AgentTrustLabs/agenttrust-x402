/**
 * Wallet identity cleanup — summary-first identity rows, neutral
 * resolving state, retried registry-owner read, last-good owner
 * balance, compact agent rows on My Agents.
 *
 * Covers: the prototype page's role/gate renderers (functions extracted
 * verbatim from web/prototype-v5-6.html and run in a capability-free
 * VM session), fetchRegistryOwner's retry (counting stub), the compact
 * agent row renderer, the owner-balance last-good behaviour, and the
 * static markup (session dump behind a closed details toggle, closed
 * Technical details in the identity panel).
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/wallet-identity-cleanup.test.mts
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, ok, notOk } from './helpers.mjs';
import { CapabilityFreeSession } from './vm-sandbox.mts';
import {
  resolveAgentIdentities,
  evaluateIdentityGates,
  identityRoleRows,
} from '../web/agent-identity.mjs';

const OWNER_1004 = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SENDER_1004 = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const NOW_1004 = 1796000000;

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'web', 'prototype-v5-6.html'), 'utf8');

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function extractFrom(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`);
  ok(start >= 0, `function ${name} exists`);
  let depth = 0;
  for (let j = source.indexOf('{', start); j < source.length; j++) {
    if (source[j] === '{') depth++;
    else if (source[j] === '}') {
      depth--;
      if (depth === 0) return source.slice(start, j + 1);
    }
  }
  throw new Error(`unbalanced function ${name}`);
}

function extractConst(source: string, name: string): string {
  const start = source.indexOf(`const ${name} = {`);
  ok(start >= 0, `const ${name} exists`);
  let depth = 0;
  for (let j = source.indexOf('{', start); j < source.length; j++) {
    if (source[j] === '{') depth++;
    else if (source[j] === '}') {
      depth--;
      if (depth === 0) return source.slice(start, j + 2);
    }
  }
  throw new Error(`unbalanced const ${name}`);
}

// ── role / gate renderers ───────────────────────────────────────────────

const pageSession = new CapabilityFreeSession({
  sources: [
    extractFrom(html, 'escapeHtml'),
    extractFrom(html, 'identityRolesHtml'),
    extractFrom(html, 'identityGatesHtml'),
  ],
  exports: ['identityRolesHtml', 'identityGatesHtml'],
  data: {},
  free: ['escapeHtml'],
});

const pageRolesHtml = (rows: unknown) => pageSession.callSync('identityRolesHtml', [rows]).value as string;
const pageGatesHtml = (gates: unknown) => pageSession.callSync('identityGatesHtml', [gates]).value as string;

function identities1004() {
  return resolveAgentIdentities({
    tokenId: '1004',
    registryOwner: OWNER_1004,
    pairingSigner: OWNER_1004,
    configuredAuthorizer: OWNER_1004,
    paymentSender: SENDER_1004,
  });
}

function authRecord(account: string) {
  return { authorized: true, state: 'active', expiresAt: null, walletAddress: account };
}

test('01. role rows truncate addresses and keep the full value on Copy', () => {
  const out = pageRolesHtml(identityRoleRows(identities1004()));
  ok(out.includes('4dwn8mia…evzg4d'), 'owner address truncates to 8…6 in the visible code');
  ok(out.includes('32vsmpty…xddu2e'), 'sender address truncates to 8…6');
  ok(out.includes('title="' + OWNER_1004.toLowerCase() + '"'), 'full owner address rides on the title');
  ok(out.includes('data-copy="' + OWNER_1004 + '"'), 'copy button carries the case-original owner address');
  ok(out.includes('data-copy="' + SENDER_1004 + '"'), 'copy button carries the case-original sender address');
  // No visible code element holds a full 50-character address.
  for (const m of out.matchAll(/<code[^>]*>([^<]*)<\/code>/g)) {
    ok(m[1].length <= 20, 'visible code stays short: ' + m[1]);
  }
  // Copy buttons are icon-only: the page keeps its nine text Copy buttons.
  notOk(out.includes('>Copy</button>'), 'no text Copy button in the role rows');
  const unresolved = pageRolesHtml(identityRoleRows(resolveAgentIdentities({})));
  eq((unresolved.match(/not resolved/g) || []).length, 4, 'four unresolved roles read "not resolved"');
});

test('02. gate rows are label + pill only; the reason rides on the pill', () => {
  const signerOnly = pageGatesHtml(evaluateIdentityGates(identities1004(), {
    session: { active: true, walletAddress: OWNER_1004 },
    ownerAuthorization: null, delegateAuthorization: null, permission: null,
  }, NOW_1004));
  notOk(signerOnly.includes('evaluated against'), 'no inline explanation wall in the gates');
  notOk(signerOnly.includes(' ('), 'no parenthetical at all in the gate rows');
  ok(signerOnly.includes('SESSION ACTIVE'), 'signer-only shows session active');
  ok(signerOnly.includes('NOT AUTHORIZED'), 'a real missing record still reads not authorized');
  ok(signerOnly.includes('data-reason="no_record"'), 'reason code rides on the pill');
  const expired = pageGatesHtml(evaluateIdentityGates(identities1004(), {
    session: { active: true, walletAddress: OWNER_1004 },
    ownerAuthorization: authRecord(OWNER_1004),
    delegateAuthorization: authRecord(OWNER_1004),
    permission: { enabled: true, paused: false, revoked: false, walletAddress: OWNER_1004, agentId: '1004', expiresAt: NOW_1004 - 10 },
  }, NOW_1004));
  ok(expired.includes('permission_expired'), 'expired reason shown');
  ok(expired.includes('NOT PAYMENT READY'), 'expired permission is not payment ready');
});

test('03. an unresolved identity reads NOT RESOLVED, never NOT AUTHORIZED', () => {
  const gates = evaluateIdentityGates(resolveAgentIdentities({}), {}, NOW_1004);
  eq(gates.ownerReason, 'identity_unresolved', 'unresolved owner reason is honest');
  const out = pageGatesHtml(gates);
  ok(out.includes('NOT RESOLVED'), 'unresolved gates read not resolved');
  notOk(out.includes('NOT AUTHORIZED'), 'no not-authorized verdict from an unresolved identity');
  ok(out.includes('data-reason="identity_unresolved"'), 'unresolved reason rides on the pill');
});

// ── registry owner retry ────────────────────────────────────────────────

const ownerPreamble = `
let __agentCalls = 0;
let __servicesCalls = 0;
async function apiJsonTimeout(path) {
  __agentCalls++;
  let entry = __state.agent;
  if (Array.isArray(entry)) entry = entry[Math.min(__agentCalls - 1, entry.length - 1)];
  if (entry !== undefined && entry !== null && entry.__error === true) throw new Error(entry.message || 'api_unreachable');
  if (!entry) throw new Error('api_unreachable');
  return entry;
}
async function fetchRegistryServices() {
  __servicesCalls++;
  const entry = __state.services;
  if (entry !== undefined && entry !== null && entry.__error === true) throw new Error(entry.message || 'registry_http_503');
  if (!entry) throw new Error('registry_http_503');
  return entry;
}
function __snapshot() { return { agentCalls: __agentCalls, servicesCalls: __servicesCalls }; }
`;
const ownerSession = new CapabilityFreeSession({
  sources: [ownerPreamble, 'async ' + extractFrom(html, 'fetchRegistryOwner')],
  exports: ['fetchRegistryOwner'],
  data: {},
  free: ['apiJsonTimeout', 'fetchRegistryServices'],
});
const resolveOwner = async (agent: unknown, services: unknown) => {
  const before = ownerSession.snapshot() as { agentCalls: number; servicesCalls: number };
  ownerSession.setState({ agent, services });
  const value = (await ownerSession.callAsync('fetchRegistryOwner', ['1004'])).value as string | null;
  const after = ownerSession.snapshot() as { agentCalls: number; servicesCalls: number };
  return { value, agentCalls: after.agentCalls - before.agentCalls, servicesCalls: after.servicesCalls - before.servicesCalls };
};
const agentBody = (agentId: string, owner: string | null) => ({
  status: 200, body: { ok: true, agentId, registry: { ownerAccount: owner, status: 'Active' } },
});
const failEntry = (message: string) => ({ __error: true, message });

test('04. a failed first /api/agent read is retried and then resolves', async () => {
  const r = await resolveOwner([failEntry('api_unreachable'), agentBody('1004', OWNER_1004)], failEntry('registry_http_503'));
  eq(r.value, OWNER_1004, 'retry resolves the owner');
  eq(r.agentCalls, 2, 'the primary read ran twice');
  eq(r.servicesCalls, 0, 'no listing fallback needed after a retried success');
});

test('05. two failed primary reads fall back to the listing, then to null', async () => {
  const viaListing = await resolveOwner(
    [failEntry('api_unreachable'), failEntry('api_unreachable')],
    [{ provider: { tokenId: 1004, ownerAccount: OWNER_1004 } }],
  );
  eq(viaListing.value, OWNER_1004, 'listing fallback still works after the retry');
  eq(viaListing.agentCalls, 2, 'the primary read ran twice before the fallback');
  const neither = await resolveOwner(
    [failEntry('api_unreachable'), failEntry('api_unreachable')],
    failEntry('registry_http_503'),
  );
  eq(neither.value, null, 'both sources failing resolves nothing');
  eq(neither.agentCalls, 2, 'the retry ran even when nothing resolves');
});

test('06. the timeout retry backs off 500 ms (asserted from source)', () => {
  const src = extractFrom(html, 'fetchRegistryOwner');
  ok(src.includes('setTimeout(resolve, 500)'), 'timeout retry waits 500 ms');
  ok(src.includes("msg === 'request_timeout'"), 'backoff applies to timeout failures');
  ok(src.includes('String(body.agentId) === String(targetAgentId)'), 'helper accepts the response only for this token');
});

// ── static markup: details closed, summary truncated ────────────────────

test('07. the session dump sits behind a closed details toggle', () => {
  ok(html.includes('<details class="wallet-details" id="wallet-status-details"'), 'session details toggle present');
  notOk(html.includes('id="wallet-status-details" open'), 'session details start closed');
  const start = html.indexOf('<details class="wallet-details" id="wallet-status-details"');
  const end = html.indexOf('</details>', start);
  ok(html.slice(start, end).includes('<pre id="wallet-status"'), 'the dump pre lives inside the details');
  ok(html.includes('Advanced / Security — session details</summary>'), 'details summary is labelled');
  ok(html.includes('id="identity-panel" class="identity-panel-card"'), 'identity panel carries the card treatment');
  ok(html.includes('<details class="wallet-details" style="margin-top:8px;">'), 'identity panel keeps its closed Technical details');
  notOk(html.includes('<details class="wallet-details" style="margin-top:8px;" open'), 'identity Technical details start closed');
});

test('07b. no dead WalletConnect control: the decorative button and its modal are gone', () => {
  notOk(html.includes('connect-wallet-secondary-btn'), 'secondary WalletConnect button removed');
  notOk(html.includes('openWalletNotImplementedModal'), 'Not Implemented modal function removed');
  notOk(html.includes('WalletConnect'), 'no WalletConnect mention left on the page');
  notOk(html.includes('Not Implemented'), 'no Not Implemented modal left on the page');
  ok(html.includes('id="header-reconnect-btn"'), 'the live header Reconnect control stays');
  ok(html.includes('id="header-disconnect-btn"'), 'the live header Disconnect control stays');
});

test('08. the owner summary truncates; the panel shows a resolving state first', () => {
  const ownerAuth = extractFrom(html, 'renderWalletOwnerAuthorization');
  ok(ownerAuth.includes('Owner authorization (server-confirmed): '), 'summary keeps its label');
  ok(ownerAuth.includes('middleTruncate(ctx.wallet.account, 8, 6)'), 'summary truncates the account');
  const panel = extractFrom(html, 'renderIdentityPanel');
  ok(panel.includes('Resolving identities'), 'panel shows a neutral resolving state while the first resolve runs');
  ok(panel.includes('resolveAgentIdentities({})'), 'a failed resolve renders the honest unresolved state');
  ok(panel.includes('void loadAgentWallets()'), 'panel refresh keeps the wallet list in step');
  ok(panel.includes('void loadAgentsPage()'), 'panel refresh keeps the agents list in step');
  const main = extractFrom(html, 'updateWalletMainUI');
  ok(main.includes('shortAccountAddress(account)'), 'connected address truncates in the session fields');
  ok(main.includes("state === 'awaiting-confirmation'"), 'dump opens while a re-auth signature is awaited');
  ok(html.includes("addEventListener('click', () => { void renderIdentityPanel(latestWalletState, latestWalletCtx); })"), 'Refresh re-resolves the identity panel');
});

// ── compact agent rows ──────────────────────────────────────────────────

const rowSession = new CapabilityFreeSession({
  sources: [
    extractFrom(html, 'escapeHtml'),
    extractFrom(html, 'shortAccountAddress'),
    extractConst(html, 'RUNTIME_STATUS_PLAIN'),
    extractFrom(html, 'runtimeLineHtml'),
    extractFrom(html, 'agentCompactRowHtml'),
  ],
  exports: ['agentCompactRowHtml'],
  data: {},
  free: ['escapeHtml', 'shortAccountAddress', 'runtimeLineHtml', 'RUNTIME_STATUS_PLAIN'],
});
const compactRow = (w: unknown, notes = '') => rowSession.callSync('agentCompactRowHtml', [w, notes]).value as string;

test('09. a compact agent row carries status, truncated owner, balance and Open in Wallet', () => {
  const out = compactRow({
    walletId: 'w_10d170ca7938666a2fcf26e4', agentId: '1004', status: 'active',
    ownerWalletAddress: OWNER_1004, network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
  });
  ok(out.includes('Agent #1004'), 'row names the agent');
  ok(out.includes('ACTIVE'), 'row shows the status');
  ok(out.includes('4dWn8miA…evZg4d'), 'row truncates the owner');
  ok(out.includes('data-copy="' + OWNER_1004 + '"'), 'row copy carries the full owner');
  ok(out.includes('data-live-balance-ccd-for="w_10d170ca7938666a2fcf26e4"'), 'row carries the live balance span');
  ok(out.includes('Open in Wallet'), 'row links to the Wallet page');
  ok(out.includes('href="#/wallet/w_10d170ca7938666a2fcf26e4"'), 'Open in Wallet points at the Wallet page with that agent selected');
  ok(out.includes('href="#/agents/w_10d170ca7938666a2fcf26e4"'), 'row keeps the detail link');
  for (const word of ['Send', 'Receive', 'Assets', 'Activity']) {
    notOk(out.includes(word), 'no ' + word + ' on the Agents list');
  }
  const paused = compactRow({ walletId: 'w_x', agentId: '1500', status: 'paused', ownerWalletAddress: OWNER_1004 });
  ok(paused.includes('badge-inconclusive'), 'paused row is inconclusive, not live');
  const revoked = compactRow({ walletId: 'w_x', agentId: '1500', status: 'revoked', ownerWalletAddress: OWNER_1004 });
  ok(revoked.includes('badge-failed'), 'revoked row is failed');
  const noOwner = compactRow({ walletId: 'w_x', agentId: '1500', status: 'active', ownerWalletAddress: null });
  ok(noOwner.includes('not resolved'), 'a missing owner reads not resolved');
});

test('10. the Agents list renders compact rows from the single balance read', () => {
  const src = extractFrom(html, 'loadAgentsPage');
  ok(src.includes('agentCompactRowHtml(w, notes)'), 'list renders the compact row');
  ok(src.includes('void refreshLiveBalances(wallets);'), 'list refreshes balances without force');
  ok(src.includes('!confirmedAddress && noAccountProven(w)'), 'list keeps the honest no-account note');
  notOk(src.includes('agentWalletCardHtml(w, panelPaymentGateFor(w.agentId)'), 'list no longer renders the full wallet card');
  notOk(src.includes('fillWalletActivity'), 'list no longer fills activity');
  ok(src.includes("if (statusEl && grid.innerHTML === '') statusEl.textContent = 'Loading your agents…';"), 'loading text only on first load');
  ok(src.includes('if (statusEl.textContent !== loadedText) statusEl.textContent = loadedText;'), 'success text written only when it changed');
});

// ── owner balance: last good + stale ────────────────────────────────────

function makeOwnerBalanceHarness() {
  const session = new CapabilityFreeSession({
    sources: [
      `
const __bal = { textContent: 'Not available', title: '', attrs: {},
  setAttribute: function (a, v) { this.attrs[a] = v; },
  removeAttribute: function (a) { delete this.attrs[a]; } };
const document = {
  getElementById: function (id) { return id === 'wallet-field-balance' ? __bal : null; },
};
let __calls = 0;
setTimeout = function (fn) { fn(); return 0; };
async function apiJsonTimeout(path) {
  __calls++;
  let entry = __state.balanceTable;
  if (Array.isArray(entry)) entry = entry[Math.min(__calls - 1, entry.length - 1)];
  if (entry !== undefined && entry !== null && entry.__error === true) throw new Error(entry.message || 'api_unreachable');
  if (!entry) return { status: 500, body: null };
  return entry;
}
// Owner-scoped balance read (PR1): the page sends the pairing session
// bearer through walletApiJson; this harness stubs it with the same table.
const walletApiJson = apiJsonTimeout;
let walletBalanceSeq = 0;
let lastGoodOwnerBalanceText = null;
let lastGoodOwnerBalanceAt = null;
function __snapshot() {
  return { text: __bal.textContent, title: __bal.title, stale: __bal.attrs['data-balance-stale'] || null, calls: __calls };
}
`,
      extractFrom(html, 'fmtMicroCcd'),
      extractFrom(html, 'fmtStaleTime'),
      extractFrom(html, 'setOwnerBalanceStaleNote'),
      extractFrom(html, 'sessionBalanceAccount'),
      ('async ' + extractFrom(html, 'refreshOwnerBalance')),
    ],
    exports: ['refreshOwnerBalance'],
    data: {},
    free: ['document', 'apiJsonTimeout', 'walletApiJson', 'fmtMicroCcd', 'fmtStaleTime', 'setOwnerBalanceStaleNote', 'sessionBalanceAccount', 'walletBalanceSeq', 'lastGoodOwnerBalanceText', 'lastGoodOwnerBalanceAt'],
  });
  const run = async (table: unknown) => {
    session.setState({ balanceTable: table });
    await session.callAsync('refreshOwnerBalance', ['session-active', { wallet: { account: OWNER_1004 } }]);
    return session.snapshot() as { text: string; title: string; stale: string | null; calls: number };
  };
  return { run };
}

const goodBalance = { status: 200, body: { ok: true, available: true, balanceMicroCcd: '18119091738', balanceCcd: '18119.091738' } };
const GOOD_TEXT = '18,119,091,738 µCCD (18119.091738 CCD)';

test('11. a failed owner-balance read is retried, then fills the field', async () => {
  const h = makeOwnerBalanceHarness();
  const snap = await h.run([{ __error: true, message: 'api_unreachable' }, goodBalance]);
  eq(snap.calls, 2, 'one failure then a success takes 2 attempts');
  eq(snap.text, GOOD_TEXT, 'retried read fills the field');
  eq(snap.stale, null, 'a good read carries no stale marker');
});

test('12. a failed re-read keeps the last good balance and marks it stale', async () => {
  const h = makeOwnerBalanceHarness();
  const first = await h.run([goodBalance]);
  eq(first.text, GOOD_TEXT, 'first read fills the field');
  const failed = await h.run([{ __error: true, message: 'api_unreachable' }, { __error: true, message: 'api_unreachable' }]);
  eq(failed.calls, 3, 'a re-read retries once (1 good + 2 failed attempts)');
  eq(failed.text, GOOD_TEXT, 'a failed re-read keeps the last good balance');
  eq(failed.stale, '1', 'the field is marked stale after a failed re-read');
  ok(failed.title.includes('last good balance'), 'the title says the shown value is the last good one');
});

test('13. with no good value yet a failed read settles on Not available', async () => {
  const h = makeOwnerBalanceHarness();
  const snap = await h.run([{ __error: true, message: 'api_unreachable' }, { status: 503, body: null }]);
  eq(snap.calls, 2, 'a first read retries once');
  eq(snap.text, 'Not available', 'no good value means an honest Not available');
  eq(snap.stale, null, 'no stale marker without a kept value');
  ok(extractFrom(html, 'refreshOwnerBalance').includes("walletApiJson('/api/wallet/balance?address="), 'balance read keeps its endpoint (now session-authenticated)');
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
console.log(`\nwallet-identity-cleanup: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
