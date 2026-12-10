/**
 * Pairing sponsor readiness tests.
 *
 * Covers the sponsor leg of `AgenticWalletManager.getPaymentReadiness`
 * and the launcher's derivation of that leg (`resolveSponsorReadiness`):
 * the pairing launcher wires a provider probed from the facilitator it
 * settles through plus the configured sponsor account. Without the
 * wiring the sponsor leg is 'unknown' and no wallet is ever
 * payment-ready; with a fee payer missing the leg is 'unavailable',
 * never fabricated 'ready'.
 *
 * Mocks only: no node, no chain, no broadcast. Keys are generated
 * in-test; the facilitator is the structural mock.
 */

import { eq, ok } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { mockFacilitator } from '../src/commerce/simulation.js';
import { AgenticWalletManager, createWalletChallenge, resolveSponsorReadiness } from '../src/pairing/agenticWallet.js';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { PermissionManager } from '../src/pairing/permissions.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const NOW_MS = 1_000_000_000_000;
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AGENT_ACCOUNT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const AMOUNT = '1';

function makeTestKey(address = OWNER) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      return { 0: { 0: edSign(null, Buffer.from(digest), privateKey).toString('hex') } };
    },
    getSignatureCount() { return 1n; },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address, verifyKey: rawPub }) };
}

/** Provision a wallet with every non-sponsor leg satisfied, so `missing` isolates the sponsor leg. */
async function readyWallet(sponsorReadiness?: () => 'ready' | 'unavailable' | 'unknown') {
  const now = () => NOW_MS;
  const pairing = new PairingStore({ now });
  const { signer, accountInfo } = makeTestKey(OWNER);
  const c = pairing.issueChallenge('agent-1', CAIP2);
  const sig = await signMessage(AccountAddress.fromBase58(OWNER), c.message, signer as never);
  const paired = await pairing.verifyAndPair({
    agentId: 'agent-1', walletAddress: OWNER, challengeId: c.id, signature: sig,
    accountInfo: accountInfo as never, network: CAIP2,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
  });
  if (!paired.ok) throw new Error('pairing failed: ' + (paired as { reason?: string }).reason);
  const pairingId = (paired as { pairing: { id: string } }).pairing.id;
  const permissions = new PermissionManager({ now });
  const manager = new AgenticWalletManager({
    store: new WalletStore({ path: ':memory:' }),
    keyStore: new InMemoryWalletKeyStore(),
    permissions,
    pairingStore: pairing,
    now,
    ...(sponsorReadiness ? { sponsorReadiness } : {}),
  });
  const challenge = createWalletChallenge({ ownerWalletAddress: OWNER, agentId: 'agent-1', network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, signer as never);
  const p = await manager.provision({
    ownerWalletAddress: OWNER, agentId: 'agent-1', network: CAIP2, genesisHash: GENESIS, pairingId,
    challenge, signature, accountInfo: accountInfo as never,
  });
  if (!p.ok) throw new Error('provision failed: ' + (p as { reason?: string }).reason);
  const wallet = (p as { wallet: { walletId: string } }).wallet;
  manager.recordFunding(wallet.walletId, 1_000_000n, AGENT_ACCOUNT);
  manager.recordDeploymentStatus(wallet.walletId, 'step1_deployed', { credentialIndex: 0, threshold: 1 });
  manager.recordRecoveryStatus(wallet.walletId, 'verified');
  const grantChallenge = permissions.issueChallenge({ walletAddress: OWNER, agentId: 'agent-1', network: CAIP2, action: 'grant' });
  const grantSig = await signMessage(AccountAddress.fromBase58(OWNER), grantChallenge.message, signer as never);
  const granted = await permissions.grantPermission({
    walletAddress: OWNER, agentId: 'agent-1', network: CAIP2, pairingId,
    limits: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
    recipientAllowlist: null,
    policy: 'bounded_auto',
    challenge: grantChallenge, signature: grantSig, accountInfo: accountInfo as never,
  });
  if (!granted.ok) throw new Error('grant failed: ' + granted.reason);
  return { manager, walletId: wallet.walletId };
}

// ── 1. sponsor ready ────────────────────────────────────────────────────────

test('01. sponsor ready: fully-ready wallet is payment-ready', async () => {
  const { manager, walletId } = await readyWallet(() => 'ready');
  const readiness = manager.getPaymentReadiness(walletId, { amountMicroCcd: AMOUNT });
  eq(readiness.sponsor, 'ready', 'sponsor ready');
  eq(readiness.ready, true, 'payment-ready');
  eq(readiness.missing.join(','), '', 'nothing missing');
});

// ── 2. sponsor not ready ────────────────────────────────────────────────────

test('02. sponsor not ready: only the sponsor leg blocks readiness', async () => {
  const { manager, walletId } = await readyWallet(() => 'unavailable');
  const readiness = manager.getPaymentReadiness(walletId, { amountMicroCcd: AMOUNT });
  eq(readiness.sponsor, 'unavailable', 'sponsor unavailable');
  eq(readiness.ready, false, 'not payment-ready');
  eq(readiness.missing.join(','), 'sponsor', 'only sponsor missing');
});

// ── 3. fee payer missing ────────────────────────────────────────────────────
// The launcher derives the sponsor state from the probed facilitator
// plus the configured sponsor account: no fee payer means no sponsor,
// never a fabricated 'ready'.

test('03. fee payer missing: sponsor is unavailable, never ready', async () => {
  const supported = await mockFacilitator('ok').getSupported();
  eq(
    resolveSponsorReadiness({ supported, network: CAIP2, feePayer: FEE_PAYER }),
    'ready',
    'configured sponsor + serving facilitator is ready',
  );
  eq(
    resolveSponsorReadiness({ supported, network: CAIP2, feePayer: '' }),
    'unavailable',
    'missing fee payer is unavailable',
  );
  eq(
    resolveSponsorReadiness({ supported: null, network: CAIP2, feePayer: FEE_PAYER }),
    'unavailable',
    'failed facilitator probe is unavailable',
  );
  eq(
    resolveSponsorReadiness({ supported: { kinds: [] }, network: CAIP2, feePayer: FEE_PAYER }),
    'unavailable',
    'facilitator announcing no kinds is unavailable',
  );
  eq(
    resolveSponsorReadiness({
      supported: { kinds: [{ x402Version: 2, scheme: 'exact', network: 'ccd:deadbeef' }] },
      network: CAIP2,
      feePayer: FEE_PAYER,
    }),
    'unavailable',
    'facilitator not serving this network is unavailable',
  );
});

// ── 4. readiness unknown ────────────────────────────────────────────────────

test('04. readiness unknown: no provider wired leaves the sponsor leg unknown', async () => {
  const { manager, walletId } = await readyWallet();
  const readiness = manager.getPaymentReadiness(walletId, { amountMicroCcd: AMOUNT });
  eq(readiness.sponsor, 'unknown', 'sponsor unknown without a provider');
  eq(readiness.ready, false, 'not payment-ready');
  ok(readiness.missing.includes('sponsor'), 'sponsor missing');
});

// ── runner ───────────────────────────────────────────────────────────────────
let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name} — ${(e as Error).message}`);
  }
}
console.log(`\npairing-sponsor-readiness: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
