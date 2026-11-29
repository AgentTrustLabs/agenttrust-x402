/**
 * Payment attribution view contract (frontend): the Transactions page
 * must attribute each live settlement to the agent + wallet that paid
 * it, without a new payment index and without a server change.
 *
 * Background: the facilitator's stored payment list carries no
 * agentId/walletId (the running facilitator predates the attribution
 * workstream), so the website derives attribution client-side from the
 * durable records it can already read: the A2A task store
 * (GET /api/a2a/tasks, public) by paymentDigest, and the wallet list
 * (GET /api/wallets, owner session only) by sender account.
 *
 * Asserts, on `web/prototype-v5-6.html` and on the extracted
 * `attributeLivePayments` function (run in a sandbox with the real
 * Testnet payment/task/wallet fixtures):
 *   - attributeLivePayments exists and is pure (no fetch, no DOM, no
 *     document/window access);
 *   - Agent B second payment (digest 55db45c3…) -> agent 1500,
 *     wallet w_e6c40638601ffa819304e575 (task match);
 *   - Agent B first payment (digest d36b09a7…) -> agent 1500,
 *     wallet w_e6c40638601ffa819304e575 (task match);
 *   - Agent A payment (digest d544a992…, sender 32VsMpTY…) -> agent
 *     1004, wallet w_10d170ca7938666a2fcf26e4 (wallet match; it has no
 *     A2A task, it was a direct x402 payment);
 *   - a payment whose digest matches no task and whose sender matches
 *     no wallet stays unattributed (fail-closed, never invents one);
 *   - a payment that already carries agentId is never overwritten;
 *   - a task match beats a wallet match when both exist;
 *   - non-array / empty inputs are handled without throwing;
 *   - loadLiveTxTable calls enrichLiveTxAttribution after
 *     enrichLiveTxRows, inside a best-effort try/catch (a failed
 *     attribution fetch can never fail the list load);
 *   - enrichLiveTxAttribution fetches the task list (listA2ATasks) and,
 *     best-effort, the wallet list (fetchOwnerWallets).
 *
 * Static analysis + sandbox eval only — no browser, no server, no
 * signing, no broadcast. The fixtures below are the real Testnet
 * payments (digests, tx hashes, senders, recipients) already verified
 * on-chain; the agent/wallet ids are the real durable records.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, ok, notOk } from './helpers.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'web', 'prototype-v5-6.html'), 'utf8');

// --- extract attributeLivePayments (brace-matched) and eval it ---
function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  ok(start >= 0, `${name} exists`);
  const brace = src.indexOf('{', start);
  ok(brace > start, `${name} has a body`);
  let depth = 0;
  for (let i = brace; i < src.length; i++) {
    const c = src[i];
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`${name}: unbalanced braces`);
}

const fnSrc = extractFunction(html, 'attributeLivePayments');
// The function must be pure: no fetch, no DOM, no document/window.
notOk(/fetch\s*\(/.test(fnSrc), 'attributeLivePayments does no fetch');
notOk(/document|window|localStorage/.test(fnSrc), 'attributeLivePayments touches no DOM/storage');
const attributeLivePayments = new Function(
  `${fnSrc}\nreturn attributeLivePayments;`,
)() as unknown as (payments: unknown[], tasks: unknown[], wallets: unknown[]) => unknown[];

// --- real fixtures (Testnet, verified on-chain) ---
const PAY_B2 = {
  paymentDigest: '55db45c36df6c1aebed967fcdfc4dfb53dea90a394539613ab87daa334c7e159',
  transactionHash: 'bc3e0a8365a94d7d8937d5511d5525fbd5a28e95b39b4a52c0531b1bad2a9603',
  state: 'finalized',
  sender: '4jaNVVejGDeKv9N5zTks1Xt64o2jbt1ZPBEamNiajuhjT5xXHe',
  recipient: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
  amount: '1',
  asset: 'CCD',
};
const PAY_B1 = {
  paymentDigest: 'd36b09a7240c960d2f08e002220437ef36fb05c9027c8bfd7efac5c2bb1cd50d',
  transactionHash: '6422a24186745847f17f5d74722013181ff6012116c2e45481e1bc9987755251',
  state: 'finalized',
  sender: '4jaNVVejGDeKv9N5zTks1Xt64o2jbt1ZPBEamNiajuhjT5xXHe',
  recipient: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
  amount: '1',
  asset: 'CCD',
};
const PAY_A1 = {
  paymentDigest: 'd544a992c9cea3b3b22ae8054dba7d2cde1e22e87c2f849d7adefa6852c942a7',
  transactionHash: 'fe610c1604d8cd23ae5dd02db49342423acb4dcbdf6bcc1187d0ba2b7eb13a81',
  state: 'finalized',
  sender: '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E',
  recipient: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
  amount: '1',
  asset: 'CCD',
};
const TASKS = [
  { taskId: '6e112e3e-c001-457b-bb0d-5f43f41e3cae', callerAgentId: '1500', walletId: 'w_e6c40638601ffa819304e575', paymentDigest: PAY_B2.paymentDigest, paymentStatus: 'settled' },
  { taskId: '66f4f4b4-4d23-4178-83a4-7f7a04d9ccf2', callerAgentId: '1500', walletId: 'w_e6c40638601ffa819304e575', paymentDigest: PAY_B1.paymentDigest, paymentStatus: 'settled' },
  { taskId: 'd7209e52-0618-4281-a19b-350661d63bdb', callerAgentId: '1500', walletId: 'w_e6c40638601ffa819304e575', paymentDigest: '', paymentStatus: 'required' },
];
const WALLETS = [
  { walletId: 'w_10d170ca7938666a2fcf26e4', agentId: '1004', deploymentStatus: 'step2_deployed', accountAddress: '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E' },
  { walletId: 'w_e6c40638601ffa819304e575', agentId: '1500', deploymentStatus: 'step2_deployed', accountAddress: '4jaNVVejGDeKv9N5zTks1Xt64o2jbt1ZPBEamNiajuhjT5xXHe' },
];

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

test('01. Agent B second payment attributes to agent 1500 / wallet w_e6c40638 (task match)', () => {
  const out = attributeLivePayments([{ ...PAY_B2 }], TASKS, WALLETS) as Array<Record<string, unknown>>;
  eq(out[0].agentId, '1500', 'agent 1500');
  eq(out[0].walletId, 'w_e6c40638601ffa819304e575', 'wallet w_e6c40638');
});

test('02. Agent B first payment attributes to agent 1500 / wallet w_e6c40638 (task match)', () => {
  const out = attributeLivePayments([{ ...PAY_B1 }], TASKS, WALLETS) as Array<Record<string, unknown>>;
  eq(out[0].agentId, '1500', 'agent 1500');
  eq(out[0].walletId, 'w_e6c40638601ffa819304e575', 'wallet w_e6c40638');
});

test('03. Agent A payment attributes to agent 1004 / wallet w_10d170ca (wallet match, no A2A task)', () => {
  const out = attributeLivePayments([{ ...PAY_A1 }], TASKS, WALLETS) as Array<Record<string, unknown>>;
  eq(out[0].agentId, '1004', 'agent 1004');
  eq(out[0].walletId, 'w_10d170ca7938666a2fcf26e4', 'wallet w_10d170ca');
});

test('04. Agent A payment attributes via wallet even when the task list is unavailable', () => {
  const out = attributeLivePayments([{ ...PAY_A1 }], null as unknown as unknown[], WALLETS) as Array<Record<string, unknown>>;
  eq(out[0].agentId, '1004', 'agent 1004 from wallet');
  eq(out[0].walletId, 'w_10d170ca7938666a2fcf26e4', 'wallet w_10d170ca from wallet');
});

test('05. all three real payments attribute correctly in one list', () => {
  const out = attributeLivePayments([{ ...PAY_B2 }, { ...PAY_B1 }, { ...PAY_A1 }], TASKS, WALLETS) as Array<Record<string, unknown>>;
  eq(out[0].agentId, '1500', 'B2 -> 1500');
  eq(out[1].agentId, '1500', 'B1 -> 1500');
  eq(out[2].agentId, '1004', 'A1 -> 1004');
  eq(out[0].walletId, 'w_e6c40638601ffa819304e575', 'B2 wallet');
  eq(out[2].walletId, 'w_10d170ca7938666a2fcf26e4', 'A1 wallet');
  notOk(out[0].agentId === out[2].agentId, 'Agent A and Agent B are not mixed');
});

test('06. unknown digest + unknown sender stays unattributed (fail-closed)', () => {
  const unknown = { paymentDigest: '00'.repeat(32), state: 'finalized', sender: '4unknownSender000000000000000000000000000000000', recipient: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d', amount: '1', asset: 'CCD' };
  const out = attributeLivePayments([unknown], TASKS, WALLETS) as Array<Record<string, unknown>>;
  eq(out[0].agentId, undefined, 'no invented agent');
  eq(out[0].walletId, undefined, 'no invented wallet');
});

test('07. a payment that already carries agentId is never overwritten', () => {
  const pre = { ...PAY_B2, agentId: '1500', walletId: 'w_e6c40638601ffa819304e575' };
  const wrongTasks = [{ taskId: 'x', callerAgentId: '9999', walletId: 'w_wrong', paymentDigest: PAY_B2.paymentDigest, paymentStatus: 'settled' }];
  const out = attributeLivePayments([pre], wrongTasks, WALLETS) as Array<Record<string, unknown>>;
  eq(out[0].agentId, '1500', 'existing agent kept');
  eq(out[0].walletId, 'w_e6c40638601ffa819304e575', 'existing wallet kept');
});

test('08. task match beats wallet match when both exist', () => {
  // A wallet row for the same sender but a different agent must not
  // override the payment's own task record.
  const badWallets = [{ walletId: 'w_other', agentId: '9999', deploymentStatus: 'step2_deployed', accountAddress: PAY_B2.sender }];
  const out = attributeLivePayments([{ ...PAY_B2 }], TASKS, badWallets) as Array<Record<string, unknown>>;
  eq(out[0].agentId, '1500', 'task agent wins');
  eq(out[0].walletId, 'w_e6c40638601ffa819304e575', 'task wallet wins');
});

test('09. non-array / empty inputs do not throw', () => {
  eq((attributeLivePayments([], TASKS, WALLETS) as unknown[]).length, 0, 'empty list stays empty');
  eq(attributeLivePayments(null as unknown as unknown[], TASKS, WALLETS), null, 'null passes through');
  const out = attributeLivePayments([{ ...PAY_B2 }], null as unknown as unknown[], null as unknown as unknown[]) as Array<Record<string, unknown>>;
  eq(out[0].agentId, undefined, 'no task/wallet sources -> unattributed, no throw');
});

test('10. loadLiveTxTable calls the attribution enrichment after the detail enrichment, best-effort', () => {
  const start = html.indexOf('async function loadLiveTxTable');
  ok(start >= 0, 'loadLiveTxTable exists');
  const end = html.indexOf('loadLiveTxTable();', start);
  ok(end > start, 'loader call found');
  const body = html.slice(start, end);
  ok(body.includes('await enrichLiveTxRows(payments)'), 'detail enrichment is called');
  ok(body.includes('await enrichLiveTxAttribution(payments)'), 'attribution enrichment is called');
  ok(body.indexOf('await enrichLiveTxAttribution(payments)') > body.indexOf('await enrichLiveTxRows(payments)'), 'attribution runs after detail enrichment');
  // Best-effort: the call sits in its own try/catch that swallows errors.
  const callIdx = body.indexOf('await enrichLiveTxAttribution(payments)');
  const guard = body.slice(Math.max(0, callIdx - 200), callIdx + 200);
  ok(guard.includes('try {'), 'attribution call is guarded by try');
  ok(guard.includes('catch'), 'attribution call has a catch');
  ok(!guard.includes('throw'), 'attribution failure is swallowed, never rethrown');
});

test('11. enrichLiveTxAttribution fetches the task list and, best-effort, the wallet list', () => {
  const start = html.indexOf('async function enrichLiveTxAttribution');
  ok(start >= 0, 'enrichLiveTxAttribution exists');
  const end = html.indexOf('async function loadLiveTxTable', start);
  ok(end > start, 'loader follows the enrichment');
  const body = html.slice(start, end);
  ok(body.includes('listA2ATasks(fetch'), 'fetches the A2A task list');
  ok(body.includes('fetchOwnerWallets()'), 'fetches the wallet list');
  ok(body.includes('attributeLivePayments(payments, tasks, wallets)'), 'applies the pure join');
  // Both fetches are individually guarded; a failure leaves the rows
  // unattributed instead of failing the load.
  ok((body.match(/catch\s*\{/g) ?? []).length >= 2, 'task and wallet fetches are each guarded');
});

test('12. the Agent column renders the attributed agent (not "not recorded")', () => {
  ok(html.includes('Agent #${escapeHtml(String(p.agentId))}'), 'Agent column renders p.agentId');
  ok(html.includes('not recorded'), 'unattributed fallback still exists for genuinely unattributed rows');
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
console.log(`\npayment-attribution-view: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
