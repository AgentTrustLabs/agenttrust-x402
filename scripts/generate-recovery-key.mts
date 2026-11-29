/**
 * LOCAL operator recovery-key generation (Agent A provisioning).
 *
 * Generates a genuine Ed25519 key pair, saves the PRIVATE key as PKCS8 PEM
 * to an absolute local path with mode 0600, and prints ONLY the raw 32-byte
 * public key (64 hex) plus its fingerprint. The private key is never printed,
 * placed in argv, logged, or transmitted.
 *
 * Usage (local device):
 *   npx tsx scripts/generate-recovery-key.mts <absolute-private-key-path> \
 *     [--verify-public <64-hex>] \
 *     [--backup-copy <absolute-backup-path>]
 *
 * Lifecycle:
 *   - the public hex is supplied to deploy-agent-credential.mts --recovery-key;
 *   - the private PEM stays offline; back it up to encrypted operator storage;
 *   - the same key is what the owner's recovery credential on Agent A's
 *     account carries, so losing the private key loses recovery control.
 */
import { copyFileSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';

const out = process.argv[2];
if (!out || !out.startsWith('/')) {
  console.error('usage: generate-recovery-key.mts <absolute-private-key-path> [--verify-public <64-hex>] [--backup-copy <path>]');
  process.exit(2);
}
const verifyPublic = (() => {
  const i = process.argv.indexOf('--verify-public');
  return i >= 0 ? process.argv[i + 1] : undefined;
})();
const backupCopy = (() => {
  const i = process.argv.indexOf('--backup-copy');
  return i >= 0 ? process.argv[i + 1] : undefined;
})();
const fail = (message: string): never => { console.error(`generate-recovery-key: ${message}`); process.exit(1); };

if (existsSync(out)) fail(`refusing to overwrite existing key file: ${out}`);
if (backupCopy !== undefined && existsSync(backupCopy)) fail(`refusing to overwrite backup file: ${backupCopy}`);

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const rawPublicHex = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');

// Verify the saved private key actually corresponds to the public key we print.
const derivedFromPrivate = createPublicKey(pem)
  .export({ type: 'spki', format: 'der' })
  .subarray(-32)
  .toString('hex');
if (derivedFromPrivate !== rawPublicHex) fail('internal correspondence check failed');
if (!/^[0-9a-f]{64}$/.test(rawPublicHex)) fail('public key is not raw 32-byte hex');

if (verifyPublic !== undefined) {
  if (verifyPublic.toLowerCase() !== rawPublicHex) {
    fail('saved private key does not match --verify-public; refusing to expose a mismatched pair');
  }
}

writeFileSync(out, pem, { mode: 0o600 });
const mode = statSync(out).mode & 0o777;
if (mode !== 0o600) fail(`private key file mode is ${mode.toString(8)}, expected 0600`);

if (backupCopy !== undefined) {
  copyFileSync(out, backupCopy);
  // chmod the copy explicitly (copyFileSync preserves content only).
  const { chmodSync } = await import('node:fs');
  chmodSync(backupCopy, 0o600);
  if ((statSync(backupCopy).mode & 0o777) !== 0o600) fail('backup copy is not 0600');
}

const fingerprint = createHash('sha256').update(Buffer.from(rawPublicHex, 'hex')).digest('hex');
console.log(`recovery private key written: ${out} (0600)`);
if (backupCopy !== undefined) console.log(`offline backup copy:           ${backupCopy} (0600)`);
console.log(`public key hex:                ${rawPublicHex}`);
console.log(`fingerprint (sha256 of pub):   ${fingerprint}`);
console.log('keep the private key offline; supply only the public hex to the deploy command.');
