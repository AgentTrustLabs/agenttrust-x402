/**
 * Durable agent-wallet keys tests.
 *
 * Proves `FileWalletKeyStore` (wired via the manager's `keyStoreRoot` option)
 * survives a server restart: provision → close → new manager over the same
 * database + key directory → signDigest still works and the signature
 * verifies against the recorded public key. Also proves no private key
 * material lands in SQLite and that each agent gets an independent key file.
 *
 * Offline. No node, no transaction, no broadcast.
 */

import { eq, ok, notOk } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign, verify as edVerify, createPublicKey } from 'node:crypto';
import { mkdtempSync, rmSync, statSync, readFileSync, readdirSync, existsSync } from 'node:fs';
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

function managerWithKeyRoot(dir: string, pairing: PairingStore) {
  const store = new WalletStore({ path: join(dir, 'wallets.db') });
  const mgr = new AgenticWalletManager({ store, keyStoreRoot: join(dir, 'keys'), pairingStore: pairing, now: () => 1_000_000_000_000 });
  return { store, mgr };
}

function verifySignature(publicKeyHex: string, digest: Uint8Array, sigHex: string): boolean {
  const pubDer = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(publicKeyHex, 'hex')]);
  const pubKey = createPublicKey({ key: pubDer, format: 'der', type: 'spki' });
  return edVerify(null, Buffer.from(digest), pubKey, Buffer.from(sigHex, 'hex'));
}

// ── 1. file layout + permissions ────────────────────────────────────────────

test('01. provision creates a 0o600 key file under a 0o700 directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agenttrust-durable-'));
  try {
    const pairing = pairedStore();
    await seedPairing(pairing, SENDER, 'agent-1');
    const { mgr } = managerWithKeyRoot(dir, pairing);
    const p = await provision(mgr, 'agent-1');
    eq(p.ok, true, 'provisioned');
    const walletId = (p as { wallet: { walletId: string } }).wallet.walletId;
    const keyDir = join(dir, 'keys');
    eq((statSync(keyDir).mode & 0o777), 0o700, 'key dir 0o700');
    const keyFile = join(keyDir, `${walletId}.key`);
    eq((statSync(keyFile).mode & 0o777), 0o600, 'key file 0o600');
    const parsed = JSON.parse(readFileSync(keyFile, 'utf8')) as { publicKeyHex: string; privateKeyDer: string };
    eq(parsed.publicKeyHex, (p as { wallet: { signingPublicKeyHex: string } }).wallet.signingPublicKeyHex, 'file key matches record');
    ok(parsed.privateKeyDer.length > 0, 'private key stored');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('02. keys survive a server restart: signDigest works after reopening', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agenttrust-durable-'));
  try {
    const pairing = pairedStore();
    await seedPairing(pairing, SENDER, 'agent-1');
    const { store: s1, mgr: m1 } = managerWithKeyRoot(dir, pairing);
    const p = await provision(m1, 'agent-1');
    eq(p.ok, true, 'provisioned');
    const walletId = (p as { wallet: { walletId: string } }).wallet.walletId;
    const pubkey = (p as { wallet: { signingPublicKeyHex: string } }).wallet.signingPublicKeyHex;
    s1.close();

    const { store: s2, mgr: m2 } = managerWithKeyRoot(dir, pairing);
    const w = m2.get(walletId);
    ok(w !== null, 'wallet found after restart');
    eq(w!.signingPublicKeyHex, pubkey, 'public key persisted');
    const digest = new Uint8Array([1, 2, 3, 4]);
    const sig = m2.signDigest({ walletId, agentId: 'agent-1', ownerWalletAddress: SENDER, network: CAIP2, digest, params: {} });
    eq(sig.ok, true, 'signs after restart');
    const sigHex = (sig as { signature: { 0: { 0: string } } }).signature[0][0];
    ok(verifySignature(pubkey, digest, sigHex), 'signature verifies against the persisted public key');
    s2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('03. no private key material in the SQLite database', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agenttrust-durable-'));
  try {
    const pairing = pairedStore();
    await seedPairing(pairing, SENDER, 'agent-1');
    const { store, mgr } = managerWithKeyRoot(dir, pairing);
    const p = await provision(mgr, 'agent-1');
    eq(p.ok, true, 'provisioned');
    const walletId = (p as { wallet: { walletId: string } }).wallet.walletId;
    const keyFile = join(dir, 'keys', `${walletId}.key`);
    const parsed = JSON.parse(readFileSync(keyFile, 'utf8')) as { privateKeyDer: string };
    const dbBytes = readFileSync(join(dir, 'wallets.db'));
    notOk(dbBytes.includes(Buffer.from(parsed.privateKeyDer, 'utf8')), 'DB does not contain the private key DER base64');
    notOk(dbBytes.includes(Buffer.from(parsed.privateKeyDer, 'base64')), 'DB does not contain the private key DER bytes');
    const recordJson = JSON.stringify(mgr.get(walletId));
    notOk(/private|seed|mnemonic/i.test(recordJson), 'no private material in the wallet record');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('04. each agent gets an independent key file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agenttrust-durable-'));
  try {
    const pairing = pairedStore();
    await seedPairing(pairing, SENDER, 'agent-1');
    await seedPairing(pairing, SENDER, 'agent-2');
    const { store, mgr } = managerWithKeyRoot(dir, pairing);
    const a = await provision(mgr, 'agent-1');
    const b = await provision(mgr, 'agent-2');
    eq(a.ok, true, 'agent-1');
    eq(b.ok, true, 'agent-2');
    const pa = (a as { wallet: { signingPublicKeyHex: string } }).wallet.signingPublicKeyHex;
    const pb = (b as { wallet: { signingPublicKeyHex: string } }).wallet.signingPublicKeyHex;
    ok(pa !== pb, 'distinct public keys');
    const files = readdirSync(join(dir, 'keys')).filter((f) => f.endsWith('.key'));
    eq(files.length, 2, 'two key files');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('05. an explicit keyStore wins over keyStoreRoot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agenttrust-durable-'));
  try {
    const pairing = pairedStore();
    await seedPairing(pairing, SENDER, 'agent-1');
    const store = new WalletStore({ path: join(dir, 'wallets.db') });
    const mgr = new AgenticWalletManager({ store, keyStore: new InMemoryWalletKeyStore(), keyStoreRoot: join(dir, 'keys'), pairingStore: pairing, now: () => 1_000_000_000_000 });
    const p = await provision(mgr, 'agent-1');
    eq(p.ok, true, 'provisioned');
    // No file store was constructed, so the key root must not exist at all
    // (and, if it did, must contain no key files).
    const keyDir = join(dir, 'keys');
    if (existsSync(keyDir)) {
      eq(readdirSync(keyDir).filter((f) => f.endsWith('.key')).length, 0, 'no key file written when an explicit keyStore is given');
    }
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('06. manager construction fails closed without any key store', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agenttrust-durable-'));
  try {
    const store = new WalletStore({ path: join(dir, 'wallets.db') });
    let threw = false;
    try {
      new AgenticWalletManager({ store, now: () => 1_000_000_000_000 } as never);
    } catch (e) {
      threw = true;
      ok(/keyStore or keyStoreRoot/i.test((e as Error).message), 'reason names the missing key store');
    }
    ok(threw, 'throws without a key store');
    store.close();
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
console.log(`\nagent-wallet-durable-keys: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
