/**
 * Vault lock UI (Settings → Operator / Admin): Lock and Unlock
 * controls for the pairing server's signing-key vault. The Wallet
 * page shows only the read-only signing security status (LOCKED /
 * UNLOCKED / UNAVAILABLE) — the operator passphrase is never
 * entered there.
 *
 * Rules pinned here:
 *   - Lock posts to /api/vault/lock with no secret; Unlock posts the
 *     passphrase to /api/vault/unlock;
 *   - the passphrase field is type=password and is cleared IMMEDIATELY
 *     after submit — before any network call — and the passphrase is
 *     never written to the DOM, a status line, or a log; only the
 *     request body carries it;
 *   - the lock state shown comes from GET /api/vault/status (LOCKED /
 *     UNLOCKED / UNAVAILABLE), never from a guess;
 *   - an empty passphrase sends no request; a wrong passphrase reports
 *     the failure without ever showing the passphrase.
 *
 * Behaviour runs in a capability-free session with a stub DOM and a
 * stubbed apiJsonTimeout inside the VM. The passphrase used here is a
 * test-only string, never a real operator passphrase. No live vault
 * is ever locked or unlocked by these tests.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/vault-lock-ui.test.mts
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, ok, notOk } from './helpers.mjs';
import { CapabilityFreeSession } from './vm-sandbox.mts';
import { routeOwnerFor, fetchJsonForPath, resolveApiConfig } from '../web/api-routing.mjs';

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

// Test-only passphrase: never a real operator passphrase.
const TEST_PHRASE = 'vault-test-phrase-7f3a9';

const PREAMBLE = `
const __dom = {
  badge: { textContent: '', className: '' },
  input: { value: '' },
  status: { textContent: '', innerHTML: '' },
};
const document = {
  getElementById: function (id) {
    if (id === 'vault-lock-badge') return __dom.badge;
    if (id === 'vault-passphrase-input') return __dom.input;
    if (id === 'vault-lock-status') return __dom.status;
    return null;
  },
};
const __counters = { apiJsonTimeout: {} };
const __bodies = {};
async function apiJsonTimeout(path, init, timeout) {
  __counters.apiJsonTimeout[path] = (__counters.apiJsonTimeout[path] || 0) + 1;
  __bodies[path] = init && init.body ? init.body : null;
  const table = __state.vaultTable || {};
  const entry = table[path];
  if (entry !== undefined && entry !== null && entry.__error === true) throw new Error(entry.message || 'api_unreachable');
  if (!entry) throw new Error('api_unreachable');
  return entry;
}
async function walletApiJson(path, init, timeout) {
  return apiJsonTimeout(path, init, timeout);
}
function hasLivePairingSession() {
  return __state.hasSession !== false;
}
function __snapshot() {
  return {
    badgeText: __dom.badge.textContent,
    badgeClass: __dom.badge.className,
    inputValue: __dom.input.value,
    statusText: __dom.status.textContent,
    statusHtml: __dom.status.innerHTML,
    apiJsonTimeoutCalls: __counters.apiJsonTimeout,
    bodies: __bodies,
  };
}
function __resetApiCounters() {
  __counters.apiJsonTimeout = {};
  for (const k of Object.keys(__bodies)) delete __bodies[k];
  return JSON.stringify({ ok: true });
}
function __setInput() {
  __dom.input.value = __state.testPhrase || '';
  return JSON.stringify({ ok: true });
}
function __resetDom() {
  __dom.badge.textContent = '';
  __dom.badge.className = '';
  __dom.input.value = '';
  __dom.status.textContent = '';
  __dom.status.innerHTML = '';
  return JSON.stringify({ ok: true });
}
`;

const session = new CapabilityFreeSession({
  sources: [
    PREAMBLE,
    'async ' + extractFunctionSource('refreshVaultLockStatus'),
    'async ' + extractFunctionSource('lockVault'),
    'async ' + extractFunctionSource('unlockVault'),
    extractFunctionSource('errText'),
  ],
  exports: ['refreshVaultLockStatus', 'lockVault', 'unlockVault'],
  free: ['document', 'apiJsonTimeout', 'walletApiJson', 'hasLivePairingSession', 'errText', 'refreshVaultLockStatus'],
  controls: ['__resetApiCounters', '__setInput', '__resetDom'],
});

type Snap = {
  badgeText: string;
  badgeClass: string;
  inputValue: string;
  statusText: string;
  statusHtml: string;
  apiJsonTimeoutCalls: Record<string, number>;
  bodies: Record<string, string | null>;
};

const snap = () => session.snapshot() as Snap;
const callsFor = (path: string) => snap().apiJsonTimeoutCalls?.[path] ?? 0;
const setup = (table: Record<string, unknown>) => {
  session.control('__resetApiCounters');
  session.control('__resetDom');
  session.setState({ vaultTable: table, testPhrase: TEST_PHRASE });
};
const run = async (name: string) => {
  const r = await session.callAsync(name, []);
  if (r.error) throw new Error(String(r.error));
};

test('01. status locked shows LOCKED, status unlocked shows UNLOCKED', async () => {
  setup({ '/api/vault/status': { status: 200, body: { ok: true, locked: true } } });
  await run('refreshVaultLockStatus');
  eq(snap().badgeText, 'LOCKED', 'locked badge');
  eq(snap().badgeClass, 'badge-pending', 'locked badge class');
  ok(snap().statusText.includes('locked'), 'locked status text');
  setup({ '/api/vault/status': { status: 200, body: { ok: true, locked: false } } });
  await run('refreshVaultLockStatus');
  eq(snap().badgeText, 'UNLOCKED', 'unlocked badge');
  eq(snap().badgeClass, 'badge-live', 'unlocked badge class');
  ok(snap().statusText.includes('unlocked'), 'unlocked status text');
});

test('02. status failure is UNAVAILABLE, never a guessed state', async () => {
  setup({ '/api/vault/status': { __error: true, message: 'api_unreachable' } });
  await run('refreshVaultLockStatus');
  eq(snap().badgeText, 'UNAVAILABLE', 'unavailable badge');
  eq(snap().badgeClass, 'badge-failed', 'unavailable badge class');
  ok(snap().statusText.includes('unavailable'), 'honest status text');
  setup({ '/api/vault/status': { status: 200, body: { ok: true, locked: 'yes' } } });
  await run('refreshVaultLockStatus');
  eq(snap().badgeText, 'UNAVAILABLE', 'malformed status is unavailable');
});

test('03. lock posts with no secret, then refreshes the status', async () => {
  setup({
    '/api/vault/lock': { status: 200, body: { ok: true, locked: true } },
    '/api/vault/status': { status: 200, body: { ok: true, locked: true } },
  });
  await run('lockVault');
  eq(callsFor('/api/vault/lock'), 1, 'one lock call');
  eq(snap().bodies['/api/vault/lock'], null, 'lock carries no body');
  eq(callsFor('/api/vault/status'), 1, 'status refreshed after lock');
  eq(snap().badgeText, 'LOCKED', 'badge ends locked');
});

test('04. unlock clears the field immediately and never shows the passphrase', async () => {
  setup({
    '/api/vault/unlock': { status: 200, body: { ok: true, locked: false } },
    '/api/vault/status': { status: 200, body: { ok: true, locked: false } },
  });
  session.control('__setInput');
  await run('unlockVault');
  eq(snap().inputValue, '', 'field cleared');
  eq(callsFor('/api/vault/unlock'), 1, 'one unlock call');
  eq(snap().bodies['/api/vault/unlock'], JSON.stringify({ passphrase: TEST_PHRASE }), 'only the request body carries the passphrase');
  notOk(snap().statusText.includes(TEST_PHRASE), 'passphrase never in the status text');
  notOk(snap().statusHtml.includes(TEST_PHRASE), 'passphrase never in the status HTML');
  eq(snap().badgeText, 'UNLOCKED', 'badge ends unlocked');
});

test('05. unlock with an empty field sends no request', async () => {
  setup({});
  await run('unlockVault');
  eq(callsFor('/api/vault/unlock'), 0, 'no unlock call');
  ok(snap().statusText.includes('Enter the vault passphrase first.'), 'prompt to enter a passphrase');
});

test('06. unlock failure reports the error without ever showing the passphrase', async () => {
  setup({
    '/api/vault/unlock': { status: 422, body: { ok: false, error: 'vault_unlock_failed' } },
  });
  session.control('__setInput');
  await run('unlockVault');
  eq(snap().inputValue, '', 'field cleared even on failure');
  ok(snap().statusText.includes('Unlock failed'), 'failure reported');
  ok(snap().statusText.includes('vault_unlock_failed'), 'server error named');
  notOk(snap().statusText.includes(TEST_PHRASE), 'passphrase never in the failure text');
  notOk(snap().statusHtml.includes(TEST_PHRASE), 'passphrase never in the failure HTML');
});

test('07. the passphrase field is a password input in Settings Operator/Admin — never on the Wallet page — and the code never logs it', () => {
  ok(html.includes('id="vault-passphrase-input" type="password"'), 'password input');
  // The operator controls live in Settings → Operator / Admin, never
  // on the public Wallet page: slice the page sections and check each.
  const walletStart = html.indexOf('id="page-wallet"');
  const walletEnd = html.indexOf('PAGE 6: #/permissions', walletStart);
  const walletPage = html.slice(walletStart, walletEnd > walletStart ? walletEnd : walletStart + 8000);
  for (const id of ['vault-passphrase-input', 'vault-unlock-btn', 'vault-lock-btn']) {
    notOk(walletPage.includes('id="' + id + '"'), 'no ' + id + ' on the Wallet page');
  }
  ok(walletPage.includes('id="wallet-signing-status-badge"'), 'Wallet page shows the read-only signing status badge');
  ok(walletPage.includes('id="wallet-signing-status-text"'), 'Wallet page shows the read-only signing status text');
  const settingsStart = html.indexOf('id="page-settings"');
  const settingsPage = html.slice(settingsStart);
  for (const id of ['vault-passphrase-input', 'vault-unlock-btn', 'vault-lock-btn', 'vault-lock-badge']) {
    ok(settingsPage.includes('id="' + id + '"'), id + ' lives in Settings');
  }
  ok(settingsPage.includes('id="settings-card-operator-admin"'), 'Settings carries the Operator / Admin card');
  const unlock = extractFunctionSource('unlockVault');
  ok(unlock.indexOf("input.value = ''") >= 0, 'field is cleared');
  ok(unlock.indexOf("input.value = ''") < unlock.indexOf("'/api/vault/unlock'"), 'field is cleared BEFORE the request');
  ok(unlock.includes("JSON.stringify({ passphrase })"), 'passphrase goes only into the request body');
  notOk(unlock.includes('console.'), 'no console logging in unlock');
  notOk(unlock.includes('innerHTML'), 'unlock never writes HTML');
  const lock = extractFunctionSource('lockVault');
  notOk(lock.includes('passphrase'), 'lock never mentions a passphrase');
  notOk(lock.includes('console.'), 'no console logging in lock');
  ok(html.includes('id="vault-unlock-btn"'), 'unlock button exists');
  ok(html.includes('id="vault-lock-btn"'), 'lock button exists');
  ok(html.includes('id="vault-lock-badge"'), 'lock badge exists');
  const refresh = extractFunctionSource('refreshVaultLockStatus');
  ok(refresh.includes("'/api/vault/status'"), 'status comes from the status endpoint');
  const route = extractFunctionSource('handleRouteChange');
  ok(route.includes('refreshVaultLockStatus()'), 'wallet route refreshes the vault state');
});

test('08. /api/vault/* routes to pairing and reaches the server (no unknown_api_route)', async () => {
  eq(routeOwnerFor('/api/vault/status'), 'pairing', 'status routes to pairing');
  eq(routeOwnerFor('/api/vault/lock'), 'pairing', 'lock routes to pairing');
  eq(routeOwnerFor('/api/vault/unlock'), 'pairing', 'unlock routes to pairing');
  eq(routeOwnerFor('/api/vault/status?x=1'), 'pairing', 'a query string does not change the owner');
  eq(routeOwnerFor('/api/vaultx'), null, 'a longer sibling path is not owned by the vault prefix');
  const config = resolveApiConfig({ pairing: '', resource: '__UNSET__', a2a: '__UNSET__' });
  const calls: string[] = [];
  const mockFetch = async (url: string) => {
    calls.push(url);
    return { status: 200, json: async () => ({ ok: true, locked: true }) };
  };
  const res = await fetchJsonForPath(mockFetch, config, '/api/vault/status');
  eq(res.status, 200, 'the status read succeeds');
  eq(res.body && res.body.locked, true, 'the status body carries locked');
  eq(calls.length, 1, 'one fetch');
  eq(calls[0], '/api/vault/status', 'same-origin pairing path, unchanged');
  // The status read the UI performs goes through this route now: a
  // locked vault reports LOCKED from the live call, and UNAVAILABLE
  // only when the fetch itself fails or the response is malformed —
  // never because the route is unknown.
  setup({ '/api/vault/status': { status: 200, body: { ok: true, locked: true } } });
  await run('refreshVaultLockStatus');
  eq(snap().badgeText, 'LOCKED', 'locked vault reports LOCKED through the routed call');
});

test('09. the Wallet page mirror follows the vault status without any controls', () => {
  // The refresh writes the same LOCKED / UNLOCKED / UNAVAILABLE
  // verdict into the Wallet-page read-only mirror as into the
  // operator panel.
  const refresh = extractFunctionSource('refreshVaultLockStatus');
  ok(refresh.includes("getElementById('wallet-signing-status-badge')"), 'refresh updates the Wallet mirror badge');
  ok(refresh.includes("getElementById('wallet-signing-status-text')"), 'refresh updates the Wallet mirror text');
  notOk(refresh.includes('vault-passphrase-input'), 'refresh never touches the passphrase field');
});

test('10. lock and unlock refuse without a live owner session — no request sent', async () => {
  setup({
    '/api/vault/lock': { status: 200, body: { ok: true, locked: true } },
    '/api/vault/unlock': { status: 200, body: { ok: true, locked: false } },
  });
  session.setState({ hasSession: false, testPhrase: TEST_PHRASE });
  session.control('__setInput');
  await run('unlockVault');
  eq(callsFor('/api/vault/unlock'), 0, 'no unlock call without a session');
  ok(snap().statusText.includes('no active owner session'), 'unlock names the missing session');
  await run('lockVault');
  eq(callsFor('/api/vault/lock'), 0, 'no lock call without a session');
  ok(snap().statusText.includes('no active owner session'), 'lock names the missing session');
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
console.log(`\nvault-lock-ui: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
