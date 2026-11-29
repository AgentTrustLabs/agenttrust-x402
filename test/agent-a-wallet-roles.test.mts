/**
 * Wallet-role protection (operator correction):
 *  3o2g… = owner primary wallet — never Agent A's sender, never a provider payTo.
 *  3dX7… = retired historical payTo — never an owner, never a provider payTo.
 *  3xRV… = sponsor / fee payer — never a payment recipient.
 *  A bounded-auto policy cannot become active with an owner/sponsor recipient.
 * Offline, constants only; no chain, no keys, no transactions.
 */
import { eq, ok, notOk, throws } from './helpers.mjs';
import {
  OWNER_PRIMARY_WALLET,
  SPONSOR_FEE_PAYER,
  isOwnerPrimary,
  providerPayToProblem,
} from '../src/core/walletRoles.js';
import { agenttrustServiceInput } from '../src/discovery/firstProvider.js';
import { validateBoundedAutoPolicy } from '../src/pairing/permissions.js';

const TEST_RECIPIENT = '4MyVHYbRkAU6fqQsoSDzni6mrVz1KEvhDJoMVmDmrCgPBD8b7S';
const baseSpec = {
  perTxMicroCcd: 1n,
  dailyMicroCcd: 10n,
  periodMicroCcd: 100n,
  periodSeconds: 604800,
  expiresAt: null,
};

const tests: Array<[string, () => void]> = [];
tests.push(['owner primary wallet is identified', () => {
  ok(isOwnerPrimary(OWNER_PRIMARY_WALLET), 'owner recognised');
  notOk(isOwnerPrimary(SPONSOR_FEE_PAYER), 'sponsor is not owner');
  notOk(isOwnerPrimary(TEST_RECIPIENT), 'test recipient is not owner');
}]);
tests.push(['provider payTo cannot be the owner wallet', () => {
  const p = providerPayToProblem(OWNER_PRIMARY_WALLET);
  ok(p !== null, 'refused');
  ok(/owner/i.test(p as string), 'reason names owner');
}]);
tests.push(['provider payTo cannot be the sponsor', () => {
  const p = providerPayToProblem(SPONSOR_FEE_PAYER);
  ok(p !== null, 'refused');
  ok(/sponsor/i.test(p as string), 'reason names sponsor');
}]);
tests.push(['provider payTo requires explicit verified recipient', () => {
  ok(providerPayToProblem('') !== null, 'unset refused');
  eq(providerPayToProblem(TEST_RECIPIENT), null, 'test-only recipient accepted');
}]);
tests.push(['first-provider service input refuses owner wallet', () => {
  throws(() => agenttrustServiceInput('https://example.test/protected', OWNER_PRIMARY_WALLET), 'owner');
  const input = agenttrustServiceInput('https://example.test/protected', TEST_RECIPIENT);
  eq(input.pricing.payTo, TEST_RECIPIENT, 'explicit recipient bound');
}]);
tests.push(['policy refuses owner wallet as recipient', () => {
  const r = validateBoundedAutoPolicy({ ...baseSpec, recipientAllowlist: [OWNER_PRIMARY_WALLET] }, 0);
  ok(!r.ok, 'refused');
  eq((r as { reason: string }).reason, 'recipient_is_owner_wallet', 'reason');
}]);
tests.push(['policy refuses sponsor as recipient', () => {
  const r = validateBoundedAutoPolicy({ ...baseSpec, recipientAllowlist: [SPONSOR_FEE_PAYER] }, 0);
  ok(!r.ok, 'refused');
  eq((r as { reason: string }).reason, 'recipient_is_sponsor', 'reason');
}]);
tests.push(['policy refuses missing allowlist', () => {
  const r = validateBoundedAutoPolicy({ ...baseSpec, recipientAllowlist: null }, 0);
  ok(!r.ok, 'refused');
  eq((r as { reason: string }).reason, 'invalid_recipient_allowlist', 'reason');
}]);
tests.push(['policy accepts a bounded verified recipient', () => {
  const r = validateBoundedAutoPolicy({ ...baseSpec, recipientAllowlist: [TEST_RECIPIENT] }, 0);
  ok(r.ok, JSON.stringify(r));
}]);

let failed = 0;
for (const [name, fn] of tests) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name} — ${(e as Error).message}`); }
}
console.log(`\nagent-a-wallet-roles: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
