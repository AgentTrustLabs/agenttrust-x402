/**
 * Agent A — used identity credential numbers from an operator's local
 * Concordium mobile-wallet backup. Offline, synthetic fixtures only:
 * no real wallet data, no seed, no private key, no chain call, no broadcast.
 *
 * The backup is decrypted locally with the official SDK helper; only the
 * identity's `nextAccountNumber` is read (used = 0..next-1). Nothing is
 * transmitted and nothing sensitive is printed.
 */
import { eq, ok } from './helpers.mjs';
import { createCipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decryptMobileWalletExport } from '@concordium/web-sdk/nodejs';
import {
  parseUsedIndexesArg,
  mergeUsedIndexes,
  usedIdentityNumbersFromMobileWalletExport,
  backupFileProblem,
  readPasswordFile,
  selectBackupIdentity,
  identityInputFromBackupIdentity,
} from '../src/pairing/usedIdentityNumbers.js';
import { validateIdentityInput } from '../src/pairing/agentCredentialDeployment.js';

const password = 'synthetic-test-password';
const identity = {
  identityProvider: { ipInfo: { ipIdentity: 1 } },
  identityObject: { idCredPub: 'aa'.repeat(32) },
  prfKey: 'bb'.repeat(32),
  idCredSecret: 'cc'.repeat(32),
  randomness: 'dd'.repeat(32),
};

function encryptBackup(backup: unknown): string {
  const salt = randomBytes(16);
  const iv = randomBytes(16);
  const key = pbkdf2Sync(password, salt, 1000, 32, 'sha256');
  const cipher = createCipheriv('AES-256-CBC', key, iv);
  const cipherText = Buffer.concat([cipher.update(JSON.stringify(backup), 'utf8'), cipher.final()]).toString('base64');
  return JSON.stringify({
    cipherText,
    metadata: {
      keyLen: 32,
      iterations: 1000,
      salt: salt.toString('base64'),
      initializationVector: iv.toString('base64'),
      encryptionMethod: 'AES-256',
      keyDerivationMethod: 'PBKDF2WithHmacSHA256',
      hashAlgorithm: 'sha256',
    },
  });
}

function backupWith(identities: unknown[]): unknown {
  return { type: 'concordium-mobile-wallet-data', v: 1, identities };
}

function walletIdentity(next: number, ipIdentity = 1, name = 'Owner identity', accounts: unknown[] = []): unknown {
  return {
    name,
    identityProvider: { ipInfo: { ipIdentity }, arsInfos: {} },
    identityObject: { idCredPub: 'aa'.repeat(32) },
    nextAccountNumber: next,
    accounts,
    privateIdObjectData: { aci: { prfKey: 'bb'.repeat(32), credentialHolderInformation: { idCredSecret: 'cc'.repeat(32) } }, randomness: 'dd'.repeat(32) },
  };
}

function decryptOrThrow(encrypted: string, passwordOverride?: string): unknown {
  return decryptMobileWalletExport(JSON.parse(encrypted), passwordOverride ?? password);
}

const tests: Array<[string, () => void]> = [];
tests.push(['parse: comma list accepted', () => {
  const r = parseUsedIndexesArg('0,1,3');
  ok(r.ok, JSON.stringify(r));
  eq(JSON.stringify((r as { used: number[] }).used), '[0,1,3]', 'parsed list');
}]);
tests.push(['parse: malformed token refused', () => {
  const r = parseUsedIndexesArg('0,foo,3');
  ok(!r.ok, 'must refuse');
  ok(/used index/i.test((r as { reason: string }).reason), 'names used index');
}]);
tests.push(['parse: out-of-range refused', () => {
  const r = parseUsedIndexesArg('0,26');
  ok(!r.ok, 'must refuse');
}]);
tests.push(['backup: used numbers derived from nextAccountNumber', () => {
  const decrypted = decryptMobileWalletExport(JSON.parse(encryptBackup(backupWith([walletIdentity(2)]))), password);
  const r = usedIdentityNumbersFromMobileWalletExport(decrypted, identity);
  ok(r.ok, JSON.stringify(r));
  eq(JSON.stringify((r as { used: number[] }).used), '[0,1]', 'used set');
  eq((r as { identityName: string }).identityName, 'Owner identity', 'identity name');
}]);
tests.push(['backup: wrong identity refused', () => {
  const decrypted = decryptMobileWalletExport(JSON.parse(encryptBackup(backupWith([walletIdentity(2, 2)]))), password);
  const r = usedIdentityNumbersFromMobileWalletExport(decrypted, identity);
  ok(!r.ok, 'must refuse');
}]);
tests.push(['backup: ambiguous identity refused', () => {
  const decrypted = decryptMobileWalletExport(JSON.parse(encryptBackup(backupWith([walletIdentity(2), walletIdentity(3)]))), password);
  const r = usedIdentityNumbersFromMobileWalletExport(decrypted, identity);
  ok(!r.ok, 'must refuse');
}]);
tests.push(['backup: invalid nextAccountNumber refused', () => {
  const decrypted = decryptMobileWalletExport(JSON.parse(encryptBackup(backupWith([walletIdentity(27)]))), password);
  const r = usedIdentityNumbersFromMobileWalletExport(decrypted, identity);
  ok(!r.ok, 'must refuse');
}]);
tests.push(['encrypted backup: wrong password is refused', () => {
  const enc = encryptBackup(backupWith([walletIdentity(2)]));
  let threw = false;
  try { decryptOrThrow(enc, 'wrong-password'); } catch { threw = true; }
  ok(threw, 'must refuse wrong password');
}]);

tests.push(['encrypted backup: corrupted ciphertext is refused', () => {
  const enc = encryptBackup(backupWith([walletIdentity(2)]));
  const obj = JSON.parse(enc);
  obj.cipherText = obj.cipherText.slice(0, -2) + (obj.cipherText.endsWith('AA') ? 'BB' : 'AA');
  let threw = false;
  try { decryptOrThrow(JSON.stringify(obj)); } catch { threw = true; }
  ok(threw, 'must refuse corrupted ciphertext');
}]);

tests.push(['encrypted backup: plaintext JSON is refused', () => {
  let threw = false;
  try { decryptOrThrow(JSON.stringify(backupWith([walletIdentity(2)]))); } catch { threw = true; }
  ok(threw, 'unencrypted export must not parse as encrypted backup');
}]);

tests.push(['incomplete backup: missing type / identities is refused', () => {
  const r = usedIdentityNumbersFromMobileWalletExport({ v: 1 }, identity);
  ok(!r.ok, 'must refuse');
  const r2 = usedIdentityNumbersFromMobileWalletExport({ type: 'concordium-mobile-wallet-data', v: 1 }, identity);
  ok(!r2.ok, 'must refuse');
}]);

tests.push(['incomplete identity: missing / malformed nextAccountNumber refused', () => {
  const base = backupWith([walletIdentity(2)]);
  const arr = (base as { identities: Record<string, unknown>[] }).identities;
  delete arr[0]['nextAccountNumber'];
  ok(!usedIdentityNumbersFromMobileWalletExport(base, identity).ok, 'missing refused');
  const s = backupWith([walletIdentity(2)]);
  (s as { identities: Record<string, unknown>[] }).identities[0]['nextAccountNumber'] = '2';
  ok(!usedIdentityNumbersFromMobileWalletExport(s, identity).ok, 'string refused');
  const neg = backupWith([walletIdentity(-1)]);
  ok(!usedIdentityNumbersFromMobileWalletExport(neg, identity).ok, 'negative refused');
}]);

tests.push(['fresh identity: zero used numbers assumed (empty set)', () => {
  const decrypted = decryptOrThrow(encryptBackup(backupWith([walletIdentity(0)])));
  const r = usedIdentityNumbersFromMobileWalletExport(decrypted, identity);
  ok(r.ok, JSON.stringify(r));
  eq(JSON.stringify((r as { used: number[] }).used), '[]', 'no number assumed used');
}]);

tests.push(['identity numbers derive from nextAccountNumber, not account indexes', () => {
  // Wallet accounts may sit at arbitrary ACCOUNT credential indexes;
  // the helper must still report the IDENTITY credential numbers 0..next-1.
  const decrypted = decryptOrThrow(encryptBackup(backupWith([walletIdentity(3, 1, 'Owner', [{ accountIndex: 7 }, { accountIndex: 2 }])])));
  const r = usedIdentityNumbersFromMobileWalletExport(decrypted, identity);
  ok(r.ok, JSON.stringify(r));
  eq(JSON.stringify((r as { used: number[] }).used), '[0,1,2]', 'identity numbers, not [2,7]');
}]);

tests.push(['operator file modes: wallet backup and password must be 0600', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-ops-'));
  try {
    const backup = join(dir, 'backup.json');
    const pw = join(dir, 'pass.txt');
    writeFileSync(backup, '{}', { mode: 0o600 });
    writeFileSync(pw, 'synthetic\n', { mode: 0o600 });
    eq(backupFileProblem(backup), null, '0600 backup accepted');
    eq((readPasswordFile(pw) as { password: string }).password, 'synthetic', 'password trimmed');
    chmodSync(backup, 0o644);
    ok(backupFileProblem(backup) !== null, '0644 backup refused');
    chmodSync(pw, 0o644);
    ok(!readPasswordFile(pw).ok, '0644 password refused');
    ok(backupFileProblem(join(dir, 'missing')) !== null, 'missing backup refused');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}]);

tests.push(['identity selection: single backup identity is unambiguous', () => {
  const decrypted = decryptOrThrow(encryptBackup(backupWith([walletIdentity(2)])));
  const s = selectBackupIdentity(decrypted);
  ok(s.ok, JSON.stringify(s));
  eq((s as { name: string }).name, 'Owner identity', 'selected name');
}]);
tests.push(['identity selection: multiple identities require explicit name', () => {
  const decrypted = decryptOrThrow(encryptBackup(backupWith([walletIdentity(2, 1, 'A'), walletIdentity(3, 2, 'B')])));
  ok(!selectBackupIdentity(decrypted).ok, 'ambiguous refused');
  const s = selectBackupIdentity(decrypted, 'B');
  ok(s.ok, JSON.stringify(s));
  eq((s as { name: string }).name, 'B', 'name honoured');
  ok(!selectBackupIdentity(decrypted, 'missing').ok, 'unknown name refused');
}]);
tests.push(['IdentityInput: derived from official backup fields and accepted by SDK validator', () => {
  const decrypted = decryptOrThrow(encryptBackup(backupWith([walletIdentity(2)])));
  const sel = selectBackupIdentity(decrypted);
  ok(sel.ok, 'selected');
  const r = identityInputFromBackupIdentity((sel as { identity: Record<string, unknown> }).identity);
  ok(r.ok, JSON.stringify(r));
  const input = (r as { identityInput: Record<string, unknown> }).identityInput;
  eq(validateIdentityInput(input), null, 'builder structural gate passes');
  eq(String(input['prfKey']), 'bb'.repeat(32), 'prfKey from aci');
  eq(String(input['idCredSecret']), 'cc'.repeat(32), 'idCredSecret from holder');
  eq(String(input['randomness']), 'dd'.repeat(32), 'randomness from private data');
}]);
tests.push(['IdentityInput: incomplete private data refused', () => {
  const bad = { name: 'broken', identityProvider: {}, identityObject: {} };
  ok(!identityInputFromBackupIdentity(bad).ok, 'refused');
}]);

tests.push(['merge: explicit and derived must agree', () => {
  ok(mergeUsedIndexes([0, 1], [0, 1]).ok, 'agree');
  ok(!mergeUsedIndexes([0], [0, 1]).ok, 'disagree must fail');
  ok(mergeUsedIndexes(undefined, [0, 1]).ok, 'derived alone accepted');
}]);

let failed = 0;
for (const [name, fn] of tests) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name} — ${(e as Error).message}`); }
}
console.log(`\nagent-a-used-indexes-from-backup: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
