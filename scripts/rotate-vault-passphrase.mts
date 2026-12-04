/**
 * Re-seal every vault file in a vault directory under a fresh passphrase,
 * then replace the passphrase line in the environment file.
 *
 * Shape of a run (all-or-nothing, originals untouched on any failure):
 *   1. Refuse unless `--confirm` is present and the invoking user is the
 *      pairing service user.
 *   2. Read the environment file inside this process and take the single
 *      `AGENTTRUST_VAULT_PASSPHRASE=` line. The passphrase value is held
 *      as bytes and wiped after use; it is never printed, logged, hashed,
 *      or passed as a command-line argument.
 *   3. Generate the new passphrase in-process: 32 random bytes rendered
 *      as 64 hex characters. It is stored only in the environment file.
 *   4. For each vault file (two active, one retired): open with the old
 *      passphrase, re-seal with the new passphrase (same seed, same
 *      public key, same derivation path, fresh salt and IV), and write a
 *      `<name>.tmp-<pid>` file (0600) in the vault directory.
 *   5. Verify every temp file before anything is renamed: re-open with
 *      the new passphrase, check the public key against the original
 *      file, and for active wallets check it against the wallets
 *      database record (opened read-only) and prove it with a
 *      VaultKeyStore load plus an Ed25519 sign/verify over a fixed
 *      digest in a scratch directory. Any failure deletes all temp
 *      files, leaves the originals untouched, and exits non-zero.
 *   6. Only after all three verify: rename each temp over its target.
 *   7. Replace the environment-file passphrase line LAST, via a temp
 *      file plus rename in the same directory (0600), preserving every
 *      other line byte-for-byte, then verify the line count is still 1.
 *
 * Output is counts, booleans, file names, and OK/FAIL per step only.
 * No passphrase value, no derived value, and no secret material ever
 * appears in output or in an error.
 *
 * Run as the pairing service user only:
 *   sudo -n -u agenttrust-pairing bash -c 'set -a; source <env file>; set +a; exec <tsx> scripts/rotate-vault-passphrase.mts --confirm --wallet-db <path>'
 * The wallets database path is required: pass `--wallet-db <path>` or
 * set `AGENTTRUST_WALLET_DB`. There is no guessed default.
 */

import { randomBytes, createHash, verify as edVerify, createPublicKey } from 'node:crypto';
import {
  chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  openVaultEntry, parseVaultFile, sealVaultEntry, VaultKeyStore,
} from '../src/pairing/embeddedVault.js';
import { wipeBytes } from '../src/pairing/hdDerivation.js';

// ─── constants ─────────────────────────────────────────────────────────────

export const ENV_PASSPHRASE_KEY = 'AGENTTRUST_VAULT_PASSPHRASE';
export const EXPECTED_USER = 'agenttrust-pairing';
export const DEFAULT_VAULT_DIR = '/home/ubuntu/agenttrust-d1d3-staging/state/agent-keys';
export const DEFAULT_ENV_FILE = '/home/agenttrust-pairing/.agenttrust/pairing.env';
export const EXPECTED_ACTIVE_COUNT = 2;
export const EXPECTED_RETIRED_COUNT = 1;

/** DER prefix for an Ed25519 public key in SubjectPublicKeyInfo form. */
const ED25519_SPKI_PREFIX = '302a300506032b6570032100';

/** Fixed digest the verification signature is made over. */
export function rotationProofDigest(): Buffer {
  return createHash('sha256').update('vault-passphrase-rotation-proof', 'utf8').digest();
}

// ─── new passphrase ────────────────────────────────────────────────────────

/**
 * Generate a fresh passphrase: 32 random bytes rendered as 64 hex
 * characters, held as a byte buffer. No intermediate string of the value
 * is created, so the buffer can be wiped after use.
 */
export function generateNewPassphrase(): Buffer {
  const raw = randomBytes(32);
  const hex = '0123456789abcdef';
  const out = Buffer.alloc(64);
  try {
    for (let i = 0; i < 32; i++) {
      const b = raw[i] as number;
      out[i * 2] = hex.charCodeAt((b >> 4) & 0xf);
      out[i * 2 + 1] = hex.charCodeAt(b & 0xf);
    }
    return out;
  } finally {
    wipeBytes(raw);
  }
}

// ─── environment file (byte-level, no passphrase strings) ──────────────────

function splitLines(buf: Buffer): Buffer[] {
  const lines: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) {
      lines.push(buf.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < buf.length) lines.push(buf.subarray(start));
  return lines;
}

function joinLines(lines: Buffer[]): Buffer {
  const parts: Buffer[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) parts.push(Buffer.from([0x0a]));
    parts.push(lines[i] as Buffer);
  }
  return Buffer.concat(parts);
}

/**
 * Index of the `=` in the passphrase assignment on a line, or -1 when the
 * line is not the passphrase line. Leading whitespace and an optional
 * leading `export ` are skipped; the key must be followed by `=`.
 */
function passphraseAssignment(line: Buffer): number {
  let s = 0;
  while (s < line.length && (line[s] === 0x20 || line[s] === 0x09)) s++;
  let rest = line.subarray(s);
  if (rest.subarray(0, 7).toString('ascii') === 'export ') {
    rest = rest.subarray(7);
    while (rest.length > 0 && (rest[0] === 0x20 || rest[0] === 0x09)) rest = rest.subarray(1);
  }
  if (rest.length <= ENV_PASSPHRASE_KEY.length) return -1;
  if (rest.subarray(0, ENV_PASSPHRASE_KEY.length).toString('ascii') !== ENV_PASSPHRASE_KEY) return -1;
  if (rest[ENV_PASSPHRASE_KEY.length] !== 0x3d) return -1;
  return s + (line.length - rest.length) + ENV_PASSPHRASE_KEY.length;
}

/** How many passphrase lines the environment bytes contain. */
export function countPassphraseLines(envBytes: Buffer): number {
  let count = 0;
  for (const line of splitLines(envBytes)) {
    if (passphraseAssignment(line) >= 0) count++;
  }
  return count;
}

/**
 * The passphrase value from the environment bytes. Throws unless there is
 * exactly one passphrase line. Returns a copy the caller owns and wipes.
 */
export function extractPassphrase(envBytes: Buffer): Buffer {
  const lines = splitLines(envBytes);
  const found: Buffer[] = [];
  for (const line of lines) {
    const eq = passphraseAssignment(line);
    if (eq < 0) continue;
    let value = line.subarray(eq + 1);
    if (value.length > 0 && value[value.length - 1] === 0x0d) value = value.subarray(0, value.length - 1);
    found.push(Buffer.from(value));
  }
  if (found.length !== 1) throw new Error('env_passphrase_count');
  return found[0] as Buffer;
}

/**
 * Environment bytes with the passphrase line replaced by the new value,
 * every other line byte-for-byte unchanged. Throws unless there is
 * exactly one passphrase line.
 */
export function replaceEnvPassphraseLine(envBytes: Buffer, newPassphrase: Buffer): Buffer {
  const lines = splitLines(envBytes);
  let replaced = 0;
  const out = lines.map((line) => {
    const eq = passphraseAssignment(line);
    if (eq < 0) return line;
    replaced++;
    return Buffer.concat([line.subarray(0, eq + 1), Buffer.from(newPassphrase)]);
  });
  if (replaced !== 1) throw new Error('env_passphrase_count');
  const joined = joinLines(out);
  // Preserve a trailing newline when the input had one.
  if (envBytes.length > 0 && envBytes[envBytes.length - 1] === 0x0a) {
    return Buffer.concat([joined, Buffer.from([0x0a])]);
  }
  return joined;
}

// ─── vault files ───────────────────────────────────────────────────────────

export interface VaultFileSet {
  active: string[];
  retired: string[];
}

/** Active and retired vault file names in a directory. Refuses any other composition. */
export function discoverVaultFiles(vaultDir: string): VaultFileSet {
  const active: string[] = [];
  const retired: string[] = [];
  for (const name of readdirSync(vaultDir)) {
    if (/\.vault\.retired-\d+\.json$/.test(name)) retired.push(name);
    else if (/\.vault\.json$/.test(name)) active.push(name);
  }
  active.sort();
  retired.sort();
  if (active.length !== EXPECTED_ACTIVE_COUNT || retired.length !== EXPECTED_RETIRED_COUNT) {
    throw new Error('vault_file_set');
  }
  return { active, retired };
}

/** Wallet id for a vault file name (the stem before `.vault.json` / `.vault.retired-<n>.json`). */
export function walletIdForVaultFile(fileName: string): string {
  return fileName.replace(/\.vault(\.retired-\d+)?\.json$/, '');
}

/** Signing public key for a wallet id, from a read-only database open. Null when absent. */
export function readWalletPubkey(walletDbPath: string, walletId: string): string | null {
  const db = new DatabaseSync(walletDbPath, { readOnly: true });
  try {
    const row = db
      .prepare('SELECT signing_public_key FROM agent_wallets WHERE wallet_id = ?')
      .get(walletId) as { signing_public_key?: unknown } | undefined;
    const value = row?.signing_public_key;
    return typeof value === 'string' ? value.toLowerCase() : null;
  } finally {
    db.close();
  }
}

function verifySignature(publicKeyHex: string, digest: Buffer, signatureHex: string): boolean {
  try {
    const der = Buffer.concat([
      Buffer.from(ED25519_SPKI_PREFIX, 'hex'),
      Buffer.from(publicKeyHex, 'hex'),
    ]);
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    return edVerify(null, digest, key, Buffer.from(signatureHex, 'hex'));
  } catch {
    return false;
  }
}

/**
 * Prove a resealed temp file through the store path: copy it into a
 * scratch directory under its wallet id, unlock a store on the scratch
 * directory with the new passphrase, load the signer, sign the fixed
 * digest, and verify the signature against the database public key.
 * The scratch directory is removed in all cases.
 */
function verifyWithStore(
  tempPath: string,
  walletId: string,
  newPassphrase: Buffer,
  dbPublicKeyHex: string,
): void {
  const scratch = mkdtempSync(join(tmpdir(), 'vault-rotation-verify-'));
  try {
    writeFileSync(join(scratch, `${walletId}.vault.json`), readFileSync(tempPath, 'utf8'), { mode: 0o600 });
    const store = new VaultKeyStore(scratch);
    store.unlock(newPassphrase);
    try {
      const signer = store.load(walletId);
      if (!signer) throw new Error('verify_signer_missing');
      const digest = rotationProofDigest();
      const sig = signer.signDigest(digest);
      const sigHex = (sig as { 0: { 0: string } })[0]?.[0];
      if (typeof sigHex !== 'string' || !verifySignature(dbPublicKeyHex, digest, sigHex)) {
        throw new Error('verify_signature');
      }
    } finally {
      store.lock();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export interface RotationResult {
  rotated: number;
  activeVerified: number;
  retiredVerified: number;
}

interface SealedTemp {
  name: string;
  kind: 'active' | 'retired';
  walletId: string;
  expectedPublicKeyHex: string;
  tempPath: string;
}

/**
 * Re-seal every vault file under the new passphrase, verify every temp
 * file, and only then rename the temps over the originals. On any
 * failure all temp files are deleted, the originals are untouched, and
 * the error propagates. Passphrases are owned by the caller.
 */
export function rotateVaultFiles(args: {
  vaultDir: string;
  walletDbPath: string;
  oldPassphrase: Buffer;
  newPassphrase: Buffer;
}): RotationResult {
  const { vaultDir, walletDbPath, oldPassphrase, newPassphrase } = args;
  const { active, retired } = discoverVaultFiles(vaultDir);
  const files: Array<{ name: string; kind: 'active' | 'retired' }> = [
    ...active.map((name) => ({ name, kind: 'active' as const })),
    ...retired.map((name) => ({ name, kind: 'retired' as const })),
  ];
  const temps: string[] = [];
  const sealed: SealedTemp[] = [];
  try {
    for (const file of files) {
      const raw = readFileSync(join(vaultDir, file.name), 'utf8');
      const parsed = parseVaultFile(raw);
      const opened = openVaultEntry(parsed, oldPassphrase);
      let resealed;
      try {
        resealed = sealVaultEntry({
          privateKeySeed: opened.privateKeySeed,
          publicKeyHex: opened.publicKeyHex,
          passphrase: newPassphrase,
          derivationPath: parsed.derivationPath ?? null,
        });
      } finally {
        wipeBytes(opened.privateKeySeed);
      }
      const tempPath = join(vaultDir, `${file.name}.tmp-${process.pid}`);
      if (existsSync(tempPath)) throw new Error('temp_file_present');
      writeFileSync(tempPath, JSON.stringify(resealed), { mode: 0o600 });
      chmodSync(tempPath, 0o600);
      temps.push(tempPath);
      sealed.push({
        name: file.name,
        kind: file.kind,
        walletId: walletIdForVaultFile(file.name),
        expectedPublicKeyHex: parsed.publicKeyHex.toLowerCase(),
        tempPath,
      });
    }

    let activeVerified = 0;
    let retiredVerified = 0;
    for (const entry of sealed) {
      const parsed = parseVaultFile(readFileSync(entry.tempPath, 'utf8'));
      const opened = openVaultEntry(parsed, newPassphrase);
      try {
        if (opened.publicKeyHex.toLowerCase() !== entry.expectedPublicKeyHex) {
          throw new Error('verify_pubkey_mismatch');
        }
        if (entry.kind === 'active') {
          const dbPubkey = readWalletPubkey(walletDbPath, entry.walletId);
          if (dbPubkey === null || dbPubkey !== opened.publicKeyHex.toLowerCase()) {
            throw new Error('verify_wallet_record');
          }
          verifyWithStore(entry.tempPath, entry.walletId, newPassphrase, dbPubkey);
          activeVerified++;
        } else {
          retiredVerified++;
        }
      } finally {
        wipeBytes(opened.privateKeySeed);
      }
    }

    for (const entry of sealed) renameSync(entry.tempPath, join(vaultDir, entry.name));

    // Post-rename check: every final file opens with the new passphrase.
    for (const entry of sealed) {
      const parsed = parseVaultFile(readFileSync(join(vaultDir, entry.name), 'utf8'));
      const opened = openVaultEntry(parsed, newPassphrase);
      try {
        if (opened.publicKeyHex.toLowerCase() !== entry.expectedPublicKeyHex) {
          throw new Error('verify_post_rename');
        }
      } finally {
        wipeBytes(opened.privateKeySeed);
      }
    }

    return { rotated: sealed.length, activeVerified, retiredVerified };
  } catch (e) {
    for (const temp of temps) {
      try {
        if (existsSync(temp)) unlinkSync(temp);
      } catch {
        /* already gone */
      }
    }
    throw e;
  }
}

// ─── CLI ───────────────────────────────────────────────────────────────────

interface CliArgs {
  confirm: boolean;
  vaultDir: string;
  envFile: string;
  walletDb: string;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    confirm: false,
    vaultDir: DEFAULT_VAULT_DIR,
    envFile: DEFAULT_ENV_FILE,
    walletDb: process.env.AGENTTRUST_WALLET_DB ?? '',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    const takeValue = (): string => {
      const eq = arg.indexOf('=');
      if (eq >= 0) return arg.slice(eq + 1);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) throw new Error('usage');
      i++;
      return next;
    };
    if (arg === '--confirm') args.confirm = true;
    else if (arg === '--vault-dir' || arg.startsWith('--vault-dir=')) args.vaultDir = takeValue();
    else if (arg === '--env-file' || arg.startsWith('--env-file=')) args.envFile = takeValue();
    else if (arg === '--wallet-db' || arg.startsWith('--wallet-db=')) args.walletDb = takeValue();
    else throw new Error('usage');
  }
  return args;
}

function fail(message: string): number {
  console.error(`FAIL ${message}`);
  return 2;
}

/** Refuse unless the invoking user is the pairing service user. */
export function assertOperatorUser(username: string): void {
  if (username !== EXPECTED_USER) throw new Error('refused operator user mismatch');
}

export async function main(argv: string[]): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(argv);
  } catch {
    console.error('FAIL usage: --confirm [--vault-dir <dir>] [--env-file <path>] [--wallet-db <path>]');
    return 2;
  }
  if (!args.confirm) return fail('refused missing --confirm');
  try {
    assertOperatorUser(userInfo().username);
  } catch {
    return fail('refused operator user mismatch');
  }
  if (args.walletDb.length === 0) return fail('refused wallet database path required');
  let vaultStat: import('node:fs').Stats;
  let envStat: import('node:fs').Stats;
  let dbStat: import('node:fs').Stats;
  try {
    vaultStat = statSync(args.vaultDir);
    envStat = statSync(args.envFile);
    dbStat = statSync(args.walletDb);
  } catch {
    return fail('refused vault directory, env file, or wallet database missing');
  }
  if (!vaultStat.isDirectory() || !envStat.isFile() || !dbStat.isFile()) {
    return fail('refused vault directory, env file, or wallet database missing');
  }

  const envBytes = readFileSync(args.envFile);
  try {
    if (countPassphraseLines(envBytes) !== 1) return fail('refused env passphrase line count');
    const oldPassphrase = extractPassphrase(envBytes);
    const newPassphrase = generateNewPassphrase();
    try {
      let result: RotationResult;
      try {
        result = rotateVaultFiles({
          vaultDir: args.vaultDir,
          walletDbPath: args.walletDb,
          oldPassphrase,
          newPassphrase,
        });
      } catch {
        console.error('FAIL vault rotation verify failed, originals untouched');
        return 1;
      }
      console.log(`OK vault files rotated count=${result.rotated}`);
      console.log(`OK vault files verified active=${result.activeVerified} retired=${result.retiredVerified}`);

      // Environment file last, via temp file plus rename in the same directory.
      const replaced = replaceEnvPassphraseLine(envBytes, newPassphrase);
      try {
        const envTmp = join(dirname(args.envFile), `${basename(args.envFile)}.tmp-${process.pid}`);
        try {
          writeFileSync(envTmp, replaced, { mode: 0o600 });
          chmodSync(envTmp, 0o600);
          renameSync(envTmp, args.envFile);
        } catch {
          try {
            if (existsSync(envTmp)) unlinkSync(envTmp);
          } catch {
            /* already gone */
          }
          throw new Error('env_replace_failed');
        }
        chmodSync(args.envFile, 0o600);
      } finally {
        wipeBytes(replaced);
      }

      const after = readFileSync(args.envFile);
      try {
        if (countPassphraseLines(after) !== 1) {
          console.error('FAIL env verify count');
          return 1;
        }
        const modeOk = (statSync(args.envFile).mode & 0o777) === 0o600;
        console.log(`OK env file replaced lines=1 mode0600=${modeOk}`);
        if (!modeOk) return 1;
      } finally {
        wipeBytes(after);
      }
      console.log('OK rotation complete');
      return 0;
    } finally {
      wipeBytes(oldPassphrase);
      wipeBytes(newPassphrase);
    }
  } finally {
    wipeBytes(envBytes);
  }
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      console.error('FAIL rotation failed');
      process.exitCode = 1;
    },
  );
}
