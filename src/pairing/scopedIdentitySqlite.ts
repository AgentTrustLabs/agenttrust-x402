/**
 * SQLite backend for the interoperable identity store (shared state DB).
 *
 * Secrets are never stored here: challenges keep a nonce hash and
 * credentials keep a secret hash. Rows are never deleted; revocation is a
 * status change so the audit trail survives.
 */
import { openStateDb } from './persistentState.js';
import type { DatabaseSync } from 'node:sqlite';
import type {
  AgentKeyRecord,
  ExternalPairingRecord,
  IdentityBackend,
  PairingChallengeRecord,
  ScopedCredentialRecord,
} from './scopedIdentity.js';

export class SqliteIdentityBackend implements IdentityBackend {
  private readonly db: DatabaseSync;
  private txDepth = 0;

  constructor(path: string) {
    this.db = openStateDb(path);
  }

  close(): void {
    this.db.close();
  }

  transact<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      this.txDepth = 0;
      return out;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      this.txDepth = 0;
      throw e;
    }
  }

  putKey(k: AgentKeyRecord): void {
    this.db
      .prepare(
        `INSERT INTO agent_keys (agent_id, kid, public_key_pem, status, created_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id, kid) DO UPDATE SET status = excluded.status, revoked_at = excluded.revoked_at`,
      )
      .run(k.agentId, k.kid, k.publicKeyPem, k.status, k.createdAt, k.revokedAt);
  }

  getKey(agentId: string, kid: string): AgentKeyRecord | null {
    const r = this.db.prepare('SELECT * FROM agent_keys WHERE agent_id = ? AND kid = ?').get(agentId, kid) as Record<string, unknown> | undefined;
    return r ? {
      agentId: String(r['agent_id']), kid: String(r['kid']), publicKeyPem: String(r['public_key_pem']),
      status: r['status'] as AgentKeyRecord['status'], createdAt: Number(r['created_at']),
      revokedAt: r['revoked_at'] === null ? null : Number(r['revoked_at']),
    } : null;
  }

  listKeys(agentId: string): AgentKeyRecord[] {
    const rows = this.db.prepare('SELECT * FROM agent_keys WHERE agent_id = ? ORDER BY created_at').all(agentId) as Record<string, unknown>[];
    return rows.map((r) => ({
      agentId: String(r['agent_id']), kid: String(r['kid']), publicKeyPem: String(r['public_key_pem']),
      status: r['status'] as AgentKeyRecord['status'], createdAt: Number(r['created_at']),
      revokedAt: r['revoked_at'] === null ? null : Number(r['revoked_at']),
    }));
  }

  putChallenge(c: PairingChallengeRecord): void {
    this.db
      .prepare(
        `INSERT INTO pairing_challenges (challenge_id, initiator_id, recipient_id, network, nonce_hash, status, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(challenge_id) DO UPDATE SET status = excluded.status`,
      )
      .run(c.challengeId, c.initiatorId, c.recipientId, c.network, c.nonceHash, c.status, c.createdAt, c.expiresAt);
  }

  getChallenge(challengeId: string): PairingChallengeRecord | null {
    const r = this.db.prepare('SELECT * FROM pairing_challenges WHERE challenge_id = ?').get(challengeId) as Record<string, unknown> | undefined;
    return r ? {
      challengeId: String(r['challenge_id']), initiatorId: String(r['initiator_id']), recipientId: String(r['recipient_id']),
      network: String(r['network']), nonceHash: String(r['nonce_hash']), status: r['status'] as PairingChallengeRecord['status'],
      createdAt: Number(r['created_at']), expiresAt: Number(r['expires_at']),
    } : null;
  }

  putPairing(p: ExternalPairingRecord): void {
    this.db
      .prepare(
        `INSERT INTO external_pairings (pairing_id, initiator_id, recipient_id, network, status, kid_initiator, kid_recipient, created_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(pairing_id) DO UPDATE SET status = excluded.status, revoked_at = excluded.revoked_at`,
      )
      .run(p.pairingId, p.initiatorId, p.recipientId, p.network, p.status, p.kidInitiator, p.kidRecipient, p.createdAt, p.revokedAt);
  }

  getPairing(pairingId: string): ExternalPairingRecord | null {
    const r = this.db.prepare('SELECT * FROM external_pairings WHERE pairing_id = ?').get(pairingId) as Record<string, unknown> | undefined;
    return r ? this.toPairing(r) : null;
  }

  findPairing(initiatorId: string, recipientId: string, network: string): ExternalPairingRecord | null {
    const r = this.db
      .prepare('SELECT * FROM external_pairings WHERE initiator_id = ? AND recipient_id = ? AND network = ?')
      .get(initiatorId, recipientId, network) as Record<string, unknown> | undefined;
    return r ? this.toPairing(r) : null;
  }

  listPairingsFor(agentId: string): ExternalPairingRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM external_pairings WHERE initiator_id = ? OR recipient_id = ? ORDER BY created_at')
      .all(agentId, agentId) as Record<string, unknown>[];
    return rows.map((r) => this.toPairing(r));
  }

  putCredential(c: ScopedCredentialRecord): void {
    this.db
      .prepare(
        `INSERT INTO scoped_credentials (credential_id, pairing_id, issuer_id, subject_id, audience_id, network, actions_json, resources_json, secret_hash, max_uses, uses, status, created_at, expires_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(credential_id) DO UPDATE SET uses = excluded.uses, status = excluded.status, revoked_at = excluded.revoked_at`,
      )
      .run(c.credentialId, c.pairingId, c.issuerId, c.subjectId, c.audienceId, c.network, JSON.stringify(c.actions), JSON.stringify(c.resources), c.secretHash, c.maxUses, c.uses, c.status, c.createdAt, c.expiresAt, c.revokedAt);
  }

  getCredential(credentialId: string): ScopedCredentialRecord | null {
    const r = this.db.prepare('SELECT * FROM scoped_credentials WHERE credential_id = ?').get(credentialId) as Record<string, unknown> | undefined;
    return r ? this.toCredential(r) : null;
  }

  listCredentials(pairingId: string): ScopedCredentialRecord[] {
    const rows = this.db.prepare('SELECT * FROM scoped_credentials WHERE pairing_id = ? ORDER BY created_at').all(pairingId) as Record<string, unknown>[];
    return rows.map((r) => this.toCredential(r));
  }

  private toPairing(r: Record<string, unknown>): ExternalPairingRecord {
    return {
      pairingId: String(r['pairing_id']), initiatorId: String(r['initiator_id']), recipientId: String(r['recipient_id']),
      network: String(r['network']), status: r['status'] as ExternalPairingRecord['status'],
      kidInitiator: String(r['kid_initiator']), kidRecipient: String(r['kid_recipient']),
      createdAt: Number(r['created_at']), revokedAt: r['revoked_at'] === null ? null : Number(r['revoked_at']),
    };
  }

  private toCredential(r: Record<string, unknown>): ScopedCredentialRecord {
    return {
      credentialId: String(r['credential_id']), pairingId: String(r['pairing_id']), issuerId: String(r['issuer_id']),
      subjectId: String(r['subject_id']), audienceId: String(r['audience_id']), network: String(r['network']),
      actions: JSON.parse(String(r['actions_json'])) as string[], resources: JSON.parse(String(r['resources_json'])) as string[],
      secretHash: String(r['secret_hash']), maxUses: Number(r['max_uses']), uses: Number(r['uses']),
      status: r['status'] as ScopedCredentialRecord['status'], createdAt: Number(r['created_at']),
      expiresAt: Number(r['expires_at']), revokedAt: r['revoked_at'] === null ? null : Number(r['revoked_at']),
    };
  }
}
