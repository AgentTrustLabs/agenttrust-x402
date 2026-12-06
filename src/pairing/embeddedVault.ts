/**
 * Encrypted agent-wallet vault (format version 2).
 *
 * This is a NEW store. It does not extend the plaintext key file shape:
 * the old store keeps one JSON file per wallet with a base64 PKCS#8
 * private key in the clear (filesystem permissions only). A vault file
 * holds the same key only as an AEAD ciphertext, and the plaintext shape
 * is never copied into the browser or into any other surface.
 *
 * Format (one file per wallet, `<walletId>.vault.json`, 0600, atomic
 * write):
 *   {
 *     "version": 2,
 *     "kdf": { "name": "scrypt", "salt": "<hex 16B>", "n": 16384, "r": 8, "p": 1, "keyLen": 32 },
 *     "cipher": "aes-256-gcm",
 *     "iv": "<hex 12B>",
 *     "ciphertext": "<base64>",
 *     "authTag": "<hex 16B>",
 *     "publicKeyHex": "<hex 32B>",
 *     "derivationPath": "m/44'/919'/0'/0/0'" | null,
 *     "createdAt": <epoch seconds>
 *   }
 * The plaintext is the 32-byte Ed25519 seed. Decryption verifies the
 * recorded public key against the decrypted seed — a vault file whose
 * ciphertext was swapped for another wallet's key is refused instead of
 * silently signing with the wrong key.
 *
 * Key handling:
 *   - The unlock passphrase is held in memory only while the store is
 *     unlocked, and wiped by `lock()`. Per-file keys are derived from it
 *     with scrypt on demand; decrypted seeds live in memory only while
 *     unlocked and are wiped by `lock()`.
 *   - `signOnceWithVault` is the single-operation path: open, sign one
 *     digest, wipe the seed in a `finally`. Long-lived signers returned
 *     by `load()` must be wiped by `lock()`.
 *   - No function here returns, logs, or serializes a private seed, a
 *     passphrase, or a decrypted key. Errors are generic
 *     (`vault_decrypt_failed` covers wrong passphrase and tampering
 *     alike) so they cannot be used as an oracle.
 *
 * Migration from the plaintext store is EXPLICIT and operator-approved,
 * never automatic: `migratePlaintextKeyFile` requires `confirm: true`
 * and returns the new vault file content without touching the source
 * file. The operator verifies the vault, then deletes the plaintext
 * file by hand. No code path converts a plaintext file silently.
 *
 * Recovery phrases: this module never accepts, reads, or stores one.
 * Keys enter the vault as derived 32-byte seeds staged by the operator
 * (`stageDerivedKey`), who derived them outside this module.
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync, sign as edSign } from 'node:crypto';
import {
  appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  ed25519Pkcs8DerFromSeed, ed25519PublicKeyHexFromSeed, parseDerivationPath, wipeBytes,
} from './hdDerivation.js';
import type {
  KeyCustodyState, KeyCustodyStatus, KeyEvent, KeyRotationResult,
  OnChainRevocationStatus, WalletKeyStore, WalletSigner,
} from './walletSigner.js';

// ─── format constants ──────────────────────────────────────────────────────

export const VAULT_FORMAT_VERSION = 2;
export const VAULT_CIPHER = 'aes-256-gcm';
export const VAULT_KDF_NAME = 'scrypt';
export const VAULT_KDF_N = 16384;
export const VAULT_KDF_R = 8;
export const VAULT_KDF_P = 1;
export const VAULT_KDF_KEY_LEN = 32;
export const VAULT_SALT_BYTES = 16;
export const VAULT_IV_BYTES = 12;

export interface VaultFile {
  version: 2;
  kdf: { name: 'scrypt'; salt: string; n: number; r: number; p: number; keyLen: number };
  cipher: 'aes-256-gcm';
  iv: string;
  ciphertext: string;
  authTag: string;
  publicKeyHex: string;
  derivationPath: string | null;
  createdAt: number;
}

// ─── errors ────────────────────────────────────────────────────────────────

export const VAULT_ERROR_CODES = [
  'vault_locked',
  'vault_decrypt_failed',
  'vault_empty_passphrase',
  'vault_no_staged_key',
  'vault_no_staged_rotation_key',
  'vault_migration_requires_confirmation',
  'vault_migration_refused',
  'key_not_found',
  'rotation_pending',
  'no_pending_rotation',
  'key_revoked',
  'key_suspended',
  'wallet_revoked',
] as const;
export type VaultErrorCode = (typeof VAULT_ERROR_CODES)[number];

function vaultError(code: VaultErrorCode, message: string): Error {
  const e = new Error(message);
  (e as Error & { code: VaultErrorCode }).code = code;
  return e;
}

export function vaultErrorCode(e: unknown): VaultErrorCode | null {
  const code = (e as { code?: unknown })?.code;
  if (typeof code === 'string' && (VAULT_ERROR_CODES as readonly string[]).includes(code)) {
    return code as VaultErrorCode;
  }
  return null;
}

// ─── seal / open (pure) ────────────────────────────────────────────────────

function deriveFileKey(passphrase: Uint8Array, saltHex: string): Buffer {
  return scryptSync(passphrase, Buffer.from(saltHex, 'hex'), VAULT_KDF_KEY_LEN, {
    N: VAULT_KDF_N, r: VAULT_KDF_R, p: VAULT_KDF_P, maxmem: 64 * 1024 * 1024,
  });
}

function checkPublicKeyHex(publicKeyHex: string): void {
  if (typeof publicKeyHex !== 'string' || !/^[0-9a-fA-F]{64}$/.test(publicKeyHex)) {
    throw vaultError('vault_migration_refused', 'public key is not 64 hex chars');
  }
}

/**
 * Validate a derivation path for staging. Returns the path unchanged.
 * Only the shape this module derives is accepted
 * (`m/44'/919'/<account>'/0/<keyIndex>'`, every level hardened); anything
 * else is refused before any key material is staged. The path itself is
 * never included in the error — it is key-derivation metadata, not a
 * value to leak into logs.
 */
function checkDerivationPath(path: string): string {
  try {
    parseDerivationPath(path);
  } catch {
    throw vaultError('vault_migration_refused', 'derivation path is not a path this vault derives');
  }
  return path;
}

/**
 * Seal a 32-byte Ed25519 seed into a vault file object. Pure: no I/O.
 * The passphrase is used only to derive the file key and is never stored.
 */
export function sealVaultEntry(args: {
  privateKeySeed: Uint8Array;
  publicKeyHex: string;
  passphrase: Uint8Array;
  derivationPath?: string | null;
  nowSec?: number;
}): VaultFile {
  if (args.privateKeySeed.length !== 32) {
    throw vaultError('vault_migration_refused', 'seed must be 32 bytes');
  }
  if (args.passphrase.length === 0) {
    throw vaultError('vault_migration_refused', 'passphrase must not be empty');
  }
  checkPublicKeyHex(args.publicKeyHex);
  const derivedPub = ed25519PublicKeyHexFromSeed(args.privateKeySeed);
  if (derivedPub.toLowerCase() !== args.publicKeyHex.toLowerCase()) {
    throw vaultError('vault_migration_refused', 'seed does not match the public key');
  }
  const salt = randomBytes(VAULT_SALT_BYTES);
  const iv = randomBytes(VAULT_IV_BYTES);
  const fileKey = deriveFileKey(args.passphrase, salt.toString('hex'));
  try {
    const cipher = createCipheriv(VAULT_CIPHER, fileKey, iv);
    const ciphertext = Buffer.concat([cipher.update(Buffer.from(args.privateKeySeed)), cipher.final()]);
    return {
      version: VAULT_FORMAT_VERSION,
      kdf: { name: VAULT_KDF_NAME, salt: salt.toString('hex'), n: VAULT_KDF_N, r: VAULT_KDF_R, p: VAULT_KDF_P, keyLen: VAULT_KDF_KEY_LEN },
      cipher: VAULT_CIPHER,
      iv: iv.toString('hex'),
      ciphertext: ciphertext.toString('base64'),
      authTag: cipher.getAuthTag().toString('hex'),
      publicKeyHex: args.publicKeyHex.toLowerCase(),
      derivationPath: args.derivationPath ?? null,
      createdAt: args.nowSec ?? Math.floor(Date.now() / 1000),
    };
  } finally {
    wipeBytes(fileKey);
  }
}

/**
 * Open a vault file object with the passphrase. Returns the seed bytes
 * (caller owns them — wipe when done) and the recorded public key.
 * Throws `vault_decrypt_failed` for a wrong passphrase, a tampered file,
 * or a seed/public-key mismatch. No detail is leaked in the error.
 */
export function openVaultEntry(
  file: VaultFile,
  passphrase: Uint8Array,
): { privateKeySeed: Buffer; publicKeyHex: string } {
  if (!file || file.version !== VAULT_FORMAT_VERSION || file.cipher !== VAULT_CIPHER) {
    throw vaultError('vault_decrypt_failed', 'vault file is not a readable format version');
  }
  checkPublicKeyHex(file.publicKeyHex);
  const fileKey = deriveFileKey(passphrase, file.kdf.salt);
  try {
    const decipher = createDecipheriv(VAULT_CIPHER, fileKey, Buffer.from(file.iv, 'hex'));
    decipher.setAuthTag(Buffer.from(file.authTag, 'hex'));
    const seed = Buffer.concat([
      decipher.update(Buffer.from(file.ciphertext, 'base64')),
      decipher.final(),
    ]);
    if (seed.length !== 32) throw new Error('bad plaintext length');
    const derivedPub = ed25519PublicKeyHexFromSeed(seed);
    if (derivedPub.toLowerCase() !== file.publicKeyHex.toLowerCase()) {
      wipeBytes(seed);
      throw new Error('seed/public-key mismatch');
    }
    return { privateKeySeed: seed, publicKeyHex: file.publicKeyHex.toLowerCase() };
  } catch (e) {
    if (vaultErrorCode(e) === 'vault_decrypt_failed') throw e;
    throw vaultError('vault_decrypt_failed', 'vault file cannot be opened with the given passphrase');
  } finally {
    wipeBytes(fileKey);
  }
}

/** Parse vault file JSON. Throws `vault_decrypt_failed` on a bad shape. */
export function parseVaultFile(raw: string): VaultFile {
  try {
    const parsed = JSON.parse(raw) as VaultFile;
    if (parsed.version !== VAULT_FORMAT_VERSION || parsed.cipher !== VAULT_CIPHER) {
      throw new Error('bad version');
    }
    checkPublicKeyHex(parsed.publicKeyHex);
    return parsed;
  } catch (e) {
    if (vaultErrorCode(e)) throw e;
    throw vaultError('vault_decrypt_failed', 'vault file is not readable');
  }
}

/**
 * Sign exactly one digest with a vault file, then wipe the seed. The seed
 * never outlives the call. Returns the signature in the wallet-signer
 * shape (`{ 0: { 0: hex } }`).
 */
export function signOnceWithVault(args: {
  vaultFile: VaultFile;
  passphrase: Uint8Array;
  digest: Uint8Array;
}): { 0: { 0: string } } {
  const { privateKeySeed, publicKeyHex } = openVaultEntry(args.vaultFile, args.passphrase);
  try {
    const signer = makeVaultSigner('single-use', publicKeyHex, privateKeySeed);
    return signer.signDigest(args.digest);
  } finally {
    wipeBytes(privateKeySeed);
  }
}

// ─── migration from the plaintext store ────────────────────────────────────

/**
 * Convert one plaintext key file's contents into a vault file object.
 * Explicit and operator-approved: `confirm` must be `true` or the call
 * refuses. The source content is only read, never modified or deleted —
 * the operator deletes the plaintext file by hand after verifying the
 * vault opens and signs. The plaintext shape (`{ publicKeyHex,
 * privateKeyDer }`, base64 PKCS#8 DER) is parsed here and nowhere else;
 * it is never written into a vault file or a browser payload.
 */
export function migratePlaintextKeyFile(args: {
  keyFileContent: string;
  passphrase: Uint8Array;
  derivationPath?: string | null;
  confirm: boolean;
  nowSec?: number;
}): VaultFile {
  if (args.confirm !== true) {
    throw vaultError(
      'vault_migration_requires_confirmation',
      'plaintext migration requires explicit operator confirmation',
    );
  }
  let parsed: { publicKeyHex: string; privateKeyDer: string };
  try {
    parsed = JSON.parse(args.keyFileContent) as { publicKeyHex: string; privateKeyDer: string };
  } catch {
    throw vaultError('vault_migration_refused', 'plaintext key file is not readable JSON');
  }
  checkPublicKeyHex(parsed.publicKeyHex);
  if (typeof parsed.privateKeyDer !== 'string' || parsed.privateKeyDer.length === 0) {
    throw vaultError('vault_migration_refused', 'plaintext key file has no private key');
  }
  let der: Buffer;
  try {
    der = Buffer.from(parsed.privateKeyDer, 'base64');
  } catch {
    throw vaultError('vault_migration_refused', 'plaintext key file private key is not base64');
  }
  // PKCS#8 DER for Ed25519 ends with the 32-byte seed.
  if (der.length < 32) {
    throw vaultError('vault_migration_refused', 'plaintext key file private key is too short');
  }
  const seed = Buffer.from(der.subarray(-32));
  try {
    return sealVaultEntry({
      privateKeySeed: seed,
      publicKeyHex: parsed.publicKeyHex,
      passphrase: args.passphrase,
      derivationPath: args.derivationPath ?? null,
      nowSec: args.nowSec,
    });
  } finally {
    wipeBytes(seed);
    wipeBytes(der);
  }
}

// ─── signer ────────────────────────────────────────────────────────────────

function makeVaultSigner(walletId: string, publicKeyHex: string, seed: Buffer, isLive?: () => boolean): WalletSigner {
  return {
    walletId,
    publicKeyHex,
    signDigest(digest: Uint8Array): { 0: { 0: string } } {
      // A signer whose seed was wiped (lock, removal, rotation
      // confirmation) refuses instead of signing with the zeroed seed
      // bytes it still references.
      if (isLive !== undefined && !isLive()) {
        throw vaultError('vault_locked', 'vault is locked — unlock it before use');
      }
      const sig = edSign(null, Buffer.from(digest), {
        key: ed25519Pkcs8DerFromSeed(seed), format: 'der', type: 'pkcs8',
      });
      return { 0: { 0: sig.toString('hex') } };
    },
  };
}

/** Public-key prefix for logs/events (12 hex chars — never a secret). */
function pubPrefix(publicKeyHex: string): string {
  return `${publicKeyHex.slice(0, 12)}…`;
}

// ─── vault-backed key store ────────────────────────────────────────────────

/**
 * A `WalletKeyStore` whose keys live only as encrypted vault files.
 *
 * Lifecycle (explicit, operator-driven — nothing here is automatic):
 *   1. `unlock(passphrase)` — hold the passphrase in memory.
 *   2. `stageDerivedKey(walletId, seed, publicKeyHex, derivationPath?)` —
 *      stage a key the operator derived from seed bytes outside this
 *      module. The derivation path (`m/44'/919'/<account>'/0/<keyIndex>'`)
 *      is recorded with the staged key and sealed into the vault file by
 *      `ensure()` / `rotate()`, so the key stays recoverable from the
 *      phrase; an unrecognised path is refused at staging time.
 *   3. `ensure(walletId)` — seal the staged key into `<id>.vault.json`
 *      (0600). Without a staged key `ensure` refuses instead of
 *      inventing a key: a vault wallet is never provisioned with a key
 *      nobody derived on purpose.
 *   4. `load(walletId)` — decrypt and return a signer while unlocked.
 *   5. `lock()` — wipe the passphrase and every decrypted seed.
 *      Signers loaded before the lock stop signing at once: their
 *      liveness guard fails once they leave the cache, so a retained
 *      signer refuses with `vault_locked` instead of signing with
 *      wiped seed bytes.
 *   6. `lockIfIdle(ttlSeconds)` — lock after `ttlSeconds` without any
 *      unlock, staging, sealing, or signing use; the launcher sweeps
 *      this on a timer so an unattended unlocked vault does not stay
 *      unlocked.
 *
 * Rotation is two-phase, like the plaintext store, but the next key must
 * be staged first (`stageRotationKey`): the vault does not retain the
 * seed, so it cannot derive the next key index by itself.
 */
export class VaultKeyStore implements WalletKeyStore {
  private passphrase: Buffer | null = null;
  /** Epoch seconds of the last unlock, staging, sealing, or signing use. Null while locked. */
  private lastActivitySec: number | null = null;
  private readonly staged = new Map<string, { seed: Buffer; publicKeyHex: string; derivationPath: string | null }>();
  private readonly stagedRotation = new Map<string, { seed: Buffer; publicKeyHex: string; derivationPath: string | null }>();
  private nextStaged: { seed: Buffer; publicKeyHex: string; derivationPath: string | null } | null = null;
  private readonly unlockedSigners = new Map<string, { signer: WalletSigner; seed: Buffer }>();

  constructor(private readonly root: string) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    try {
      if ((statSync(root).mode & 0o777) !== 0o700) chmodSync(root, 0o700);
    } catch {
      /* best effort */
    }
  }

  // ── lock state ──

  /** Hold the unlock passphrase in memory. Overwrites any previous one. */
  unlock(passphrase: string | Uint8Array): void {
    const candidate = Buffer.from(
      typeof passphrase === 'string' ? Buffer.from(passphrase, 'utf8') : passphrase,
    );
    // An empty passphrase is refused outright: no caller passes one
    // (the launcher, the unlock route, provisioning, migration, and
    // rotation all require a non-empty passphrase first), and sealing
    // under an empty passphrase is already refused, so an empty unlock
    // could only leave the store unlocked under a passphrase that can
    // never seal anything.
    if (candidate.length === 0) {
      wipeBytes(candidate);
      throw vaultError('vault_empty_passphrase', 'passphrase must not be empty');
    }
    // Validate before replacing anything: when sealed vault files exist,
    // the passphrase must open at least one of them, or the call refuses
    // without touching the current state. A wrong passphrase never
    // replaces a good one and never wipes staged keys or loaded signers.
    // With no sealed file yet there is nothing to check against, so any
    // non-empty passphrase is accepted — provisioning seals the first
    // file with it.
    try {
      if (!this.passphraseOpensAnyVaultFile(candidate)) {
        throw vaultError('vault_decrypt_failed', 'passphrase does not open any sealed vault file');
      }
    } catch (e) {
      wipeBytes(candidate);
      throw e;
    }
    this.lock();
    this.passphrase = candidate;
    this.touchActivity();
  }

  /**
   * True when the passphrase opens at least one sealed vault file, or
   * when no sealed vault file exists yet. A file that cannot be read or
   * opened is skipped, not fatal: one damaged file must not lock the
   * operator out while another file still opens. Only active vault
   * files (`*.vault.json`) are checked; pending, retired, and state
   * files are skipped.
   */
  private passphraseOpensAnyVaultFile(passphrase: Uint8Array): boolean {
    let names: string[];
    try {
      names = readdirSync(this.root).filter((name) => /\.vault\.json$/.test(name));
    } catch {
      return true;
    }
    if (names.length === 0) return true;
    for (const name of names) {
      try {
        const file = parseVaultFile(readFileSync(join(this.root, name), 'utf8'));
        const opened = openVaultEntry(file, passphrase);
        wipeBytes(opened.privateKeySeed);
        return true;
      } catch {
        /* this file does not open with the passphrase; try the next one */
      }
    }
    return false;
  }

  /** Wipe the passphrase, staged keys, and every decrypted seed. Loaded signers stop signing at once (their liveness guard fails once they leave the cache). */
  lock(): void {
    this.lastActivitySec = null;
    if (this.passphrase) {
      wipeBytes(this.passphrase);
      this.passphrase = null;
    }
    for (const staged of this.staged.values()) wipeBytes(staged.seed);
    this.staged.clear();
    for (const staged of this.stagedRotation.values()) wipeBytes(staged.seed);
    this.stagedRotation.clear();
    if (this.nextStaged) {
      wipeBytes(this.nextStaged.seed);
      this.nextStaged = null;
    }
    for (const entry of this.unlockedSigners.values()) wipeBytes(entry.seed);
    this.unlockedSigners.clear();
  }

  isUnlocked(): boolean {
    return this.passphrase !== null;
  }

  private requireUnlocked(): Buffer {
    if (!this.passphrase) {
      throw vaultError('vault_locked', 'vault is locked — unlock it before use');
    }
    return this.passphrase;
  }

  private touchActivity(): void {
    this.lastActivitySec = Math.floor(Date.now() / 1000);
  }

  /**
   * Lock the vault when it has been idle longer than `ttlSeconds`
   * (no unlock, staging, sealing, or signing use since the last
   * activity). Returns true when this call locked the vault, false when
   * it was already locked or still within the TTL. A non-positive TTL
   * never locks on idle. Never throws.
   */
  lockIfIdle(ttlSeconds: number): boolean {
    if (!this.passphrase || this.lastActivitySec === null) return false;
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) return false;
    if (Math.floor(Date.now() / 1000) - this.lastActivitySec <= ttlSeconds) return false;
    this.lock();
    return true;
  }

  // ── staging (operator-supplied derived keys) ──

  /**
   * Stage a derived key for the next `ensure()` call. Copies the seed.
   * `derivationPath` records the HD path the seed was derived at
   * (`m/44'/919'/<account>'/0/<keyIndex>'`); it is sealed into the vault
   * file by `ensure()` so the key stays recoverable from the phrase.
   * Refused when it is not a path this module derives.
   */
  stageDerivedKey(walletId: string, privateKeySeed: Uint8Array, publicKeyHex: string, derivationPath?: string | null): void {
    this.requireUnlocked();
    this.safeId(walletId);
    checkPublicKeyHex(publicKeyHex);
    if (privateKeySeed.length !== 32) {
      throw vaultError('vault_migration_refused', 'seed must be 32 bytes');
    }
    const derivedPub = ed25519PublicKeyHexFromSeed(privateKeySeed);
    if (derivedPub.toLowerCase() !== publicKeyHex.toLowerCase()) {
      throw vaultError('vault_migration_refused', 'seed does not match the public key');
    }
    const path = derivationPath === undefined || derivationPath === null ? null : checkDerivationPath(derivationPath);
    const prev = this.staged.get(walletId);
    if (prev) wipeBytes(prev.seed);
    this.staged.set(walletId, { seed: Buffer.from(privateKeySeed), publicKeyHex: publicKeyHex.toLowerCase(), derivationPath: path });
    this.touchActivity();
  }

  /**
   * Stage a derived key for the NEXT `ensure()` call, whatever wallet id
   * it arrives with. The manager derives the wallet id from the
   * provisioning tuple and the clock at provision time, so the operator
   * cannot know the id in advance — this slot is the provisioning path.
   * Consumed by the next `ensure()`; wiped by `lock()`.
   */
  stageNextKey(privateKeySeed: Uint8Array, publicKeyHex: string, derivationPath?: string | null): void {
    this.requireUnlocked();
    checkPublicKeyHex(publicKeyHex);
    if (privateKeySeed.length !== 32) {
      throw vaultError('vault_migration_refused', 'seed must be 32 bytes');
    }
    const derivedPub = ed25519PublicKeyHexFromSeed(privateKeySeed);
    if (derivedPub.toLowerCase() !== publicKeyHex.toLowerCase()) {
      throw vaultError('vault_migration_refused', 'seed does not match the public key');
    }
    const path = derivationPath === undefined || derivationPath === null ? null : checkDerivationPath(derivationPath);
    if (this.nextStaged) wipeBytes(this.nextStaged.seed);
    this.nextStaged = { seed: Buffer.from(privateKeySeed), publicKeyHex: publicKeyHex.toLowerCase(), derivationPath: path };
    this.touchActivity();
  }

  /** Stage the next-index derived key for the next `rotate()` call. */
  stageRotationKey(walletId: string, privateKeySeed: Uint8Array, publicKeyHex: string, derivationPath?: string | null): void {
    this.requireUnlocked();
    this.safeId(walletId);
    checkPublicKeyHex(publicKeyHex);
    if (privateKeySeed.length !== 32) {
      throw vaultError('vault_migration_refused', 'seed must be 32 bytes');
    }
    const derivedPub = ed25519PublicKeyHexFromSeed(privateKeySeed);
    if (derivedPub.toLowerCase() !== publicKeyHex.toLowerCase()) {
      throw vaultError('vault_migration_refused', 'seed does not match the public key');
    }
    const path = derivationPath === undefined || derivationPath === null ? null : checkDerivationPath(derivationPath);
    const prev = this.stagedRotation.get(walletId);
    if (prev) wipeBytes(prev.seed);
    this.stagedRotation.set(walletId, { seed: Buffer.from(privateKeySeed), publicKeyHex: publicKeyHex.toLowerCase(), derivationPath: path });
    this.touchActivity();
  }

  // ── paths ──

  private safeId(walletId: string): string {
    const safe = walletId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (safe !== walletId || safe.length === 0) throw new Error('invalid walletId');
    return safe;
  }

  private vaultPath(walletId: string): string {
    return join(this.root, `${this.safeId(walletId)}.vault.json`);
  }

  private pendingPath(walletId: string): string {
    return join(this.root, `${this.safeId(walletId)}.vault.pending.json`);
  }

  private retiredPath(walletId: string, generation: number): string {
    return join(this.root, `${this.safeId(walletId)}.vault.retired-${generation}.json`);
  }

  private statePath(walletId: string): string {
    return join(this.root, `${this.safeId(walletId)}.vault.state.json`);
  }

  private eventsPath(): string {
    return join(this.root, 'events.jsonl');
  }

  private writeAtomic(filePath: string, content: string): void {
    const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      writeFileSync(tmp, content, { mode: 0o600 });
      try {
        chmodSync(tmp, 0o600);
      } catch {
        /* best effort */
      }
      renameSync(tmp, filePath);
    } catch (e) {
      try {
        unlinkSync(tmp);
      } catch {
        /* already gone */
      }
      throw e;
    }
  }

  private logEvent(walletId: string, event: string, detail: string): void {
    const line = JSON.stringify({ at: Math.floor(Date.now() / 1000), walletId, event, detail }) + '\n';
    appendFileSync(this.eventsPath(), line, { mode: 0o600 });
  }

  private readVaultFile(path: string): VaultFile | null {
    if (!existsSync(path)) return null;
    return parseVaultFile(readFileSync(path, 'utf8'));
  }

  private readStateFile(walletId: string): Partial<KeyCustodyState> | null {
    const p = this.statePath(walletId);
    if (!existsSync(p)) return null;
    try {
      return JSON.parse(readFileSync(p, 'utf8')) as Partial<KeyCustodyState>;
    } catch {
      return null;
    }
  }

  private writeStateFile(walletId: string, state: KeyCustodyState): void {
    this.writeAtomic(this.statePath(walletId), JSON.stringify({
      status: state.status,
      publicKeyHex: state.publicKeyHex,
      pendingPublicKeyHex: state.pendingPublicKeyHex,
      rotationGeneration: state.rotationGeneration,
      suspendedAt: state.suspendedAt,
      revokedAt: state.revokedAt,
      reason: state.reason,
      onChainRevocation: state.onChainRevocation,
    }));
  }

  private setStateFields(walletId: string, patch: Partial<KeyCustodyState>): KeyCustodyState {
    const cur = this.keyState(walletId);
    const next: KeyCustodyState = { ...cur, ...patch };
    this.writeStateFile(walletId, next);
    return next;
  }

  // ── WalletKeyStore ──

  ensure(walletId: string): { publicKeyHex: string; created: boolean } {
    const state = this.keyState(walletId);
    if (state.status === 'revoked') {
      throw vaultError('wallet_revoked', `cannot provision a key for revoked wallet ${walletId} — re-provision via remove() + ensure()`);
    }
    // A locked vault never provisions and never reports a missing key:
    // fail here, before the existing-file return and the staged-key
    // check, so a locked vault reports `vault_locked` instead of
    // answering as if ready or as if no key were staged.
    const passphrase = this.requireUnlocked();
    const existing = this.readVaultFile(this.vaultPath(walletId));
    if (existing) return { publicKeyHex: existing.publicKeyHex, created: false };
    const staged = this.staged.get(walletId) ?? this.nextStaged;
    if (!staged) {
      throw vaultError(
        'vault_no_staged_key',
        `no staged derived key for wallet ${walletId} — stage one before provisioning`,
      );
    }
    const sealed = sealVaultEntry({
      privateKeySeed: staged.seed,
      publicKeyHex: staged.publicKeyHex,
      passphrase,
      derivationPath: staged.derivationPath ?? null,
    });
    wipeBytes(staged.seed);
    this.staged.delete(walletId);
    if (this.nextStaged === staged) this.nextStaged = null;
    this.writeAtomic(this.vaultPath(walletId), JSON.stringify(sealed));
    this.logEvent(walletId, 'key_created', `publicKey=${pubPrefix(staged.publicKeyHex)} vault=v2`);
    this.touchActivity();
    return { publicKeyHex: staged.publicKeyHex, created: true };
  }

  load(walletId: string): WalletSigner | null {
    // A locked vault holds the key but serves nothing: fail with a
    // locked error instead of returning null. Null means the store is
    // unlocked and no key exists — it must never mean "locked".
    const passphrase = this.requireUnlocked();
    const cached = this.unlockedSigners.get(walletId);
    if (cached) {
      this.touchActivity();
      return cached.signer;
    }
    const file = this.readVaultFile(this.vaultPath(walletId));
    if (!file) return null;
    let opened: { privateKeySeed: Buffer; publicKeyHex: string };
    try {
      opened = openVaultEntry(file, passphrase);
    } catch {
      return null;
    }
    // Liveness guard: the signer stops signing the moment it is no
    // longer this store's cached signer for the wallet. `lock()` clears
    // the cache, `remove()` drops the entry, and `confirmRotation()`
    // replaces it — so a signer handed out before a lock refuses
    // afterwards instead of signing with wiped seed bytes.
    let signer: WalletSigner;
    signer = makeVaultSigner(walletId, opened.publicKeyHex, opened.privateKeySeed, () => this.unlockedSigners.get(walletId)?.signer === signer);
    this.unlockedSigners.set(walletId, { signer, seed: opened.privateKeySeed });
    this.touchActivity();
    return signer;
  }

  has(walletId: string): boolean {
    return existsSync(this.vaultPath(walletId));
  }

  remove(walletId: string): void {
    const had = existsSync(this.vaultPath(walletId)) || existsSync(this.pendingPath(walletId)) || existsSync(this.statePath(walletId));
    for (const f of readdirSync(this.root)) {
      if (f.startsWith(`${this.safeId(walletId)}.vault.retired-`)) {
        try {
          unlinkSync(join(this.root, f));
        } catch {
          /* best effort */
        }
      }
    }
    for (const p of [this.vaultPath(walletId), this.pendingPath(walletId), this.statePath(walletId)]) {
      try {
        if (existsSync(p)) unlinkSync(p);
      } catch {
        /* already gone */
      }
    }
    const cached = this.unlockedSigners.get(walletId);
    if (cached) {
      wipeBytes(cached.seed);
      this.unlockedSigners.delete(walletId);
    }
    if (had) this.logEvent(walletId, 'key_removed', 'vault file, pending rotation, retired keys and custody state purged');
  }

  rotate(walletId: string): KeyRotationResult {
    const active = this.readVaultFile(this.vaultPath(walletId));
    if (!active) throw vaultError('key_not_found', `no key material for wallet ${walletId}`);
    if (existsSync(this.pendingPath(walletId))) {
      throw vaultError('rotation_pending', `wallet ${walletId} already has a pending rotation — confirm or cancel it first`);
    }
    const staged = this.stagedRotation.get(walletId);
    if (!staged) {
      throw vaultError(
        'vault_no_staged_rotation_key',
        `no staged rotation key for wallet ${walletId} — stage the next-index derived key before rotating`,
      );
    }
    const passphrase = this.requireUnlocked();
    const sealed = sealVaultEntry({
      privateKeySeed: staged.seed,
      publicKeyHex: staged.publicKeyHex,
      passphrase,
      derivationPath: staged.derivationPath ?? null,
    });
    wipeBytes(staged.seed);
    this.stagedRotation.delete(walletId);
    this.writeAtomic(this.pendingPath(walletId), JSON.stringify(sealed));
    this.setStateFields(walletId, { pendingPublicKeyHex: staged.publicKeyHex });
    this.logEvent(walletId, 'key_rotation_begun', `previous=${pubPrefix(active.publicKeyHex)} pending=${pubPrefix(staged.publicKeyHex)}`);
    this.touchActivity();
    return { publicKeyHex: staged.publicKeyHex, previousPublicKeyHex: active.publicKeyHex, status: 'pending' };
  }

  confirmRotation(walletId: string): { publicKeyHex: string; previousPublicKeyHex: string } {
    const pending = this.readVaultFile(this.pendingPath(walletId));
    if (!pending) throw vaultError('no_pending_rotation', `wallet ${walletId} has no pending rotation to confirm`);
    const active = this.readVaultFile(this.vaultPath(walletId));
    if (!active) throw vaultError('key_not_found', `no key material for wallet ${walletId}`);
    const state = this.keyState(walletId);
    const generation = state.rotationGeneration + 1;
    this.writeAtomic(this.retiredPath(walletId, generation), JSON.stringify(active));
    renameSync(this.pendingPath(walletId), this.vaultPath(walletId));
    this.setStateFields(walletId, {
      publicKeyHex: pending.publicKeyHex, pendingPublicKeyHex: null, rotationGeneration: generation,
    });
    const cached = this.unlockedSigners.get(walletId);
    if (cached) {
      wipeBytes(cached.seed);
      this.unlockedSigners.delete(walletId);
    }
    this.logEvent(walletId, 'key_rotation_confirmed', `previous=${pubPrefix(active.publicKeyHex)} active=${pubPrefix(pending.publicKeyHex)} generation=${generation}`);
    return { publicKeyHex: pending.publicKeyHex, previousPublicKeyHex: active.publicKeyHex };
  }

  cancelRotation(walletId: string): { publicKeyHex: string } {
    const pending = this.readVaultFile(this.pendingPath(walletId));
    if (!pending) throw vaultError('no_pending_rotation', `wallet ${walletId} has no pending rotation to cancel`);
    const active = this.readVaultFile(this.vaultPath(walletId));
    if (!active) throw vaultError('key_not_found', `no key material for wallet ${walletId}`);
    try {
      unlinkSync(this.pendingPath(walletId));
    } catch {
      /* already gone */
    }
    this.setStateFields(walletId, { pendingPublicKeyHex: null });
    this.logEvent(walletId, 'key_rotation_cancelled', `pending=${pubPrefix(pending.publicKeyHex)} active=${pubPrefix(active.publicKeyHex)}`);
    return { publicKeyHex: active.publicKeyHex };
  }

  rotationStatus(walletId: string): { status: 'none' | 'pending'; activePublicKeyHex: string | null; pendingPublicKeyHex: string | null } {
    const active = this.readVaultFile(this.vaultPath(walletId));
    const pending = this.readVaultFile(this.pendingPath(walletId));
    return {
      status: pending ? 'pending' : 'none',
      activePublicKeyHex: active?.publicKeyHex ?? null,
      pendingPublicKeyHex: pending?.publicKeyHex ?? null,
    };
  }

  suspend(walletId: string, reason?: string): void {
    const state = this.keyState(walletId);
    if (state.status === 'revoked') {
      throw vaultError('key_revoked', `cannot suspend revoked wallet ${walletId} — revocation is terminal`);
    }
    if (state.status === 'suspended') return;
    this.setStateFields(walletId, {
      status: 'suspended', suspendedAt: Math.floor(Date.now() / 1000), reason: reason ?? null,
    });
    this.logEvent(walletId, 'key_suspended', reason ? `reason=${reason.slice(0, 128)}` : 'suspended');
  }

  resume(walletId: string): void {
    const state = this.keyState(walletId);
    if (state.status === 'revoked') {
      throw vaultError('key_revoked', `cannot resume revoked wallet ${walletId} — revocation is terminal`);
    }
    if (state.status !== 'suspended') return;
    this.setStateFields(walletId, { status: 'active', suspendedAt: null, reason: null });
    this.logEvent(walletId, 'key_resumed', 'resumed');
  }

  revokeKey(walletId: string, reason?: string): void {
    const state = this.keyState(walletId);
    if (state.status === 'revoked') return;
    this.setStateFields(walletId, {
      status: 'revoked', revokedAt: Math.floor(Date.now() / 1000),
      reason: reason ?? null, onChainRevocation: 'not_confirmed',
    });
    this.logEvent(walletId, 'key_revoked', reason ? `reason=${reason.slice(0, 128)} onChainRevocation=not_confirmed` : 'revoked (off-chain only; onChainRevocation=not_confirmed)');
  }

  keyState(walletId: string): KeyCustodyState {
    const active = this.readVaultFile(this.vaultPath(walletId));
    const pending = this.readVaultFile(this.pendingPath(walletId));
    const stored = this.readStateFile(walletId);
    if (!stored && !active && !pending) {
      return {
        status: 'absent', publicKeyHex: null, pendingPublicKeyHex: null, rotationGeneration: 0,
        suspendedAt: null, revokedAt: null, reason: null, onChainRevocation: 'not_confirmed',
      };
    }
    const status: KeyCustodyStatus = !active
      ? 'absent'
      : (stored?.status === 'suspended' || stored?.status === 'revoked' ? stored.status : 'active');
    return {
      status,
      publicKeyHex: active?.publicKeyHex ?? null,
      pendingPublicKeyHex: pending?.publicKeyHex ?? stored?.pendingPublicKeyHex ?? null,
      rotationGeneration: stored?.rotationGeneration ?? 0,
      suspendedAt: stored?.suspendedAt ?? null,
      revokedAt: stored?.revokedAt ?? null,
      reason: stored?.reason ?? null,
      onChainRevocation: stored?.onChainRevocation ?? 'not_confirmed' as OnChainRevocationStatus,
    };
  }

  recordOnChainRevocation(walletId: string, status: 'pending' | 'confirmed', evidence?: string): void {
    this.setStateFields(walletId, { onChainRevocation: status });
    this.logEvent(walletId, 'key_on_chain_revocation', `status=${status}${evidence ? ` evidence=${evidence.slice(0, 128)}` : ''}`);
  }

  events(walletId: string, limit = 100): KeyEvent[] {
    const p = this.eventsPath();
    if (!existsSync(p)) return [];
    const lines = readFileSync(p, 'utf8').split('\n').filter((l) => l.trim().length > 0);
    const out: KeyEvent[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as KeyEvent;
        if (parsed.walletId === walletId) out.push(parsed);
      } catch {
        /* skip a corrupt line; the log is append-only */
      }
    }
    return out.slice(-limit).reverse();
  }
}
