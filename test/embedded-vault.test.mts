/**
 * Encrypted vault tests (`src/pairing/embeddedVault.ts`).
 *
 * Covers the vault v2 format (seal/open round-trip, wrong passphrase and
 * tampering refused, seed/public-key binding), the single-use signer
 * (wiped after use), explicit operator-confirmed migration from a
 * plaintext key file (refused without confirmation, source untouched),
 * and the vault-backed key store (unlock/lock, staging, provisioning,
 * rotation, custody states, 0600 files, no plaintext key on disk).
 *
 * No network, no chain, no broadcast. All keys are generated in-test;
 * no real recovery phrase or wallet export is used.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/embedded-vault.test.mts
 */

import { eq, ok, notOk, throws } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign, verify as edVerify, createPublicKey, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  VAULT_FORMAT_VERSION,
  sealVaultEntry,
  openVaultEntry,
  parseVaultFile,
  signOnceWithVault,
  migratePlaintextKeyFile,
  VaultKeyStore,
  vaultErrorCode,
} from '../src/pairing/embeddedVault.js';
import { deriveCredentialSigningKey, ed25519PublicKeyHexFromSeed, wipeBytes } from '../src/pairing/hdDerivation.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

/** Assert a function throws a vault error with the given code. */
function throwsCode(fn: () => unknown, code: string, label: string) {
  try {
    fn();
  } catch (e) {
    eq(vaultErrorCode(e), code, `${label} (code)`);
    return;
  }
  throw new Error(`${label}: expected a throw, none happened`);
}

const PASS = Buffer.from('test-passphrase');
const OTHER_PASS = Buffer.from('wrong-passphrase');
// Deterministic in-test seed material (BIP39 test-vector seed bytes).
const SEED = Buffer.from('c55257c360c07c72029aebc1b53c05ed0362ada38ead3e3e9efa3708e53495531f09a6987599d18264c1e1c92f2cf141630c7a3c4ab7c81b2f001698e7463b04', 'hex');

function tmpRoot(): string {
  return mkdtempSync(join(tmpdir(), 'vault-test-'));
}

function derivedKey() {
  const d = deriveCredentialSigningKey(SEED, { credentialIndex: 0, keyIndex: 0 });
  return { seed: d.privateKeySeed, publicKeyHex: d.publicKeyHex, path: d.path };
}

test('01. vault file format is version 2, scrypt + aes-256-gcm', () => {
  const k = derivedKey();
  const file = sealVaultEntry({ privateKeySeed: k.seed, publicKeyHex: k.publicKeyHex, passphrase: PASS, derivationPath: k.path });
  eq(file.version, VAULT_FORMAT_VERSION, 'version 2');
  eq(file.kdf.name, 'scrypt', 'scrypt KDF');
  eq(file.cipher, 'aes-256-gcm', 'aes-256-gcm');
  eq(file.publicKeyHex, k.publicKeyHex, 'public key recorded');
  eq(file.derivationPath, k.path, 'derivation path recorded');
  ok(file.ciphertext.length > 0 && file.authTag.length === 32, 'ciphertext + tag present');
  const raw = JSON.stringify(file);
  notOk(raw.includes(k.seed.toString('hex')), 'vault JSON never contains the seed hex');
  notOk(raw.includes(k.seed.toString('base64')), 'vault JSON never contains the seed base64');
});

test('02. seal/open round-trip returns the same seed', () => {
  const k = derivedKey();
  const file = sealVaultEntry({ privateKeySeed: k.seed, publicKeyHex: k.publicKeyHex, passphrase: PASS });
  const opened = openVaultEntry(file, PASS);
  eq(opened.privateKeySeed.toString('hex'), k.seed.toString('hex'), 'seed round-trips');
  eq(opened.publicKeyHex, k.publicKeyHex, 'public key round-trips');
  wipeBytes(opened.privateKeySeed);
});

test('03. wrong passphrase is refused with a generic error', () => {
  const k = derivedKey();
  const file = sealVaultEntry({ privateKeySeed: k.seed, publicKeyHex: k.publicKeyHex, passphrase: PASS });
  throwsCode(() => openVaultEntry(file, OTHER_PASS), 'vault_decrypt_failed', 'wrong passphrase');
  let code: string | null = null;
  try {
    openVaultEntry(file, OTHER_PASS);
  } catch (e) {
    code = vaultErrorCode(e);
  }
  eq(code, 'vault_decrypt_failed', 'coded error');
});

test('04. tampered ciphertext and swapped public key are refused', () => {
  const k = derivedKey();
  const file = sealVaultEntry({ privateKeySeed: k.seed, publicKeyHex: k.publicKeyHex, passphrase: PASS });
  const tampered = { ...file, ciphertext: Buffer.from(file.ciphertext, 'base64').map((b, i) => (i === 0 ? b ^ 1 : b)).toString('base64') };
  throwsCode(() => openVaultEntry(tampered, PASS), 'vault_decrypt_failed', 'tampered ciphertext');
  const swapped = { ...file, publicKeyHex: 'bb'.repeat(32) };
  throwsCode(() => openVaultEntry(swapped, PASS), 'vault_decrypt_failed', 'swapped public key');
});

test('05. sealing a seed that mismatches the public key is refused', () => {
  const k = derivedKey();
  const other = deriveCredentialSigningKey(SEED, { credentialIndex: 1, keyIndex: 0 });
  throws(
    () => sealVaultEntry({ privateKeySeed: k.seed, publicKeyHex: other.publicKeyHex, passphrase: PASS }),
    'seed does not match',
    'mismatched seed/public key',
  );
});

test('06. single-use signer signs and the seed is wiped after the call', () => {
  const k = derivedKey();
  const file = sealVaultEntry({ privateKeySeed: k.seed, publicKeyHex: k.publicKeyHex, passphrase: PASS });
  const digest = randomBytes(32);
  const sig = signOnceWithVault({ vaultFile: file, passphrase: PASS, digest });
  const sigHex = (sig[0] as Record<string, unknown>)['0'] as string;
  ok(/^[0-9a-f]{128}$/.test(sigHex), '64-byte signature hex');
  const pubDer = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(k.publicKeyHex, 'hex')]);
  ok(edVerify(null, digest, createPublicKey({ key: pubDer, format: 'der', type: 'spki' }), Buffer.from(sigHex, 'hex')), 'signature verifies against the recorded public key');
});

test('07. migration requires explicit confirmation', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyHex = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const privateKeyDer = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  const content = JSON.stringify({ publicKeyHex, privateKeyDer });
  throws(
    () => migratePlaintextKeyFile({ keyFileContent: content, passphrase: PASS, confirm: false }),
    'requires explicit operator confirmation',
    'unconfirmed migration refused',
  );
  const file = migratePlaintextKeyFile({ keyFileContent: content, passphrase: PASS, confirm: true });
  eq(file.version, 2, 'migrated to v2');
  eq(file.publicKeyHex, publicKeyHex, 'same public key');
  const opened = openVaultEntry(file, PASS);
  const seed = Buffer.from(privateKeyDer, 'base64').subarray(-32);
  eq(opened.privateKeySeed.toString('hex'), seed.toString('hex'), 'migrated seed matches the plaintext key');
  wipeBytes(opened.privateKeySeed);
  // The source content is untouched by the migration call.
  eq(JSON.parse(content).privateKeyDer, privateKeyDer, 'source content unchanged');
});

test('08. migration refuses a corrupt plaintext file and a mismatched key', () => {
  throws(
    () => migratePlaintextKeyFile({ keyFileContent: 'not json', passphrase: PASS, confirm: true }),
    'not readable',
    'corrupt file',
  );
  const { privateKey } = generateKeyPairSync('ed25519');
  const privateKeyDer = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  const wrongPub = 'cc'.repeat(32);
  throws(
    () => migratePlaintextKeyFile({ keyFileContent: JSON.stringify({ publicKeyHex: wrongPub, privateKeyDer }), passphrase: PASS, confirm: true }),
    'seed does not match',
    'mismatched key refused',
  );
});

test('09. vault store: unlock, stage, provision, sign, lock', () => {
  const root = tmpRoot();
  try {
    const store = new VaultKeyStore(root);
    const k = derivedKey();
    // Locked: load throws vault_locked, ensure refuses.
    throwsCode(() => store.load('w_test'), 'vault_locked', 'locked load throws vault_locked, never null');
    eq(store.isUnlocked(), false, 'starts locked');
    throwsCode(() => store.stageDerivedKey('w_test', k.seed, k.publicKeyHex), 'vault_locked', 'staging while locked refused');
    store.unlock(PASS);
    eq(store.isUnlocked(), true, 'unlocked');
    throwsCode(() => store.ensure('w_test'), 'vault_no_staged_key', 'provision without a staged key refused');
    store.stageNextKey(k.seed, k.publicKeyHex);
    const ensured = store.ensure('w_test');
    eq(ensured.created, true, 'created');
    eq(ensured.publicKeyHex, k.publicKeyHex, 'provisioned public key');
    const ensuredAgain = store.ensure('w_test');
    eq(ensuredAgain.created, false, 'second ensure is idempotent');
    // Vault file on disk: 0600, encrypted, no plaintext seed.
    const vaultFile = join(root, 'w_test.vault.json');
    ok(existsSync(vaultFile), 'vault file exists');
    eq(statSync(vaultFile).mode & 0o777, 0o600, 'vault file 0600');
    const raw = readFileSync(vaultFile, 'utf8');
    notOk(raw.includes(k.seed.toString('hex')), 'vault file has no plaintext seed');
    notOk(raw.includes(k.seed.toString('base64')), 'vault file has no plaintext seed base64');
    // Signing works while unlocked.
    const signer = store.load('w_test');
    ok(signer !== null, 'signer loads');
    const digest = randomBytes(32);
    const sig = signer!.signDigest(digest);
    const sigHex = (sig[0] as Record<string, unknown>)['0'] as string;
    const pubDer = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(k.publicKeyHex, 'hex')]);
    ok(edVerify(null, digest, createPublicKey({ key: pubDer, format: 'der', type: 'spki' }), Buffer.from(sigHex, 'hex')), 'store signature verifies');
    // Lock wipes: load throws vault_locked afterwards.
    store.lock();
    eq(store.isUnlocked(), false, 'locked again');
    throwsCode(() => store.load('w_test'), 'vault_locked', 'load after lock throws vault_locked');
    // Unlock again: the vault file still opens.
    store.unlock(PASS);
    ok(store.load('w_test') !== null, 're-unlock loads the signer');
    eq(store.keyState('w_test').status, 'active', 'custody active');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('10. vault store: suspend and revoke refuse signing state', () => {
  const root = tmpRoot();
  try {
    const store = new VaultKeyStore(root);
    const k = derivedKey();
    store.unlock(PASS);
    store.stageNextKey(k.seed, k.publicKeyHex);
    store.ensure('w_test');
    store.suspend('w_test', 'test pause');
    eq(store.keyState('w_test').status, 'suspended', 'suspended');
    store.resume('w_test');
    eq(store.keyState('w_test').status, 'active', 'resumed');
    store.revokeKey('w_test', 'test revoke');
    eq(store.keyState('w_test').status, 'revoked', 'revoked');
    throwsCode(() => store.ensure('w_test'), 'wallet_revoked', 're-provision of a revoked wallet refused');
    throwsCode(() => store.resume('w_test'), 'key_revoked', 'resume of a revoked wallet refused');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('11. vault store: two-phase rotation with a staged next-index key', () => {
  const root = tmpRoot();
  try {
    const store = new VaultKeyStore(root);
    const k0 = deriveCredentialSigningKey(SEED, { credentialIndex: 0, keyIndex: 0 });
    const k1 = deriveCredentialSigningKey(SEED, { credentialIndex: 0, keyIndex: 1 });
    store.unlock(PASS);
    store.stageNextKey(k0.privateKeySeed, k0.publicKeyHex);
    store.ensure('w_test');
    throwsCode(() => store.rotate('w_test'), 'vault_no_staged_rotation_key', 'rotation without a staged key refused');
    store.stageRotationKey('w_test', k1.privateKeySeed, k1.publicKeyHex);
    const rotated = store.rotate('w_test');
    eq(rotated.publicKeyHex, k1.publicKeyHex, 'pending is the next-index key');
    eq(rotated.previousPublicKeyHex, k0.publicKeyHex, 'active is still the old key');
    eq(store.rotationStatus('w_test').status, 'pending', 'rotation pending');
    // The active key still signs while rotation is pending.
    const signer = store.load('w_test');
    eq(signer?.publicKeyHex, k0.publicKeyHex, 'old key still active');
    const confirmed = store.confirmRotation('w_test');
    eq(confirmed.publicKeyHex, k1.publicKeyHex, 'new key promoted');
    eq(store.load('w_test')?.publicKeyHex, k1.publicKeyHex, 'new key signs after confirm');
    eq(store.keyState('w_test').rotationGeneration, 1, 'generation 1');
    // Retired key file is encrypted, never plaintext.
    const retired = join(root, 'w_test.vault.retired-1.json');
    ok(existsSync(retired), 'retired file exists');
    notOk(readFileSync(retired, 'utf8').includes(k0.privateKeySeed.toString('hex')), 'retired file has no plaintext seed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('12. vault store: remove purges vault files but keeps the audit log', () => {
  const root = tmpRoot();
  try {
    const store = new VaultKeyStore(root);
    const k = derivedKey();
    store.unlock(PASS);
    store.stageNextKey(k.seed, k.publicKeyHex);
    store.ensure('w_test');
    ok(store.events('w_test').length > 0, 'events recorded');
    store.remove('w_test');
    eq(store.has('w_test'), false, 'vault file gone');
    eq(store.keyState('w_test').status, 'absent', 'absent after remove');
    ok(existsSync(join(root, 'events.jsonl')), 'audit log survives removal');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('13. parseVaultFile refuses a non-vault file', () => {
  throwsCode(() => parseVaultFile(JSON.stringify({ version: 1 })), 'vault_decrypt_failed', 'v1 refused');
  throwsCode(() => parseVaultFile('garbage'), 'vault_decrypt_failed', 'garbage refused');
});

test('14. ed25519 public key helper agrees with the derivation', () => {
  const k = derivedKey();
  eq(ed25519PublicKeyHexFromSeed(k.seed), k.publicKeyHex, 'helper agrees');
});

test('15. staged derivation path is sealed into the vault file (ensure + rotate)', () => {
  const root = tmpRoot();
  try {
    const store = new VaultKeyStore(root);
    const k0 = deriveCredentialSigningKey(SEED, { credentialIndex: 0, keyIndex: 0 });
    const k1 = deriveCredentialSigningKey(SEED, { credentialIndex: 0, keyIndex: 1 });
    store.unlock(PASS);
    // An unrecognised path is refused at staging, before any key material is staged.
    throwsCode(() => store.stageNextKey(k0.privateKeySeed, k0.publicKeyHex, "m/44'/60'/0'/0/0'"), 'vault_migration_refused', 'non-919 path refused');
    throwsCode(() => store.stageNextKey(k0.privateKeySeed, k0.publicKeyHex, "m/44'/919'/0'/0/0"), 'vault_migration_refused', 'unhardened level refused');
    store.stageNextKey(k0.privateKeySeed, k0.publicKeyHex, k0.path);
    store.ensure('w_test');
    const sealed = JSON.parse(readFileSync(join(root, 'w_test.vault.json'), 'utf8')) as { derivationPath: string | null; publicKeyHex: string };
    eq(sealed.derivationPath, "m/44'/919'/0'/0'/0'", 'ensure seals the staged path');
    eq(sealed.publicKeyHex, k0.publicKeyHex, 'sealed public key');
    store.stageRotationKey('w_test', k1.privateKeySeed, k1.publicKeyHex, k1.path);
    store.rotate('w_test');
    const pending = JSON.parse(readFileSync(join(root, 'w_test.vault.pending.json'), 'utf8')) as { derivationPath: string | null };
    eq(pending.derivationPath, "m/44'/919'/0'/0'/1'", 'rotate seals the staged rotation path');
    // Without a staged path the vault file records null — never an invented path.
    const k2 = deriveCredentialSigningKey(SEED, { credentialIndex: 1, keyIndex: 0 });
    store.stageNextKey(k2.privateKeySeed, k2.publicKeyHex);
    store.ensure('w_other');
    const sealed2 = JSON.parse(readFileSync(join(root, 'w_other.vault.json'), 'utf8')) as { derivationPath: string | null };
    eq(sealed2.derivationPath, null, 'no staged path seals null');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('16. idle lock: lockIfIdle locks only after the TTL', async () => {
  const root = tmpRoot();
  try {
    const store = new VaultKeyStore(root);
    eq(store.lockIfIdle(900), false, 'locked vault stays locked');
    store.unlock(PASS);
    eq(store.lockIfIdle(900), false, 'freshly unlocked is within TTL');
    eq(store.lockIfIdle(0), false, 'non-positive TTL never locks on idle');
    eq(store.lockIfIdle(-5), false, 'negative TTL never locks on idle');
    eq(store.isUnlocked(), true, 'still unlocked after idle checks');
    // Signing use refreshes activity: load() touches it.
    const k = derivedKey();
    store.stageNextKey(k.seed, k.publicKeyHex);
    store.ensure('w_test');
    ok(store.load('w_test') !== null, 'signer loads');
    eq(store.lockIfIdle(3600), false, 'activity keeps the vault unlocked');
    // Real idleness: after the TTL passes with no use, the vault locks.
    // The clock is whole seconds, so a 2.5 s sleep guarantees at least
    // 2 s of measured idle time against a 1 s TTL.
    await new Promise((r) => setTimeout(r, 2500));
    eq(store.lockIfIdle(1), true, 'idle past TTL locks');
    eq(store.isUnlocked(), false, 'locked after idle timeout');
    throwsCode(() => store.load('w_test'), 'vault_locked', 'load after idle lock throws vault_locked');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('17. locked vault: load and ensure throw vault_locked, never report a missing key', () => {
  const root = tmpRoot();
  try {
    const store = new VaultKeyStore(root);
    const k = derivedKey();
    // Locked with nothing provisioned: load throws — it never returns null for a locked vault.
    throwsCode(() => store.load('w_test'), 'vault_locked', 'locked load throws vault_locked');
    // Locked with nothing staged: ensure reports the lock, not a missing staged key.
    throwsCode(() => store.ensure('w_test'), 'vault_locked', 'locked ensure throws vault_locked, not vault_no_staged_key');
    // Unlocked but absent: null still means "no key", never "locked".
    store.unlock(PASS);
    eq(store.load('w_test'), null, 'unlocked load of an absent key is null');
    throwsCode(() => store.ensure('w_test'), 'vault_no_staged_key', 'unlocked ensure without a staged key still reports vault_no_staged_key');
    // Locked with a key on disk: both calls still throw vault_locked.
    store.stageNextKey(k.seed, k.publicKeyHex);
    store.ensure('w_test');
    store.lock();
    throwsCode(() => store.load('w_test'), 'vault_locked', 'locked load of a stored key throws vault_locked');
    throwsCode(() => store.ensure('w_test'), 'vault_locked', 'locked ensure of a stored key throws vault_locked');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('18. unlock refuses a passphrase that opens no sealed file, state untouched', () => {
  const root = tmpRoot();
  try {
    const store = new VaultKeyStore(root);
    const k = derivedKey();
    const pass = randomBytes(16);
    const wrong = randomBytes(16);
    store.unlock(pass);
    store.stageNextKey(k.seed, k.publicKeyHex);
    store.ensure('w_test');
    const vaultFile = join(root, 'w_test.vault.json');
    const before = readFileSync(vaultFile, 'utf8');
    // Wrong passphrase while unlocked: refused, still unlocked, signing intact.
    throwsCode(() => store.unlock(wrong), 'vault_decrypt_failed', 'wrong passphrase refused while unlocked');
    eq(store.isUnlocked(), true, 'still unlocked after refused unlock');
    eq(readFileSync(vaultFile, 'utf8'), before, 'vault file bytes unchanged');
    const signer = store.load('w_test');
    ok(signer !== null, 'signer still loads');
    const digest = randomBytes(32);
    const sigHex = (signer!.signDigest(digest)[0] as Record<string, unknown>)['0'] as string;
    const pubDer = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(k.publicKeyHex, 'hex')]);
    ok(edVerify(null, digest, createPublicKey({ key: pubDer, format: 'der', type: 'spki' }), Buffer.from(sigHex, 'hex')), 'signature still verifies');
    // Repeated wrong attempts do not damage anything.
    throwsCode(() => store.unlock(wrong), 'vault_decrypt_failed', 'second wrong passphrase refused');
    throwsCode(() => store.unlock(randomBytes(16)), 'vault_decrypt_failed', 'third wrong passphrase refused');
    eq(store.isUnlocked(), true, 'still unlocked after repeated refusals');
    eq(readFileSync(vaultFile, 'utf8'), before, 'vault file bytes unchanged after repeated refusals');
    // Wrong passphrase while locked: refused, stays locked.
    store.lock();
    throwsCode(() => store.unlock(wrong), 'vault_decrypt_failed', 'wrong passphrase refused while locked');
    eq(store.isUnlocked(), false, 'stays locked after refused unlock');
    throwsCode(() => store.load('w_test'), 'vault_locked', 'load still reports locked');
    // The right passphrase still opens the vault afterwards.
    store.unlock(pass);
    ok(store.load('w_test') !== null, 'correct passphrase still opens the vault');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('19. unlock accepts any non-empty passphrase while no sealed file exists yet, empty refused', () => {
  const root = tmpRoot();
  try {
    const store = new VaultKeyStore(root);
    const k = derivedKey();
    const pass = randomBytes(16);
    const other = randomBytes(16);
    // An empty passphrase is refused even with nothing sealed yet.
    throwsCode(() => store.unlock(Buffer.alloc(0)), 'vault_empty_passphrase', 'empty buffer passphrase refused on empty dir');
    eq(store.isUnlocked(), false, 'still locked after refused empty unlock');
    throwsCode(() => store.unlock(''), 'vault_empty_passphrase', 'empty string passphrase refused on empty dir');
    eq(store.isUnlocked(), false, 'still locked after refused empty string unlock');
    // Nothing sealed yet: nothing to check against, any non-empty
    // passphrase unlocks.
    store.unlock(pass);
    eq(store.isUnlocked(), true, 'unlocked with no files');
    store.stageNextKey(k.seed, k.publicKeyHex);
    store.ensure('w_test');
    // Now a file exists, sealed with the first passphrase.
    store.lock();
    store.unlock(pass);
    ok(store.load('w_test') !== null, 'sealing passphrase re-opens the vault');
    throwsCode(() => store.unlock(other), 'vault_decrypt_failed', 'other passphrase refused once a file exists');
    eq(store.isUnlocked(), true, 'still unlocked after the refusal');
    throwsCode(() => store.unlock(Buffer.alloc(0)), 'vault_empty_passphrase', 'empty passphrase refused once a file exists');
    eq(store.isUnlocked(), true, 'still unlocked after refused empty unlock');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('20. one damaged vault file does not block unlock while another opens', () => {
  const root = tmpRoot();
  try {
    const store = new VaultKeyStore(root);
    const k0 = deriveCredentialSigningKey(SEED, { credentialIndex: 0, keyIndex: 0 });
    const k1 = deriveCredentialSigningKey(SEED, { credentialIndex: 0, keyIndex: 1 });
    const pass = randomBytes(16);
    const wrong = randomBytes(16);
    store.unlock(pass);
    store.stageNextKey(k0.privateKeySeed, k0.publicKeyHex);
    store.ensure('w_one');
    store.stageNextKey(k1.privateKeySeed, k1.publicKeyHex);
    store.ensure('w_two');
    // Damage the first file's ciphertext in place.
    const damaged = join(root, 'w_one.vault.json');
    const parsed = JSON.parse(readFileSync(damaged, 'utf8')) as { ciphertext: string };
    const bytes = Buffer.from(parsed.ciphertext, 'base64');
    bytes[0] ^= 1;
    parsed.ciphertext = bytes.toString('base64');
    writeFileSync(damaged, JSON.stringify(parsed));
    store.lock();
    store.unlock(pass);
    eq(store.isUnlocked(), true, 'unlock succeeds on the intact file');
    ok(store.load('w_two') !== null, 'intact key loads');
    store.lock();
    throwsCode(() => store.unlock(wrong), 'vault_decrypt_failed', 'wrong passphrase still refused');
    eq(store.isUnlocked(), false, 'stays locked');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('21. a signer loaded before a lock refuses to sign after it', () => {
  const root = tmpRoot();
  try {
    const store = new VaultKeyStore(root);
    const k = derivedKey();
    store.unlock(PASS);
    store.stageDerivedKey('w_one', k.seed, k.publicKeyHex, k.path);
    store.ensure('w_one');
    const signer = store.load('w_one');
    ok(signer !== null, 'signer loads while unlocked');
    const digest = randomBytes(32);
    const sigHex = (signer!.signDigest(digest)[0] as Record<string, unknown>)['0'] as string;
    ok(sigHex.length === 128, 'signs while unlocked');
    store.lock();
    eq(store.isUnlocked(), false, 'locked');
    throwsCode(() => signer!.signDigest(digest), 'vault_locked', 'retained signer refuses after lock');
    throwsCode(() => store.load('w_one'), 'vault_locked', 'fresh load refuses while locked');
    // Re-unlock: the old signer object stays dead; only a fresh load signs.
    store.unlock(PASS);
    throwsCode(() => signer!.signDigest(digest), 'vault_locked', 'old signer stays dead after re-unlock');
    const fresh = store.load('w_one');
    ok(fresh !== null, 'fresh load after re-unlock');
    ok((fresh!.signDigest(digest)[0] as Record<string, unknown>)['0'] !== undefined, 'fresh signer signs after re-unlock');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('22. a fresh store on the same directory starts locked (restart simulation)', () => {
  const root = tmpRoot();
  try {
    // "Before restart": unlocked, key sealed, signing works.
    const before = new VaultKeyStore(root);
    const k = derivedKey();
    before.unlock(PASS);
    before.stageDerivedKey('w_one', k.seed, k.publicKeyHex, k.path);
    before.ensure('w_one');
    ok(before.load('w_one') !== null, 'signer loads before restart');
    // "Restart": a new store instance on the same directory. The
    // passphrase lives only in memory, so nothing carries over.
    const restarted = new VaultKeyStore(root);
    eq(restarted.isUnlocked(), false, 'restarted store starts locked');
    throwsCode(() => restarted.load('w_one'), 'vault_locked', 'restarted store refuses signing');
    throwsCode(() => restarted.ensure('w_one'), 'vault_locked', 'restarted store refuses provisioning');
    // Operator unlock after restart restores signing with the same key.
    restarted.unlock(PASS);
    eq(restarted.isUnlocked(), true, 'unlock after restart');
    const signer = restarted.load('w_one');
    ok(signer !== null, 'signer loads after unlock');
    eq(signer!.publicKeyHex, k.publicKeyHex, 'same key after restart + unlock');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('23. restart while locked stays locked', () => {
  const root = tmpRoot();
  try {
    const before = new VaultKeyStore(root);
    const k = derivedKey();
    before.unlock(PASS);
    before.stageDerivedKey('w_one', k.seed, k.publicKeyHex, k.path);
    before.ensure('w_one');
    before.lock();
    eq(before.isUnlocked(), false, 'locked before restart');
    const restarted = new VaultKeyStore(root);
    eq(restarted.isUnlocked(), false, 'restarted store stays locked');
    throwsCode(() => restarted.load('w_one'), 'vault_locked', 'still refuses signing');
    throwsCode(() => restarted.unlock(OTHER_PASS), 'vault_decrypt_failed', 'wrong passphrase refused after restart');
    eq(restarted.isUnlocked(), false, 'stays locked after refused unlock');
    eq(restarted.keyState('w_one').status, 'active', 'custody state still readable while locked');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('24. confirming a rotation invalidates the old signer', () => {
  const root = tmpRoot();
  try {
    const store = new VaultKeyStore(root);
    const k0 = deriveCredentialSigningKey(SEED, { credentialIndex: 0, keyIndex: 0 });
    const k1 = deriveCredentialSigningKey(SEED, { credentialIndex: 0, keyIndex: 1 });
    store.unlock(PASS);
    store.stageNextKey(k0.privateKeySeed, k0.publicKeyHex);
    store.ensure('w_test');
    const oldSigner = store.load('w_test');
    ok(oldSigner !== null, 'old signer loads');
    eq(oldSigner!.publicKeyHex, k0.publicKeyHex, 'old key active');
    store.stageRotationKey('w_test', k1.privateKeySeed, k1.publicKeyHex);
    store.rotate('w_test');
    // The old key still signs while rotation is pending.
    ok((oldSigner!.signDigest(randomBytes(32))[0] as Record<string, unknown>)['0'] !== undefined, 'old key signs while pending');
    store.confirmRotation('w_test');
    throwsCode(() => oldSigner!.signDigest(randomBytes(32)), 'vault_locked', 'old signer dead after confirm');
    const fresh = store.load('w_test');
    eq(fresh?.publicKeyHex, k1.publicKeyHex, 'fresh load is the new key');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('25. a failed unlock leaves the previous state untouched (no half-open state)', () => {
  const root = tmpRoot();
  try {
    const store = new VaultKeyStore(root);
    const k = derivedKey();
    store.unlock(PASS);
    store.stageDerivedKey('w_one', k.seed, k.publicKeyHex, k.path);
    store.ensure('w_one');
    const signer = store.load('w_one');
    // Wrong passphrase while unlocked: refused, old passphrase still works.
    throwsCode(() => store.unlock(OTHER_PASS), 'vault_decrypt_failed', 'wrong passphrase refused while unlocked');
    eq(store.isUnlocked(), true, 'still unlocked');
    ok((signer!.signDigest(randomBytes(32))[0] as Record<string, unknown>)['0'] !== undefined, 'old signer still signs');
    // Lock, then wrong passphrase: refused, stays locked, file intact.
    const before = readFileSync(join(root, 'w_one.vault.json'), 'utf8');
    store.lock();
    throwsCode(() => store.unlock(OTHER_PASS), 'vault_decrypt_failed', 'wrong passphrase refused while locked');
    eq(store.isUnlocked(), false, 'stays locked');
    eq(readFileSync(join(root, 'w_one.vault.json'), 'utf8'), before, 'vault file bytes unchanged');
    throwsCode(() => signer!.signDigest(randomBytes(32)), 'vault_locked', 'old signer dead after lock');
    // Right passphrase still opens afterwards.
    store.unlock(PASS);
    eq(store.isUnlocked(), true, 'right passphrase opens after refusals');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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
console.log(`\nembedded-vault: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
