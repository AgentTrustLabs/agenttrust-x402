/**
 * Agent payment readiness tests (workstream D — 10-condition model).
 *
 * Covers:
 *   - the 10-condition readiness matrix (each condition missing, one at
 *     a time, from a fully-ready wallet → ready false with the correct
 *     `missing` entry; all 10 satisfied → ready true),
 *   - the credential-index-25 rule (an account at index 25 can never
 *     hold a recovery credential, so it can never be payment-ready),
 *   - the pending-rotation rule (a wallet with a pending rotation is
 *     NOT payment-ready until the rotation is confirmed or cancelled —
 *     even though the old key keeps signing),
 *   - the Workstream A join (`getProvisioningState`: `payment_ready`
 *     only when the provisioning is `confirmed` AND the real readiness
 *     is `ready`; a `prepared`/`submitted` attempt never becomes
 *     `payment_ready` even with a true readiness result),
 *   - the deploy-script credential-id wiring (source-level: the six
 *     `recordDeploymentStatus` call sites carry the ids the builds
 *     already produce — the recording paths need a live node, so they
 *     are verified here by source assertion plus the
 *     `recordDeploymentStatus` behaviour below),
 *   - the wallet-control route forwarding `reason` / `authorizedBy`
 *     to `pause()` / `revoke()` (HTTP end-to-end with a signed
 *     challenge; the audit event names the reason and the authorizer).
 *
 * Offline. No node, no broadcast, no real payment. The deploy-script
 * assertions read the script source; nothing is executed against a
 * chain.
 */

import { eq, ok } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { AccountAddress, signMessage, TransactionExpiry, getAccountAddress } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { InMemoryWalletKeyStore, type WalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { PermissionManager, InMemoryPermissionBackend, type AgentPermission } from '../src/pairing/permissions.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { WalletSession, MAINNET_GENESIS_HASH } from '../src/pairing/walletSession.js';
import {
  TESTNET_CAIP2,
  TESTNET_GENESIS_HASH,
  type AgentCredentialDeploymentInput,
} from '../src/pairing/agentCredentialDeployment.js';
import {
  ProvisioningStore,
  prepareStep1Attempt,
  submitStep1Attempt,
  deriveProvisioningState,
  type PrepareStep1Args,
} from '../src/pairing/agentProvisioning.js';

const CAIP2 = TESTNET_CAIP2;
const GENESIS = TESTNET_GENESIS_HASH;
const MAINNET_CAIP2 = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const SENDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AGENT_KEY = '11'.repeat(32);
const RECOVERY_KEY = '22'.repeat(32);

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// ── fixtures ────────────────────────────────────────────────────────────────

function makeTestKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      return { 0: { 0: edSign(null, Buffer.from(digest), privateKey).toString('hex') } };
    },
    getSignatureCount() { return 1n; },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address: SENDER, verifyKey: rawPub }), rawPub };
}

/** Sponsor provider for the fixture: the facilitator is "ready". */
const SPONSOR_READY = () => 'ready' as const;

/** One permission record for the fixture tuple, with overrides. */
function permissionRecord(over: Partial<AgentPermission> & { network?: string } = {}): AgentPermission {
  return {
    pairingId: 'p1',
    agentId: '1004',
    walletAddress: SENDER,
    network: CAIP2,
    enabled: true,
    paused: false,
    revoked: false,
    limits: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
    recipientAllowlist: null,
    policy: 'bounded_auto',
    createdAt: 1_000_000_000,
    updatedAt: 1_000_000_000,
    dailySpent: new Map(),
    periodStart: Math.floor(1_000_000_000 / 86400) * 86400,
    periodSpent: 0n,
    reservations: new Map(),
    approvals: new Map(),
    ...over,
  };
}

function permissionsWith(records: AgentPermission[]): PermissionManager {
  const backend = new InMemoryPermissionBackend();
  for (const r of records) backend.savePermission(r);
  return new PermissionManager({ backend, now: () => 1_000_000_000_000 });
}

/**
 * Manager over an in-memory store. By default both providers are wired
 * (sponsor ready + a granted `bounded_auto` permission), so a
 * fully-provisioned wallet is payment-ready. Pass `null` for either
 * provider to leave it unwired (`'unknown'`).
 */
function managerWith(
  keyStore: WalletKeyStore = new InMemoryWalletKeyStore(),
  opts: {
    permissions?: PermissionManager | null;
    sponsorReadiness?: (() => 'ready' | 'unavailable' | 'unknown') | null;
    provisioningStore?: ProvisioningStore | null;
  } = {},
) {
  const store = new WalletStore({ path: ':memory:' });
  const mgr = new AgenticWalletManager({
    store,
    keyStore,
    ...(opts.permissions !== null
      ? { permissions: opts.permissions ?? permissionsWith([permissionRecord()]) }
      : {}),
    ...(opts.sponsorReadiness !== null
      ? { sponsorReadiness: opts.sponsorReadiness ?? SPONSOR_READY }
      : {}),
    ...(opts.provisioningStore ? { provisioningStore: opts.provisioningStore } : {}),
    now: () => 1_000_000_000_000,
  });
  return { store, mgr };
}

async function provision(
  mgr: AgenticWalletManager,
  agent = '1004',
  network = CAIP2,
  genesisHash = GENESIS,
) {
  const { signer, accountInfo } = makeTestKey();
  const challenge = createWalletChallenge({ ownerWalletAddress: SENDER, agentId: agent, network, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(SENDER), challenge.message, signer as never);
  const r = await mgr.provision({
    ownerWalletAddress: SENDER, agentId: agent, network, genesisHash, pairingId: 'p1',
    challenge, signature, accountInfo: accountInfo as never,
  });
  if (!r.ok) throw new Error(`provision failed: ${(r as { reason: string }).reason}`);
  return r.wallet;
}

/** Fully-provisioned wallet: funded + agent credential deployed + recovery verified. */
async function provisionedWallet(mgr: AgenticWalletManager, agent = '1004') {
  const w = await provision(mgr, agent);
  mgr.recordFunding(w.walletId, 1_000_000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', { credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY });
  mgr.recordRecoveryStatus(w.walletId, 'verified');
  return w;
}

/** Like provisionedWallet, but asserts the fixture is actually ready. */
async function readyWallet(mgr: AgenticWalletManager, agent = '1004') {
  const w = await provisionedWallet(mgr, agent);
  const r = mgr.getPaymentReadiness(w.walletId);
  if (!r.ready) throw new Error(`fixture wallet not ready: ${r.missing.join(',')}`);
  return w;
}

/** Key store whose keyState() throws — the custody probe fails, has() still works. */
class ThrowingKeyStateKeyStore implements WalletKeyStore {
  constructor(
    private readonly inner: InMemoryWalletKeyStore,
    private readonly error: Error,
  ) {}
  ensure(walletId: string) { return this.inner.ensure(walletId); }
  load(walletId: string) { return this.inner.load(walletId); }
  has(walletId: string): boolean { return this.inner.has(walletId); }
  remove(walletId: string) { this.inner.remove(walletId); }
  rotate(walletId: string) { return this.inner.rotate(walletId); }
  confirmRotation(walletId: string) { return this.inner.confirmRotation(walletId); }
  cancelRotation(walletId: string) { return this.inner.cancelRotation(walletId); }
  rotationStatus(walletId: string) { return this.inner.rotationStatus(walletId); }
  suspend(walletId: string, reason?: string) { return this.inner.suspend(walletId, reason); }
  resume(walletId: string) { return this.inner.resume(walletId); }
  revokeKey(walletId: string, reason?: string) { return this.inner.revokeKey(walletId, reason); }
  keyState(_walletId: string) { throw this.error; }
  recordOnChainRevocation(walletId: string, status: 'pending' | 'confirmed', evidence?: string) { return this.inner.recordOnChainRevocation(walletId, status, evidence); }
  events(walletId: string, limit?: number) { return this.inner.events(walletId, limit); }
}

// ── A. the 10-condition matrix ──────────────────────────────────────────────

test('01. all 10 conditions satisfied: ready true, missing empty, every field at its passing value', async () => {
  const { mgr } = managerWith();
  const w = await readyWallet(mgr);
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, true, 'ready');
  eq(r.missing.length, 0, 'nothing missing');
  eq(r.accountAddress, SENDER, 'account');
  eq(r.agentCredential, 'deployed', 'agent credential');
  eq(r.recoveryCredential, 'verified', 'recovery credential');
  eq(r.signingKey, 'stored', 'signing key');
  eq(r.signingBinding, 'verified', 'signing binding');
  eq(r.signingBoundary, 'ok', 'umbrella ok');
  eq(r.funded, true, 'funded');
  eq(r.sponsor, 'ready', 'sponsor');
  eq(r.policy, 'allowed', 'policy');
  eq(r.suspension, 'clear', 'suspension');
  eq(r.network, 'testnet', 'network');
});

test('02. missing account (fresh wallet): missing account, agent_credential, recovery_credential, signing_binding, funded', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready');
  eq(r.missing.join(','), 'account,agent_credential,recovery_credential,signing_binding,funded', 'missing in order');
  eq(r.signingKey, 'stored', 'key exists from provision');
  eq(r.signingBinding, 'mismatch', 'no account to bind to');
  eq(r.signingBoundary, 'unknown', 'umbrella: evaluated, not bound');
  eq(r.sponsor, 'ready', 'sponsor wired');
  eq(r.policy, 'allowed', 'auto policy granted');
  eq(r.suspension, 'clear', 'not suspended');
  eq(r.network, 'testnet', 'testnet genesis');
});

test('03. unconfirmed credential (account recorded, not deployed): missing agent_credential, recovery_credential, funded', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 0n, SENDER);
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready');
  eq(r.missing.join(','), 'agent_credential,recovery_credential,funded', 'missing');
  eq(r.accountAddress, SENDER, 'account present');
  eq(r.signingBinding, 'verified', 'key matches, account present');
  eq(r.signingBoundary, 'ok', 'umbrella ok (key + binding pass)');
});

test('04. missing signer (key purged from the store): missing signing_key + signing_binding', async () => {
  const store = new InMemoryWalletKeyStore();
  const { mgr } = managerWith(store);
  const w = await readyWallet(mgr);
  store.remove(w.walletId);
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready');
  eq(r.missing.join(','), 'signing_key,signing_binding', 'missing');
  eq(r.signingKey, 'absent', 'key absent');
  eq(r.signingBinding, 'mismatch', 'nothing to bind to');
  eq(r.signingBoundary, 'unknown', 'umbrella: evaluated, not bound');
  eq(r.agentCredential, 'deployed', 'credential still deployed');
  eq(r.recoveryCredential, 'verified', 'recovery still verified');
  eq(r.funded, true, 'still funded');
});

test('05. key mismatch (key replaced in the store): missing signing_binding only', async () => {
  const store = new InMemoryWalletKeyStore();
  const { mgr } = managerWith(store);
  const w = await readyWallet(mgr);
  store.remove(w.walletId);
  store.ensure(w.walletId); // a NEW keypair — the record still names the old public key
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready');
  eq(r.missing.join(','), 'signing_binding', 'missing');
  eq(r.signingKey, 'stored', 'a key is stored');
  eq(r.signingBinding, 'mismatch', 'stored key is not the record key');
  eq(r.signingBoundary, 'unknown', 'umbrella: evaluated, not bound');
});

test('06. missing recovery (step 1 deployed, recovery not installed): missing recovery_credential only', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1_000_000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step1_deployed', { credentialIndex: 0, threshold: 1 });
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready');
  eq(r.missing.join(','), 'recovery_credential', 'missing');
  eq(r.agentCredential, 'deployed', 'agent credential deployed');
  eq(r.recoveryCredential, 'not_installed', 'recovery not installed');
  eq(r.signingBinding, 'verified', 'binding verified');
});

test('07. recovery installed but unverified: missing recovery_credential only', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1_000_000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', { credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY });
  // The install is recorded, the independent chain check is not.
  mgr.recordRecoveryStatus(w.walletId, 'installed');
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready');
  eq(r.missing.join(','), 'recovery_credential', 'missing');
  eq(r.recoveryCredential, 'installed_unverified', 'installed, not verified');
});

test('08. insufficient funding (balance 0): missing funded only', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 0n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', { credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY });
  mgr.recordRecoveryStatus(w.walletId, 'verified');
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready');
  eq(r.missing.join(','), 'funded', 'missing');
  eq(r.funded, false, 'unfunded');
});

test('09. funding vs the intended amount: balance 500 covers 500, not 1000; 0 and unparseable fail closed', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 500n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', { credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY });
  mgr.recordRecoveryStatus(w.walletId, 'verified');
  eq(mgr.getPaymentReadiness(w.walletId).ready, true, 'funded without an amount');
  eq(mgr.getPaymentReadiness(w.walletId, { amountMicroCcd: 500n }).ready, true, '500 covers 500');
  eq(mgr.getPaymentReadiness(w.walletId, { amountMicroCcd: '500' }).ready, true, 'string amount parses');
  eq(mgr.getPaymentReadiness(w.walletId, { amountMicroCcd: 1000n }).ready, false, '500 does not cover 1000');
  eq(mgr.getPaymentReadiness(w.walletId, { amountMicroCcd: 1000n }).missing.join(','), 'funded', 'funded missing');
  eq(mgr.getPaymentReadiness(w.walletId, { amountMicroCcd: 0n }).ready, false, 'zero amount fails closed');
  eq(mgr.getPaymentReadiness(w.walletId, { amountMicroCcd: 'not-a-number' }).ready, false, 'unparseable amount fails closed');
});

test('10. missing sponsor: no provider → unknown; provider unavailable → unavailable; provider throwing → unknown', async () => {
  // Fresh managers per variant (each needs its own wallet record).
  const mNoProvider = managerWith(new InMemoryWalletKeyStore(), { sponsorReadiness: null }).mgr;
  const wNo = await provisionedWallet(mNoProvider);
  const rNo = mNoProvider.getPaymentReadiness(wNo.walletId);
  eq(rNo.ready, false, 'not ready without a sponsor provider');
  eq(rNo.missing.join(','), 'sponsor', 'missing');
  eq(rNo.sponsor, 'unknown', 'no provider → unknown');

  const mDown = managerWith(new InMemoryWalletKeyStore(), { sponsorReadiness: () => 'unavailable' }).mgr;
  const wDown = await provisionedWallet(mDown);
  const rDown = mDown.getPaymentReadiness(wDown.walletId);
  eq(rDown.ready, false, 'not ready with an unavailable sponsor');
  eq(rDown.missing.join(','), 'sponsor', 'missing');
  eq(rDown.sponsor, 'unavailable', 'provider said unavailable');

  const mThrow = managerWith(new InMemoryWalletKeyStore(), {
    sponsorReadiness: () => { throw new Error('facilitator probe failed'); },
  }).mgr;
  const wThrow = await provisionedWallet(mThrow);
  const rThrow = mThrow.getPaymentReadiness(wThrow.walletId);
  eq(rThrow.ready, false, 'not ready when the probe throws');
  eq(rThrow.missing.join(','), 'sponsor', 'missing');
  eq(rThrow.sponsor, 'unknown', 'throw → unknown');
});

test('11. disallowed policy: no permission, manual policy, disabled, paused, revoked → denied; no provider → unknown', async () => {
  // No permission at all for the wallet.
  const mNone = managerWith(new InMemoryWalletKeyStore(), { permissions: permissionsWith([]) }).mgr;
  const wNone = await provisionedWallet(mNone);
  const rNone = mNone.getPaymentReadiness(wNone.walletId);
  eq(rNone.ready, false, 'not ready with no permission');
  eq(rNone.missing.join(','), 'policy', 'missing');
  eq(rNone.policy, 'denied', 'no permission → denied');

  // Manual policy: the autonomous path carries no approval token, so a
  // manual policy can never be satisfied by it.
  const mManual = managerWith(new InMemoryWalletKeyStore(), {
    permissions: permissionsWith([permissionRecord({ policy: 'manual' })]),
  }).mgr;
  const wManual = await provisionedWallet(mManual);
  eq(mManual.getPaymentReadiness(wManual.walletId).policy, 'denied', 'manual → denied');
  eq(mManual.getPaymentReadiness(wManual.walletId).missing.join(','), 'policy', 'missing');

  // Disabled.
  const mDisabled = managerWith(new InMemoryWalletKeyStore(), {
    permissions: permissionsWith([permissionRecord({ enabled: false })]),
  }).mgr;
  const wDisabled = await provisionedWallet(mDisabled);
  eq(mDisabled.getPaymentReadiness(wDisabled.walletId).policy, 'denied', 'disabled → denied');

  // Paused permission.
  const pmPaused = permissionsWith([permissionRecord()]);
  const mPaused = managerWith(new InMemoryWalletKeyStore(), { permissions: pmPaused }).mgr;
  const wPaused = await readyWallet(mPaused);
  pmPaused.pausePermission(SENDER, '1004', CAIP2);
  eq(mPaused.getPaymentReadiness(wPaused.walletId).policy, 'denied', 'paused permission → denied');

  // Revoked permission.
  const pmRevoked = permissionsWith([permissionRecord()]);
  const mRevoked = managerWith(new InMemoryWalletKeyStore(), { permissions: pmRevoked }).mgr;
  const wRevoked = await readyWallet(mRevoked);
  pmRevoked.revokePermission(SENDER, '1004', CAIP2);
  eq(mRevoked.getPaymentReadiness(wRevoked.walletId).policy, 'denied', 'revoked permission → denied');

  // No permissions provider at all.
  const mNoPerms = managerWith(new InMemoryWalletKeyStore(), { permissions: null }).mgr;
  const wNoPerms = await provisionedWallet(mNoPerms);
  const rNoPerms = mNoPerms.getPaymentReadiness(wNoPerms.walletId);
  eq(rNoPerms.policy, 'unknown', 'no provider → unknown');
  eq(rNoPerms.missing.join(','), 'policy', 'missing');
});

test('12. policy vs the intended amount: per-tx and daily caps must admit it', async () => {
  const perTx = permissionsWith([permissionRecord({
    limits: { perTxMicroCcd: 100n, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
  })]);
  const mPerTx = managerWith(new InMemoryWalletKeyStore(), { permissions: perTx }).mgr;
  const wPerTx = await readyWallet(mPerTx);
  eq(mPerTx.getPaymentReadiness(wPerTx.walletId, { amountMicroCcd: 50n }).ready, true, '50 within per-tx 100');
  eq(mPerTx.getPaymentReadiness(wPerTx.walletId, { amountMicroCcd: 100n }).ready, true, '100 equals per-tx 100');
  eq(mPerTx.getPaymentReadiness(wPerTx.walletId, { amountMicroCcd: 200n }).ready, false, '200 exceeds per-tx 100');
  eq(mPerTx.getPaymentReadiness(wPerTx.walletId, { amountMicroCcd: 200n }).missing.join(','), 'policy', 'policy missing');

  const daily = permissionsWith([permissionRecord({
    limits: { perTxMicroCcd: null, dailyMicroCcd: 1000n, periodMicroCcd: null, periodSeconds: null },
  })]);
  const mDaily = managerWith(new InMemoryWalletKeyStore(), { permissions: daily }).mgr;
  const wDaily = await readyWallet(mDaily);
  eq(mDaily.getPaymentReadiness(wDaily.walletId, { amountMicroCcd: 500n }).ready, true, '500 within daily 1000');
  eq(mDaily.getPaymentReadiness(wDaily.walletId, { amountMicroCcd: 1500n }).ready, false, '1500 exceeds daily 1000');
  eq(mDaily.getPaymentReadiness(wDaily.walletId, { amountMicroCcd: 1500n }).missing.join(','), 'policy', 'policy missing');
});

test('13. suspended at the custody boundary (record active, key suspended): missing suspension only', async () => {
  const store = new InMemoryWalletKeyStore();
  const { mgr } = managerWith(store);
  const w = await readyWallet(mgr);
  store.suspend(w.walletId, 'test');
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready while the key is suspended');
  eq(r.missing.join(','), 'suspension', 'missing');
  eq(r.suspension, 'suspended', 'custody says suspended');
  eq(r.policy, 'allowed', 'permission untouched');
  eq(r.signingKey, 'stored', 'key still stored');
  eq(r.signingBinding, 'verified', 'binding still verified');
  store.resume(w.walletId);
  eq(mgr.getPaymentReadiness(w.walletId).ready, true, 'ready again after resume');
});

test('14. wallet paused or revoked: missing policy + suspension (pause/revoke also pause/revoke the permission)', async () => {
  const { mgr } = managerWith();
  const w = await readyWallet(mgr);
  mgr.pause(w.walletId, { reason: 'test pause' });
  const rPaused = mgr.getPaymentReadiness(w.walletId);
  eq(rPaused.ready, false, 'not ready while paused');
  eq(rPaused.missing.join(','), 'policy,suspension', 'missing');
  eq(rPaused.suspension, 'suspended', 'suspended');
  eq(rPaused.policy, 'denied', 'permission paused by the pause');
  mgr.resume(w.walletId);
  eq(mgr.getPaymentReadiness(w.walletId).ready, true, 'ready again after resume');

  mgr.revoke(w.walletId, { reason: 'test revoke' });
  const rRevoked = mgr.getPaymentReadiness(w.walletId);
  eq(rRevoked.ready, false, 'not ready while revoked');
  eq(rRevoked.missing.join(','), 'policy,suspension', 'missing');
  eq(rRevoked.suspension, 'revoked', 'revoked');
  eq(rRevoked.policy, 'denied', 'permission revoked by the revoke');
  eq(rRevoked.signingKey, 'stored', 'key kept for audit after revoke');
  eq(rRevoked.signingBinding, 'verified', 'binding still verified after revoke');
});

test('15. recovery_required status: missing suspension only', async () => {
  const { store, mgr } = managerWith();
  const w = await readyWallet(mgr);
  const rec = mgr.get(w.walletId)!;
  rec.status = 'recovery_required';
  store.save(rec, 'test_recovery_required', 'test');
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready in recovery_required');
  eq(r.missing.join(','), 'suspension', 'missing');
  eq(r.suspension, 'recovery_required', 'recovery required');
  eq(r.policy, 'allowed', 'permission untouched');
});

test('16. wrong network (mainnet wallet, mainnet permission): missing network only', async () => {
  const pm = permissionsWith([permissionRecord({ network: MAINNET_CAIP2 })]);
  const { mgr } = managerWith(new InMemoryWalletKeyStore(), { permissions: pm });
  const w = await provision(mgr, '1004', MAINNET_CAIP2, MAINNET_GENESIS_HASH);
  mgr.recordFunding(w.walletId, 1_000_000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', { credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY });
  mgr.recordRecoveryStatus(w.walletId, 'verified');
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready on mainnet');
  eq(r.missing.join(','), 'network', 'missing');
  eq(r.network, 'wrong_network', 'mainnet genesis is not testnet');
  eq(r.policy, 'allowed', 'mainnet permission granted');
  eq(r.sponsor, 'ready', 'sponsor wired');
});

test('17. unknown wallet: ready false, every record-dependent prerequisite missing, in order', async () => {
  const { mgr } = managerWith();
  const r = mgr.getPaymentReadiness('w_nope');
  eq(r.ready, false, 'not ready');
  eq(r.missing.join(','), 'account,agent_credential,recovery_credential,signing_key,signing_binding,funded,policy,suspension,network', 'missing in order');
  eq(r.accountAddress, null, 'no address');
  eq(r.agentCredential, 'not_deployed', 'no record → not deployed (pre-existing semantics)');
  eq(r.recoveryCredential, 'not_installed', 'no record → not installed (pre-existing semantics)');
  eq(r.signingKey, 'absent', 'no key');
  eq(r.signingBinding, 'mismatch', 'nothing to bind to');
  eq(r.signingBoundary, 'unknown', 'umbrella unknown');
  eq(r.funded, false, 'not funded');
  eq(r.sponsor, 'ready', 'sponsor probe still runs');
  eq(r.policy, 'unknown', 'no record to look up a policy for');
  eq(r.suspension, 'unknown', 'no record');
  eq(r.network, 'unknown', 'no record');
});

test('18. signing boundary partially down (keyState throws, has works): missing signing_binding + suspension', async () => {
  const inner = new InMemoryWalletKeyStore();
  const { mgr } = managerWith(new ThrowingKeyStateKeyStore(inner, new Error('boom')));
  const w = await provisionedWallet(mgr);
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready');
  eq(r.missing.join(','), 'signing_binding,suspension', 'missing');
  eq(r.signingKey, 'stored', 'has() still works');
  eq(r.signingBinding, 'unknown', 'keyState threw');
  eq(r.suspension, 'unknown', 'custody unreadable');
  eq(r.signingBoundary, 'unknown', 'umbrella: probe failed unexpectedly');
});

// ── B. credential index 25 ──────────────────────────────────────────────────
// An account at credential index 25 has no room for a recovery credential
// (the identity's next credential number would be 26, out of range), so it
// can never be payment-ready — structurally, not just by policy.

test('19. index 25 (step 1 deployed, recovery not installed): missing recovery_credential, never ready', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1_000_000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step1_deployed', { credentialIndex: 25, threshold: 1 });
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready');
  ok(r.missing.includes('recovery_credential'), 'recovery missing');
  eq(r.agentCredential, 'deployed', 'agent credential deployed');
  eq(r.recoveryCredential, 'not_installed', 'no recovery at 25');
});

test('20. index 25 with an inconsistent verified-recovery record: STILL not ready (structural rule wins)', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1_000_000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', { credentialIndex: 25, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY });
  mgr.recordRecoveryStatus(w.walletId, 'verified');
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready even with a verified recovery record');
  ok(r.missing.includes('recovery_credential'), 'recovery missing at 25');
  eq(r.agentCredential, 'deployed', 'agent credential deployed');
  eq(r.recoveryCredential, 'not_installed', 'structural: no recovery can exist at 25');
});

test('21. index 24 control: fully provisioned → ready (24 leaves room for recovery at 25)', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1_000_000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', { credentialIndex: 24, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY });
  mgr.recordRecoveryStatus(w.walletId, 'verified');
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, true, 'ready at 24');
  eq(r.missing.length, 0, 'nothing missing');
});

// ── C. pending rotation ─────────────────────────────────────────────────────
// The old key keeps signing during the pending window (rotate() doc), but
// readiness blocks new payments so none races the credential rotation.

test('22. pending rotation: not payment-ready; signDigest STILL works with the old key', async () => {
  const { mgr } = managerWith();
  const w = await readyWallet(mgr);
  const started = mgr.rotate(w.walletId);
  ok(started.ok, 'rotation begins');
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready while a rotation is pending');
  eq(r.missing.join(','), 'signing_binding', 'missing');
  eq(r.signingBinding, 'rotation_pending', 'rotation pending');
  eq(r.signingKey, 'stored', 'old key still stored');
  eq(r.signingBoundary, 'unknown', 'umbrella: evaluated, not bound');
  // The old key keeps signing during the pending window (the amount must
  // be valid — signDigest's permission gate rejects a zero amount).
  const signed = mgr.signDigest({
    walletId: w.walletId, agentId: '1004', ownerWalletAddress: SENDER, network: CAIP2,
    digest: new Uint8Array(32), params: { recipient: SENDER, amountMicroCcd: '1000' },
  });
  ok(signed.ok, 'old key still signs during the pending window');
});

test('23. pending rotation → confirmKeyRotation: ready again', async () => {
  const { mgr } = managerWith();
  const w = await readyWallet(mgr);
  mgr.rotate(w.walletId);
  eq(mgr.getPaymentReadiness(w.walletId).ready, false, 'not ready while pending');
  const confirmed = mgr.confirmKeyRotation(w.walletId);
  ok(confirmed.ok, 'rotation confirmed');
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, true, 'ready after confirm');
  eq(r.signingBinding, 'verified', 'binding verified to the new key');
});

test('24. pending rotation → cancelKeyRotation: ready again (old key still bound)', async () => {
  const { mgr } = managerWith();
  const w = await readyWallet(mgr);
  mgr.rotate(w.walletId);
  eq(mgr.getPaymentReadiness(w.walletId).ready, false, 'not ready while pending');
  const cancelled = mgr.cancelKeyRotation(w.walletId);
  ok(cancelled.ok, 'rotation cancelled');
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, true, 'ready after cancel');
  eq(r.signingBinding, 'verified', 'binding verified to the old key again');
});

test('25. pending rotation → confirmKeyRotationVerified with matching evidence: ready; wrong evidence refused', async () => {
  const { mgr } = managerWith();
  const w = await readyWallet(mgr);
  mgr.rotate(w.walletId);
  const pending = mgr.get(w.walletId)!.pendingSigningPublicKeyHex!;
  ok(pending.length > 0, 'pending key recorded');
  const wrong = mgr.confirmKeyRotationVerified(w.walletId, {
    accountAddress: SENDER, credentialIndex: 0, expectedPublicKeyHex: '00'.repeat(32), verified: true,
  });
  eq(wrong.ok, false, 'wrong evidence refused');
  eq(mgr.getPaymentReadiness(w.walletId).ready, false, 'still not ready after refused evidence');
  const good = mgr.confirmKeyRotationVerified(w.walletId, {
    accountAddress: SENDER, credentialIndex: 0, expectedPublicKeyHex: pending, verified: true,
  });
  ok(good.ok, 'matching evidence accepted');
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, true, 'ready after evidence-gated confirm');
  eq(r.signingBinding, 'verified', 'binding verified to the new key');
});

// ── D. the Workstream A join ────────────────────────────────────────────────
// getProvisioningState loads the wallet record + the provisioning attempt
// and calls deriveProvisioningState with the REAL readiness result.

test('26. join: confirmed + ready → payment_ready (manager, no provisioning store)', async () => {
  const { mgr } = managerWith();
  const w = await readyWallet(mgr);
  const state = mgr.getProvisioningState(w.walletId);
  eq(state.state, 'payment_ready', 'payment_ready');
  eq(state.accountAddress, SENDER, 'address is real in payment_ready');
});

test('27. join: confirmed + not-ready → confirmed, never payment_ready', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1_000_000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step1_deployed', { credentialIndex: 0, threshold: 1 });
  // Recovery not installed → not ready.
  const state = mgr.getProvisioningState(w.walletId);
  eq(state.state, 'confirmed', 'confirmed, not payment_ready');
  eq(state.accountAddress, SENDER, 'address is real in confirmed');
});

test('28. join: fresh wallet → not_started, no address', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  const state = mgr.getProvisioningState(w.walletId);
  eq(state.state, 'not_started', 'not_started');
  eq(state.accountAddress, null, 'no address before provisioning');
});

// ── Provisioning fixtures (mirror test/agent-provisioning.test.mts) ────────
// The step-1 builder runs with a canned unsigned CDI and the real SDK
// digest/address functions; the chain is never touched.
const PROV_NOW = 1_782_720_000; // fixed epoch seconds
const PROV_CRED_ID = 'aa'.repeat(48);
const PROV_EXPECTED_ADDRESS = AccountAddress.toBase58(getAccountAddress(PROV_CRED_ID));
const PROV_TX_HASH = 'aa'.repeat(32);
const provFakeIdentity = {
  identityProvider: { ipInfo: { ipIdentity: 0, ipDescription: 'test', ipVerifyKey: 'aa'.repeat(32) }, arsInfos: {} },
  identityObject: {},
  prfKey: '44'.repeat(32),
  idCredSecret: '55'.repeat(32),
  randomness: '66'.repeat(16),
};
const provFakeCryptoParams = {
  onChainCommitmentKey: 'aa'.repeat(48),
  bulletproofGenerators: 'bb'.repeat(10),
  genesisString: GENESIS,
};
const PROV_CANNED_CDI = {
  credentialPublicKeys: { keys: { 0: { schemeId: 'Ed25519', verifyKey: AGENT_KEY } }, threshold: 1 },
  credId: PROV_CRED_ID,
  ipIdentity: 0,
  revocationThreshold: 1,
  arData: {},
  policy: { validTo: '203001', createdAt: '202501', revealedAttributes: {} },
  proofs: {
    sig: 'bb'.repeat(64),
    commitments: 'cc'.repeat(64),
    challenge: 'dd'.repeat(32),
    proofIdCredPub: {},
    proofIpSig: 'ee'.repeat(64),
    proofRegId: 'ff'.repeat(64),
    credCounterLessThanMaxAccounts: 'ab'.repeat(32),
  },
};
function provStep1Input(over: Partial<AgentCredentialDeploymentInput> = {}): AgentCredentialDeploymentInput {
  return {
    identity: provFakeIdentity,
    cryptographicParameters: provFakeCryptoParams,
    agentPublicKeyHex: AGENT_KEY,
    recoveryPublicKeyHex: RECOVERY_KEY,
    credentialIndex: 0,
    expiryEpochSeconds: PROV_NOW + 3600,
    network: CAIP2,
    genesisHash: GENESIS,
    maxEnergyNRG: 1000n,
    now: () => PROV_NOW * 1000,
    ...over,
  };
}
function provCannedPayload(expiryEpochSeconds: number) {
  return {
    unsignedCdi: PROV_CANNED_CDI,
    randomness: 'aa'.repeat(32),
    expiry: TransactionExpiry.fromEpochSeconds(expiryEpochSeconds),
  };
}
function provPrepareArgs(walletId: string, nowSec = PROV_NOW): PrepareStep1Args {
  const buildInput = provStep1Input({ expiryEpochSeconds: nowSec + 3600, now: () => nowSec * 1000 });
  return {
    walletId,
    agentId: `agent_${walletId}`,
    ownerWalletAddress: SENDER,
    network: CAIP2,
    buildInput,
    buildDeps: { createPayload: () => provCannedPayload(buildInput.expiryEpochSeconds) },
    now: () => nowSec * 1000,
  };
}

test('29. join with a real provisioning store: prepared → submitted → confirmed (repair detail), then payment_ready', async () => {
  const pstore = new ProvisioningStore({ path: ':memory:' });
  const { mgr } = managerWith(new InMemoryWalletKeyStore(), { provisioningStore: pstore });
  const w = await provision(mgr, '1004');
  const prepared = prepareStep1Attempt(pstore, provPrepareArgs(w.walletId));
  ok(prepared.ok, 'prepare step 1');
  const statePrepared = mgr.getProvisioningState(w.walletId);
  eq(statePrepared.state, 'prepared', 'prepared (readiness is false — no account yet)');
  eq(statePrepared.accountAddress, null, 'expected address is not an account');

  const submitted = submitStep1Attempt(pstore, prepared.attempt!.attemptId, PROV_TX_HASH);
  ok(submitted.ok, 'submit step 1');
  const stateSubmitted = mgr.getProvisioningState(w.walletId);
  eq(stateSubmitted.state, 'submitted', 'submitted');
  eq(stateSubmitted.accountAddress, null, 'no address before confirmation');

  pstore.transition(submitted.attempt!.attemptId, 'confirmed', { detail: 'test confirm' });
  const stateConfirmed = mgr.getProvisioningState(w.walletId);
  eq(stateConfirmed.state, 'confirmed', 'confirmed');
  eq(stateConfirmed.accountAddress, PROV_EXPECTED_ADDRESS, 'attempt address is real in confirmed');
  ok(stateConfirmed.detail.includes('repair') || stateConfirmed.detail.includes('REPAIR'), 'repair detail (no wallet record with the address yet)');

  // Now record the account in the wallet store and finish provisioning.
  mgr.recordFunding(w.walletId, 1_000_000n, PROV_EXPECTED_ADDRESS);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', { credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY });
  mgr.recordRecoveryStatus(w.walletId, 'verified');
  const stateReady = mgr.getProvisioningState(w.walletId);
  eq(stateReady.state, 'payment_ready', 'payment_ready via the store-backed confirmed attempt + real readiness');
  eq(stateReady.accountAddress, PROV_EXPECTED_ADDRESS, 'address is real in payment_ready');
});

test('30. join (derive level): a true readiness result never promotes a prepared/submitted attempt', async () => {
  const pstore = new ProvisioningStore({ path: ':memory:' });
  const prepared = prepareStep1Attempt(pstore, provPrepareArgs('w-derive'));
  ok(prepared.ok, 'prepare step 1');
  // Even with a TRUE readiness result, a prepared attempt is NOT payment_ready.
  eq(deriveProvisioningState(null, prepared.attempt!, { ready: true }).state, 'prepared', 'prepared + ready → prepared');
  const submitted = submitStep1Attempt(pstore, prepared.attempt!.attemptId, PROV_TX_HASH);
  ok(submitted.ok, 'submit step 1');
  eq(deriveProvisioningState(null, submitted.attempt!, { ready: true }).state, 'submitted', 'submitted + ready → submitted');
  // And a confirmed attempt with a FALSE readiness result is NOT payment_ready.
  pstore.transition(submitted.attempt!.attemptId, 'confirmed', { detail: 'test confirm' });
  const confirmed = pstore.getAttempt(submitted.attempt!.attemptId)!;
  eq(deriveProvisioningState(null, confirmed, { ready: false }).state, 'confirmed', 'confirmed + not-ready → confirmed');
  eq(deriveProvisioningState(null, confirmed, { ready: true }).state, 'payment_ready', 'confirmed + ready → payment_ready');
});

// ── E. deploy-script credential-id wiring ───────────────────────────────────
// The recording paths need a live node to run, so these assertions are
// source-level: the six recordDeploymentStatus call sites must carry the
// credential ids the builders already produce.

test('31. deploy script: all six recordDeploymentStatus sites carry the credential ids', () => {
  const script = readFileSync(new URL('../scripts/deploy-agent-credential.mts', import.meta.url), 'utf8');
  const count = (needle: string) => script.split(needle).length - 1;
  eq(count('agentCredentialId: attempt.credentialId'), 2, 'step-1: --confirm-tx + resolveSubmittedStep1 carry attempt.credentialId');
  eq(count('agentCredentialId: confirmedAttempt.credentialId'), 1, 'step-1 repair: confirmed-attempt lookup');
  eq(count('agentCredentialId: confirmed.credentialId'), 1, 'step-1 already-confirmed repair');
  // Step 2 carries the recovery credential id on both paths, but the
  // already-verified repair prefers the ON-CHAIN parsed id (the
  // credential at account index 1, which the verifier just confirmed)
  // and falls back to the built CDI id — the built CDI id equals the
  // on-chain id only when the operator re-ran with the same identity
  // file as the original deployment. The finalization path carries the
  // built CDI id (the credential it just submitted).
  eq(count('recoveryCredentialId: r.unsignedCdi.credId'), 1, 'step-2 finalization: carries the built CDI id');
  eq(count('?.credId ?? r.unsignedCdi.credId'), 1, 'step-2 already-verified repair: prefers the on-chain parsed id, falls back to the built CDI id');
});

test('32. recordDeploymentStatus stores the credential ids (and the wallet stays ready)', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1_000_000n, SENDER);
  const ok1 = mgr.recordDeploymentStatus(w.walletId, 'step1_deployed', {
    credentialIndex: 0, threshold: 1, agentCredentialId: 'aa'.repeat(48),
  });
  ok(ok1.ok, 'step 1 recorded with the agent credential id');
  eq(mgr.get(w.walletId)!.agentCredentialId, 'aa'.repeat(48), 'agent credential id stored');
  const ok2 = mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', {
    credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY, recoveryCredentialId: 'bb'.repeat(48),
  });
  ok(ok2.ok, 'step 2 recorded with the recovery credential id');
  eq(mgr.get(w.walletId)!.recoveryCredentialId, 'bb'.repeat(48), 'recovery credential id stored');
  mgr.recordRecoveryStatus(w.walletId, 'verified');
  eq(mgr.getPaymentReadiness(w.walletId).ready, true, 'ids do not break readiness');
});

// ── F. wallet-control route forwards reason / authorizedBy ─────────────────

async function serveWith(manager: AgenticWalletManager) {
  const { signer, accountInfo } = makeTestKey();
  const pairing = new PairingStore({ now: () => 1_000_000_000_000 });
  const handler = createPairingHandler({
    store: pairing,
    session: new WalletSession(),
    getAccountInfo: async () => accountInfo,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
    walletManager: manager,
    config: { network: CAIP2, defaultAgentId: '1004', genesisHash: GENESIS },
  });
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    signer,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function postJson(port: number, path: string, body: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function signedControl(port: number, signer: ReturnType<typeof makeTestKey>['signer'], walletId: string, action: 'pause' | 'resume' | 'revoke', reason?: string) {
  const ch = await postJson(port, '/api/wallet/challenge', { ownerWalletAddress: SENDER, agentId: '1004' });
  eq(ch.status, 200, 'challenge issued');
  const signature = await signMessage(AccountAddress.fromBase58(SENDER), ch.body['message'] as string, signer as never);
  return postJson(port, '/api/wallet/control', {
    walletId,
    ownerWalletAddress: SENDER,
    action,
    challengeId: ch.body['challengeId'],
    signature,
    ...(reason ? { reason } : {}),
  });
}

test('33. wallet control: pause with a reason → 200, wallet paused, audit event names reason + authorizedBy; resume works without a reason', async () => {
  const { mgr } = managerWith();
  const w = await readyWallet(mgr);
  const { port, signer, close } = await serveWith(mgr);
  try {
    const paused = await signedControl(port, signer, w.walletId, 'pause', 'agent key compromised');
    eq(paused.status, 200, 'pause 200');
    eq(mgr.get(w.walletId)!.status, 'paused', 'wallet paused');
    const events = mgr.events(w.walletId);
    const pauseEvent = events.find((e) => e.event === 'wallet_paused');
    ok(pauseEvent, 'pause event recorded');
    ok(pauseEvent!.detail.includes('reason=agent key compromised'), 'reason in the audit detail');
    ok(pauseEvent!.detail.includes(`authorizedBy=${SENDER}`), 'authorizedBy in the audit detail');
    // The forwarded pause has the real effect: signing is blocked.
    const signed = mgr.signDigest({
      walletId: w.walletId, agentId: '1004', ownerWalletAddress: SENDER, network: CAIP2,
      digest: new Uint8Array(32), params: {},
    });
    eq(signed.ok, false, 'signing blocked while paused');
    eq((signed as { reason: string }).reason, 'wallet_paused', 'paused reason');

    const resumed = await signedControl(port, signer, w.walletId, 'resume');
    eq(resumed.status, 200, 'resume 200');
    eq(mgr.get(w.walletId)!.status, 'active', 'wallet active again');
    eq(mgr.getPaymentReadiness(w.walletId).ready, true, 'ready again after resume');
  } finally {
    await close();
  }
});

test('34. wallet control: revoke with a reason → 200, wallet revoked, audit event names reason + authorizedBy', async () => {
  const { mgr } = managerWith();
  const w = await readyWallet(mgr);
  const { port, signer, close } = await serveWith(mgr);
  try {
    const revoked = await signedControl(port, signer, w.walletId, 'revoke', 'owner revoked after compromise');
    eq(revoked.status, 200, 'revoke 200');
    eq(mgr.get(w.walletId)!.status, 'revoked', 'wallet revoked');
    const events = mgr.events(w.walletId);
    const revokeEvent = events.find((e) => e.event === 'wallet_revoked');
    ok(revokeEvent, 'revoke event recorded');
    ok(revokeEvent!.detail.includes('reason=owner revoked after compromise'), 'reason in the audit detail');
    ok(revokeEvent!.detail.includes(`authorizedBy=${SENDER}`), 'authorizedBy in the audit detail');
    eq(mgr.getPaymentReadiness(w.walletId).ready, false, 'not ready after revoke');
  } finally {
    await close();
  }
});

// ── runner ──────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (err) {
    failed++;
    console.log(`FAIL ${name}`);
    console.log(err instanceof Error ? err.stack : String(err));
  }
}
console.log(`\nagent-payment-readiness: ${passed}/${tests.length} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
