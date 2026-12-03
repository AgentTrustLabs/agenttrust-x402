/**
 * HD derivation tests (`src/pairing/hdDerivation.ts`).
 *
 * Covers the derivation-path decision (m/44'/919'/<credential>'/0/<key>'),
 * SLIP-0010 Ed25519 derivation against independently computed vectors
 * (Python HMAC-SHA512 reference for the key bytes, Node Ed25519 for the
 * public key), BIP39 seed derivation against the published test vector,
 * path validation refusals, determinism, and seed wiping.
 *
 * No network, no chain, no broadcast. Test seeds are public test vectors
 * or generated in-test; no real recovery phrase is used.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/hd-derivation.test.mts
 */

import { eq, ok, notOk } from './helpers.mjs';
import {
  CONCORDIUM_COIN_TYPE,
  derivationPathForCredential,
  parseDerivationPath,
  mnemonicToSeed,
  deriveEd25519Key,
  deriveCredentialSigningKey,
  ed25519PublicKeyHexFromSeed,
  wipeBytes,
} from '../src/pairing/hdDerivation.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// SLIP-0010 test-vector seed (public, from the SLIP-0010 spec).
const VECTOR_SEED = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');

test('01. derivation path is m/44\'/919\'/<credential>\'/0\'/<key>\'', () => {
  eq(derivationPathForCredential({ credentialIndex: 0, keyIndex: 0 }), "m/44'/919'/0'/0'/0'", 'path cred 0 key 0');
  eq(derivationPathForCredential({ credentialIndex: 0, keyIndex: 1 }), "m/44'/919'/0'/0'/1'", 'rotation key index 1');
  eq(derivationPathForCredential({ credentialIndex: 3, keyIndex: 0 }), "m/44'/919'/3'/0'/0'", 'credential index maps to the account level');
  eq(CONCORDIUM_COIN_TYPE, 919, 'coin type 919');
});

test('02. SLIP-0010 vector: m/44\'/919\'/0\'/0/0\' key bytes match the reference', () => {
  const derived = deriveEd25519Key(VECTOR_SEED, "m/44'/919'/0'/0'/0'");
  eq(derived.privateKeySeed.toString('hex'), '59f6bbf5f0d01f16179c254714541c82a37619068d3a9ed08f5a17a0acec9e5f', 'private seed');
  eq(derived.chainCodeHex, 'a4abf8a52b748ad01c945a02f81aea8ec3c2303c2e3200abc80e96984ac70ebf', 'chain code');
  eq(derived.publicKeyHex, '1d79bb74aeb6149494210488c24eb18fc176269fb22385faf0a2553f12e91ea9', 'public key');
  eq(derived.path, "m/44'/919'/0'/0'/0'", 'path recorded');
});

test('03. credential signing key derives at the credential path', () => {
  const a = deriveCredentialSigningKey(VECTOR_SEED, { credentialIndex: 0, keyIndex: 0 });
  const b = deriveEd25519Key(VECTOR_SEED, "m/44'/919'/0'/0'/0'");
  eq(a.privateKeySeed.toString('hex'), b.privateKeySeed.toString('hex'), 'same key as the explicit path');
  eq(a.publicKeyHex, b.publicKeyHex, 'same public key');
  const other = deriveCredentialSigningKey(VECTOR_SEED, { credentialIndex: 1, keyIndex: 0 });
  notOk(other.publicKeyHex === a.publicKeyHex, 'a different credential index derives a different key');
  const rotated = deriveCredentialSigningKey(VECTOR_SEED, { credentialIndex: 0, keyIndex: 1 });
  notOk(rotated.publicKeyHex === a.publicKeyHex, 'a rotation key index derives a different key');
});

test('04. derivation is deterministic', () => {
  const a = deriveEd25519Key(VECTOR_SEED, "m/44'/919'/0'/0'/0'");
  const b = deriveEd25519Key(VECTOR_SEED, "m/44'/919'/0'/0'/0'");
  eq(a.privateKeySeed.toString('hex'), b.privateKeySeed.toString('hex'), 'same seed, same key');
});

test('05. non-hardened levels are refused', () => {
  let threw = '';
  try {
    deriveEd25519Key(VECTOR_SEED, "m/44'/919'/0'/0/0");
  } catch (e) {
    threw = (e as Error).message;
  }
  ok(/hardened/.test(threw), `refused: ${threw}`);
});

test('06. wrong coin type and wrong purpose are refused', () => {
  for (const path of ["m/44'/60'/0'/0'/0'", "m/49'/919'/0'/0'/0'", "m/44'/919'/0'/1'/0'"]) {
    let threw = '';
    try {
      deriveEd25519Key(VECTOR_SEED, path);
    } catch (e) {
      threw = (e as Error).message;
    }
    ok(threw.length > 0, `refused ${path}: ${threw}`);
  }
});

test('07. malformed paths are refused', () => {
  for (const path of ['m/44\'/919\'/0\'/0\'', '44\'/919\'/0\'/0\'/0\'', "m/44'/919'/x'/0'/0'", '']) {
    let threw = '';
    try {
      parseDerivationPath(path);
    } catch (e) {
      threw = (e as Error).message;
    }
    ok(threw.length > 0, `refused ${JSON.stringify(path)}`);
  }
});

test('08. credential/key index ranges are enforced', () => {
  for (const bad of [{ credentialIndex: -1, keyIndex: 0 }, { credentialIndex: 0, keyIndex: -1 }, { credentialIndex: 0x80000000, keyIndex: 0 }]) {
    let threw = '';
    try {
      derivationPathForCredential(bad);
    } catch (e) {
      threw = (e as Error).message;
    }
    ok(threw.length > 0, `refused ${JSON.stringify(bad)}`);
  }
});

test('09. BIP39 seed vector: abandon x11 + about / TREZOR', () => {
  const mnemonic = [...Array(11).fill('abandon'), 'about'].join(' ');
  const seed = mnemonicToSeed(mnemonic, 'TREZOR');
  eq(
    seed.toString('hex'),
    'c55257c360c07c72029aebc1b53c05ed0362ada38ead3e3e9efa3708e53495531f09a6987599d18264c1e1c92f2cf141630c7a3c4ab7c81b2f001698e7463b04',
    'published BIP39 test-vector seed',
  );
  eq(seed.length, 64, '64-byte seed');
});

test('10. seed length is enforced', () => {
  for (const bad of [Buffer.alloc(0), Buffer.alloc(15), Buffer.alloc(65)]) {
    let threw = '';
    try {
      deriveEd25519Key(bad, "m/44'/919'/0'/0'/0'");
    } catch (e) {
      threw = (e as Error).message;
    }
    ok(/16\.\.64/.test(threw), `refused ${bad.length}-byte seed`);
  }
});

test('11. wipeBytes zeroes the buffer', () => {
  const buf = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  wipeBytes(buf);
  eq(buf.toString('hex'), '00'.repeat(16), 'zeroed');
});

test('12. public key matches the seed (sign/verify round-trip)', async () => {
  const { sign, verify, createPrivateKey } = await import('node:crypto');
  const derived = deriveEd25519Key(VECTOR_SEED, "m/44'/919'/0'/0'/0'");
  eq(ed25519PublicKeyHexFromSeed(derived.privateKeySeed), derived.publicKeyHex, 'helper agrees');
  const priv = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), derived.privateKeySeed]),
    format: 'der', type: 'pkcs8',
  });
  const msg = Buffer.from('round-trip');
  const sig = sign(null, msg, priv);
  const pubDer = Buffer.concat([
    Buffer.from('302a300506032b6570032100', 'hex'),
    Buffer.from(derived.publicKeyHex, 'hex'),
  ]);
  const { createPublicKey } = await import('node:crypto');
  ok(verify(null, msg, createPublicKey({ key: pubDer, format: 'der', type: 'spki' }), sig), 'signature verifies');
});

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
console.log(`\nhd-derivation: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
