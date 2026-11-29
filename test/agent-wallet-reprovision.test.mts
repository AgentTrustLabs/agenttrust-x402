/**
 * Revoke / re-provision / rotate lifecycle tests.
 *
 * Proves: revoke revokes the key at the signing boundary (kept, marked
 * revoked, for audit — the store keeps recording `revoked`, so the wallet
 * can never be silently re-keyed); a later provision for the same tuple
 * re-provisions with a FRESH keypair (same walletId, new public key, old key
 * unusable); the re-provisioned public key persists across restart (this
 * test is load-bearing for the `signing_public_key` upsert fix in
 * `walletStore.ts`); rotation is two-phase — `rotate()` generates a fresh
 * key stored as PENDING while the old key keeps signing, and only
 * `confirmKeyRotation()` promotes it (for a wallet with an on-chain
 * account, after the owner rotates the on-chain credential key via
 * UpdateCredentialKeys); a live wallet whose key is missing fails
 * closed on provision instead of being silently re-keyed.
 *
 * Offline. No node, no transaction, no broadcast.
 */

import { eq, ok, notOk } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign, verify as edVerify, createPublicKey } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const SENDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const RECIPIENT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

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

async function provision(manager: AgenticWalletManager, agent: string) {
  const challenge = createWalletChallenge({ ownerWalletAddress: SENDER, agentId: agent, network: CAIP2, action: 'provision' });
  const key = makeTestKey();
  const signature = await signMessage(AccountAddress.fromBase58(SENDER), challenge.message, key.signer as never);
  return manager.provision({
    ownerWalletAddress: SENDER, agentId: agent, network: CAIP2, genesisHash: GENESIS, pairingId: 'pairing-1',
    challenge, signature, accountInfo: key.accountInfo as never,
  });
}

function managerWith(pairing: PairingStore, keyStore = new InMemoryWalletKeyStore()) {
  const store = new WalletStore({ path: ':memory:' });
  const mgr = new AgenticWalletManager({ store, keyStore, pairingStore: pairing, now: () => 1_000_000_000_000 });
  return { store, keyStore, mgr };
}

function verifySignature(publicKeyHex: string, digest: Uint8Array, sigHex: string): boolean {
  const pubDer = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(publicKeyHex, 'hex')]);
  const pubKey = createPublicKey({ key: pubDer, format: 'der', type: 'spki' });
  return edVerify(null, Buffer.from(digest), pubKey, Buffer.from(sigHex, 'hex'));
}

function signVia(manager: AgenticWalletManager, walletId: string, digest: Uint8Array) {
  return manager.signDigest({ walletId, agentId: 'agent-1', ownerWalletAddress: SENDER, network: CAIP2, digest, params: {} });
}

// ── 1. revoke → re-provision ────────────────────────────────────────────────

test('01. revoke then re-provision yields a fresh keypair on the same wallet', async () => {
  const pairing = pairedStore();
  await seedPairing(pairing, SENDER, 'agent-1');
  const { mgr } = managerWith(pairing);
  const p1 = await provision(mgr, 'agent-1');
  eq(p1.ok, true, 'provisioned');
  const walletId = (p1 as { wallet: { walletId: string } }).wallet.walletId;
  const pubkey1 = (p1 as { wallet: { signingPublicKeyHex: string } }).wallet.signingPublicKeyHex;
  eq(mgr.revoke(walletId).ok, true, 'revoked');
  eq(mgr.get(walletId)!.status, 'revoked', 'revoked recorded');

  const p2 = await provision(mgr, 'agent-1');
  eq(p2.ok, true, 're-provisioned');
  eq((p2 as { created: boolean }).created, true, 'fresh provisioning');
  eq((p2 as { wallet: { walletId: string } }).wallet.walletId, walletId, 'same walletId (audit trail attached)');
  const pubkey2 = (p2 as { wallet: { signingPublicKeyHex: string } }).wallet.signingPublicKeyHex;
  ok(pubkey2 !== pubkey1, 'fresh public key');
  eq((p2 as { wallet: { status: string } }).wallet.status, 'awaiting_funding', 'back to awaiting_funding');
  eq((p2 as { wallet: { accountAddress: string | null } }).wallet.accountAddress, null, 'no account address carried over');
  const digest = new Uint8Array([7, 7, 7]);
  const sig = signVia(mgr, walletId, digest);
  eq(sig.ok, true, 'signs with the new key');
  const sigHex = (sig as { signature: { 0: { 0: string } } }).signature[0][0];
  ok(verifySignature(pubkey2, digest, sigHex), 'new signature verifies against the new key');
  notOk(verifySignature(pubkey1, digest, sigHex), 'new signature does NOT verify against the old key');
  const events = mgr.events(walletId).map((e) => e.event);
  ok(events.includes('wallet_reprovisioned'), 're-provision event recorded');
});

test('02. re-provisioned public key persists across restart (file store)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agenttrust-reprovision-'));
  try {
    const pairing = pairedStore();
    await seedPairing(pairing, SENDER, 'agent-1');
    const store1 = new WalletStore({ path: join(dir, 'wallets.db') });
    const m1 = new AgenticWalletManager({ store: store1, keyStoreRoot: join(dir, 'keys'), pairingStore: pairing, now: () => 1_000_000_000_000 });
    const p1 = await provision(m1, 'agent-1');
    const walletId = (p1 as { wallet: { walletId: string } }).wallet.walletId;
    m1.revoke(walletId);
    const p2 = await provision(m1, 'agent-1');
    const pubkey2 = (p2 as { wallet: { signingPublicKeyHex: string } }).wallet.signingPublicKeyHex;
    store1.close();

    const store2 = new WalletStore({ path: join(dir, 'wallets.db') });
    const m2 = new AgenticWalletManager({ store: store2, keyStoreRoot: join(dir, 'keys'), pairingStore: pairing, now: () => 1_000_000_000_000 });
    const w = m2.get(walletId);
    ok(w !== null, 'wallet found after restart');
    eq(w!.signingPublicKeyHex, pubkey2, 're-provisioned public key persisted (not the revoked one)');
    const digest = new Uint8Array([5, 6, 7]);
    const sig = signVia(m2, walletId, digest);
    eq(sig.ok, true, 'signs after restart');
    ok(verifySignature(pubkey2, digest, (sig as { signature: { 0: { 0: string } } }).signature[0][0]), 'signature verifies against the persisted key');
    store2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('03. revoked state persists, then re-provision works after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agenttrust-reprovision-'));
  try {
    const pairing = pairedStore();
    await seedPairing(pairing, SENDER, 'agent-1');
    const store1 = new WalletStore({ path: join(dir, 'wallets.db') });
    const m1 = new AgenticWalletManager({ store: store1, keyStoreRoot: join(dir, 'keys'), pairingStore: pairing, now: () => 1_000_000_000_000 });
    const p1 = await provision(m1, 'agent-1');
    const walletId = (p1 as { wallet: { walletId: string } }).wallet.walletId;
    const pubkey1 = (p1 as { wallet: { signingPublicKeyHex: string } }).wallet.signingPublicKeyHex;
    m1.revoke(walletId);
    store1.close();

    const store2 = new WalletStore({ path: join(dir, 'wallets.db') });
    const m2 = new AgenticWalletManager({ store: store2, keyStoreRoot: join(dir, 'keys'), pairingStore: pairing, now: () => 1_000_000_000_000 });
    eq(m2.get(walletId)!.status, 'revoked', 'revoked persists');
    const p2 = await provision(m2, 'agent-1');
    eq(p2.ok, true, 're-provisioned after restart');
    ok((p2 as { wallet: { signingPublicKeyHex: string } }).wallet.signingPublicKeyHex !== pubkey1, 'fresh key after restart');
    store2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('04. concurrent re-provision after revoke is safe (one wallet, one key)', async () => {
  const pairing = pairedStore();
  await seedPairing(pairing, SENDER, 'agent-1');
  const { mgr } = managerWith(pairing);
  const p1 = await provision(mgr, 'agent-1');
  const walletId = (p1 as { wallet: { walletId: string } }).wallet.walletId;
  mgr.revoke(walletId);
  const [a, b] = await Promise.all([provision(mgr, 'agent-1'), provision(mgr, 'agent-1')]);
  eq(a.ok, true, 'concurrent a');
  eq(b.ok, true, 'concurrent b');
  eq((a as { wallet: { walletId: string } }).wallet.walletId, (b as { wallet: { walletId: string } }).wallet.walletId, 'one wallet');
  eq((a as { wallet: { signingPublicKeyHex: string } }).wallet.signingPublicKeyHex, (b as { wallet: { signingPublicKeyHex: string } }).wallet.signingPublicKeyHex, 'one key');
});

// ── 2. rotate ───────────────────────────────────────────────────────────────

test('05. rotate begins a rotation; old key signs until confirm, new key after', async () => {
  const pairing = pairedStore();
  await seedPairing(pairing, SENDER, 'agent-1');
  const { mgr } = managerWith(pairing);
  const p = await provision(mgr, 'agent-1');
  const walletId = (p as { wallet: { walletId: string } }).wallet.walletId;
  const pubkey1 = (p as { wallet: { signingPublicKeyHex: string } }).wallet.signingPublicKeyHex;
  const r = mgr.rotate(walletId);
  eq(r.ok, true, 'rotated');
  const pubkey2 = (r as { publicKeyHex: string }).publicKeyHex;
  ok(pubkey2 !== pubkey1, 'fresh key');
  eq(mgr.get(walletId)!.status, 'awaiting_funding', 'status unchanged at rotate time (no on-chain account yet)');
  eq(mgr.get(walletId)!.pendingSigningPublicKeyHex, pubkey2, 'pending key recorded in the record');
  eq(mgr.get(walletId)!.signingPublicKeyHex, pubkey1, 'active key unchanged until confirm');
  // The old key still signs while the rotation is pending.
  const digest = new Uint8Array([3, 3, 3]);
  const sigOld = signVia(mgr, walletId, digest);
  eq(sigOld.ok, true, 'old key still signs');
  ok(verifySignature(pubkey1, digest, (sigOld as { signature: { 0: { 0: string } } }).signature[0][0]), 'verifies against the old key');
  // A second rotate while one is pending is refused.
  eq((mgr.rotate(walletId) as { reason: string }).reason, 'rotation_pending', 'second rotate refused');
  // Confirm promotes the pending key.
  eq((mgr.confirmKeyRotation(walletId) as { ok: boolean }).ok, true, 'confirmed');
  eq(mgr.get(walletId)!.signingPublicKeyHex, pubkey2, 'new key is active');
  eq(mgr.get(walletId)!.pendingSigningPublicKeyHex, null, 'pending cleared');
  const sig = signVia(mgr, walletId, digest);
  eq(sig.ok, true, 'signs with the rotated key');
  const sigHex = (sig as { signature: { 0: { 0: string } } }).signature[0][0];
  ok(verifySignature(pubkey2, digest, sigHex), 'verifies against the new key');
  notOk(verifySignature(pubkey1, digest, sigHex), 'does NOT verify against the old key');
  eq(mgr.rotate('w_nope').ok, false, 'rotate missing wallet fails');
  eq((mgr.rotate('w_nope') as { reason: string }).reason, 'wallet_not_found', 'reason');
  mgr.revoke(walletId);
  eq((mgr.rotate(walletId) as { reason: string }).reason, 'wallet_revoked', 'rotate revoked fails');
});

test('06. rotate with an on-chain account keeps the old key signing until owner confirms', async () => {
  const pairing = pairedStore();
  await seedPairing(pairing, SENDER, 'agent-1');
  const { mgr } = managerWith(pairing);
  const p = await provision(mgr, 'agent-1');
  const walletId = (p as { wallet: { walletId: string } }).wallet.walletId;
  eq(mgr.recordFunding(walletId, 5000n, RECIPIENT).ok, true, 'funded');
  eq(mgr.get(walletId)!.status, 'active', 'active');
  const r = mgr.rotate(walletId);
  eq(r.ok, true, 'rotated');
  eq(mgr.get(walletId)!.status, 'active', 'status unchanged at rotate time — old key still the credential');
  eq(mgr.get(walletId)!.accountAddress, RECIPIENT, 'account address unchanged by rotation');
  // The old key still signs while the rotation is pending (no
  // recovery_required at rotate time under the two-phase contract).
  const stillSigning = signVia(mgr, walletId, new Uint8Array([1]));
  eq(stillSigning.ok, true, 'old key still signs while rotation is pending');
  eq((mgr.confirmKeyRotation(walletId) as { ok: boolean }).ok, true, 'owner confirms the on-chain rotation');
  eq(mgr.get(walletId)!.status, 'active', 'active again');
  const digest = new Uint8Array([9, 9]);
  const sig = signVia(mgr, walletId, digest);
  eq(sig.ok, true, 'signs with the rotated key');
  ok(verifySignature((r as { publicKeyHex: string }).publicKeyHex, digest, (sig as { signature: { 0: { 0: string } } }).signature[0][0]), 'verifies against the rotated key');
  eq((mgr.confirmKeyRotation(walletId) as { reason: string }).reason, 'no_pending_rotation', 'second confirm rejected');
});

// ── 3. fail-closed on key loss ──────────────────────────────────────────────

test('07. live wallet with a missing key fails closed on provision (never silently re-keyed)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agenttrust-reprovision-'));
  try {
    const pairing = pairedStore();
    await seedPairing(pairing, SENDER, 'agent-1');
    const store1 = new WalletStore({ path: join(dir, 'wallets.db') });
    const m1 = new AgenticWalletManager({ store: store1, keyStore: new InMemoryWalletKeyStore(), pairingStore: pairing, now: () => 1_000_000_000_000 });
    const p = await provision(m1, 'agent-1');
    eq(p.ok, true, 'provisioned');
    const walletId = (p as { wallet: { walletId: string } }).wallet.walletId;
    const pubkey1 = (p as { wallet: { signingPublicKeyHex: string } }).wallet.signingPublicKeyHex;
    store1.close();

    // Simulate key loss: same database, an EMPTY key store (e.g. after a
    // restart with the in-memory store, or a lost key directory).
    const store2 = new WalletStore({ path: join(dir, 'wallets.db') });
    const m2 = new AgenticWalletManager({ store: store2, keyStore: new InMemoryWalletKeyStore(), pairingStore: pairing, now: () => 1_000_000_000_000 });
    const r = await provision(m2, 'agent-1');
    eq(r.ok, false, 'provision fails closed');
    eq((r as { reason: string }).reason, 'signing_identity_missing', 'reason');
    eq(m2.get(walletId)!.signingPublicKeyHex, pubkey1, 'record still names the lost key (no silent re-key)');
    store2.close();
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
console.log(`\nagent-wallet-reprovision: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
