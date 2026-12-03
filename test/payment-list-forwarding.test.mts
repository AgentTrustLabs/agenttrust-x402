/**
 * Payment list forwarding (resource server -> SDK -> facilitator):
 * GET /api/payments query parameters cross both boundaries unchanged.
 *
 * Covers the forwarding the list route depends on: the resource server
 * validates `agent`/`wallet` and passes them to the list port; the SDK
 * encodes them into the facilitator's /payments query string; the
 * facilitator filters by them. Agent-only, wallet-only, combined
 * (AND), absent, and malformed inputs are all exercised end to end.
 *
 * Fully offline. Real HTTP on loopback (node:http + real fetch) with a
 * real facilitator (mock mode, temporary store) and the real SDK wired
 * as the resource server's list port — the same wiring the production
 * launcher uses. The provider verify/settle are fakes; no signing, no
 * chain, no production database, no Testnet.
 */

import { createServer } from 'node:http';
import { eq, ok } from './helpers.mjs';
import { startFacilitator } from '../services/facilitator/src/server.js';
import { createHttpFacilitator } from '../src/payments/x402Sdk.js';
import { createX402Provider, ReplayStore, type ChainTransferSummary } from '../src/x402/provider.js';
import { buildPaymentRequirements, buildPaymentRequired, preflightPaymentPayload } from '../src/payments/x402.js';
import { startX402ResourceServer } from '../src/x402/resourceServer.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const PAY_TO = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SENDER = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const SPONSOR = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const RECIPIENT = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
const RESOURCE_PATH = '/protected';
const NOW = 1_800_000_000; // fixed clock, seconds
const REAL_NOW = Math.floor(Date.now() / 1000);
const BLOCK_HASH = 'a3'.repeat(32);

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

function payloadFixture(over: Record<string, unknown> = {}) {
  const requirements = {
    scheme: 'exact',
    network: CAIP2,
    asset: 'CCD',
    amount: '250000',
    payTo: PAY_TO,
    maxTimeoutSeconds: 300,
    extra: { feePayer: '4Ju56oebykdFXWwxmQfzUeEdHu9hJdYb4NJUX6tRRQCPybaitZ' },
  };
  return {
    x402Version: 2,
    resource: { url: (over.resourceUrl as string) ?? 'agenttrust://resource/1004' },
    accepted: { ...requirements },
    payload: {
      signedTransaction: {
        version: 1,
        header: {
          sender: SENDER,
          nonce: (over.nonce as number) ?? 7,
          expiry: (over.expiry as number) ?? ((over.nowSec as number) ?? NOW) + 200,
          numSignatures: 1,
          sponsor: { address: '4Ju56oebykdFXWwxmQfzUeEdHu9hJdYb4NJUX6tRRQCPybaitZ', numSignatures: 0 },
        },
        payload: { type: 'transfer', toAddress: PAY_TO, amount: '250000' },
        signatures: { sender: { 0: { 0: '00' } }, sponsor: {} },
      },
    },
  };
}

const chainFinalized = (): ChainTransferSummary => ({
  status: 'finalized',
  sender: SENDER,
  sponsor: SPONSOR,
  recipient: RECIPIENT,
  amount: '1',
  network: CAIP2,
  blockHash: BLOCK_HASH,
  failed: false,
});

const fakeFacilitator = () => ({
  verify: async () => ({ isValid: true }),
  settle: async () => ({ success: true, transaction: 'ab'.repeat(32), network: CAIP2 }),
});

type ListBody = { payments: Array<Record<string, unknown>>; count: number };

async function list(resourceUrl: string, query: string): Promise<{ status: number; body: ListBody }> {
  const res = await fetch(`${resourceUrl}/api/payments${query}`);
  return { status: res.status, body: (await res.json()) as ListBody };
}

const digests = (b: ListBody) => b.payments.map(p => String(p['paymentDigest'])).sort();

/**
 * Start a real facilitator (mock mode, temporary store) and a real
 * resource server whose list port is the real SDK pointed at that
 * facilitator — the production wiring. Seed four rows: (agent-1, w-1),
 * (agent-1, w-2), (agent-2, w-1), and one without attribution.
 */
async function withChain(fn: (ctx: { resourceUrl: string; facilitatorUrl: string }) => Promise<void>): Promise<void> {
  const f = await startFacilitator({ FACILITATOR_MODE: 'mock', FACILITATOR_PORT: '0' });
  try {
    const http = createHttpFacilitator({ url: f.url });
    const seeds: Array<{ nonce: number; attribution?: { agentId: string; walletId: string } }> = [
      { nonce: 11, attribution: { agentId: 'agent-1', walletId: 'w-1' } },
      { nonce: 12, attribution: { agentId: 'agent-1', walletId: 'w-2' } },
      { nonce: 13, attribution: { agentId: 'agent-2', walletId: 'w-1' } },
      { nonce: 14 },
    ];
    for (const s of seeds) {
      const p = payloadFixture({ nonce: s.nonce, nowSec: REAL_NOW });
      const settled = await http.settle(
        p as never,
        p.accepted as never,
        s.attribution ? { attribution: s.attribution } : undefined,
      );
      eq((settled as Record<string, unknown>)['success'], true, `seed nonce ${s.nonce} settles`);
    }
    const port = await freePort();
    const resourceUrl = `http://127.0.0.1:${port}${RESOURCE_PATH}`;
    const requirements = buildPaymentRequirements({
      payTo: RECIPIENT, amountMicroCcd: '1', maxTimeoutSeconds: 300, resourceUrl, feePayer: SPONSOR, network: CAIP2,
    });
    const provider = createX402Provider(
      { requirements, resourceUrl, description: 'Protected', resource: { secret: 'data' } },
      { facilitator: fakeFacilitator() as never, chain: { readTransfer: async () => chainFinalized() } },
      { preflight: preflightPaymentPayload, buildRequired: buildPaymentRequired, replayStore: new ReplayStore(), expectSender: SENDER, expectSponsor: SPONSOR },
    );
    const started = await startX402ResourceServer({
      provider,
      resourcePath: RESOURCE_PATH,
      host: '127.0.0.1',
      port,
      paymentDetail: http,
    });
    try {
      await fn({ resourceUrl: started.url, facilitatorUrl: f.url });
    } finally {
      await started.close();
    }
  } finally {
    await f.close();
  }
}

test('01. agent-only filter reaches the facilitator and returns only that agent\'s rows', async () => {
  await withChain(async ({ resourceUrl }) => {
    const all = await list(resourceUrl, '');
    eq(all.status, 200, 'unfiltered status');
    eq(all.body.count, 4, 'four seeded rows');
    const expected = all.body.payments
      .filter(p => p['agentId'] === 'agent-1')
      .map(p => String(p['paymentDigest']))
      .sort();
    eq(expected.length, 2, 'two agent-1 rows seeded');
    const one = await list(resourceUrl, '?agent=agent-1');
    eq(one.status, 200, 'agent filter status');
    eq(one.body.count, 2, 'agent-1 has two rows');
    ok(one.body.payments.every(p => p['agentId'] === 'agent-1'), 'every returned row is agent-1');
    eq(JSON.stringify(digests(one.body)), JSON.stringify(expected), 'agent-1 digests match the seeded rows');
    const none = await list(resourceUrl, '?agent=agent-9');
    eq(none.status, 200, 'unknown agent status');
    eq(none.body.count, 0, 'unknown agent sees nothing');
  });
});

test('02. wallet-only filter reaches the facilitator and returns only that wallet\'s rows', async () => {
  await withChain(async ({ resourceUrl }) => {
    const all = await list(resourceUrl, '');
    const expected = all.body.payments
      .filter(p => p['walletId'] === 'w-1')
      .map(p => String(p['paymentDigest']))
      .sort();
    eq(expected.length, 2, 'two w-1 rows seeded');
    const one = await list(resourceUrl, '?wallet=w-1');
    eq(one.status, 200, 'wallet filter status');
    eq(one.body.count, 2, 'w-1 has two rows');
    ok(one.body.payments.every(p => p['walletId'] === 'w-1'), 'every returned row is w-1');
    eq(JSON.stringify(digests(one.body)), JSON.stringify(expected), 'w-1 digests match the seeded rows');
    const none = await list(resourceUrl, '?wallet=w-9');
    eq(none.body.count, 0, 'unknown wallet sees nothing');
  });
});

test('03. combined agent+wallet applies AND across both boundaries', async () => {
  await withChain(async ({ resourceUrl }) => {
    const match = await list(resourceUrl, '?agent=agent-1&wallet=w-2');
    eq(match.status, 200, 'combined filter status');
    eq(match.body.count, 1, 'one row matches both');
    eq(match.body.payments[0]!['agentId'], 'agent-1', 'matched row agent');
    eq(match.body.payments[0]!['walletId'], 'w-2', 'matched row wallet');
    const mismatch = await list(resourceUrl, '?agent=agent-1&wallet=w-9');
    eq(mismatch.body.count, 0, 'agent matches but wallet does not: empty');
    const cross = await list(resourceUrl, '?agent=agent-2&wallet=w-2');
    eq(cross.body.count, 0, 'wallet matches but agent does not: empty');
  });
});

test('04. absent filters return every row; unattributed rows stay null', async () => {
  await withChain(async ({ resourceUrl }) => {
    const all = await list(resourceUrl, '');
    eq(all.status, 200, 'unfiltered status');
    eq(all.body.count, 4, 'four seeded rows');
    const unattributed = all.body.payments.filter(p => p['agentId'] === null);
    eq(unattributed.length, 1, 'one unattributed row');
    eq(unattributed[0]!['walletId'], null, 'unattributed row wallet is null');
    const byAgent = await list(resourceUrl, '?agent=agent-2');
    eq(byAgent.body.count, 1, 'agent-2 has one row');
    ok(!byAgent.body.payments.some(p => p['agentId'] === null), 'no null row leaks into a filtered list');
  });
});

test('05. malformed filters are 400 and never reach the facilitator', async () => {
  await withChain(async ({ resourceUrl }) => {
    for (const bad of ['?agent=', '?agent=' + 'x'.repeat(129), '?wallet=', '?wallet=' + 'x'.repeat(129), '?agent=%00', '?agent=%1F']) {
      const res = await fetch(`${resourceUrl}/api/payments${bad}`);
      eq(res.status, 400, `${bad.slice(0, 20)} is 400`);
      eq(((await res.json()) as Record<string, unknown>)['error'], 'invalid_request', 'invalid_request code');
    }
    const all = await list(resourceUrl, '');
    eq(all.body.count, 4, 'facilitator rows unchanged after the rejected filters');
  });
});

test('06. limit composes with the filter', async () => {
  await withChain(async ({ resourceUrl }) => {
    const two = await list(resourceUrl, '?agent=agent-1');
    eq(two.body.count, 2, 'two agent-1 rows');
    const one = await list(resourceUrl, '?agent=agent-1&limit=1');
    eq(one.status, 200, 'limited filter status');
    eq(one.body.count, 1, 'limit bounds the filtered rows');
    eq(one.body.payments[0]!['paymentDigest'], two.body.payments[0]!['paymentDigest'], 'limit takes the newest of the filtered rows');
  });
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
console.log(`\npayment-list-forwarding: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
