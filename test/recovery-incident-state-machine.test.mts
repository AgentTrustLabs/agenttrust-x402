/**
 * Recovery incident state machine tests.
 *
 * Proves the separation of the two incident lifecycles:
 *   - planned rotation applies only when the old key is still
 *     available, and the credential being rotated must sign;
 *   - a lost or compromised key enters containment, never planned
 *     rotation, with every stage gated on evidence of the previous
 *     stage's outcome.
 *
 * Mocks only: no browser, no node, no transaction. Wallets live in a
 * real SQLite database (':memory:'). No transaction is ever
 * constructed, signed, or broadcast by these tests, and no on-chain
 * account is created. Transaction hashes and digests in evidence are
 * synthetic 64-hex values standing in for chain-observed outcomes.
 *
 * Run: npx tsx test/recovery-incident-state-machine.test.mts
 */

import { eq, ok } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import {
  RecoveryIncidentStore,
  deriveIncidentState,
  nextIncidentSteps,
  type RecoveryIncidentStepName,
} from '../src/pairing/recoveryModel.js';
import { buildCredentialKeyRotation } from '../src/pairing/agentCredentialDeployment.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const SENDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const ACCOUNT = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const NOW_SEC = 1_800_000_000;
const NOW_MS = NOW_SEC * 1000;

// Synthetic 64-hex digests / transaction hashes standing in for
// chain-observed outcomes (never real transactions).
const DIGEST_A = 'aa'.repeat(32);
const DIGEST_B = 'bb'.repeat(32);
const HASH_A = '11'.repeat(32);
const HASH_B = '22'.repeat(32);
const HASH_C = '33'.repeat(32);
const CRED_ID_0 = 'ab'.repeat(48);
const CRED_ID_1 = 'cd'.repeat(48);
const KEY_CURRENT = '01'.repeat(32);
const KEY_RECOVERY = '02'.repeat(32);
const KEY_NEW = '03'.repeat(32);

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
  return { signer, accountInfo: makeFakeAccountInfo({ address: SENDER, verifyKey: rawPub }) };
}

function pairedStore() {
  return new PairingStore({ now: () => 1_000_000_000_000 });
}

async function seedPairing(store: PairingStore, walletAddress: string, agentId: string) {
  const c = store.issueChallenge(agentId, CAIP2);
  const { signer, accountInfo } = makeTestKey();
  const sig = await signMessage(AccountAddress.fromBase58(walletAddress), c.message, signer as never);
  const r = await store.verifyAndPair({
    agentId, walletAddress, challengeId: c.id, signature: sig, accountInfo: accountInfo as never,
    network: CAIP2, verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
  });
  return r.ok;
}

async function provision(manager: AgenticWalletManager, opts: { owner?: string; agent?: string; network?: string } = {}) {
  const owner = opts.owner ?? SENDER;
  const agent = opts.agent ?? 'agent-1';
  const network = opts.network ?? CAIP2;
  const key = makeTestKey();
  const challenge = createWalletChallenge({ ownerWalletAddress: owner, agentId: agent, network, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(owner), challenge.message, key.signer as never);
  return manager.provision({
    ownerWalletAddress: owner, agentId: agent, network, genesisHash: GENESIS, pairingId: 'pairing-1',
    challenge, signature, accountInfo: key.accountInfo as never,
  });
}

function managerWith(pairing?: PairingStore) {
  const store = new WalletStore({ path: ':memory:' });
  const keyStore = new InMemoryWalletKeyStore();
  const mgr = new AgenticWalletManager({ store, keyStore, pairingStore: pairing, permissions: new PermissionManager({ now: () => 1_000_000_000_000 }), now: () => 1_000_000_000_000 });
  return { store, keyStore, mgr };
}

/** A funded wallet with an on-chain account address, ready for incident tests. */
async function setupFundedWallet(agent = 'agent-1') {
  const pairing = pairedStore();
  await seedPairing(pairing, SENDER, agent);
  const { mgr } = managerWith(pairing);
  const r = await provision(mgr, { agent });
  eq(r.ok, true, 'provisioned');
  const walletId = (r as any).wallet.walletId as string;
  const funded = mgr.recordFunding(walletId, 1_000_000n, ACCOUNT);
  eq(funded.ok, true, 'funded with account address');
  eq(mgr.get(walletId)?.status, 'active', 'active once funded');
  return { mgr, walletId };
}

/** Record a step, failing the test unless it is accepted. */
function mustStep(mgr: AgenticWalletManager, walletId: string, step: RecoveryIncidentStepName, evidence?: Record<string, string>) {
  const r = mgr.recordIncidentStep(walletId, step, evidence ? { evidence } : {});
  eq(r.ok, true, `step ${step} recorded${r.ok ? '' : ` — ${(r as { reason: string }).reason}`}`);
  return r;
}

/** The reason a refused step reports. */
function reasonOf(r: { ok: boolean; reason?: string }): string {
  eq(r.ok, false, 'expected refusal');
  return (r as { reason: string }).reason;
}

function rotationInput(over: Record<string, unknown> = {}) {
  return {
    accountAddress: ACCOUNT,
    agentCredentialId: CRED_ID_0,
    agentCredentialIndex: 0,
    newAgentPublicKeyHex: KEY_NEW,
    currentAgentPublicKeyHex: KEY_CURRENT,
    recoveryPublicKeyHex: KEY_RECOVERY,
    chain: { nonce: 11n, expiryEpochSeconds: NOW_SEC + 600, currentNumberOfCredentials: 2n },
    network: CAIP2,
    genesisHash: GENESIS,
    now: () => NOW_MS,
    ...over,
  };
}

/** Drive a containment incident to `containment_verified`. */
async function containedToVerified(agent = 'agent-1') {
  const { mgr, walletId } = await setupFundedWallet(agent);
  const begun = mgr.beginCompromiseIncident(walletId, { reason: 'key compromised', authorizedBy: SENDER });
  eq(begun.ok, true, 'incident begun');
  mustStep(mgr, walletId, 'drain_begun', { signDigestHex: DIGEST_A });
  mustStep(mgr, walletId, 'drain_submitted', { txHash: HASH_A });
  mustStep(mgr, walletId, 'drain_finalized', { txHash: HASH_A, outcome: 'success' });
  mustStep(mgr, walletId, 'drain_verified', { verified: 'true', accountAddress: ACCOUNT, balanceMicroCcd: '0', txHash: HASH_A });
  mustStep(mgr, walletId, 'containment_begun', { signDigestHex: DIGEST_B });
  mustStep(mgr, walletId, 'containment_submitted', { txHash: HASH_C });
  mustStep(mgr, walletId, 'containment_finalized', { txHash: HASH_C, outcome: 'success' });
  mustStep(mgr, walletId, 'containment_verified', { verified: 'true', accountAddress: ACCOUNT, threshold: '2', credentialCount: '3', txHash: HASH_C });
  return { mgr, walletId };
}

// ── 1. rotation builder: the holder rule ────────────────────────────────────

test('01. rotation of credential 0 names credential 0 as the signer', () => {
  const r = buildCredentialKeyRotation(rotationInput());
  eq(r.ok, true, 'build succeeds');
  if (!r.ok) return;
  eq(r.build.operation, 'rotate_credential_keys', 'operation');
  eq(r.build.signingCredentialIndex, 0, 'the credential being rotated signs');
  eq(r.build.rotatedCredential.index, 0, 'rotated index');
  eq(r.build.signDigestHex.length, 64, 'digest is 64 hex');
});

test('02. rotation refuses a new key equal to the recovery key', () => {
  const r = buildCredentialKeyRotation(rotationInput({ newAgentPublicKeyHex: KEY_RECOVERY }));
  eq(r.ok, false, 'refused');
  eq((r as { reason: string }).reason, 'new_key_equals_recovery_key', 'reason');
});

test('03. rotation refuses a new key equal to the current key', () => {
  const r = buildCredentialKeyRotation(rotationInput({ newAgentPublicKeyHex: KEY_CURRENT }));
  eq(r.ok, false, 'refused');
  eq((r as { reason: string }).reason, 'new_key_equals_current_key', 'reason');
});

test('04. rotation of credential 1 names credential 1 as the signer (symmetric holder rule)', () => {
  const r = buildCredentialKeyRotation(rotationInput({
    agentCredentialId: CRED_ID_1,
    agentCredentialIndex: 1,
  }));
  eq(r.ok, true, 'build succeeds');
  if (!r.ok) return;
  eq(r.build.signingCredentialIndex, 1, 'the credential being rotated signs, not the other credential');
  eq(r.build.rotatedCredential.index, 1, 'rotated index');
});

// ── 2. kind separation + planned rotation ───────────────────────────────────

test('05. a compromise incident is a containment incident: paused, never resumable', async () => {
  const { mgr, walletId } = await setupFundedWallet('agent-1');
  const begun = mgr.beginCompromiseIncident(walletId, { reason: 'key compromised', authorizedBy: SENDER });
  eq(begun.ok, true, 'incident begun');
  if (!begun.ok) return;
  eq(begun.incident.kind, 'containment', 'kind is containment');
  eq(begun.incident.steps[0]?.step, 'paused', 'first step is paused');
  const { state } = mgr.getCompromiseIncident(walletId);
  eq(state?.canResume, false, 'containment never allows resume');
  eq(state?.nextSteps.join(','), 'drain_begun', 'only the drain may follow');
  eq(reasonOf(mgr.resume(walletId)), 'incident_open', 'resume refused while open');
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'rotation_begun')), 'incident_step_out_of_order', 'rotation steps are not valid in containment');
});

test('06. planned rotation completes: rotate, confirm with evidence, resume', async () => {
  const { mgr, walletId } = await setupFundedWallet('agent-1');
  const rotated = mgr.rotate(walletId);
  eq(rotated.ok, true, 'rotate begun');
  if (!rotated.ok) return;
  const pendingKey = (rotated as { publicKeyHex: string }).publicKeyHex;
  const currentKey = mgr.get(walletId)?.signingPublicKeyHex ?? '';
  const build = buildCredentialKeyRotation({
    accountAddress: ACCOUNT,
    agentCredentialId: CRED_ID_0,
    agentCredentialIndex: 0,
    newAgentPublicKeyHex: pendingKey,
    currentAgentPublicKeyHex: currentKey,
    recoveryPublicKeyHex: KEY_RECOVERY,
    chain: { nonce: 11n, expiryEpochSeconds: NOW_SEC + 600, currentNumberOfCredentials: 2n },
    network: CAIP2,
    genesisHash: GENESIS,
    now: () => NOW_MS,
  });
  eq(build.ok, true, 'rotation build succeeds');
  if (!build.ok) return;
  eq(build.build.signingCredentialIndex, 0, 'the old agent key signs the rotation');
  const begun = mgr.beginRecoveryIncident(walletId, { reason: 'planned rotation', authorizedBy: SENDER, kind: 'planned_rotation' });
  eq(begun.ok, true, 'incident begun');
  if (!begun.ok) return;
  eq(begun.incident.kind, 'planned_rotation', 'kind is planned rotation');
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'drain_begun')), 'incident_step_out_of_order', 'containment steps are not valid in planned rotation');
  mustStep(mgr, walletId, 'rotation_begun');
  mustStep(mgr, walletId, 'rotation_built', { signDigestHex: build.build.signDigestHex });
  mustStep(mgr, walletId, 'rotation_submitted', { txHash: HASH_A });
  mustStep(mgr, walletId, 'rotation_finalized', { txHash: HASH_A });
  mustStep(mgr, walletId, 'rotation_verified', { verified: 'true', accountAddress: ACCOUNT, credentialIndex: '0', expectedPublicKeyHex: pendingKey });
  const confirmed = mgr.confirmKeyRotationVerified(walletId, { accountAddress: ACCOUNT, credentialIndex: 0, expectedPublicKeyHex: pendingKey, verified: true });
  eq(confirmed.ok, true, 'rotation confirmed with chain evidence');
  eq(mgr.get(walletId)?.signingPublicKeyHex.toLowerCase(), pendingKey.toLowerCase(), 'pending key promoted');
  eq(mgr.get(walletId)?.pendingSigningPublicKeyHex, null, 'no pending key remains');
  mustStep(mgr, walletId, 'rotation_confirmed', { expectedPublicKeyHex: pendingKey });
  eq(mgr.getCompromiseIncident(walletId).state?.canResume, true, 'resumption allowed once confirmed');
  eq(mgr.resume(walletId).ok, true, 'resume succeeds');
  mustStep(mgr, walletId, 'resumed');
  const { incident, state } = mgr.getCompromiseIncident(walletId);
  eq(incident?.status, 'resolved', 'incident resolved');
  eq(state?.canResume, true, 'can resume once resolved');
  eq(mgr.get(walletId)?.accountAddress, ACCOUNT, 'same account address after rotation');
});

test('07. planned rotation may be abandoned from paused; rotation evidence is enforced', async () => {
  const { mgr, walletId } = await setupFundedWallet('agent-1');
  const begun = mgr.beginRecoveryIncident(walletId, { reason: 'planned rotation', authorizedBy: SENDER, kind: 'planned_rotation' });
  eq(begun.ok, true, 'incident begun');
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'rotation_built')), 'incident_step_out_of_order', 'skipped step refused');
  mustStep(mgr, walletId, 'abandoned');
  eq(mgr.getCompromiseIncident(walletId).incident?.status, 'abandoned', 'incident abandoned');
});

// ── 3. containment happy path ───────────────────────────────────────────────

test('08. containment completes: drain, contain, revoke, abandon, re-provision', async () => {
  const { mgr, walletId } = await containedToVerified('agent-1');
  const { state } = mgr.getCompromiseIncident(walletId);
  eq(state?.currentStep, 'containment_verified', 'at containment_verified');
  eq(state?.canResume, false, 'containment never allows resume');
  eq(state?.nextSteps.join(','), 'abandoned', 'only abandonment follows');
  eq(reasonOf(mgr.resume(walletId)), 'incident_open', 'resume refused while open');
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'abandoned')), 'wallet_not_revoked', 'abandoned refused while wallet live');
  eq(mgr.revoke(walletId, { reason: 'key compromised', authorizedBy: SENDER }).ok, true, 'revoked');
  mustStep(mgr, walletId, 'abandoned');
  const after = mgr.getCompromiseIncident(walletId);
  eq(after.incident?.status, 'abandoned', 'incident abandoned');
  eq(after.state?.canResume, false, 'still never resumable');
  eq(reasonOf(mgr.resume(walletId)), 'wallet_revoked', 'old wallet never resumes');
  const oldKey = mgr.get(walletId)?.signingPublicKeyHex;
  const r = await provision(mgr, { agent: 'agent-1' });
  eq(r.ok, true, 're-provisioned');
  eq((r as { created: boolean }).created, true, 'a new wallet was created');
  const w = (r as any).wallet;
  ok(w.signingPublicKeyHex !== oldKey, 'fresh keypair');
  eq(w.accountAddress, null, 'no account on the new wallet');
  eq(w.status, 'awaiting_funding', 'awaiting funding');
  eq(w.pendingSigningPublicKeyHex, null, 'no pending rotation carried over');
});

// ── 4. containment evidence: no false success ───────────────────────────────

test('09. drain finalization requires the submitted hash and a success outcome', async () => {
  const { mgr, walletId } = await setupFundedWallet('agent-1');
  eq(mgr.beginCompromiseIncident(walletId, { reason: 'key compromised', authorizedBy: SENDER }).ok, true, 'incident begun');
  mustStep(mgr, walletId, 'drain_begun', { signDigestHex: DIGEST_A });
  mustStep(mgr, walletId, 'drain_submitted', { txHash: HASH_A });
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'drain_finalized', { evidence: { txHash: HASH_B, outcome: 'success' } })), 'evidence_invalid', 'a different hash cannot finalize the submitted drain');
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'drain_finalized', { evidence: { txHash: HASH_A, outcome: 'failed' } })), 'drain_not_finalized', 'a failed outcome is not a finalization');
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'drain_finalized', { evidence: { txHash: HASH_A, outcome: 'unknown_outcome' } })), 'drain_not_finalized', 'an unknown outcome is not a finalization');
  mustStep(mgr, walletId, 'drain_finalized', { txHash: HASH_A, outcome: 'success' });
});

test('10. drain verification requires a zero balance and the finalized hash', async () => {
  const { mgr, walletId } = await setupFundedWallet('agent-1');
  eq(mgr.beginCompromiseIncident(walletId, { reason: 'key compromised', authorizedBy: SENDER }).ok, true, 'incident begun');
  mustStep(mgr, walletId, 'drain_begun', { signDigestHex: DIGEST_A });
  mustStep(mgr, walletId, 'drain_submitted', { txHash: HASH_A });
  mustStep(mgr, walletId, 'drain_finalized', { txHash: HASH_A, outcome: 'success' });
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'drain_verified', { evidence: { verified: 'true', accountAddress: ACCOUNT, balanceMicroCcd: '1', txHash: HASH_A } })), 'drain_not_verified', 'a non-zero balance is not a verified drain');
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'drain_verified', { evidence: { verified: 'false', accountAddress: ACCOUNT, balanceMicroCcd: '0', txHash: HASH_A } })), 'drain_not_verified', 'an unverified outcome is not a verified drain');
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'drain_verified', { evidence: { verified: 'true', accountAddress: ACCOUNT, balanceMicroCcd: '0', txHash: HASH_B } })), 'evidence_invalid', 'verification must name the finalized drain');
  mustStep(mgr, walletId, 'drain_verified', { verified: 'true', accountAddress: ACCOUNT, balanceMicroCcd: '0', txHash: HASH_A });
});

// ── 5. failure, retry, idempotency ──────────────────────────────────────────

test('11. a failed drain returns to the stage start; retry needs a fresh build', async () => {
  const { mgr, walletId } = await setupFundedWallet('agent-1');
  eq(mgr.beginCompromiseIncident(walletId, { reason: 'key compromised', authorizedBy: SENDER }).ok, true, 'incident begun');
  mustStep(mgr, walletId, 'drain_begun', { signDigestHex: DIGEST_A });
  mustStep(mgr, walletId, 'drain_submitted', { txHash: HASH_A });
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'drain_failed', { evidence: { txHash: HASH_B, reason: 'timeout' } })), 'evidence_invalid', 'failure must name the submitted transaction');
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'drain_failed', { evidence: { txHash: HASH_A } })), 'evidence_invalid', 'failure needs a reason');
  mustStep(mgr, walletId, 'drain_failed', { txHash: HASH_A, reason: 'timeout' });
  eq(mgr.getCompromiseIncident(walletId).state?.currentStep, 'drain_failed', 'at drain_failed');
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'drain_submitted')), 'incident_step_out_of_order', 'no resubmission without a fresh build');
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'abandoned')), 'incident_step_out_of_order', 'a failed drain does not abandon the account');
  mustStep(mgr, walletId, 'drain_begun', { signDigestHex: DIGEST_B });
  mustStep(mgr, walletId, 'drain_submitted', { txHash: HASH_B });
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'drain_finalized', { evidence: { txHash: HASH_A, outcome: 'success' } })), 'evidence_invalid', 'the old hash cannot finalize the retry');
  mustStep(mgr, walletId, 'drain_finalized', { txHash: HASH_B, outcome: 'success' });
});

test('12. a failed credential update does not abandon the account; retry works', async () => {
  const { mgr, walletId } = await setupFundedWallet('agent-1');
  eq(mgr.beginCompromiseIncident(walletId, { reason: 'key compromised', authorizedBy: SENDER }).ok, true, 'incident begun');
  mustStep(mgr, walletId, 'drain_begun', { signDigestHex: DIGEST_A });
  mustStep(mgr, walletId, 'drain_submitted', { txHash: HASH_A });
  mustStep(mgr, walletId, 'drain_finalized', { txHash: HASH_A, outcome: 'success' });
  mustStep(mgr, walletId, 'drain_verified', { verified: 'true', accountAddress: ACCOUNT, balanceMicroCcd: '0', txHash: HASH_A });
  mustStep(mgr, walletId, 'containment_begun', { signDigestHex: DIGEST_B });
  mustStep(mgr, walletId, 'containment_submitted', { txHash: HASH_C });
  mustStep(mgr, walletId, 'containment_failed', { txHash: HASH_C, reason: 'rejected' });
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'abandoned')), 'incident_step_out_of_order', 'a failed credential update does not abandon the account');
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'containment_verified')), 'incident_step_out_of_order', 'no verification without a fresh containment');
  mustStep(mgr, walletId, 'containment_begun', { signDigestHex: DIGEST_A });
  mustStep(mgr, walletId, 'containment_submitted', { txHash: HASH_B });
  mustStep(mgr, walletId, 'containment_finalized', { txHash: HASH_B, outcome: 'success' });
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'containment_verified', { evidence: { verified: 'true', accountAddress: ACCOUNT, threshold: '1', credentialCount: '3', txHash: HASH_B } })), 'containment_not_verified', 'a threshold that was not raised is not a verified containment');
  mustStep(mgr, walletId, 'containment_verified', { verified: 'true', accountAddress: ACCOUNT, threshold: '2', credentialCount: '3', txHash: HASH_B });
});

// ── 6. abandonment + re-provision gating ────────────────────────────────────

test('13. abandonment is refused before containment is verified', async () => {
  const { mgr, walletId } = await setupFundedWallet('agent-1');
  eq(mgr.beginCompromiseIncident(walletId, { reason: 'key compromised', authorizedBy: SENDER }).ok, true, 'incident begun');
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'abandoned')), 'incident_step_out_of_order', 'no abandon from paused');
  mustStep(mgr, walletId, 'drain_begun', { signDigestHex: DIGEST_A });
  mustStep(mgr, walletId, 'drain_submitted', { txHash: HASH_A });
  mustStep(mgr, walletId, 'drain_finalized', { txHash: HASH_A, outcome: 'success' });
  mustStep(mgr, walletId, 'drain_verified', { verified: 'true', accountAddress: ACCOUNT, balanceMicroCcd: '0', txHash: HASH_A });
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'abandoned')), 'incident_step_out_of_order', 'no abandon from drain_verified');
});

test('14. re-provision is refused while the incident is open', async () => {
  const { mgr, walletId } = await containedToVerified('agent-1');
  eq(mgr.revoke(walletId, { reason: 'key compromised', authorizedBy: SENDER }).ok, true, 'revoked');
  const r = await provision(mgr, { agent: 'agent-1' });
  eq(r.ok, false, 're-provision refused while incident open');
  eq((r as { reason: string }).reason, 'incident_open', 'reason');
  mustStep(mgr, walletId, 'abandoned');
  const r2 = await provision(mgr, { agent: 'agent-1' });
  eq(r2.ok, true, 're-provision allowed after abandonment');
});

test('15. unrecoverable: a verified determination closes the incident when containment cannot complete', async () => {
  const { mgr, walletId } = await setupFundedWallet('agent-1');
  eq(mgr.beginCompromiseIncident(walletId, { reason: 'key compromised', authorizedBy: SENDER }).ok, true, 'incident begun');
  mustStep(mgr, walletId, 'drain_begun', { signDigestHex: DIGEST_A });
  mustStep(mgr, walletId, 'drain_submitted', { txHash: HASH_A });
  mustStep(mgr, walletId, 'drain_failed', { txHash: HASH_A, reason: 'rejected' });
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'unrecoverable', { evidence: { verified: 'true', accountAddress: ACCOUNT, recoveryCredentialPresent: 'true' } })), 'evidence_invalid', 'unrecoverable refused while the recovery credential is present');
  mustStep(mgr, walletId, 'unrecoverable', { verified: 'true', accountAddress: ACCOUNT, recoveryCredentialPresent: 'false' });
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'abandoned')), 'wallet_not_revoked', 'abandoned refused while wallet live');
  eq(mgr.revoke(walletId, { reason: 'key compromised', authorizedBy: SENDER }).ok, true, 'revoked');
  mustStep(mgr, walletId, 'abandoned');
  eq(mgr.getCompromiseIncident(walletId).incident?.status, 'abandoned', 'incident abandoned');
  const r = await provision(mgr, { agent: 'agent-1' });
  eq(r.ok, true, 're-provision allowed after unrecoverable abandonment');
});

// ── 7. illegal transitions + holder rule at the manager ─────────────────────

test('16. skipped and repeated steps are refused', async () => {
  const { mgr, walletId } = await setupFundedWallet('agent-1');
  eq(mgr.beginCompromiseIncident(walletId, { reason: 'key compromised', authorizedBy: SENDER }).ok, true, 'incident begun');
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'drain_submitted')), 'incident_step_out_of_order', 'skipped step refused');
  mustStep(mgr, walletId, 'drain_begun', { signDigestHex: DIGEST_A });
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'drain_begun', { evidence: { signDigestHex: DIGEST_B } })), 'incident_step_out_of_order', 'repeated step refused');
  eq(reasonOf(mgr.recordIncidentStep(walletId, 'resumed')), 'incident_step_out_of_order', 'resumed is never valid in containment');
});

test('17. rotation confirmation refuses evidence naming another credential index', async () => {
  const { mgr, walletId } = await setupFundedWallet('agent-1');
  const rotated = mgr.rotate(walletId);
  eq(rotated.ok, true, 'rotate begun');
  if (!rotated.ok) return;
  const pendingKey = (rotated as { publicKeyHex: string }).publicKeyHex;
  const refused = mgr.confirmKeyRotationVerified(walletId, { accountAddress: ACCOUNT, credentialIndex: 1, expectedPublicKeyHex: pendingKey, verified: true });
  eq(refused.ok, false, 'refused');
  eq((refused as { reason: string }).reason, 'credential_index_mismatch', 'reason');
  ok(mgr.get(walletId)?.pendingSigningPublicKeyHex !== null, 'pending key is not promoted by a refused confirmation');
});

// ── 8. store: kind-aware transitions + legacy incidents ─────────────────────

test('18. transition tables are kind-aware; legacy incidents read as planned rotation', () => {
  eq(nextIncidentSteps('planned_rotation', 'paused').join(','), 'rotation_begun,abandoned', 'planned from paused');
  eq(nextIncidentSteps('containment', 'paused').join(','), 'drain_begun', 'containment from paused');
  eq(nextIncidentSteps('containment', 'drain_submitted').join(','), 'drain_finalized,drain_failed', 'containment failure branch');
  eq(nextIncidentSteps('containment', 'containment_verified').join(','), 'abandoned', 'containment terminal step');
  eq(nextIncidentSteps('planned_rotation', 'drain_begun').join(','), '', 'containment steps are never valid in planned rotation');
  eq(nextIncidentSteps('containment', 'rotation_begun').join(','), '', 'rotation steps are never valid in containment');
  const store = new RecoveryIncidentStore({ memory: true });
  const incident = store.create({
    kind: 'containment', walletId: 'w_test', agentId: 'agent-1',
    ownerWalletAddress: SENDER, reason: 'key compromised', authorizedBy: SENDER, atSec: 1_000_000_000,
  });
  eq(incident.kind, 'containment', 'kind recorded');
  eq(deriveIncidentState(incident).canResume, false, 'containment never allows resume');
  eq(deriveIncidentState(incident).nextSteps.join(','), 'drain_begun', 'containment next steps');
  // An incident recorded before the kind field existed reads back as planned rotation.
  const dir = mkdtempSync(join(tmpdir(), 'rsm-legacy-'));
  try {
    const filePath = join(dir, 'recovery-incidents.jsonl');
    const legacy = {
      kind: 'incident_created',
      incident: {
        id: 'legacy1', walletId: 'w_legacy', agentId: 'agent-1',
        ownerWalletAddress: SENDER, reason: 'legacy', authorizedBy: SENDER,
        createdAtSec: 1_000_000_000, status: 'open',
        steps: [{ step: 'paused', atSec: 1_000_000_000, actor: SENDER }],
      },
    };
    writeFileSync(filePath, JSON.stringify(legacy) + '\n');
    const fileStore = new RecoveryIncidentStore({ filePath });
    const readBack = fileStore.get('legacy1');
    if (!readBack) throw new Error('legacy incident missing');
    eq(readBack.kind, 'planned_rotation', 'old-format incident defaults to planned rotation');
    eq(deriveIncidentState(readBack).nextSteps.join(','), 'rotation_begun,abandoned', 'legacy incident follows rotation steps');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
console.log(`\nrecovery-incident-state-machine: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
