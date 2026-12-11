/**
 * Agent-wallet signing boundary.
 *
 * Private keys never leave this module. The only thing callers receive is a
 * `WalletSigner` whose `signDigest` produces an Ed25519 signature; the raw key
 * material is held in memory and (in production) on a mode-0600 file under a
 * protected directory. It is never returned, logged, or serialised.
 *
 * The digest is the caller's responsibility (typically a Concordium transaction
 * digest or a message digest). This module does NOT construct, sign, or broadcast
 * a transaction — it only signs the bytes it is given, after the caller has
 * validated the binding (wallet_id, agent, owner, network, parameters).
 *
 * Durable production store: `FileWalletKeyStore` is the backing store for the
 * agent signing service (`src/pairing/agentSigningService.ts`) and for any
 * manager constructed with `keyStoreRoot`. Keys survive a server restart
 * because they live on disk (0o700 directory, 0o600 files), not in process
 * memory. `InMemoryWalletKeyStore` is kept for tests only and MUST NOT be used
 * in production: every key it holds is lost on restart.
 *
 * KEY CUSTODY STATE (two-phase rotation + explicit revocation/suspension).
 * Every wallet has a durable custody state, kept next to its key files
 * (`<walletId>.state.json`, 0o600, atomic write) and mirrored by the
 * signing service, which enforces it on every `sign` request:
 *
 *   active     — the key signs. (Default; a wallet with a key and no state
 *                 file is active.)
 *   suspended  — signing is REFUSED (`key_suspended`) until `resume()` is
 *                 called. Reversible. The key is kept. Used to pause an
 *                 agent immediately (off-chain) while the owner decides.
 *   revoked    — signing is REFUSED (`key_revoked`). TERMINAL at the signing
 *                 boundary: `resume()` refuses a revoked key. The key file
 *                 is KEPT (for audit/forensics) until an operator purges it
 *                 with `remove()` — revocation is a state, not a deletion.
 *   absent     — no key material (never provisioned, or purged with
 *                 `remove()`).
 *
 * Rotation is TWO-PHASE. `rotate()` only BEGINS a rotation: it generates a
 * fresh keypair and stores it as PENDING (`<walletId>.key.pending`); the
 * old key stays ACTIVE and keeps signing (it is still the on-chain
 * credential) until the owner confirms the on-chain credential update and
 * calls `confirmRotation()`. `confirmRotation()` atomically promotes the
 * pending key to active and retires the old key to
 * `<walletId>.key.retired-<generation>` (kept for audit, never loadable for
 * signing). `cancelRotation()` discards the pending key; the old key never
 * stopped signing. The old key is NEVER silently destroyed: the previous
 * `rotate()` contract (destroy the old key immediately) is removed.
 * A second `rotate()` while one is pending is refused (`rotation_pending`).
 *
 * `onChainRevocation` records whether the on-chain credential has been
 * revoked. Off-chain revocation (`revokeKey()`) does NOT revoke on-chain:
 * it sets `onChainRevocation: 'not_confirmed'`. Only the credential-update
 * path may set it to `'pending'` (transaction submitted) or
 * `'confirmed'` (chain evidence) via `recordOnChainRevocation()` — this
 * module performs no chain call and never claims an on-chain revocation
 * without evidence.
 *
 * AUDIT. Every custody transition is appended to `events.jsonl` in the key
 * root (0o600, append-only, one JSON object per line). Entries carry the
 * wallet id, the event, a timestamp, and public-key prefixes only — never
 * private key material and never secrets.
 *
 * ATOMICITY. All key/state writes go through write-then-rename
 * (`writeAtomic`): a crash mid-write leaves either the old file or the new
 * file, never a partial one. A wallet never sits without a usable key
 * because of a crashed write.
 *
 * BACKUP (operator procedure, in code so it cannot drift from the store):
 * back up the whole key directory with permissions preserved
 * (`cp -a <key-root> <backup-dest>`), onto encrypted media, and never print,
 * log, or paste a key file's contents. A backup is a copy of the 0o600 files
 * themselves — there is no separate export format and no plaintext copy of a
 * private key may exist outside the 0o600 store. Restore is the reverse copy
 * (`cp -a <backup> <key-root>`, then verify the directory is 0o700 and every
 * file is 0o600) followed by a `has()` + test-signature check per wallet.
 * A backup restores the SAME keys (same public key, same on-chain credential);
 * it is not a rotation. Rotation is `rotate()` + `confirmRotation()`: fresh
 * keypair, old key retired, and — when the wallet already has an on-chain
 * account — the on-chain credential key must be rotated separately via
 * UpdateCredentialKeys, signed by the OLD agent key (the credential being
 * rotated) — the recovery credential cannot sign that rotation (see
 * `agenticWallet.ts`). A compromised or lost on-chain key cannot be
 * rotated at all; the owner contains the account (drain + add a
 * credential + raise the threshold via UpdateCredentials) and
 * re-provisions a new account.
 */

import { generateKeyPairSync, sign as edSign, randomBytes } from 'node:crypto';
import {
  mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, unlinkSync,
  chmodSync, renameSync, statSync, readdirSync,
} from 'node:fs';
import { join } from 'node:path';

export interface WalletSigner {
  readonly walletId: string;
  readonly publicKeyHex: string;
  /**
   * Sign a digest. Never exposes the private key. When the digest belongs
   * to a transfer transaction, the transaction is supplied so a signer
   * backed by the out-of-process signing service can recompute the digest
   * from it; that signer refuses a digest without its transaction.
   */
  signDigest(digest: Uint8Array, transaction?: unknown): { 0: { 0: string } };
}

/** Durable custody status of one wallet's key. `'absent'` means no key material. */
export type KeyCustodyStatus = 'active' | 'suspended' | 'revoked' | 'absent';

/**
 * Whether the on-chain credential has been revoked. `'not_confirmed'` is the
 * default: off-chain revocation does NOT revoke on-chain. Only the
 * credential-update path may move this to `'pending'`
 * (transaction submitted) or `'confirmed'` (chain evidence).
 */
export type OnChainRevocationStatus = 'not_confirmed' | 'pending' | 'confirmed';

export interface KeyCustodyState {
  status: KeyCustodyStatus;
  /** Active key public key (null when no key). */
  publicKeyHex: string | null;
  /** Pending rotation public key (null when no rotation is pending). */
  pendingPublicKeyHex: string | null;
  /** Confirmed rotation count (0 = the original key). */
  rotationGeneration: number;
  /** Epoch seconds of the last suspension (null when never suspended / resumed). */
  suspendedAt: number | null;
  /** Epoch seconds of the revocation (null when never revoked). */
  revokedAt: number | null;
  /** Operator-supplied label for the last suspend/revoke. Never a secret. */
  reason: string | null;
  onChainRevocation: OnChainRevocationStatus;
}

export interface KeyRotationResult {
  /** The NEW (pending) key's public key. It does NOT sign yet. */
  publicKeyHex: string;
  /** The still-ACTIVE key's public key. It keeps signing until confirm. */
  previousPublicKeyHex: string;
  status: 'pending';
}

export interface KeyEvent {
  /** Epoch seconds. */
  at: number;
  walletId: string;
  event: string;
  detail: string;
}

/** Machine-readable error codes thrown by key-store operations. */
export const KEY_STORE_ERROR_CODES = [
  'key_not_found',
  'rotation_pending',
  'no_pending_rotation',
  'key_revoked',
  'key_suspended',
  'wallet_revoked',
] as const;
export type KeyStoreErrorCode = (typeof KEY_STORE_ERROR_CODES)[number];

function keyStoreError(code: KeyStoreErrorCode, message: string): Error {
  const e = new Error(message);
  (e as Error & { code: KeyStoreErrorCode }).code = code;
  return e;
}

/** Extract a key-store error code from a thrown value, or null. */
export function keyStoreErrorCode(e: unknown): KeyStoreErrorCode | null {
  const code = (e as { code?: unknown })?.code;
  if (typeof code === 'string' && (KEY_STORE_ERROR_CODES as readonly string[]).includes(code)) {
    return code as KeyStoreErrorCode;
  }
  return null;
}

export interface WalletKeyStore {
  /** Generate (or return existing) key material for a wallet. Idempotent. */
  ensure(walletId: string): { publicKeyHex: string; created: boolean };
  /**
   * True when the store will serve key material without further operator
   * action. Optional: stores without a lock concept (e.g. the in-memory
   * store) omit it, and callers must treat an absent method as "not
   * locked" rather than as locked. A store that reports false MUST fail
   * `ensure()` / `load()` with a locked error instead of silently
   * returning no key — a locked vault must never be misread as an
   * absent key.
   */
  isUnlocked?(): boolean;
  /**
   * Load a signer for the ACTIVE key. Returns null only when the store
   * is unlocked and no key exists for the wallet. A store that reports
   * locked (`isUnlocked()` false) MUST throw a locked error instead of
   * returning null — a locked vault must never be misread as an absent
   * key (see `isUnlocked`).
   *
   * This is a key-material accessor, NOT an authorization decision: it
   * returns the signer regardless of custody status. Signing entry points
   * MUST check `keyState()` (the signing service) or the wallet record
   * status (the manager) before signing — a suspended or revoked key must
   * never be used to sign, and the enforcement lives there, not here.
   */
  load(walletId: string): WalletSigner | null;
  /** True if ACTIVE key material exists (regardless of custody status). */
  has(walletId: string): boolean;
  /**
   * Purge ALL key material for a wallet: active key, pending rotation,
   * retired keys, and the custody state file. The wallet returns to
   * 'absent'. This is a decommission / re-provision operation, NOT
   * revocation — revocation is `revokeKey()`, which keeps the key file
   * (marked revoked) for audit. The audit log (`events.jsonl`) is NOT
   * deleted by `remove()`: the history survives the purge.
   */
  remove(walletId: string): void;
  /**
   * BEGIN a two-phase key rotation. Generates a fresh keypair and stores
   * it as PENDING; the old key stays ACTIVE and keeps signing (it is
   * still the on-chain credential) until `confirmRotation()` promotes the
   * pending key. Returns the pending public key and the still-active
   * previous public key. Throws when no key exists for the wallet
   * (`key_not_found` — rotate must never silently create a key for a
   * wallet that never had one) and when a rotation is already pending
   * (`rotation_pending` — confirm or cancel it first). The old key is
   * NEVER destroyed by this call.
   */
  rotate(walletId: string): KeyRotationResult;
  /**
   * Confirm a pending rotation: atomically promote the pending key to
   * ACTIVE and retire the old key (kept for audit, never loadable for
   * signing). Call only after the on-chain credential update has landed.
   * Throws when no rotation is pending (`no_pending_rotation`).
   */
  confirmRotation(walletId: string): { publicKeyHex: string; previousPublicKeyHex: string };
  /**
   * Cancel a pending rotation: discard the pending key. The old key never
   * stopped signing. Throws when no rotation is pending
   * (`no_pending_rotation`).
   */
  cancelRotation(walletId: string): { publicKeyHex: string };
  /** Pending-rotation state for a wallet (never throws). */
  rotationStatus(walletId: string): {
    status: 'none' | 'pending';
    activePublicKeyHex: string | null;
    pendingPublicKeyHex: string | null;
  };
  /**
   * Suspend signing for a wallet (off-chain, immediate). The key is kept;
   * the signing service refuses new signatures with `key_suspended` until
   * `resume()` is called. Idempotent. Works even when no key exists (the
   * state is recorded; signing is refused because there is no key anyway).
   * Throws when the wallet is revoked (`key_revoked` — revocation is
   * terminal, it cannot be suspended).
   */
  suspend(walletId: string, reason?: string): void;
  /**
   * Resume a suspended wallet. Throws when the wallet is revoked
   * (`key_revoked` — revocation is terminal). No-op when already active
   * or absent.
   */
  resume(walletId: string): void;
  /**
   * Revoke a wallet's key at the signing boundary (off-chain, immediate).
   * The key file is KEPT (marked revoked) for audit; signing is refused
   * with `key_revoked` from now on. Terminal: `resume()` refuses a
   * revoked key; only `remove()` (purge) + re-provision can start a fresh
   * key for the wallet. Idempotent. Sets `onChainRevocation` to
   * `'not_confirmed'`: off-chain revocation does NOT revoke the on-chain
   * credential — that requires a separate on-chain update.
   */
  revokeKey(walletId: string, reason?: string): void;
  /** Durable custody state for a wallet (never throws). */
  keyState(walletId: string): KeyCustodyState;
  /**
   * Record the on-chain revocation state for a wallet. Integration point
   * for the credential-update path: call with `'pending'`
   * when the revocation transaction is submitted, and with `'confirmed'`
   * ONLY after chain evidence confirms the credential is gone. This
   * method itself performs no chain call. Never called with `'confirmed'`
   * by the signing service or the manager.
   */
  recordOnChainRevocation(walletId: string, status: 'pending' | 'confirmed', evidence?: string): void;
  /** Audit events for a wallet, most recent first (never throws). */
  events(walletId: string, limit?: number): KeyEvent[];
}

/**
 * Production factory: a durable file-backed store when a root directory is
 * given, the in-memory store otherwise (tests only). The pairing server
 * passes the state directory's `agent-keys` sub-directory; see
 * `agentKeyStoreDir()`. The integrator wires this in `scripts/pairing-server.mts`.
 */
export function createWalletKeyStore(rootDir?: string): WalletKeyStore {
  return rootDir ? new FileWalletKeyStore(rootDir) : new InMemoryWalletKeyStore();
}

/** Key directory inside a state directory: `<stateDir>/agent-keys`. */
export function agentKeyStoreDir(stateDir: string): string {
  return join(stateDir, 'agent-keys');
}

// ── shared helpers ──────────────────────────────────────────────────────────

function newEd25519Keypair(): { publicKeyHex: string; privateKeyDerBase64: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const publicKeyHex = Buffer.from(rawPub).toString('hex');
  const privDer = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  return { publicKeyHex, privateKeyDerBase64: privDer };
}

function keyFileContent(publicKeyHex: string, privateKeyDerBase64: string): string {
  return JSON.stringify({ publicKeyHex, privateKeyDer: privateKeyDerBase64 });
}

function parseKeyFile(raw: string): { publicKeyHex: string; privateKeyDer: string } {
  const parsed = JSON.parse(raw) as { publicKeyHex: string; privateKeyDer: string };
  if (typeof parsed.publicKeyHex !== 'string' || !/^[0-9a-fA-F]{64}$/.test(parsed.publicKeyHex)) {
    throw new Error('corrupt key file: bad publicKeyHex');
  }
  if (typeof parsed.privateKeyDer !== 'string' || parsed.privateKeyDer.length === 0) {
    throw new Error('corrupt key file: bad privateKeyDer');
  }
  return parsed;
}

/** Public-key prefix for logs/events (12 hex chars — enough to identify, never a secret). */
function pubPrefix(publicKeyHex: string): string {
  return `${publicKeyHex.slice(0, 12)}…`;
}

// ── in-memory store (tests) ─────────────────────────────────────────────────

interface InMemoryKeyEntry {
  publicKeyHex: string;
  privateKey: Buffer;
}

export class InMemoryWalletKeyStore implements WalletKeyStore {
  private readonly keys = new Map<string, InMemoryKeyEntry>();
  private readonly pending = new Map<string, InMemoryKeyEntry>();
  private readonly retired = new Map<string, InMemoryKeyEntry[]>();
  private readonly states = new Map<string, Omit<KeyCustodyState, 'publicKeyHex' | 'pendingPublicKeyHex' | 'status'> & { status: Exclude<KeyCustodyStatus, 'absent'> }>();
  private readonly eventLog: KeyEvent[] = [];

  private logEvent(walletId: string, event: string, detail: string): void {
    this.eventLog.push({ at: Math.floor(Date.now() / 1000), walletId, event, detail });
  }

  private stateOf(walletId: string): KeyCustodyState {
    const stored = this.states.get(walletId);
    const active = this.keys.get(walletId);
    const pending = this.pending.get(walletId);
    if (!stored && !active && !pending) {
      return {
        status: 'absent', publicKeyHex: null, pendingPublicKeyHex: null, rotationGeneration: 0,
        suspendedAt: null, revokedAt: null, reason: null, onChainRevocation: 'not_confirmed',
      };
    }
    return {
      status: stored?.status ?? (active ? 'active' : 'absent'),
      publicKeyHex: active?.publicKeyHex ?? null,
      pendingPublicKeyHex: pending?.publicKeyHex ?? null,
      rotationGeneration: stored?.rotationGeneration ?? 0,
      suspendedAt: stored?.suspendedAt ?? null,
      revokedAt: stored?.revokedAt ?? null,
      reason: stored?.reason ?? null,
      onChainRevocation: stored?.onChainRevocation ?? 'not_confirmed',
    };
  }

  private setState(walletId: string, patch: Partial<Omit<KeyCustodyState, 'publicKeyHex' | 'pendingPublicKeyHex' | 'status'> & { status?: Exclude<KeyCustodyStatus, 'absent'> }>): void {
    const cur = this.states.get(walletId) ?? {
      status: 'active' as const, rotationGeneration: 0, suspendedAt: null, revokedAt: null,
      reason: null, onChainRevocation: 'not_confirmed' as const,
    };
    this.states.set(walletId, { ...cur, ...patch });
  }

  ensure(walletId: string): { publicKeyHex: string; created: boolean } {
    const state = this.stateOf(walletId);
    if (state.status === 'revoked') {
      throw keyStoreError('wallet_revoked', `cannot provision a key for revoked wallet ${walletId} — re-provision via remove() + ensure()`);
    }
    const existing = this.keys.get(walletId);
    if (existing) return { publicKeyHex: existing.publicKeyHex, created: false };
    // Defensive: a pending rotation without an active key is unreachable
    // through the API; discard the orphan so the wallet is not left
    // half-rotated.
    if (this.pending.has(walletId)) {
      this.pending.delete(walletId);
      this.logEvent(walletId, 'key_rotation_orphan_discarded', 'pending rotation discarded: no active key');
    }
    const { publicKeyHex, privateKeyDerBase64 } = newEd25519Keypair();
    this.keys.set(walletId, { publicKeyHex, privateKey: Buffer.from(privateKeyDerBase64, 'base64') });
    this.logEvent(walletId, 'key_created', `publicKey=${pubPrefix(publicKeyHex)}`);
    return { publicKeyHex, created: true };
  }

  load(walletId: string): WalletSigner | null {
    const k = this.keys.get(walletId);
    if (!k) return null;
    return makeSigner(walletId, k.publicKeyHex, k.privateKey);
  }

  has(walletId: string): boolean {
    return this.keys.has(walletId);
  }

  remove(walletId: string): void {
    const had = this.keys.has(walletId) || this.pending.has(walletId) || this.states.has(walletId);
    this.keys.delete(walletId);
    this.pending.delete(walletId);
    this.retired.delete(walletId);
    this.states.delete(walletId);
    if (had) this.logEvent(walletId, 'key_removed', 'key material, pending rotation, retired keys and custody state purged');
  }

  rotate(walletId: string): KeyRotationResult {
    const active = this.keys.get(walletId);
    if (!active) throw keyStoreError('key_not_found', `no key material for wallet ${walletId}`);
    if (this.pending.has(walletId)) {
      throw keyStoreError('rotation_pending', `wallet ${walletId} already has a pending rotation — confirm or cancel it first`);
    }
    const { publicKeyHex, privateKeyDerBase64 } = newEd25519Keypair();
    this.pending.set(walletId, { publicKeyHex, privateKey: Buffer.from(privateKeyDerBase64, 'base64') });
    this.logEvent(walletId, 'key_rotation_begun', `previous=${pubPrefix(active.publicKeyHex)} pending=${pubPrefix(publicKeyHex)}`);
    return { publicKeyHex, previousPublicKeyHex: active.publicKeyHex, status: 'pending' };
  }

  confirmRotation(walletId: string): { publicKeyHex: string; previousPublicKeyHex: string } {
    const pending = this.pending.get(walletId);
    if (!pending) throw keyStoreError('no_pending_rotation', `wallet ${walletId} has no pending rotation to confirm`);
    const active = this.keys.get(walletId);
    if (!active) throw keyStoreError('key_not_found', `no key material for wallet ${walletId}`);
    const state = this.stateOf(walletId);
    const generation = state.rotationGeneration + 1;
    const retired = this.retired.get(walletId) ?? [];
    retired.push({ ...active, generation } as InMemoryKeyEntry & { generation: number });
    this.retired.set(walletId, retired);
    this.keys.set(walletId, pending);
    this.pending.delete(walletId);
    this.setState(walletId, { rotationGeneration: generation });
    this.logEvent(walletId, 'key_rotation_confirmed', `previous=${pubPrefix(active.publicKeyHex)} active=${pubPrefix(pending.publicKeyHex)} generation=${generation}`);
    return { publicKeyHex: pending.publicKeyHex, previousPublicKeyHex: active.publicKeyHex };
  }

  cancelRotation(walletId: string): { publicKeyHex: string } {
    const pending = this.pending.get(walletId);
    if (!pending) throw keyStoreError('no_pending_rotation', `wallet ${walletId} has no pending rotation to cancel`);
    const active = this.keys.get(walletId);
    if (!active) throw keyStoreError('key_not_found', `no key material for wallet ${walletId}`);
    this.pending.delete(walletId);
    this.logEvent(walletId, 'key_rotation_cancelled', `pending=${pubPrefix(pending.publicKeyHex)} active=${pubPrefix(active.publicKeyHex)}`);
    return { publicKeyHex: active.publicKeyHex };
  }

  rotationStatus(walletId: string): { status: 'none' | 'pending'; activePublicKeyHex: string | null; pendingPublicKeyHex: string | null } {
    const active = this.keys.get(walletId);
    const pending = this.pending.get(walletId);
    return {
      status: pending ? 'pending' : 'none',
      activePublicKeyHex: active?.publicKeyHex ?? null,
      pendingPublicKeyHex: pending?.publicKeyHex ?? null,
    };
  }

  suspend(walletId: string, reason?: string): void {
    const state = this.stateOf(walletId);
    if (state.status === 'revoked') {
      throw keyStoreError('key_revoked', `cannot suspend revoked wallet ${walletId} — revocation is terminal`);
    }
    if (state.status === 'suspended') return; // idempotent
    this.setState(walletId, { status: 'suspended', suspendedAt: Math.floor(Date.now() / 1000), reason: reason ?? null });
    this.logEvent(walletId, 'key_suspended', reason ? `reason=${reason.slice(0, 128)}` : 'suspended');
  }

  resume(walletId: string): void {
    const state = this.stateOf(walletId);
    if (state.status === 'revoked') {
      throw keyStoreError('key_revoked', `cannot resume revoked wallet ${walletId} — revocation is terminal`);
    }
    if (state.status !== 'suspended') return; // idempotent no-op
    this.setState(walletId, { status: 'active', suspendedAt: null, reason: null });
    this.logEvent(walletId, 'key_resumed', 'resumed');
  }

  revokeKey(walletId: string, reason?: string): void {
    const state = this.stateOf(walletId);
    if (state.status === 'revoked') return; // idempotent
    this.setState(walletId, {
      status: 'revoked', revokedAt: Math.floor(Date.now() / 1000),
      reason: reason ?? null, onChainRevocation: 'not_confirmed',
    });
    this.logEvent(walletId, 'key_revoked', reason ? `reason=${reason.slice(0, 128)} onChainRevocation=not_confirmed` : 'revoked (off-chain only; onChainRevocation=not_confirmed)');
  }

  keyState(walletId: string): KeyCustodyState {
    return this.stateOf(walletId);
  }

  recordOnChainRevocation(walletId: string, status: 'pending' | 'confirmed', evidence?: string): void {
    this.setState(walletId, { onChainRevocation: status });
    this.logEvent(walletId, 'key_on_chain_revocation', `status=${status}${evidence ? ` evidence=${evidence.slice(0, 128)}` : ''}`);
  }

  events(walletId: string, limit = 100): KeyEvent[] {
    return this.eventLog.filter((e) => e.walletId === walletId).slice(-limit).reverse();
  }
}

// ── file-backed store (production-ish) ──────────────────────────────────────

export class FileWalletKeyStore implements WalletKeyStore {
  constructor(private readonly root: string) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    // Repair a drifted directory mode (e.g. after a backup restore that
    // dropped permissions). Best effort: a failure here must not block
    // construction — the per-file 0o600 enforcement below still holds.
    try {
      if ((statSync(root).mode & 0o777) !== 0o700) chmodSync(root, 0o700);
    } catch {
      /* best effort */
    }
  }

  private keyPath(walletId: string): string {
    return join(this.root, `${this.safeId(walletId)}.key`);
  }

  private pendingPath(walletId: string): string {
    return join(this.root, `${this.safeId(walletId)}.key.pending`);
  }

  private retiredPath(walletId: string, generation: number): string {
    return join(this.root, `${this.safeId(walletId)}.key.retired-${generation}`);
  }

  private statePath(walletId: string): string {
    return join(this.root, `${this.safeId(walletId)}.state.json`);
  }

  private eventsPath(): string {
    return join(this.root, 'events.jsonl');
  }

  private safeId(walletId: string): string {
    // walletId is validated by the caller (hex-ish). Sanitise anyway.
    const safe = walletId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (safe !== walletId || safe.length === 0) throw new Error('invalid walletId');
    return safe;
  }

  /**
   * Atomic file write: write to a temp file in the same directory (0o600),
   * then rename over the target. A crash leaves either the old file or the
   * new file, never a partial one.
   */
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

  private readKeyFile(path: string): { publicKeyHex: string; privateKeyDer: string } | null {
    if (!existsSync(path)) return null;
    return parseKeyFile(readFileSync(path, 'utf8'));
  }

  private readStateFile(walletId: string): Partial<KeyCustodyState> | null {
    const p = this.statePath(walletId);
    if (!existsSync(p)) return null;
    try {
      return JSON.parse(readFileSync(p, 'utf8')) as Partial<KeyCustodyState>;
    } catch {
      // A corrupt state file must not hide the key: fall back to deriving
      // the state from the key files (status 'active' when a key exists).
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

  ensure(walletId: string): { publicKeyHex: string; created: boolean } {
    const state = this.keyState(walletId);
    if (state.status === 'revoked') {
      throw keyStoreError('wallet_revoked', `cannot provision a key for revoked wallet ${walletId} — re-provision via remove() + ensure()`);
    }
    const existing = this.readKeyFile(this.keyPath(walletId));
    if (existing) return { publicKeyHex: existing.publicKeyHex, created: false };
    // Defensive: a pending rotation without an active key is unreachable
    // through the API; discard the orphan so the wallet is not left
    // half-rotated.
    if (existsSync(this.pendingPath(walletId))) {
      try {
        unlinkSync(this.pendingPath(walletId));
      } catch {
        /* best effort */
      }
      this.logEvent(walletId, 'key_rotation_orphan_discarded', 'pending rotation discarded: no active key');
    }
    const { publicKeyHex, privateKeyDerBase64 } = newEd25519Keypair();
    this.writeAtomic(this.keyPath(walletId), keyFileContent(publicKeyHex, privateKeyDerBase64));
    this.logEvent(walletId, 'key_created', `publicKey=${pubPrefix(publicKeyHex)}`);
    return { publicKeyHex, created: true };
  }

  load(walletId: string): WalletSigner | null {
    const k = this.readKeyFile(this.keyPath(walletId));
    if (!k) return null;
    return makeSigner(walletId, k.publicKeyHex, Buffer.from(k.privateKeyDer, 'base64'));
  }

  has(walletId: string): boolean {
    return existsSync(this.keyPath(walletId));
  }

  remove(walletId: string): void {
    const had = existsSync(this.keyPath(walletId)) || existsSync(this.pendingPath(walletId)) || existsSync(this.statePath(walletId));
    for (const f of readdirSync(this.root)) {
      if (f.startsWith(`${this.safeId(walletId)}.key.retired-`)) {
        try {
          unlinkSync(join(this.root, f));
        } catch {
          /* best effort */
        }
      }
    }
    for (const p of [this.keyPath(walletId), this.pendingPath(walletId), this.statePath(walletId)]) {
      try {
        if (existsSync(p)) unlinkSync(p);
      } catch {
        /* best effort */
      }
    }
    if (had) this.logEvent(walletId, 'key_removed', 'key material, pending rotation, retired keys and custody state purged');
  }

  rotate(walletId: string): KeyRotationResult {
    const active = this.readKeyFile(this.keyPath(walletId));
    if (!active) throw keyStoreError('key_not_found', `no key material for wallet ${walletId}`);
    if (existsSync(this.pendingPath(walletId))) {
      throw keyStoreError('rotation_pending', `wallet ${walletId} already has a pending rotation — confirm or cancel it first`);
    }
    const { publicKeyHex, privateKeyDerBase64 } = newEd25519Keypair();
    this.writeAtomic(this.pendingPath(walletId), keyFileContent(publicKeyHex, privateKeyDerBase64));
    this.setStateFields(walletId, { pendingPublicKeyHex: publicKeyHex });
    this.logEvent(walletId, 'key_rotation_begun', `previous=${pubPrefix(active.publicKeyHex)} pending=${pubPrefix(publicKeyHex)}`);
    return { publicKeyHex, previousPublicKeyHex: active.publicKeyHex, status: 'pending' };
  }

  confirmRotation(walletId: string): { publicKeyHex: string; previousPublicKeyHex: string } {
    const pending = this.readKeyFile(this.pendingPath(walletId));
    if (!pending) throw keyStoreError('no_pending_rotation', `wallet ${walletId} has no pending rotation to confirm`);
    const active = this.readKeyFile(this.keyPath(walletId));
    if (!active) throw keyStoreError('key_not_found', `no key material for wallet ${walletId}`);
    const state = this.keyState(walletId);
    const generation = state.rotationGeneration + 1;
    // 1. Retire the old key (atomic write). 2. Promote the pending key by
    // rename (atomic). A crash between the two leaves the old key active
    // and the rotation still pending — consistent, never half-rotated.
    this.writeAtomic(this.retiredPath(walletId, generation), keyFileContent(active.publicKeyHex, active.privateKeyDer));
    renameSync(this.pendingPath(walletId), this.keyPath(walletId));
    this.setStateFields(walletId, {
      publicKeyHex: pending.publicKeyHex, pendingPublicKeyHex: null, rotationGeneration: generation,
    });
    this.logEvent(walletId, 'key_rotation_confirmed', `previous=${pubPrefix(active.publicKeyHex)} active=${pubPrefix(pending.publicKeyHex)} generation=${generation}`);
    return { publicKeyHex: pending.publicKeyHex, previousPublicKeyHex: active.publicKeyHex };
  }

  cancelRotation(walletId: string): { publicKeyHex: string } {
    const pending = this.readKeyFile(this.pendingPath(walletId));
    if (!pending) throw keyStoreError('no_pending_rotation', `wallet ${walletId} has no pending rotation to cancel`);
    const active = this.readKeyFile(this.keyPath(walletId));
    if (!active) throw keyStoreError('key_not_found', `no key material for wallet ${walletId}`);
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
    const active = this.readKeyFile(this.keyPath(walletId));
    const pending = this.readKeyFile(this.pendingPath(walletId));
    return {
      status: pending ? 'pending' : 'none',
      activePublicKeyHex: active?.publicKeyHex ?? null,
      pendingPublicKeyHex: pending?.publicKeyHex ?? null,
    };
  }

  suspend(walletId: string, reason?: string): void {
    const state = this.keyState(walletId);
    if (state.status === 'revoked') {
      throw keyStoreError('key_revoked', `cannot suspend revoked wallet ${walletId} — revocation is terminal`);
    }
    if (state.status === 'suspended') return; // idempotent
    this.setStateFields(walletId, {
      status: 'suspended', suspendedAt: Math.floor(Date.now() / 1000), reason: reason ?? null,
    });
    this.logEvent(walletId, 'key_suspended', reason ? `reason=${reason.slice(0, 128)}` : 'suspended');
  }

  resume(walletId: string): void {
    const state = this.keyState(walletId);
    if (state.status === 'revoked') {
      throw keyStoreError('key_revoked', `cannot resume revoked wallet ${walletId} — revocation is terminal`);
    }
    if (state.status !== 'suspended') return; // idempotent no-op
    this.setStateFields(walletId, { status: 'active', suspendedAt: null, reason: null });
    this.logEvent(walletId, 'key_resumed', 'resumed');
  }

  revokeKey(walletId: string, reason?: string): void {
    const state = this.keyState(walletId);
    if (state.status === 'revoked') return; // idempotent
    this.setStateFields(walletId, {
      status: 'revoked', revokedAt: Math.floor(Date.now() / 1000),
      reason: reason ?? null, onChainRevocation: 'not_confirmed',
    });
    this.logEvent(walletId, 'key_revoked', reason ? `reason=${reason.slice(0, 128)} onChainRevocation=not_confirmed` : 'revoked (off-chain only; onChainRevocation=not_confirmed)');
  }

  keyState(walletId: string): KeyCustodyState {
    const active = this.readKeyFile(this.keyPath(walletId));
    const pending = this.readKeyFile(this.pendingPath(walletId));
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
      onChainRevocation: stored?.onChainRevocation ?? 'not_confirmed',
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
        /* skip a corrupt line; the log is append-only and a bad line must not hide the rest */
      }
    }
    return out.slice(-limit).reverse();
  }
}

// ── shared signer factory (private key never escapes) ───────────────────────

function makeSigner(walletId: string, publicKeyHex: string, privateKeyDer: Buffer): WalletSigner {
  return {
    walletId,
    publicKeyHex,
    signDigest(digest: Uint8Array): { 0: { 0: string } } {
      const sig = edSign(null, Buffer.from(digest), { key: privateKeyDer, format: 'der', type: 'pkcs8' });
      return { 0: { 0: sig.toString('hex') } };
    },
  };
}
