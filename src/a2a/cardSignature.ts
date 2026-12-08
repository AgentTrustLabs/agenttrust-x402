/**
 * Signed Agent Cards (JWS JSON Serialization, EdDSA / Ed25519).
 *
 * A signature proves the card was produced by the holder of a key. It does
 * NOT prove ownership, registry status, or trust: those are separate stages
 * (see identityVerification.ts).
 *
 * Design rules:
 *   - Canonical JSON is deterministic (sorted keys, no undefined, no
 *     non-finite numbers), so a card hashes identically on both sides.
 *   - The signed payload commits to the CARD HASH (the card without its
 *     `signatures` member), the issuer agent id, the network, and expiry.
 *     Changing any card field breaks the signature.
 *   - The key is NEVER taken from the card. The verifier resolves keys from
 *     an authoritative source (registry / pairing store / pinned key set)
 *     by (kid, agentId); the `kid` is only a lookup hint, never a trust claim.
 *   - Only EdDSA is accepted. Anything else is refused, never downgraded.
 *   - Multiple signatures support key rotation: any signature whose key
 *     resolves and is not revoked may validate, and the used kid is reported.
 */
import { createHash, sign as cryptoSign, verify as cryptoVerify, type KeyObject } from 'node:crypto';

export const CARD_SIGNATURE_ALG = 'EdDSA';
const B64URL = /^[A-Za-z0-9_-]+$/;

export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('canonicalJson: non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map((v) => canonicalJson(v)).join(',') + ']';
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
  }
  throw new Error('canonicalJson: unsupported ' + typeof value);
}

/** Card content hash: the card WITHOUT its `signatures` member, canonicalized. */
export function cardContentHash(card: Record<string, unknown>): string {
  const { signatures: _ignored, ...rest } = card;
  return createHash('sha256').update(canonicalJson(rest)).digest('hex');
}

/** Explicit key identifier: sha256 of the SPKI DER, first 16 hex chars. */
export function keyIdForPublicKey(publicKey: KeyObject): string {
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return 'ed25519:' + createHash('sha256').update(der).digest('hex').slice(0, 16);
}

export interface CardSignatureEntry {
  protected: string;
  payload: string;
  signature: string;
}

export interface SignCardOptions {
  agentId: string;
  network: string;
  keyId: string;
  privateKey: KeyObject;
  issuedAt: number;
  expiresAt: number;
}

export interface SignedCardPayload {
  agentId: string;
  network: string;
  cardHash: string;
  iat: number;
  exp: number;
}

const b64url = (data: Buffer | string): string =>
  Buffer.from(data).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function fromB64url(s: string): Buffer {
  if (!B64URL.test(s)) throw new Error('malformed base64url');
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

/** Sign a card and return a copy with the signature entry appended. */
export function signAgentCard(
  card: Record<string, unknown>,
  opts: SignCardOptions,
): { card: Record<string, unknown>; payload: SignedCardPayload; entry: CardSignatureEntry } {
  const payload: SignedCardPayload = {
    agentId: opts.agentId,
    network: opts.network,
    cardHash: cardContentHash(card),
    iat: opts.issuedAt,
    exp: opts.expiresAt,
  };
  const header = { alg: CARD_SIGNATURE_ALG, kid: opts.keyId, typ: 'JOSE', cty: 'agenttrust-card+json' };
  const protectedB64 = b64url(canonicalJson(header));
  const payloadB64 = b64url(canonicalJson(payload));
  const signature = cryptoSign(null, Buffer.from(`${protectedB64}.${payloadB64}`), opts.privateKey);
  const entry: CardSignatureEntry = { protected: protectedB64, payload: payloadB64, signature: b64url(signature) };
  const existing = Array.isArray(card['signatures']) ? (card['signatures'] as CardSignatureEntry[]) : [];
  return { card: { ...card, signatures: [...existing, entry] }, payload, entry };
}

export type KeyResolution =
  | { ok: true; publicKey: KeyObject; revoked?: boolean }
  | { ok: false; reason: 'key_not_found' };

export interface VerifyCardOptions {
  /** Agent id the verifier EXPECTS (from the URL/registry), never from the card. */
  expectedAgentId: string;
  network: string;
  /** Authoritative key lookup. The card's own key material is never consulted. */
  resolveKey: (kid: string, agentId: string) => KeyResolution;
  nowSeconds: number;
}

export interface CardSignatureResult {
  ok: boolean;
  /** Which kid validated (rotation aware), when ok. */
  keyId: string | null;
  payload: SignedCardPayload | null;
  reason: string | null;
  attempts: Array<{ keyId: string | null; reason: string }>;
}

const PAYLOAD_KEYS = new Set(['agentId', 'network', 'cardHash', 'iat', 'exp']);

/**
 * Verify card signatures. Returns the first valid, non-revoked signature
 * (rotation aware). A cryptographically valid signature whose issuer is not
 * the expected agent is reported as identity_mismatch, never as valid.
 */
export function verifyAgentCardSignature(card: Record<string, unknown>, opts: VerifyCardOptions): CardSignatureResult {
  const entries = card['signatures'];
  const attempts: Array<{ keyId: string | null; reason: string }> = [];
  if (!Array.isArray(entries) || entries.length === 0) {
    return { ok: false, keyId: null, payload: null, reason: 'signature_missing', attempts };
  }
  const cardHash = cardContentHash(card);
  for (const raw of entries) {
    let kid: string | null = null;
    try {
      if (!raw || typeof raw !== 'object') throw new Error('malformed_signature');
      const entry = raw as Record<string, unknown>;
      if (typeof entry['protected'] !== 'string' || typeof entry['payload'] !== 'string' || typeof entry['signature'] !== 'string') {
        throw new Error('malformed_signature');
      }
      const header = JSON.parse(fromB64url(entry['protected']).toString('utf8')) as Record<string, unknown>;
      if (typeof header['kid'] === 'string') kid = header['kid'];
      if (header['alg'] !== CARD_SIGNATURE_ALG) throw new Error('unsupported_algorithm');
      if (typeof header['kid'] !== 'string' || header['kid'] === '') throw new Error('kid_missing');
      const payloadRaw = JSON.parse(fromB64url(entry['payload']).toString('utf8')) as Record<string, unknown>;
      for (const k of Object.keys(payloadRaw)) if (!PAYLOAD_KEYS.has(k)) throw new Error('malformed_payload');
      const payload = payloadRaw as unknown as SignedCardPayload;
      if (typeof payload.agentId !== 'string' || typeof payload.network !== 'string' || typeof payload.cardHash !== 'string'
        || !Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp)) {
        throw new Error('malformed_payload');
      }
      if (payload.agentId !== opts.expectedAgentId) throw new Error('identity_mismatch');
      if (payload.network !== opts.network) throw new Error('network_mismatch');
      if (payload.cardHash !== cardHash) throw new Error('card_hash_mismatch');
      if (opts.nowSeconds > payload.exp) throw new Error('signature_expired');
      if (opts.nowSeconds < payload.iat - 300) throw new Error('signature_not_yet_valid');
      const resolved = opts.resolveKey(header['kid'] as string, opts.expectedAgentId);
      if (!resolved.ok) throw new Error(resolved.reason);
      if (resolved.revoked) throw new Error('key_revoked');
      const signingInput = `${entry['protected']}.${entry['payload']}`;
      const valid = cryptoVerify(null, Buffer.from(signingInput), resolved.publicKey, fromB64url(entry['signature']));
      if (!valid) throw new Error('invalid_signature');
      return { ok: true, keyId: header['kid'] as string, payload, reason: null, attempts };
    } catch (e) {
      attempts.push({ keyId: kid, reason: (e as Error).message });
    }
  }
  // Prefer the most informative first-attempt reason (stable for evidence).
  const reason = attempts[0]?.reason ?? 'invalid_signature';
  return { ok: false, keyId: null, payload: null, reason, attempts };
}
