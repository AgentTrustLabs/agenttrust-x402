/**
 * Deterministic key derivation for agent wallets (SLIP-0010 / BIP39).
 *
 * Derivation path (recorded decision):
 *   m/44'/919'/<account>'/0/<keyIndex>'
 *   - purpose 44 (BIP44), coin type 919 (Concordium, SLIP-0044).
 *   - <account> is the wallet's on-chain credential index (the agent
 *     credential index recorded on the wallet record; 0 when not deployed).
 *   - change is always 0; <keyIndex> 0 is the primary signing key.
 *     A key rotation derives <keyIndex> + 1 from the same seed.
 *   - Every level is hardened (SLIP-0010 Ed25519 supports hardened
 *     derivation only); a non-hardened level is refused.
 *
 * Seed handling rule (enforced by this module's API shape, not just by
 * convention): this module accepts seed material ONLY as bytes supplied
 * by the caller. It never reads, prompts for, displays, logs, or stores
 * a recovery phrase, and no function here takes a phrase, a file path, or
 * a key. The caller obtains seed bytes outside this module — from a
 * hidden terminal prompt, or from a mode-0600 file the operator filled
 * by hand — converts them with `mnemonicToSeed` (BIP39 PBKDF2), derives
 * the key, and wipes the seed bytes with `wipeBytes` when done. Seed or
 * key bytes must never appear in an error message, a log line, or a
 * returned structure other than the explicit derivation result.
 *
 * Pure functions, no I/O, no network. Node `node:crypto` only.
 */

import { createHmac, createPrivateKey, createPublicKey, pbkdf2Sync, randomBytes } from 'node:crypto';

// ─── path ──────────────────────────────────────────────────────────────────

/** BIP44 purpose level. */
export const HD_PURPOSE = 44;
/** SLIP-0044 coin type for Concordium. */
export const CONCORDIUM_COIN_TYPE = 919;
/** Hardened-index flag (2^31). */
export const HARDENED_OFFSET = 0x80000000;

export interface CredentialKeyPath {
  /** On-chain credential index of the agent credential (0 when not deployed). */
  credentialIndex: number;
  /** Key index within the credential (0 = primary signing key). */
  keyIndex: number;
}

/**
 * Derivation path for one credential's signing key:
 * `m/44'/919'/<credentialIndex>'/0/<keyIndex>'`.
 */
export function derivationPathForCredential(path: CredentialKeyPath): string {
  const { credentialIndex, keyIndex } = path;
  if (!Number.isSafeInteger(credentialIndex) || credentialIndex < 0 || credentialIndex >= HARDENED_OFFSET) {
    throw new Error('derivation path refused: credentialIndex out of range');
  }
  if (!Number.isSafeInteger(keyIndex) || keyIndex < 0 || keyIndex >= HARDENED_OFFSET) {
    throw new Error('derivation path refused: keyIndex out of range');
  }
  return `m/44'/${CONCORDIUM_COIN_TYPE}'/${credentialIndex}'/0'/${keyIndex}'`;
}

/** Parsed derivation path (all levels hardened). */
export interface ParsedDerivationPath {
  purpose: number;
  coinType: number;
  account: number;
  change: number;
  keyIndex: number;
}

/**
 * Parse and validate a derivation path. Only the shape this module derives
 * is accepted: `m/44'/919'/<account>'/0/<keyIndex>'`, every level hardened.
 * Anything else is refused before any key material is touched.
 */
export function parseDerivationPath(path: string): ParsedDerivationPath {
  if (typeof path !== 'string') throw new Error('derivation path refused: not a string');
  const parts = path.split('/');
  if (parts.length !== 6 || parts[0] !== 'm') {
    throw new Error('derivation path refused: expected m/44\'/919\'/<account>\'/0\'/<keyIndex>\'');
  }
  const levels: number[] = [];
  for (let i = 1; i < parts.length; i++) {
    const raw = parts[i]!;
    if (!raw.endsWith("'")) {
      throw new Error('derivation path refused: every level must be hardened');
    }
    const n = Number(raw.slice(0, -1));
    if (!Number.isSafeInteger(n) || n < 0 || n >= HARDENED_OFFSET) {
      throw new Error('derivation path refused: level out of range');
    }
    levels.push(n);
  }
  const [purpose, coinType, account, change, keyIndex] = levels as [number, number, number, number, number];
  if (purpose !== HD_PURPOSE) throw new Error('derivation path refused: purpose must be 44');
  if (coinType !== CONCORDIUM_COIN_TYPE) {
    throw new Error('derivation path refused: coin type must be 919');
  }
  if (change !== 0) throw new Error('derivation path refused: change level must be 0');
  return { purpose, coinType, account, change, keyIndex };
}

// ─── seed ──────────────────────────────────────────────────────────────────

/**
 * BIP39 seed derivation: PBKDF2-HMAC-SHA512, 2048 rounds, salt
 * `"mnemonic" + passphrase`, 64-byte output. NFKD-normalizes both inputs,
 * as BIP39 requires. Wordlist validation is the caller's job — this
 * function derives from whatever words it is given, and the caller must
 * never log the words it passes in.
 */
export function mnemonicToSeed(mnemonic: string, passphrase = ''): Buffer {
  if (typeof mnemonic !== 'string' || mnemonic.trim().length === 0) {
    throw new Error('seed derivation refused: a recovery phrase is required');
  }
  const words = mnemonic.normalize('NFKD');
  const salt = `mnemonic${passphrase.normalize('NFKD')}`;
  return pbkdf2Sync(words, salt, 2048, 64, 'sha512');
}

/** Overwrite a byte buffer in place. Call on seed/key bytes when done. */
export function wipeBytes(buf: Uint8Array): void {
  buf.fill(0);
}

/** Fresh random bytes for nonces, challenges, and approval tokens. */
export function randomHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

// ─── SLIP-0010 Ed25519 derivation ───────────────────────────────────────────

export interface DerivedEd25519Key {
  /** 32-byte Ed25519 seed (the private key). Wipe after use. */
  privateKeySeed: Buffer;
  /** 32-byte public key, hex. Safe to store and log (prefix only in logs). */
  publicKeyHex: string;
  /** SLIP-0010 chain code, hex. Kept for audit, not a secret by itself. */
  chainCodeHex: string;
  /** The path this key was derived at. */
  path: string;
}

function slip10Master(seed: Uint8Array): { key: Buffer; chainCode: Buffer } {
  const digest = createHmac('sha512', 'ed25519 seed').update(seed).digest();
  return { key: digest.subarray(0, 32), chainCode: digest.subarray(32, 64) };
}

function slip10ChildHardened(
  parentKey: Buffer,
  parentChainCode: Buffer,
  index: number,
): { key: Buffer; chainCode: Buffer } {
  const data = Buffer.concat([
    Buffer.from([0x00]),
    parentKey,
    Buffer.alloc(4),
  ]);
  data.writeUInt32BE(index + HARDENED_OFFSET, 33);
  const digest = createHmac('sha512', parentChainCode).update(data).digest();
  return { key: Buffer.from(digest.subarray(0, 32)), chainCode: Buffer.from(digest.subarray(32, 64)) };
}

/**
 * Derive an Ed25519 key from seed bytes at a validated path. The seed must
 * be at least 16 bytes (BIP39 seeds are 64). Returns the 32-byte private
 * seed plus the public key hex. The caller owns the returned seed bytes
 * and must wipe them when done.
 */
export function deriveEd25519Key(seed: Uint8Array, path: string): DerivedEd25519Key {
  if (!(seed instanceof Uint8Array) || seed.length < 16 || seed.length > 64) {
    throw new Error('key derivation refused: seed must be 16..64 bytes');
  }
  const parsed = parseDerivationPath(path);
  let { key, chainCode } = slip10Master(seed);
  for (const index of [parsed.purpose, parsed.coinType, parsed.account, parsed.change, parsed.keyIndex]) {
    ({ key, chainCode } = slip10ChildHardened(key, chainCode, index));
  }
  const publicKeyHex = ed25519PublicKeyHexFromSeed(key);
  return { privateKeySeed: key, publicKeyHex, chainCodeHex: chainCode.toString('hex'), path };
}

/** Derive the signing key for one credential directly from seed bytes. */
export function deriveCredentialSigningKey(
  seed: Uint8Array,
  path: CredentialKeyPath,
): DerivedEd25519Key {
  return deriveEd25519Key(seed, derivationPathForCredential(path));
}

// ─── Ed25519 seed <-> key encodings ─────────────────────────────────────────

/** PKCS#8 DER prefix for a raw 32-byte Ed25519 seed. */
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/** Wrap a 32-byte Ed25519 seed as PKCS#8 DER (for Node signing). */
export function ed25519Pkcs8DerFromSeed(seed32: Uint8Array): Buffer {
  if (seed32.length !== 32) throw new Error('key encoding refused: seed must be 32 bytes');
  return Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seed32)]);
}

/** Public key hex (32 bytes) for a 32-byte Ed25519 seed. */
export function ed25519PublicKeyHexFromSeed(seed32: Uint8Array): string {
  if (seed32.length !== 32) throw new Error('key encoding refused: seed must be 32 bytes');
  const priv = createPrivateKey({ key: ed25519Pkcs8DerFromSeed(seed32), format: 'der', type: 'pkcs8' });
  return createPublicKey(priv).export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
}
