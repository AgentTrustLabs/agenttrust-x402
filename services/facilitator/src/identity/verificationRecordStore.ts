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
 * Phase 3, D3 (HMAC-signed records): every record written through this
 * store is HMAC-signed at write time (policy §2.1), and every record loaded
 * from disk is verified on load (policy §2.3) — signature, version, field
 * shapes, and role binding. An invalid record is quarantined (kept on disk
 * in a sidecar file, excluded from the live store, logged loudly) and
 * treated exactly as if no record existed for that binding: `GET
 * /identity/status` returns UNVERIFIED for it. A quarantined record is
 * never silently deleted, silently repaired, or re-signed from disk —
 * re-verification needs a fresh wallet signature.
 *
 * Durability mirrors the challenge store: in-memory by default, JSON-file
 * backed when the facilitator runs with a durable database path. A
 * production deployment replaces either with the same
 * `VerificationRecordStore` interface backed by Redis/DB.
 */

import { randomUUID, createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isConcordiumAccount } from '../config.js';
import type { IdentityRole } from './roleBinding.js';
import { expectedAccountFor, resolveRoleBinding } from './roleBinding.js';
import type {
  IdentityReasonCode,
  VerificationMethod,
  VerificationStatus,
} from './verificationStatus.js';
import { writeJsonAtomic } from './challengeStore.js';
import type { RecordSigner } from './recordSigning.js';
import { RECORD_SIGNATURE_VERSION } from './recordSigning.js';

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
  /**
   * Phase 3 record signature. `signatureVersion` is 1; `signature` is the
   * HMAC-SHA-256 (hex) of the canonical payload under the facilitator key.
   * Pre-HMAC (unsigned) records carry neither field and fail verify-on-load.
   */
  signatureVersion?: number;
  signature?: string;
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
  /** Stores the record (signing it first when a signer is configured) and returns the stored copy. */
  upsert(record: OwnerVerificationRecord): OwnerVerificationRecord;
  list(): OwnerVerificationRecord[];
  snapshot(): OwnerVerificationRecord[];
  restore(records: OwnerVerificationRecord[]): void;
  /** Records rejected by verify-on-load, with the reason each failed. */
  readonly quarantinedRecords: Array<{ record: unknown; reason: string }>;
  /** Id of a quarantined record for this binding, if any (id is stable per binding). */
  previousIdFor(account: string, agentTokenId: number, role: IdentityRole): string | undefined;
}

export interface VerificationRecordStoreOptions {
  /**
   * Record signer. When present, `upsert` signs every record at write time
   * and `restore` verifies every record on load. When absent (unit tests
   * that construct a store directly), records are stored unsigned and
   * `restore` checks shapes and role binding only. A durable facilitator
   * always configures a signer — startup refuses a durable store without
   * one (see `server.ts` `buildIdentityService`).
   */
  signer?: RecordSigner;
}

const CHALLENGE_HASH_RE = /^[0-9a-f]{64}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const LEGAL_STATUSES: readonly VerificationStatus[] = [
  'UNVERIFIED',
  'PENDING',
  'VERIFIED',
  'REJECTED',
  'EXPIRED',
];

/**
 * Verify-on-load checks (policy §2.3, in order): signature, version, field
 * shapes, role binding, status-machine legality. Returns the failure reason
 * or null when the record is valid. The signature check runs only when a
 * signer is configured; the shape/binding/machine checks always run.
 */
export function validateRecordOnLoad(
  record: unknown,
  signer?: RecordSigner,
): string | null {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    return 'not_an_object';
  }
  const r = record as Partial<OwnerVerificationRecord>;
  if (typeof r.id !== 'string' || r.id.length === 0) return 'bad_id';
  if (typeof r.account !== 'string' || !isConcordiumAccount(r.account)) return 'bad_account';
  if (typeof r.agentTokenId !== 'number' || !Number.isInteger(r.agentTokenId)) {
    return 'bad_agent_token_id';
  }
  if (r.role !== 'token-owner' && r.role !== 'operator') return 'bad_role';
  if (r.method !== 'signature-proof' && r.method !== 'verify-and-access') return 'bad_method';
  if (typeof r.status !== 'string' || !(LEGAL_STATUSES as readonly string[]).includes(r.status)) {
    return 'bad_status';
  }
  if (!r.statement || r.statement.type !== 'account-ownership') return 'bad_statement';
  if (typeof r.challengeHash !== 'string' || !CHALLENGE_HASH_RE.test(r.challengeHash)) {
    return 'bad_challenge_hash';
  }
  if (typeof r.createdAt !== 'string' || !ISO_DATE_RE.test(r.createdAt) || Number.isNaN(Date.parse(r.createdAt))) {
    return 'bad_created_at';
  }
  if (typeof r.expiresAt !== 'string' || !ISO_DATE_RE.test(r.expiresAt) || Number.isNaN(Date.parse(r.expiresAt))) {
    return 'bad_expires_at';
  }
  if (r.verifiedAt !== undefined && (typeof r.verifiedAt !== 'string' || !ISO_DATE_RE.test(r.verifiedAt) || Number.isNaN(Date.parse(r.verifiedAt)))) {
    return 'bad_verified_at';
  }
  if (
    r.verificationExpiresAt !== undefined &&
    (typeof r.verificationExpiresAt !== 'string' ||
      !ISO_DATE_RE.test(r.verificationExpiresAt) ||
      Number.isNaN(Date.parse(r.verificationExpiresAt)))
  ) {
    return 'bad_verification_expires_at';
  }
  if (
    r.verifiedAt !== undefined &&
    r.verificationExpiresAt !== undefined &&
    Date.parse(r.verificationExpiresAt) <= Date.parse(r.verifiedAt)
  ) {
    return 'verification_expires_at_not_after_verified_at';
  }
  if (r.verifier !== 'self') return 'bad_verifier';
  if (r.challengeId !== undefined && typeof r.challengeId !== 'string') return 'bad_challenge_id';
  if (r.status === 'VERIFIED' && (r.verifiedAt === undefined || r.verificationExpiresAt === undefined)) {
    return 'verified_without_verified_at';
  }
  // Role binding: the (account, agentTokenId, role) triple must resolve in
  // the role table — the same fail-closed check `issueChallenge` performs.
  if (!resolveRoleBinding(r.account, r.agentTokenId, r.role).ok) return 'unresolvable_role_binding';
  if (expectedAccountFor(r.agentTokenId, r.role) !== r.account) return 'unresolvable_role_binding';
  // Signature (only when a signer is configured — see the store options).
  if (signer) {
    if (r.signatureVersion !== RECORD_SIGNATURE_VERSION) return 'unknown_signature_version';
    const checked = signer.verify(r as OwnerVerificationRecord);
    if (!checked.ok) return checked.reason;
  }
  return null;
}

export class InMemoryVerificationRecordStore implements VerificationRecordStore {
  protected records = new Map<string, OwnerVerificationRecord>();
  protected readonly signer?: RecordSigner;
  readonly quarantinedRecords: Array<{ record: unknown; reason: string }> = [];
  private readonly quarantinedIds = new Map<string, string>();

  constructor(opts: VerificationRecordStoreOptions = {}) {
    this.signer = opts.signer;
  }

  get(account: string, agentTokenId: number, role: IdentityRole): OwnerVerificationRecord | undefined {
    return this.records.get(recordKey(account, agentTokenId, role));
  }

  getForAgent(account: string, agentTokenId: number): OwnerVerificationRecord[] {
    return [...this.records.values()].filter(
      (r) => r.account === account && r.agentTokenId === agentTokenId,
    );
  }

  upsert(record: OwnerVerificationRecord): OwnerVerificationRecord {
    // Sign at write time (policy §2.1): every record the store holds is
    // signed under the current key, whatever path wrote it (verify, reject,
    // lazy expiry, revoke). The signature covers the status, so a later
    // hand-edit of the file fails verify-on-load.
    const stored: OwnerVerificationRecord = { ...record };
    if (this.signer) {
      stored.signatureVersion = RECORD_SIGNATURE_VERSION;
      stored.signature = this.signer.sign(stored);
    }
    this.records.set(recordKey(stored.account, stored.agentTokenId, stored.role), stored);
    return { ...stored };
  }

  list(): OwnerVerificationRecord[] {
    return [...this.records.values()];
  }

  snapshot(): OwnerVerificationRecord[] {
    return this.list();
  }

  restore(records: OwnerVerificationRecord[]): void {
    this.records = new Map();
    this.quarantinedRecords.length = 0;
    this.quarantinedIds.clear();
    for (const record of records) {
      const problem = validateRecordOnLoad(record, this.signer);
      if (problem !== null) {
        this.quarantinedRecords.push({ record, reason: problem });
        const r = record as Partial<OwnerVerificationRecord>;
        if (typeof r.id === 'string' && typeof r.account === 'string' && typeof r.agentTokenId === 'number' && (r.role === 'token-owner' || r.role === 'operator')) {
          this.quarantinedIds.set(recordKey(r.account, r.agentTokenId, r.role), r.id);
        }
        continue;
      }
      const valid = record as OwnerVerificationRecord;
      this.records.set(recordKey(valid.account, valid.agentTokenId, valid.role), { ...valid });
    }
  }

  previousIdFor(account: string, agentTokenId: number, role: IdentityRole): string | undefined {
    return this.quarantinedIds.get(recordKey(account, agentTokenId, role));
  }
}

/** File-backed record store: same in-memory behaviour, persisted after every upsert. */
export class JsonFileVerificationRecordStore extends InMemoryVerificationRecordStore {
  constructor(
    private readonly filePath: string,
    opts: VerificationRecordStoreOptions = {},
  ) {
    super(opts);
    if (existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as OwnerVerificationRecord[];
        if (Array.isArray(parsed)) {
          this.restore(parsed);
        } else {
          console.error(
            `identity record store: ${filePath} does not contain a JSON array — starting empty, no records resurrected`,
          );
        }
      } catch (e) {
        // Corrupt store file: start empty rather than trusting partial
        // state — but LOUDLY now (policy §2.3): a silently swallowed
        // corrupt identity file used to hide tampering.
        console.error(
          `identity record store: ${filePath} is corrupt or unreadable (${(e as Error)?.message ?? e}) — starting empty, no records resurrected`,
        );
      }
    }
    if (this.quarantinedRecords.length > 0) {
      // Quarantine is kept on disk (policy §2.3): the invalid records are
      // excluded from the live store but preserved in a sidecar file with
      // their failure reasons, so a tamper attempt stays visible and the
      // record ids stay available for re-verification.
      const quarantinePath = `${filePath}.quarantined.json`;
      try {
        writeJsonAtomic(quarantinePath, {
          quarantinedAt: new Date().toISOString(),
          records: this.quarantinedRecords,
        });
      } catch (e) {
        console.error(
          `identity record store: failed to write quarantine file ${quarantinePath} (${(e as Error)?.message ?? e})`,
        );
      }
      console.error(
        `identity record store: ${this.quarantinedRecords.length} record(s) in ${filePath} failed verify-on-load and were quarantined (never VERIFIED): ` +
          this.quarantinedRecords
            .map(({ record, reason }) => {
              const r = record as Partial<OwnerVerificationRecord>;
              return `${r.account ?? '?'}:${r.agentTokenId ?? '?'}:${r.role ?? '?'} (${reason})`;
            })
            .join('; '),
      );
    }
  }

  override upsert(record: OwnerVerificationRecord): OwnerVerificationRecord {
    const stored = super.upsert(record);
    writeJsonAtomic(this.filePath, this.snapshot());
    return stored;
  }
}
