/**
 * Verification status state machine — Path S (signature proof).
 *
 * States (audit §6b): UNVERIFIED → PENDING → VERIFIED → EXPIRED, with
 * PENDING ↘ REJECTED and VERIFIED → REJECTED (revocation) | EXPIRED (TTL
 * lapse) | UNVERIFIED (explicit reset).
 *
 * Hard rule, enforced by design (not just by this file): a transition to
 * VERIFIED changes no permission, grant, binding, or spending authority.
 * It only records that the stated proof verified. Any use of the status is
 * a separate, explicit authorization decision recorded in its own audit
 * event (Phase C owner gate — not implemented here).
 */

export type VerificationStatus =
  | 'UNVERIFIED'
  | 'PENDING'
  | 'VERIFIED'
  | 'REJECTED'
  | 'EXPIRED';

export type VerificationMethod = 'signature-proof' | 'verify-and-access';

/** Reason codes only — never personal data, never a free-text explanation. */
export type IdentityReasonCode =
  | 'unbindable_account'
  | 'unknown_agent'
  | 'invalid_role'
  | 'role_account_mismatch'
  | 'unsupported_network'
  | 'invalid_account'
  | 'invalid_request'
  | 'unknown_challenge'
  | 'challenge_used'
  | 'challenge_expired'
  | 'verification_expired'
  | 'account_mismatch'
  | 'invalid_signature'
  | 'account_not_found'
  | 'account_info_unavailable'
  | 'rate_limited'
  | 'revoked'
  | 'no_verified_record';

export type VerificationEvent =
  | 'challenge_issued'
  | 'verified'
  | 'rejected'
  | 'expired'
  | 'revoked'
  | 'reset';

/**
 * Pure state transition. Throws on an illegal transition so a caller can
 * never silently record a status the machine does not allow.
 *
 * Note: issuing a challenge for a binding that is already VERIFIED and
 * live does NOT move the record — the service leaves the live VERIFIED
 * record untouched and only tracks the new challenge separately. So
 * `challenge_issued` from VERIFIED is intentionally illegal here.
 */
export function transitionStatus(
  current: VerificationStatus,
  event: VerificationEvent,
): VerificationStatus {
  switch (event) {
    case 'challenge_issued':
      if (current === 'UNVERIFIED' || current === 'PENDING' || current === 'REJECTED' || current === 'EXPIRED') {
        return 'PENDING';
      }
      break;
    case 'verified':
      if (current === 'PENDING') return 'VERIFIED';
      break;
    case 'rejected':
      if (current === 'PENDING' || current === 'VERIFIED') return 'REJECTED';
      break;
    case 'expired':
      if (current === 'VERIFIED' || current === 'PENDING') return 'EXPIRED';
      break;
    case 'revoked':
      if (current === 'VERIFIED') return 'REJECTED';
      break;
    case 'reset':
      return 'UNVERIFIED';
  }
  throw new Error(`illegal verification transition: ${current} --${event}--> ?`);
}

/** True only when VERIFIED and its verification TTL has not lapsed. */
export function isVerificationLive(
  status: VerificationStatus,
  verificationExpiresAt: string | undefined,
  nowMs: number,
): boolean {
  if (status !== 'VERIFIED' || !verificationExpiresAt) return false;
  return Date.parse(verificationExpiresAt) > nowMs;
}
