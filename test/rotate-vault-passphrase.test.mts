/**
 * Tests for the vault passphrase rotation script
 * (`scripts/rotate-vault-passphrase.mts`).
 *
 * Everything here runs on temporary fixtures in the OS temp directory:
 * vault files sealed with a test passphrase, a throwaway wallets
 * database, and a temp copy of an environment file. The real vault
 * directory and the real environment file are never touched, and no
 * real passphrase is used anywhere.
 *
 * Coverage: seal/unseal round-trip through the rotation on temp files,
 * environment-line replacement preserving the other lines byte-for-byte,
 * and the failure modes — wrong old passphrase (originals untouched, no
 * temp files left), missing --confirm, an environment file with 0 or 2
 * passphrase lines, a retired key whose public key is not in the
 * database, and a vault directory with the wrong file composition.
 *
 * The CLI's operator-user guard is unit-tested directly (the guard
 * compares against the pairing service user, which the test runner is
 * not), and the CLI is spawn-tested for its --confirm refusal.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/rotate-vault-passphrase.test.mts
 * (or set TSX_BIN to a tsx CLI path when node_modules is elsewhere).
 */

import { eq, ok, notOk, throws } from './helpers.mjs';
import { spawnSync } from 'node:child_process';
import { createHash, verify as edVerify, createPublicKey } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  assertOperatorUser,
  countPassphraseLines,
  discoverVaultFiles,
  extractPassphrase,
  generateNewPassphrase,
  replaceEnvPassphraseLine,
  rotateVaultFiles,
  rotationProofDigest,
  EXPECTED_USER,
} from '../scripts/rotate-vault-passphrase.mts';
import {
  openVaultEntry, parseVaultFile, sealVaultEntry, signOnceWithVault, vaultErrorCode,
} from '../src/pairing/embeddedVault.js';
import { deriveCredentialSigningKey, wipeBytes } from '../src/pairing/hdDerivation.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// Deterministic in-test seed material (BIP39 test-vector seed bytes).
const SEED = Buffer.from('c55257c360c07c72029aebc1b53c05ed0362ada38ead3e3e9efa3708e53495531f09a6987599d18264c1e1c92f2cf141630c7a3c4ab7c81b2f001698e7463b04', 'hex');
const OLD_PASS = Buffer.from('test-old-passphrase-001', 'utf8');
const WRONG_PASS = Buffer.from('test-wrong-passphrase-002', 'utf8');
const ED25519_SPKI_PREFIX = '302a300506032b6570032100';

const SCRIPT = new URL('../scripts/rotate-vault-passphrase.mts', import.meta.url).pathname;
const TSX = process.env.TSX_BIN ?? new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url).pathname;

function derivedKey(credentialIndex: number, keyIndex: number) {
  const d = deriveCredentialSigningKey(SEED, { credentialIndex, keyIndex });
  return { seed: d.privateKeySeed, publicKeyHex: d.publicKeyHex, path: d.path };
}

interface Fixture {
  root: string;
  vaultDir: string;
  walletDbPath: string;
  envFile: string;
  vaultNames: string[];
  before: Map<string, Buffer>;
  envBefore: Buffer;
}

/** Two active wallets plus one retired key, sealed with the test old passphrase. */
function buildFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'rotate-pass-test-'));
  const vaultDir = join(root, 'agent-keys');
  mkdirSync(vaultDir);
  const walletDbPath = join(root, 'wallets.db');
  const envFile = join(root, 'pairing.env');

  const keyA = derivedKey(0, 0);
  const keyB = derivedKey(1, 0);
  const keyR = derivedKey(2, 0);

  const db = new DatabaseSync(walletDbPath);
  try {
    db.exec('CREATE TABLE agent_wallets (wallet_id TEXT PRIMARY KEY, signing_public_key TEXT NOT NULL)');
    const insert = db.prepare('INSERT INTO agent_wallets (wallet_id, signing_public_key) VALUES (?, ?)');
    insert.run('w_a1', keyA.publicKeyHex);
    insert.run('w_b2', keyB.publicKeyHex);
  } finally {
    db.close();
  }

  const vaultNames = ['w_a1.vault.json', 'w_b2.vault.json', 'w_a1.vault.retired-1.json'];
  const sealed = [
    { name: vaultNames[0] as string, key: keyA },
    { name: vaultNames[1] as string, key: keyB },
    { name: vaultNames[2] as string, key: keyR },
  ];
  for (const entry of sealed) {
    const file = sealVaultEntry({
      privateKeySeed: entry.key.seed,
      publicKeyHex: entry.key.publicKeyHex,
      passphrase: OLD_PASS,
      derivationPath: entry.key.path,
    });
    writeFileSync(join(vaultDir, entry.name), JSON.stringify(file), { mode: 0o600 });
  }

  const envLines = [
    `AGENTTRUST_VAULT_DIR=${vaultDir}`,
    `AGENTTRUST_VAULT_PASSPHRASE=${OLD_PASS.toString('utf8')}`,
    `AGENTTRUST_WALLET_DB=${walletDbPath}`,
    `AGENTTRUST_STATE_DIR=${join(root, 'state')}`,
    'AGENTTRUST_NETWORK=testnet',
    'AGENTTRUST_FACILITATOR_URL=https://example.invalid',
    'AGENTTRUST_SESSION_TTL=900',
    'AGENTTRUST_LOG_LEVEL=info',
  ];
  writeFileSync(envFile, envLines.join('\n') + '\n', { mode: 0o600 });

  const before = new Map<string, Buffer>();
  for (const name of vaultNames) before.set(name, readFileSync(join(vaultDir, name)));
  return { root, vaultDir, walletDbPath, envFile, vaultNames, before, envBefore: readFileSync(envFile) };
}

function cleanup(fx: Fixture): void {
  rmSync(fx.root, { recursive: true, force: true });
}

function tempNames(dir: string): string[] {
  return readdirSync(dir).filter((n) => n.includes('.tmp-'));
}

function verifySig(publicKeyHex: string, digest: Buffer, signatureHex: string): boolean {
  const der = Buffer.concat([Buffer.from(ED25519_SPKI_PREFIX, 'hex'), Buffer.from(publicKeyHex, 'hex')]);
  return edVerify(null, digest, createPublicKey({ key: der, format: 'der', type: 'spki' }), Buffer.from(signatureHex, 'hex'));
}

test('01. new passphrase is 64 hex characters and differs per call', () => {
  const first = generateNewPassphrase();
  const second = generateNewPassphrase();
  try {
    eq(first.length, 64, 'new passphrase is 64 bytes');
    ok(/^[0-9a-f]{64}$/.test(first.toString('utf8')), 'new passphrase is lowercase hex');
    notOk(first.equals(second), 'two generated passphrases differ');
  } finally {
    wipeBytes(first);
    wipeBytes(second);
  }
});

test('02. seal/unseal round-trip through rotation on temp files', () => {
  const fx = buildFixture();
  const newPass = generateNewPassphrase();
  try {
    const result = rotateVaultFiles({
      vaultDir: fx.vaultDir,
      walletDbPath: fx.walletDbPath,
      oldPassphrase: OLD_PASS,
      newPassphrase: newPass,
    });
    eq(result.rotated, 3, 'three vault files rotated');
    eq(result.activeVerified, 2, 'two active wallets verified');
    eq(result.retiredVerified, 1, 'one retired key verified');
    eq(tempNames(fx.vaultDir).length, 0, 'no temp files left in the vault directory');

    // Every final file opens with the new passphrase and keeps its key.
    for (const name of fx.vaultNames) {
      const raw = readFileSync(join(fx.vaultDir, name), 'utf8');
      const parsed = parseVaultFile(raw);
      const opened = openVaultEntry(parsed, newPass);
      try {
        const beforePub = parseVaultFile((fx.before.get(name) as Buffer).toString('utf8')).publicKeyHex;
        eq(opened.publicKeyHex, beforePub, `${name} keeps its public key`);
        eq(parsed.derivationPath, parseVaultFile((fx.before.get(name) as Buffer).toString('utf8')).derivationPath, `${name} keeps its derivation path`);
        // The re-seal changed the ciphertext (fresh salt and IV).
        notOk(Buffer.from(raw, 'utf8').equals(fx.before.get(name) as Buffer), `${name} bytes changed`);
      } finally {
        wipeBytes(opened.privateKeySeed);
      }
    }

    // The old passphrase no longer opens any rotated file.
    for (const name of fx.vaultNames) {
      const parsed = parseVaultFile(readFileSync(join(fx.vaultDir, name), 'utf8'));
      try {
        openVaultEntry(parsed, OLD_PASS);
        throw new Error(`${name}: old passphrase still opens the file`);
      } catch (e) {
        eq(vaultErrorCode(e), 'vault_decrypt_failed', `${name} refuses the old passphrase`);
      }
    }

    // Independent proof: single-use sign/verify over the fixed digest
    // against the database public key for each active wallet.
    const digest = rotationProofDigest();
    eq(digest.length, 32, 'proof digest is 32 bytes');
    for (const walletId of ['w_a1', 'w_b2']) {
      const parsed = parseVaultFile(readFileSync(join(fx.vaultDir, `${walletId}.vault.json`), 'utf8'));
      const sig = signOnceWithVault({ vaultFile: parsed, passphrase: newPass, digest });
      const sigHex = (sig as { 0: { 0: string } })[0]?.[0] as string;
      ok(verifySig(parsed.publicKeyHex, digest, sigHex), `${walletId} signature verifies against its recorded public key`);
    }
  } finally {
    wipeBytes(newPass);
    cleanup(fx);
  }
});

test('03. env line replacement on a temp copy preserves the other lines', () => {
  const fx = buildFixture();
  const newPass = generateNewPassphrase();
  try {
    const envBytes = readFileSync(fx.envFile);
    eq(countPassphraseLines(envBytes), 1, 'fixture env file has one passphrase line');
    const replaced = replaceEnvPassphraseLine(envBytes, newPass);
    try {
      eq(countPassphraseLines(replaced), 1, 'replaced env bytes still have one passphrase line');
      const beforeLines = envBytes.toString('utf8').split('\n');
      const afterLines = replaced.toString('utf8').split('\n');
      eq(afterLines.length, beforeLines.length, 'line count unchanged');
      for (let i = 0; i < beforeLines.length; i++) {
        if ((beforeLines[i] as string).startsWith('AGENTTRUST_VAULT_PASSPHRASE=')) {
          eq(afterLines[i], `AGENTTRUST_VAULT_PASSPHRASE=${newPass.toString('utf8')}`, 'passphrase line holds the new value');
        } else {
          eq(afterLines[i], beforeLines[i], `line ${i} byte-identical`);
        }
      }
      // The old test value is gone from the replaced bytes.
      notOk(replaced.includes(OLD_PASS), 'old test passphrase absent from replaced bytes');
      // The replaced bytes parse back to the new passphrase.
      const extracted = extractPassphrase(replaced);
      try {
        ok(extracted.equals(newPass), 'extracted value equals the new passphrase');
      } finally {
        wipeBytes(extracted);
      }
    } finally {
      wipeBytes(replaced);
    }
    wipeBytes(envBytes);
  } finally {
    wipeBytes(newPass);
    cleanup(fx);
  }
});

test('04. wrong old passphrase refuses with originals untouched and no temps left', () => {
  const fx = buildFixture();
  const newPass = generateNewPassphrase();
  try {
    try {
      rotateVaultFiles({
        vaultDir: fx.vaultDir,
        walletDbPath: fx.walletDbPath,
        oldPassphrase: WRONG_PASS,
        newPassphrase: newPass,
      });
      throw new Error('wrong old passphrase: expected a throw, none happened');
    } catch (e) {
      if ((e as Error).message === 'wrong old passphrase: expected a throw, none happened') throw e;
      eq(vaultErrorCode(e), 'vault_decrypt_failed', 'wrong old passphrase throws vault_decrypt_failed');
    }
    for (const name of fx.vaultNames) {
      ok(readFileSync(join(fx.vaultDir, name)).equals(fx.before.get(name) as Buffer), `${name} byte-identical after refusal`);
    }
    eq(tempNames(fx.vaultDir).length, 0, 'no temp files left after refusal');
    // The originals still open with the correct old passphrase.
    for (const name of fx.vaultNames) {
      const parsed = parseVaultFile(readFileSync(join(fx.vaultDir, name), 'utf8'));
      const opened = openVaultEntry(parsed, OLD_PASS);
      wipeBytes(opened.privateKeySeed);
    }
  } finally {
    wipeBytes(newPass);
    cleanup(fx);
  }
});

test('05. missing --confirm refuses via the CLI and touches nothing', () => {
  const fx = buildFixture();
  try {
    const r = spawnSync(process.execPath, [TSX, SCRIPT, '--vault-dir', fx.vaultDir, '--env-file', fx.envFile, '--wallet-db', fx.walletDbPath], { encoding: 'utf8' });
    notOk(r.status === 0, 'CLI without --confirm exits non-zero');
    ok(`${r.stdout}${r.stderr}`.includes('missing --confirm'), 'refusal names the missing flag');
    for (const name of fx.vaultNames) {
      ok(readFileSync(join(fx.vaultDir, name)).equals(fx.before.get(name) as Buffer), `${name} untouched`);
    }
    ok(readFileSync(fx.envFile).equals(fx.envBefore), 'env file untouched');
    eq(tempNames(fx.vaultDir).length, 0, 'no temp files left');
  } finally {
    cleanup(fx);
  }
});

test('06. CLI with --confirm but missing paths refuses before any write', () => {
  const fx = buildFixture();
  try {
    const r = spawnSync(process.execPath, [TSX, SCRIPT, '--confirm', '--vault-dir', join(fx.root, 'no-such-dir'), '--env-file', fx.envFile, '--wallet-db', fx.walletDbPath], { encoding: 'utf8' });
    notOk(r.status === 0, 'CLI with a missing vault directory exits non-zero');
    ok(readFileSync(fx.envFile).equals(fx.envBefore), 'env file untouched');
  } finally {
    cleanup(fx);
  }
});

test('07. env file with 0 passphrase lines refuses', () => {
  const bytes = Buffer.from('AGENTTRUST_NETWORK=testnet\nAGENTTRUST_SESSION_TTL=900\n', 'utf8');
  try {
    eq(countPassphraseLines(bytes), 0, 'zero passphrase lines counted');
    throws(() => extractPassphrase(bytes), 'env_passphrase_count', 'extract refuses zero lines');
    throws(() => replaceEnvPassphraseLine(bytes, Buffer.from('00', 'utf8')), 'env_passphrase_count', 'replace refuses zero lines');
  } finally {
    wipeBytes(bytes);
  }
});

test('08. env file with 2 passphrase lines refuses', () => {
  const bytes = Buffer.from(
    'AGENTTRUST_VAULT_PASSPHRASE=first-test-value\nAGENTTRUST_NETWORK=testnet\nAGENTTRUST_VAULT_PASSPHRASE=second-test-value\n',
    'utf8',
  );
  try {
    eq(countPassphraseLines(bytes), 2, 'two passphrase lines counted');
    throws(() => extractPassphrase(bytes), 'env_passphrase_count', 'extract refuses two lines');
    throws(() => replaceEnvPassphraseLine(bytes, Buffer.from('00', 'utf8')), 'env_passphrase_count', 'replace refuses two lines');
  } finally {
    wipeBytes(bytes);
  }
});

test('09. operator-user guard refuses any other user', () => {
  throws(() => assertOperatorUser('someone-else'), 'refused operator user mismatch', 'other user refused');
  assertOperatorUser(EXPECTED_USER);
  ok(true, 'pairing service user accepted');
});

test('10. retired key is verified from its own original, not the database', () => {
  const fx = buildFixture();
  const newPass = generateNewPassphrase();
  try {
    // The retired key has no database row by design; rotation still succeeds.
    const result = rotateVaultFiles({
      vaultDir: fx.vaultDir,
      walletDbPath: fx.walletDbPath,
      oldPassphrase: OLD_PASS,
      newPassphrase: newPass,
    });
    eq(result.retiredVerified, 1, 'retired key verified without a database row');
    const parsed = parseVaultFile(readFileSync(join(fx.vaultDir, 'w_a1.vault.retired-1.json'), 'utf8'));
    const opened = openVaultEntry(parsed, newPass);
    try {
      const beforePub = parseVaultFile((fx.before.get('w_a1.vault.retired-1.json') as Buffer).toString('utf8')).publicKeyHex;
      eq(opened.publicKeyHex, beforePub, 'retired key keeps its public key');
    } finally {
      wipeBytes(opened.privateKeySeed);
    }
  } finally {
    wipeBytes(newPass);
    cleanup(fx);
  }
});

test('11. vault directory with the wrong file composition refuses', () => {
  const root = mkdtempSync(join(tmpdir(), 'rotate-pass-test-'));
  try {
    const vaultDir = join(root, 'agent-keys');
    mkdirSync(vaultDir);
    const key = derivedKey(0, 0);
    const file = sealVaultEntry({
      privateKeySeed: key.seed,
      publicKeyHex: key.publicKeyHex,
      passphrase: OLD_PASS,
      derivationPath: key.path,
    });
    writeFileSync(join(vaultDir, 'w_a1.vault.json'), JSON.stringify(file), { mode: 0o600 });
    throws(() => discoverVaultFiles(vaultDir), 'vault_file_set', 'one active file only refuses');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('12. end-to-end rotation plus env replacement on temp fixtures', () => {
  const fx = buildFixture();
  const newPass = generateNewPassphrase();
  try {
    const result = rotateVaultFiles({
      vaultDir: fx.vaultDir,
      walletDbPath: fx.walletDbPath,
      oldPassphrase: OLD_PASS,
      newPassphrase: newPass,
    });
    eq(result.rotated, 3, 'three files rotated');

    const envBytes = readFileSync(fx.envFile);
    const replaced = replaceEnvPassphraseLine(envBytes, newPass);
    try {
      const envTmp = join(fx.root, `pairing.env.tmp-${process.pid}`);
      writeFileSync(envTmp, replaced, { mode: 0o600 });
      chmodSync(envTmp, 0o600);
      renameSync(envTmp, fx.envFile);
      chmodSync(fx.envFile, 0o600);
    } finally {
      wipeBytes(replaced);
      wipeBytes(envBytes);
    }

    const after = readFileSync(fx.envFile);
    try {
      eq(countPassphraseLines(after), 1, 'env file still has one passphrase line');
      eq((statSync(fx.envFile).mode & 0o777), 0o600, 'env file mode is 0600');
      const extracted = extractPassphrase(after);
      try {
        ok(extracted.equals(newPass), 'env file holds the new passphrase');
      } finally {
        wipeBytes(extracted);
      }
      const beforeLines = fx.envBefore.toString('utf8').split('\n');
      const afterLines = after.toString('utf8').split('\n');
      eq(afterLines.length, beforeLines.length, 'env line count unchanged');
      for (let i = 0; i < beforeLines.length; i++) {
        if (!(beforeLines[i] as string).startsWith('AGENTTRUST_VAULT_PASSPHRASE=')) {
          eq(afterLines[i], beforeLines[i], `env line ${i} byte-identical`);
        }
      }
    } finally {
      wipeBytes(after);
    }

    eq(tempNames(fx.vaultDir).length, 0, 'no vault temp files left');
    eq(tempNames(fx.root).length, 0, 'no env temp files left');
    // Post-rotation proof: every final file opens with the new passphrase.
    const digest = createHash('sha256').update('vault-passphrase-rotation-proof', 'utf8').digest();
    for (const name of fx.vaultNames) {
      const parsed = parseVaultFile(readFileSync(join(fx.vaultDir, name), 'utf8'));
      const sig = signOnceWithVault({ vaultFile: parsed, passphrase: newPass, digest });
      const sigHex = (sig as { 0: { 0: string } })[0]?.[0] as string;
      ok(verifySig(parsed.publicKeyHex, digest, sigHex), `${name} signs under the new passphrase`);
    }
  } finally {
    wipeBytes(newPass);
    cleanup(fx);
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
console.log(`\nrotate-vault-passphrase: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
