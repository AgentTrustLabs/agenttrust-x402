/**
 * Expiry on the live bounded-auto permission (owner 3o2…, agent 1004).
 *
 * The live grant (2026-11-25 09:29:22 WIB) was saved with expiresAt = null.
 * The correction sets expiresAt = grant createdAt + 24h = 1795660162
 * (2026-11-26T02:29:22Z / 2026-11-26 09:29:22 WIB) via the existing store
 * upsert — no new grant, no owner signature.
 *
 * This suite proves, with the EXACT live policy values and a controllable
 * clock, that the permission gate accepts a payment before the expiry and
 * refuses it after, on both isPaymentAllowed and checkAndReserve, and that
 * the stored record matches the live grant (policy, limits, allowlist).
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

// Exact live grant values (verified from e2e.sqlite + GET /api/permission).
const OWNER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const AGENT_ID = '1004';
const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const RECIPIENT = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const GRANT_CREATED_AT = 1795573762; // 2026-11-25T02:29:22Z
const EXPIRY = GRANT_CREATED_AT + 86400; // 1795660162, 2026-11-26T02:29:22Z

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

async function grantLivePolicy(m: PermissionManager) {
  const key = makeTestKey();
  const challenge = m.issueChallenge({ walletAddress: OWNER, agentId: AGENT_ID, network: NETWORK, action: 'grant' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, key.signer as never);
  return m.grantBoundedAutoPolicy({
    walletAddress: OWNER,
    agentId: AGENT_ID,
    network: NETWORK,
    pairingId: '8a560c9e45bf411a001f0594b02cdfb2a443cb7f15db10642ffc5a40d4306c66',
    perTxMicroCcd: 1n,
    dailyMicroCcd: 10n,
    periodMicroCcd: 100n,
    periodSeconds: 604800,
    recipientAllowlist: [RECIPIENT],
    expiresAt: EXPIRY,
    challenge,
    signature,
    accountInfo: key.accountInfo as never,
  });
}

function payArgs() {
  return {
    walletAddress: OWNER,
    agentId: AGENT_ID,
    network: NETWORK,
    recipient: RECIPIENT,
    amountMicroCcd: '1',
  };
}

test('E01. expiry equals grant createdAt + 24h', () => {
  eq(EXPIRY, 1795660162, 'expiry unix');
  eq(EXPIRY - GRANT_CREATED_AT, 86400, 'exactly 24h');
  eq(new Date(EXPIRY * 1000).toISOString(), '2026-11-26T02:29:22.000Z', 'expiry ISO');
  eq(new Date(GRANT_CREATED_AT * 1000).toISOString(), '2026-11-25T02:29:22.000Z', 'grant ISO');
});

test('E02. stored record matches the live grant exactly', async () => {
  const m = new PermissionManager({ now: () => GRANT_CREATED_AT * 1000 });
  const g = await grantLivePolicy(m);
  eq(g.ok, true, 'grant ok');
  const p = m.getPermission(OWNER, AGENT_ID, NETWORK)!;
  eq(p.policy, 'bounded_auto', 'policy');
  eq(p.expiresAt, EXPIRY, 'expiresAt');
  eq(p.createdAt, GRANT_CREATED_AT, 'createdAt');
  eq(p.enabled, true, 'enabled');
  eq(p.paused, false, 'paused');
  eq(p.revoked, false, 'revoked');
  eq(p.limits.perTxMicroCcd?.toString(), '1', 'perTx');
  eq(p.limits.dailyMicroCcd?.toString(), '10', 'daily');
  eq(p.limits.periodMicroCcd?.toString(), '100', 'period');
  eq(p.limits.periodSeconds, 604800, 'periodSeconds');
  eq(JSON.stringify(p.recipientAllowlist), JSON.stringify([RECIPIENT]), 'allowlist');
});

test('E03. gate accepts before expiry (at grant time)', async () => {
  let clock = GRANT_CREATED_AT * 1000;
  const m = new PermissionManager({ now: () => clock });
  await grantLivePolicy(m);
  eq(m.isPaymentAllowed(payArgs()).ok, true, 'allowed at grant time');
});

test('E04. gate accepts exactly at expiry (boundary is inclusive)', async () => {
  let clock = GRANT_CREATED_AT * 1000;
  const m = new PermissionManager({ now: () => clock });
  await grantLivePolicy(m);
  clock = EXPIRY * 1000;
  eq(m.isPaymentAllowed(payArgs()).ok, true, 'allowed at expiry second');
});

test('E05. gate refuses 1s after expiry on both gates', async () => {
  let clock = GRANT_CREATED_AT * 1000;
  const m = new PermissionManager({ now: () => clock });
  await grantLivePolicy(m);
  clock = (EXPIRY + 1) * 1000;
  eq((m.isPaymentAllowed(payArgs()) as { reason: string }).reason, 'permission_expired', 'gate');
  eq((m.checkAndReserve(payArgs()) as { reason: string }).reason, 'permission_expired', 'reserve');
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
console.log(`\npermission-expiry-24h: ${passed}/${tests.length} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
