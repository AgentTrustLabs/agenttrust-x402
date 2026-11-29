/**
 * One-off reconciliation: record the FIRST x402 payment (2026-11-25) in the
 * permission quota counters.
 *
 * The first payment (tx fe610c1604d8cd23ae5dd02db49342423acb4dcbdf6bcc1187d0ba2b7eb13a81,
 * facilitator digest d544a992c9cea3b3b22ae8054dba7d2cde1e22e87c2f849d7adefa6852c942a7)
 * settled finalized on Testnet, but the direct path that made it never called
 * `checkAndReserve`, so `dailySpent` / `periodSpent` still show 0.
 *
 * This script records it exactly once, using the existing accounting:
 *   1. Verify the payment independently — on-chain (`readTransfer`:
 *      finalized, sender Agent A, recipient provider, amount 1) AND the
 *      facilitator record (state finalized, same tx + digest).
 *   2. `permissions.reconcileSettledPayment(...)` — reserves through
 *      `checkAndReserve` (limits enforced) and immediately finalizes it,
 *      binding the payment digest into a `payment_reconciled` activity
 *      event. A second run with the same digest returns
 *      `already_reconciled` and changes nothing.
 *
 * Read-only except for the single accounting write. No new transaction, no
 * broadcast, no payment-history change, no policy/expiry change.
 *
 * Env: AGENTTRUST_STATE_DB (default staging e2e.sqlite).
 */

import { dirname } from 'node:path';
import { createPersistentStores } from '../src/pairing/persistentStores.js';
import { createHttpFacilitator } from '../src/payments/x402Sdk.js';
import { CCD_TESTNET_CAIP2 } from '../src/payments/x402.js';
import { ConcordiumChainVerifier } from '../src/x402/concordiumChainVerifier.js';

const NETWORK = CCD_TESTNET_CAIP2;
const OWNER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const AGENT_ID = '1004';
const SENDER = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const RECIPIENT = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AMOUNT = '1';
const TX_HASH = 'fe610c1604d8cd23ae5dd02db49342423acb4dcbdf6bcc1187d0ba2b7eb13a81';
const DIGEST = 'd544a992c9cea3b3b22ae8054dba7d2cde1e22e87c2f849d7adefa6852c942a7';
const FACILITATOR_URL = 'http://127.0.0.1:8787';
const NODE_HOST = 'grpc.testnet.concordium.com';
const NODE_PORT = 20000;

function fail(message: string): never {
  console.error(`reconcile-first-payment: ${message}`);
  process.exit(1);
}

async function main(): Promise<void> {
  const stateDbPath =
    process.env.AGENTTRUST_STATE_DB ?? '/home/ubuntu/agenttrust-e2e-staging/state/e2e.sqlite';
  const facilitatorUrl = (process.env.AGENTTRUST_FACILITATOR_URL ?? FACILITATOR_URL).replace(/\/+$/, '');
  const stores = createPersistentStores(dirname(stateDbPath));
  const permissions = stores.permissions;

  // 1. Independent on-chain verification.
  const verifier = new ConcordiumChainVerifier({ host: NODE_HOST, port: NODE_PORT, network: NETWORK });
  let chain;
  try {
    chain = await verifier.readTransfer(TX_HASH);
  } catch (e) {
    fail(`chain read failed: ${(e as Error).message}`);
  }
  if (chain.status !== 'finalized' || chain.failed === true) {
    fail(`tx ${TX_HASH} is not a finalized successful transfer on-chain (status=${chain.status}, failed=${chain.failed})`);
  }
  if (chain.sender !== SENDER) fail(`chain sender ${chain.sender} != ${SENDER}`);
  if (chain.recipient !== RECIPIENT) fail(`chain recipient ${chain.recipient} != ${RECIPIENT}`);
  if (chain.amount !== undefined && String(chain.amount) !== AMOUNT) fail(`chain amount ${chain.amount} != ${AMOUNT}`);
  if (chain.network !== undefined && chain.network !== NETWORK) fail(`chain network ${chain.network} != ${NETWORK}`);
  console.log(`chain: tx ${TX_HASH} finalized, sender=${SENDER} recipient=${RECIPIENT} amount=${AMOUNT} block=${chain.blockHash ?? '?'}`);

  // 2. Facilitator settlement record (same tx + digest, state finalized).
  const facilitator = createHttpFacilitator({ url: facilitatorUrl });
  let detail: { status: number; body: unknown };
  try {
    detail = await facilitator.getPaymentDetail(DIGEST);
  } catch (e) {
    fail(`facilitator record unreadable: ${(e as Error).message}`);
  }
  if (detail.status !== 200) fail(`facilitator record for digest ${DIGEST} returned HTTP ${detail.status}`);
  const rec = detail.body as { state?: string; finalized?: boolean; transactionHash?: string; requirements?: { amount?: string; payTo?: string } };
  if (rec.state !== 'finalized' || rec.finalized !== true) fail(`facilitator record for digest ${DIGEST} is not finalized (state=${rec.state})`);
  if (rec.transactionHash !== TX_HASH) fail(`facilitator tx ${rec.transactionHash} != ${TX_HASH}`);
  if (rec.requirements?.amount !== AMOUNT) fail(`facilitator amount ${rec.requirements?.amount} != ${AMOUNT}`);
  if (rec.requirements?.payTo !== RECIPIENT) fail(`facilitator payTo ${rec.requirements?.payTo} != ${RECIPIENT}`);
  console.log(`facilitator: digest ${DIGEST} finalized, tx ${TX_HASH}`);

  // 3. Record it exactly once via the existing accounting.
  const result = permissions.reconcileSettledPayment({
    walletAddress: OWNER,
    agentId: AGENT_ID,
    network: NETWORK,
    recipient: RECIPIENT,
    amountMicroCcd: AMOUNT,
    paymentDigest: DIGEST,
    txHash: TX_HASH,
  });
  if (!result.ok) {
    if (result.reason === 'already_reconciled') {
      console.log('already_reconciled: this payment was already recorded once — nothing changed.');
      stores.close();
      process.exit(0);
    }
    fail(`reconciliation refused: ${result.reason}`);
  }
  console.log(`reconciled: reservation ${result.reservationId} finalized once`);
  console.log(`dailySpent (today): ${result.dailySpent} microCCD`);
  console.log(`periodSpent: ${result.periodSpent} microCCD`);
  stores.close();
  process.exit(0);
}

main().catch((e) => {
  console.error('reconcile-first-payment failed:', e instanceof Error ? e.message : e);
  process.exit(1);
});
