/**
 * Out-of-process agent signing service.
 *
 * A dedicated process holds the agent wallets' Ed25519 keys behind a Unix
 * socket, modelled on the sponsor signing service
 * (`services/facilitator/src/signingService.ts`). The pairing server never
 * holds key material: it talks to this service through
 * `AgentSigningServiceClient`, which implements the `WalletKeyStore`
 * interface, so `AgenticWalletManager.signDigest` keeps its exact signature
 * and semantics while the keys live in another process.
 *
 * Security invariant (protocol v1): **a bare digest is never trusted on its
 * own.** Every `sign` request must carry a single-use authorization minted by
 * the pairing server (`mintAgentSigningAuthorization`, HMAC-SHA256 over
 * walletId + digest + expiry + nonce with a shared secret). The service
 * verifies the HMAC, the walletId/digest binding, the expiry, and consumes
 * the nonce before signing — a replayed or forged authorization is rejected
 * and never reaches the signer. When the request ALSO carries the signable
 * V1 transaction it was computed from, the service recomputes the digest
 * from that transaction (`Transaction.signableFromJSON` → `preFinalized` →
 * `AccountTransactionV1.signDigest`) and requires equality with the
 * requested digest — the same binding the sponsor service enforces. The
 * service signs the RECOMPUTED digest, and a sign request without its
 * transaction is refused — there is no digest-only path. The pairing
 * server's binding checks
 * (wallet/agent/owner/network + permission gate in `signDigest`) are what
 * make the authorization meaningful: the service trusts only authorizations
 * it can verify, never a caller's bare claim.
 *
 * Transport: newline-delimited JSON over a Unix socket, 64 KiB message cap,
 * 30 s idle timeout. Peer UID is enforced via SO_PEERCRED
 * (`scripts/authz-peercred`, same helper as the sponsor service); a missing
 * helper or a wrong UID fails closed as `unauthorized_peer`. Key-management
 * operations (`create_key`, `remove_key`, `rotate_key`, `confirm_rotation`,
 * `cancel_rotation`, `revoke_key`, `suspend_key`, `resume_key`,
 * `get_public_key`, `has_key`, `get_key_state`, `record_on_chain_revocation`,
 * `get_key_events`) are gated by the peer UID alone — they are operator
 * actions the pairing server performs after its own authentication. Signing
 * additionally requires the per-request authorization.
 *
 * Custody state (see `walletSigner.ts`): every `sign` request checks the
 * wallet's durable custody state AFTER the authorization and BEFORE the
 * signer is loaded — a suspended key is refused as `key_suspended`, a
 * revoked key as `key_revoked`, even with a valid authorization. When the
 * vault is locked, the signer load throws and the request is rejected as
 * `vault_locked` — the service never serves a signer from a locked vault. Rotation
 * is two-phase: `rotate_key` only BEGINS a rotation (the old key keeps
 * signing until `confirm_rotation` promotes the pending key); `cancel_rotation`
 * discards it. Revocation is terminal at this boundary and keeps the key
 * file (marked revoked) for audit; `remove_key` is the purge operation.
 * `onChainRevocation` is recorded by `record_on_chain_revocation` and is
 * `'not_confirmed'` by default — this service performs no chain call and
 * never claims an on-chain revocation without evidence.
 *
 * Transaction types: when a `sign` request carries a transaction, the
 * service recomputes the digest from it AND requires the transaction type
 * to be in the explicit allowlist `AGENT_SIGNING_ALLOWED_TX_TYPES`
 * (`transfer`, `transferWithMemo` — the x402 payment types). Any other
 * type (notably `updateCredentials` / `updateCredentialKeys`) is refused
 * as `unsupported_transaction_type`: an agent key must never be able to
 * sign a credential update that could remove the owner's recovery
 * credential.
 *
 * Fail-closed: the service is unreachable → the client throws
 * `signing_service_unavailable` and no signature is produced. The manager's
 * `provision` path converts throws to `storage_unavailable`; `signDigest`
 * callers must treat a throw as a terminal failure. Ed25519 signing is
 * deterministic, so re-signing the SAME digest yields the SAME signature —
 * a retry after an ambiguous transport failure cannot produce a different
 * signature — but the caller must still not retry blindly: the payment
 * pipeline owns the no-double-submit guarantee, not this client.
 *
 * The client is SYNCHRONOUS (it must be: `AgenticWalletManager.signDigest`
 * is synchronous). Each IPC call spawns `node` once with an inline helper
 * script that connects to the socket, sends one request, reads one response
 * line, and exits. Signing is infrequent (one call per agent payment), so
 * the process-spawn cost is acceptable; provisioning calls are rarer still.
 *
 * The shared authorization secret is NOT key material (it is an HMAC key
 * for authorizations), but it must still be protected: supplied via the
 * process environment (`AGENT_SIGNING_SECRET`, 64+ hex chars) by the
 * launcher, never logged, never committed, never returned in any response.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual, createHmac } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { lstatSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountTransactionType, Transaction } from '@concordium/web-sdk';
import { AccountTransactionV1 } from '@concordium/web-sdk/transactions';
import { keyStoreErrorCode, type KeyCustodyState, type WalletKeyStore, type WalletSigner } from './walletSigner.js';
import { vaultErrorCode } from './embeddedVault.js';

export const AGENT_SIGNING_PROTOCOL_VERSION = 1;
export const AGENT_SIGNING_MAX_MSG = 64 * 1024;
/** Default maximum energy (NRG) of a transaction the service will sign when a transaction is supplied. */
export const DEFAULT_AGENT_SIGNING_MAX_ENERGY = 1000n;
/** Authorization lifetime for a minted sign authorization (ms). */
export const AGENT_SIGNING_AUTH_TTL_MS = 60_000;

// ─── authorization (HMAC, single-use) ───────────────────────────────────────

/**
 * Mint a single-use sign authorization for one (walletId, digest) pair.
 * The token binds the wallet, the exact digest, and an expiry; the service
 * verifies the HMAC and consumes the nonce before signing. The secret is the
 * shared HMAC key (64+ hex chars); it is never the agent's private key.
 */
export function mintAgentSigningAuthorization(
  secretHex: string,
  walletId: string,
  digestHex: string,
  expiresAtMs?: number,
  nowMs?: number,
): string {
  const now = nowMs ?? Date.now();
  const exp = expiresAtMs ?? now + AGENT_SIGNING_AUTH_TTL_MS;
  const nonce = randomBytes(16).toString('hex');
  const payload = { v: 1, walletId, digest: digestHex.toLowerCase(), exp, nonce };
  const canonical = `v1|${walletId}|${payload.digest}|${exp}|${nonce}`;
  const mac = createHmac('sha256', Buffer.from(secretHex, 'hex')).update(canonical).digest('hex');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${mac}`;
}

export interface AgentSigningAuthorization {
  walletId: string;
  digestHex: string;
  expiresAtMs: number;
  nonce: string;
}

export function verifyAgentSigningAuthorization(
  secretHex: string,
  token: string,
  walletId: string,
  digestHex: string,
  nowMs?: number,
): { ok: true; authorization: AgentSigningAuthorization } | { ok: false; reason: string } {
  const now = nowMs ?? Date.now();
  const parts = token.split('.');
  if (parts.length !== 2) return { ok: false, reason: 'authorization_invalid' };
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(parts[0] as string, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'authorization_invalid' };
  }
  if (typeof payload !== 'object' || payload === null) return { ok: false, reason: 'authorization_invalid' };
  const p = payload as Record<string, unknown>;
  if (p['v'] !== 1 || typeof p['walletId'] !== 'string' || typeof p['digest'] !== 'string' || typeof p['exp'] !== 'number' || typeof p['nonce'] !== 'string') {
    return { ok: false, reason: 'authorization_invalid' };
  }
  if ((p['walletId'] as string) !== walletId) return { ok: false, reason: 'authorization_mismatch' };
  if ((p['digest'] as string).toLowerCase() !== digestHex.toLowerCase()) return { ok: false, reason: 'authorization_mismatch' };
  if ((p['exp'] as number) <= now) return { ok: false, reason: 'authorization_expired' };
  const canonical = `v1|${p['walletId']}|${(p['digest'] as string).toLowerCase()}|${p['exp']}|${p['nonce']}`;
  const expected = createHmac('sha256', Buffer.from(secretHex, 'hex')).update(canonical).digest();
  let provided: Buffer;
  try {
    provided = Buffer.from(parts[1] as string, 'hex');
  } catch {
    return { ok: false, reason: 'authorization_invalid' };
  }
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return { ok: false, reason: 'authorization_invalid' };
  }
  return {
    ok: true,
    authorization: {
      walletId: p['walletId'] as string,
      digestHex: (p['digest'] as string).toLowerCase(),
      expiresAtMs: p['exp'] as number,
      nonce: p['nonce'] as string,
    },
  };
}

// ─── protocol ───────────────────────────────────────────────────────────────

export type AgentSigningOperation =
  | 'sign'
  | 'create_key'
  | 'get_public_key'
  | 'has_key'
  | 'remove_key'
  | 'rotate_key'
  | 'confirm_rotation'
  | 'cancel_rotation'
  | 'revoke_key'
  | 'suspend_key'
  | 'resume_key'
  | 'get_key_state'
  | 'record_on_chain_revocation'
  | 'get_key_events';

/**
 * Transaction types the agent signing service will sign. The x402 payment
 * types only. Credential updates are deliberately EXCLUDED: an agent key
 * must never be able to sign a transaction that could remove the owner's
 * recovery credential.
 */
export const AGENT_SIGNING_ALLOWED_TX_TYPES: ReadonlySet<number> = new Set([
  AccountTransactionType.Transfer,
  AccountTransactionType.TransferWithMemo,
]);

export interface AgentSigningRequest {
  protocolVersion: number;
  requestId: string;
  operation: AgentSigningOperation;
  walletId: string;
  /** 64-char hex digest. Required for `sign`. */
  digest?: string;
  /**
   * Signable V1 transaction JSON the digest was computed from. Required
   * for `sign`: the service recomputes the digest from it, requires
   * equality, and signs the recomputed digest. A digest without its
   * transaction is refused.
   */
  transaction?: unknown;
  /** Single-use authorization minted by the pairing server. Required for `sign`. */
  authorization?: string;
  /** Operator-supplied label for `revoke_key` / `suspend_key`. Never a secret. */
  reason?: string;
  /** For `record_on_chain_revocation`: `'pending'` or `'confirmed'`. */
  onChainRevocation?: string;
  /** For `record_on_chain_revocation`: chain evidence (e.g. a tx hash). */
  evidence?: string;
  /** For `get_key_events`: max events to return (default 100). */
  limit?: number;
}

export interface AgentSigningResponse {
  protocolVersion: number;
  requestId: string;
  outcome: 'ok' | 'rejected' | 'protocol_error';
  result: unknown;
  reason: string | null;
  detail: string | null;
}

const OPERATIONS: ReadonlySet<string> = new Set([
  'sign', 'create_key', 'get_public_key', 'has_key', 'remove_key', 'rotate_key',
  'confirm_rotation', 'cancel_rotation', 'revoke_key', 'suspend_key', 'resume_key',
  'get_key_state', 'record_on_chain_revocation', 'get_key_events',
]);
const REQ_ALLOWED = new Set([
  'protocolVersion', 'requestId', 'operation', 'walletId', 'digest', 'transaction',
  'authorization', 'reason', 'onChainRevocation', 'evidence', 'limit',
]);
const WALLET_ID_RE = /^w_[0-9a-f]{24}$/;

export function validateAgentSigningRequest(req: unknown): { ok: true; value: AgentSigningRequest } | { ok: false; reason: string } {
  if (typeof req !== 'object' || req === null || Array.isArray(req)) return { ok: false, reason: 'malformed_request' };
  const r = req as Record<string, unknown>;
  for (const k of Object.keys(r)) {
    if (!REQ_ALLOWED.has(k)) return { ok: false, reason: 'malformed_request' };
  }
  if (typeof r['protocolVersion'] !== 'number' || r['protocolVersion'] !== AGENT_SIGNING_PROTOCOL_VERSION) {
    return { ok: false, reason: 'unsupported_protocol' };
  }
  if (typeof r['requestId'] !== 'string' || r['requestId'].length < 1 || r['requestId'].length > 128) {
    return { ok: false, reason: 'invalid_field' };
  }
  if (typeof r['operation'] !== 'string' || !OPERATIONS.has(r['operation'])) {
    return { ok: false, reason: 'unknown_operation' };
  }
  if (typeof r['walletId'] !== 'string' || !WALLET_ID_RE.test(r['walletId'])) {
    return { ok: false, reason: 'invalid_wallet_id' };
  }
  if (r['operation'] === 'sign') {
    if (typeof r['digest'] !== 'string' || !/^[0-9a-fA-F]{64}$/.test(r['digest'])) {
      return { ok: false, reason: 'invalid_digest' };
    }
    if (typeof r['authorization'] !== 'string' || r['authorization'].length === 0) {
      return { ok: false, reason: 'authorization_missing' };
    }
    if (typeof r['transaction'] !== 'object' || r['transaction'] === null || Array.isArray(r['transaction'])) {
      return { ok: false, reason: 'transaction_required' };
    }
  }
  if (r['operation'] === 'revoke_key' || r['operation'] === 'suspend_key') {
    if (r['reason'] !== undefined && (typeof r['reason'] !== 'string' || r['reason'].length > 256)) {
      return { ok: false, reason: 'invalid_field' };
    }
  }
  if (r['operation'] === 'record_on_chain_revocation') {
    if (r['onChainRevocation'] !== 'pending' && r['onChainRevocation'] !== 'confirmed') {
      return { ok: false, reason: 'invalid_field' };
    }
    if (r['evidence'] !== undefined && (typeof r['evidence'] !== 'string' || r['evidence'].length > 256)) {
      return { ok: false, reason: 'invalid_field' };
    }
  }
  if (r['operation'] === 'get_key_events') {
    if (r['limit'] !== undefined && (!Number.isInteger(r['limit']) || (r['limit'] as number) < 1 || (r['limit'] as number) > 1000)) {
      return { ok: false, reason: 'invalid_field' };
    }
  }
  return { ok: true, value: r as unknown as AgentSigningRequest };
}

// ─── digest ↔ transaction binding ───────────────────────────────────────────

/**
 * Recompute the sign digest of a signable V1 transaction JSON. Throws on
 * malformed input. This is the digest the service MUST sign when a
 * transaction is supplied: the caller-supplied digest is compared against
 * it and rejected on mismatch.
 */
export function agentSigningDigestOf(transaction: unknown): string {
  const signable = Transaction.signableFromJSON(transaction);
  if (signable.version !== 1) throw new Error('only V1 transactions can be agent-signed');
  const unsigned = Transaction.preFinalized(signable);
  return Buffer.from(AccountTransactionV1.signDigest(unsigned)).toString('hex');
}

function requestFingerprint(req: AgentSigningRequest): string {
  return createHash('sha256')
    .update(req.operation)
    .update(req.walletId)
    .update(req.digest ?? '')
    .update(JSON.stringify(req.transaction ?? null))
    .update(req.authorization ?? '')
    .digest('hex');
}

// ─── service factory ────────────────────────────────────────────────────────

export interface AgentSigningServiceOptions {
  /** The file-backed key store this service owns. Never shared with the pairing server process. */
  keyStore: WalletKeyStore;
  /** CAIP-2 network this service is bound to. */
  network: string;
  /** Allowed peer UID (SO_PEERCRED). Must be a positive integer; 0 is refused. */
  allowedUid: number;
  /** Shared HMAC secret for sign authorizations (64+ hex chars). */
  authorizationSecret: string;
  /** Peer-credential helper binary path. */
  peerCredBin?: string;
  /** Clock. */
  now?: () => number;
  /** Maximum energy (NRG) of a transaction the service will sign when one is supplied. Default 1000. */
  maxEnergy?: bigint;
}

export interface AgentSigningService {
  listen(socketPath: string): Promise<void>;
  close(): Promise<void>;
  /** In-process operation (for tests that bypass IPC). Peer UID is NOT checked on this path. */
  operate(request: AgentSigningRequest): Promise<AgentSigningResponse>;
}

export function createAgentSigningService(opts: AgentSigningServiceOptions): AgentSigningService {
  const now = opts.now ?? (() => Date.now());
  if (!Number.isInteger(opts.allowedUid) || opts.allowedUid <= 0) {
    throw new Error('createAgentSigningService: allowedUid must be a positive integer');
  }
  if (typeof opts.authorizationSecret !== 'string' || !/^[0-9a-fA-F]{64,}$/.test(opts.authorizationSecret)) {
    throw new Error('createAgentSigningService: authorizationSecret must be 64+ hex chars');
  }
  if (typeof opts.network !== 'string' || opts.network.length === 0) {
    throw new Error('createAgentSigningService: network is required');
  }
  const maxEnergy = opts.maxEnergy ?? DEFAULT_AGENT_SIGNING_MAX_ENERGY;
  const secret = opts.authorizationSecret;

  /** Consumed authorization nonces: nonce -> expiry ms. Pruned lazily. */
  const consumedNonces = new Map<string, number>();
  const pruneNonces = (nowMs: number): void => {
    if (consumedNonces.size < 10_000) return;
    for (const [nonce, exp] of consumedNonces) {
      if (exp <= nowMs) consumedNonces.delete(nonce);
    }
  };
  const consumeNonce = (nonce: string, exp: number, nowMs: number): boolean => {
    pruneNonces(nowMs);
    if (consumedNonces.has(nonce)) return false;
    consumedNonces.set(nonce, exp);
    return true;
  };

  type ReplayEntry =
    | { status: 'pending'; fingerprint: string; promise: Promise<AgentSigningResponse> }
    | { status: 'done'; fingerprint: string; response: AgentSigningResponse };
  const replay = new Map<string, ReplayEntry>();

  const peerCredOf = (conn: Socket): { uid: number; gid: number; pid: number } | null => {
    const handle = (conn as unknown as { _handle?: { fd?: number } })._handle;
    const fd = handle?.fd;
    if (typeof fd !== 'number') return null;
    const bin = opts.peerCredBin ?? `${process.cwd()}/scripts/authz-peercred`;
    try {
      const out = execFileSync(bin, ['0'], { stdio: [fd, 'pipe', 'pipe'], encoding: 'utf8', timeout: 5000 });
      const parsed = JSON.parse(out.trim());
      if (typeof parsed.uid !== 'number') return null;
      return parsed;
    } catch {
      return null;
    }
  };

  const rejected = (req: AgentSigningRequest, reason: string, detail: string | null = null): AgentSigningResponse => ({
    protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION,
    requestId: req.requestId,
    outcome: 'rejected',
    result: null,
    reason,
    detail,
  });

  const runOperation = (req: AgentSigningRequest): AgentSigningResponse => {
    const nowMs = now();
    if (req.operation === 'sign') {
      const digestHex = (req.digest as string).toLowerCase();
      // 1. Authorization: HMAC + wallet/digest binding + expiry + single-use.
      // A forged, expired, or replayed authorization never reaches the signer.
      const auth = verifyAgentSigningAuthorization(secret, req.authorization as string, req.walletId, digestHex, nowMs);
      if (!auth.ok) return rejected(req, auth.reason);
      if (!consumeNonce(auth.authorization.nonce, auth.authorization.expiresAtMs, nowMs)) {
        return rejected(req, 'authorization_replayed', 'authorization was already consumed');
      }
      // 1b. Custody state: a suspended or revoked key never signs, even
      // with a valid authorization. The check runs after the authorization
      // so unauthenticated callers cannot probe key states, and the
      // authorization is consumed first (same as any other signing failure).
      const custody = opts.keyStore.keyState(req.walletId);
      if (custody.status === 'suspended') return rejected(req, 'key_suspended', 'key is suspended');
      if (custody.status === 'revoked') return rejected(req, 'key_revoked', 'key is revoked');
      if (custody.status === 'absent') return rejected(req, 'key_not_found', 'no key material for this wallet');
      // 2. The transaction is required and the digest must be the hash of
      // it. The service signs the RECOMPUTED digest, never the
      // caller-supplied one; a bare digest is refused.
      if (typeof req.transaction !== 'object' || req.transaction === null || Array.isArray(req.transaction)) {
        return rejected(req, 'transaction_required', 'a sign request must carry its transaction');
      }
      let digestToSign = digestHex;
      {
        let recomputed: string;
        try {
          recomputed = agentSigningDigestOf(req.transaction);
        } catch {
          return rejected(req, 'invalid_transaction', 'transaction is not a valid signable V1 transaction');
        }
        if (recomputed !== digestHex) {
          return rejected(req, 'digest_mismatch', 'digest does not match the transaction');
        }
        digestToSign = recomputed;
        // Expiry + energy, read from the parsed transaction.
        let signable: ReturnType<typeof Transaction.signableFromJSON>;
        try {
          signable = Transaction.signableFromJSON(req.transaction);
        } catch {
          return rejected(req, 'invalid_transaction', 'transaction is not a valid signable V1 transaction');
        }
        // Type allowlist (fail-closed): only the x402 payment types
        // (transfer, transferWithMemo) may be signed with an agent key.
        // Credential updates are refused — an agent key must never sign a
        // transaction that could remove the owner's recovery credential.
        const txType = (signable.payload as { type?: unknown }).type;
        if (typeof txType !== 'number' || !AGENT_SIGNING_ALLOWED_TX_TYPES.has(txType)) {
          return rejected(req, 'unsupported_transaction_type', 'transaction type is not allowed for agent signing');
        }
        let unsigned: ReturnType<typeof Transaction.preFinalized>;
        try {
          unsigned = Transaction.preFinalized(signable);
        } catch {
          return rejected(req, 'invalid_transaction', 'transaction cannot be finalized for signing');
        }
        const expiryRaw = (unsigned.header as { expiry?: unknown }).expiry;
        const expirySec = typeof expiryRaw === 'bigint' ? expiryRaw : BigInt(expiryRaw as number);
        if (expirySec * 1000n <= BigInt(nowMs)) {
          return rejected(req, 'transaction_expired', 'transaction expiry is in the past');
        }
        const energyRaw = (unsigned.header as { energyAmount?: unknown }).energyAmount;
        const energy = typeof energyRaw === 'bigint' ? energyRaw : BigInt(energyRaw as number);
        if (energy > maxEnergy) {
          return rejected(req, 'energy_exceeds_cap', `energy ${energy} exceeds cap ${maxEnergy}`);
        }
      }
      const signer = opts.keyStore.load(req.walletId);
      if (!signer) return rejected(req, 'key_not_found', 'no key material for this wallet');
      let signature: { 0: { 0: string } };
      try {
        signature = signer.signDigest(Buffer.from(digestToSign, 'hex'));
      } catch (e) {
        return rejected(req, 'signer_error', (e as Error).message);
      }
      return {
        protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION,
        requestId: req.requestId,
        outcome: 'ok',
        result: { signature, publicKeyHex: signer.publicKeyHex },
        reason: null,
        detail: null,
      };
    }
    if (req.operation === 'create_key') {
      const { publicKeyHex, created } = opts.keyStore.ensure(req.walletId);
      return { protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION, requestId: req.requestId, outcome: 'ok', result: { publicKeyHex, created }, reason: null, detail: null };
    }
    if (req.operation === 'get_public_key') {
      const signer = opts.keyStore.load(req.walletId);
      if (!signer) return rejected(req, 'key_not_found', 'no key material for this wallet');
      return { protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION, requestId: req.requestId, outcome: 'ok', result: { publicKeyHex: signer.publicKeyHex }, reason: null, detail: null };
    }
    if (req.operation === 'has_key') {
      return { protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION, requestId: req.requestId, outcome: 'ok', result: { has: opts.keyStore.has(req.walletId) }, reason: null, detail: null };
    }
    if (req.operation === 'remove_key') {
      opts.keyStore.remove(req.walletId);
      return { protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION, requestId: req.requestId, outcome: 'ok', result: { removed: true }, reason: null, detail: null };
    }
    // rotate_key — BEGINS a two-phase rotation (the old key keeps signing
    // until confirm_rotation promotes the pending key). Never destroys the
    // old key.
    if (req.operation === 'rotate_key') {
      try {
        const { publicKeyHex, previousPublicKeyHex } = opts.keyStore.rotate(req.walletId);
        return { protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION, requestId: req.requestId, outcome: 'ok', result: { publicKeyHex, previousPublicKeyHex, status: 'pending' }, reason: null, detail: null };
      } catch (e) {
        const code = keyStoreErrorCode(e);
        if (code === 'rotation_pending') return rejected(req, 'rotation_pending', 'a rotation is already pending — confirm or cancel it first');
        return rejected(req, 'key_not_found', 'no key material for this wallet');
      }
    }
    if (req.operation === 'confirm_rotation') {
      try {
        const { publicKeyHex, previousPublicKeyHex } = opts.keyStore.confirmRotation(req.walletId);
        return { protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION, requestId: req.requestId, outcome: 'ok', result: { publicKeyHex, previousPublicKeyHex }, reason: null, detail: null };
      } catch (e) {
        if (keyStoreErrorCode(e) === 'no_pending_rotation') return rejected(req, 'no_pending_rotation', 'no pending rotation to confirm');
        return rejected(req, 'key_not_found', 'no key material for this wallet');
      }
    }
    if (req.operation === 'cancel_rotation') {
      try {
        const { publicKeyHex } = opts.keyStore.cancelRotation(req.walletId);
        return { protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION, requestId: req.requestId, outcome: 'ok', result: { publicKeyHex }, reason: null, detail: null };
      } catch (e) {
        if (keyStoreErrorCode(e) === 'no_pending_rotation') return rejected(req, 'no_pending_rotation', 'no pending rotation to cancel');
        return rejected(req, 'key_not_found', 'no key material for this wallet');
      }
    }
    if (req.operation === 'revoke_key') {
      opts.keyStore.revokeKey(req.walletId, req.reason);
      return { protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION, requestId: req.requestId, outcome: 'ok', result: { status: 'revoked' }, reason: null, detail: null };
    }
    if (req.operation === 'suspend_key') {
      try {
        opts.keyStore.suspend(req.walletId, req.reason);
      } catch (e) {
        if (keyStoreErrorCode(e) === 'key_revoked') return rejected(req, 'key_revoked', 'key is revoked — revocation is terminal');
        throw e;
      }
      return { protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION, requestId: req.requestId, outcome: 'ok', result: { status: 'suspended' }, reason: null, detail: null };
    }
    if (req.operation === 'resume_key') {
      try {
        opts.keyStore.resume(req.walletId);
      } catch (e) {
        if (keyStoreErrorCode(e) === 'key_revoked') return rejected(req, 'key_revoked', 'key is revoked — revocation is terminal');
        throw e;
      }
      return { protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION, requestId: req.requestId, outcome: 'ok', result: { status: 'active' }, reason: null, detail: null };
    }
    if (req.operation === 'get_key_state') {
      const state = opts.keyStore.keyState(req.walletId);
      return { protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION, requestId: req.requestId, outcome: 'ok', result: state, reason: null, detail: null };
    }
    if (req.operation === 'record_on_chain_revocation') {
      opts.keyStore.recordOnChainRevocation(
        req.walletId,
        req.onChainRevocation as 'pending' | 'confirmed',
        req.evidence,
      );
      const state = opts.keyStore.keyState(req.walletId);
      return { protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION, requestId: req.requestId, outcome: 'ok', result: state, reason: null, detail: null };
    }
    // get_key_events
    return { protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION, requestId: req.requestId, outcome: 'ok', result: { events: opts.keyStore.events(req.walletId, req.limit ?? 100) }, reason: null, detail: null };
  };

  const doOperate = async (req: AgentSigningRequest): Promise<AgentSigningResponse> => {
    // Network is a config-equality check on the service, not per-request:
    // requests carry no network field by design (the socket is the boundary
    // and the service is bound to one network at construction).
    const fingerprint = requestFingerprint(req);
    const prior = replay.get(req.requestId);
    if (prior) {
      if (prior.fingerprint !== fingerprint) {
        return { protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION, requestId: req.requestId, outcome: 'protocol_error', result: null, reason: 'request_id_reuse', detail: 'requestId already used with different content' };
      }
      if (prior.status === 'done') return { ...prior.response, requestId: req.requestId };
      return prior.promise;
    }
    let resolvePending!: (r: AgentSigningResponse) => void;
    const pending = new Promise<AgentSigningResponse>((resolve) => {
      resolvePending = resolve;
    });
    replay.set(req.requestId, { status: 'pending', fingerprint, promise: pending });
    let result: AgentSigningResponse;
    try {
      result = runOperation(req);
    } catch (e) {
      // A locked vault is an operator action (unlock it), not a signer
      // failure: report it distinctly so the caller does not treat a
      // locked vault as a broken signer or a missing key.
      if (vaultErrorCode(e) === 'vault_locked') {
        result = { protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION, requestId: req.requestId, outcome: 'rejected', result: null, reason: 'vault_locked', detail: 'vault is locked — unlock it before signing' };
      } else {
        result = { protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION, requestId: req.requestId, outcome: 'rejected', result: null, reason: 'signer_error', detail: (e as Error).message ?? 'operation failed' };
      }
    }
    replay.set(req.requestId, { status: 'done', fingerprint, response: result });
    resolvePending(result);
    return result;
  };

  let server: Server | null = null;
  /** Socket path this service owns; unlinked on clean close. */
  let listenedSocketPath: string | null = null;

  return {
    async listen(socketPath: string): Promise<void> {
      listenedSocketPath = socketPath;
      let st: ReturnType<typeof lstatSync> | null = null;
      try {
        st = lstatSync(socketPath);
      } catch {
        st = null;
      }
      if (st !== null) {
        if (!st.isSocket()) throw new Error(`refusing to listen: ${socketPath} exists and is not a socket`);
        try {
          unlinkSync(socketPath);
        } catch {
          /* listen below reports */
        }
      }
      return new Promise<void>((resolve, reject) => {
        server = createServer((conn) => {
          let buf = '';
          let bytes = 0;
          const idleTimer = setTimeout(() => conn.destroy(), 30_000);
          conn.on('data', async (chunk) => {
            bytes += chunk.length;
            if (bytes > AGENT_SIGNING_MAX_MSG) {
              conn.write(JSON.stringify({ protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION, requestId: null, outcome: 'protocol_error', result: null, reason: 'message_too_large', detail: null }) + '\n');
              conn.destroy();
              return;
            }
            buf += chunk.toString();
            const lines = buf.split('\n');
            buf = lines.pop() ?? '';
            for (const line of lines) {
              if (!line.trim()) continue;
              let req: unknown;
              try {
                req = JSON.parse(line);
              } catch {
                conn.write(JSON.stringify({ protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION, requestId: null, outcome: 'protocol_error', result: null, reason: 'malformed_request', detail: null }) + '\n');
                continue;
              }
              const peer = peerCredOf(conn);
              if (!peer || peer.uid !== opts.allowedUid || peer.uid === 0) {
                conn.write(JSON.stringify({ protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION, requestId: (req as { requestId?: unknown })?.requestId ?? null, outcome: 'protocol_error', result: null, reason: 'unauthorized_peer', detail: null }) + '\n');
                continue;
              }
              const v = validateAgentSigningRequest(req);
              if (!v.ok) {
                conn.write(JSON.stringify({ protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION, requestId: (req as { requestId?: unknown })?.requestId ?? null, outcome: 'protocol_error', result: null, reason: v.reason, detail: null }) + '\n');
                continue;
              }
              const r = await doOperate(v.value);
              conn.write(JSON.stringify(r) + '\n');
            }
          });
          conn.on('error', () => conn.destroy());
          conn.on('close', () => clearTimeout(idleTimer));
        });
        server!.listen(socketPath, () => resolve());
        server!.on('error', reject);
      });
    },
    async close(): Promise<void> {
      return new Promise<void>((resolve) => {
        const done = () => {
          // The service owns its socket: remove it on a clean close so a
          // later start can tell "no service" from "stale socket". A
          // SIGKILLed service leaves the file behind; the launcher treats
          // that as a stale socket (probe → unavailable → unlink → spawn).
          if (listenedSocketPath) {
            try {
              unlinkSync(listenedSocketPath);
            } catch {
              /* stale file is harmless; the launcher unlinks it */
            }
            listenedSocketPath = null;
          }
          resolve();
        };
        if (server) server.close(() => done());
        else done();
      });
    },
    async operate(request: AgentSigningRequest): Promise<AgentSigningResponse> {
      const v = validateAgentSigningRequest(request);
      if (!v.ok) {
        return { protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION, requestId: request.requestId, outcome: 'protocol_error', result: null, reason: v.reason, detail: null };
      }
      return doOperate(v.value);
    },
  };
}

// ─── synchronous IPC client (WalletKeyStore over the socket) ────────────────

/**
 * One-shot IPC helper, run as `node --input-type=module -e <script>` with
 * the envelope on stdin. It connects to the service socket, sends one
 * request, prints the single response line on stdout, and exits. It never
 * logs the request (which carries an authorization token) or any key
 * material. Exit codes: 0 ok, 2 bad envelope, 3 transport failure.
 *
 * Embedded as a string (not a separate file) so the client stays usable
 * from any working directory and no extra script file is needed.
 */
const IPC_HELPER = `
import net from 'node:net';
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  let envelope;
  try {
    envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    console.error('agent-signing-ipc: bad envelope');
    process.exit(2);
  }
  const socketPath = envelope.socketPath;
  const request = envelope.request;
  const timeoutMs = typeof envelope.timeoutMs === 'number' ? envelope.timeoutMs : 10000;
  const conn = net.createConnection(socketPath);
  let buf = '';
  let done = false;
  const fail = (code) => {
    if (done) return;
    done = true;
    try { conn.destroy(); } catch {}
    console.error('agent-signing-ipc: ' + code);
    process.exit(3);
  };
  conn.setTimeout(timeoutMs);
  conn.on('timeout', () => fail('timeout'));
  conn.on('connect', () => {
    try {
      conn.write(JSON.stringify(request) + '\\n');
    } catch {
      fail('write failed');
    }
  });
  conn.on('data', (chunk) => {
    buf += chunk.toString();
    const idx = buf.indexOf('\\n');
    if (idx >= 0 && !done) {
      done = true;
      process.stdout.write(buf.slice(0, idx) + '\\n');
      try { conn.end(); } catch {}
      process.exit(0);
    }
  });
  conn.on('error', () => fail('connect failed'));
  conn.on('close', () => {
    if (!done) fail('closed without response');
  });
});
`;

export interface AgentSigningServiceClientOptions {
  /** Unix socket path of the agent signing service. */
  socketPath: string;
  /** Shared HMAC secret for sign authorizations (64+ hex chars). */
  authorizationSecret: string;
  /** Timeout per IPC call (ms). Default 10_000. */
  timeoutMs?: number;
  /** Clock. */
  now?: () => number;
}

/**
 * A `WalletKeyStore` whose keys live in the out-of-process agent signing
 * service. Every method is synchronous (one `node` spawn per call) so it can
 * be passed straight into `AgenticWalletManager` as `keyStore` — the
 * manager's `signDigest` keeps its exact signature while the pairing server
 * process holds no key material.
 *
 * Fail-closed: any transport failure throws
 * `signing_service_unavailable`; a service-side refusal throws
 * `agent_signing_rejected: <reason>`. No signature is ever produced on
 * failure. Callers must treat a throw as terminal.
 */
export class AgentSigningServiceClient implements WalletKeyStore {
  private readonly socketPath: string;
  private readonly secret: string;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(opts: AgentSigningServiceClientOptions) {
    if (typeof opts.socketPath !== 'string' || opts.socketPath.length === 0) {
      throw new Error('AgentSigningServiceClient: socketPath is required');
    }
    if (typeof opts.authorizationSecret !== 'string' || !/^[0-9a-fA-F]{64,}$/.test(opts.authorizationSecret)) {
      throw new Error('AgentSigningServiceClient: authorizationSecret must be 64+ hex chars');
    }
    this.socketPath = opts.socketPath;
    this.secret = opts.authorizationSecret;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.now = opts.now ?? (() => Date.now());
  }

  private callRaw(request: AgentSigningRequest): AgentSigningResponse {
    const envelope = JSON.stringify({ socketPath: this.socketPath, request, timeoutMs: this.timeoutMs });
    let out: string;
    try {
      out = execFileSync(process.execPath, ['--input-type=module', '-e', IPC_HELPER], {
        input: envelope,
        timeout: this.timeoutMs,
        maxBuffer: 1024 * 1024,
        encoding: 'utf8',
      }) as string;
    } catch (e) {
      throw new Error(`signing_service_unavailable: ${(e as Error).message}`);
    }
    let parsed: AgentSigningResponse;
    try {
      parsed = JSON.parse(out.split('\n')[0] as string) as AgentSigningResponse;
    } catch {
      throw new Error('signing_service_unavailable: malformed response');
    }
    if (parsed.requestId !== request.requestId) {
      throw new Error('signing_service_unavailable: request id mismatch');
    }
    return parsed;
  }

  private call(request: AgentSigningRequest): unknown {
    const res = this.callRaw(request);
    if (res.outcome === 'protocol_error') {
      throw new Error(`agent_signing_protocol_error: ${res.reason ?? 'protocol_error'}`);
    }
    if (res.outcome === 'rejected') {
      throw new Error(`agent_signing_rejected: ${res.reason ?? 'rejected'}`);
    }
    return res.result;
  }

  ensure(walletId: string): { publicKeyHex: string; created: boolean } {
    const result = this.call({
      protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION,
      requestId: randomUUID(),
      operation: 'create_key',
      walletId,
    }) as { publicKeyHex: string; created: boolean };
    return result;
  }

  load(walletId: string): WalletSigner | null {
    const res = this.callRaw({
      protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION,
      requestId: randomUUID(),
      operation: 'get_public_key',
      walletId,
    });
    if (res.outcome === 'rejected' && res.reason === 'key_not_found') return null;
    if (res.outcome !== 'ok') {
      throw new Error(`agent_signing_rejected: ${res.reason ?? res.outcome}`);
    }
    const publicKeyHex = (res.result as { publicKeyHex: string }).publicKeyHex;
    return {
      walletId,
      publicKeyHex,
      signDigest: (digest: Uint8Array, transaction?: unknown): { 0: { 0: string } } => {
        const digestHex = Buffer.from(digest).toString('hex');
        if (!/^[0-9a-fA-F]{64}$/.test(digestHex)) {
          throw new Error('agent_signing_rejected: invalid_digest');
        }
        if (typeof transaction !== 'object' || transaction === null || Array.isArray(transaction)) {
          throw new Error('agent_signing_rejected: transaction_required');
        }
        const authorization = mintAgentSigningAuthorization(this.secret, walletId, digestHex, this.now() + AGENT_SIGNING_AUTH_TTL_MS, this.now());
        const signed = this.call({
          protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION,
          requestId: randomUUID(),
          operation: 'sign',
          walletId,
          digest: digestHex,
          transaction,
          authorization,
        }) as { signature: { 0: { 0: string } }; publicKeyHex: string };
        return signed.signature;
      },
    };
  }

  has(walletId: string): boolean {
    const result = this.call({
      protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION,
      requestId: randomUUID(),
      operation: 'has_key',
      walletId,
    }) as { has: boolean };
    return result.has;
  }

  remove(walletId: string): void {
    this.call({
      protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION,
      requestId: randomUUID(),
      operation: 'remove_key',
      walletId,
    });
  }

  /**
   * Begin a two-phase rotation: the service generates a fresh keypair and
   * stores it as PENDING; the old key keeps signing until
   * `confirmRotation()` promotes it. Never destroys the old key.
   */
  rotate(walletId: string): { publicKeyHex: string; previousPublicKeyHex: string; status: 'pending' } {
    const result = this.call({
      protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION,
      requestId: randomUUID(),
      operation: 'rotate_key',
      walletId,
    }) as { publicKeyHex: string; previousPublicKeyHex: string; status: 'pending' };
    return result;
  }

  /** Confirm a pending rotation: the pending key becomes the active key. */
  confirmRotation(walletId: string): { publicKeyHex: string; previousPublicKeyHex: string } {
    const result = this.call({
      protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION,
      requestId: randomUUID(),
      operation: 'confirm_rotation',
      walletId,
    }) as { publicKeyHex: string; previousPublicKeyHex: string };
    return result;
  }

  /** Cancel a pending rotation: the pending key is discarded, the old key keeps signing. */
  cancelRotation(walletId: string): { publicKeyHex: string } {
    const result = this.call({
      protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION,
      requestId: randomUUID(),
      operation: 'cancel_rotation',
      walletId,
    }) as { publicKeyHex: string };
    return result;
  }

  /** Pending-rotation state, derived from the durable key state. */
  rotationStatus(walletId: string): { status: 'none' | 'pending'; activePublicKeyHex: string | null; pendingPublicKeyHex: string | null } {
    const state = this.keyState(walletId);
    return {
      status: state.pendingPublicKeyHex ? 'pending' : 'none',
      activePublicKeyHex: state.publicKeyHex,
      pendingPublicKeyHex: state.pendingPublicKeyHex,
    };
  }

  /** Suspend signing for a wallet (off-chain, immediate, reversible). */
  suspend(walletId: string, reason?: string): void {
    this.call({
      protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION,
      requestId: randomUUID(),
      operation: 'suspend_key',
      walletId,
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  /** Resume a suspended wallet. Refuses a revoked wallet (terminal). */
  resume(walletId: string): void {
    this.call({
      protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION,
      requestId: randomUUID(),
      operation: 'resume_key',
      walletId,
    });
  }

  /**
   * Revoke a wallet's key at the signing boundary (off-chain, immediate,
   * terminal). The key file is kept (marked revoked) for audit.
   */
  revokeKey(walletId: string, reason?: string): void {
    this.call({
      protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION,
      requestId: randomUUID(),
      operation: 'revoke_key',
      walletId,
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  /** Durable custody state for a wallet. */
  keyState(walletId: string): KeyCustodyState {
    const result = this.call({
      protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION,
      requestId: randomUUID(),
      operation: 'get_key_state',
      walletId,
    }) as KeyCustodyState;
    return result;
  }

  /**
   * Record the on-chain revocation state. Integration point for the
   * credential-update path: call with `'confirmed'` ONLY after chain
   * evidence. This method performs no chain call.
   */
  recordOnChainRevocation(walletId: string, status: 'pending' | 'confirmed', evidence?: string): void {
    this.call({
      protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION,
      requestId: randomUUID(),
      operation: 'record_on_chain_revocation',
      walletId,
      onChainRevocation: status,
      ...(evidence !== undefined ? { evidence } : {}),
    });
  }

  /** Audit events for a wallet, most recent first. */
  events(walletId: string, limit = 100): Array<{ at: number; walletId: string; event: string; detail: string }> {
    const result = this.call({
      protocolVersion: AGENT_SIGNING_PROTOCOL_VERSION,
      requestId: randomUUID(),
      operation: 'get_key_events',
      walletId,
      limit,
    }) as { events: Array<{ at: number; walletId: string; event: string; detail: string }> };
    return result.events;
  }
}

/** Convenience factory for the integrator. */
export function createAgentSigningServiceClient(opts: AgentSigningServiceClientOptions): WalletKeyStore {
  return new AgentSigningServiceClient(opts);
}

// ─── launcher wiring (spawn / probe / reuse / stop) ─────────────────────────

/**
 * Options for `ensureAgentSigningService` — the pairing server launcher's
 * only way to obtain a key store. The launcher NEVER constructs a
 * file-backed or in-memory key store for the payment path: keys live in
 * the signing service child process, and the manager gets an
 * `AgentSigningServiceClient` over its Unix socket.
 */
export interface AgentSigningServiceWiringOptions {
  /** Unix socket path of the agent signing service. */
  socketPath: string;
  /** CAIP-2 network the service is bound to (Testnet). */
  network: string;
  /** UID the service accepts as a peer (SO_PEERCRED). Must be a positive integer; 0 is refused by design. */
  allowedUid: number;
  /** Directory holding the agent key files (0o700 dir, 0o600 files). */
  keyRoot: string;
  /** Shared HMAC secret for sign authorizations (64+ hex chars). Required — there is no fallback. */
  authorizationSecret: string;
  /** Max wait for the socket to appear and the probe to succeed after spawn (ms). Default 30_000. */
  startupTimeoutMs?: number;
  /** Timeout per probe IPC call (ms). Default 10_000. */
  probeTimeoutMs?: number;
  /** tsx CLI used to spawn the service child. Default: <repo>/node_modules/tsx/dist/cli.mjs. */
  tsxCli?: string;
  /** Service script. Default: <repo>/scripts/agent-signing-service.mts. */
  serviceScript?: string;
  /** Working directory for the child. Default: repo root. */
  cwd?: string;
  /** Max wait for the child to exit after SIGTERM (ms). Default 5_000. */
  stopTimeoutMs?: number;
}

export interface AgentSigningServiceHandle {
  client: AgentSigningServiceClient;
  /** The spawned child, or null when an already-running service was reused. */
  child: ChildProcess | null;
  socketPath: string;
  /** True when this call spawned the service; false when reusing a running one. */
  spawned: boolean;
  /** Stop the spawned child (no-op when reusing). Reaps the child. */
  stop(): Promise<void>;
}

/** Valid-format wallet id that never exists — the startup probe target. */
const PROBE_WALLET_ID = 'w_' + '0'.repeat(24);

function agentSigningRepoRoot(): string {
  // This file lives at <repo>/src/pairing/, so two levels up is the repo root.
  return fileURLToPath(new URL('../..', import.meta.url));
}

type ProbeOutcome = { status: 'ok' } | { status: 'refused'; message: string } | { status: 'unavailable'; message: string };

/**
 * Cheap liveness check: `has()` on a wallet id that never exists exercises
 * the socket, the SO_PEERCRED peer check, and the request/response round
 * trip without creating keys or signing. HMAC auth is NOT exercised here
 * (key operations need only the peer UID); a wrong secret fails closed on
 * the first sign with `agent_signing_rejected`.
 */
function probeSigningService(client: AgentSigningServiceClient): ProbeOutcome {
  try {
    client.has(PROBE_WALLET_ID);
    return { status: 'ok' };
  } catch (e) {
    const message = (e as Error).message;
    if (message.includes('signing_service_unavailable')) return { status: 'unavailable', message };
    return { status: 'refused', message };
  }
}

function socketFileExists(socketPath: string): 'absent' | 'socket' | 'not-a-socket' {
  let st: ReturnType<typeof statSync> | null = null;
  try {
    st = statSync(socketPath);
  } catch {
    return 'absent';
  }
  return st.isSocket() ? 'socket' : 'not-a-socket';
}

async function waitForSocketFile(socketPath: string, timeoutMs: number, child: ChildProcess): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (socketFileExists(socketPath) === 'socket') return true;
    if (child.exitCode !== null) return false;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    const t = setTimeout(resolve, timeoutMs);
    child.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
  });
}

async function stopSigningChild(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  await waitForExit(child, timeoutMs);
  if (child.exitCode !== null) return;
  try {
    child.kill('SIGKILL');
  } catch {
    /* already dead */
  }
  await waitForExit(child, 2000);
}

interface SpawnedService {
  child: ChildProcess;
  /** Last ~4 KiB of the child's stderr (service logs; never contains the secret). */
  stderrText: () => string;
}

function spawnSigningService(opts: AgentSigningServiceWiringOptions): SpawnedService {
  const root = agentSigningRepoRoot();
  const tsxCli = opts.tsxCli ?? join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const script = opts.serviceScript ?? join(root, 'scripts', 'agent-signing-service.mts');
  // The secret travels via the child's environment only — never argv, never
  // a log line. The service validates it before listening.
  const child = spawn(
    process.execPath,
    [tsxCli, script, opts.socketPath, opts.network, String(opts.allowedUid), opts.keyRoot],
    {
      cwd: opts.cwd ?? root,
      env: { ...process.env, AGENT_SIGNING_SECRET: opts.authorizationSecret },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let errBuf = '';
  child.stdout?.on('data', (c) => process.stdout.write(`agent-signing-service: ${c}`));
  child.stderr?.on('data', (c) => {
    errBuf = (errBuf + c.toString()).slice(-4096);
    process.stderr.write(`agent-signing-service: ${c}`);
  });
  return { child, stderrText: () => errBuf.trim() };
}

/**
 * Ensure an agent signing service is reachable on `socketPath`, spawning
 * one as a child process when needed, and return a client for it.
 *
 * - Secret missing/invalid → throws naming AGENT_SIGNING_SECRET. No
 *   fallback, no degraded mode, no in-process key store.
 * - `allowedUid` not a positive integer → throws. Uid 0 is refused by
 *   design (a root peer could read the key files directly).
 * - A socket already exists and answers the probe → the running service
 *   is reused (`spawned: false`, `child: null`); no second service.
 * - A socket exists but the probe is refused (wrong UID / wrong secret) →
 *   throws. A second service is NOT spawned: the service's `listen()`
 *   would unlink the existing socket and steal it.
 * - A stale socket (no listener) → unlinked, then a child is spawned.
 * - After spawn, the socket must appear and the probe must succeed within
 *   `startupTimeoutMs`, or the child is killed and startup throws.
 *
 * The caller owns the returned handle: call `handle.stop()` on shutdown
 * (a no-op when reusing). If this function throws after spawning, the
 * child has already been killed and reaped.
 */
export async function ensureAgentSigningService(
  opts: AgentSigningServiceWiringOptions,
): Promise<AgentSigningServiceHandle> {
  const secret = opts.authorizationSecret;
  if (typeof secret !== 'string' || !/^[0-9a-fA-F]{64,}$/.test(secret)) {
    throw new Error(
      'AGENT_SIGNING_SECRET is required (64+ hex chars) — set it in the environment; the pairing server refuses to start without the agent signing service',
    );
  }
  if (!Number.isInteger(opts.allowedUid) || opts.allowedUid <= 0) {
    throw new Error(
      `agent signing service: allowedUid must be a positive integer (got ${opts.allowedUid}) — the service refuses uid 0 by design; run the pairing server as a non-root user or set AGENTTRUST_SIGNING_ALLOWED_UID to the UID of the user running this process`,
    );
  }
  if (!opts.socketPath || !opts.network || !opts.keyRoot) {
    throw new Error('agent signing service: socketPath, network and keyRoot are required');
  }
  const startupTimeoutMs = opts.startupTimeoutMs ?? 30_000;
  const probeTimeoutMs = opts.probeTimeoutMs ?? 10_000;
  const stopTimeoutMs = opts.stopTimeoutMs ?? 5_000;
  const client = new AgentSigningServiceClient({
    socketPath: opts.socketPath,
    authorizationSecret: secret,
    timeoutMs: probeTimeoutMs,
  });

  const makeHandle = (child: ChildProcess | null, spawned: boolean): AgentSigningServiceHandle => ({
    client,
    child,
    socketPath: opts.socketPath,
    spawned,
    stop: async () => {
      if (child) await stopSigningChild(child, stopTimeoutMs);
    },
  });

  // 1. A socket file already exists: probe before spawning anything.
  const existing = socketFileExists(opts.socketPath);
  if (existing === 'not-a-socket') {
    throw new Error(
      `agent signing service: refusing to use ${opts.socketPath} — it exists and is not a socket; remove it or set AGENTTRUST_SIGNING_SOCKET to a free path`,
    );
  }
  if (existing === 'socket') {
    const probe = probeSigningService(client);
    if (probe.status === 'ok') return makeHandle(null, false);
    if (probe.status === 'refused') {
      throw new Error(
        `agent signing service: a service is already listening on ${opts.socketPath} but refuses this peer (${probe.message}) — refusing to spawn a second service or steal the socket; check AGENTTRUST_SIGNING_ALLOWED_UID and that the running service was started with the same AGENT_SIGNING_SECRET`,
      );
    }
    // Stale socket (no listener): unlink it and spawn below.
    try {
      unlinkSync(opts.socketPath);
    } catch {
      /* spawn below reports */
    }
  }

  // 2. Spawn the service as a child process.
  const { child, stderrText } = spawnSigningService(opts);
  const socketAppeared = await waitForSocketFile(opts.socketPath, startupTimeoutMs, child);
  if (!socketAppeared) {
    const err = stderrText();
    await stopSigningChild(child, stopTimeoutMs);
    if (child.exitCode !== null) {
      throw new Error(
        `agent signing service: child exited before the socket appeared (code ${child.exitCode})${err ? `: ${err}` : ''}`,
      );
    }
    throw new Error(
      `agent signing service: socket ${opts.socketPath} did not appear within ${startupTimeoutMs} ms${err ? ` (child stderr: ${err})` : ''}`,
    );
  }

  // 3. Probe until it answers or the startup budget is spent.
  const deadline = Date.now() + startupTimeoutMs;
  for (;;) {
    const probe = probeSigningService(client);
    if (probe.status === 'ok') return makeHandle(child, true);
    if (probe.status === 'refused') {
      await stopSigningChild(child, stopTimeoutMs);
      throw new Error(
        `agent signing service: spawned service at ${opts.socketPath} refuses this peer (${probe.message}) — check AGENTTRUST_SIGNING_ALLOWED_UID (got ${opts.allowedUid}) and that AGENT_SIGNING_SECRET matches the service's secret`,
      );
    }
    if (child.exitCode !== null) {
      const err = stderrText();
      throw new Error(
        `agent signing service: child exited early (code ${child.exitCode})${err ? `: ${err}` : ''}`,
      );
    }
    if (Date.now() >= deadline) {
      await stopSigningChild(child, stopTimeoutMs);
      throw new Error(
        `agent signing service: service at ${opts.socketPath} did not answer the probe within ${startupTimeoutMs} ms`,
      );
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}
