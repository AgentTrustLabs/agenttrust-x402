/**
 * A2A facilitator client: the DEDICATED attribution token
 * (AGENTTRUST_FACILITATOR_ATTRIBUTION_TOKEN) is sent as a Bearer token
 * ONLY on /settle, and ONLY when the settle carries attribution.
 *
 * It is never sent to /verify, /supported, or the read endpoints
 * (/payment, /payments), and never sent when no attribution is submitted.
 * Without the token, settlements still proceed (unattributed) — the client
 * never blocks a payment for a missing attribution credential.
 *
 * The token here is a throwaway test value, never the production token.
 * The operator token is not used anywhere in this file.
 */

import { createServer } from 'node:http';
import { eq, ok } from './helpers.mjs';
import { createHttpFacilitator } from '../src/payments/x402Sdk.js';

const ATTRIBUTION_TOKEN = 'test-attribution-token-only-for-tests';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

/** Capture server: records the Authorization header per path + the raw /settle body. */
const captureServer = () =>
  new Promise<{
    url: string;
    seen: Record<string, string | undefined>;
    body: { settle: string };
    close: () => Promise<void>;
  }>((resolve) => {
    const seen: Record<string, string | undefined> = {};
    const body: { settle: string } = { settle: '' };
    const server = createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0];
      seen[path] = req.headers['authorization'];
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        if (path === '/settle') body.settle = b;
        res.writeHead(200, { 'content-type': 'application/json' });
        if (path === '/settle') {
          res.end(JSON.stringify({ success: true, transaction: '00'.repeat(32), network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27' }));
        } else if (path === '/verify') {
          res.end(JSON.stringify({ isValid: true }));
        } else if (path === '/supported') {
          res.end(JSON.stringify({ x402Version: 2, accepts: [] }));
        } else {
          res.end(JSON.stringify({ ok: true, payments: [], count: 0 }));
        }
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ url: `http://127.0.0.1:${port}`, seen, body, close: () => new Promise<void>((r) => server.close(() => r())) });
    });
  });

const payloadFixture = () => ({
  x402Version: 2,
  resource: { url: 'agenttrust://resource/1004' },
  accepted: { scheme: 'exact', network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27', asset: 'CCD', amount: '250000', payTo: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d', maxTimeoutSeconds: 300, extra: {} },
  payload: { signedTransaction: {} },
});

test('01. client sends the attribution token on /settle when attribution is present', async () => {
  const s = await captureServer();
  try {
    const client = createHttpFacilitator({ url: s.url, attributionToken: ATTRIBUTION_TOKEN });
    const p = payloadFixture();
    const r = await client.settle(p as never, p.accepted as never, { attribution: { agentId: '1500', walletId: 'w_test' } });
    eq((r as Record<string, unknown>)['success'], true, 'settle returns the canned success');
    eq(s.seen['/settle'], `Bearer ${ATTRIBUTION_TOKEN}`, 'attribution token sent on /settle with attribution');
  } finally {
    await s.close();
  }
});

test('02. client does NOT send the attribution token on /settle when no attribution is submitted', async () => {
  const s = await captureServer();
  try {
    const client = createHttpFacilitator({ url: s.url, attributionToken: ATTRIBUTION_TOKEN });
    const p = payloadFixture();
    await client.settle(p as never, p.accepted as never);
    eq(s.seen['/settle'], undefined, 'no token on /settle without attribution');
  } finally {
    await s.close();
  }
});

test('03. client does NOT send the attribution token on /verify', async () => {
  const s = await captureServer();
  try {
    const client = createHttpFacilitator({ url: s.url, attributionToken: ATTRIBUTION_TOKEN });
    const p = payloadFixture();
    await client.verify(p as never, p.accepted as never);
    eq(s.seen['/verify'], undefined, 'no token on /verify');
  } finally {
    await s.close();
  }
});

test('04. client does NOT send the attribution token to the read endpoints', async () => {
  const s = await captureServer();
  try {
    const client = createHttpFacilitator({ url: s.url, attributionToken: ATTRIBUTION_TOKEN });
    await client.getSupported();
    eq(s.seen['/supported'], undefined, 'no token on /supported');
    await client.getPaymentDetail('00'.repeat(32));
    eq(s.seen['/payment/0000000000000000000000000000000000000000000000000000000000000000'], undefined, 'no token on /payment/:id');
    await client.listPayments(10);
    eq(s.seen['/payments'], undefined, 'no token on /payments');
  } finally {
    await s.close();
  }
});

test('05. missing dedicated token does not prevent settlement (settle succeeds, unattributed)', async () => {
  const s = await captureServer();
  try {
    const client = createHttpFacilitator({ url: s.url });
    const p = payloadFixture();
    const r = await client.settle(p as never, p.accepted as never, { attribution: { agentId: '1500', walletId: 'w_test' } });
    eq((r as Record<string, unknown>)['success'], true, 'settle succeeds without a token');
    eq(s.seen['/settle'], undefined, 'no token sent when none configured');
  } finally {
    await s.close();
  }
});

test('06. the attribution fields still ride on the settle envelope (unchanged by the token wiring)', async () => {
  const s = await captureServer();
  try {
    const client = createHttpFacilitator({
      url: s.url,
      attributionToken: ATTRIBUTION_TOKEN,
    });
    const p = payloadFixture();
    await client.settle(p as never, p.accepted as never, { attribution: { agentId: '1500', walletId: 'w_test' } });
    const parsed = JSON.parse(s.body.settle) as Record<string, unknown>;
    eq(parsed['agentId'], '1500', 'agentId on the envelope');
    eq(parsed['walletId'], 'w_test', 'walletId on the envelope');
    ok(typeof parsed['paymentPayload'] === 'object', 'paymentPayload present');
  } finally {
    await s.close();
  }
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
console.log(`\na2a-facilitator-attribution-token: ${n - failed}/${n} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
