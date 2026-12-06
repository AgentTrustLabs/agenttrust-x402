/**
 * Wallet public list, preserve-last-good, per-wallet detail view,
 * badge floor, and icon feedback.
 *
 * Covers, against the prototype page itself (functions extracted
 * verbatim from web/prototype-v5-6.html and run in a capability-free
 * VM session, same pattern as agent-a-website-page-consistency):
 *   - the Wallet page renders its list and hero from public data
 *     with no session, and says so honestly (read-only);
 *   - every action on a publicly rendered card still needs a
 *     session (Send opens the gated detail view, Pause/Revoke live
 *     only there, authorize/revoke need a live wallet signature);
 *   - a failed list read never clears cards or rows that are
 *     already on screen (first load stays an honest error);
 *   - the per-wallet detail view renders only its own wallet, with
 *     its audit events, its Pause/Revoke controls and its Send form,
 *     and renders nothing without a session or for another owner;
 *   - the Agents badge reserves its widest text, the lone stat card
 *     cannot overflow a narrow phone, and Copy / Refresh feedback
 *     keeps its icon.
 *
 * Fixture data only — no chain, no broadcast, no signing.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/wallet-public-list.test.mts
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, ok, notOk } from './helpers.mjs';
import { CapabilityFreeSession } from './vm-sandbox.mts';

const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const OTHER_OWNER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const SENDER = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const WALLET_ID = 'w_10d170ca7938666a2fcf26e4';
const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';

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

function cssRule(selector: string): string {
  const start = html.indexOf(selector + ' {');
  ok(start >= 0, `CSS rule ${selector} exists`);
  const end = html.indexOf('}', start);
  ok(end > start, `CSS rule ${selector} closes`);
  return html.slice(start, end + 1);
}

function sessionOwner() {
  return { state: 'session-active', account: OWNER, network: NETWORK, agentId: '1004', session: null };
}

function liveWallet() {
  return {
    walletId: WALLET_ID, agentId: '1004', status: 'active',
    ownerWalletAddress: OWNER, network: NETWORK,
    accountAddress: SENDER, deploymentStatus: 'step1_deployed',
    fundingStatus: 'funded', balanceMicroCcd: '18119091738',
    signingPublicKeyHex: 'aa'.repeat(32), recoveryPublicKeyHex: 'bb'.repeat(32),
    createdAt: '2026-11-25T00:00:00.000Z', credentialIndex: 3, threshold: 1,
    recoveryCredentialStatus: 'verified',
  };
}

// ── Wallet list harness (loadAgentWallets in the VM) ─────────────────────

function makeWalletListSession() {
  const session = new CapabilityFreeSession({
    sources: [
      `
let latestAgentIdentities = null;
let latestIdentityGates = null;
let __fetchCalls = 0;
let __bindCalls = 0;
const __elements = {
  'agent-wallets-mount': { innerHTML: '', dataset: {} },
  'agent-wallets-status': { textContent: 'Loading agent wallets…', innerHTML: '' },
  'agent-wallets-badge': { textContent: 'LOADING', className: 'badge-inconclusive' },
};
const document = {
  getElementById: function (id) { return __elements[id] || null; },
};
function ownerIdentity() {
  return __state.owner || null;
}
async function fetchOwnerWallets() {
  __fetchCalls++;
  if (__state.walletsError) throw new Error(__state.walletsError);
  const w = __state.wallets;
  if (!Array.isArray(w)) throw new Error('wallets_malformed');
  return w;
}
async function fetchWalletsForOwner(ownerAddress) {
  __fetchCalls++;
  if (__state.publicOwner !== ownerAddress) throw new Error('wallets_http_400: owner query param required');
  if (__state.walletsError) throw new Error(__state.walletsError);
  const w = __state.wallets;
  if (!Array.isArray(w)) throw new Error('wallets_malformed');
  return w;
}
async function fetchPublicOwner() {
  return __state.publicOwner || null;
}
function agentWalletCardHtml() { return '<div class="agent-runtime-card">CARD</div>'; }
function panelPaymentGateFor() { return null; }
function bindWalletCardActions() { __bindCalls++; }
async function refreshLiveBalances() {}
async function fillWalletActivity() {}
function __snapshot() {
  return {
    mount: __elements['agent-wallets-mount'].innerHTML,
    statusText: __elements['agent-wallets-status'].textContent,
    statusHtml: __elements['agent-wallets-status'].innerHTML,
    badge: __elements['agent-wallets-badge'].textContent,
    badgeClass: __elements['agent-wallets-badge'].className,
    fetchCalls: __fetchCalls,
    bindCalls: __bindCalls,
  };
}
`,
      extractFrom(html, 'errText'),
      extractFrom(html, 'escapeHtml'),
      extractFrom(html, 'walletCardSignature'),
      extractFrom(html, 'walletListSignature'),
      extractFrom(html, 'renderWalletListInto'),
      extractFrom(html, 'setBadgeText'),
      ('async ' + extractFrom(html, 'loadAgentWallets')),
    ],
    exports: ['loadAgentWallets'],
    data: {},
    free: ['document', 'ownerIdentity', 'fetchOwnerWallets', 'fetchWalletsForOwner', 'fetchPublicOwner', 'agentWalletCardHtml', 'panelPaymentGateFor', 'bindWalletCardActions', 'refreshLiveBalances', 'fillWalletActivity', 'errText', 'escapeHtml', 'walletCardSignature', 'walletListSignature', 'renderWalletListInto', 'setBadgeText', 'latestAgentIdentities', 'latestIdentityGates'],
  });
  const run = async (state: Record<string, unknown>) => {
    session.setState(state);
    await session.callAsync('loadAgentWallets', []);
    return session.snapshot() as { mount: string; statusText: string; statusHtml: string; badge: string; badgeClass: string; fetchCalls: number; bindCalls: number };
  };
  return { run };
}

// ── Detail harness (showAgentWalletDetail in the VM) ─────────────────────

function makeDetailSession() {
  const session = new CapabilityFreeSession({
    sources: [
      `
let latestAgentIdentities = null;
let latestIdentityGates = null;
const __panel = { hidden: true, scrollIntoView: function () {} };
const __status = { textContent: '', innerHTML: '' };
const __body = { innerHTML: '', dataset: {}, querySelectorAll: function () { return []; } };
const document = {
  getElementById: function (id) {
    if (id === 'agent-wallet-detail-panel') return __panel;
    if (id === 'agent-wallet-detail-status') return __status;
    if (id === 'agent-wallet-detail-body') return __body;
    return null;
  },
};
function ownerIdentity() { return __state.owner || null; }
async function fetchAgentWallet(walletId) {
  if (__state.walletError) throw new Error(__state.walletError);
  return __state.detail;
}
function agentWalletCardHtml(w, gate, extra, extraInside) { return '<div class="agent-runtime-card">' + extra + (extraInside || '') + '</div>'; }
function panelPaymentGateFor() { return null; }
function bindWalletCardActions() {}
async function refreshLiveBalances() {}
async function fillWalletActivity() {}
function walletControl() {}
function runAgentCheckout() {}
function __snapshot() {
  return { panelHidden: __panel.hidden, status: __status.textContent, statusHtml: __status.innerHTML, body: __body.innerHTML };
}
`,
      extractFrom(html, 'escapeHtml'),
      extractFrom(html, 'errText'),
      extractFrom(html, 'shortAccountAddress'),
      extractFrom(html, 'auditEventsHtml'),
      extractFrom(html, 'walletCardSignature'),
      extractFrom(html, 'fundedEvidence'),
      extractFrom(html, 'confirmedAccountAddress'),
      extractFrom(html, 'renderWalletListInto'),
      ('async ' + extractFrom(html, 'showAgentWalletDetail')),
    ],
    exports: ['showAgentWalletDetail'],
    data: {},
    free: ['document', 'ownerIdentity', 'fetchAgentWallet', 'agentWalletCardHtml', 'panelPaymentGateFor', 'bindWalletCardActions', 'refreshLiveBalances', 'fillWalletActivity', 'walletControl', 'runAgentCheckout', 'escapeHtml', 'errText', 'shortAccountAddress', 'auditEventsHtml', 'walletCardSignature', 'fundedEvidence', 'confirmedAccountAddress', 'renderWalletListInto', 'latestAgentIdentities', 'latestIdentityGates'],
  });
  const run = async (state: Record<string, unknown>, walletId: string) => {
    session.setState(state);
    await session.callAsync('showAgentWalletDetail', [walletId]);
    return session.snapshot() as { panelHidden: boolean; status: string; statusHtml: string; body: string };
  };
  return { run };
}

// ── Agents list harness (loadAgentsPage in the VM, catch paths) ──────────

function makeAgentsPageSession() {
  const session = new CapabilityFreeSession({
    sources: [
      `
let latestAgentIdentities = null;
let latestIdentityGates = null;
const __elements = {
  'agents-list-grid': { innerHTML: '', dataset: {} },
  'agents-empty-state': { hidden: true },
  'agents-status-line': { textContent: '', innerHTML: '' },
  'create-agent-owner-label': { innerHTML: '' },
  'open-connect-agent-btn': { disabled: false, title: '' },
  'agent-connect-panel': { hidden: true },
  'agents-owner-state': { hidden: true },
  'agent-wallet-detail-panel': { hidden: true },
  'agent-role-summary': { textContent: '' },
  'agents-live-badge': { textContent: 'LOADING', className: 'badge-inconclusive' },
};
const document = {
  getElementById: function (id) { return __elements[id] || null; },
};
function ownerIdentity() {
  return { state: 'session-active', account: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d', network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27', agentId: '1004', session: null };
}
function agentPageAccess() { return { ok: true }; }
function agentDetailIdFromHash() { return ''; }
function shortAccountAddress(address) {
  if (typeof address !== 'string' || !address) return 'not available';
  return address.length > 16 ? address.slice(0, 8) + '…' + address.slice(-6) : address;
}
async function fetchOwnerWallets() {
  if (__state.walletsError) throw new Error(__state.walletsError);
  return __state.wallets || [];
}
async function renderAgentRoleSummary() {}
function agentCompactRowHtml(w) { return '<div class="agent-compact-row">ROW</div>'; }
function confirmedAccountAddress() { return null; }
function noAccountProven() { return false; }
function walletListSignature() { return 'sig'; }
function renderWalletListInto(mount, signature, buildHtml) {
  mount.innerHTML = buildHtml();
  if (mount.dataset) mount.dataset.walletListSignature = signature;
  return true;
}
async function refreshLiveBalances() {}
async function showAgentWalletDetail() {}
function __snapshot() {
  return {
    grid: __elements['agents-list-grid'].innerHTML,
    statusText: __elements['agents-status-line'].textContent,
    statusHtml: __elements['agents-status-line'].innerHTML,
    badge: __elements['agents-live-badge'].textContent,
    badgeClass: __elements['agents-live-badge'].className,
  };
}
`,
      extractFrom(html, 'escapeHtml'),
      extractFrom(html, 'errText'),
      extractFrom(html, 'setBadgeText'),
      extractFrom(html, 'setAgentsBadge'),
      ('async ' + extractFrom(html, 'loadAgentsPage')),
    ],
    exports: ['loadAgentsPage'],
    data: {},
    free: ['document', 'ownerIdentity', 'agentPageAccess', 'agentDetailIdFromHash', 'shortAccountAddress', 'fetchOwnerWallets', 'renderAgentRoleSummary', 'agentCompactRowHtml', 'confirmedAccountAddress', 'noAccountProven', 'walletListSignature', 'renderWalletListInto', 'refreshLiveBalances', 'showAgentWalletDetail', 'escapeHtml', 'errText', 'setBadgeText', 'setAgentsBadge', 'latestAgentIdentities', 'latestIdentityGates'],
  });
  const run = async (state: Record<string, unknown>) => {
    session.setState(state);
    await session.callAsync('loadAgentsPage', []);
    return session.snapshot() as { grid: string; statusText: string; statusHtml: string; badge: string; badgeClass: string };
  };
  return { run };
}

// ── Per-wallet detail view ───────────────────────────────────────────────

test('01. detail without a session renders no wallet content', async () => {
  const h = makeDetailSession();
  const snap = await h.run({ owner: null }, WALLET_ID);
  eq(snap.body, '', 'no card, no form, no controls without a session');
  ok(snap.status.includes('No active owner session'), 'the gate names itself');
  notOk(snap.body.includes('Audit events'), 'no audit trail without a session');
});

test('02. detail for the scoped wallet renders its audit events, Pause/Revoke and Send form', async () => {
  const h = makeDetailSession();
  const snap = await h.run({
    owner: sessionOwner(),
    detail: {
      wallet: liveWallet(),
      events: [
        { event: 'wallet_created', detail: 'provisioned', at: 1796000000 },
        { event: 'payment_settled', detail: '1 microCCD', at: 1796000100 },
      ],
    },
  }, WALLET_ID);
  eq(snap.panelHidden, false, 'the panel opens for the scoped wallet');
  ok(snap.status.includes('Agent #1004'), 'status names the agent');
  ok(snap.status.includes(WALLET_ID), 'status names the wallet');
  ok(snap.body.includes('Audit events (2)'), 'the audit trail renders with its count');
  ok(snap.body.includes('wallet_created'), 'first audit event renders');
  ok(snap.body.includes('payment_settled'), 'second audit event renders');
  ok(snap.body.includes('data-action="pause"'), 'Pause control renders');
  ok(snap.body.includes('data-action="revoke"'), 'Revoke control renders');
  ok(snap.body.includes('id="agent-send-recipient"'), 'Send form carries its own recipient field');
  ok(snap.body.includes('id="agent-send-amount"'), 'Send form carries its own amount field');
  ok(snap.body.includes('Prepare &amp; Send'), 'Send form carries its submit button');
  ok(snap.body.includes('All Agents'), 'detail links back to the list');
});

test('03. detail refuses another owner wallet', async () => {
  const h = makeDetailSession();
  const other = liveWallet();
  other.ownerWalletAddress = OTHER_OWNER;
  const snap = await h.run({ owner: sessionOwner(), detail: { wallet: other, events: [] } }, WALLET_ID);
  eq(snap.body, '', 'nothing renders for another owner');
  ok(snap.status.includes('does not belong to the connected owner'), 'the refusal names the scope check');
});

test('04. detail keeps the full card — it is not a compact list row', () => {
  const detail = extractFrom(html, 'showAgentWalletDetail');
  ok(detail.includes('agentWalletCardHtml(w, panelPaymentGateFor(w.agentId)'), 'detail renders the shared full card');
  notOk(detail.includes('agentCompactRowHtml'), 'detail never renders compact list rows');
  ok(detail.includes('auditEventsHtml(events)'), 'detail owns the per-wallet audit trail');
  ok(detail.includes('agent-send-recipient'), 'detail owns the per-wallet Send form');
  ok(detail.includes('data-action="pause"'), 'detail owns the Pause control');
  ok(detail.includes('data-action="revoke"'), 'detail owns the Revoke control');
  ok(detail.includes("if (!owner || owner.state !== 'session-active')"), 'detail keeps its session gate');
  ok(detail.includes('w.ownerWalletAddress !== owner.account'), 'detail keeps its owner-scope check');
});

// ── Public wallet list (no session) ──────────────────────────────────────

test('05. no session renders the list and hero from public data, read-only', async () => {
  const h = makeWalletListSession();
  const snap = await h.run({ owner: null, publicOwner: OWNER, wallets: [liveWallet()] });
  eq(snap.mount, '<div class="agent-runtime-card">CARD</div>', 'the cards render from public data');
  eq(snap.badge, 'LIVE — BACKEND', 'public render carries the live badge');
  ok(snap.statusText.includes('1 agent wallet (public data — read-only)'), 'status says the data is public');
  ok(snap.statusText.includes('Showing public wallet data — connect your Concordium Wallet to use Send, Pause, Revoke.'), 'status says what needs a session');
  notOk(snap.statusText.includes('for owner'), 'the loaded line never names a session owner when there is none');
  eq(snap.fetchCalls, 1, 'one public list read');
  eq(snap.bindCalls, 1, 'card actions bind on the public render');
});

test('06. no session and no public owner is an honest empty state, not a fake list', async () => {
  const h = makeWalletListSession();
  const snap = await h.run({ owner: null, publicOwner: null, wallets: [liveWallet()] });
  eq(snap.mount, '', 'nothing renders without a resolvable public owner');
  eq(snap.badge, 'UNAVAILABLE', 'the badge says unavailable');
  ok(snap.statusText.includes('No active owner session and no public owner could be resolved'), 'the status names both missing pieces');
  eq(snap.fetchCalls, 0, 'no list read is attempted without an owner');
});

test('07. an empty public list is EMPTY, not live', async () => {
  const h = makeWalletListSession();
  const snap = await h.run({ owner: null, publicOwner: OWNER, wallets: [] });
  eq(snap.mount, '', 'no cards for zero wallets');
  eq(snap.badge, 'EMPTY', 'zero wallets is EMPTY');
  ok(snap.statusText.includes('No agent wallets yet for the public owner'), 'empty text names the public owner, not a session');
});

test('08. the session path still renders with the owner line', async () => {
  const h = makeWalletListSession();
  const snap = await h.run({ owner: sessionOwner(), wallets: [liveWallet()] });
  eq(snap.mount, '<div class="agent-runtime-card">CARD</div>', 'the cards render with a session');
  eq(snap.badge, 'LIVE — BACKEND', 'session render carries the live badge');
  ok(snap.statusText.startsWith('1 agent wallet for owner ' + OWNER), 'session loaded line still names the owner');
  eq(snap.fetchCalls, 1, 'one session list read');
});

test('09. every action on a publicly rendered card still needs a session', () => {
  // Send: the card links to the detail route, it never pays inline —
  // and the detail view plus the checkout both refuse without a
  // session-active owner.
  const card = extractFrom(html, 'agentWalletCardHtml');
  ok(card.includes('<a class="wallet-send-btn" href="#/agents/${escapeHtml(w.walletId)}">'), 'Send navigates to the detail route');
  notOk(card.includes('runAgentCheckout'), 'the card never starts a checkout inline');
  const checkout = extractFrom(html, 'runAgentCheckout');
  ok(checkout.includes("if (!owner || owner.state !== 'session-active')"), 'checkout refuses without a session');
  const detail = extractFrom(html, 'showAgentWalletDetail');
  ok(detail.includes("if (!owner || owner.state !== 'session-active')"), 'detail refuses without a session');
  // Pause / Resume / Revoke: only the detail view wires them, and the
  // control call itself refuses without a session-active owner.
  const control = extractFrom(html, 'walletControl');
  ok(control.includes("if (!owner || owner.state !== 'session-active')"), 'wallet control refuses without a session');
  ok(control.includes("apiJsonTimeout('/api/wallet/challenge'"), 'control needs a fresh owner-signed challenge');
  // Authorize / revoke: the flow needs the live Browser Wallet
  // provider and the owner account the server expects — no session,
  // no provider, no grant.
  const auth = extractFrom(html, 'separateOwnerAuthorization');
  ok(auth.includes('detectConcordiumProvider'), 'authorize needs the live wallet provider');
  ok(auth.includes('select_owner_account_in_wallet'), 'authorize needs the expected owner account selected');
  // The public list loader never calls a write route.
  const loader = extractFrom(html, 'loadAgentWallets');
  notOk(loader.includes('runAgentCheckout'), 'public loader never checks out');
  notOk(loader.includes('walletControl'), 'public loader never controls a wallet');
  notOk(loader.includes('separateOwnerAuthorization'), 'public loader never authorizes');
});

// ── Preserve-last-good on a failed list read ─────────────────────────────

test('10. a first-load list failure is an honest error with no cards', async () => {
  const h = makeWalletListSession();
  const snap = await h.run({ owner: sessionOwner(), walletsError: 'api_unreachable' });
  eq(snap.mount, '', 'nothing renders on a first-load failure');
  eq(snap.badge, 'UNAVAILABLE', 'first-load failure is UNAVAILABLE');
  ok(snap.statusHtml.includes('Agent wallets unavailable'), 'the error names itself');
  ok(snap.statusHtml.includes('No agent wallet data shown'), 'first load shows no data, honestly');
});

test('11. a later list failure keeps the cards and marks the badge stale', async () => {
  const h = makeWalletListSession();
  const first = await h.run({ owner: sessionOwner(), wallets: [liveWallet()] });
  eq(first.mount, '<div class="agent-runtime-card">CARD</div>', 'first load renders');
  const second = await h.run({ owner: sessionOwner(), walletsError: 'api_unreachable' });
  eq(second.mount, first.mount, 'the cards stay on screen');
  eq(second.badge, 'LIVE — STALE', 'the badge says the shown data is stale');
  eq(second.badgeClass, 'badge-inconclusive', 'stale uses the inconclusive vocabulary: not fresh, not a failure verdict');
  ok(second.statusHtml.includes('Last shown wallets retained'), 'the status says the last good data is retained');
});

test('12. a first-load Agents failure is an honest error with no rows', async () => {
  const h = makeAgentsPageSession();
  const snap = await h.run({ walletsError: 'api_unreachable' });
  eq(snap.grid, '', 'no rows on a first-load failure');
  eq(snap.badge, 'UNAVAILABLE — API ERROR', 'first-load failure keeps the API-error badge');
  ok(snap.statusHtml.includes('Agent wallets unavailable'), 'the error names itself');
  ok(snap.statusHtml.includes('No agent data shown'), 'first load shows no data, honestly');
});

test('13. a later Agents failure keeps the rows and marks the badge stale', async () => {
  const h = makeAgentsPageSession();
  const first = await h.run({ wallets: [liveWallet()] });
  ok(first.grid.includes('agent-compact-row'), 'first load renders the compact rows');
  eq(first.badge, 'LIVE — BACKEND', 'first load carries the live badge');
  const second = await h.run({ walletsError: 'api_unreachable' });
  eq(second.grid, first.grid, 'the rows stay on screen');
  eq(second.badge, 'LIVE — STALE', 'the badge says the shown data is stale');
  eq(second.badgeClass, 'badge-inconclusive', 'stale uses the inconclusive vocabulary');
  ok(second.statusHtml.includes('Last shown agents retained'), 'the status says the last good data is retained');
});

test('14. the Agents badge reserves its widest text', () => {
  const rule = cssRule('#agents-live-badge');
  ok(rule.includes('min-width: 232px;'), 'badge reserves the 29-character widest text (UNAVAILABLE — NO OWNER ACCESS)');
  ok(rule.includes('justify-content: center;'), 'badge text stays centred in the reserved width');
  ok(cssRule('.at-page-h1').includes('flex-wrap: wrap;'), 'the h1 wraps, so the reserved badge drops to its own line on a narrow phone instead of overflowing');
});

// ── Responsive checks + icon feedback ────────────────────────────────────

test('15. a lone stat card cannot overflow a narrow phone', () => {
  const rule = cssRule('.stats-grid:has(> :only-child)');
  ok(rule.includes('grid-template-columns: minmax(min(300px, 100%), 460px);'), 'the 300px floor clamps to the width actually available');
  eq(html.split('minmax(300px').length - 1, 0, 'no unclamped 300px floor remains');
});

test('16. Refresh and Copy feedback keep their icons', () => {
  const refresh = extractFrom(html, 'refreshOneLiveBalance');
  ok(refresh.includes("iconHtml + 'Refreshing…'"), 'Refreshing state keeps the refresh icon');
  ok(refresh.includes('btn.innerHTML = prevHtml'), 'the button restores its original icon + label');
  notOk(refresh.includes('btn.textContent'), 'refresh never wipes the button children with textContent');
  const bind = extractFrom(html, 'bindWalletCardActions');
  ok(bind.includes("iconHtml + 'Copied'"), 'wallet Copy feedback keeps the copy icon');
  ok(bind.includes('btn.innerHTML = prevHtml'), 'wallet Copy restores the original icon + label');
  notOk(bind.includes("btn.textContent = 'Copied'"), 'wallet Copy never wipes the icon with textContent');
  ok(html.includes("iconHtml + 'Copied \\u2713'"), 'table Copy feedback keeps the copy icon');
  ok(html.includes('btn.innerHTML = prevHtml; }, 1200);'), 'table and pill Copy restore the original markup');
});

test('17. KPI badges put the status icon before the text', () => {
  ok(html.includes('<span class="badge-failed"><svg class="at-status-ic"'), 'failed KPI badge carries its icon first');
  ok(html.includes('</svg>UNAVAILABLE</span>'), 'UNAVAILABLE badge reads icon, then text');
  ok(html.includes('</svg>EMPTY</span>'), 'EMPTY badge reads icon, then text');
  notOk(html.includes('UNAVAILABLE<svg'), 'no icon-after-text UNAVAILABLE badge remains');
  notOk(html.includes('EMPTY<svg'), 'no icon-after-text EMPTY badge remains');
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
console.log(`\nwallet-public-list: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
