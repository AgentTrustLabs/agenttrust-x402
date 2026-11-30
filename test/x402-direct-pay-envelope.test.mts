/**
 * Direct-pay envelope attribution tests.
 *
 * The x402-direct-pay script builds the X-PAYMENT envelope for a signed
 * payload. The resource server's provider reads attribution only from
 * top-level envelope keys, so the envelope must carry agentId/walletId
 * top-level for the payment to be attributable to the paying agent.
 * Covers, all offline (no key, no wallet, no signing service, no chain,
 * no broadcast):
 *   1. buildDirectPayEnvelope carries top-level agentId/walletId from the
 *      caller's agent and wallet records, alongside the existing fields.
 *   2. fetchPaidResource sends the envelope verbatim as the X-PAYMENT
 *      header (no layer strips the top-level fields).
 *   3. the provider threads the top-level attribution to the facilitator
 *      settle call.
 *
 * No real payment payload, no key, no wallet, no broadcast.
 */

import { eq, ok } from './helpers.mjs';
import { buildDirectPayEnvelope } from '../scripts/x402-direct-pay.mts';
import { fetchPaidResource } from '../src/x402/client.js';
import { createX402Provider, type ChainTransferSummary } from '../src/x402/provider.js';
import { buildPaymentRequirements, buildPaymentRequired, preflightPaymentPayload } from '../src/payments/x402.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const AGENT_ID = '1004';
const WALLET_ID = 'w_10d170ca7938666a2fcf26e4';
const PAY_TO = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SENDER = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const SPONSOR = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const RESOURCE_URL = 'http://127.0.0.1/protected';
const HASH = 'ab'.repeat(32);

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function requirements() {
  return buildPaymentRequirements({
    payTo: PAY_TO,
    amountMicroCcd: '1',
    maxTimeoutSeconds: 300,
    resourceUrl: RESOURCE_URL,
    feePayer: SPONSOR,
    network: CAIP2,
  });
}

function envelope() {
  return buildDirectPayEnvelope({
    requirements: requirements(),
    payload: { signedTransaction: { version: 1, header: { expiry: Math.floor(Date.now() / 1000) + 200 } } },
    resourceUrl: RESOURCE_URL,
    requestId: 'req-1',
    agentId: AGENT_ID,
    walletId: WALLET_ID,
  });
}

test('01. envelope carries top-level agentId/walletId from the caller records', () => {
  const env = envelope();
  eq(env['agentId'], AGENT_ID, 'top-level agentId');
  eq(env['walletId'], WALLET_ID, 'top-level walletId');
  eq(env['x402Version'], 2, 'version unchanged');
  eq(env['requestId'], 'req-1', 'requestId unchanged');
  eq((env['resource'] as { url: string }).url, RESOURCE_URL, 'resource unchanged');
  ok('accepted' in env && 'payload' in env, 'accepted + payload present');
});

test('02. fetchPaidResource sends the envelope verbatim as the X-PAYMENT header', async () => {
  const req = requirements();
  let captured: string | null = null;
  const fetchImpl = async (url: string, init?: { headers?: Record<string, string> }) => {
    if (!init) {
      return new Response(
        JSON.stringify({ x402Version: 2, resource: { url: RESOURCE_URL }, accepts: [req] }),
        { status: 402, headers: { 'content-type': 'application/json' } },
      );
    }
    captured = init.headers?.['x-payment'] ?? null;
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const result = await fetchPaidResource(RESOURCE_URL, {
    createPaymentPayload: async () => envelope(),
    fetchImpl: fetchImpl as never,
    requestIdFactory: () => 'req-1',
  });
  eq(result.status, 200, 'paid request succeeds');
  ok(captured !== null, 'X-PAYMENT header sent');
  const sent = JSON.parse(captured!) as Record<string, unknown>;
  eq(sent['agentId'], AGENT_ID, 'header carries agentId');
  eq(sent['walletId'], WALLET_ID, 'header carries walletId');
});

test('03. provider threads the envelope attribution to the facilitator settle call', async () => {
  const req = requirements();
  const seen: Array<{ attribution: unknown }> = [];
  const chain: ChainTransferSummary = {
    status: 'finalized',
    sender: SENDER,
    sponsor: SPONSOR,
    recipient: PAY_TO,
    amount: '1',
    network: CAIP2,
    blockHash: 'cd'.repeat(32),
    failed: false,
  };
  const provider = createX402Provider(
    { requirements: req, resourceUrl: RESOURCE_URL, description: 'Protected', resource: { secret: 'data' } },
    {
      facilitator: {
        verify: async () => ({ isValid: true }),
        settle: async (...args: unknown[]) => {
          const opts = args[2] as { attribution?: unknown } | undefined;
          seen.push({ attribution: opts?.attribution });
          return { success: true, transaction: HASH, network: CAIP2 };
        },
      },
      chain: { readTransfer: async () => chain },
    },
    {
      preflight: (p, r, now) => preflightPaymentPayload(p, r as never, now),
      buildRequired: buildPaymentRequired,
      expectSender: SENDER,
      expectSponsor: SPONSOR,
    },
  );
  const out = await provider.handlePayment(JSON.stringify(envelope()));
  eq(out.status, 200, 'status');
  eq(out.reason, 'paid', 'reason');
  eq(seen.length, 1, 'settle called once');
  eq(JSON.stringify(seen[0]!.attribution), JSON.stringify({ agentId: AGENT_ID, walletId: WALLET_ID }), 'attribution threaded to settle');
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
console.log(`\nx402-direct-pay-envelope: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
