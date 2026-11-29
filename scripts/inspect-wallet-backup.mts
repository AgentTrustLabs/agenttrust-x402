/**
 * LOCAL-ONLY operator helper: inspect an encrypted Concordium mobile-wallet
 * backup and emit the MINIMUM non-secret metadata needed to coordinate with
 * a remote checkout. Never uploads the backup, password, seed, PRF key,
 * idCredSecret, randomness or private keys. Run this on the operator's own
 * trusted device, not on the VPS.
 *
 * Usage (local device):
 *   npx tsx scripts/inspect-wallet-backup.mts \
 *     --backup <encrypted-backup.json> \
 *     --password-file <0600-file> \
 *     [--identity-name <name>] \
 *     --out <metadata.json>
 *
 * The output contains ONLY: identity name, nextAccountNumber, used identity
 * credential numbers and a shape-valid flag. No key material is written.
 */
import { writeFileSync } from 'node:fs';
import {
  backupFileProblem,
  identityInputFromBackupIdentity,
  readPasswordFile,
  selectBackupIdentity,
  usedIdentityNumbersFromBackupIdentity,
} from '../src/pairing/usedIdentityNumbers.js';
import { decryptMobileWalletExport } from '@concordium/web-sdk/nodejs';

const args = process.argv.slice(2);
function value(flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith('--')) return undefined;
  return v;
}

const backupPath = value('--backup');
const passwordPath = value('--password-file');
const identityName = value('--identity-name');
const walletId = value('--wallet-id');
const walletPublicKey = value('--wallet-public-key');
const outPath = value('--out');
if (!backupPath || !passwordPath || !outPath) {
  console.error('usage: npx tsx scripts/inspect-wallet-backup.mts --backup <file> --password-file <0600 file> [--identity-name <name>] --out <metadata.json>');
  process.exit(2);
}
const fail = (message: string): never => { console.error(`inspect-wallet-backup: ${message}`); process.exit(1); };

const backupProblem = backupFileProblem(backupPath);
if (backupProblem !== null) fail(backupProblem);
const pw = readPasswordFile(passwordPath);
if (!pw.ok) fail(pw.reason);

let decrypted: unknown;
try { decrypted = decryptMobileWalletExport(JSON.parse((await import('node:fs')).readFileSync(backupPath, 'utf8')), pw.password); }
catch (e) { fail(`cannot decrypt wallet backup locally: ${(e as Error)?.message ?? e}`); }

const selected = selectBackupIdentity(decrypted, identityName);
if (!selected.ok) fail(selected.reason);
const used = usedIdentityNumbersFromBackupIdentity(selected.identity);
if (!used.ok) fail(used.reason);
const input = identityInputFromBackupIdentity(selected.identity);
if (!input.ok) fail(input.reason);

const metadata = {
  type: 'agenttrust-local-provisioning-metadata',
  network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
  identityName: used.identityName,
  nextAccountNumber: used.nextAccountNumber,
  usedIdentityNumbers: used.used,
  identityInputShapeValid: true,
  ...(walletId !== undefined ? { walletId } : {}),
  ...(walletPublicKey !== undefined ? { signingPublicKeyHex: walletPublicKey } : {}),
  note: 'No key material included. Derived locally; the node remains the final authority.',
};
writeFileSync(outPath, JSON.stringify(metadata, null, 2), { mode: 0o600 });
console.log('local backup inspection PASS — no secrets were printed or written');
console.log(`  identity:            "${used.identityName}"`);
console.log(`  nextAccountNumber:   ${used.nextAccountNumber}`);
console.log(`  used identity numbers: ${used.used.join(',') || '(none)'}`);
console.log(`  IdentityInput shape: valid (material stayed in memory)`);
console.log(`  metadata written:    ${outPath} (0600, non-secret)`);
