/**
 * Signature proof of Concordium account ownership — Path S.
 *
 * Flow (audit §7a): backend issues a challenge bound to
 * (account, agentTokenId, role, network) → the human signs it with the
 * Concordium Browser Wallet `signMessage` → the backend fetches fresh
 * `getAccountInfo` and verifies with the official SDK
 * `verifyMessageSignature` → the challenge is consumed (single-use) and a
 * VERIFIED/REJECTED record + audit event are written.
 *
 * What this proves: the human holds the private key of the named account.
 * What it does NOT prove: any identity attribute, KYC status, or "verified
 * human" in the regulatory sense. Signature proof is NOT identity
 * verification (Concordium docs, audit §5f/§5g).
 *
 * What this grants: nothing. A VERIFIED status changes no permission,
 * grant, binding, spending authority, operator, or payment recipient.
 * Owner authorization stays a separate mechanism (Phase C owner gate —
 * NOT implemented here).
 *
 * Session independence: challenges bind to (account, agentTokenId, role,
 * network), NOT to a website session. The website↔pairing-server session
 * contract is broken at main (audit §1 condition 3 / Phase A item A2,
 * still open) and Path S is deliberately designed not to depend on it.
 *
 * Network: Testnet only. The configured network is `TESTNET_CAIP2`
 * (`ccd:4221332d34e1694168c2a0c0b3fd0f27`); any other network — including
 * the mainnet CAIP-2 — is refused. gRPC port tension (20000 vs 20001,
 * audit §5g item 7) is unresolved: the account-info provider uses the
 * repo's existing config (`grpc.testnet.concordium.com:20000`, see
 * `src/core/types.ts`).
 */

import { randomBytes } from 'node:crypto';
import type { AccountInfo } from '@concordium/web-sdk';
import { verifyMessageSignature } from '@concordium/web-sdk';
import { isConcordiumAccount, TESTNET_CAIP2 } from '../config.js';
import { resolveRoleBinding, type IdentityRole } from './roleBinding.js';
import {
  createIdentityChallenge,
  InMemoryIdentityChallengeStore,
  type IdentityChallengeStore,
} from './challengeStore.js';
import {
  isVerificationLive,
  transitionStatus,
  type IdentityReasonCode,
  type VerificationMethod,
} from './verificationStatus.js';
import {
  challengeHashOf,
  InMemoryVerificationRecordStore,
  newRecordId,
  type OwnerVerificationRecord,
  type VerificationRecordStore,
} from './verificationRecordStore.js';

/** Identity audit event types (registered in `src/audit/trail.ts`). */
export type IdentityAuditEventType =
  | 'identity.challenge.issued'
  | 'identity.verified'
  | 'identity.rejected'
  | 'identity.expired'
  | 'identity.revoked'
  | 'identity.gate.denied';

export interface IdentityAuditEvent {
  type: IdentityAuditEventType;
  outcome: 'PASS' | 'FAIL' | 'INFO';
  reason?: string;
  agent?: { token_id: number; owner_account: string };
}

/**
 * Audit sink. The facilitator writes these to its identity audit file
 * (see `server.ts`); the hash-chained trail in `src/audit/trail.ts`
 * accepts the same type strings for gateway-side recording (Phase C).
 * `identity.revoked` and `identity.gate.denied` have no Phase B producer:
 * revocation and the owner gate are Phase C scope.
 */
export type IdentityAuditSink = (event: IdentityAuditEvent) => void;

export interface IdentityServiceOptions {
  /** CAIP-2 network. Default TESTNET_CAIP2. Anything else is refused at use. */
  network?: string;
  /** Challenge lifetime in seconds. Default 90 (docs recommend 60–90). */
  challengeTtlSeconds?: number;
  /** Verification TTL in days. Default 90 (Phase A decision pending — recorded here). */
  verificationTtlDays?: number;
  /** Max challenges per account per minute. Default 5. */
  challengesPerMinute?: number;
  /** Clock (ms), injectable for tests. */
  now?: () => number;
  /** Random source, injectable for tests. */
  random?: (n: number) => Uint8Array;
  /**
   * Fresh account info, from a read-only gRPC query — never from the
   * client. Returns null when the account does not exist; throws on
   * transport failure (mapped to 503 `account_info_unavailable`).
   * Absent → verification is unavailable (fail-closed 503), never skipped.
   */
  accountInfo?: (account: string) => Promise<AccountInfo | null>;
  challengeStore?: IdentityChallengeStore;
  recordStore?: VerificationRecordStore;
  audit?: IdentityAuditSink;
}

export type IdentityChallengeIssue =
  | { ok: true; challengeId: string; challenge: string; expiresAt: number }
  | { ok: false; status: 400 | 429; reasonCode: IdentityReasonCode };

export type IdentityVerifyResult =
  | {
      ok: true;
      status: 'VERIFIED';
      verifiedAt: string;
      verificationExpiresAt: string;
      record: OwnerVerificationRecord;
    }
  | { ok: false; status: 400 | 401 | 503; reasonCode: IdentityReasonCode };

export interface IdentityStatusView {
  status: 'UNVERIFIED' | 'PENDING' | 'VERIFIED' | 'REJECTED' | 'EXPIRED';
  account: string;
  agentTokenId: number;
  role?: IdentityRole;
  method?: VerificationMethod;
  verifiedAt?: string;
  verificationExpiresAt?: string;
  reasonCode?: IdentityReasonCode;
}

const RATE_WINDOW_MS = 60_000;

export class IdentityService {
  readonly network: string;
  readonly challengeTtlSeconds: number;
  readonly verificationTtlDays: number;
  readonly challengesPerMinute: number;
  private readonly now: () => number;
  private readonly random: (n: number) => Uint8Array;
  private readonly accountInfo?: (account: string) => Promise<AccountInfo | null>;
  private readonly challenges: IdentityChallengeStore;
  private readonly records: VerificationRecordStore;
  private readonly audit: IdentityAuditSink;
  private readonly rateLimit = new Map<string, number[]>();

  constructor(opts: IdentityServiceOptions = {}) {
    this.network = opts.network ?? TESTNET_CAIP2;
    this.challengeTtlSeconds = opts.challengeTtlSeconds ?? 90;
    this.verificationTtlDays = opts.verificationTtlDays ?? 90;
    this.challengesPerMinute = opts.challengesPerMinute ?? 5;
    this.now = opts.now ?? (() => Date.now());
    this.random = opts.random ?? ((n: number) => Uint8Array.from(randomBytes(n)));
    this.accountInfo = opts.accountInfo;
    this.challenges = opts.challengeStore ?? new InMemoryIdentityChallengeStore();
    this.records = opts.recordStore ?? new InMemoryVerificationRecordStore();
    this.audit = opts.audit ?? (() => {});
  }

  private nowMs(): number {
    return this.now();
  }

  private nowSec(): number {
    return Math.floor(this.now() / 1000);
  }

  private iso(ms: number): string {
    return new Date(ms).toISOString();
  }

  // ── challenge ────────────────────────────────────────────────────────

  issueChallenge(
    account: unknown,
    agentTokenId: unknown,
    role: unknown,
    network?: unknown,
  ): IdentityChallengeIssue {
    const net = network === undefined ? this.network : network;
    if (net !== TESTNET_CAIP2) {
      return { ok: false, status: 400, reasonCode: 'unsupported_network' };
    }
    if (typeof account !== 'string' || !isConcordiumAccount(account)) {
      return { ok: false, status: 400, reasonCode: 'invalid_account' };
    }
    if (typeof agentTokenId !== 'number' || !Number.isInteger(agentTokenId)) {
      return { ok: false, status: 400, reasonCode: 'unknown_agent' };
    }
    const binding = resolveRoleBinding(account, agentTokenId, role);
    if (!binding.ok) {
      return { ok: false, status: 400, reasonCode: binding.reasonCode };
    }

    // Rate limit: per account, rolling 60 s window. Checked only for
    // otherwise-valid requests, so invalid input cannot be used to probe it.
    const nowMs = this.nowMs();
    const stamps = (this.rateLimit.get(account) ?? []).filter((t) => t > nowMs - RATE_WINDOW_MS);
    if (stamps.length >= this.challengesPerMinute) {
      this.rateLimit.set(account, stamps);
      return { ok: false, status: 429, reasonCode: 'rate_limited' };
    }
    stamps.push(nowMs);
    this.rateLimit.set(account, stamps);

    const challenge = createIdentityChallenge({
      account,
      agentTokenId,
      role: binding.binding.role,
      network: TESTNET_CAIP2,
      ttlSeconds: this.challengeTtlSeconds,
      now: this.now,
      random: this.random,
    });
    this.challenges.issue(challenge);

    // A live VERIFIED record is left untouched by a re-verification
    // challenge: issuing must not downgrade a proven status.
    const existing = this.records.get(account, agentTokenId, binding.binding.role);
    if (!existing || !isVerificationLive(existing.status, existing.verificationExpiresAt, nowMs)) {
      const nowIso = this.iso(nowMs);
      const record: OwnerVerificationRecord = {
        id: existing?.id ?? newRecordId(),
        account,
        agentTokenId,
        role: binding.binding.role,
        method: 'signature-proof',
        status: transitionStatus(existing?.status ?? 'UNVERIFIED', 'challenge_issued'),
        statement: { type: 'account-ownership' },
        challengeId: challenge.id,
        challengeHash: challengeHashOf(challenge.message),
        createdAt: nowIso,
        expiresAt: this.iso(challenge.expiresAt * 1000),
        verifier: 'self',
      };
      this.records.upsert(record);
    }

    this.audit({
      type: 'identity.challenge.issued',
      outcome: 'INFO',
      agent: { token_id: agentTokenId, owner_account: account },
    });
    return {
      ok: true,
      challengeId: challenge.id,
      challenge: challenge.message,
      expiresAt: challenge.expiresAt,
    };
  }

  // ── verification ─────────────────────────────────────────────────────

  async verifySignature(
    challengeId: unknown,
    account: unknown,
    signature: unknown,
  ): Promise<IdentityVerifyResult> {
    if (typeof challengeId !== 'string' || typeof account !== 'string') {
      return { ok: false, status: 400, reasonCode: 'invalid_request' };
    }
    const challenge = this.challenges.get(challengeId);
    if (!challenge) {
      if (this.challenges.isUsed(challengeId)) {
        return { ok: false, status: 400, reasonCode: 'challenge_used' };
      }
      return { ok: false, status: 400, reasonCode: 'unknown_challenge' };
    }
    if (challenge.network !== TESTNET_CAIP2) {
      return { ok: false, status: 400, reasonCode: 'unsupported_network' };
    }
    if (account !== challenge.account) {
      return { ok: false, status: 400, reasonCode: 'account_mismatch' };
    }
    if (challenge.used) {
      return { ok: false, status: 400, reasonCode: 'challenge_used' };
    }
    const nowMs = this.nowMs();
    if (this.nowSec() > challenge.expiresAt) {
      this.challenges.consume(challengeId);
      this.rejectRecord(challenge, 'challenge_expired');
      this.audit({
        type: 'identity.expired',
        outcome: 'FAIL',
        reason: 'challenge_expired',
        agent: { token_id: challenge.agentTokenId, owner_account: challenge.account },
      });
      return { ok: false, status: 400, reasonCode: 'challenge_expired' };
    }
    if (!this.accountInfo) {
      // No account-info provider: verification is unavailable. Never
      // verify without fresh chain data, and never consume the challenge
      // for a failure the caller can retry after the node is configured.
      return { ok: false, status: 503, reasonCode: 'account_info_unavailable' };
    }

    let info: AccountInfo | null;
    try {
      info = await this.accountInfo(account);
    } catch {
      return { ok: false, status: 503, reasonCode: 'account_info_unavailable' };
    }
    if (info === null) {
      this.challenges.consume(challengeId);
      this.rejectRecord(challenge, 'account_not_found');
      this.audit({
        type: 'identity.rejected',
        outcome: 'FAIL',
        reason: 'account_not_found',
        agent: { token_id: challenge.agentTokenId, owner_account: challenge.account },
      });
      return { ok: false, status: 401, reasonCode: 'account_not_found' };
    }

    // Official SDK verification against FRESH chain data (keys rotate).
    // The signature is never trusted from the client alone.
    let verified = false;
    try {
      verified = await verifyMessageSignature(challenge.message, signature as never, info);
    } catch {
      verified = false;
    }
    if (!verified) {
      this.challenges.consume(challengeId);
      this.rejectRecord(challenge, 'invalid_signature');
      this.audit({
        type: 'identity.rejected',
        outcome: 'FAIL',
        reason: 'invalid_signature',
        agent: { token_id: challenge.agentTokenId, owner_account: challenge.account },
      });
      return { ok: false, status: 401, reasonCode: 'invalid_signature' };
    }

    this.challenges.consume(challengeId);
    const verifiedAt = this.iso(nowMs);
    const verificationExpiresAt = this.iso(nowMs + this.verificationTtlDays * 86_400_000);
    const existing = this.records.get(challenge.account, challenge.agentTokenId, challenge.role);
    const record: OwnerVerificationRecord = {
      id: existing?.id ?? newRecordId(),
      account: challenge.account,
      agentTokenId: challenge.agentTokenId,
      role: challenge.role,
      method: 'signature-proof',
      status: 'VERIFIED',
      statement: { type: 'account-ownership' },
      challengeHash: challengeHashOf(challenge.message),
      createdAt: existing?.createdAt ?? verifiedAt,
      expiresAt: existing?.expiresAt ?? this.iso(challenge.expiresAt * 1000),
      verifiedAt,
      verificationExpiresAt,
      verifier: 'self',
    };
    this.records.upsert(record);
    this.audit({
      type: 'identity.verified',
      outcome: 'PASS',
      agent: { token_id: challenge.agentTokenId, owner_account: challenge.account },
    });
    return { ok: true, status: 'VERIFIED', verifiedAt, verificationExpiresAt, record };
  }

  /**
   * Mark the record tracking this challenge REJECTED — but only when the
   * record is actually tracking this challenge. A live VERIFIED record
   * from an earlier proof is never downgraded by a failed re-verification
   * attempt against a newer challenge.
   */
  private rejectRecord(
    challenge: { id: string; account: string; agentTokenId: number; role: IdentityRole },
    reasonCode: IdentityReasonCode,
  ): void {
    const existing = this.records.get(challenge.account, challenge.agentTokenId, challenge.role);
    if (!existing || existing.challengeId !== challenge.id) return;
    if (existing.status !== 'PENDING') return;
    const { challengeId: _dropped, ...rest } = existing;
    this.records.upsert({
      ...rest,
      status: transitionStatus(existing.status, 'rejected'),
      reasonCode,
    });
  }

  // ── status ───────────────────────────────────────────────────────────

  getStatus(
    account: unknown,
    agentTokenId: unknown,
    role?: unknown,
  ): IdentityStatusView {
    if (
      typeof account !== 'string' ||
      typeof agentTokenId !== 'number' ||
      !Number.isInteger(agentTokenId)
    ) {
      return {
        status: 'UNVERIFIED',
        account: typeof account === 'string' ? account : '',
        agentTokenId: typeof agentTokenId === 'number' ? agentTokenId : 0,
      };
    }
    let record: OwnerVerificationRecord | undefined;
    if (role === 'token-owner' || role === 'operator') {
      record = this.records.get(account, agentTokenId, role);
    } else {
      const candidates = this.records.getForAgent(account, agentTokenId);
      const nowMs = this.nowMs();
      record =
        candidates.find((c) => isVerificationLive(c.status, c.verificationExpiresAt, nowMs)) ??
        candidates.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0];
    }
    if (!record) {
      return { status: 'UNVERIFIED', account, agentTokenId };
    }
    // Lazy expiry: a VERIFIED record past its TTL becomes EXPIRED on read.
    if (
      record.status === 'VERIFIED' &&
      !isVerificationLive(record.status, record.verificationExpiresAt, this.nowMs())
    ) {
      const { challengeId: _dropped, ...rest } = record;
      const expired: OwnerVerificationRecord = {
        ...rest,
        status: transitionStatus(record.status, 'expired'),
        reasonCode: 'verification_expired',
      };
      this.records.upsert(expired);
      this.audit({
        type: 'identity.expired',
        outcome: 'FAIL',
        reason: 'verification_expired',
        agent: { token_id: record.agentTokenId, owner_account: record.account },
      });
      record = expired;
    }
    const view: IdentityStatusView = {
      status: record.status,
      account: record.account,
      agentTokenId: record.agentTokenId,
      role: record.role,
      method: record.method,
    };
    if (record.verifiedAt !== undefined) view.verifiedAt = record.verifiedAt;
    if (record.verificationExpiresAt !== undefined) {
      view.verificationExpiresAt = record.verificationExpiresAt;
    }
    if (record.reasonCode !== undefined) view.reasonCode = record.reasonCode;
    return view;
  }
}
