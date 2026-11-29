/**
 * Agent recovery security (Workstream A — Recovery Security sprint).
 *
 * Covers the VERIFIED Concordium protocol finding and its consequences:
 *   - the pinned web-sdk v12 authorizes an agent-credential-only
 *     signature for EVERY transaction type at threshold 1 — including an
 *     UpdateCredentials that removes the owner recovery credential and
 *     an UpdateCredentialKeys that rotates the recovery credential's
 *     keys (the race, proven by executing the SDK's own
 *     `verifyAccountSignature`);
 *   - the same single-credential signature authorizes NOTHING at
 *     threshold 2 (autonomy dies with any threshold above 1);
 *   - the recovery credential alone CAN rotate a compromised agent
 *     credential (owner recovery works — by winning the race);
 *   - the model comparison table (`recoveryModel.ts`): no implemented
 *     model claims to prevent the agent from removing recovery while
 *     preserving autonomous payments;
 *   - the readiness `recoveryGuarantee` field (best-effort, never
 *     'guaranteed') and its fail-closed derivation;
 *   - the auditable compromise incident procedure: owner-authorized
 *     pause first, step-order enforcement, evidence-gated promotion,
 *     resume blocked while an incident is open, durable file store
 *     surviving a restart, abandon path;
 *   - the website distinguishes off-chain suspension from on-chain
 *     recovery (verbatim extraction from `web/prototype-v5-6.html`).
 *
 * Offline. No broadcast, no funding, no settlement. The only "signing"
 * is with in-test fixture keypairs (Ed25519, generated per run, never
 * stored) and with the manager's in-memory key store. No production
 * private key is generated or stored anywhere.
 */

import { eq, ok, notOk } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign, verify as edVerify, createPublicKey } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AccountAddress,
  AccountTransactionType,
  CcdAmount,
  CredentialRegistrationId,
  SequenceNumber,
  TransactionExpiry,
  getAccountTransactionSignDigest,
  signTransaction,
  verifyAccountSignature,
  signMessage,
} from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { InMemoryWalletKeyStore, type WalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import {
  buildCredentialKeyRotation,
  verifyCredentialKey,
} from '../src/pairing/agentCredentialDeployment.js';
import {
  RECOVERY_LIMITATION_STATEMENT,
  RECOVERY_MODELS,
  SELECTED_RECOVERY_MODEL,
  RecoveryIncidentStore,
  recoveryGuaranteeFor,
  type RecoveryIncidentStepName,
} from '../src/pairing/recoveryModel.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const SENDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const PAY_TO = '4MyVHYbRkAU6fqQsoSDzni6mrVz1KEvhDJoMVmDmrCgPBD8b7S';
const AGENT_CRED_ID = 'aa'.repeat(48);
const RECOVERY_CRED_ID = 'bb'.repeat(48);
const TX_HASH = 'dd'.repeat(32);
const NOW = 1_782_720_000;
const DIGEST = new Uint8Array(Buffer.from('ab'.repeat(32), 'hex'));

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// ── fixtures ────────────────────────────────────────────────────────────────

/** Fresh Ed25519 fixture keypair (per run, never stored). */
function makeFixtureKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  return { publicKeyHex: rawPub.toString('hex'), privateKey, publicKey };
}

/** Verify an Ed25519 signature against a raw 32-byte public key (64 hex). */
function verifyAgainst(publicKeyHex: string, data: Uint8Array, signatureHex: string): boolean {
  const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(publicKeyHex, 'hex')]);
  const pub = createPublicKey({ key: der, format: 'der', type: 'spki' });
  return edVerify(null, Buffer.from(data), pub, Buffer.from(signatureHex, 'hex'));
}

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

/** Manager over an in-memory store. No pairing store: provisioning skips the pairing check. */
function managerWith(keyStore: WalletKeyStore = new InMemoryWalletKeyStore(), incidentStore?: RecoveryIncidentStore) {
  const store = new WalletStore({ path: ':memory:' });
  const mgr = new AgenticWalletManager({ store, keyStore, incidentStore, now: () => 1_000_000_000_000 });
  return { store, mgr, keyStore };
}

async function provision(mgr: AgenticWalletManager, agent = '1004') {
  const { signer, accountInfo } = makeTestKey();
  const challenge = createWalletChallenge({ ownerWalletAddress: SENDER, agentId: agent, network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(SENDER), challenge.message, signer as never);
  const r = await mgr.provision({
    ownerWalletAddress: SENDER, agentId: agent, network: CAIP2, genesisHash: GENESIS, pairingId: 'p1',
    challenge, signature, accountInfo: accountInfo as never,
  });
  if (!r.ok) throw new Error(`provision failed: ${(r as { reason: string }).reason}`);
  return r.wallet;
}

/** Wallet with a confirmed account, step-2 deployment, verified recovery credential, threshold 1. */
async function provisionedWallet(mgr: AgenticWalletManager, recoveryKeyHex: string, threshold = 1) {
  const w = await provision(mgr);
  const funded = mgr.recordFunding(w.walletId, 1_000_000n, SENDER);
  ok(funded.ok, 'funding recorded with account address');
  const deployed = mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', {
    credentialIndex: 0, threshold, recoveryPublicKeyHex: recoveryKeyHex,
    agentCredentialId: AGENT_CRED_ID, recoveryCredentialId: RECOVERY_CRED_ID,
  });
  ok(deployed.ok, 'deployment recorded');
  const recovered = mgr.recordRecoveryStatus(w.walletId, 'verified');
  ok(recovered.ok, 'recovery verified');
  return mgr.get(w.walletId)!;
}

/** Stub AccountInfo credential entry in the web-sdk v12 shape. */
function credEntry(verifyKeyHex: string | null, opts: { omitKeys?: boolean; keys?: Record<number, string | null> } = {}) {
  if (opts.omitKeys) return { v: 0, value: { type: 'normal', contents: {} } };
  const keys = opts.keys ?? { 0: verifyKeyHex };
  const mapped: Record<number, unknown> = {};
  for (const [i, k] of Object.entries(keys)) {
    mapped[Number(i)] = k === null ? null : { verifyKey: k, schemeId: 'Ed25519' };
  }
  return { v: 0, value: { type: 'normal', contents: { credentialPublicKeys: { keys: mapped, threshold: 1 } } } };
}

function stubInfo(address: string, threshold: number, creds: Record<number, unknown>): unknown {
  return { accountAddress: address, accountThreshold: threshold, accountCredentials: creds };
}

// ── A. Protocol authorization semantics (SDK execution) ─────────────────────

const agentKey = makeFixtureKeypair();
const recoveryKey = makeFixtureKeypair();
const strangerKey = makeFixtureKeypair();

const header = {
  sender: AccountAddress.fromBase58(SENDER),
  nonce: SequenceNumber.create(7),
  expiry: TransactionExpiry.fromEpochSeconds(BigInt(Math.floor(Date.now() / 1000) + 3600)),
};

function txTransfer() {
  return {
    type: AccountTransactionType.Transfer,
    header,
    payload: { amount: CcdAmount.fromMicroCcd(1n), toAddress: AccountAddress.fromBase58(PAY_TO) },
  };
}
function txRemoveRecovery() {
  return {
    type: AccountTransactionType.UpdateCredentials,
    header,
    payload: {
      newCredentials: [],
      removeCredentialIds: [RECOVERY_CRED_ID],
      threshold: 1,
      currentNumberOfCredentials: 2n,
    },
  };
}
function txRotateRecoveryKeys() {
  return {
    type: AccountTransactionType.UpdateCredentialKeys,
    header,
    payload: {
      credId: CredentialRegistrationId.fromHexString(RECOVERY_CRED_ID),
      keys: { keys: { 0: { verifyKey: recoveryKey.publicKeyHex, schemeId: 'Ed25519' } }, threshold: 1 },
      currentNumberOfCredentials: 2n,
    },
  };
}
function txRotateAgentKeys() {
  return {
    type: AccountTransactionType.UpdateCredentialKeys,
    header,
    payload: {
      credId: CredentialRegistrationId.fromHexString(AGENT_CRED_ID),
      keys: { keys: { 0: { verifyKey: agentKey.publicKeyHex, schemeId: 'Ed25519' } }, threshold: 1 },
      currentNumberOfCredentials: 2n,
    },
  };
}

function agentOnlySigner() {
  return {
    async sign(digest: ArrayBuffer) {
      return { 0: { 0: edSign(null, Buffer.from(digest), agentKey.privateKey).toString('hex') } };
    },
    getSignatureCount() { return 1n; },
  };
}
function recoveryOnlySigner() {
  return {
    async sign(digest: ArrayBuffer) {
      return { 1: { 0: edSign(null, Buffer.from(digest), recoveryKey.privateKey).toString('hex') } };
    },
    getSignatureCount() { return 1n; },
  };
}
function strangerSigner() {
  return {
    async sign(digest: ArrayBuffer) {
      return { 0: { 0: edSign(null, Buffer.from(digest), strangerKey.privateKey).toString('hex') } };
    },
    getSignatureCount() { return 1n; },
  };
}

async function sdkVerifies(tx: unknown, signer: unknown, threshold: number): Promise<boolean> {
  const digest = getAccountTransactionSignDigest(tx as never, 1n);
  const sig = await signTransaction(tx as never, signer as never);
  return verifyAccountSignature(digest, sig, stubInfo(SENDER, threshold, {
    0: credEntry(agentKey.publicKeyHex),
    1: credEntry(recoveryKey.publicKeyHex),
  }) as never);
}

test('A1. agent-only signature authorizes a transfer at threshold 1', async () => {
  ok(await sdkVerifies(txTransfer(), agentOnlySigner(), 1), 'transfer valid with agent key alone');
});

test('A2. agent-only signature authorizes removing the recovery credential at threshold 1 (the race)', async () => {
  ok(
    await sdkVerifies(txRemoveRecovery(), agentOnlySigner(), 1),
    'UpdateCredentials removing credential 1 is valid with the agent key alone — the agent CAN remove owner recovery',
  );
});

test('A3. agent-only signature authorizes rotating the recovery credential keys at threshold 1', async () => {
  ok(
    await sdkVerifies(txRotateRecoveryKeys(), agentOnlySigner(), 1),
    'UpdateCredentialKeys rotating credential 1 is valid with the agent key alone',
  );
});

test('A4. agent-only signature authorizes NOTHING at threshold 2 (autonomy dies)', async () => {
  notOk(await sdkVerifies(txTransfer(), agentOnlySigner(), 2), 'transfer invalid at threshold 2');
  notOk(await sdkVerifies(txRemoveRecovery(), agentOnlySigner(), 2), 'credential update invalid at threshold 2');
});

test('A5. recovery-only signature authorizes a transfer at threshold 1 (symmetric power)', async () => {
  ok(await sdkVerifies(txTransfer(), recoveryOnlySigner(), 1), 'recovery key alone can also pay');
});

test('A6. recovery-only signature authorizes rotating the agent credential at threshold 1 (owner recovery works)', async () => {
  ok(await sdkVerifies(txRotateAgentKeys(), recoveryOnlySigner(), 1), 'owner recovery can rotate credential 0');
});

test('A7. agent-only signature authorizes rotating its own credential keys at threshold 1 (no privilege distinction)', async () => {
  ok(await sdkVerifies(txRotateAgentKeys(), agentOnlySigner(), 1), 'agent key alone rotates credential 0 too');
});

test('A8. a signature by an unrelated key verifies for nothing (negative control)', async () => {
  notOk(await sdkVerifies(txTransfer(), strangerSigner(), 1), 'stranger key does not verify');
  notOk(await sdkVerifies(txRemoveRecovery(), strangerSigner(), 1), 'stranger key does not verify for updates either');
});

// ── B. Recovery model (code-level decision record) ──────────────────────────

test('B1. selected model is threshold 1 two-credential; the limitation states the race plainly', () => {
  eq(SELECTED_RECOVERY_MODEL, 'threshold_1_two_credential', 'selected model');
  ok(RECOVERY_LIMITATION_STATEMENT.includes('race'), 'limitation names the race');
  ok(RECOVERY_LIMITATION_STATEMENT.includes('not a guarantee'), 'limitation says it is not a guarantee');
  ok(RECOVERY_LIMITATION_STATEMENT.includes('threshold 1'), 'limitation names threshold 1');
  ok(RECOVERY_LIMITATION_STATEMENT.includes('threshold 2'), 'limitation names threshold 2');
});

test('B2. model table: M1 autonomous + owner can recover (race); M2 autonomous false + owner cannot recover alone', () => {
  const m1 = RECOVERY_MODELS.threshold_1_two_credential;
  eq(m1.autonomousPayments, true, 'M1 autonomous');
  eq(m1.agentCanRemoveRecovery, true, 'M1 agent can remove recovery');
  eq(m1.ownerCanRecoverIndependently, true, 'M1 owner can recover (by winning the race)');
  eq(m1.verdict, 'selected', 'M1 selected');
  const m2 = RECOVERY_MODELS.threshold_2_two_credential;
  eq(m2.autonomousPayments, false, 'M2 not autonomous');
  eq(m2.agentCanRemoveRecovery, false, 'M2 agent cannot remove recovery');
  eq(m2.ownerCanRecoverIndependently, false, 'M2 owner cannot recover alone either');
  eq(m2.verdict, 'rejected_autonomy', 'M2 rejected on autonomy');
});

test('B3. model table: M3 recovers independently but kills autonomy; M4 autonomous but has no recovery', () => {
  const m3 = RECOVERY_MODELS.threshold_2_three_credential;
  eq(m3.ownerCanRecoverIndependently, true, 'M3 owner recovers with credentials 1+2');
  eq(m3.autonomousPayments, false, 'M3 agent alone is 1 of 2 — not autonomous');
  const m4 = RECOVERY_MODELS.single_credential_disposable_account;
  eq(m4.autonomousPayments, true, 'M4 autonomous');
  eq(m4.ownerCanRecoverIndependently, false, 'M4 no on-chain recovery — account is disposable');
  eq(m4.agentCanRemoveRecovery, 'not_applicable', 'M4 has no recovery authority to remove');
});

test('B4. no implemented model claims to prevent agent removal of recovery while preserving autonomy', () => {
  const claiming = Object.values(RECOVERY_MODELS).filter(
    (m) => m.autonomousPayments && m.agentCanRemoveRecovery === false && m.verdict !== 'future_architecture',
  );
  eq(claiming.length, 0, 'no implemented model prevents removal + stays autonomous');
  eq(RECOVERY_MODELS.contract_treasury.verdict, 'future_architecture', 'contract treasury is future work, not a claim');
});

test('B5. recoveryGuaranteeFor: best-effort only for verified + threshold 1, else none', () => {
  eq(recoveryGuaranteeFor({ recoveryCredential: 'verified', accountThreshold: 1 }), 'race_based_best_effort', 'verified + T1');
  eq(recoveryGuaranteeFor({ recoveryCredential: 'verified', accountThreshold: 2 }), 'none', 'verified + T2 is none');
  eq(recoveryGuaranteeFor({ recoveryCredential: 'verified', accountThreshold: null }), 'none', 'verified + unknown threshold is none');
  eq(recoveryGuaranteeFor({ recoveryCredential: 'installed_unverified', accountThreshold: 1 }), 'none', 'unverified is none');
  eq(recoveryGuaranteeFor({ recoveryCredential: 'not_installed', accountThreshold: 1 }), 'none', 'not installed is none');
  eq(recoveryGuaranteeFor({ recoveryCredential: 'unknown', accountThreshold: 1 }), 'none', 'unknown is none');
});

// ── C. Readiness guarantee field ────────────────────────────────────────────

test('C1. fresh wallet: recoveryGuarantee is none', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.recoveryGuarantee, 'none', 'no recovery, no threshold → none');
  eq(r.ready, false, 'not ready');
});

test('C2. verified recovery + threshold 1: guarantee is race_based_best_effort, never guaranteed', async () => {
  const { mgr } = managerWith();
  const w = await provisionedWallet(mgr, recoveryKey.publicKeyHex, 1);
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.recoveryCredential, 'verified', 'recovery verified');
  eq(r.recoveryGuarantee, 'race_based_best_effort', 'best-effort race');
  notOk(JSON.stringify(r).includes('guaranteed'), 'no readiness object ever claims guaranteed');
});

test('C3. verified recovery + threshold 2: guarantee is none', async () => {
  const { mgr } = managerWith();
  const w = await provisionedWallet(mgr, recoveryKey.publicKeyHex, 2);
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.recoveryCredential, 'verified', 'recovery verified');
  eq(r.recoveryGuarantee, 'none', 'threshold 2 → none');
});

test('C4. unknown wallet: recoveryGuarantee is none', async () => {
  const { mgr } = managerWith();
  const r = mgr.getPaymentReadiness('no-such-wallet');
  eq(r.recoveryGuarantee, 'none', 'no record → none');
  eq(r.ready, false, 'not ready');
});

// ── D. Compromise incident procedure ────────────────────────────────────────

const INCIDENT_REASON = 'agent key compromised';
const TX = TX_HASH;

async function openIncident(mgr: AgenticWalletManager, walletId: string) {
  const begun = mgr.beginCompromiseIncident(walletId, { reason: INCIDENT_REASON, authorizedBy: SENDER });
  if (!begun.ok) throw new Error(`begin failed: ${(begun as { reason: string }).reason}`);
  return begun.incident;
}

test('D1. beginCompromiseIncident refuses unknown and revoked wallets', async () => {
  const { mgr } = managerWith();
  const missing = mgr.beginCompromiseIncident('no-such-wallet', { reason: INCIDENT_REASON, authorizedBy: SENDER });
  eq(missing.ok, false, 'unknown wallet refused');
  eq((missing as { reason: string }).reason, 'wallet_not_found', 'wallet_not_found');
  const w = await provision(mgr);
  mgr.revoke(w.walletId, { reason: 'test', authorizedBy: SENDER });
  const revoked = mgr.beginCompromiseIncident(w.walletId, { reason: INCIDENT_REASON, authorizedBy: SENDER });
  eq(revoked.ok, false, 'revoked wallet refused');
  eq((revoked as { reason: string }).reason, 'wallet_revoked', 'wallet_revoked');
});

test('D2. beginCompromiseIncident requires reason and authorizer', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  const noReason = mgr.beginCompromiseIncident(w.walletId, { reason: '', authorizedBy: SENDER });
  eq(noReason.ok, false, 'empty reason refused');
  eq((noReason as { reason: string }).reason, 'incident_authorization_missing', 'authorization missing');
  const noAuth = mgr.beginCompromiseIncident(w.walletId, { reason: INCIDENT_REASON, authorizedBy: '' });
  eq(noAuth.ok, false, 'empty authorizer refused');
});

test('D3. beginCompromiseIncident pauses signing immediately and records the incident', async () => {
  const { store, mgr } = managerWith();
  const w = await provision(mgr);
  const incident = await openIncident(mgr, w.walletId);
  eq(incident.status, 'open', 'incident open');
  eq(incident.steps.length, 1, 'first step recorded');
  eq(incident.steps[0].step, 'paused', 'first step is paused');
  eq(incident.reason, INCIDENT_REASON, 'reason recorded');
  eq(incident.authorizedBy, SENDER, 'authorizer recorded');
  const after = mgr.get(w.walletId)!;
  eq(after.status, 'paused', 'wallet paused');
  const signed = mgr.signDigest({
    walletId: w.walletId, agentId: '1004', ownerWalletAddress: SENDER, network: CAIP2,
    digest: DIGEST, params: {},
  });
  eq(signed.ok, false, 'signing refused while paused');
  eq((signed as { reason: string }).reason, 'wallet_paused', 'wallet_paused');
  const pausedEvent = store.events(w.walletId, 10).find((e) => e.event === 'wallet_paused');
  ok(pausedEvent !== undefined, 'wallet_paused audit event exists');
  ok(pausedEvent!.detail.includes(INCIDENT_REASON), 'reason in the audit event');
  ok(pausedEvent!.detail.includes(SENDER), 'authorizer in the audit event');
});

test('D4. a second incident while one is open is refused', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  await openIncident(mgr, w.walletId);
  const second = mgr.beginCompromiseIncident(w.walletId, { reason: 'again', authorizedBy: SENDER });
  eq(second.ok, false, 'second incident refused');
  eq((second as { reason: string }).reason, 'incident_already_open', 'incident_already_open');
});

test('D5. incident steps out of order are refused', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  await openIncident(mgr, w.walletId);
  const skipped = mgr.recordIncidentStep(w.walletId, 'rotation_verified', {
    evidence: { verified: 'true', accountAddress: SENDER, credentialIndex: '0', expectedPublicKeyHex: '00'.repeat(32) },
  });
  eq(skipped.ok, false, 'skipped step refused');
  eq((skipped as { reason: string }).reason, 'incident_step_out_of_order', 'out of order');
  const repeated = mgr.recordIncidentStep(w.walletId, 'paused');
  eq(repeated.ok, false, 'repeated step refused');
});

test('D6. resume is blocked while an incident is open', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  await openIncident(mgr, w.walletId);
  const rotated = mgr.rotate(w.walletId);
  ok(rotated.ok, 'rotation begun while paused');
  const begun = mgr.recordIncidentStep(w.walletId, 'rotation_begun');
  ok(begun.ok, 'rotation_begun recorded');
  const resumed = mgr.resume(w.walletId);
  eq(resumed.ok, false, 'resume refused mid-incident');
  eq((resumed as { reason: string }).reason, 'incident_open', 'incident_open');
  eq(mgr.get(w.walletId)!.status, 'paused', 'wallet stays paused');
});

test('D7. full incident path: pause → rotate → build → submit → finalize → verify → confirm → resume', async () => {
  const { mgr } = managerWith();
  const w = await provisionedWallet(mgr, recoveryKey.publicKeyHex, 1);
  const oldKey = w.signingPublicKeyHex;
  const incident = await openIncident(mgr, w.walletId);

  const rotated = mgr.rotate(w.walletId);
  ok(rotated.ok, 'rotate begun');
  const newKey = rotated.ok ? rotated.publicKeyHex : '';
  notOk(newKey === oldKey, 'pending key differs from the compromised key');
  const begun = mgr.recordIncidentStep(w.walletId, 'rotation_begun');
  ok(begun.ok, 'rotation_begun recorded');

  const built = buildCredentialKeyRotation({
    accountAddress: SENDER,
    agentCredentialId: AGENT_CRED_ID,
    agentCredentialIndex: 0,
    newAgentPublicKeyHex: newKey,
    currentAgentPublicKeyHex: oldKey,
    recoveryPublicKeyHex: recoveryKey.publicKeyHex,
    chain: { nonce: 5n, expiryEpochSeconds: NOW + 3600, currentNumberOfCredentials: 2n },
    network: CAIP2,
    genesisHash: GENESIS,
    now: () => NOW * 1000,
  });
  ok(built.ok, 'rotation build succeeds');
  const digestHex = built.ok ? built.build.signDigestHex : '';
  eq(digestHex.length, 64, 'digest is 64 hex');
  const builtStep = mgr.recordIncidentStep(w.walletId, 'rotation_built', { evidence: { signDigestHex: digestHex } });
  ok(builtStep.ok, 'rotation_built recorded');

  const submitted = mgr.recordIncidentStep(w.walletId, 'rotation_submitted', { evidence: { txHash: TX } });
  ok(submitted.ok, 'rotation_submitted recorded');
  const finalized = mgr.recordIncidentStep(w.walletId, 'rotation_finalized', { evidence: { txHash: TX } });
  ok(finalized.ok, 'rotation_finalized recorded');

  // Chain evidence: the account now carries the NEW key at index 0 (stub client).
  const client = {
    getAccountInfo: async () => stubInfo(SENDER, 1, { 0: credEntry(newKey), 1: credEntry(recoveryKey.publicKeyHex) }),
  };
  const verified = await verifyCredentialKey({
    accountAddress: SENDER, credentialIndex: 0, expectedPublicKeyHex: newKey, client,
  });
  eq(verified.verified, true, 'chain carries the new key');
  const verifiedStep = mgr.recordIncidentStep(w.walletId, 'rotation_verified', {
    evidence: {
      verified: 'true', accountAddress: SENDER, credentialIndex: '0', expectedPublicKeyHex: newKey,
    },
  });
  ok(verifiedStep.ok, 'rotation_verified recorded');

  const confirmed = mgr.confirmKeyRotationVerified(w.walletId, {
    accountAddress: SENDER, credentialIndex: 0, expectedPublicKeyHex: newKey, verified: true,
  });
  ok(confirmed.ok, 'evidence-gated confirmation succeeds');
  const confirmedStep = mgr.recordIncidentStep(w.walletId, 'rotation_confirmed', {
    evidence: { expectedPublicKeyHex: newKey },
  });
  ok(confirmedStep.ok, 'rotation_confirmed recorded');
  eq(confirmedStep.ok ? confirmedStep.incident.status : '', 'open', 'incident still open at confirmation');
  eq(mgr.getCompromiseIncident(w.walletId).state?.canResume, true, 'resumption allowed after confirmation');

  const resumed = mgr.resume(w.walletId);
  ok(resumed.ok, 'resume allowed after resolution');
  const resumedStep = mgr.recordIncidentStep(w.walletId, 'resumed');
  ok(resumedStep.ok, 'resumed recorded');
  eq(resumedStep.ok ? resumedStep.incident.status : '', 'resolved', 'incident resolved at resumed');
  eq(resumedStep.ok ? resumedStep.incident.steps.length : 0, 8, 'all 8 steps recorded');

  const after = mgr.get(w.walletId)!;
  eq(after.signingPublicKeyHex, newKey, 'new key is active');
  eq(after.status, 'active', 'wallet active again');
  const signed = mgr.signDigest({
    walletId: w.walletId, agentId: '1004', ownerWalletAddress: SENDER, network: CAIP2,
    digest: DIGEST, params: {},
  });
  ok(signed.ok, 'signing works again after recovery');
  if (signed.ok) {
    ok(verifyAgainst(newKey, DIGEST, signed.signature[0][0]), 'signature verifies against the NEW key');
    notOk(verifyAgainst(oldKey, DIGEST, signed.signature[0][0]), 'signature does NOT verify against the OLD key');
  }
  const { incident: fetched } = mgr.getCompromiseIncident(w.walletId);
  ok(fetched !== null && fetched.id === incident.id, 'incident retrievable by wallet');
  eq(mgr.getPaymentReadiness(w.walletId).suspension, 'clear', 'suspension clear after recovery');
});

test('D8. invalid rotation evidence is refused and the incident does not advance', async () => {
  const { mgr } = managerWith();
  const w = await provisionedWallet(mgr, recoveryKey.publicKeyHex, 1);
  await openIncident(mgr, w.walletId);
  mgr.rotate(w.walletId);
  ok(mgr.recordIncidentStep(w.walletId, 'rotation_begun').ok, 'begun');
  const built = buildCredentialKeyRotation({
    accountAddress: SENDER, agentCredentialId: AGENT_CRED_ID, agentCredentialIndex: 0,
    newAgentPublicKeyHex: mgr.get(w.walletId)!.pendingSigningPublicKeyHex!,
    currentAgentPublicKeyHex: w.signingPublicKeyHex,
    recoveryPublicKeyHex: recoveryKey.publicKeyHex,
    chain: { nonce: 5n, expiryEpochSeconds: NOW + 3600, currentNumberOfCredentials: 2n },
    network: CAIP2, genesisHash: GENESIS, now: () => NOW * 1000,
  });
  ok(built.ok, 'build ok');
  ok(mgr.recordIncidentStep(w.walletId, 'rotation_built', { evidence: { signDigestHex: built.ok ? built.build.signDigestHex : '' } }).ok, 'built');
  ok(mgr.recordIncidentStep(w.walletId, 'rotation_submitted', { evidence: { txHash: TX } }).ok, 'submitted');
  ok(mgr.recordIncidentStep(w.walletId, 'rotation_finalized', { evidence: { txHash: TX } }).ok, 'finalized');

  const wrongKey = mgr.recordIncidentStep(w.walletId, 'rotation_verified', {
    evidence: { verified: 'true', accountAddress: SENDER, credentialIndex: '0', expectedPublicKeyHex: '00'.repeat(32) },
  });
  eq(wrongKey.ok, false, 'wrong key refused');
  eq((wrongKey as { reason: string }).reason, 'key_mismatch', 'key_mismatch');
  const unverified = mgr.recordIncidentStep(w.walletId, 'rotation_verified', {
    evidence: { verified: 'false', accountAddress: SENDER, credentialIndex: '0', expectedPublicKeyHex: mgr.get(w.walletId)!.pendingSigningPublicKeyHex! },
  });
  eq(unverified.ok, false, 'unverified evidence refused');
  eq((unverified as { reason: string }).reason, 'rotation_not_verified', 'rotation_not_verified');
  const { state } = mgr.getCompromiseIncident(w.walletId);
  eq(state?.currentStep, 'rotation_finalized', 'incident stays at rotation_finalized');
  ok(mgr.get(w.walletId)!.pendingSigningPublicKeyHex !== null, 'rotation NOT promoted');
});

test('D9. rotation_confirmed step requires the evidence-gated confirmation to have happened', async () => {
  const { mgr } = managerWith();
  const w = await provisionedWallet(mgr, recoveryKey.publicKeyHex, 1);
  await openIncident(mgr, w.walletId);
  const rotated = mgr.rotate(w.walletId);
  ok(rotated.ok, 'rotate begun');
  ok(mgr.recordIncidentStep(w.walletId, 'rotation_begun').ok, 'begun');
  // Skip ahead in the log is impossible (order enforced), so reach
  // rotation_verified first, then try to confirm the step without
  // calling confirmKeyRotationVerified.
  const newKey = rotated.ok ? rotated.publicKeyHex : '';
  const steps: Array<[RecoveryIncidentStepName, Record<string, string>]> = [
    ['rotation_built', { signDigestHex: 'ab'.repeat(32) }],
    ['rotation_submitted', { txHash: TX }],
    ['rotation_finalized', { txHash: TX }],
    ['rotation_verified', { verified: 'true', accountAddress: SENDER, credentialIndex: '0', expectedPublicKeyHex: newKey }],
  ];
  for (const [step, evidence] of steps) {
    const r = mgr.recordIncidentStep(w.walletId, step, { evidence });
    ok(r.ok, `${step} recorded`);
  }
  const confirmed = mgr.recordIncidentStep(w.walletId, 'rotation_confirmed', { evidence: { expectedPublicKeyHex: newKey } });
  eq(confirmed.ok, false, 'confirmation step refused before confirmKeyRotationVerified');
  eq((confirmed as { reason: string }).reason, 'rotation_not_confirmed', 'rotation_not_confirmed');
});

test('D10. abandon path: an abandoned incident unblocks resume (explicit owner decision)', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  await openIncident(mgr, w.walletId);
  const abandoned = mgr.recordIncidentStep(w.walletId, 'abandoned', { detail: 'false alarm — key was not compromised' });
  ok(abandoned.ok, 'abandon recorded');
  eq(abandoned.ok ? abandoned.incident.status : '', 'abandoned', 'incident abandoned');
  const resumed = mgr.resume(w.walletId);
  ok(resumed.ok, 'resume allowed after abandonment');
  const further = mgr.recordIncidentStep(w.walletId, 'rotation_begun');
  eq(further.ok, false, 'no further steps on a closed incident');
  eq((further as { reason: string }).reason, 'incident_not_found', 'closed incident not found as open');
});

test('D11. incident store is durable: a new store over the same file sees the incident', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'recovery-incident-'));
  try {
    const filePath = join(dir, 'recovery-incidents.jsonl');
    const store1 = new RecoveryIncidentStore({ filePath });
    const { mgr } = managerWith(new InMemoryWalletKeyStore(), store1);
    const w = await provision(mgr);
    await openIncident(mgr, w.walletId);
    mgr.rotate(w.walletId);
    ok(mgr.recordIncidentStep(w.walletId, 'rotation_begun').ok, 'begun recorded in file store');

    const store2 = new RecoveryIncidentStore({ filePath });
    const reopened = store2.getOpenForWallet(w.walletId);
    ok(reopened !== null, 'incident survives a store restart');
    eq(reopened!.steps.length, 2, 'both steps survive');
    eq(reopened!.steps[1].step, 'rotation_begun', 'second step survives');
    eq(reopened!.reason, INCIDENT_REASON, 'reason survives');
    const mode = statSync(filePath).mode & 0o777;
    eq(mode, 0o600, 'incident log is 0600');
    const content = readFileSync(filePath, 'utf8');
    ok(!content.includes('private'), 'no private-key material in the incident log');
    for (const line of content.trim().split('\n')) {
      const parsed = JSON.parse(line) as { kind?: string };
      ok(parsed.kind === 'incident_created' || parsed.kind === 'step_recorded', 'every line is a known event');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D12. compromised-agent simulation: after confirmed rotation the OLD key no longer signs', async () => {
  const { mgr } = managerWith();
  const w = await provisionedWallet(mgr, recoveryKey.publicKeyHex, 1);
  const oldKey = w.signingPublicKeyHex;
  // Off-chain pause only (no incident here — this test is about the
  // key material, not the incident log; D7 covers the incident path).
  const paused = mgr.pause(w.walletId, { reason: INCIDENT_REASON, authorizedBy: SENDER });
  ok(paused.ok, 'paused');
  const rotated = mgr.rotate(w.walletId);
  ok(rotated.ok, 'rotate begun');
  const newKey = rotated.ok ? rotated.publicKeyHex : '';
  // Before confirmation the OLD key still signs through the manager
  // (rotation is two-phase) — but the wallet is paused, so signing is
  // refused at the policy boundary, not by key absence.
  const whilePaused = mgr.signDigest({
    walletId: w.walletId, agentId: '1004', ownerWalletAddress: SENDER, network: CAIP2,
    digest: DIGEST, params: {},
  });
  eq((whilePaused as { reason: string }).reason, 'wallet_paused', 'paused blocks signing, old key or not');
  // Complete the rotation (evidence path, stub chain client).
  const client = {
    getAccountInfo: async () => stubInfo(SENDER, 1, { 0: credEntry(newKey), 1: credEntry(recoveryKey.publicKeyHex) }),
  };
  const verified = await verifyCredentialKey({
    accountAddress: SENDER, credentialIndex: 0, expectedPublicKeyHex: newKey, client,
  });
  eq(verified.verified, true, 'chain carries the new key');
  ok(mgr.confirmKeyRotationVerified(w.walletId, {
    accountAddress: SENDER, credentialIndex: 0, expectedPublicKeyHex: newKey, verified: true,
  }).ok, 'confirmed with evidence');
  mgr.resume(w.walletId);
  const signed = mgr.signDigest({
    walletId: w.walletId, agentId: '1004', ownerWalletAddress: SENDER, network: CAIP2,
    digest: DIGEST, params: {},
  });
  ok(signed.ok, 'signing works after recovery');
  if (signed.ok) {
    ok(verifyAgainst(newKey, DIGEST, signed.signature[0][0]), 'new key signs');
    notOk(verifyAgainst(oldKey, DIGEST, signed.signature[0][0]), 'old key no longer signs');
  }
});

test('D13. rotation confirmation for an agent at identity number 5: account index 0 evidence confirms (identity ≠ account domain)', async () => {
  const { mgr } = managerWith();
  // The record's `credentialIndex` is the IDENTITY number (5, recovery
  // number 6); the rotation evidence names the ACCOUNT index (always 0
  // for the agent credential). Before the Workstream D fix,
  // `confirmKeyRotationVerified` compared the two and refused this
  // valid rotation for every agent whose identity number is not 0.
  const w0 = await provision(mgr);
  mgr.recordFunding(w0.walletId, 1_000_000n, SENDER);
  const deployed = mgr.recordDeploymentStatus(w0.walletId, 'step2_deployed', {
    credentialIndex: 5, threshold: 1, recoveryPublicKeyHex: recoveryKey.publicKeyHex,
    agentCredentialId: AGENT_CRED_ID, recoveryCredentialId: RECOVERY_CRED_ID,
  });
  ok(deployed.ok, 'deployment recorded at identity 5');
  const recovered = mgr.recordRecoveryStatus(w0.walletId, 'verified');
  ok(recovered.ok, 'recovery verified');
  const w = mgr.get(w0.walletId)!;
  eq(w.credentialIndex, 5, 'record carries identity number 5');

  await openIncident(mgr, w.walletId);
  const rotated = mgr.rotate(w.walletId);
  ok(rotated.ok, 'rotate begun');
  const newKey = rotated.ok ? rotated.publicKeyHex : '';
  ok(mgr.recordIncidentStep(w.walletId, 'rotation_begun').ok, 'begun');
  const built = buildCredentialKeyRotation({
    accountAddress: SENDER, agentCredentialId: AGENT_CRED_ID, agentCredentialIndex: 0,
    newAgentPublicKeyHex: newKey,
    currentAgentPublicKeyHex: w.signingPublicKeyHex,
    recoveryPublicKeyHex: recoveryKey.publicKeyHex,
    chain: { nonce: 5n, expiryEpochSeconds: NOW + 3600, currentNumberOfCredentials: 2n },
    network: CAIP2, genesisHash: GENESIS, now: () => NOW * 1000,
  });
  ok(built.ok, 'rotation build succeeds');
  ok(mgr.recordIncidentStep(w.walletId, 'rotation_built', { evidence: { signDigestHex: built.ok ? built.build.signDigestHex : '' } }).ok, 'built');
  ok(mgr.recordIncidentStep(w.walletId, 'rotation_submitted', { evidence: { txHash: TX } }).ok, 'submitted');
  ok(mgr.recordIncidentStep(w.walletId, 'rotation_finalized', { evidence: { txHash: TX } }).ok, 'finalized');

  // The incident `rotation_verified` step names the ACCOUNT index ('0')
  // and must accept it for an identity-5 wallet.
  const verifiedStep = mgr.recordIncidentStep(w.walletId, 'rotation_verified', {
    evidence: { verified: 'true', accountAddress: SENDER, credentialIndex: '0', expectedPublicKeyHex: newKey },
  });
  ok(verifiedStep.ok, 'rotation_verified recorded for identity-5 wallet');

  // Wrong-domain evidence (the identity number 5 as the account index)
  // must be refused — the evidence has to name the account index.
  const wrongDomain = mgr.confirmKeyRotationVerified(w.walletId, {
    accountAddress: SENDER, credentialIndex: 5, expectedPublicKeyHex: newKey, verified: true,
  });
  eq(wrongDomain.ok, false, 'identity number as evidence index refused');
  eq((wrongDomain as { reason: string }).reason, 'credential_index_mismatch', 'credential_index_mismatch');

  const confirmed = mgr.confirmKeyRotationVerified(w.walletId, {
    accountAddress: SENDER, credentialIndex: 0, expectedPublicKeyHex: newKey, verified: true,
  });
  ok(confirmed.ok, 'evidence-gated confirmation succeeds for identity-5 wallet');
  ok(mgr.recordIncidentStep(w.walletId, 'rotation_confirmed', { evidence: { expectedPublicKeyHex: newKey } }).ok, 'confirmed');
  ok(mgr.resume(w.walletId).ok, 'resume allowed after resolution');
  ok(mgr.recordIncidentStep(w.walletId, 'resumed').ok, 'resumed');
  eq(mgr.get(w.walletId)!.signingPublicKeyHex, newKey, 'new key is active');
  eq(mgr.get(w.walletId)!.credentialIndex, 5, 'identity number unchanged by the rotation');
});

// ── E. Website: off-chain vs on-chain recovery ─────────────────────────────

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'web', 'prototype-v5-6.html'), 'utf8');

function extractFunctionSource(name: string): string {
  const start = html.indexOf(`function ${name}(`);
  ok(start >= 0, `function ${name} exists`);
  let depth = 0;
  for (let j = html.indexOf('{', start); j < html.length; j++) {
    if (html[j] === '{') depth++;
    else if (html[j] === '}') {
      depth--;
      if (depth === 0) return html.slice(start, j + 1);
    }
  }
  throw new Error(`unbalanced function ${name}`);
}

function extractConstObject(name: string): unknown {
  const start = html.indexOf(`const ${name} = {`);
  ok(start >= 0, `const ${name} exists`);
  const brace = html.indexOf('{', start);
  let depth = 0;
  for (let j = brace; j < html.length; j++) {
    if (html[j] === '{') depth++;
    else if (html[j] === '}') {
      depth--;
      if (depth === 0) return new Function(`return ${html.slice(brace, j + 1)}`)();
    }
  }
  throw new Error(`unbalanced const ${name}`);
}

const escapeHtml = new Function(`return ${extractFunctionSource('escapeHtml')}`)() as unknown as (s: unknown) => string;
const READINESS_MISSING_PLAIN = extractConstObject('READINESS_MISSING_PLAIN') as Record<string, string>;
const confirmedAccountAddress = new Function(
  `return ${extractFunctionSource('confirmedAccountAddress')}`,
)() as unknown as (w: unknown) => string | null;
const provisioningHtml = new Function(
  'escapeHtml',
  `return ${extractFunctionSource('provisioningHtml')}`,
)(escapeHtml) as unknown as (w: unknown) => string;
const readinessStateLabel = new Function(
  `return ${extractFunctionSource('readinessStateLabel')}`,
)() as unknown as (v: unknown) => string;
const readinessDetailHtml = new Function(
  'escapeHtml', 'readinessStateLabel',
  `return ${extractFunctionSource('readinessDetailHtml')}`,
)(escapeHtml, readinessStateLabel) as unknown as (w: unknown) => string;
const recoveryGuaranteeHtml = new Function(
  `return ${extractFunctionSource('recoveryGuaranteeHtml')}`,
)() as unknown as (w: unknown) => string;
const walletReadinessHtml = new Function(
  'escapeHtml', 'provisioningHtml', 'readinessDetailHtml', 'READINESS_MISSING_PLAIN', 'recoveryGuaranteeHtml',
  `return ${extractFunctionSource('walletReadinessHtml')}`,
)(escapeHtml, provisioningHtml, readinessDetailHtml, READINESS_MISSING_PLAIN, recoveryGuaranteeHtml) as unknown as (w: unknown) => string;

function readinessWallet(overrides: Record<string, unknown> = {}) {
  return {
    walletId: 'w1',
    agentId: '1004',
    ownerWalletAddress: SENDER,
    status: 'active',
    fundingStatus: 'unknown',
    deploymentStatus: 'step2_deployed',
    recoveryCredentialStatus: 'verified',
    credentialIndex: 0,
    threshold: 1,
    accountAddress: SENDER,
    signingPublicKeyHex: 'aa'.repeat(32),
    paymentReady: false,
    paymentReadinessMissing: ['funded', 'sponsor', 'policy'],
    paymentReadiness: {
      ready: false,
      missing: ['funded', 'sponsor', 'policy'],
      accountAddress: SENDER,
      agentCredential: 'deployed',
      recoveryCredential: 'verified',
      recoveryGuarantee: 'race_based_best_effort',
      signingBoundary: 'ok',
      funded: false,
      signingKey: 'stored',
      signingBinding: 'verified',
      sponsor: 'unknown',
      policy: 'unknown',
      suspension: 'clear',
      network: 'testnet',
    },
    provisioning: { state: 'confirmed', accountAddress: SENDER, detail: 'confirmed on chain' },
    ...overrides,
  };
}

test('E1. recovery guarantee line: best effort, race named, never guaranteed', () => {
  const out = recoveryGuaranteeHtml(readinessWallet());
  ok(out.includes('best effort (race)'), 'best effort label');
  ok(out.includes('can also remove the recovery credential'), 'agent removal named');
  ok(out.includes('not a guarantee'), 'race, not a guarantee');
  ok(out.includes('does not lock the key out on chain'), 'pause limitation named');
  notOk(out.includes('GUARANTEED'), 'never claims guaranteed');
});

test('E2. recovery guarantee line: none when no verified recovery credential', () => {
  const out = recoveryGuaranteeHtml(readinessWallet({
    recoveryCredentialStatus: 'not_installed',
    paymentReadiness: { ...readinessWallet().paymentReadiness, recoveryCredential: 'not_installed', recoveryGuarantee: 'none' },
  }));
  ok(out.includes('RECOVERY GUARANTEE:</span> none'), 'none label');
  ok(out.includes('cannot rotate the agent key on chain'), 'consequence named');
});

test('E3. recovery guarantee line falls back from the record when the API field is absent', () => {
  const w = readinessWallet();
  delete (w as Record<string, unknown>).paymentReadiness;
  ok(recoveryGuaranteeHtml(w).includes('best effort (race)'), 'verified + threshold 1 derives best effort');
  const w2 = readinessWallet({ recoveryCredentialStatus: 'not_installed', threshold: null });
  delete (w2 as Record<string, unknown>).paymentReadiness;
  ok(recoveryGuaranteeHtml(w2).includes('RECOVERY GUARANTEE:</span> none'), 'no verified recovery derives none');
});

test('E4. wallet readiness HTML carries the guarantee line (verified wallet)', () => {
  const out = walletReadinessHtml(readinessWallet());
  ok(out.includes('RECOVERY GUARANTEE:'), 'guarantee line present in readiness HTML');
  ok(out.includes('best effort (race)'), 'best-effort text present');
});

test('E5. agent detail view distinguishes off-chain pause from on-chain recovery', () => {
  const note = 'Paused — off-chain suspension only.';
  const detailStart = html.indexOf('function showAgentWalletDetail(');
  ok(detailStart >= 0, 'detail view function exists');
  const noteAt = html.indexOf(note);
  ok(noteAt > detailStart, 'paused note lives in the detail view');
  eq(html.indexOf(note), html.lastIndexOf(note), 'paused note appears exactly once');
  ok(html.includes('does not lock the key out on chain'), 'pause limitation in the note');
  ok(html.includes('On-chain revocation is claimed only with chain evidence'), 'evidence rule in the note');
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
console.log(`\nagent-recovery-security: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
