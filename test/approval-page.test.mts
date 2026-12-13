/**
 * Approval page tests (`signing-site/agent-wallet.html`,
 * `signing-site/agent-wallet-context.js`).
 *
 * The page is a plain classic script, so the tests load it in a
 * node:vm context with stubbed document/window and call showSummary
 * directly: the fee cell must be the server's live chain-parameter
 * estimate (never a hardcoded rate), the expiry must read as a human date/time (raw unix
 * seconds only in the title attribute), and the network must read
 * Concordium Testnet. No network, no chain, no broadcast.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/approval-page.test.mts
 */

import { eq, ok, notOk } from './helpers.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const html = readFileSync(join(process.cwd(), 'signing-site/agent-wallet.html'), 'utf8');
const contextSrc = readFileSync(join(process.cwd(), 'signing-site/agent-wallet-context.js'), 'utf8');

interface StubEl {
  textContent: string;
  title: string;
  hidden: boolean;
  disabled: boolean;
  addEventListener: () => void;
}

function loadPage() {
  const els: Record<string, StubEl> = {};
  const mkEl = (): StubEl => ({ textContent: '', title: '', hidden: false, disabled: false, addEventListener: () => {} });
  const document = { getElementById: (id: string) => (els[id] ??= mkEl()) };
  const window = { addEventListener: () => {}, parent: { postMessage: () => {} } };
  const ctx = vm.createContext({ document, window, console });
  vm.runInContext(contextSrc, ctx);
  const showSummary = (ctx as unknown as { showSummary: (s: unknown, r: string) => void }).showSummary;
  const formatFeeEstimateCcd = (ctx as unknown as { formatFeeEstimateCcd: (e: unknown) => string }).formatFeeEstimateCcd;
  const formatExpiry = (ctx as unknown as { formatExpiry: (e: unknown) => string }).formatExpiry;
  return { els, showSummary, formatFeeEstimateCcd, formatExpiry };
}

const SUMMARY = {
  sender: '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E',
  recipient: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
  amountMicroCcd: '1',
  sponsor: '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK',
  // 2026-11-25 10:23:17 WIB — the first verified settlement's neighbourhood.
  expiry: 1795576997,
  energy: 635,
  feeEstimateMicroCcd: '5080000',
  feeEstimateSource: 'live-chain-parameters',
};

test('01. fee estimate is the server live-parameter figure, labelled an estimate; missing data is unavailable', () => {
  const { formatFeeEstimateCcd } = loadPage();
  eq(formatFeeEstimateCcd({ feeEstimateMicroCcd: '5080000' }), '~5.08 CCD (estimate, live chain parameters)', 'server figure rendered as CCD');
  eq(formatFeeEstimateCcd({ feeEstimateMicroCcd: '4820000' }), '~4.82 CCD (estimate, live chain parameters)', 'second figure rendered');
  eq(formatFeeEstimateCcd({ feeEstimateMicroCcd: null }), 'Unavailable \u2014 live fee data missing', 'null estimate is unavailable, never a guessed rate');
  eq(formatFeeEstimateCcd({}), 'Unavailable \u2014 live fee data missing', 'missing estimate is unavailable');
  eq(formatFeeEstimateCcd('not-a-number'), 'Unavailable \u2014 live fee data missing', 'unparsable input is honest');
});

test('02. expiry reads as a human date and time, never raw unix seconds', () => {
  const { formatExpiry } = loadPage();
  const out = formatExpiry(1795576997);
  notOk(out === '1795576997', 'expiry is not the raw unix value');
  ok(out.includes('2026'), 'expiry names the year');
  ok(/:/.test(out), 'expiry carries a time of day');
  eq(formatExpiry(0), 'Not available', 'zero expiry is not a date');
  eq(formatExpiry('bogus'), 'Not available', 'unparsable expiry is honest');
});

test('03. showSummary fills fee, human expiry, and network', () => {
  const { els, showSummary } = loadPage();
  showSummary(SUMMARY, 'req-1');
  eq(els['f-fee'].textContent, '~5.08 CCD (estimate, live chain parameters)', 'fee cell shows the live estimate');
  ok(els['f-expiry'].textContent.includes('2026'), 'expiry cell reads as a human date');
  notOk(els['f-expiry'].textContent.includes('1795576997'), 'expiry cell never shows raw unix seconds');
  eq(els['f-expiry'].title, '1795576997', 'raw unix seconds stay in the title attribute');
  eq(els['f-energy'].textContent, '635', 'energy still shown');
  eq(els['f-request'].textContent, 'req-1', 'request id still shown');
  eq(els['details'].hidden, false, 'details unhidden after summary');
});

test('04. page labels the network and states the estimate bounds', () => {
  ok(html.includes('<span id="f-network">Concordium Testnet</span>'), 'network row reads Concordium Testnet');
  ok(html.includes('<b>Estimated fee</b>'), 'estimated-fee row exists');
  ok(html.includes('id="f-fee"'), 'fee cell exists');
  ok(html.includes('live from the chain exchange parameters'), 'note names the live source');
  notOk(html.includes('8,000 &micro;CCD/NRG'), 'no hardcoded 8,000 rate remains');
  ok(html.includes('10 CCD fee cap'), 'note carries the 10 CCD cap');
  notOk(html.includes('Expires (unix)'), 'the raw-unix label is gone');
  ok(!contextSrc.includes("document.getElementById('f-expiry').textContent = String(summary.expiry)"), 'showSummary no longer renders raw unix expiry');
});

test('05. decision is an intent to the parent; the page never calls the decision endpoint', () => {
  ok(contextSrc.includes("'embedded-wallet/sign-transaction/decision'"), 'click posts a decision intent');
  ok(contextSrc.includes('requestHash: current.requestHash'), 'intent carries the request hash');
  ok(contextSrc.includes('approvalToken: current.approvalToken'), 'intent carries the token only after the click');
  notOk(contextSrc.includes("fetch('/api/agent-wallet/decision'"), 'page holds no session credential and never decides directly');
  ok(contextSrc.includes('requestHash: body.requestHash'), 'page stores the minted request hash');
});


function loadBridge() {
  const els: Record<string, StubEl> = {};
  const mkEl = (): StubEl => ({ textContent: '', title: '', hidden: false, disabled: false, addEventListener: () => {} });
  const document = { getElementById: (id: string) => (els[id] ??= mkEl()) };
  let handler: ((event: unknown) => Promise<void>) | null = null;
  const posted: unknown[] = [];
  const window = {
    addEventListener: (_type: string, fn: (event: unknown) => Promise<void>) => { handler = fn; },
    parent: { postMessage: (message: unknown) => { posted.push(message); } },
  };
  const fetchCalls: Array<{ url: string; init: { method?: string; body?: string } }> = [];
  const fetch = async (url: string, init: { method?: string; body?: string }) => {
    fetchCalls.push({ url, init });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true, requestId: 'req-1', sessionId: 'pairing-1', nonce: 'nonce-1',
        approvalToken: 'token-1', requestHash: 'ab'.repeat(32), summary: SUMMARY,
      }),
    };
  };
  const ctx = vm.createContext({ document, window, console, fetch });
  vm.runInContext(contextSrc, ctx);
  const dispatch = async (origin: string) => {
    if (!handler) throw new Error('message handler was not registered');
    await handler({
      origin,
      data: {
        type: 'embedded-wallet/sign-transaction/request',
        requestId: 'req-1', sessionId: 'pairing-1', nonce: 'nonce-1', txJson: {},
      },
    });
  };
  return { dispatch, fetchCalls, posted };
}

test('06. allowed parent origins reach the request endpoint; unrelated origins are ignored', async () => {
  for (const origin of [
    'https://api.sabokun.my.id',
    'https://wallet.sabokun.my.id',
    'http://127.0.0.1:4518',
    'http://localhost:4518',
    'http://127.0.0.1:4517',
    'http://localhost:4517',
  ]) {
    const bridge = loadBridge();
    await bridge.dispatch(origin);
    eq(bridge.fetchCalls.length, 1, `${origin} is accepted`);
    eq(bridge.fetchCalls[0].url, 'api/agent-wallet/request', 'request path stays relative to the page');
    eq(bridge.fetchCalls[0].init.method, 'POST', 'request method unchanged');
    eq(JSON.parse(bridge.fetchCalls[0].init.body ?? '{}').origin, origin, 'parent origin forwarded for backend validation');
  }
  const bridge = loadBridge();
  await bridge.dispatch('https://evil.example');
  eq(bridge.fetchCalls.length, 0, 'unrelated origin never reaches the request endpoint');
  eq(bridge.posted.length, 0, 'unrelated origin is rejected silently');
});

test('07. relative request path resolves under the canonical prefix and at a loopback root', () => {
  eq(
    new URL('api/agent-wallet/request', 'https://api.sabokun.my.id/agenttrust/agent-wallet.html').pathname,
    '/agenttrust/api/agent-wallet/request',
    'canonical prefix is preserved, not site root',
  );
  eq(
    new URL('api/agent-wallet/request', 'http://127.0.0.1:4518/agent-wallet.html').pathname,
    '/api/agent-wallet/request',
    'loopback root mounting still resolves to the pairing endpoint',
  );
  notOk(contextSrc.includes("fetch('/api/agent-wallet/request'"), 'no absolute-root request fetch remains');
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
console.log(`\napproval-page: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
