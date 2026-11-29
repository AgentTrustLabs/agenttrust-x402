/**
 * Agent recovery and revocation tests (Workstream C).
 *
 * Covers:
 *   - independent recovery credential (different key material from the
 *     agent key; the recovery key is never in the signing service),
 *   - correct owner/account binding (a recovery credential for Agent A
 *     does not authorize Agent B; wrong owner / account / index /
 *     threshold are all refused),
 *   - credential-update preparation: `buildCredentialKeyRotation`
 *     (UpdateCredentialKeys) and `buildCredentialUpdate`
 *     (UpdateCredentials) produce the correct credential set +
 *     threshold + indices, with no signing and no broadcast — the
 *     digest is independently recomputed from the signable JSON and
 *     signed by a fixture recovery keypair off-band,
 *   - agent-key compromise simulation (pause blocks signing
 *     immediately; the recovery path stays usable; the owner rotates
 *     the credential key and re-activates only with chain evidence via
 *     `verifyCredentialKey` + `confirmKeyRotationVerified`),
 *   - off-chain suspension versus confirmed on-chain revocation (the
 *     two states are distinct, separately recorded, and never
 *     conflated; on-chain revocation is claimed only with chain
 *     evidence via `recordOnChainRevocation`),
 *   - recovery metadata persistence (credential ids stored lowercased,
 *     bad ids refused, legacy-DB migration defaults to null, missing
 *     ids fail closed, re-provision resets them).
 *
 * Offline. No broadcast, no funding, no settlement. The only "signing"
 * is with in-test fixture keypairs (Ed25519, generated per run, never
 * stored) and with the manager's in-memory key store. No production
 * private key is generated or stored anywhere.
 */

import { eq, ok, notOk } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign, verify as edVerify, createPublicKey } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress, AccountTransactionV0, Energy, Payload, SequenceNumber, Transaction, TransactionExpiry, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { InMemoryWalletKeyStore, type WalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import {
  buildCredentialKeyRotation,
  buildCredentialUpdate,
  verifyCredentialKey,
  verifyRecoveryCredential,
  type CredentialDeploymentInfo,
} from '../src/pairing/agentCredentialDeployment.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const SENDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const OTHER_ACCOUNT = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
const AGENT_KEY = '11'.repeat(32);
const RECOVERY_KEY = '22'.repeat(32);
const OTHER_KEY = '33'.repeat(32);
const NEW_KEY = '44'.repeat(32);
const AGENT_CRED_ID = 'aa'.repeat(48);
const RECOVERY_CRED_ID = 'bb'.repeat(48);
const OTHER_CRED_ID = 'cc'.repeat(48);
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
function managerWith(keyStore: WalletKeyStore = new InMemoryWalletKeyStore()) {
  const store = new WalletStore({ path: ':memory:' });
  const mgr = new AgenticWalletManager({ store, keyStore, now: () => 1_000_000_000_000 });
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

/** Structurally complete signed-CDI stub for `buildCredentialUpdate` (the SDK's serializer reads every field below). */
function fakeCdi(credId: string, verifyKeyHex: string): CredentialDeploymentInfo {
  return {
    credId,
    credentialPublicKeys: { keys: { 0: { schemeId: 'Ed25519', verifyKey: verifyKeyHex } }, threshold: 1 },
    ipIdentity: 0,
    revocationThreshold: 1,
    arData: {},
    policy: { validTo: '2040-01', createdAt: '2026-01', revealedAttributes: {} },
    proofs: '',
  } as unknown as CredentialDeploymentInfo;
}

/** JSON.stringify that tolerates the bigints the SDK's toJSON returns (nonce, energy). */
function stringifyBigint(v: unknown): string {
  return JSON.stringify(v, (_k, val) => typeof val === 'bigint' ? val.toString() : val);
}

function rotationInput(overrides: Record<string, unknown> = {}) {
  return {
    accountAddress: SENDER,
    agentCredentialId: AGENT_CRED_ID,
    agentCredentialIndex: 0,
    newAgentPublicKeyHex: NEW_KEY,
    currentAgentPublicKeyHex: AGENT_KEY,
    recoveryPublicKeyHex: RECOVERY_KEY,
    chain: { nonce: 5n, expiryEpochSeconds: NOW + 3600, currentNumberOfCredentials: 2n },
    network: CAIP2,
    genesisHash: GENESIS,
    now: () => NOW * 1000,
    ...overrides,
  } as Parameters<typeof buildCredentialKeyRotation>[0];
}

function updateInput(overrides: Record<string, unknown> = {}) {
  return {
    accountAddress: SENDER,
    agentCredentialIndex: 0,
    recoveryCredentialIndex: 1,
    currentCredentials: [{ index: 0, credId: AGENT_CRED_ID }],
    newCredentials: [{ index: 1, cdi: fakeCdi(RECOVERY_CRED_ID, RECOVERY_KEY) }],
    newThreshold: 1,
    chain: { nonce: 5n, expiryEpochSeconds: NOW + 3600, currentNumberOfCredentials: 1n },
    network: CAIP2,
    genesisHash: GENESIS,
    now: () => NOW * 1000,
    ...overrides,
  } as Parameters<typeof buildCredentialUpdate>[0];
}

function signArgs(walletId: string, agent = '1004') {
  return { walletId, agentId: agent, ownerWalletAddress: SENDER, network: CAIP2, digest: DIGEST, params: {} };
}

// ── A. independent recovery credential ─────────────────────────────────────

test('01. recovery key is different key material from the agent key and is recorded as a public key only', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  const recovery = makeFixtureKeypair();
  notOk(recovery.publicKeyHex === w.signingPublicKeyHex, 'recovery key differs from the agent key');
  const r = mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', {
    credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: recovery.publicKeyHex,
    agentCredentialId: AGENT_CRED_ID, recoveryCredentialId: RECOVERY_CRED_ID,
  });
  eq(r.ok, true, 'deployment recorded');
  const back = mgr.get(w.walletId)!;
  eq(back.recoveryPublicKeyHex, recovery.publicKeyHex, 'recovery PUBLIC key stored');
  eq(back.agentCredentialId, AGENT_CRED_ID, 'agent credential id stored');
  eq(back.recoveryCredentialId, RECOVERY_CRED_ID, 'recovery credential id stored');
  // No private key material anywhere on the record: the only key fields
  // are public keys / ids.
  const recordJson = JSON.stringify(back);
  notOk(recordJson.includes(recovery.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('hex').slice(0, 32)), 'recovery private key is not on the record');
});

test('02. the recovery key is never in the signing service', async () => {
  const keyStore = new InMemoryWalletKeyStore();
  const { mgr } = managerWith(keyStore);
  const w = await provision(mgr);
  const recovery = makeFixtureKeypair();
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', {
    credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: recovery.publicKeyHex,
    agentCredentialId: AGENT_CRED_ID, recoveryCredentialId: RECOVERY_CRED_ID,
  });
  const state = keyStore.keyState(w.walletId);
  eq(state.publicKeyHex, w.signingPublicKeyHex, 'key store holds the agent key');
  notOk(state.publicKeyHex === recovery.publicKeyHex, 'key store does not hold the recovery key');
  eq(state.pendingPublicKeyHex, null, 'no pending key');
  // The key store has no way to sign as the recovery key: loading the
  // wallet's signer yields the agent key, never the recovery key.
  const signer = keyStore.load(w.walletId)!;
  eq(signer.publicKeyHex, w.signingPublicKeyHex, 'loaded signer is the agent key');
  notOk(signer.publicKeyHex === recovery.publicKeyHex, 'loaded signer is not the recovery key');
});

test('03. Agent A and Agent B never share a key, signer, address, or recovery credential', async () => {
  const { mgr } = managerWith();
  const wA = await provision(mgr, '1004');
  const wB = await provision(mgr, '1005');
  notOk(wA.walletId === wB.walletId, 'different wallet ids');
  notOk(wA.signingPublicKeyHex === wB.signingPublicKeyHex, 'different agent keys');
  mgr.recordFunding(wA.walletId, 1000n, SENDER);
  mgr.recordFunding(wB.walletId, 1000n, OTHER_ACCOUNT);
  const a = mgr.get(wA.walletId)!;
  const b = mgr.get(wB.walletId)!;
  notOk(a.accountAddress === b.accountAddress, 'different account addresses');
  // A's recovery key does not verify on B's account.
  const recoveryA = makeFixtureKeypair();
  const v = await verifyCredentialKey({
    accountAddress: OTHER_ACCOUNT,
    credentialIndex: 0,
    expectedPublicKeyHex: recoveryA.publicKeyHex,
    client: { getAccountInfo: async () => stubInfo(OTHER_ACCOUNT, 1, { 0: credEntry(b.signingPublicKeyHex), 1: credEntry(OTHER_KEY) }) },
  });
  eq(v.verified, false, 'A recovery key does not verify on B account');
  eq(v.reason, 'key_mismatch', 'mismatch reason');
  // And B's wallet will not sign for A's agent id.
  const cross = mgr.signDigest({ ...signArgs(wB.walletId, '1005'), agentId: '1004' });
  eq(cross.ok, false, 'cross-agent signing refused');
  eq((cross as { reason: string }).reason, 'agent_mismatch', 'agent_mismatch reason');
});

test('04. an agent signature verifies against the agent key only — not the recovery key, not the other agent key', async () => {
  const { mgr } = managerWith();
  const wA = await provision(mgr, '1004');
  const wB = await provision(mgr, '1005');
  const recoveryA = makeFixtureKeypair();
  const signed = mgr.signDigest(signArgs(wA.walletId, '1004'));
  if (!signed.ok) throw new Error(`sign failed: ${(signed as { reason: string }).reason}`);
  const sigHex = signed.signature[0][0];
  eq(signed.publicKeyHex, wA.signingPublicKeyHex, 'signature reports the agent key');
  ok(verifyAgainst(wA.signingPublicKeyHex, DIGEST, sigHex), 'signature verifies against the agent key');
  notOk(verifyAgainst(recoveryA.publicKeyHex, DIGEST, sigHex), 'signature does not verify against the recovery key');
  notOk(verifyAgainst(wB.signingPublicKeyHex, DIGEST, sigHex), 'signature does not verify against the other agent key');
});

// ── B. owner / account binding ────────────────────────────────────────────

test('05. verifyRecoveryCredential: verified only for the right account, threshold 1, recovery key at index 1', async () => {
  const v = await verifyRecoveryCredential({
    accountAddress: SENDER,
    expectedRecoveryPublicKeyHex: RECOVERY_KEY,
    agentCredentialIndex: 0,
    client: { getAccountInfo: async () => stubInfo(SENDER, 1, { 0: credEntry(AGENT_KEY), 1: credEntry(RECOVERY_KEY) }) },
  });
  eq(v.verified, true, 'verified');
  eq(v.evidence.credentialCount, 2, 'two credentials');
  eq(v.evidence.threshold, 1, 'threshold 1');
  eq(v.evidence.recoveryIndex, 1, 'recovery index 1');
  eq(v.evidence.matchesExpected, true, 'key matches');
});

test('06. verifyRecoveryCredential refuses wrong account, wrong key, wrong index, wrong threshold', async () => {
  const base = {
    accountAddress: SENDER,
    expectedRecoveryPublicKeyHex: RECOVERY_KEY,
    agentCredentialIndex: 0,
  };
  const wrongAccount = await verifyRecoveryCredential({
    ...base,
    client: { getAccountInfo: async () => stubInfo(OTHER_ACCOUNT, 1, { 0: credEntry(AGENT_KEY), 1: credEntry(RECOVERY_KEY) }) },
  });
  eq(wrongAccount.verified, false, 'wrong account refused');
  eq(wrongAccount.reason, 'account_mismatch', 'account_mismatch');
  const wrongKey = await verifyRecoveryCredential({
    ...base,
    client: { getAccountInfo: async () => stubInfo(SENDER, 1, { 0: credEntry(AGENT_KEY), 1: credEntry(OTHER_KEY) }) },
  });
  eq(wrongKey.verified, false, 'wrong recovery key refused');
  eq(wrongKey.reason, 'recovery_key_mismatch', 'recovery_key_mismatch');
  const wrongIndex = await verifyRecoveryCredential({
    ...base, agentCredentialIndex: 1,
    client: { getAccountInfo: async () => stubInfo(SENDER, 1, { 0: credEntry(AGENT_KEY), 1: credEntry(RECOVERY_KEY) }) },
  });
  eq(wrongIndex.verified, false, 'recovery credential at the wrong index refused');
  eq(wrongIndex.reason, 'recovery_credential_missing', 'recovery_credential_missing');
  const wrongThreshold = await verifyRecoveryCredential({
    ...base,
    client: { getAccountInfo: async () => stubInfo(SENDER, 2, { 0: credEntry(AGENT_KEY), 1: credEntry(RECOVERY_KEY) }) },
  });
  eq(wrongThreshold.verified, false, 'threshold 2 refused');
  eq(wrongThreshold.reason, 'threshold_mismatch', 'threshold_mismatch');
});

test('07. verifyCredentialKey: verified for the right credential, refused for wrong account / index / key / missing account', async () => {
  const client = { getAccountInfo: async () => stubInfo(SENDER, 1, { 0: credEntry(AGENT_KEY), 1: credEntry(RECOVERY_KEY) }) };
  const good = await verifyCredentialKey({ accountAddress: SENDER, credentialIndex: 0, expectedPublicKeyHex: AGENT_KEY, client });
  eq(good.verified, true, 'agent key verified at index 0');
  eq(good.evidence.publicKeyHex, AGENT_KEY.toLowerCase(), 'evidence carries the key');
  const wrongAccount = await verifyCredentialKey({
    accountAddress: SENDER, credentialIndex: 0, expectedPublicKeyHex: AGENT_KEY,
    client: { getAccountInfo: async () => stubInfo(OTHER_ACCOUNT, 1, { 0: credEntry(AGENT_KEY), 1: credEntry(RECOVERY_KEY) }) },
  });
  eq(wrongAccount.verified, false, 'wrong account refused');
  eq(wrongAccount.reason, 'account_mismatch', 'account_mismatch');
  const wrongIndex = await verifyCredentialKey({ accountAddress: SENDER, credentialIndex: 5, expectedPublicKeyHex: AGENT_KEY, client });
  eq(wrongIndex.verified, false, 'missing index refused');
  eq(wrongIndex.reason, 'credential_missing', 'credential_missing');
  const wrongKey = await verifyCredentialKey({ accountAddress: SENDER, credentialIndex: 0, expectedPublicKeyHex: OTHER_KEY, client });
  eq(wrongKey.verified, false, 'wrong key refused');
  eq(wrongKey.reason, 'key_mismatch', 'key_mismatch');
  const missing = await verifyCredentialKey({
    accountAddress: SENDER, credentialIndex: 0, expectedPublicKeyHex: AGENT_KEY,
    client: { getAccountInfo: async () => null },
  });
  eq(missing.verified, false, 'missing account refused');
  eq(missing.reason, 'account_not_found', 'account_not_found');
  const ambiguous = await verifyCredentialKey({
    accountAddress: SENDER, credentialIndex: 0, expectedPublicKeyHex: AGENT_KEY,
    client: { getAccountInfo: async () => stubInfo(SENDER, 1, { 0: credEntry(null, { keys: { 0: null } }) }) },
  });
  eq(ambiguous.verified, false, 'null key entry is ambiguous, never a match');
  eq(ambiguous.reason, 'ambiguous_credential_keys', 'ambiguous_credential_keys');
});

// ── C. credential-update preparation ──────────────────────────────────────

test('08. buildCredentialKeyRotation: correct payload, energies, signer index 0, digest, and a signable that rebuilds', () => {
  const r = buildCredentialKeyRotation(rotationInput());
  if (!r.ok) throw new Error(`build failed: ${r.reason} ${r.detail ?? ''}`);
  const b = r.build;
  eq(b.operation, 'rotate_credential_keys', 'operation');
  eq(b.accountAddress, SENDER, 'account');
  eq(b.nonce, 5n, 'nonce recorded');
  eq(b.expiryEpochSeconds, NOW + 3600, 'expiry recorded');
  eq(b.signingCredentialIndex, 0, 'signed by the credential being rotated (index 0) — the recovery credential cannot sign this operation (CredentialHolderDidNotSign)');
  eq(b.baseEnergyNRG, 1100n, 'base energy 1100 NRG (2 current credentials, 1 key)');
  eq(b.totalEnergyNRG, 1345n, 'total energy 1345 NRG (base + 1 signature)');
  ok(b.totalEnergyNRG > b.baseEnergyNRG, 'total exceeds base');
  eq(b.signDigestHex.length, 64, 'digest is 32 bytes');
  eq(b.serializedPayloadHex.length, 170, 'serialized payload is 85 bytes');
  eq(b.rotatedCredential.index, 0, 'rotates credential 0');
  eq(b.rotatedCredential.credId, AGENT_CRED_ID, 'rotates the stored agent credential id');
  eq(b.rotatedCredential.newPublicKeyHex, NEW_KEY.toLowerCase(), 'new key recorded');
  // The signable JSON is hand-built in the SDK's shape (web-sdk v12's
  // Transaction.toJSON throws for type 13 — see the module doc).
  const sj = b.signableJson as { version: number; signature: unknown; header: Record<string, unknown>; payload: Record<string, unknown> };
  eq(sj.version, 0, 'signable version 0');
  eq(JSON.stringify(sj.signature), '{}', 'signature placeholder is empty');
  eq(sj.header['sender'], SENDER, 'header sender');
  eq(sj.header['nonce'], 5n, 'header nonce');
  eq(sj.header['expiry'], NOW + 3600, 'header expiry');
  eq(sj.header['executionEnergyAmount'], 1100n, 'header energy is the base energy');
  eq(sj.header['numSignatures'], 1, 'one signature');
  eq(sj.payload['type'], 'updateCredentialKeys', 'payload kind string');
  eq(sj.payload['credId'], AGENT_CRED_ID, 'payload credential id');
  // The serialized payload deserializes back to the same credential.
  const deser = Payload.deserialize(Buffer.from(b.serializedPayloadHex, 'hex'));
  eq(deser.type, 13, 'deserialized type is UpdateCredentialKeys (13)');
  eq((deser as { credId: { toString(): string } }).credId.toString(), AGENT_CRED_ID, 'deserialized credential id matches');
  // No transaction hash anywhere on the build.
  notOk('txHash' in b, 'build carries no transaction hash');
});

test('08b. buildCredentialKeyRotation: the credential being rotated always signs (CredentialHolderDidNotSign guard)', () => {
  // Regression guard for the live 2026-11-24 rejection (tx c54c5c69…):
  // a rotation of index 0 signed by credential 1 was finalized as FAILED
  // with CredentialHolderDidNotSign. The signer is ALWAYS the credential
  // being rotated — never the other credential.
  const r0 = buildCredentialKeyRotation(rotationInput());
  if (!r0.ok) throw new Error(`build failed: ${r0.reason}`);
  eq(r0.build.signingCredentialIndex, 0, 'rotating index 0 is signed by credential 0');
  const r1 = buildCredentialKeyRotation(rotationInput({ agentCredentialIndex: 1 }));
  if (!r1.ok) throw new Error(`build failed: ${r1.reason}`);
  eq(r1.build.signingCredentialIndex, 1, 'rotating index 1 is signed by credential 1');
  // A signature from the recovery key does not verify against the agent
  // key: the node would reject it with CredentialHolderDidNotSign.
  const recovery = makeFixtureKeypair();
  const digestBytes = Buffer.from(r0.build.signDigestHex, 'hex');
  const recoverySig = edSign(null, digestBytes, recovery.privateKey).toString('hex');
  notOk(verifyAgainst(AGENT_KEY, digestBytes, recoverySig), 'recovery-key signature does not verify against the agent key');
  // And the agent key's own signature verifies against the agent key.
  const oldAgent = makeFixtureKeypair();
  const agentSig = edSign(null, digestBytes, oldAgent.privateKey).toString('hex');
  ok(verifyAgainst(oldAgent.publicKeyHex, digestBytes, agentSig), 'the credential being rotated signs its own digest');
  notOk(verifyAgainst(RECOVERY_KEY, digestBytes, agentSig), 'the rotated credential signature does not verify against the recovery key');
});

test('09. rotation digest recomputes independently and the prepared transaction is submittable (out-of-band signature)', () => {
  const r = buildCredentialKeyRotation(rotationInput());
  if (!r.ok) throw new Error(`build failed: ${r.reason}`);
  const b = r.build;
  // Rebuild the signable from the build's own outputs only (payload
  // bytes + header fields) — this is the reconstruction path, since
  // Transaction.signableFromJSON cannot read a type-13 signable back.
  const payload = Payload.deserialize(Buffer.from(b.serializedPayloadHex, 'hex'));
  const signable = new Transaction.Builder({ executionEnergyAmount: Energy.create(b.baseEnergyNRG) }, payload)
    .addMetadata({
      sender: AccountAddress.fromBase58(b.accountAddress),
      nonce: SequenceNumber.create(b.nonce),
      expiry: TransactionExpiry.fromEpochSeconds(b.expiryEpochSeconds),
    })
    .build();
  const recomputed = AccountTransactionV0.signDigest(
    Transaction.preFinalized(signable) as AccountTransactionV0.Unsigned,
  );
  eq(Buffer.from(recomputed).toString('hex'), b.signDigestHex, 'rebuilt signable digests to the same value');
  // The OLD agent key signs the digest out of band (it is the credential
  // being rotated, so it is the only signer the node accepts); the
  // signature is attached at credential index 0, the transaction
  // finalizes, and it serializes as a submittable block item — the
  // prepared transaction is real. A recovery-key signature here is the
  // CredentialHolderDidNotSign failure, so it must not verify against
  // the agent key.
  const oldAgent = makeFixtureKeypair();
  const digestBytes = Buffer.from(b.signDigestHex, 'hex');
  const sig = edSign(null, digestBytes, oldAgent.privateKey).toString('hex');
  ok(verifyAgainst(oldAgent.publicKeyHex, digestBytes, sig), 'the credential being rotated signs the rotation digest');
  notOk(verifyAgainst(RECOVERY_KEY, digestBytes, sig), 'recovery key does not verify the rotation signature');
  notOk(verifyAgainst(OTHER_KEY, digestBytes, sig), 'an unrelated key does not verify the rotation signature');
  const signed = Transaction.addSignature(signable, { 0: { 0: sig } });
  const finalized = Transaction.finalize(signed);
  const blockItem = Transaction.serializeBlockItem(finalized);
  ok(blockItem.length > 0, 'finalized block item serializes');
  eq(Transaction.getAccountTransactionHash(finalized).length, 32, 'transaction hash is 32 bytes');
});

test('10. buildCredentialKeyRotation refuses bad inputs, each with its own reason', () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['new key equals current key', { newAgentPublicKeyHex: AGENT_KEY }, 'new_key_equals_current_key'],
    ['new key equals recovery key', { newAgentPublicKeyHex: RECOVERY_KEY }, 'new_key_equals_recovery_key'],
    ['bad credential id (64 hex)', { agentCredentialId: 'aa'.repeat(32) }, 'credential_id_invalid'],
    ['bad account address', { accountAddress: 'not-an-address' }, 'account_address_invalid'],
    ['wrong network', { network: 'ccd:9dd9ca4d19e226758712a41c0c9a6c2a9c4a4d1a3c2b1a0e9d8c7b6a5f4e3d2c1' }, 'network_mismatch'],
    ['wrong genesis', { genesisHash: '00'.repeat(32) }, 'genesis_mismatch'],
    ['negative nonce', { chain: { nonce: -1n, expiryEpochSeconds: NOW + 3600, currentNumberOfCredentials: 2n } }, 'nonce_invalid'],
    ['expiry in the past', { chain: { nonce: 5n, expiryEpochSeconds: NOW + 30, currentNumberOfCredentials: 2n } }, 'expiry_in_past'],
    ['expiry too far', { chain: { nonce: 5n, expiryEpochSeconds: NOW + 86401, currentNumberOfCredentials: 2n } }, 'expiry_too_far'],
    ['index out of range', { agentCredentialIndex: 26 }, 'credential_index_out_of_range'],
    ['credential count cannot contain the index', { agentCredentialIndex: 1, chain: { nonce: 5n, expiryEpochSeconds: NOW + 3600, currentNumberOfCredentials: 1n } }, 'current_credentials_invalid'],
    ['bad new key', { newAgentPublicKeyHex: 'zz' }, 'new_key_invalid'],
    ['bad current key', { currentAgentPublicKeyHex: 'zz' }, 'current_key_invalid'],
    ['bad recovery key', { recoveryPublicKeyHex: 'zz' }, 'recovery_key_invalid'],
  ];
  for (const [label, overrides, reason] of cases) {
    const r = buildCredentialKeyRotation(rotationInput(overrides));
    eq(r.ok, false, `${label}: refused`);
    eq((r as { reason: string }).reason, reason, `${label}: reason ${reason}`);
  }
});

test('11. buildCredentialUpdate (add recovery): correct resulting set, threshold, indices, digest', () => {
  const r = buildCredentialUpdate(updateInput());
  if (!r.ok) throw new Error(`build failed: ${r.reason} ${r.detail ?? ''}`);
  const b = r.build;
  eq(b.operation, 'update_credentials', 'operation');
  eq(b.accountAddress, SENDER, 'account');
  eq(JSON.stringify(b.addedIndexes), JSON.stringify([1]), 'adds index 1');
  eq(JSON.stringify(b.removedCredentialIds), JSON.stringify([]), 'removes nothing');
  eq(b.resultingCredentials.count, 2, 'resulting count 2');
  eq(JSON.stringify(b.resultingCredentials.indexes), JSON.stringify([0, 1]), 'resulting indexes [0, 1]');
  eq(b.resultingCredentials.threshold, 1, 'resulting threshold 1');
  eq(b.resultingCredentials.recoveryCredentialPresent, true, 'recovery present after the add');
  ok(b.totalEnergyNRG > b.baseEnergyNRG, 'total exceeds base');
  ok(b.baseEnergyNRG > 0n, 'base energy positive');
  eq(b.signDigestHex.length, 64, 'digest is 32 bytes');
  const signable2 = Transaction.signableFromJSON(b.signableJson);
  eq(stringifyBigint(Transaction.toJSON(signable2)), stringifyBigint(b.signableJson), 'signable JSON round-trips');
  const recomputed = AccountTransactionV0.signDigest(
    Transaction.preFinalized(signable2) as AccountTransactionV0.Unsigned,
  );
  eq(Buffer.from(recomputed).toString('hex'), b.signDigestHex, 'digest recomputes independently');
});

test('12. buildCredentialUpdate refuses to remove credential index 0 (credential_zero_immutable)', () => {
  const r = buildCredentialUpdate(updateInput({
    currentCredentials: [{ index: 0, credId: AGENT_CRED_ID }, { index: 1, credId: RECOVERY_CRED_ID }],
    newCredentials: [],
    removeCredentialIds: [AGENT_CRED_ID],
    chain: { nonce: 5n, expiryEpochSeconds: NOW + 3600, currentNumberOfCredentials: 2n },
  }));
  eq(r.ok, false, 'removing index 0 refused');
  eq((r as { reason: string }).reason, 'credential_zero_immutable', 'credential_zero_immutable');
});

test('13. buildCredentialUpdate refuses removing the last recovery credential — unless a replacement is added', () => {
  const base = {
    currentCredentials: [{ index: 0, credId: AGENT_CRED_ID }, { index: 1, credId: RECOVERY_CRED_ID }],
    newCredentials: [],
    removeCredentialIds: [RECOVERY_CRED_ID],
    chain: { nonce: 5n, expiryEpochSeconds: NOW + 3600, currentNumberOfCredentials: 2n },
  };
  const refused = buildCredentialUpdate(updateInput(base));
  eq(refused.ok, false, 'removing the recovery credential without a replacement refused');
  eq((refused as { reason: string }).reason, 'would_remove_last_recovery', 'would_remove_last_recovery');
  const replaced = buildCredentialUpdate(updateInput({
    ...base,
    newCredentials: [{ index: 1, cdi: fakeCdi(OTHER_CRED_ID, OTHER_KEY) }],
  }));
  if (!replaced.ok) throw new Error(`replacement build failed: ${replaced.reason} ${replaced.detail ?? ''}`);
  eq(JSON.stringify(replaced.build.resultingCredentials.indexes), JSON.stringify([0, 1]), 'replacement keeps indexes [0, 1]');
  eq(replaced.build.resultingCredentials.recoveryCredentialPresent, true, 'recovery present after replacement');
});

test('14. buildCredentialUpdate refuses bad thresholds, count mismatches, index collisions, and bad CDIs', () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['threshold 0', { newThreshold: 0 }, 'threshold_invalid'],
    ['threshold above the resulting count', { newThreshold: 3 }, 'threshold_invalid'],
    ['chain count mismatch', { chain: { nonce: 5n, expiryEpochSeconds: NOW + 3600, currentNumberOfCredentials: 2n } }, 'current_credentials_invalid'],
    ['new index collides with an existing credential', { newCredentials: [{ index: 0, cdi: fakeCdi(RECOVERY_CRED_ID, RECOVERY_KEY) }] }, 'credential_index_already_used'],
    ['removing a credential that is not on the account', { removeCredentialIds: [OTHER_CRED_ID], newCredentials: [] }, 'current_credentials_invalid'],
    ['new CDI with a bad credential id', { newCredentials: [{ index: 1, cdi: fakeCdi('bb'.repeat(32), RECOVERY_KEY) }] }, 'new_credential_invalid'],
    ['new CDI with a bad key', { newCredentials: [{ index: 1, cdi: fakeCdi(RECOVERY_CRED_ID, 'zz') }] }, 'new_credential_invalid'],
    ['recovery index is not agent index + 1', { recoveryCredentialIndex: 2 }, 'credential_index_invalid'],
    ['bad removal id', { removeCredentialIds: ['zz'], newCredentials: [] }, 'credential_id_invalid'],
  ];
  for (const [label, overrides, reason] of cases) {
    const r = buildCredentialUpdate(updateInput(overrides));
    eq(r.ok, false, `${label}: refused`);
    eq((r as { reason: string }).reason, reason, `${label}: reason ${reason}`);
  }
});

test('15. neither builder signs, broadcasts, or carries a transaction hash', () => {
  const rot = buildCredentialKeyRotation(rotationInput());
  const upd = buildCredentialUpdate(updateInput());
  if (!rot.ok || !upd.ok) throw new Error('builds failed');
  for (const [label, build] of [['rotation', rot.build], ['update', upd.build]] as const) {
    // The signable JSON legitimately carries an EMPTY signature
    // placeholder (`{}`) — that is the SDK's unsigned shape, not a
    // signature. What must be absent is any signature CONTENT and any
    // transaction hash.
    eq(JSON.stringify((build.signableJson as { signature: unknown }).signature), '{}', `${label}: signature placeholder is empty`);
    notOk('txHash' in build, `${label}: no transaction hash`);
    notOk('transactionHash' in build, `${label}: no transaction hash (alt)`);
  }
});

// ── D. agent-key compromise simulation ─────────────────────────────────────

test('16. credential ids are recorded lowercased and fail closed on a bad id', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  const bad = mgr.recordDeploymentStatus(w.walletId, 'step1_deployed', { agentCredentialId: 'aa'.repeat(32) });
  eq(bad.ok, false, '64-hex credential id refused');
  eq(bad.reason, 'credential_id_invalid', 'credential_id_invalid');
  const good = mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', {
    credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY,
    agentCredentialId: AGENT_CRED_ID.toUpperCase(), recoveryCredentialId: RECOVERY_CRED_ID.toUpperCase(),
  });
  eq(good.ok, true, '96-hex credential ids accepted');
  const back = mgr.get(w.walletId)!;
  eq(back.agentCredentialId, AGENT_CRED_ID, 'agent credential id stored lowercased');
  eq(back.recoveryCredentialId, RECOVERY_CRED_ID, 'recovery credential id stored lowercased');
});

test('17. compromise: pause blocks signing immediately and names who authorized it and why', async () => {
  const { store, mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1000n, SENDER);
  const before = mgr.signDigest(signArgs(w.walletId));
  eq(before.ok, true, 'signs before the pause');
  const p = mgr.pause(w.walletId, { reason: 'agent key compromised', authorizedBy: SENDER });
  eq(p.ok, true, 'paused');
  eq(mgr.get(w.walletId)!.status, 'paused', 'wallet status paused');
  const events = store.events(w.walletId);
  const pausedEvent = events.find((e) => e.event === 'wallet_paused')!;
  ok(pausedEvent.detail.includes('reason=agent key compromised'), 'pause event names the reason');
  ok(pausedEvent.detail.includes(`authorizedBy=${SENDER}`), 'pause event names who authorized it');
  const after = mgr.signDigest(signArgs(w.walletId));
  eq(after.ok, false, 'signing refused after the pause');
  eq((after as { reason: string }).reason, 'wallet_paused', 'wallet_paused');
});

test('18. compromise: rotate on the paused wallet, build the rotation, sign its digest with the OLD agent key', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1000n, SENDER);
  const recovery = makeFixtureKeypair();
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', {
    credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: recovery.publicKeyHex,
    agentCredentialId: AGENT_CRED_ID, recoveryCredentialId: RECOVERY_CRED_ID,
  });
  const oldKey = mgr.get(w.walletId)!.signingPublicKeyHex;
  mgr.pause(w.walletId, { reason: 'agent key compromised', authorizedBy: SENDER });
  const rotated = mgr.rotate(w.walletId);
  if (!rotated.ok) throw new Error(`rotate failed: ${rotated.reason}`);
  notOk(rotated.publicKeyHex === oldKey, 'pending key differs from the compromised key');
  eq(rotated.previousPublicKeyHex, oldKey, 'previous key is the compromised key');
  const built = buildCredentialKeyRotation({
    accountAddress: SENDER,
    agentCredentialId: AGENT_CRED_ID,
    agentCredentialIndex: 0,
    newAgentPublicKeyHex: rotated.publicKeyHex,
    currentAgentPublicKeyHex: oldKey,
    recoveryPublicKeyHex: recovery.publicKeyHex,
    chain: { nonce: 7n, expiryEpochSeconds: NOW + 3600, currentNumberOfCredentials: 2n },
    network: CAIP2,
    genesisHash: GENESIS,
    now: () => NOW * 1000,
  });
  if (!built.ok) throw new Error(`rotation build failed: ${built.reason} ${built.detail ?? ''}`);
  eq(built.build.signingCredentialIndex, 0, 'signed by the credential being rotated (index 0)');
  // The OLD agent key signs out of band — it is the credential being
  // rotated, so it is the only signer the node accepts. The recovery key
  // cannot authorize this operation (CredentialHolderDidNotSign): a
  // recovery-key signature must not verify against the old key.
  // (The fixture old-agent keypair stands in for the manager's old key,
  // whose private key lives in the key store, not in this test.)
  const oldAgent = makeFixtureKeypair();
  const digestBytes = Buffer.from(built.build.signDigestHex, 'hex');
  const sig = edSign(null, digestBytes, oldAgent.privateKey).toString('hex');
  ok(verifyAgainst(oldAgent.publicKeyHex, digestBytes, sig), 'old agent key authorizes the rotation digest');
  notOk(verifyAgainst(recovery.publicKeyHex, digestBytes, sig), 'recovery key does not authorize it');
  const recoverySig = edSign(null, digestBytes, recovery.privateKey).toString('hex');
  notOk(verifyAgainst(oldAgent.publicKeyHex, digestBytes, recoverySig), 'recovery-key signature does not verify against the old agent key (CredentialHolderDidNotSign guard)');
});

test('19. compromise: verifyCredentialKey distinguishes the new key from the old key on chain', async () => {
  const newKey = NEW_KEY;
  const client = {
    getAccountInfo: async () => stubInfo(SENDER, 1, { 0: credEntry(newKey), 1: credEntry(RECOVERY_KEY) }),
  };
  const after = await verifyCredentialKey({ accountAddress: SENDER, credentialIndex: 0, expectedPublicKeyHex: newKey, client });
  eq(after.verified, true, 'new key verified on chain after the rotation');
  const oldStillThere = await verifyCredentialKey({ accountAddress: SENDER, credentialIndex: 0, expectedPublicKeyHex: AGENT_KEY, client });
  eq(oldStillThere.verified, false, 'old key no longer on chain');
  eq(oldStillThere.reason, 'key_mismatch', 'key_mismatch for the old key');
});

test('20. compromise: wrong rotation evidence is refused and the pending key is NOT promoted', async () => {
  const { keyStore, mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', {
    credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY,
    agentCredentialId: AGENT_CRED_ID, recoveryCredentialId: RECOVERY_CRED_ID,
  });
  const oldKey = mgr.get(w.walletId)!.signingPublicKeyHex;
  mgr.pause(w.walletId, { reason: 'agent key compromised', authorizedBy: SENDER });
  const rotated = mgr.rotate(w.walletId);
  if (!rotated.ok) throw new Error(`rotate failed: ${rotated.reason}`);
  const pending = rotated.publicKeyHex;
  const cases: Array<[string, { accountAddress: string; credentialIndex: number; expectedPublicKeyHex: string; verified: boolean }, string]> = [
    ['unverified evidence', { accountAddress: SENDER, credentialIndex: 0, expectedPublicKeyHex: pending, verified: false }, 'rotation_not_verified'],
    ['wrong account', { accountAddress: OTHER_ACCOUNT, credentialIndex: 0, expectedPublicKeyHex: pending, verified: true }, 'account_mismatch'],
    ['wrong credential index', { accountAddress: SENDER, credentialIndex: 1, expectedPublicKeyHex: pending, verified: true }, 'credential_index_mismatch'],
    ['wrong key (the old key)', { accountAddress: SENDER, credentialIndex: 0, expectedPublicKeyHex: oldKey, verified: true }, 'key_mismatch'],
  ];
  for (const [label, evidence, reason] of cases) {
    const r = mgr.confirmKeyRotationVerified(w.walletId, evidence);
    eq(r.ok, false, `${label}: refused`);
    eq(r.reason, reason, `${label}: reason ${reason}`);
    eq(keyStore.keyState(w.walletId).pendingPublicKeyHex, pending, `${label}: pending key still pending`);
    eq(mgr.get(w.walletId)!.signingPublicKeyHex, oldKey, `${label}: active key unchanged`);
  }
});

test('21. compromise: verified rotation evidence re-activates the wallet with the new key', async () => {
  const { store, keyStore, mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', {
    credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY,
    agentCredentialId: AGENT_CRED_ID, recoveryCredentialId: RECOVERY_CRED_ID,
  });
  const oldKey = mgr.get(w.walletId)!.signingPublicKeyHex;
  mgr.pause(w.walletId, { reason: 'agent key compromised', authorizedBy: SENDER });
  const rotated = mgr.rotate(w.walletId);
  if (!rotated.ok) throw new Error(`rotate failed: ${rotated.reason}`);
  const newKey = rotated.publicKeyHex;
  const confirmed = mgr.confirmKeyRotationVerified(w.walletId, {
    accountAddress: SENDER, credentialIndex: 0, expectedPublicKeyHex: newKey, verified: true,
  });
  eq(confirmed.ok, true, 'verified rotation confirmed');
  const back = mgr.get(w.walletId)!;
  eq(back.status, 'active', 'wallet re-activated');
  eq(back.signingPublicKeyHex, newKey, 'active key is the new key');
  eq(back.pendingSigningPublicKeyHex, null, 'no pending rotation');
  const events = store.events(w.walletId);
  ok(events.some((e) => e.event === 'wallet_key_rotation_verified'), 'verified-rotation event recorded (distinct from the blind confirm event)');
  notOk(events.some((e) => e.event === 'wallet_key_rotation_confirmed'), 'blind confirm event was not used');
  // The pause suspended the key store too; resume clears that marker.
  mgr.resume(w.walletId);
  eq(keyStore.keyState(w.walletId).status, 'active', 'key store resumed');
  const signed = mgr.signDigest(signArgs(w.walletId));
  if (!signed.ok) throw new Error(`sign after recovery failed: ${(signed as { reason: string }).reason}`);
  const sigHex = signed.signature[0][0];
  ok(verifyAgainst(newKey, DIGEST, sigHex), 'new key signs after recovery');
  notOk(verifyAgainst(oldKey, DIGEST, sigHex), 'old key no longer signs');
});

// ── E. off-chain suspension vs confirmed on-chain revocation ───────────────

test('22. revoke is off-chain only: the key store records revoked + onChainRevocation not_confirmed, never confirmed', async () => {
  const { store, keyStore, mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', {
    credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY,
    agentCredentialId: AGENT_CRED_ID, recoveryCredentialId: RECOVERY_CRED_ID,
  });
  const deploymentBefore = mgr.get(w.walletId)!.deploymentStatus;
  const revoked = mgr.revoke(w.walletId, { reason: 'agent key compromised', authorizedBy: SENDER });
  eq(revoked.ok, true, 'revoked');
  eq(mgr.get(w.walletId)!.status, 'revoked', 'wallet revoked');
  const after = mgr.signDigest(signArgs(w.walletId));
  eq(after.ok, false, 'signing refused');
  eq((after as { reason: string }).reason, 'wallet_revoked', 'wallet_revoked');
  const state = keyStore.keyState(w.walletId);
  // The key is KEPT, marked revoked, for audit (it is purged only at
  // re-provision) — so the store keeps recording `revoked` and the
  // wallet can never be silently re-keyed. What the revoke does NOT do
  // is claim anything on chain: onChainRevocation stays not_confirmed.
  eq(state.status, 'revoked', 'key store keeps recording revoked');
  eq(state.publicKeyHex, mgr.get(w.walletId)!.signingPublicKeyHex, 'revoked key kept for audit, not silently dropped');
  eq(state.onChainRevocation, 'not_confirmed', 'on-chain revocation is NOT confirmed by an off-chain revoke');
  const keyEvents = keyStore.events(w.walletId);
  ok(keyEvents.some((e) => e.event === 'key_revoked' && e.detail.includes('onChainRevocation=not_confirmed')), 'key_revoked event records off-chain-only');
  // The wallet record claims nothing on-chain: deployment/recovery state
  // is unchanged by the off-chain revoke.
  eq(mgr.get(w.walletId)!.deploymentStatus, deploymentBefore, 'deployment status unchanged by the off-chain revoke');
  const events = store.events(w.walletId);
  const revokedEvent = events.find((e) => e.event === 'wallet_revoked')!;
  ok(revokedEvent.detail.includes('reason=agent key compromised'), 'revoke event names the reason');
  ok(revokedEvent.detail.includes(`authorizedBy=${SENDER}`), 'revoke event names who authorized it');
});

test('23. on-chain revocation is a separate, evidence-gated state: pending then confirmed', async () => {
  const { keyStore, mgr } = managerWith();
  const w = await provision(mgr);
  mgr.revoke(w.walletId, { reason: 'agent key compromised', authorizedBy: SENDER });
  eq(keyStore.keyState(w.walletId).onChainRevocation, 'not_confirmed', 'starts not_confirmed');
  keyStore.recordOnChainRevocation(w.walletId, 'pending', 'update-credentials tx submitted, hash 00'.slice(0, 64));
  eq(keyStore.keyState(w.walletId).onChainRevocation, 'pending', 'pending after submission (still not confirmed)');
  keyStore.recordOnChainRevocation(w.walletId, 'confirmed', 'finalized in block 51107042');
  eq(keyStore.keyState(w.walletId).onChainRevocation, 'confirmed', 'confirmed only with chain evidence');
  const events = keyStore.events(w.walletId);
  ok(events.some((e) => e.event === 'key_on_chain_revocation' && e.detail.includes('status=confirmed')), 'confirmation event recorded with evidence');
  ok(events.some((e) => e.event === 'key_revoked' && e.detail.includes('onChainRevocation=not_confirmed')), 'off-chain revoke event never claimed an on-chain revocation');
  // The revoke keeps the key store state (status revoked), so
  // recordOnChainRevocation patches it in place — the on-chain
  // revocation is tracked on the revoked wallet, and the wallet record
  // (status revoked) stays the source of truth for the revocation.
  eq(keyStore.keyState(w.walletId).status, 'revoked', 'wallet still revoked while the on-chain state is tracked');
});

test('24. pause leaves every on-chain field untouched', async () => {
  const { keyStore, mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', {
    credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY,
    agentCredentialId: AGENT_CRED_ID, recoveryCredentialId: RECOVERY_CRED_ID,
  });
  const before = mgr.get(w.walletId)!;
  mgr.pause(w.walletId, { reason: 'agent key compromised', authorizedBy: SENDER });
  const after = mgr.get(w.walletId)!;
  eq(after.accountAddress, before.accountAddress, 'account address unchanged');
  eq(after.deploymentStatus, before.deploymentStatus, 'deployment status unchanged');
  eq(after.recoveryCredentialStatus, before.recoveryCredentialStatus, 'recovery status unchanged');
  eq(after.credentialIndex, before.credentialIndex, 'credential index unchanged');
  eq(after.threshold, before.threshold, 'threshold unchanged');
  eq(after.recoveryPublicKeyHex, before.recoveryPublicKeyHex, 'recovery key unchanged');
  eq(after.agentCredentialId, before.agentCredentialId, 'agent credential id unchanged');
  eq(after.recoveryCredentialId, before.recoveryCredentialId, 'recovery credential id unchanged');
  eq(keyStore.keyState(w.walletId).onChainRevocation, 'not_confirmed', 'pause claims no on-chain revocation');
});

test('25. missing recovery metadata fails closed: no credential id, no rotation', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  // A wallet with no deployment recorded has no credential ids.
  const back = mgr.get(w.walletId)!;
  eq(back.agentCredentialId, null, 'agent credential id null before deployment');
  eq(back.recoveryCredentialId, null, 'recovery credential id null before deployment');
  // The rotation builder refuses without a credential id (never assumes one).
  const r = buildCredentialKeyRotation(rotationInput({ agentCredentialId: '' }));
  eq(r.ok, false, 'rotation without a credential id refused');
  eq((r as { reason: string }).reason, 'credential_id_invalid', 'credential_id_invalid');
  // And the update builder refuses without a current credential set.
  const u = buildCredentialUpdate(updateInput({ currentCredentials: [] }));
  eq(u.ok, false, 'update without a current credential set refused');
  eq((u as { reason: string }).reason, 'current_credentials_invalid', 'current_credentials_invalid');
});

// ── F. recovery metadata persistence ────────────────────────────────────────

const LEGACY_SCHEMA = `
CREATE TABLE agent_wallets (
  wallet_id            TEXT PRIMARY KEY,
  agent_id             TEXT NOT NULL,
  owner_wallet_address TEXT NOT NULL,
  network              TEXT NOT NULL,
  genesis_hash         TEXT NOT NULL,
  account_address      TEXT,
  signing_public_key   TEXT NOT NULL,
  status               TEXT NOT NULL,
  funding_status       TEXT NOT NULL,
  balance_micro_ccd    TEXT,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);`;

test('26. legacy DB without the credential-id columns migrates; existing rows get null (never a guessed id)', () => {
  const dir = mkdtempSync(join(tmpdir(), 't-rec-credid-'));
  try {
    const dbPath = join(dir, 'wallets.db');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(LEGACY_SCHEMA);
    legacy.prepare(
      `INSERT INTO agent_wallets (wallet_id, agent_id, owner_wallet_address, network, genesis_hash, account_address, signing_public_key, status, funding_status, balance_micro_ccd, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run('w_legacy', '1004', SENDER, CAIP2, GENESIS, SENDER, AGENT_KEY, 'active', 'funded', '1000', 1000, 1000);
    legacy.close();
    const store = new WalletStore({ path: dbPath });
    try {
      const w = store.get('w_legacy');
      ok(w !== null, 'legacy row still readable');
      eq(w!.agentCredentialId, null, 'agent credential id defaults to null');
      eq(w!.recoveryCredentialId, null, 'recovery credential id defaults to null');
      const pragma = new DatabaseSync(dbPath, { readOnly: true });
      const names = (pragma.prepare('PRAGMA table_info(agent_wallets)').all() as Array<Record<string, unknown>>).map((c) => String(c['name']));
      pragma.close();
      ok(names.includes('agent_credential_id'), 'agent_credential_id column exists after migration');
      ok(names.includes('recovery_credential_id'), 'recovery_credential_id column exists after migration');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('27. credential ids round-trip through save/get and are reset by re-provision', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', {
    credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY,
    agentCredentialId: AGENT_CRED_ID, recoveryCredentialId: RECOVERY_CRED_ID,
  });
  const back = mgr.get(w.walletId)!;
  eq(back.agentCredentialId, AGENT_CRED_ID, 'agent credential id round-trips');
  eq(back.recoveryCredentialId, RECOVERY_CRED_ID, 'recovery credential id round-trips');
  mgr.revoke(w.walletId, { reason: 'agent key compromised', authorizedBy: SENDER });
  const reprovisioned = await provision(mgr);
  eq(reprovisioned.walletId, w.walletId, 'same wallet id after re-provision');
  notOk(reprovisioned.signingPublicKeyHex === w.signingPublicKeyHex, 'fresh keypair after re-provision');
  eq(reprovisioned.agentCredentialId, null, 'agent credential id reset (old account retired)');
  eq(reprovisioned.recoveryCredentialId, null, 'recovery credential id reset (old account retired)');
  eq(reprovisioned.recoveryPublicKeyHex, null, 'recovery key reset');
  eq(reprovisioned.deploymentStatus, 'not_deployed', 'deployment reset');
  eq(reprovisioned.recoveryCredentialStatus, 'not_installed', 'recovery reset');
});

test('28. verified rotation confirmation on a wallet with no account is refused', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  const r = mgr.confirmKeyRotationVerified(w.walletId, {
    accountAddress: SENDER, credentialIndex: 0, expectedPublicKeyHex: NEW_KEY, verified: true,
  });
  eq(r.ok, false, 'refused without an account');
  eq(r.reason, 'account_mismatch', 'account_mismatch (no account on the wallet)');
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
console.log(`\nagent-recovery: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
