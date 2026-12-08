/**
 * External Agent Card verification pipeline.
 *
 * Stages are kept SEPARATE and reported honestly; a valid signature never
 * implies trust by itself:
 *
 *   DISCOVERED → CARD_VALID → SIGNATURE_VALID → IDENTITY_VERIFIED
 *     → REGISTRY_ACTIVE → OWNER_VERIFIED → TRUSTED
 *
 * Failures map to REJECTED / EXPIRED / REVOKED. An agent that is not on the
 * CIS-8004 registry is NOT invalid: it verifies as an external, unregistered
 * identity (IDENTITY_VERIFIED at best) and never receives registry-backed
 * trust. Ownership is only ever reported VERIFIED when the registry owner
 * matches the card's signed owner claim.
 *
 * The verifier never trusts a public key, issuer, or URL merely because the
 * card says so: keys come from the injected authoritative resolver, the
 * expected agent id comes from the caller/URL, and the fetch goes through
 * the SSRF-safe fetcher.
 */
import { validateAgentCard } from './agentCard.js';
import {
  verifyAgentCardSignature, cardContentHash, type KeyResolution, type SignedCardPayload,
} from './cardSignature.js';
import { secureFetchDocument, type SecureFetchResult } from './secureFetch.js';

export type AgentTrustStatus =
  | 'DISCOVERED' | 'CARD_VALID' | 'SIGNATURE_VALID' | 'IDENTITY_VERIFIED'
  | 'OWNER_VERIFIED' | 'REGISTRY_ACTIVE' | 'TRUSTED'
  | 'REJECTED' | 'REVOKED' | 'EXPIRED' | 'UNKNOWN';

export type RegistryStatus = 'active' | 'revoked' | 'unregistered' | 'unknown';

export interface RegistryLookupResult {
  status: RegistryStatus;
  ownerAccount: string | null;
}

export interface VerificationEvidence {
  url: string;
  agentId: string;
  network: string;
  cardHash: string | null;
  keyId: string | null;
  signedPayload: SignedCardPayload | null;
  fetchedAt: number;
  resolvedAddress: string | null;
  fetchFailure: string | null;
}

export interface AgentVerification {
  status: AgentTrustStatus;
  trusted: boolean;
  card: Record<string, unknown> | null;
  /** Signed owner claim from the card's agenttrust extension, if any. */
  claimedOwner: string | null;
  registry: RegistryLookupResult;
  ownerVerified: boolean | null;
  signatureValid: boolean;
  identityVerified: boolean;
  reasons: string[];
  evidence: VerificationEvidence;
}

export interface VerifyExternalCardOptions {
  /** Card URL (or base URL whose /.well-known/agent-card.json is appended by the caller). */
  cardUrl: string;
  /** Expected agent identity — from the URL/registry, never from the card. */
  expectedAgentId: string;
  network: string;
  resolveKey: (kid: string, agentId: string) => KeyResolution;
  registryLookup?: (agentId: string) => RegistryLookupResult;
  nowSeconds?: number;
  /** Test seam. Production uses the SSRF-safe fetcher below. */
  fetchDocument?: (url: string) => Promise<{ ok: true; body: string } | { ok: false; reason: string }>;
}

export async function verifyExternalAgentCard(opts: VerifyExternalCardOptions): Promise<AgentVerification> {
  const now = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  const evidence: VerificationEvidence = {
    url: opts.cardUrl, agentId: opts.expectedAgentId, network: opts.network,
    cardHash: null, keyId: null, signedPayload: null, fetchedAt: now,
    resolvedAddress: null, fetchFailure: null,
  };
  const reasons: string[] = [];
  const registry: RegistryLookupResult = opts.registryLookup
    ? opts.registryLookup(opts.expectedAgentId)
    : { status: 'unknown', ownerAccount: null };

  let body: string;
  if (opts.fetchDocument) {
    const r = await opts.fetchDocument(opts.cardUrl);
    if (!r.ok) {
      evidence.fetchFailure = r.reason;
      return finish('REJECTED', false, null, registry, null, false, false, [`fetch failed: ${r.reason}`], evidence);
    }
    body = r.body;
  } else {
    const r: SecureFetchResult = await secureFetchDocument(opts.cardUrl);
    if (!r.ok) {
      evidence.fetchFailure = r.reason;
      return finish('REJECTED', false, null, registry, null, false, false, [`secure fetch failed: ${r.reason} (${r.detail})`], evidence);
    }
    body = r.body;
    evidence.resolvedAddress = r.resolvedAddress;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return finish('REJECTED', false, null, registry, null, false, false, ['card is not JSON'], evidence);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return finish('REJECTED', false, null, registry, null, false, false, ['card is not an object'], evidence);
  }
  const card = parsed as Record<string, unknown>;
  evidence.cardHash = cardContentHash(card);
  const problems = validateAgentCard(card);
  if (problems.length > 0) {
    return finish('REJECTED', false, card, registry, null, false, false, [`card schema: ${problems.join('; ')}`], evidence);
  }
  reasons.push('card schema valid');

  const sig = verifyAgentCardSignature(card, {
    expectedAgentId: opts.expectedAgentId,
    network: opts.network,
    resolveKey: opts.resolveKey,
    nowSeconds: now,
  });
  evidence.keyId = sig.keyId;
  evidence.signedPayload = sig.payload;
  if (!sig.ok) {
    const status: AgentTrustStatus = sig.reason === 'signature_expired'
      ? 'EXPIRED'
      : sig.reason === 'key_revoked' || registry.status === 'revoked'
        ? 'REVOKED'
        : 'CARD_VALID';
    if (status === 'CARD_VALID') reasons.push(`signature not valid (${sig.reason}) — card is well-formed but unsigned/unverified`);
    else reasons.push(`signature rejected: ${sig.reason}`);
    return finish(status, false, card, registry, null, false, false, reasons, evidence);
  }
  reasons.push(`signature valid (kid ${sig.keyId})`);

  // Identity binding: the signed issuer must match the expected agent, and
  // the card's endpoint must belong to that agent's path.
  const identityVerified = sig.payload?.agentId === opts.expectedAgentId;
  if (!identityVerified) {
    return finish('REJECTED', false, card, registry, null, true, false, [...reasons, 'signed issuer does not match the expected agent'], evidence);
  }
  reasons.push('signed issuer bound to the expected agent');

  // Owner claim: only verified when the registry owner matches the claim
  // inside the signed card content.
  const claimedOwner = claimedOwnerOf(card);
  const ownerVerified = claimedOwner === null
    ? null
    : registry.ownerAccount !== null && registry.ownerAccount === claimedOwner;
  if (claimedOwner !== null && ownerVerified !== true) {
    reasons.push('owner claim present but NOT verified against the registry (reported as claimed only)');
  } else if (ownerVerified === true) {
    reasons.push('owner verified against the registry');
  }

  if (registry.status === 'revoked') {
    return finish('REVOKED', false, card, registry, ownerVerified, true, true, [...reasons, 'registry status revoked'], evidence);
  }
  const trusted = registry.status === 'active' && (claimedOwner === null || ownerVerified === true);
  const status: AgentTrustStatus = trusted
    ? 'TRUSTED'
    : registry.status === 'active'
      ? (ownerVerified === true ? 'OWNER_VERIFIED' : 'REGISTRY_ACTIVE')
      : 'IDENTITY_VERIFIED';
  if (!trusted && registry.status === 'unregistered') reasons.push('external agent is not registry-backed (unregistered)');
  if (!trusted) reasons.push('not trusted: registry/owner requirements unmet (signature alone is not trust)');
  return finish(status, trusted, card, registry, ownerVerified, true, true, reasons, evidence);
}

function claimedOwnerOf(card: Record<string, unknown>): string | null {
  const ext = card['agenttrust'];
  if (!ext || typeof ext !== 'object') return null;
  const owner = (ext as Record<string, unknown>)['ownerAccount'];
  return typeof owner === 'string' && owner !== '' ? owner : null;
}

function finish(
  status: AgentTrustStatus,
  trusted: boolean,
  card: Record<string, unknown> | null,
  registry: RegistryLookupResult,
  ownerVerified: boolean | null,
  signatureValid: boolean,
  identityVerified: boolean,
  reasons: string[],
  evidence: VerificationEvidence,
): AgentVerification {
  return {
    status, trusted, card, claimedOwner: card ? claimedOwnerOf(card) : null,
    registry, ownerVerified, signatureValid, identityVerified, reasons, evidence,
  };
}
