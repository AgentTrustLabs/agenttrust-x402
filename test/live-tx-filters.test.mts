/**
 * Live-settlements Agent/Wallet filters (frontend): the Transactions page
 * offers two pickers — Agent and Wallet — that send the selected values as
 * GET /api/payments query parameters.
 *
 * Asserts, on the page markup and the list loader code:
 *   - the filter bar lives in the live panel between the status line and
 *     the table mount, built on the existing custom dropdown pattern
 *     ([data-at-dropdown] + hidden input + listbox menu), never a native
 *     <select>;
 *   - the request path is '/api/payments' with no filter, and appends
 *     only the set parameters (agent, wallet, or both) with
 *     encodeURIComponent — AND semantics, exactly the backend contract;
 *   - the option lists come from the most recent UNFILTERED response, so
 *     a filtered response never narrows them; clearing one filter never
 *     clears the other; clear-all returns to the unfiltered list;
 *   - a filtered empty result renders "No payment records match the
 *     selected filters." (the unfiltered empty text is unchanged);
 *   - a failed load renders a Retry button that re-runs the load with
 *     the current filters;
 *   - null attribution is never fabricated: a record without Agent/Wallet
 *     renders "not recorded", is absent from every filtered result, and
 *     never appears in the option lists.
 *
 * Behavioural probes run the extracted loader against stubbed DOM/fetch
 * (same harness pattern as live-tx-kpi): the fetch stub filters the
 * dataset by the URL parameters, exactly as the API does, so AND
 * semantics and the filtered empty state are exercised through the real
 * loader and the real table renderer — no browser, no server, no live API.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, ok, notOk } from './helpers.mjs';
import { CapabilityFreeSession, staticConstObject } from './vm-sandbox.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'web', 'prototype-v5-6.html'), 'utf8');

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

/** Value equality for arrays/objects: eq() is strict reference equality. */
const eqJson = (actual: unknown, expected: unknown, label: string) => eq(JSON.stringify(actual), JSON.stringify(expected), label);

function extractConstObject(name: string): unknown {
  const start = html.indexOf(`const ${name} = {`);
  ok(start >= 0, `const ${name} exists`);
  const brace = html.indexOf('{', start);
  let depth = 0;
  for (let j = brace; j < html.length; j++) {
    if (html[j] === '{') depth++;
    else if (html[j] === '}') {
      depth--;
      if (depth === 0) return staticConstObject(html.slice(brace, j + 1));
    }
  }
  throw new Error(`unbalanced const ${name}`);
}

// The live table's Network column reads this map (verbatim from the page).
const TESTNET_NETWORK_LABELS = extractConstObject('TESTNET_NETWORK_LABELS') as Record<string, string>;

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

// ── static: the filter bar ───────────────────────────────────────────────

test('01. the filter bar lives in the live panel, on the custom dropdown pattern', () => {
  const panel = html.indexOf('id="live-payments-section"');
  ok(panel >= 0, 'live panel exists');
  const bar = html.indexOf('id="live-tx-filter-bar"', panel);
  ok(bar > panel, 'filter bar is inside the live panel');
  const summary = html.indexOf('id="live-payment-summary"', panel);
  const mount = html.indexOf('id="live-tx-table-mount"', panel);
  ok(summary > 0 && bar > summary, 'filter bar sits below the status line');
  ok(mount > bar, 'filter bar sits above the table mount');
  ok(html.includes('id="live-tx-agent-filter"'), 'agent picker exists');
  ok(html.includes('id="live-tx-wallet-filter"'), 'wallet picker exists');
  ok(html.includes('id="live-tx-agent-filter-input"'), 'agent picker has a hidden input value store');
  ok(html.includes('id="live-tx-wallet-filter-input"'), 'wallet picker has a hidden input value store');
  ok(html.includes('id="live-tx-clear-filters"'), 'clear-all button exists');
  ok(html.includes('id="live-tx-active-filters"'), 'active-filter indicator exists');
  ok(html.includes('data-at-dropdown id="live-tx-agent-filter"') || html.includes('data-at-dropdown" id="live-tx-agent-filter"') || html.indexOf('data-at-dropdown', bar) >= 0, 'agent picker uses the custom dropdown');
  const barEnd = html.indexOf('id="live-tx-table-mount"', bar);
  const barHtml = html.slice(bar, barEnd);
  notOk(barHtml.includes('<select'), 'no native select in the filter bar');
  ok(barHtml.includes('All agents'), 'agent picker offers the no-filter choice');
  ok(barHtml.includes('All wallets'), 'wallet picker offers the no-filter choice');
  ok(barHtml.includes('Clear all'), 'clear-all action is labelled');
});

// ── pure: path builder, option derivation, active text ───────────────────

const pureSession = new CapabilityFreeSession({
  sources: [
    "let liveTxFilters = { agent: '', wallet: '' };",
    'let liveTxFilterOptionsCache = { agents: [], wallets: [] };',
    'function __setLiveTxFilters(agent, wallet) { liveTxFilters.agent = agent; liveTxFilters.wallet = wallet; }',
    extractFunctionSource('liveTxPaymentsPath'),
    extractFunctionSource('liveTxFilterOptions'),
    extractFunctionSource('liveTxActiveFilterText'),
  ],
  exports: ['__setLiveTxFilters', 'liveTxPaymentsPath', 'liveTxFilterOptions', 'liveTxActiveFilterText'],
  free: ['liveTxFilters', 'liveTxFilterOptionsCache'],
});
const setFilters = (agent: string, wallet: string) => {
  pureSession.callSync('__setLiveTxFilters', [agent, wallet]);
};
const path = () => pureSession.callSync('liveTxPaymentsPath', []).value as string;
const optionsOf = (payments: unknown) => pureSession.callSync('liveTxFilterOptions', [payments]).value as { agents: string[]; wallets: string[] };
const activeText = () => pureSession.callSync('liveTxActiveFilterText', []).value as string;

test('02. default: no filter sends the plain list path', () => {
  setFilters('', '');
  eq(path(), '/api/payments', 'unfiltered path has no query string');
});

test('03. agent-only sends only the agent parameter', () => {
  setFilters('1004', '');
  eq(path(), '/api/payments?agent=1004', 'agent-only path');
});

test('04. wallet-only sends only the wallet parameter', () => {
  setFilters('', 'w_10d170ca7938666a2fcf26e4');
  eq(path(), '/api/payments?wallet=w_10d170ca7938666a2fcf26e4', 'wallet-only path');
});

test('05. agent + wallet sends both parameters together', () => {
  setFilters('1004', 'w_10d170ca7938666a2fcf26e4');
  eq(path(), '/api/payments?agent=1004&wallet=w_10d170ca7938666a2fcf26e4', 'combined path carries both');
});

test('06. parameter values are encoded; empty values are never sent', () => {
  setFilters('a&b=c d', '');
  eq(path(), '/api/payments?agent=a%26b%3Dc%20d', 'special characters are encoded');
  setFilters('', 'w%20x');
  eq(path(), '/api/payments?wallet=w%2520x', 'a literal percent in a value is encoded, not decoded');
  setFilters('', '');
  notOk(path().includes('agent='), 'no agent parameter without a filter');
  notOk(path().includes('wallet='), 'no wallet parameter without a filter');
  notOk(path().includes('?'), 'no query string without a filter');
});

test('07. option lists are the distinct attributed values, sorted, nulls excluded', () => {
  const opts = optionsOf([
    { agentId: '1500', walletId: 'w_e6c40638601ffa819304e575' },
    { agentId: '1004', walletId: 'w_10d170ca7938666a2fcf26e4' },
    { agentId: '1500', walletId: 'w_e6c40638601ffa819304e575' },
    { agentId: null, walletId: null },
    { agentId: '', walletId: '' },
    {},
    null,
  ]);
  eqJson(opts.agents, ['1004', '1500'], 'agents deduplicated and sorted');
  eqJson(opts.wallets, ['w_10d170ca7938666a2fcf26e4', 'w_e6c40638601ffa819304e575'], 'wallets deduplicated and sorted');
  const numeric = optionsOf([{ agentId: 1004, walletId: 'w_10d170ca7938666a2fcf26e4' }]);
  eqJson(numeric.agents, ['1004'], 'a numeric agent id is accepted as its string form');
  eqJson(optionsOf([]), { agents: [], wallets: [] }, 'no records means no options');
  eqJson(optionsOf(null), { agents: [], wallets: [] }, 'a null payload means no options');
});

test('08. the active-filter text names exactly the applied filters', () => {
  setFilters('', '');
  eq(activeText(), '', 'no text without a filter');
  setFilters('1004', '');
  eq(activeText(), 'Filtered by Agent #1004.', 'agent only');
  setFilters('', 'w_10d170ca7938666a2fcf26e4');
  eq(activeText(), 'Filtered by Wallet w_10d170ca7938666a2fcf26e4.', 'wallet only');
  setFilters('1500', 'w_e6c40638601ffa819304e575');
  eq(activeText(), 'Filtered by Agent #1500 · Wallet w_e6c40638601ffa819304e575.', 'both filters');
});

// ── behavioural harness: stubbed DOM/fetch, real loader + real renderer ──

type FixturePayment = {
  paymentDigest: string;
  transactionHash: string;
  state: string;
  updatedAt: number;
  blockHeight: string;
  amount: string;
  sponsorFeeMicroCcd: string;
  sender: string;
  recipient: string;
  agentId?: string | number | null;
  walletId?: string | null;
  finalized?: boolean;
  verification?: unknown;
};

const evidence = { available: true, observed: 'finalized', finalized: true, source: 'concordium-grpc', blockHash: 'a'.repeat(64) };
const pay = (digest: string, agentId: string | number | null, walletId: string | null, state = 'finalized', updatedAt = 1000): FixturePayment => ({
  paymentDigest: digest,
  transactionHash: digest,
  state,
  updatedAt,
  blockHeight: '51258594',
  amount: '1',
  sponsorFeeMicroCcd: '5100146',
  sender: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
  recipient: '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB',
  agentId,
  walletId,
  ...(state === 'finalized' ? { finalized: true, verification: { ...evidence } } : {}),
});

const W10 = 'w_10d170ca7938666a2fcf26e4';
const WE6 = 'w_e6c40638601ffa819304e575';
const fullDataset = (): FixturePayment[] => [
  pay('a'.repeat(64), '1004', W10, 'finalized', 1000),
  pay('b'.repeat(64), '1500', WE6, 'finalized', 1001),
  pay('c'.repeat(64), '1500', WE6, 'finalized', 1002),
  pay('d'.repeat(64), null, null, 'finalized', 1003),
  pay('e'.repeat(64), null, null, 'outcome_unknown', 1004),
];

const LOADER_MODULE_VARS = [
  'lastLiveTxSignature', 'lastLivePaymentSummary', 'hasSuccessfulLiveTxSnapshot',
  'liveTxRequestSeq', 'liveTxDisplayRepairRequired', 'liveTxRestoreFailedStep',
  'liveTxRestoreFailedDetail', 'ARCHIVE_SURFACE_IDS', 'boundLiveTxRows',
  'boundArchiveRows', 'liveTxListenersNeedRebind', 'archiveListenersNeedRebind',
  'liveTxFilters', 'liveTxFilterOptionsCache',
];

function makeFilterHarness() {
  let fullPayload: unknown = fullDataset();
  let fetchFails = false;
  let pageActive = true;
  let tabHidden = false;
  const preamble = `
const __dom = {
  mount: {
    _html: '',
    sets: 0,
    set innerHTML(v) { this._html = v; this.sets++; },
    get innerHTML() { return this._html; },
    querySelectorAll: function () { return []; },
  },
  kpi: { textContent: '—', title: '' },
  summary: { textContent: '' },
  agentInput: { value: '' },
  walletInput: { value: '' },
  agentMenu: {
    _html: '', _key: null,
    set innerHTML(v) { this._html = v; },
    get innerHTML() { return this._html; },
    getAttribute: function () { return this._key; },
    setAttribute: function (k, v) { this._key = v; },
  },
  walletMenu: {
    _html: '', _key: null,
    set innerHTML(v) { this._html = v; },
    get innerHTML() { return this._html; },
    getAttribute: function () { return this._key; },
    setAttribute: function (k, v) { this._key = v; },
  },
  agentLabel: { textContent: 'All agents' },
  walletLabel: { textContent: 'All wallets' },
  clearBtn: { hidden: true },
  activeEl: { textContent: '', hidden: true },
};
const __counters = { fetchCalls: 0, jsonCalls: 0, fetchUrls: [] };
const document = {
  getElementById: function (id) {
    if (id === 'live-tx-table-mount') return __dom.mount;
    if (id === 'live-tx-count') return __dom.kpi;
    if (id === 'live-payment-summary') return __dom.summary;
    if (id === 'live-tx-agent-filter-input') return __dom.agentInput;
    if (id === 'live-tx-wallet-filter-input') return __dom.walletInput;
    if (id === 'live-tx-clear-filters') return __dom.clearBtn;
    if (id === 'live-tx-active-filters') return __dom.activeEl;
    return null;
  },
  querySelector: function (sel) {
    if (sel === '#page-transactions.active' && __state.pageActive) return {};
    if (sel === '#live-tx-agent-filter .at-dropdown-menu') return __dom.agentMenu;
    if (sel === '#live-tx-wallet-filter .at-dropdown-menu') return __dom.walletMenu;
    if (sel === '#live-tx-agent-filter .at-dropdown-value') return __dom.agentLabel;
    if (sel === '#live-tx-wallet-filter .at-dropdown-value') return __dom.walletLabel;
    return null;
  },
  querySelectorAll: function () { return []; },
  get hidden() { return __state.tabHidden; },
};
function apiUrl(p) { return p; }
function applyArchiveDedup() {}
function renderArchive() {}
async function enrichLiveTxRows(payments) { return payments; }
async function enrichLiveTxAttribution(payments) { return payments; }
function __parseQuery(url) {
  const out = {};
  const q = String(url).split('?')[1] || '';
  if (!q) return out;
  const parts = q.split('&');
  for (let i = 0; i < parts.length; i++) {
    const eq = parts[i].indexOf('=');
    if (eq >= 0) out[decodeURIComponent(parts[i].slice(0, eq))] = decodeURIComponent(parts[i].slice(eq + 1));
  }
  return out;
}
async function fetch(url) {
  __counters.fetchCalls++;
  __counters.fetchUrls.push(url);
  if (__state.fetchFails) throw new Error('network down');
  const full = Array.isArray(__state.fullPayload) ? __state.fullPayload : [];
  const params = __parseQuery(url);
  let out = full;
  if (typeof params.agent === 'string') out = out.filter(function (p) { return p && String(p.agentId) === params.agent; });
  if (typeof params.wallet === 'string') out = out.filter(function (p) { return p && String(p.walletId) === params.wallet; });
  const body = { payments: out };
  return { ok: true, json: async function () { __counters.jsonCalls = (__counters.jsonCalls || 0) + 1; return body; } };
}
function __snapshot() {
  return {
    mountHtml: __dom.mount._html,
    mountSets: __dom.mount.sets,
    kpiText: __dom.kpi.textContent,
    kpiTitle: __dom.kpi.title,
    summaryText: __dom.summary.textContent,
    fetchCalls: __counters.fetchCalls,
    fetchUrls: __counters.fetchUrls.slice(),
    jsonCalls: __counters.jsonCalls,
    liveTxFilters: { agent: liveTxFilters.agent, wallet: liveTxFilters.wallet },
    liveTxFilterOptionsCache: { agents: liveTxFilterOptionsCache.agents.slice(), wallets: liveTxFilterOptionsCache.wallets.slice() },
    agentMenuHtml: __dom.agentMenu._html,
    walletMenuHtml: __dom.walletMenu._html,
    agentLabel: __dom.agentLabel.textContent,
    walletLabel: __dom.walletLabel.textContent,
    clearHidden: __dom.clearBtn.hidden,
    activeText: __dom.activeEl.textContent,
    activeHidden: __dom.activeEl.hidden,
    lastLivePaymentSummary: lastLivePaymentSummary,
    lastLiveTxSignature: lastLiveTxSignature,
    hasSuccessfulLiveTxSnapshot: hasSuccessfulLiveTxSnapshot,
  };
}
`;
  const rendererFns = [
    'escapeHtml', 'liveProofProgress', 'liveRowStateBadge', 'shortAddr',
    'formatMicroCcd', 'formatBlockTimeWib', 'formatLiveBlock',
    'formatLiveAmount', 'formatLiveFee', 'formatLiveTxTime',
    'formatLiveNetwork', 'formatLiveEnergy', 'renderLiveProofProgress',
    'ccdscanTxUrl', 'buildLiveTxTableHTML',
  ].map(extractFunctionSource);
  const loaderSrc = extractFunctionSource('loadLiveTxTable');
  const asyncLoaderSrc = loaderSrc.startsWith('async ') ? loaderSrc : `async ${loaderSrc}`;
  const session = new CapabilityFreeSession({
    sources: [
      preamble,
      'let lastLiveTxSignature = null;',
      "let lastLivePaymentSummary = '';",
      'let hasSuccessfulLiveTxSnapshot = false;',
      'let liveTxRequestSeq = 0;',
      'let liveTxDisplayRepairRequired = false;',
      'let liveTxRestoreFailedStep = null;',
      'let liveTxRestoreFailedDetail = null;',
      "const ARCHIVE_SURFACE_IDS = ['dashboard-tx-table-mount', 'transactions-page-table-mount', 'wallet-tx-table-mount'];",
      'const boundLiveTxRows = new WeakSet();',
      'const boundArchiveRows = new WeakSet();',
      'let liveTxListenersNeedRebind = false;',
      'let archiveListenersNeedRebind = false;',
      "let liveTxFilters = { agent: '', wallet: '' };",
      'let liveTxFilterOptionsCache = { agents: [], wallets: [] };',
      ...rendererFns,
      extractFunctionSource('liveTxPaymentsPath'),
      extractFunctionSource('liveTxFilterOptions'),
      extractFunctionSource('liveTxActiveFilterText'),
      extractFunctionSource('renderLiveTxFilterMenu'),
      extractFunctionSource('renderLiveTxFilters'),
      extractFunctionSource('liveTxFilterChanged'),
      extractFunctionSource('liveTxClearFilters'),
      extractFunctionSource('liveTxTableSignature'),
      extractFunctionSource('setLivePaymentStatus'),
      extractFunctionSource('updateLiveTxKpi'),
      extractFunctionSource('bindLiveTxRowListeners'),
      extractFunctionSource('bindArchiveRowListeners'),
      extractFunctionSource('captureLiveTxSnapshot'),
      extractFunctionSource('restoreLiveTxSnapshot'),
      extractFunctionSource('reportLiveTxRenderError'),
      extractFunctionSource('reportLiveTxRestoreError'),
      asyncLoaderSrc,
      extractFunctionSource('refreshLiveTxTable'),
    ],
    exports: [
      'escapeHtml', 'liveProofProgress', 'liveRowStateBadge', 'shortAddr',
      'formatMicroCcd', 'formatBlockTimeWib', 'formatLiveBlock',
      'formatLiveAmount', 'formatLiveFee', 'formatLiveTxTime',
      'formatLiveNetwork', 'formatLiveEnergy', 'renderLiveProofProgress',
      'ccdscanTxUrl', 'buildLiveTxTableHTML', 'liveTxPaymentsPath',
      'liveTxFilterOptions', 'liveTxActiveFilterText',
      'renderLiveTxFilterMenu', 'renderLiveTxFilters',
      'liveTxFilterChanged', 'liveTxClearFilters',
      'liveTxTableSignature', 'setLivePaymentStatus', 'updateLiveTxKpi',
      'bindLiveTxRowListeners', 'bindArchiveRowListeners',
      'captureLiveTxSnapshot', 'restoreLiveTxSnapshot',
      'reportLiveTxRenderError', 'reportLiveTxRestoreError',
      'loadLiveTxTable', 'refreshLiveTxTable',
    ],
    data: { location: { hash: '' }, TESTNET_NETWORK_LABELS },
    free: [
      'document', 'fetch', 'apiUrl', 'applyArchiveDedup',
      'realTransactionsData', 'renderArchive', 'enrichLiveTxRows',
      'enrichLiveTxAttribution', ...LOADER_MODULE_VARS,
    ],
  });
  const snap = () => session.snapshot();
  const syncState = () => session.setState({ fullPayload, fetchFails, pageActive, tabHidden });
  const load = async (isRefresh?: boolean) => {
    syncState();
    await session.callAsync('loadLiveTxTable', [isRefresh]);
  };
  const setFilter = async (kind: string, value: string) => {
    syncState();
    return session.callAsync('liveTxFilterChanged', [kind, value]);
  };
  const clearFilters = async () => {
    syncState();
    return session.callAsync('liveTxClearFilters', []);
  };
  return {
    load, setFilter, clearFilters,
    setFullPayload: (p: unknown) => { fullPayload = p; },
    setFetchFails: (v: boolean) => { fetchFails = v; },
    setPageActive: (v: boolean) => { pageActive = v; },
    setTabHidden: (v: boolean) => { tabHidden = v; },
    fetchCalls: () => Number(snap().fetchCalls ?? 0),
    fetchUrls: () => (snap().fetchUrls ?? []) as string[],
    lastFetchUrl: () => { const u = (snap().fetchUrls ?? []) as string[]; return u.length ? u[u.length - 1] : ''; },
    mountHtml: () => String(snap().mountHtml ?? ''),
    rows: () => (String(snap().mountHtml ?? '').match(/clickable-tx/g) ?? []).length,
    kpi: () => String(snap().kpiText ?? ''),
    summary: () => String(snap().summaryText ?? ''),
    filters: () => (snap().liveTxFilters ?? {}) as { agent: string; wallet: string },
    optionsCache: () => (snap().liveTxFilterOptionsCache ?? { agents: [], wallets: [] }) as { agents: string[]; wallets: string[] },
    agentMenuHtml: () => String(snap().agentMenuHtml ?? ''),
    walletMenuHtml: () => String(snap().walletMenuHtml ?? ''),
    agentLabel: () => String(snap().agentLabel ?? ''),
    walletLabel: () => String(snap().walletLabel ?? ''),
    clearHidden: () => Boolean(snap().clearHidden ?? true),
    activeText: () => String(snap().activeText ?? ''),
    activeHidden: () => Boolean(snap().activeHidden ?? true),
  };
}

// ── behavioural: the loader with filters ──────────────────────────────────

test('09. default: no filter fetches the plain path and shows every record', async () => {
  const h = makeFilterHarness();
  await h.load(false);
  eq(h.fetchCalls(), 1, 'one fetch');
  eq(h.lastFetchUrl(), '/api/payments', 'unfiltered fetch path');
  eq(h.rows(), 5, 'all five records render');
  eq(h.kpi(), '5', 'KPI counts the displayed records');
  eqJson(h.filters(), { agent: '', wallet: '' }, 'no filter active');
  eqJson(h.optionsCache(), { agents: ['1004', '1500'], wallets: [W10, WE6] }, 'options come from the unfiltered response');
  ok(h.agentMenuHtml().includes('Agent #1004'), 'agent menu offers Agent #1004');
  ok(h.agentMenuHtml().includes('Agent #1500'), 'agent menu offers Agent #1500');
  ok(h.walletMenuHtml().includes(W10), 'wallet menu offers the first wallet');
  ok(h.walletMenuHtml().includes(WE6), 'wallet menu offers the second wallet');
  eq(h.activeHidden(), true, 'no active-filter indicator without a filter');
  eq(h.clearHidden(), true, 'clear-all hidden without a filter');
});

test('10. agent-only filter fetches with the agent parameter and shows one row', async () => {
  const h = makeFilterHarness();
  await h.load(false);
  await h.setFilter('agent', '1004');
  eq(h.lastFetchUrl(), '/api/payments?agent=1004', 'agent-only fetch path');
  eq(h.rows(), 1, 'only the agent-1004 record renders');
  eq(h.kpi(), '1', 'KPI follows the filtered list');
  ok(h.mountHtml().includes('Agent #1004'), 'the shown row is Agent #1004');
  eq(h.activeText(), 'Filtered by Agent #1004.', 'indicator names the agent filter');
  eq(h.activeHidden(), false, 'indicator visible with a filter');
  eq(h.clearHidden(), false, 'clear-all visible with a filter');
  eqJson(h.filters(), { agent: '1004', wallet: '' }, 'only the agent filter is set');
});

test('11. wallet-only filter fetches with the wallet parameter', async () => {
  const h = makeFilterHarness();
  await h.load(false);
  await h.setFilter('wallet', WE6);
  eq(h.lastFetchUrl(), '/api/payments?wallet=' + WE6, 'wallet-only fetch path');
  eq(h.rows(), 2, 'both agent-1500 records render');
  eq(h.kpi(), '2', 'KPI follows the filtered list');
  ok(h.mountHtml().includes('Agent #1500'), 'the shown rows are Agent #1500');
  notOk(h.mountHtml().includes('Agent #1004'), 'Agent #1004 is not shown');
  eq(h.activeText(), 'Filtered by Wallet ' + WE6 + '.', 'indicator names the wallet filter');
});

test('12. agent + wallet together use AND semantics', async () => {
  const h = makeFilterHarness();
  await h.load(false);
  await h.setFilter('agent', '1500');
  await h.setFilter('wallet', WE6);
  eq(h.lastFetchUrl(), '/api/payments?agent=1500&wallet=' + WE6, 'combined fetch path carries both');
  eq(h.rows(), 2, 'both matching records render');
  eq(h.kpi(), '2', 'KPI follows the filtered list');
  eqJson(h.filters(), { agent: '1500', wallet: WE6 }, 'both filters are set');
  eq(h.activeText(), 'Filtered by Agent #1500 · Wallet ' + WE6 + '.', 'indicator names both filters');
});

test('13. a mismatched agent + wallet pair returns zero records (AND proven)', async () => {
  const h = makeFilterHarness();
  await h.load(false);
  await h.setFilter('agent', '1004');
  await h.setFilter('wallet', WE6);
  eq(h.lastFetchUrl(), '/api/payments?agent=1004&wallet=' + WE6, 'combined fetch path carries both');
  eq(h.rows(), 0, 'no record matches both');
  eq(h.kpi(), '0', 'KPI is zero for an empty filtered result');
  ok(h.mountHtml().includes('No payment records match the selected filters.'), 'filtered empty state renders');
  notOk(h.mountHtml().includes('No live settlements recorded yet.'), 'unfiltered empty text is not shown for a filtered empty result');
  ok(h.summary().includes('EMPTY — No payment records match the selected filters.'), 'status names the filtered empty result');
});

test('14. clearing the agent filter keeps the wallet filter', async () => {
  const h = makeFilterHarness();
  await h.load(false);
  await h.setFilter('agent', '1500');
  await h.setFilter('wallet', WE6);
  eq(h.rows(), 2, 'combined filter shows two rows');
  await h.setFilter('agent', '');
  eq(h.lastFetchUrl(), '/api/payments?wallet=' + WE6, 'fetch drops the agent parameter only');
  eq(h.rows(), 2, 'wallet-only filter still shows two rows');
  eqJson(h.filters(), { agent: '', wallet: WE6 }, 'wallet filter retained');
  eq(h.activeText(), 'Filtered by Wallet ' + WE6 + '.', 'indicator names only the wallet filter');
});

test('15. clearing the wallet filter keeps the agent filter', async () => {
  const h = makeFilterHarness();
  await h.load(false);
  await h.setFilter('agent', '1004');
  await h.setFilter('wallet', W10);
  eq(h.rows(), 1, 'combined filter shows one row');
  await h.setFilter('wallet', '');
  eq(h.lastFetchUrl(), '/api/payments?agent=1004', 'fetch drops the wallet parameter only');
  eq(h.rows(), 1, 'agent-only filter still shows one row');
  eqJson(h.filters(), { agent: '1004', wallet: '' }, 'agent filter retained');
});

test('16. clear-all returns the list to the unfiltered condition', async () => {
  const h = makeFilterHarness();
  await h.load(false);
  await h.setFilter('agent', '1500');
  await h.setFilter('wallet', WE6);
  eq(h.rows(), 2, 'combined filter shows two rows');
  await h.clearFilters();
  eq(h.lastFetchUrl(), '/api/payments', 'clear-all fetches the plain path');
  eq(h.rows(), 5, 'all five records render again');
  eq(h.kpi(), '5', 'KPI returns to the full count');
  eqJson(h.filters(), { agent: '', wallet: '' }, 'both filters cleared');
  eq(h.activeHidden(), true, 'indicator hidden after clear-all');
  eq(h.clearHidden(), true, 'clear-all hidden after clear-all');
  eqJson(h.optionsCache(), { agents: ['1004', '1500'], wallets: [W10, WE6] }, 'options are refreshed from the unfiltered response');
});

test('17. a no-match filter renders the filtered empty state, not the unfiltered one', async () => {
  const h = makeFilterHarness();
  await h.load(false);
  await h.setFilter('agent', '9999');
  eq(h.lastFetchUrl(), '/api/payments?agent=9999', 'no-match fetch path');
  eq(h.rows(), 0, 'no records render');
  eq(h.kpi(), '0', 'KPI is zero');
  ok(h.mountHtml().includes('No payment records match the selected filters.'), 'filtered empty state renders');
  notOk(h.mountHtml().includes('No live settlements recorded yet.'), 'unfiltered empty text is not shown');
});

test('18. an unfiltered empty response still renders the original empty state', async () => {
  const h = makeFilterHarness();
  h.setFullPayload([]);
  await h.load(false);
  eq(h.rows(), 0, 'no records render');
  eq(h.kpi(), '0', 'KPI is zero');
  ok(h.mountHtml().includes('No live settlements recorded yet.'), 'unfiltered empty state renders');
  ok(h.summary().includes('EMPTY — API returned no payment records.'), 'unfiltered empty status renders');
});

test('19. an API error renders a retry button; retrying reloads with the same filters', async () => {
  const h = makeFilterHarness();
  await h.load(false);
  await h.setFilter('agent', '1004');
  eq(h.rows(), 1, 'filtered load renders one row');
  h.setFetchFails(true);
  await h.load(false);
  // A failure after a successful snapshot reports STALE (the last summary
  // and counts are retained); ERROR is only for a first-ever failure.
  ok(h.summary().includes('STALE'), 'failed load with a prior snapshot reports STALE');
  ok(h.mountHtml().includes('>Retry<'), 'error state offers a retry button');
  ok(h.mountHtml().includes('onclick="loadLiveTxTable(false)"'), 'retry re-runs a fresh load');
  eq(h.kpi(), '1', 'the last count is retained through the failure');
  h.setFetchFails(false);
  await h.load(false);
  eq(h.lastFetchUrl(), '/api/payments?agent=1004', 'retry re-fetches with the same filter');
  eq(h.rows(), 1, 'retry renders the filtered row');
  eq(h.kpi(), '1', 'KPI recovers after retry');
  // A first-ever load failure (no snapshot yet) reports ERROR, not STALE.
  const h2 = makeFilterHarness();
  h2.setFetchFails(true);
  await h2.load(false);
  ok(h2.summary().includes('ERROR'), 'first-ever failed load reports ERROR');
  ok(h2.mountHtml().includes('>Retry<'), 'first-ever error state also offers a retry button');
});

test('20. null attribution stays correct: unfiltered shows "not recorded", filtered excludes it', async () => {
  const h = makeFilterHarness();
  await h.load(false);
  const nullRows = (h.mountHtml().match(/not recorded/g) ?? []).length;
  ok(nullRows >= 2, 'both null records render "not recorded" (found ' + nullRows + ')');
  ok(h.mountHtml().includes('Agent #1004'), 'attributed rows still show their agent');
  ok(h.mountHtml().includes('Agent #1500'), 'attributed rows still show their agent');
  await h.setFilter('agent', '1004');
  eq(h.rows(), 1, 'filtered list has one row');
  notOk(h.mountHtml().includes('not recorded'), 'no null record appears in a filtered result');
});

test('21. REGRESSION: a null record NEVER gets Agent/Wallet from another source', async () => {
  const h = makeFilterHarness();
  await h.load(false);
  const mount = h.mountHtml();
  // The null rows render the "not recorded" cell; no Agent # label is
  // attached to them, and no wallet id is invented for them.
  const rows = mount.split('<tr class="clickable-tx"').slice(1);
  eq(rows.length, 5, 'five rows render');
  const nullRowD = rows.find((r) => r.includes('d'.repeat(8)));
  const nullRowE = rows.find((r) => r.includes('e'.repeat(8)));
  ok(nullRowD !== undefined && nullRowE !== undefined, 'both null rows are present');
  for (const r of [nullRowD as string, nullRowE as string]) {
    ok(r.includes('not recorded'), 'null row renders "not recorded"');
    notOk(r.includes('Agent #'), 'null row carries no Agent label');
    notOk(r.includes(W10), 'null row carries no wallet id');
    notOk(r.includes(WE6), 'null row carries no wallet id');
  }
  // The option lists never contain a null/empty value.
  eqJson(h.optionsCache(), { agents: ['1004', '1500'], wallets: [W10, WE6] }, 'options contain only real attributed values');
  // A filtered load never enriches a null record into the result.
  await h.setFilter('wallet', WE6);
  eq(h.rows(), 2, 'wallet filter shows only attributed rows');
  notOk(h.mountHtml().includes('not recorded'), 'no null record is enriched into a filtered result');
});

test('22. a filter change replaces the display; re-selecting the same value fetches nothing new', async () => {
  const h = makeFilterHarness();
  await h.load(false);
  eq(h.rows(), 5, 'unfiltered shows five rows');
  const callsBefore = h.fetchCalls();
  await h.setFilter('agent', '1004');
  eq(h.rows(), 1, 'filtered shows one row — the stale unfiltered display is gone');
  eq(h.fetchCalls(), callsBefore + 1, 'one fetch for the filter change');
  await h.setFilter('agent', '1004');
  eq(h.fetchCalls(), callsBefore + 1, 're-selecting the same filter value triggers no new fetch');
  eq(h.rows(), 1, 'display is unchanged after the no-op re-selection');
  await h.setFilter('agent', '1500');
  eq(h.rows(), 2, 'changing to another agent replaces the display again');
  eq(h.lastFetchUrl(), '/api/payments?agent=1500', 'the new fetch carries the new filter');
});

test('23. the filter adds no pagination parameters; the full filtered list is returned', async () => {
  const h = makeFilterHarness();
  await h.load(false);
  await h.setFilter('agent', '1500');
  const url = h.lastFetchUrl();
  notOk(url.includes('limit='), 'no limit parameter is added by the filter');
  notOk(url.includes('offset='), 'no offset parameter is added by the filter');
  eq(url, '/api/payments?agent=1500', 'the filter URL carries only the filter parameters');
  eq(h.rows(), 2, 'the full filtered list renders (no client-side paging)');
  // The table has no pagination UI: every returned record is a row.
  eq(h.kpi(), '2', 'KPI equals the returned records, not a page size');
});

test('24. a filtered response never narrows the option lists', async () => {
  const h = makeFilterHarness();
  await h.load(false);
  eqJson(h.optionsCache(), { agents: ['1004', '1500'], wallets: [W10, WE6] }, 'options from the unfiltered load');
  await h.setFilter('agent', '1004');
  eqJson(h.optionsCache(), { agents: ['1004', '1500'], wallets: [W10, WE6] }, 'options unchanged while a filter is active');
  ok(h.agentMenuHtml().includes('Agent #1500'), 'the other agent stays selectable while filtered');
  await h.setFilter('agent', '');
  eqJson(h.optionsCache(), { agents: ['1004', '1500'], wallets: [W10, WE6] }, 'options refreshed from the unfiltered load after clearing');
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
console.log(`\nlive-tx-filters: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
