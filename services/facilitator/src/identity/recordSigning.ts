/**
 * HMAC record signing — Phase 3, D3 (HMAC-signed JSON records).
 *
 * Policy: `audit/trust-consistency/remediation-execution/phase-3/HMAC-KEY-MANAGEMENT.md`.
 * The facilitator holds one 256-bit key (64 lowercase hex chars) and signs
 * every identity verification record at write time; verify-on-load re-checks
 * the signature, the field shapes, and the role binding. A record whose
 * signature is missing, malformed, or mismatched is invalid — never VERIFIED.
 *
 * Signing scope (policy §2.1): exactly these fields, canonicalized with the
 * repo's deterministic serializer (`canonicalStringify`, sorted keys, no
 * whitespace). `challengeId` is EXCLUDED (transient — cleared on terminal
 * transition) and the signature itself is the output, not an input.
 * `signatureVersion` is 1; verify rejects any unknown version.
 *
 * Rotation grace (policy §3): sign with the current key only, verify with
 * the current key first and the previous key as fallback.
 *
 * Key identification: logs carry only the key id — the first 8 hex chars of
 * SHA-256(key) — never the key itself and never a usable prefix.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { canonicalStringify } from '../canonicalJson.js';
import type { OwnerVerificationRecord } from './verificationRecordStore.js';

/** The only signature version this code signs or accepts. */
export const RECORD_SIGNATURE_VERSION = 1;

/** 256 bits of randomness as 64 lowercase hex characters (policy §1.2). */
export const IDENTITY_HMAC_KEY_HEX_RE = /^[0-9a-f]{64}$/;

export function isValidIdentityHmacKeyHex(value: unknown): value is string {
  return typeof value === 'string' && IDENTITY_HMAC_KEY_HEX_RE.test(value);
}

/** Key id for logs: first 8 hex chars of SHA-256(key). Never the key itself. */
export function identityHmacKeyId(keyHex: string): string {
  return createHash('sha256').update(Buffer.from(keyHex, 'hex')).digest('hex').slice(0, 8);
}

/** Generate a fresh 256-bit key (hex). The caller owns where it is stored. */
export function generateIdentityHmacKeyHex(): string {
  return randomBytes(32).toString('hex');
}

/**
 * The signed payload: exactly the policy §2.1 field set. Optional fields
 * that are absent are omitted by canonicalization (never serialized as
 * null), so a record keeps the same signature across a re-sign that does
 * not change its fields.
 */
export function recordSigningPayload(
  record: OwnerVerificationRecord,
): Record<string, unknown> {
  return {
    signatureVersion: RECORD_SIGNATURE_VERSION,
    id: record.id,
    account: record.account,
    agentTokenId: record.agentTokenId,
    role: record.role,
    method: record.method,
    status: record.status,
    statement: record.statement,
    challengeHash: record.challengeHash,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    verifiedAt: record.verifiedAt,
    verificationExpiresAt: record.verificationExpiresAt,
    verifier: record.verifier,
    reasonCode: record.reasonCode,
  };
}

export interface RecordSigner {
  /** Key id of the CURRENT key (policy §3.4). Safe to log. */
  readonly keyId: string;
  /** HMAC-SHA-256 (hex) of the canonical payload, under the current key. */
  sign(record: OwnerVerificationRecord): string;
  /** Verify under the current key, then the previous key during rotation grace. */
  verify(record: OwnerVerificationRecord): { ok: true } | { ok: false; reason: string };
}

function hmacHex(keyHex: string, payload: string): string {
  return createHmac('sha256', Buffer.from(keyHex, 'hex')).update(payload, 'utf8').digest('hex');
}

function hmacMatches(keyHex: string, payload: string, signatureHex: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(signatureHex)) return false;
  const expected = Buffer.from(hmacHex(keyHex, payload), 'hex');
  const got = Buffer.from(signatureHex.toLowerCase(), 'hex');
  if (expected.length !== got.length) return false;
  return timingSafeEqual(expected, got);
}

/**
 * Build a signer from a current key and an optional previous (rotation
 * grace) key. Both values must already be validated 64-hex; anything else
 * throws — a short, weak, or non-random key is never silently accepted.
 */
export function createRecordSigner(
  keyHex: string,
  previousKeyHex?: string | null,
): RecordSigner {
  if (!isValidIdentityHmacKeyHex(keyHex)) {
    throw new Error('identity HMAC key must be exactly 64 lowercase hex characters (256 bits)');
  }
  if (previousKeyHex !== undefined && previousKeyHex !== null && !isValidIdentityHmacKeyHex(previousKeyHex)) {
    throw new Error('previous identity HMAC key must be exactly 64 lowercase hex characters (256 bits)');
  }
  const previous = previousKeyHex ?? null;
  return {
    keyId: identityHmacKeyId(keyHex),
    sign(record: OwnerVerificationRecord): string {
      return hmacHex(keyHex, canonicalStringify(recordSigningPayload(record)));
    },
    verify(record: OwnerVerificationRecord): { ok: true } | { ok: false; reason: string } {
      if (record.signatureVersion !== RECORD_SIGNATURE_VERSION) {
        return { ok: false, reason: 'unknown_signature_version' };
      }
      if (typeof record.signature !== 'string' || record.signature.length === 0) {
        return { ok: false, reason: 'missing_signature' };
      }
      const payload = canonicalStringify(recordSigningPayload(record));
      if (hmacMatches(keyHex, payload, record.signature)) return { ok: true };
      if (previous !== null && hmacMatches(previous, payload, record.signature)) {
        return { ok: true };
      }
      return { ok: false, reason: 'signature_mismatch' };
    },
  };
}

/**
 * Ephemeral signer for `:memory:` stores (tests, ephemeral runs): records
 * in that mode do not survive restart and are never cited as evidence, so
 * a per-boot random key is the documented exception (policy §6.1). Never
 * use for a durable deployment — the fail-closed startup check in
 * `server.ts` refuses a durable store without a configured key.
 */
export function createEphemeralRecordSigner(): RecordSigner {
  return createRecordSigner(generateIdentityHmacKeyHex());
}
