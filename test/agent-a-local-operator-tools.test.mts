/**
 * Local-only operator tools: wallet-backup inspection (non-secret metadata)
 * and recovery-key lifecycle (private key saved 0600, public hex only).
 * Offline, synthetic fixtures; no chain, no signing by the product, no secrets.
 */
import { spawnSync } from 'node:child_process';
import { createCipheriv, createPublicKey, pbkdf2Sync, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, ok, notOk } from './helpers.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const INSPECT = new URL('../scripts/inspect-wallet-backup.mts', import.meta.url).pathname;
const GENKEY = new URL('../scripts/generate-recovery-key.mts', import.meta.url).pathname;
const PASSWORD = 'synthetic-operator-password';
const PRF = 'bb'.repeat(32), IDCR = 'cc'.repeat(32), RAND = 'dd'.repeat(32);
const tests: Array<[string, () => void]> = [];
const test = (name: string, fn: () => void) => tests.push([name, fn]);

function run(script: string, args: string[]) {
  const r = spawnSync(process.execPath, ['--import', 'tsx', script, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function identity(next: number, name = 'Owner identity') {
  return {
    name,
    identityProvider: { ipInfo: { ipIdentity: 1 }, arsInfos: {} },
    identityObject: { idCredPub: 'aa'.repeat(32) },
    nextAccountNumber: next,
    accounts: [],
    privateIdObjectData: { aci: { prfKey: PRF, credentialHolderInformation: { idCredSecret: IDCR } }, randomness: RAND },
  };
}

function encryptedBackup(identities: unknown[], password = PASSWORD): string {
  const salt = randomBytes(16), iv = randomBytes(16);
  const key = pbkdf2Sync(password, salt, 1000, 32, 'sha256');
  const cipher = createCipheriv('AES-256-CBC', key, iv);
  const body = JSON.stringify({ type: 'concordium-mobile-wallet-data', v: 1, identities });
  const cipherText = Buffer.concat([cipher.update(body, 'utf8'), cipher.final()]).toString('base64');
  return JSON.stringify({
    cipherText,
    metadata: { keyLen: 32, iterations: 1000, salt: salt.toString('base64'), initializationVector: iv.toString('base64'), encryptionMethod: 'AES-256', keyDerivationMethod: 'PBKDF2WithHmacSHA256', hashAlgorithm: 'sha256' },
  });
}

function localFiles(identities: unknown[], password = PASSWORD) {
  const dir = mkdtempSync(join(tmpdir(), 'local-tools-'));
  const backup = join(dir, 'backup.json');
  const pw = join(dir, 'pw.txt');
  const out = join(dir, 'metadata.json');
  writeFileSync(backup, encryptedBackup(identities, password), { mode: 0o600 });
  chmodSync(backup, 0o600);
  writeFileSync(pw, `${password}\n`, { mode: 0o600 });
  chmodSync(pw, 0o600);
  return { dir, backup, pw, out };
}

test('backup inspection: valid backup yields non-secret metadata only', () => {
  const f = localFiles([identity(2)]);
  try {
    const r = run(INSPECT, ['--backup', f.backup, '--password-file', f.pw, '--out', f.out]);
    eq(r.code, 0, `${r.stderr}${r.stdout}`.slice(0, 200));
    const meta = JSON.parse(readFileSync(f.out, 'utf8'));
    eq(meta.type, 'agenttrust-local-provisioning-metadata', 'type');
    eq(meta.nextAccountNumber, 2, 'counter');
    eq(JSON.stringify(meta.usedIdentityNumbers), '[0,1]', 'used identity numbers');
    eq(meta.identityInputShapeValid, true, 'shape valid');
    const combined = `${r.stdout}${readFileSync(f.out, 'utf8')}`;
    for (const secret of [PASSWORD, PRF, IDCR, RAND]) notOk(combined.includes(secret), `no secret ${secret.slice(0, 6)}`);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('backup inspection: wrong password / corrupted backup refused', () => {
  const f = localFiles([identity(2)], 'right-password');
  try {
    writeFileSync(f.pw, 'wrong-password\n', { mode: 0o600 }); chmodSync(f.pw, 0o600);
    ok(run(INSPECT, ['--backup', f.backup, '--password-file', f.pw, '--out', f.out]).code !== 0, 'wrong password refused');
    writeFileSync(f.pw, 'right-password\n', { mode: 0o600 }); chmodSync(f.pw, 0o600);
    const obj = JSON.parse(readFileSync(f.backup, 'utf8'));
    obj.cipherText = obj.cipherText.slice(0, -2) + (obj.cipherText.endsWith('AA') ? 'BB' : 'AA');
    writeFileSync(f.backup, JSON.stringify(obj), { mode: 0o600 }); chmodSync(f.backup, 0o600);
    ok(run(INSPECT, ['--backup', f.backup, '--password-file', f.pw, '--out', f.out]).code !== 0, 'corrupted refused');
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('backup inspection: multiple identities require explicit name', () => {
  const f = localFiles([identity(2, 'A'), identity(3, 'B')]);
  try {
    ok(run(INSPECT, ['--backup', f.backup, '--password-file', f.pw, '--out', f.out]).code !== 0, 'ambiguous refused');
    const r = run(INSPECT, ['--backup', f.backup, '--password-file', f.pw, '--identity-name', 'B', '--out', f.out]);
    eq(r.code, 0, 'named identity accepted');
    eq(JSON.parse(readFileSync(f.out, 'utf8')).identityName, 'B', 'name honoured');
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('backup inspection: wallet id + signing key binding emitted as non-secret fields', () => {
  const f = localFiles([identity(2)]);
  try {
    const r = run(INSPECT, ['--backup', f.backup, '--password-file', f.pw, '--wallet-id', 'w_test', '--wallet-public-key', 'aa'.repeat(32), '--out', f.out]);
    eq(r.code, 0, r.stderr.slice(0, 200));
    const meta = JSON.parse(readFileSync(f.out, 'utf8'));
    eq(meta.walletId, 'w_test', 'wallet id bound');
    eq(meta.signingPublicKeyHex, 'aa'.repeat(32), 'signing key bound');
    notOk(`${r.stdout}${readFileSync(f.out, 'utf8')}`.includes(PASSWORD), 'still no password');
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('recovery key: private key saved 0600; only raw public hex printed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'local-tools-'));
  try {
    const priv = join(dir, 'recovery.pem');
    const r = run(GENKEY, [priv]);
    eq(r.code, 0, r.stderr.slice(0, 200));
    const hex = (r.stdout.match(/public key hex:\s+([0-9a-f]{64})/) ?? [])[1];
    ok(hex, 'raw public hex printed');
    notOk(r.stdout.includes('PRIVATE KEY'), 'PEM not printed');
    const pem = readFileSync(priv, 'utf8');
    ok(pem.includes('PRIVATE KEY'), 'private key file saved');
    eq((statSync(priv).mode & 0o777).toString(8), '600', 'mode 0600');
    const derived = createPublicKey(pem).export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
    eq(derived, hex as string, 'public key matches saved private key');
    ok(run(GENKEY, [priv]).code !== 0, 'overwrite refused');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('recovery key: --verify-public and offline backup copy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'local-tools-'));
  try {
    const priv = join(dir, 'recovery.pem');
    const copy = join(dir, 'offline.pem');
    const first = run(GENKEY, [priv]);
    const hex = (first.stdout.match(/public key hex:\s+([0-9a-f]{64})/) ?? [])[1];
    ok(hex, 'hex present');
    const other = join(dir, 'other.pem');
    run(GENKEY, [other]);
    const matched = run(GENKEY, [join(dir, 'verify-ok.pem'), '--verify-public', hex]);
    eq(matched.code, 1, 'a freshly generated key cannot be forced to match an old public key');
    const mismatch = run(GENKEY, [join(dir, 'mismatch.pem'), '--verify-public', '00'.repeat(32)]);
    eq(mismatch.code, 1, 'mismatched supplied public key refused');
    const withCopy = run(GENKEY, [join(dir, 'k2.pem'), '--backup-copy', copy]);
    eq(withCopy.code, 0, 'backup copy created');
    eq(readFileSync(copy, 'utf8'), readFileSync(join(dir, 'k2.pem'), 'utf8'), 'copy identical');
    eq((statSync(copy).mode & 0o777).toString(8), '600', 'copy 0600');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

let failed = 0;
for (const [name, fn] of tests) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name} — ${(e as Error).message}`); }
}
console.log(`\nagent-a-local-operator-tools: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
