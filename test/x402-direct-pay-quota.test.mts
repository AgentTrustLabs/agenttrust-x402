/**
 * Quota enforcement on the direct x402 payment path
 * (`scripts/x402-direct-pay.mts`).
 *
 * The first Testnet payment (tx fe610c…, 2026-11-25) settled finalized but
 * never called `checkAndReserve`, so `dailySpent` / `periodSpent` stayed 0.
 * The direct path now reserves through the SAME payment gate the provider
 * payment executor uses (`createPaymentGate` → `permissionCheck` /
 * `onSettleSuccess` / `onSettleFail` / `onAmbiguous`), and the outcome is
 * classified by `classifyDirectPayOutcome` + an independent on-chain read
 * (`decideFromChain`) before any reservation is finalized.
 *
 * This suite proves, with the EXACT live policy values and a controllable
 * clock, that the reservation is made before signing, the daily/period
 * limits refuse, a signing or definitive settlement failure releases the
 * reservation, a finalized settlement consumes exactly once, an ambiguous
 * outcome retains the reservation (quota stays held), and a retry or
 * reconciliation never double-counts — on the direct path and on any other
 * path sharing the same permission.
 *
 * Mocks only: no browser, no real wallet, no node, no transaction, no
 * broadcast. Ownership is verified through the official SDK using a
 * locally generated test key.
 */

import { eq } from './helpers.mjs';
import { generateKeyPairSync, sign } from 'node:crypto';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { createPaymentGate } from '../src/pairing/paymentGate.js';
import {
  classifyDirectPayOutcome,
  decideFromChain,
} from '../src/x402/directPaySettlement.js';

// Exact live grant values (verified from e2e.sqlite + GET /api/permission).
const OWNER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const AGENT_ID = '1004';
const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const RECIPIENT = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SENDER = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const GRANT_CREATED_AT = 1795573762; // 2026-11-25T02:29:22Z
const EXPIRY = GRANT_CREATED_AT + 86400; // 1795660162, 2026-11-26T02:29:22Z
const DIGEST_1 = 'd544a992c9cea3b3b22ae8054dba7d2cde1e22e87c2f849d7adefa6852c942a7';
const TX_1 = 'fe610c1604d8cd23ae5dd02db49342423acb4dcbdf6bcc1187d0ba2b7eb13a81';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function makeTestKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      const sig = sign(null, Buffer.from(digest), privateKey);
      return { 0: { 0: sig.toString('hex') } };
    },
    getSignatureCount() {
      return 1n;
    },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address: OWNER, verifyKey: rawPub }) };
}

async function grantLivePolicy(m: PermissionManager, overrides: { dailyMicroCcd?: bigint; periodMicroCcd?: bigint; periodSeconds?: number; expiresAt?: number } = {}) {
  const key = makeTestKey();
  const challenge = m.issueChallenge({ walletAddress: OWNER, agentId: AGENT_ID, network: NETWORK, action: 'grant' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, key.signer as never);
  return m.grantBoundedAutoPolicy({
    walletAddress: OWNER,
    agentId: AGENT_ID,
    network: NETWORK,
    pairingId: '8a560c9e45bf411a001f0594b02cdfb2a443cb7f15db10642ffc5a40d4306c66',
    perTxMicroCcd: 1n,
    dailyMicroCcd: overrides.dailyMicroCcd ?? 10n,
    periodMicroCcd: overrides.periodMicroCcd ?? 100n,
    periodSeconds: overrides.periodSeconds ?? 604800,
    recipientAllowlist: [RECIPIENT],
    expiresAt: overrides.expiresAt ?? EXPIRY,
    challenge,
    signature,
    accountInfo: key.accountInfo as never,
  });
}

function payArgs(amount = '1') {
  return {
    walletAddress: OWNER,
    agentId: AGENT_ID,
    network: NETWORK,
    recipient: RECIPIENT,
    amountMicroCcd: amount,
  };
}

function makeGate(m: PermissionManager, amount = '1') {
  const g = createPaymentGate(m, {
    walletAddress: OWNER,
    agentId: AGENT_ID,
    network: NETWORK,
    recipient: RECIPIENT,
    amountMicroCcd: amount,
    context: 'http://127.0.0.1:4590/protected',
  });
  if (!g.ok) throw new Error(`gate unavailable: ${g.reason}`);
  return g.gate;
}

function reserve(m: PermissionManager, amount = '1') {
  const gate = makeGate(m, amount);
  const pc = gate.permissionCheck({
    recipient: RECIPIENT,
    amountMicroCcd: amount,
    network: NETWORK,
    nowSeconds: Math.floor(Date.now() / 1000),
  });
  if (!pc.ok) throw new Error(`reservation refused: ${pc.reason}`);
  return { gate, reservationId: pc.reservationId! };
}

function dayKey(clockMs: number): string {
  return new Date(clockMs).toISOString().slice(0, 10);
}

function spent(m: PermissionManager, clockMs: number) {
  const p = m.getPermission(OWNER, AGENT_ID, NETWORK)!;
  return {
    daily: (p.dailySpent.get(dayKey(clockMs)) ?? 0n).toString(),
    period: p.periodSpent.toString(),
  };
}

function reservationStatus(m: PermissionManager, id: string): string | undefined {
  const p = m.getPermission(OWNER, AGENT_ID, NETWORK)!;
  return p.reservations.get(id)?.status;
}

function expected() {
  return { sender: SENDER, recipient: RECIPIENT, amount: '1', network: NETWORK };
}

function okChain() {
  return { status: 'finalized' as const, failed: false, sender: SENDER, recipient: RECIPIENT, amount: '1', network: NETWORK };
}

// ── Q01. reservation before signing ──────────────────────────────────────────

test('Q01. gate reserves before signing; a refused gate creates no reservation', async () => {
  const clock = GRANT_CREATED_AT * 1000;
  const m = new PermissionManager({ now: () => clock });
  await grantLivePolicy(m);
  const gate = makeGate(m);
  const pc = gate.permissionCheck({
    recipient: RECIPIENT, amountMicroCcd: '1', network: NETWORK, nowSeconds: GRANT_CREATED_AT,
  });
  eq(pc.ok, true, 'permissionCheck ok');
  eq(typeof (pc as { reservationId?: string }).reservationId, 'string', 'reservationId returned');
  eq(reservationStatus(m, (pc as { reservationId: string }).reservationId), 'pending', 'reservation pending before signing');
  // A refused gate (wrong recipient) creates no reservation.
  const before = m.getPermission(OWNER, AGENT_ID, NETWORK)!.reservations.size;
  const denied = gate.permissionCheck({
    recipient: '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5', amountMicroCcd: '1', network: NETWORK, nowSeconds: GRANT_CREATED_AT,
  });
  eq(denied.ok, false, 'wrong recipient refused');
  eq(m.getPermission(OWNER, AGENT_ID, NETWORK)!.reservations.size, before, 'no reservation created on refusal');
});

// ── Q02/Q03. daily + period limits refuse ────────────────────────────────────

test('Q02. daily limit exceeded is refused (10 spent, 11th refused)', async () => {
  const clock = GRANT_CREATED_AT * 1000;
  const m = new PermissionManager({ now: () => clock });
  await grantLivePolicy(m);
  for (let i = 0; i < 10; i++) {
    const { reservationId } = reserve(m);
    eq(m.finalizeReservation(OWNER, AGENT_ID, NETWORK, reservationId), true, `finalize ${i + 1}`);
  }
  eq(spent(m, clock).daily, '10', 'daily spent is 10');
  const denied = m.checkAndReserve(payArgs('1')) as { reason: string };
  eq(denied.ok, false, '11th refused');
  eq(denied.reason, 'daily_limit_exceeded', 'daily_limit_exceeded');
  const gate = makeGate(m);
  const pc = gate.permissionCheck({
    recipient: RECIPIENT, amountMicroCcd: '1', network: NETWORK, nowSeconds: GRANT_CREATED_AT,
  });
  eq(pc.ok, false, 'gate also refuses');
  eq((pc as { reason: string }).reason, 'daily_limit_exceeded', 'gate reason');
});

test('Q03. period limit exceeded is refused (15 spent across 2 days, 16th refused)', async () => {
  // Note: the LIVE period cap (100 / 7 days) is unreachable under the live
  // daily cap (10/day -> at most 70 per 7-day period), and the grant
  // validator requires period >= daily. The period-limit code path is
  // therefore exercised with a reachable cap (15) and a 30-day expiry so
  // the spend can span two UTC days; the daily limit (10) and period
  // window (604800s) stay live. The check is the same `checkAndReserve`
  // path the live policy uses.
  // Start the clock at a period boundary so two UTC days fit inside one
  // 7-day period (the live grant sits ~21.5h before a boundary, so a full
  // day would roll the period over and reset the counter).
  const PERIOD_START = 1795046400; // floor(GRANT_CREATED_AT / 604800) * 604800
  let clockMs = PERIOD_START * 1000;
  const m = new PermissionManager({ now: () => clockMs });
  await grantLivePolicy(m, { periodMicroCcd: 15n, expiresAt: PERIOD_START + 30 * 86400 });
  // Day 1: spend 10 (daily cap reached, period at 10).
  for (let i = 0; i < 10; i++) {
    const r = m.checkAndReserve(payArgs('1'));
    if (!r.ok) throw new Error(`reserve day 1 #${i + 1} refused: ${(r as { reason: string }).reason}`);
    eq(m.finalizeReservation(OWNER, AGENT_ID, NETWORK, (r as { reservationId: string }).reservationId), true, 'finalize');
  }
  eq(spent(m, clockMs).daily, '10', 'day 1 daily is 10');
  eq(spent(m, clockMs).period, '10', 'period is 10 after day 1');
  // Day 2: spend 5 more (daily 5, period 15 — period cap reached).
  clockMs += 86400 * 1000;
  for (let i = 0; i < 5; i++) {
    const r = m.checkAndReserve(payArgs('1'));
    if (!r.ok) throw new Error(`reserve day 2 #${i + 1} refused: ${(r as { reason: string }).reason}`);
    eq(m.finalizeReservation(OWNER, AGENT_ID, NETWORK, (r as { reservationId: string }).reservationId), true, 'finalize');
  }
  eq(spent(m, clockMs).daily, '5', 'day 2 daily is 5 (daily cap not binding)');
  eq(spent(m, clockMs).period, '15', 'period is 15');
  const denied = m.checkAndReserve(payArgs('1')) as { reason: string };
  eq(denied.ok, false, '16th refused');
  eq(denied.reason, 'period_limit_exceeded', 'period_limit_exceeded');
  const gate = makeGate(m);
  const pc = gate.permissionCheck({
    recipient: RECIPIENT, amountMicroCcd: '1', network: NETWORK, nowSeconds: Math.floor(clockMs / 1000),
  });
  eq(pc.ok, false, 'gate also refuses');
  eq((pc as { reason: string }).reason, 'period_limit_exceeded', 'gate reason');
});

// ── Q04. signing failure releases ────────────────────────────────────────────

test('Q04. signing failure (payload_error) releases the reservation', async () => {
  const clock = GRANT_CREATED_AT * 1000;
  const m = new PermissionManager({ now: () => clock });
  await grantLivePolicy(m);
  const { gate, reservationId } = reserve(m);
  eq(classifyDirectPayOutcome({ status: 402, body: {}, error: 'payload_error' }, false), 'release', 'payload_error -> release');
  gate.onSettleFail(reservationId);
  eq(reservationStatus(m, reservationId), 'released', 'reservation released');
  eq(spent(m, clock).daily, '0', 'daily still 0');
  eq(spent(m, clock).period, '0', 'period still 0');
  // Quota is freed: a fresh reservation succeeds.
  const again = m.checkAndReserve(payArgs('1'));
  eq(again.ok, true, 'fresh reservation succeeds after release');
});

// ── Q05. definitive settlement failure releases ──────────────────────────────

test('Q05. definitive settlement failure releases (facilitator + chain-failed)', async () => {
  const clock = GRANT_CREATED_AT * 1000;
  const m = new PermissionManager({ now: () => clock });
  await grantLivePolicy(m);
  const { gate, reservationId } = reserve(m);
  eq(
    classifyDirectPayOutcome({ status: 402, body: { error: 'settlement did not succeed', reason: 'insufficient_funds' } }, true),
    'release',
    '402 settlement-did-not-succeed -> release',
  );
  gate.onSettleFail(reservationId);
  eq(reservationStatus(m, reservationId), 'released', 'released after facilitator failure');
  eq(spent(m, clock).daily, '0', 'daily still 0');
  // Chain-finalized-but-failed tx: the transfer did not happen.
  const { gate: gate2, reservationId: id2 } = reserve(m);
  eq(decideFromChain({ status: 'finalized', failed: true }, expected()), 'release', 'chain failed -> release');
  gate2.onSettleFail(id2);
  eq(reservationStatus(m, id2), 'released', 'released after chain failure');
  eq(spent(m, clock).daily, '0', 'daily still 0 after chain failure');
});

// ── Q06. finalized settlement consumes exactly once ─────────────────────────

test('Q06. finalized settlement consumes exactly once (double finalize is a no-op)', async () => {
  const clock = GRANT_CREATED_AT * 1000;
  const m = new PermissionManager({ now: () => clock });
  await grantLivePolicy(m);
  const { gate, reservationId } = reserve(m);
  eq(
    classifyDirectPayOutcome({ status: 200, body: {}, paymentResponse: { success: true, transaction: TX_1 } }, true),
    'verify_chain',
    '200 + settlement -> verify_chain (never finalize on the response alone)',
  );
  eq(decideFromChain(okChain(), expected()), 'finalize', 'chain finalized + matches -> finalize');
  gate.onSettleSuccess(reservationId);
  eq(spent(m, clock).daily, '1', 'daily is 1 after finalize');
  eq(spent(m, clock).period, '1', 'period is 1 after finalize');
  eq(reservationStatus(m, reservationId), 'finalized', 'reservation finalized');
  // A second finalize of the same reservation must not double-count.
  gate.onSettleSuccess(reservationId);
  eq(spent(m, clock).daily, '1', 'daily still 1 after double finalize');
  eq(spent(m, clock).period, '1', 'period still 1 after double finalize');
  eq(m.finalizeReservation(OWNER, AGENT_ID, NETWORK, reservationId), false, 'second finalize returns false');
});

// ── Q07. outcome_unknown retains ────────────────────────────────────────────

test('Q07. outcome_unknown retains the reservation and the quota stays held', async () => {
  const clock = GRANT_CREATED_AT * 1000;
  const m = new PermissionManager({ now: () => clock });
  await grantLivePolicy(m);
  const { gate, reservationId } = reserve(m);
  eq(classifyDirectPayOutcome({ status: 0, body: null, error: 'http_error' }, true), 'retain', 'http_error after signing -> retain');
  eq(classifyDirectPayOutcome({ status: 503, body: { error: 'payment settlement unavailable' } }, true), 'retain', '503 -> retain');
  eq(classifyDirectPayOutcome({ status: 402, body: { error: 'transaction not finalized', status: 'pending' } }, true), 'retain', '402 not-finalized -> retain');
  eq(decideFromChain({ status: 'pending' }, expected()), 'retain', 'chain pending -> retain');
  eq(decideFromChain({ status: 'unavailable' }, expected()), 'retain', 'chain unavailable -> retain');
  gate.onAmbiguous(reservationId);
  eq(reservationStatus(m, reservationId), 'retained', 'reservation retained');
  eq(spent(m, clock).daily, '0', 'daily still 0 (not consumed)');
  eq(spent(m, clock).period, '0', 'period still 0');
  // The retained reservation still counts against the quota: 1 held + 9
  // more (1 microCCD each, the per-tx cap) fills the daily cap of 10, so
  // a 10th further reservation is refused.
  const held: string[] = [];
  for (let i = 0; i < 9; i++) {
    const r = m.checkAndReserve(payArgs('1'));
    eq(r.ok, true, `reserve ${i + 1} of 9 fits (1 retained + ${i + 1} = ${i + 2} <= 10)`);
    held.push((r as { reservationId: string }).reservationId);
  }
  const tooMuch = m.checkAndReserve(payArgs('1')) as { reason: string };
  eq(tooMuch.ok, false, '10th further reservation refused while 1 is retained');
  eq(tooMuch.reason, 'daily_limit_exceeded', 'daily_limit_exceeded');
  // Releasing the 9 frees the quota again (the retained 1 still holds).
  for (const id of held) eq(m.releaseReservation(OWNER, AGENT_ID, NETWORK, id), true, 'release');
  const fitsAgain = m.checkAndReserve(payArgs('1'));
  eq(fitsAgain.ok, true, 'a fresh reservation fits after the 9 are released');
});

// ── Q08. retry / reconciliation never double-counts ─────────────────────────

test('Q08. reconciliation of the first payment is idempotent (same digest twice)', async () => {
  const clock = GRANT_CREATED_AT * 1000;
  const m = new PermissionManager({ now: () => clock });
  await grantLivePolicy(m);
  const first = m.reconcileSettledPayment({
    walletAddress: OWNER, agentId: AGENT_ID, network: NETWORK,
    recipient: RECIPIENT, amountMicroCcd: '1', paymentDigest: DIGEST_1, txHash: TX_1,
  });
  eq(first.ok, true, 'first reconciliation ok');
  eq(spent(m, clock).daily, '1', 'daily is 1 after reconciliation');
  eq(spent(m, clock).period, '1', 'period is 1 after reconciliation');
  const second = m.reconcileSettledPayment({
    walletAddress: OWNER, agentId: AGENT_ID, network: NETWORK,
    recipient: RECIPIENT, amountMicroCcd: '1', paymentDigest: DIGEST_1, txHash: TX_1,
  });
  eq(second.ok, false, 'second reconciliation refused');
  eq((second as { reason: string }).reason, 'already_reconciled', 'already_reconciled');
  eq(spent(m, clock).daily, '1', 'daily still 1 after retry');
  eq(spent(m, clock).period, '1', 'period still 1 after retry');
  // A different payment (different digest) records separately.
  const other = m.reconcileSettledPayment({
    walletAddress: OWNER, agentId: AGENT_ID, network: NETWORK,
    recipient: RECIPIENT, amountMicroCcd: '1', paymentDigest: '0000000000000000000000000000000000000000000000000000000000000001', txHash: '0000000000000000000000000000000000000000000000000000000000000002',
  });
  eq(other.ok, true, 'different digest records separately');
  eq(spent(m, clock).daily, '2', 'daily is 2 after the second payment');
});

// ── Q09. direct path and provider path share the same quota ─────────────────

test('Q09. direct-path and provider-path reservations share one quota', async () => {
  const clock = GRANT_CREATED_AT * 1000;
  const m = new PermissionManager({ now: () => clock });
  await grantLivePolicy(m);
  // Direct path reserves 1 (pending). The provider path then cannot fill
  // the daily cap: 1 held + 9 more (1 microCCD each) = 10, so a 10th
  // further reservation is refused.
  const direct = reserve(m, '1');
  const providerHeld: string[] = [];
  for (let i = 0; i < 9; i++) {
    const r = m.checkAndReserve(payArgs('1'));
    eq(r.ok, true, `provider reserve ${i + 1} of 9 fits`);
    providerHeld.push((r as { reservationId: string }).reservationId);
  }
  const providerTooMuch = m.checkAndReserve(payArgs('1')) as { reason: string };
  eq(providerTooMuch.ok, false, 'provider path refused while direct holds 1');
  eq(providerTooMuch.reason, 'daily_limit_exceeded', 'daily_limit_exceeded');
  // Direct path finalizes (spending recorded). The provider path still sees it.
  direct.gate.onSettleSuccess(direct.reservationId);
  eq(spent(m, clock).daily, '1', 'daily is 1 after direct finalize');
  const providerStillTooMuch = m.checkAndReserve(payArgs('1')) as { reason: string };
  eq(providerStillTooMuch.ok, false, 'provider path still refused (1 spent + 9 held = 10)');
  // Releasing the provider reservations frees the quota for the direct path.
  for (const id of providerHeld) eq(m.releaseReservation(OWNER, AGENT_ID, NETWORK, id), true, 'provider release ok');
  const directAgain = m.checkAndReserve(payArgs('1'));
  eq(directAgain.ok, true, 'direct path can reserve again after provider release');
});

// ── classification table ─────────────────────────────────────────────────────

test('Q10. classification table: every direct-path outcome maps to one action', () => {
  const c = classifyDirectPayOutcome;
  eq(c({ status: 402, body: {}, error: 'payload_error' }, false), 'release', 'payload_error');
  eq(c({ status: 402, body: {}, error: 'malformed_requirement' }, false), 'release', 'malformed_requirement');
  eq(c({ status: 0, body: null, error: 'http_error' }, false), 'release', 'http_error before signing');
  eq(c({ status: 0, body: null, error: 'http_error' }, true), 'retain', 'http_error after signing');
  eq(c({ status: 200, body: {}, paymentResponse: { success: true, transaction: TX_1 } }, true), 'verify_chain', '200 + settlement');
  eq(c({ status: 200, body: {} }, true), 'retain', '200 without settlement evidence');
  eq(c({ status: 402, body: { error: 'settlement did not succeed' } }, true), 'release', '402 no-settle');
  eq(c({ status: 402, body: { error: 'transaction rejected on chain' } }, true), 'release', '402 chain-rejected');
  eq(c({ status: 402, body: { error: 'transaction not finalized' } }, true), 'retain', '402 not-finalized');
  eq(c({ status: 402, body: { error: 'recipient mismatch' } }, true), 'retain', '402 mismatch');
  eq(c({ status: 409, body: { error: 'payment already consumed' } }, true), 'retain', '409 replay');
  eq(c({ status: 400, body: { error: 'bad request' } }, true), 'release', '400 invalid');
  eq(c({ status: 503, body: { error: 'payment settlement unavailable' } }, true), 'retain', '503');
  eq(c({ status: 500, body: { error: 'internal_error' } }, true), 'retain', '500');
  // Chain decisions.
  eq(decideFromChain(okChain(), expected()), 'finalize', 'chain finalized + match');
  eq(decideFromChain({ status: 'finalized', failed: true }, expected()), 'release', 'chain finalized + failed');
  eq(decideFromChain({ status: 'finalized', failed: false, recipient: '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5' }, expected()), 'retain', 'chain recipient mismatch');
  eq(decideFromChain({ status: 'finalized', failed: false, amount: '2' }, expected()), 'retain', 'chain amount mismatch');
  eq(decideFromChain({ status: 'finalized', failed: false, sender: '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf' }, expected()), 'retain', 'chain sender mismatch');
  eq(decideFromChain({ status: 'pending' }, expected()), 'retain', 'chain pending');
  eq(decideFromChain({ status: 'unavailable' }, expected()), 'retain', 'chain unavailable');
});

// ── runner ──────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
    console.log('ok  ', name);
  } catch (err) {
    failed++;
    console.log('FAIL', name);
    console.error(err instanceof Error ? err.stack ?? err.message : err);
  }
}
console.log(`\nx402-direct-pay-quota: ${passed}/${tests.length} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
