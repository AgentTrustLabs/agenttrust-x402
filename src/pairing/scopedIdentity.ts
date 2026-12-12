/**
 * Interoperable identity for external agents: key registry, challenge-based
 * pairing, and scoped credentials.
 *
 * Identity model (kept separate, never collapsed):
 *   registry identity   the CIS-8004 token (agentId) and its owner
 *   card identity       the signed Agent Card document
 *   owner identity      the Concordium account authorized over the agent
 *   runtime identity    the process credential (runtimeRegistry)
 *   pairing identity    the two agents' mutually signed relationship
 *   agent wallet        the operational wallet AgentTrust manages
 *   external wallet     a wallet the other side controls (BYO)
 *
 * Security rules enforced here:
 *   - Every challenge and credential secret is stored HASHED (sha256) and
 *     compared in constant time; the plaintext is returned once, to the
 *     caller that created it.
 *   - Challenges are single-use, expire, and are bound to
 *     (initiator, recipient, network): a challenge cannot be replayed, moved
 *     to another agent, or used after expiry.
 *   - A pairing is only created when BOTH sides prove key possession:
 *     the initiator signs the challenge, and the recipient countersigns the
 *     same challenge with its own key.
 *   - "already paired" is never proof of a live session: pairings carry
 *     their own status/revocation, and credentials carry expiry/uses.
 *   - Credentials are audience-scoped, action-scoped, resource-scoped and
 *     single-pairing-bound; a wildcard action/resource is refused.
 *   - Unpair revokes the pairing AND all of its credentials in one
 *     transaction; a revoked pairing can neither be resumed nor mint
 *     credentials.
 */
import { createHash, randomBytes, timingSafeEqual, sign as cryptoSign, verify as cryptoVerify, createPublicKey, type KeyObject } from 'node:crypto';

export const CHALLENGE_TTL_SECONDS = 300;
export const DEFAULT_CREDENTIAL_TTL_SECONDS = 900;

export interface AgentKeyRecord {
  agentId: string;
  kid: string;
  publicKeyPem: string;
  status: 'active' | 'revoked';
  createdAt: number;
  revokedAt: number | null;
}

export interface PairingChallengeRecord {
  challengeId: string;
  initiatorId: string;
  recipientId: string;
  network: string;
  nonceHash: string;
  status: 'pending' | 'consumed' | 'expired';
  createdAt: number;
  expiresAt: number;
}

export interface ExternalPairingRecord {
  pairingId: string;
  initiatorId: string;
  recipientId: string;
  network: string;
  status: 'active' | 'revoked';
  kidInitiator: string;
  kidRecipient: string;
  createdAt: number;
  revokedAt: number | null;
}

export interface ScopedCredentialRecord {
  credentialId: string;
  pairingId: string;
  issuerId: string;
  subjectId: string;
  audienceId: string;
  network: string;
  actions: string[];
  resources: string[];
  secretHash: string;
  maxUses: number;
  uses: number;
  status: 'active' | 'revoked';
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

export interface IdentityBackend {
  close?(): void;
  transact<T>(fn: () => T): T;
  putKey(k: AgentKeyRecord): void;
  getKey(agentId: string, kid: string): AgentKeyRecord | null;
  listKeys(agentId: string): AgentKeyRecord[];
  putChallenge(c: PairingChallengeRecord): void;
  getChallenge(challengeId: string): PairingChallengeRecord | null;
  putPairing(p: ExternalPairingRecord): void;
  getPairing(pairingId: string): ExternalPairingRecord | null;
  findPairing(initiatorId: string, recipientId: string, network: string): ExternalPairingRecord | null;
  listPairingsFor(agentId: string): ExternalPairingRecord[];
  putCredential(c: ScopedCredentialRecord): void;
  getCredential(credentialId: string): ScopedCredentialRecord | null;
  listCredentials(pairingId: string): ScopedCredentialRecord[];
}

export class InMemoryIdentityBackend implements IdentityBackend {
  private readonly keys = new Map<string, AgentKeyRecord>();
  private readonly challenges = new Map<string, PairingChallengeRecord>();
  private readonly pairings = new Map<string, ExternalPairingRecord>();
  private readonly credentials = new Map<string, ScopedCredentialRecord>();
  transact<T>(fn: () => T): T { return fn(); }
  putKey(k: AgentKeyRecord): void { this.keys.set(`${k.agentId}:${k.kid}`, { ...k }); }
  getKey(agentId: string, kid: string): AgentKeyRecord | null {
    const r = this.keys.get(`${agentId}:${kid}`);
    return r ? { ...r } : null;
  }
  listKeys(agentId: string): AgentKeyRecord[] {
    return [...this.keys.values()].filter((k) => k.agentId === agentId).map((k) => ({ ...k }));
  }
  putChallenge(c: PairingChallengeRecord): void { this.challenges.set(c.challengeId, { ...c }); }
  getChallenge(challengeId: string): PairingChallengeRecord | null {
    const r = this.challenges.get(challengeId);
    return r ? { ...r } : null;
  }
  putPairing(p: ExternalPairingRecord): void { this.pairings.set(p.pairingId, { ...p }); }
  getPairing(pairingId: string): ExternalPairingRecord | null {
    const r = this.pairings.get(pairingId);
    return r ? { ...r } : null;
  }
  findPairing(initiatorId: string, recipientId: string, network: string): ExternalPairingRecord | null {
    for (const p of this.pairings.values()) {
      if (p.initiatorId === initiatorId && p.recipientId === recipientId && p.network === network) return { ...p };
    }
    return null;
  }
  listPairingsFor(agentId: string): ExternalPairingRecord[] {
    return [...this.pairings.values()].filter((p) => p.initiatorId === agentId || p.recipientId === agentId).map((p) => ({ ...p }));
  }
  putCredential(c: ScopedCredentialRecord): void { this.credentials.set(c.credentialId, { ...c }); }
  getCredential(credentialId: string): ScopedCredentialRecord | null {
    const r = this.credentials.get(credentialId);
    return r ? { ...r } : null;
  }
  listCredentials(pairingId: string): ScopedCredentialRecord[] {
    return [...this.credentials.values()].filter((c) => c.pairingId === pairingId).map((c) => ({ ...c }));
  }
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

function hashEquals(storedHash: string, candidate: string): boolean {
  const a = Buffer.from(storedHash, 'hex');
  const b = Buffer.from(sha256(candidate), 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The exact bytes both sides sign for a challenge: unambiguous and bound. */
export function challengeSigningMessage(c: Pick<PairingChallengeRecord, 'challengeId' | 'initiatorId' | 'recipientId' | 'network' | 'expiresAt'>, nonce: string): string {
  return [
    'agenttrust-pairing/v1',
    `challenge:${c.challengeId}`,
    `initiator:${c.initiatorId}`,
    `recipient:${c.recipientId}`,
    `network:${c.network}`,
    `expires:${c.expiresAt}`,
    `nonce:${nonce}`,
  ].join('\n');
}

export interface KeyRegistration {
  agentId: string;
  kid: string;
  publicKeyPem: string;
}

export interface PairingRequest {
  initiatorId: string;
  recipientId: string;
  network: string;
  kidInitiator: string;
  kidRecipient: string;
  initiatorSignature: string;  // base64 over the challenge message
  /** The recipient countersigns the SAME message with its own key. */
  recipientSignature: string;
  nonce: string;
}

export interface PairingOutcome {
  ok: boolean;
  reason?: string;
  pairingId?: string;
  alreadyPaired?: boolean;
}

export interface CredentialIssueOptions {
  pairingId: string;
  issuerId: string;
  subjectId: string;
  audienceId: string;
  network: string;
  actions: string[];
  resources: string[];
  ttlSeconds?: number;
  maxUses?: number;
}

export interface CredentialUseRequest {
  credentialId: string;
  secret: string;
  audienceId: string;
  action: string;
  resource: string;
  network: string;
}

export interface ScopedIdentityManagerOptions {
  backend: IdentityBackend;
  now?: () => number;
  random?: (n: number) => Buffer;
}

const ACTION = /^[a-z][a-z0-9_.-]{2,63}$/;
const RESOURCE = /^[a-z0-9][a-z0-9_.:*/-]{0,127}$/;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export class ScopedIdentityManager {
  private readonly now: () => number;
  private readonly random: (n: number) => Buffer;

  constructor(private readonly opts: ScopedIdentityManagerOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.random = opts.random ?? ((n) => randomBytes(n));
  }

  private nowSec(): number { return Math.floor(this.now() / 1000); }

  close(): void { this.opts.backend.close?.(); }

  // ── keys ───────────────────────────────────────────────────────────────

  registerKey(k: KeyRegistration): { ok: boolean; reason?: string } {
    if (!ID.test(k.agentId) || !/^[a-zA-Z0-9][a-zA-Z0-9_:.-]{0,79}$/.test(k.kid)) return { ok: false, reason: 'invalid_key_id' };
    let publicKey: KeyObject;
    try { publicKey = createPublicKey(k.publicKeyPem); } catch { return { ok: false, reason: 'invalid_public_key' }; }
    if (publicKey.asymmetricKeyType !== 'ed25519') return { ok: false, reason: 'unsupported_key_type' };
    if (this.opts.backend.getKey(k.agentId, k.kid)) return { ok: false, reason: 'key_exists' };
    this.opts.backend.putKey({
      agentId: k.agentId, kid: k.kid, publicKeyPem: k.publicKeyPem,
      status: 'active', createdAt: this.nowSec(), revokedAt: null,
    });
    return { ok: true };
  }

  revokeKey(agentId: string, kid: string): boolean {
    const k = this.opts.backend.getKey(agentId, kid);
    if (!k || k.status === 'revoked') return false;
    this.opts.backend.putKey({ ...k, status: 'revoked', revokedAt: this.nowSec() });
    return true;
  }

  /** Authoritative key resolution for card verification: revoked keys stay resolvable but flagged. */
  resolveKey(agentId: string, kid: string): { ok: true; publicKey: KeyObject; revoked: boolean } | { ok: false; reason: 'key_not_found' } {
    const k = this.opts.backend.getKey(agentId, kid);
    if (!k) return { ok: false, reason: 'key_not_found' };
    return { ok: true, publicKey: createPublicKey(k.publicKeyPem), revoked: k.status === 'revoked' };
  }

  listKeys(agentId: string): AgentKeyRecord[] {
    return this.opts.backend.listKeys(agentId);
  }

  listPairingsFor(agentId: string): ExternalPairingRecord[] {
    return this.opts.backend.listPairingsFor(agentId);
  }

  listCredentials(pairingId: string): ScopedCredentialRecord[] {
    return this.opts.backend.listCredentials(pairingId);
  }

  // ── pairing ────────────────────────────────────────────────────────────

  /** Initiate: creates a single-use, expiring challenge; the nonce is returned once. */
  initiatePairing(args: { initiatorId: string; recipientId: string; network: string }): { ok: boolean; reason?: string; challengeId?: string; nonce?: string; expiresAt?: number } {
    if (!ID.test(args.initiatorId) || !ID.test(args.recipientId)) return { ok: false, reason: 'invalid_agent_id' };
    if (args.initiatorId === args.recipientId) return { ok: false, reason: 'self_pairing' };
    if (typeof args.network !== 'string' || args.network === '') return { ok: false, reason: 'invalid_network' };
    const nonce = this.random(32).toString('hex');
    const now = this.nowSec();
    const challenge: PairingChallengeRecord = {
      challengeId: 'pc_' + this.random(12).toString('hex'),
      initiatorId: args.initiatorId, recipientId: args.recipientId, network: args.network,
      nonceHash: sha256(nonce), status: 'pending', createdAt: now, expiresAt: now + CHALLENGE_TTL_SECONDS,
    };
    this.opts.backend.putChallenge(challenge);
    return { ok: true, challengeId: challenge.challengeId, nonce, expiresAt: challenge.expiresAt };
  }

  /**
   * Complete: both sides must sign the SAME challenge message. The challenge
   * is consumed atomically (single use), and a duplicate request for an
   * already-active pairing is idempotent (returns the existing pairing).
   */
  completePairing(challengeId: string, req: PairingRequest): PairingOutcome {
    return this.opts.backend.transact(() => {
      const challenge = this.opts.backend.getChallenge(challengeId);
      if (!challenge) return { ok: false, reason: 'challenge_not_found' };
      if (challenge.initiatorId !== req.initiatorId || challenge.recipientId !== req.recipientId || challenge.network !== req.network) {
        return { ok: false, reason: 'challenge_mismatch' };
      }
      // The nonce is checked before ANY shortcut: a redelivery must present
      // the original nonce, and a wrong nonce is never rewarded with the
      // already-paired response.
      if (!hashEquals(challenge.nonceHash, req.nonce)) return { ok: false, reason: 'challenge_nonce_mismatch' };
      const existing = this.opts.backend.findPairing(req.initiatorId, req.recipientId, req.network);
      if (existing && existing.status === 'active') return { ok: true, pairingId: existing.pairingId, alreadyPaired: true };
      if (existing && existing.status === 'revoked') return { ok: false, reason: 'pairing_revoked' };
      if (challenge.status === 'consumed') return { ok: false, reason: 'challenge_replayed' };
      if (challenge.status === 'expired' || this.nowSec() > challenge.expiresAt) {
        this.opts.backend.putChallenge({ ...challenge, status: 'expired' });
        return { ok: false, reason: 'challenge_expired' };
      }
      const message = challengeSigningMessage(challenge, req.nonce);
      const initiatorKey = this.opts.backend.getKey(req.initiatorId, req.kidInitiator);
      const recipientKey = this.opts.backend.getKey(req.recipientId, req.kidRecipient);
      if (!initiatorKey || initiatorKey.status !== 'active') return { ok: false, reason: 'initiator_key_unavailable' };
      if (!recipientKey || recipientKey.status !== 'active') return { ok: false, reason: 'recipient_key_unavailable' };
      // Both signatures are over the SAME message: a signature by the wrong key
      // (or the wrong agent) simply fails verification.
      const sig = Buffer.from(req.initiatorSignature, 'base64');
      const initiatorOk = cryptoVerify(null, Buffer.from(message), createPublicKey(initiatorKey.publicKeyPem), sig);
      if (!initiatorOk) return { ok: false, reason: 'initiator_signature_invalid' };
      const recipientOk = cryptoVerify(null, Buffer.from(message), createPublicKey(recipientKey.publicKeyPem), Buffer.from(req.recipientSignature, 'base64'));
      if (!recipientOk) return { ok: false, reason: 'recipient_signature_invalid' };
      const pairingId = 'xp_' + this.random(12).toString('hex');
      this.opts.backend.putChallenge({ ...challenge, status: 'consumed' });
      this.opts.backend.putPairing({
        pairingId, initiatorId: req.initiatorId, recipientId: req.recipientId, network: req.network,
        status: 'active', kidInitiator: req.kidInitiator, kidRecipient: req.kidRecipient,
        createdAt: this.nowSec(), revokedAt: null,
      });
      return { ok: true, pairingId };
    });
  }

  /** Unpair: revokes the pairing AND every credential it issued, atomically. */
  unpair(pairingId: string): { ok: boolean; reason?: string; revokedCredentials?: number } {
    return this.opts.backend.transact(() => {
      const pairing = this.opts.backend.getPairing(pairingId);
      if (!pairing) return { ok: false, reason: 'pairing_not_found' };
      if (pairing.status === 'revoked') return { ok: true, revokedCredentials: 0 };
      const now = this.nowSec();
      this.opts.backend.putPairing({ ...pairing, status: 'revoked', revokedAt: now });
      let revoked = 0;
      for (const cred of this.opts.backend.listCredentials(pairingId)) {
        if (cred.status === 'active') {
          this.opts.backend.putCredential({ ...cred, status: 'revoked', revokedAt: now });
          revoked++;
        }
      }
      return { ok: true, revokedCredentials: revoked };
    });
  }

  // ── scoped credentials ─────────────────────────────────────────────────

  /**
   * Issue a scoped credential. The secret is returned ONCE; only its hash is
   * stored. Wildcards are refused: every action and resource is explicit.
   */
  issueCredential(opts: CredentialIssueOptions): { ok: boolean; reason?: string; credentialId?: string; secret?: string; expiresAt?: number } {
    const pairing = this.opts.backend.getPairing(opts.pairingId);
    if (!pairing) return { ok: false, reason: 'pairing_not_found' };
    if (pairing.status !== 'active') return { ok: false, reason: 'pairing_revoked' };
    const members = [pairing.initiatorId, pairing.recipientId];
    if (!members.includes(opts.issuerId) || !members.includes(opts.subjectId) || !members.includes(opts.audienceId)) {
      return { ok: false, reason: 'not_a_pairing_member' };
    }
    if (opts.issuerId !== opts.subjectId) return { ok: false, reason: 'issuer_must_be_subject' };
    if (opts.audienceId === opts.subjectId) return { ok: false, reason: 'self_audience' };
    if (opts.network !== pairing.network) return { ok: false, reason: 'wrong_network' };
    if (!Array.isArray(opts.actions) || opts.actions.length === 0 || opts.actions.some((a) => !ACTION.test(a) || a.includes('*'))) {
      return { ok: false, reason: 'invalid_actions' };
    }
    if (!Array.isArray(opts.resources) || opts.resources.length === 0 || opts.resources.some((r) => !RESOURCE.test(r) || r === '*')) {
      return { ok: false, reason: 'invalid_resources' };
    }
    const ttl = opts.ttlSeconds ?? DEFAULT_CREDENTIAL_TTL_SECONDS;
    if (!Number.isSafeInteger(ttl) || ttl < 30 || ttl > 86_400) return { ok: false, reason: 'invalid_ttl' };
    const maxUses = opts.maxUses ?? 1;
    if (!Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > 1000) return { ok: false, reason: 'invalid_max_uses' };
    const secret = this.random(32).toString('hex');
    const now = this.nowSec();
    const credential: ScopedCredentialRecord = {
      credentialId: 'sc_' + this.random(12).toString('hex'),
      pairingId: opts.pairingId, issuerId: opts.issuerId, subjectId: opts.subjectId, audienceId: opts.audienceId,
      network: opts.network, actions: [...opts.actions], resources: [...opts.resources],
      secretHash: sha256(secret), maxUses, uses: 0, status: 'active', createdAt: now,
      expiresAt: now + ttl, revokedAt: null,
    };
    this.opts.backend.putCredential(credential);
    return { ok: true, credentialId: credential.credentialId, secret, expiresAt: credential.expiresAt };
  }

  revokeCredential(credentialId: string): boolean {
    const c = this.opts.backend.getCredential(credentialId);
    if (!c || c.status === 'revoked') return false;
    this.opts.backend.putCredential({ ...c, status: 'revoked', revokedAt: this.nowSec() });
    return true;
  }

  /**
   * Use a credential for exactly one request: audience, action, resource,
   * network, expiry, revocation, use budget, and pairing status are all
   * checked, then the use is consumed atomically. A replay fails the use
   * budget or the pairing check, never silently succeeds.
   */
  useCredential(req: CredentialUseRequest): { ok: boolean; reason?: string } {
    return this.opts.backend.transact(() => {
      const c = this.opts.backend.getCredential(req.credentialId);
      if (!c) return { ok: false, reason: 'credential_not_found' };
      const pairing = this.opts.backend.getPairing(c.pairingId);
      if (!pairing || pairing.status !== 'active') return { ok: false, reason: 'pairing_revoked' };
      if (c.status !== 'active') return { ok: false, reason: 'credential_revoked' };
      if (this.nowSec() > c.expiresAt) return { ok: false, reason: 'credential_expired' };
      if (c.uses >= c.maxUses) return { ok: false, reason: 'credential_exhausted' };
      if (!hashEquals(c.secretHash, req.secret)) return { ok: false, reason: 'credential_mismatch' };
      if (c.audienceId !== req.audienceId) return { ok: false, reason: 'wrong_audience' };
      if (c.network !== req.network) return { ok: false, reason: 'wrong_network' };
      if (!c.actions.includes(req.action)) return { ok: false, reason: 'action_not_permitted' };
      if (!c.resources.some((r) => resourceMatches(r, req.resource))) return { ok: false, reason: 'resource_not_permitted' };
      this.opts.backend.putCredential({ ...c, uses: c.uses + 1 });
      return { ok: true };
    });
  }
}

/**
 * Resource match: exact, or a prefix scope ending in '/*' (explicitly
 * issued that way). A bare '*' never matches anything.
 */
function resourceMatches(granted: string, requested: string): boolean {
  if (granted === requested) return true;
  if (granted.endsWith('/*')) return requested.startsWith(granted.slice(0, -1));
  return false;
}
