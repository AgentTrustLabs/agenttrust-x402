/**
 * Provisioning-challenge binding: owner / agent / action / Testnet.
 * Offline unit tests; no signing, no browser, no server mutation.
 */
import { eq, ok, notOk } from './helpers.mjs';
import { createWalletChallenge, walletChallengeMatches } from '../src/pairing/agenticWallet.js';
import { challengeStatus, verifyOwnership } from '../src/pairing/pairing.js';

const OWNER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const PROVIDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SPONSOR = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const tests: Array<[string, () => void | Promise<void>]> = [];
const test = (n: string, f: () => void | Promise<void>) => tests.push([n, f]);

test('challenge message and fields bind owner, agent 1004, action and Testnet', () => {
  const c = createWalletChallenge({ ownerWalletAddress: OWNER, agentId: '1004', network: CAIP2, action: 'provision', now: () => 1_000_000_000_000 });
  ok(c.message.includes(`owner=${OWNER}`), 'owner in message');
  ok(c.message.includes('agent=1004'), 'agent in message');
  ok(c.message.includes(`network=${CAIP2}`), 'network in message');
  eq(c.ownerWalletAddress, OWNER, 'owner field');
  eq(c.agentId, '1004', 'agent field');
  eq(c.action, 'provision', 'action field');
  ok(walletChallengeMatches(c, OWNER, '1004'), 'self matches');
});

test('provider / sponsor / different agent / different action cannot reuse the challenge', () => {
  const c = createWalletChallenge({ ownerWalletAddress: OWNER, agentId: '1004', network: CAIP2, action: 'provision', now: () => 1_000_000_000_000 });
  notOk(walletChallengeMatches(c, PROVIDER, '1004'), 'provider rejected');
  notOk(walletChallengeMatches(c, SPONSOR, '1004'), 'sponsor rejected');
  notOk(walletChallengeMatches(c, OWNER, '1005'), 'other agent rejected');
  notOk(walletChallengeMatches(c, OWNER, '1004', 'pause'), 'other action rejected');
});

test('expired / used / wrong-network challenge is rejected', async () => {
  const c = createWalletChallenge({ ownerWalletAddress: OWNER, agentId: '1004', network: CAIP2, action: 'provision', now: () => 1_000_000_000_000 });
  eq(challengeStatus(c, CAIP2, c.expiresAt + 1).ok, false, 'expired');
  const used = { ...c, used: true };
  eq(challengeStatus(used, CAIP2, c.createdAt + 1).ok, false, 'used');
  eq(challengeStatus(c, 'ccd:other', c.createdAt + 1).ok, false, 'wrong network');
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name} — ${(e as Error).message}`); }
}
console.log(`\nagent-a-wallet-challenge-binding: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
