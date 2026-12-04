/**
 * Mock-receipt payer — regression tests.
 *
 * A mock (simulated) receipt must name the payer as the agent payment
 * sender: the wallet account address that signed the transaction. It
 * must never name the recipient (payTo) or the sponsor (fee payer) as
 * the payer, and when the payload names no sender it must name no
 * payer at all rather than guessing an address in the wrong role.
 *
 * The defect was twofold: the mock facilitator fell back to the
 * recipient when the payload carried no sender, and the structural
 * placeholder payload stamped the recipient in as both sender and
 * sponsor — so every simulated receipt attributed the payment to the
 * account being paid.
 *
 * Offline: pure unit checks plus one end-to-end simulated authorize
 * through the shared pipeline. No node, no registry, no transaction,
 * no keys. The sender/recipient/sponsor addresses below are the live
 * staging roles, used as test data.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/mock-receipt-payer.test.mts
 */

import { eq, ok, notOk } from './helpers.mjs';
import { mockFacilitator, structuralPayload } from '../src/commerce/simulation.js';
import { authorizePayment, buildPaymentRequirements } from '../src/payments/x402.js';
import { PROVIDER_PAY_TO, SPONSOR_FEE_PAYER } from '../src/core/walletRoles.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
// Agent payment sender (wallet account address) for token 1004.
const SENDER = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const PAY_TO = PROVIDER_PAY_TO;
const SPONSOR = SPONSOR_FEE_PAYER;

function requirements() {
  return buildPaymentRequirements({
    payTo: PAY_TO,
    amountMicroCcd: '250000',
    resourceUrl: 'https://example.com/protected',
    network: CAIP2,
    feePayer: SPONSOR,
  });
}

function payloadWithSender(sender: string | undefined) {
  return {
    x402Version: 2,
    accepted: requirements(),
    payload: {
      signedTransaction: {
        version: 1,
        header: {
          ...(sender === undefined ? {} : { sender }),
          nonce: 7,
          expiry: Math.floor(Date.now() / 1000) + 200,
          numSignatures: 1,
          sponsor: { account: SPONSOR, numSignatures: 1 },
        },
        payload: { type: 'transfer', toAddress: PAY_TO, amount: '250000' },
        signatures: { sender: { 0: { 0: '00' } }, sponsor: {} },
      },
    },
  } as never;
}

// ─── mock facilitator settle ────────────────────────────────────────────────

test('settle names the payload sender as payer', async () => {
  const f = mockFacilitator('ok');
  const r = await f.settle(payloadWithSender(SENDER), requirements());
  eq(r.success, true, 'settle ok');
  eq(r.payer, SENDER, 'payer is the agent payment sender');
});

test('settle never names the recipient as payer', async () => {
  const f = mockFacilitator('ok');
  const r = await f.settle(payloadWithSender(PAY_TO), requirements());
  eq(r.success, true, 'settle ok');
  eq(r.payer, undefined, 'no payer when the sender is the recipient');
});

test('settle never names the sponsor as payer', async () => {
  const f = mockFacilitator('ok');
  const r = await f.settle(payloadWithSender(SPONSOR), requirements());
  eq(r.success, true, 'settle ok');
  eq(r.payer, undefined, 'no payer when the sender is the sponsor');
});

test('settle names no payer when the payload names no sender', async () => {
  const f = mockFacilitator('ok');
  const r = await f.settle(payloadWithSender(undefined), requirements());
  eq(r.success, true, 'settle ok');
  eq(r.payer, undefined, 'no payer without a sender');
});

// ─── mock facilitator verify ────────────────────────────────────────────────

test('verify surfaces the sender and never the recipient', async () => {
  const f = mockFacilitator('ok');
  const good = await f.verify(payloadWithSender(SENDER), requirements());
  eq(good.isValid, true, 'valid');
  eq(good.payer, SENDER, 'payer is the sender');
  const bad = await f.verify(payloadWithSender(PAY_TO), requirements());
  eq(bad.isValid, true, 'valid');
  eq(bad.payer, undefined, 'no payer when the sender is the recipient');
});

// ─── structural placeholder payload ─────────────────────────────────────────

test('structural payload names no sender and no sponsor', () => {
  const p = structuralPayload(requirements()) as any;
  const header = p.payload.signedTransaction.header;
  notOk(header.sender, 'no sender claimed');
  notOk(header.sponsor.account, 'no sponsor claimed');
});

test('a simulated receipt built from the structural payload names no payer', async () => {
  const f = mockFacilitator('ok');
  const reqs = requirements();
  const decision = await authorizePayment({
    facilitator: f,
    paymentPayload: structuralPayload(reqs),
    requirements: reqs,
    settle: true,
  });
  eq(decision.granted, true, 'simulated grant');
  eq(decision.simulated, true, 'marked simulated');
  ok(decision.receipt !== null, 'receipt present');
  eq((decision.receipt as { payer?: string }).payer, undefined, 'no payer on a sender-less receipt');
});

// ─── end to end: real sender through the shared pipeline ────────────────────

test('a simulated receipt through authorizePayment names the agent sender', async () => {
  const f = mockFacilitator('ok');
  const reqs = requirements();
  const decision = await authorizePayment({
    facilitator: f,
    paymentPayload: payloadWithSender(SENDER),
    requirements: reqs,
    settle: true,
  });
  eq(decision.granted, true, 'simulated grant');
  eq(decision.simulated, true, 'marked simulated');
  ok(decision.receipt !== null, 'receipt present');
  const receipt = decision.receipt as { payer?: string; payTo?: string; simulated?: boolean };
  eq(receipt.payer, SENDER, 'receipt payer is the agent payment sender');
  eq(receipt.payTo, PAY_TO, 'receipt recipient is unchanged');
  notOk(receipt.payer === SPONSOR, 'receipt payer is not the sponsor');
});

// ─── runner ─────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}`);
    console.log(`     ${e instanceof Error ? e.message : e}`);
  }
}
console.log(`\nmock-receipt-payer: ${passed}/${passed + failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
