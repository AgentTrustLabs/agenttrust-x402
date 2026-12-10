/**
 * Commerce receipts and preflight: the core honesty properties.
 *
 * A task is never reported paid because payment was prepared, signed, or
 * acknowledged by the facilitator. A receipt is settled only from the
 * durable record (settled + tx hash + independent chain evidence), and the
 * preflight is always a plan: unsigned, never broadcast, never settled.
 */
import assert from 'node:assert/strict';
import { buildCommercePreflight, type PreflightPermission } from '../src/pairing/commercePreflight.js';

let passed = 0;
let failed = 0;
const test = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  try {
    await fn();
    passed += 1;
    console.log(`ok ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${name}\n  ${(e as Error).message}`);
  }
};

const NET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const PERM: PreflightPermission = {
  exists: true, enabled: true, paused: false, revoked: false, expired: false,
  policy: 'bounded_auto', perTxMicroCcd: '5', dailyMicroCcd: '20', periodMicroCcd: '100',
  periodSeconds: 604800, recipientAllowlist: ['4dWnRecipient'],
};
const base = {
  agentId: '1004', network: NET, amountMicroCcd: '1', recipient: '4dWnRecipient',
  senderAccount: '32VsSender', senderBalanceMicroCcd: '1000000',
  estimatedFeeMicroCcd: '7000', permission: PERM, facilitatorSupports: true,
  policyBoundaryConfigured: true,
};

await test('01. a fully satisfied plan is READY and still unsigned (fee on the sender when no sponsor)', () => {
  const p = buildCommercePreflight(base);
  assert.equal(p.verdict, 'READY');
  assert.equal(p.blockers.length, 0);
  assert.equal(p.senderDebitMicroCcd, '7001');
  assert.equal(p.sponsorFeeMicroCcd, null);
  assert.equal(p.totalDebitMicroCcd, '7001');
  assert.equal(p.balanceAfterMicroCcd, '992999');
});

await test('01b. with the sponsor paying the fee, the sender is debited the amount only', () => {
  const p = buildCommercePreflight({ ...base, sponsorPaysFee: true });
  assert.equal(p.verdict, 'READY');
  assert.equal(p.senderDebitMicroCcd, '1');
  assert.equal(p.sponsorFeeMicroCcd, '7000');
  assert.equal(p.totalDebitMicroCcd, '1');
  assert.equal(p.balanceAfterMicroCcd, '999999');
  // The fee is never hidden: it is reported as sponsor cost.
  assert.ok(p.notes.some((n) => n.startsWith('fee_economics')));
});

await test('02. wrong network is a blocker (Testnet-only)', () => {
  const p = buildCommercePreflight({ ...base, network: 'ccd:mainnet-change' });
  assert.equal(p.verdict, 'BLOCKED');
  assert.ok(p.blockers.some((b) => b.startsWith('wrong_network')));
});

await test('03. missing sender blocks: an agent wallet without an account cannot pay', () => {
  const p = buildCommercePreflight({ ...base, senderAccount: null });
  assert.ok(p.blockers.some((b) => b.startsWith('sender_missing')));
});

await test('04. per-transaction limit blocks an over-cap amount', () => {
  const p = buildCommercePreflight({ ...base, amountMicroCcd: '6' });
  assert.ok(p.blockers.some((b) => b.startsWith('per_tx_limit_exceeded')));
});

await test('05. recipient outside the allowlist blocks', () => {
  const p = buildCommercePreflight({ ...base, recipient: 'someoneElse' });
  assert.ok(p.blockers.some((b) => b.startsWith('recipient_not_allowed')));
});

await test('06. revoked/disabled/paused/expired permissions each block', () => {
  for (const [flag, name] of [['revoked', 'permission_revoked'], ['enabled', 'permission_disabled'], ['paused', 'permission_paused'], ['expired', 'permission_expired']] as const) {
    const perm = { ...PERM, [flag]: flag === 'enabled' ? false : true };
    const p = buildCommercePreflight({ ...base, permission: perm });
    assert.ok(p.blockers.includes(name), `expected ${name} in ${p.blockers.join(',')}`);
  }
});

await test('07. a missing permission blocks', () => {
  const p = buildCommercePreflight({ ...base, permission: { ...PERM, exists: false } });
  assert.ok(p.blockers.some((b) => b.startsWith('no_spending_permission')));
});

await test('08. insufficient balance blocks with exact numbers', () => {
  const p = buildCommercePreflight({ ...base, senderBalanceMicroCcd: '5000' });
  assert.ok(p.blockers.some((b) => b.startsWith('insufficient_balance')));
});

await test('09. unreadable balance is UNKNOWN, never treated as zero or enough', () => {
  const p = buildCommercePreflight({ ...base, senderBalanceMicroCcd: null });
  assert.ok(p.blockers.some((b) => b.startsWith('balance_unavailable')));
  assert.equal(p.balanceAfterMicroCcd, null);
});

await test('10. no policy boundary blocks commerce (fail closed)', () => {
  const p = buildCommercePreflight({ ...base, policyBoundaryConfigured: false });
  assert.ok(p.blockers.some((b) => b.startsWith('policy_boundary_unconfigured')));
});

await test('11. facilitator without exact/CCD support blocks', () => {
  const p = buildCommercePreflight({ ...base, facilitatorSupports: false });
  assert.ok(p.blockers.some((b) => b.startsWith('facilitator_does_not_support')));
});

await test('12. manual approval policy is a note, never auto-approved', () => {
  const p = buildCommercePreflight({ ...base, permission: { ...PERM, policy: 'manual' } });
  assert.equal(p.verdict, 'READY');
  assert.ok(p.notes.some((n) => n.includes('approval token')));
});

await test('13. zero or malformed amount is rejected', () => {
  for (const amount of ['0', '-1', 'abc']) {
    const p = buildCommercePreflight({ ...base, amountMicroCcd: amount });
    assert.ok(p.blockers.includes('invalid_amount'), amount);
  }
});

await test('14. the plan carries no signed/broadcast/settled field: it is a plan', () => {
  const p = buildCommercePreflight(base);
  assert.ok(!('signed' in p) && !('broadcast' in p) && !('settled' in p));
});

await test('15. fee is never double-counted: sender debit excludes the sponsor fee when sponsored', () => {
  const p1 = buildCommercePreflight({ ...base, amountMicroCcd: '1000', sponsorPaysFee: true });
  const p2 = buildCommercePreflight({ ...base, amountMicroCcd: '1000000', sponsorPaysFee: true });
  assert.equal(p1.senderDebitMicroCcd, '1000');
  assert.equal(p1.sponsorFeeMicroCcd, '7000');
  assert.equal(p1.totalDebitMicroCcd, '1000');
  assert.equal(p2.senderDebitMicroCcd, '1000000');
  assert.equal(p2.totalDebitMicroCcd, '1000000');
  const uns = buildCommercePreflight({ ...base, amountMicroCcd: '1000' });
  assert.equal(uns.senderDebitMicroCcd, '8000');
  assert.equal(uns.totalDebitMicroCcd, '8000');
});

await test('16. 1 µCCD payment is flagged uneconomic but never blocked for that reason alone', () => {
  const p = buildCommercePreflight({ ...base, sponsorPaysFee: true });
  assert.equal(p.verdict, 'READY');
  assert.ok(p.notes.some((n) => n.startsWith('fee_economics')));
  const bigger = buildCommercePreflight({ ...base, amountMicroCcd: '1000000', sponsorPaysFee: true });
  assert.ok(!bigger.notes.some((n) => n.startsWith('fee_economics')));
});

console.log(`\ncommerce-preflight: ${passed}/${passed + failed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
