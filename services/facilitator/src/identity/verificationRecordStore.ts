/**
 * Verification record store — Path S (signature proof).
 *
 * The record binds (account, agentTokenId, role) — never a name, document,
 * or attribute value (audit §6d). Hash-only storage: after a challenge is
 * used, only the SHA-256 of the challenge text is kept; the challenge id is
 * cleared on terminal transition. No signature is ever stored. No DOB,
 * national ID, nationality, document image, or revealed attribute value is
 * stored anywhere in this module — the record has no field for one.
 *
 * Durability mirrors the challenge store: in-memory by default, JSON-file
 * backed when the facilitator runs with a durable database path. A
 * production deployment replaces either with the same
 * `VerificationRecordStore` interface backed by Redis/DB.
 */

import { randomUUID, createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { IdentityRole } from './roleBinding.js';
import type {
  IdentityReasonCode,
  VerificationMethod,
  VerificationStatus,
} from './verificationStatus.js';
import { writeJsonAtomic } from './challengeStore.js';

/** Path S statement: account ownership only. No attribute is asserted. */
export interface IdentityStatement {
  type: 'account-ownership';
}

export interface OwnerVerificationRecord {
  /** Record id (UUID). Stable per (account, agentTokenId, role) binding. */
  id: string;
  /** Concordium account, base58. */
  account: string;
  agentTokenId: number;
  role: IdentityRole;
  method: VerificationMethod;
  status: VerificationStatus;
  statement: IdentityStatement;
  /** One-time challenge id — present only while PENDING; cleared afterwards. */
  challengeId?: string;
  /** SHA-256 of the challenge text. The hash is the only thing kept after use. */
  challengeHash: string;
  /** ISO-8601: when the record was created. */
  createdAt: string;
  /** ISO-8601: challenge expiry (not the verification TTL). */
  expiresAt: string;
  /** ISO-8601: when the proof verified. */
  verifiedAt?: string;
  /** ISO-8601: when the VERIFIED status lapses (verification TTL). */
  verificationExpiresAt?: string;
  /** Path S verifies locally against the node: the verifier is this service. */
  verifier: 'self';
  /** REJECTED / EXPIRED reason, enum only. */
  reasonCode?: IdentityReasonCode;
}

export function recordKey(account: string, agentTokenId: number, role: IdentityRole): string {
  return `${account}:${agentTokenId}:${role}`;
}

/** SHA-256 of the challenge text — the only challenge-derived value kept after use. */
export function challengeHashOf(challengeText: string): string {
  return createHash('sha256').update(challengeText, 'utf8').digest('hex');
}

export function newRecordId(): string {
  return randomUUID();
}

export interface VerificationRecordStore {
  get(account: string, agentTokenId: number, role: IdentityRole): OwnerVerificationRecord | undefined;
  getForAgent(account: string, agentTokenId: number): OwnerVerificationRecord[];
  upsert(record: OwnerVerificationRecord): void;
  list(): OwnerVerificationRecord[];
  snapshot(): OwnerVerificationRecord[];
  restore(records: OwnerVerificationRecord[]): void;
}

export class InMemoryVerificationRecordStore implements VerificationRecordStore {
  protected records = new Map<string, OwnerVerificationRecord>();

  get(account: string, agentTokenId: number, role: IdentityRole): OwnerVerificationRecord | undefined {
    return this.records.get(recordKey(account, agentTokenId, role));
  }

  getForAgent(account: string, agentTokenId: number): OwnerVerificationRecord[] {
    return [...this.records.values()].filter(
      (r) => r.account === account && r.agentTokenId === agentTokenId,
    );
  }

  upsert(record: OwnerVerificationRecord): void {
    this.records.set(recordKey(record.account, record.agentTokenId, record.role), { ...record });
  }

  list(): OwnerVerificationRecord[] {
    return [...this.records.values()];
  }

  snapshot(): OwnerVerificationRecord[] {
    return this.list();
  }

  restore(records: OwnerVerificationRecord[]): void {
    this.records = new Map(records.map((r) => [recordKey(r.account, r.agentTokenId, r.role), { ...r }]));
  }
}

/** File-backed record store: same in-memory behaviour, persisted after every upsert. */
export class JsonFileVerificationRecordStore extends InMemoryVerificationRecordStore {
  constructor(private readonly filePath: string) {
    super();
    if (existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as OwnerVerificationRecord[];
        if (Array.isArray(parsed)) this.restore(parsed);
      } catch {
        // Corrupt store file: start empty rather than trusting partial state.
      }
    }
  }

  override upsert(record: OwnerVerificationRecord): void {
    super.upsert(record);
    writeJsonAtomic(this.filePath, this.snapshot());
  }
}
