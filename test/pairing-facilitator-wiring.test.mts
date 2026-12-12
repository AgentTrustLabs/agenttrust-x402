/**
 * Pairing-server facilitator wiring (fail-closed selection).
 *
 * Rules pinned here:
 *   - a configured AGENTTRUST_FACILITATOR_URL settles through the
 *     real HTTP facilitator: verify / settle / supported hit that
 *     URL, never the mock;
 *   - the mock runs only behind the explicit
 *     AGENTTRUST_X402_MOCK_FACILITATOR=1 flag, and its settlements
 *     are simulated (`simulated: true`) — the mock never settles a
 *     real transaction;
 *   - with neither set (or a malformed URL, or any mock-flag value
 *     other than exactly '1') the launcher refuses to start.
 *
 * No chain, no broadcast, no signing. The HTTP stub is loopback.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/pairing-facilitator-wiring.test.mts
 */

import { eq, ok, throws } from './helpers.mjs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  resolvePairingFacilitator,
  resolvePairingSettleToken,
  createPairingFacilitator,
} from '../src/pairing/facilitatorWiring.js';
import { buildPaymentRequirements } from '../src/payments/x402.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name, fn) => tests.push([name, fn]);

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const PAY_TO = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SENDER = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';

test('01. a configured URL selects real HTTP mode (trailing slash stripped)', () => {
  const sel = resolvePairingFacilitator({ AGENTTRUST_FACILITATOR_URL: 'http://127.0.0.1:8788/' });
  eq(sel.kind, 'http', 'http mode');
  if (sel.kind === 'http') eq(sel.url, 'http://127.0.0.1:8788', 'slash stripped');
});

test('02. the explicit mock flag selects mock mode', () => {
  const sel = resolvePairingFacilitator({ AGENTTRUST_X402_MOCK_FACILITATOR: '1' });
  eq(sel.kind, 'mock', 'mock mode');
});

test('03. neither set refuses startup; a malformed URL refuses too', () => {
  throws(() => resolvePairingFacilitator({}), 'not configured', 'empty env refuses');
  throws(() => resolvePairingFacilitator({ AGENTTRUST_X402_MOCK_FACILITATOR: '0' }), 'not configured', "'0' is not the explicit flag");
  throws(() => resolvePairingFacilitator({ AGENTTRUST_X402_MOCK_FACILITATOR: 'yes' }), 'not configured', "'yes' is not the explicit flag");
  throws(() => resolvePairingFacilitator({ AGENTTRUST_FACILITATOR_URL: 'not-a-url' }), 'not a valid URL', 'malformed URL refuses');
  throws(() => resolvePairingFacilitator({ AGENTTRUST_FACILITATOR_URL: 'ftp://127.0.0.1:8788' }), 'must use http', 'non-http scheme refuses');
});

test('03b. URL together with the mock flag is refused (no silent precedence)', () => {
  throws(
    () => resolvePairingFacilitator({ AGENTTRUST_FACILITATOR_URL: 'http://127.0.0.1:8788', AGENTTRUST_X402_MOCK_FACILITATOR: '1' }),
    'ambiguous',
    'both configured refuses',
  );
});

test('03c. staging cannot reach the production facilitator port through the pairing resolver', () => {
  throws(
    () => resolvePairingFacilitator({ AGENTTRUST_FACILITATOR_URL: 'http://127.0.0.1:8787', AGENTTRUST_ENV: 'staging' }),
    'production facilitator port',
    'staging + 8787 refused',
  );
  throws(
    () => resolvePairingFacilitator({ AGENTTRUST_FACILITATOR_URL: 'http://127.0.0.1:8787' }),
    'AGENTTRUST_ENV is not set',
    'undeclared + 8787 refused',
  );
  eq(resolvePairingFacilitator({ AGENTTRUST_FACILITATOR_URL: 'http://127.0.0.1:8787', AGENTTRUST_ENV: 'local' }).kind, 'http', 'local may use 8787 explicitly');
});

test('04. real mode talks to the configured URL, never the mock', async () => {
  const seen: string[] = [];
  const stub = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, isValid: true, success: true, transaction: 'aa'.repeat(32), network: CAIP2 }));
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', () => resolve()));
  const port = (stub.address() as AddressInfo).port;
  try {
    const { facilitator, selection } = createPairingFacilitator({ AGENTTRUST_FACILITATOR_URL: `http://127.0.0.1:${port}` });
    eq(selection.kind, 'http', 'http selection');
    ok(!('simulated' in facilitator && (facilitator as { simulated?: boolean }).simulated === true), 'real facilitator is not marked simulated');
    const requirements = buildPaymentRequirements({ payTo: PAY_TO, amountMicroCcd: '1', resourceUrl: 'https://example.com/protected', network: CAIP2, maxTimeoutSeconds: 60 });
    await facilitator.getSupported();
    await facilitator.verify({ payload: { signedTransaction: {} } } as never, requirements);
    await facilitator.settle({ payload: { signedTransaction: {} } } as never, requirements);
    ok(seen.includes('GET /supported'), 'supported hit the stub');
    ok(seen.includes('POST /verify'), 'verify hit the stub');
    ok(seen.includes('POST /settle'), 'settle hit the stub');
  } finally {
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  }
});

test('05. mock mode never settles a real transaction (simulated, no chain)', async () => {
  const { facilitator, selection } = createPairingFacilitator({ AGENTTRUST_X402_MOCK_FACILITATOR: '1' });
  eq(selection.kind, 'mock', 'mock selection');
  eq((facilitator as { simulated?: boolean }).simulated, true, 'mock marks itself simulated');
  const requirements = buildPaymentRequirements({ payTo: PAY_TO, amountMicroCcd: '1', resourceUrl: 'https://example.com/protected', network: CAIP2, maxTimeoutSeconds: 60 });
  const payload = { payload: { signedTransaction: { version: 1, header: { sender: SENDER } } } } as never;
  const settled = await facilitator.settle(payload, requirements);
  ok(settled.success, 'mock settle answers');
  // The mock's hash is derived from the literal string `simulated:…` —
  // it is not a chain transaction hash and no receipt may carry an
  // explorer URL for it (that rule lives in the checkout).
  ok(typeof settled.transaction === 'string' && settled.transaction.length === 64, 'mock hash shape');
  const calls = (facilitator as { calls?: string[] }).calls ?? [];
  ok(calls.includes('settle'), 'settle went through the mock only');
});

const TOKEN = 'test-settle-token-0123456789abcdef';

test('06. settle token: null in mock, passed in real, malformed refuses, never in the selection', () => {
  const mockSel = resolvePairingFacilitator({ AGENTTRUST_X402_MOCK_FACILITATOR: '1' });
  eq(resolvePairingSettleToken({ AGENTTRUST_FACILITATOR_SETTLE_TOKEN: TOKEN }, mockSel), null, 'mock ignores the token');
  const realSel = resolvePairingFacilitator({ AGENTTRUST_FACILITATOR_URL: 'http://127.0.0.1:8788' });
  eq(resolvePairingSettleToken({}, realSel), null, 'real without a token stays null');
  eq(resolvePairingSettleToken({ AGENTTRUST_FACILITATOR_SETTLE_TOKEN: TOKEN }, realSel), TOKEN, 'real passes the token');
  throws(() => resolvePairingSettleToken({ AGENTTRUST_FACILITATOR_SETTLE_TOKEN: 'bad token' }, realSel), 'malformed', 'malformed token refuses');
  ok(!JSON.stringify(realSel).includes(TOKEN), 'selection carries no token');
});

test('07. the bearer is attached to /verify and /settle only, and never leaks', async () => {
  const seen: Array<{ path: string; auth: string | undefined }> = [];
  const stub = createServer((req, res) => {
    seen.push({ path: `${req.method} ${req.url}`, auth: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, isValid: true, success: true, transaction: 'bb'.repeat(32), network: CAIP2 }));
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', () => resolve()));
  const port = (stub.address() as AddressInfo).port;
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
  try {
    const { facilitator } = createPairingFacilitator({
      AGENTTRUST_FACILITATOR_URL: `http://127.0.0.1:${port}`,
      AGENTTRUST_FACILITATOR_SETTLE_TOKEN: TOKEN,
    });
    const requirements = buildPaymentRequirements({ payTo: PAY_TO, amountMicroCcd: '1', resourceUrl: 'https://example.com/protected', network: CAIP2, maxTimeoutSeconds: 60 });
    await facilitator.getSupported();
    await facilitator.verify({ payload: { signedTransaction: {} } } as never, requirements);
    await facilitator.settle({ payload: { signedTransaction: {} } } as never, requirements);
  } finally {
    console.log = origLog;
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  }
  const byPath = Object.fromEntries(seen.map((s) => [s.path, s.auth]));
  eq(byPath['GET /supported'], undefined, '/supported gets no bearer');
  eq(byPath['POST /verify'], `Bearer ${TOKEN}`, '/verify carries the bearer');
  eq(byPath['POST /settle'], `Bearer ${TOKEN}`, '/settle carries the bearer');
  ok(!logs.join('\n').includes(TOKEN), 'the token never reaches the log');
});

test('08. a facilitator that rejects the token fails the payment, not silently succeeds', async () => {
  const stub = createServer((req, res) => {
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'unauthorized' }));
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', () => resolve()));
  const port = (stub.address() as AddressInfo).port;
  try {
    const { facilitator } = createPairingFacilitator({ AGENTTRUST_FACILITATOR_URL: `http://127.0.0.1:${port}`, AGENTTRUST_FACILITATOR_SETTLE_TOKEN: TOKEN });
    const requirements = buildPaymentRequirements({ payTo: PAY_TO, amountMicroCcd: '1', resourceUrl: 'https://example.com/protected', network: CAIP2, maxTimeoutSeconds: 60 });
    let threw = false;
    try { await facilitator.verify({ payload: { signedTransaction: {} } } as never, requirements); } catch (e) { threw = true; ok(!String((e as Error).message).includes(TOKEN), 'error message carries no token'); }
    ok(threw, 'a 403 verify rejects instead of pretending success');
  } finally {
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  }
});

test('09. the mode probe reflects the configured facilitator', async () => {
  const { createFacilitatorModeProbe } = await import('../src/pairing/facilitatorWiring.js') as Record<string, any>;
  eq(typeof createFacilitatorModeProbe, 'function', 'probe factory exists');

  const mockProbe = createFacilitatorModeProbe({ kind: 'mock' });
  eq((await mockProbe()).mode, 'mock', 'explicit mock selection probes as mock');

  const seen: string[] = [];
  const realFetch = async (url: string) => {
    seen.push(String(url));
    return { status: 200, json: async () => ({ mode: 'real', canSign: true, settleAuthConfigured: true }) };
  };
  const realProbe = createFacilitatorModeProbe({ kind: 'http', url: 'http://127.0.0.1:8788' }, realFetch);
  const real = await realProbe();
  eq(real.mode, 'real', 'configured HTTP facilitator is not reported as mock');
  eq(real.canSign, true, 'health fields carried');
  eq(seen[0], 'http://127.0.0.1:8788/healthz', 'probe reads the configured facilitator health endpoint');

  const mockHealth = async () => ({ status: 200, json: async () => ({ mode: 'mock', canSign: false, settleAuthConfigured: false }) });
  const mockHttpProbe = createFacilitatorModeProbe({ kind: 'http', url: 'http://127.0.0.1:8788' }, mockHealth);
  eq((await mockHttpProbe()).mode, 'mock', 'an HTTP facilitator reporting mock stays mock');

  const downFetch = async () => { throw new Error('connection refused'); };
  const downProbe = createFacilitatorModeProbe({ kind: 'http', url: 'http://127.0.0.1:8788' }, downFetch);
  eq((await downProbe()).mode, 'unknown', 'unreachable facilitator probes as unknown, never as real or mock');
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name} — ${(e as Error).message}`);
  }
}
console.log(`\npairing-facilitator-wiring: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
