/**
 * Concordium identity role binding — Path S (signature proof).
 *
 * Source of truth: COMPATIBILITY-AUDIT.md §2, verified against the live
 * Agent Registry badge-check and repo code at main d52042c4.
 *
 * Proven role table:
 *   Agent 1004 — token-owner: 4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d
 *   Agent 1004 — operator:    3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf
 *   Agent 1500 — token-owner: 3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf
 *   Agent 1500 — operator:    3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf
 *
 * Never bindable (rejected with the named error `unbindable_account`):
 *   3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB — old x402 payment
 *     recipient (`payTo`), never an owner.
 *   3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8 — sponsor, never an
 *     owner.
 *
 * Token-owner, operator, payment recipient, sponsor, and the facilitator
 * Owner process are five different concepts. This module binds only the
 * first two, explicitly, and fails closed on everything else. A VERIFIED
 * status proves control over the verified account ONLY — it grants no
 * spending permission, changes no bounded-auto grant, changes no IPC
 * authorization, changes no operator, authorizes no transaction, and
 * changes no payment recipient.
 */

export type IdentityRole = 'token-owner' | 'operator';

export const AGENT_TOKEN_1004 = 1004;
export const AGENT_TOKEN_1500 = 1500;

/** On-chain owner of CIS-8004 token 1004 (Agent A); also the live `payTo`. */
export const TOKEN_OWNER_1004 =
  '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
/** Off-chain operator / IPC Authorization Owner / bounded-auto grantor for 1004. */
export const OPERATOR_1004 =
  '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
/** On-chain owner of CIS-8004 token 1500 (Agent B); also its operator. */
export const TOKEN_OWNER_1500 =
  '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
export const OPERATOR_1500 =
  '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';

/** Old x402 payment recipient. NOT an owner. Never bindable. */
export const OLD_PAY_TO =
  '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
/** Sponsor. NOT an owner. Never bindable. */
export const SPONSOR_ACCOUNT =
  '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';

/** Accounts that must never be bound to any role, for any agent. */
export const UNBINDABLE_ACCOUNTS: readonly string[] = [OLD_PAY_TO, SPONSOR_ACCOUNT];

export type RoleBindingError =
  | 'unbindable_account'
  | 'unknown_agent'
  | 'invalid_role'
  | 'role_account_mismatch';

export interface RoleBinding {
  account: string;
  agentTokenId: number;
  role: IdentityRole;
}

const BINDINGS: Record<number, Record<IdentityRole, string>> = {
  [AGENT_TOKEN_1004]: { 'token-owner': TOKEN_OWNER_1004, operator: OPERATOR_1004 },
  [AGENT_TOKEN_1500]: { 'token-owner': TOKEN_OWNER_1500, operator: OPERATOR_1500 },
};

/**
 * Resolve the binding for (account, agentTokenId, role), fail-closed.
 *
 * The unbindable-account check runs first on purpose: the payTo and the
 * sponsor are rejected with their named error even if they would also
 * mismatch the role, so a caller can never mistake the rejection reason.
 */
export function resolveRoleBinding(
  account: unknown,
  agentTokenId: unknown,
  role: unknown,
): { ok: true; binding: RoleBinding } | { ok: false; reasonCode: RoleBindingError } {
  if (typeof account !== 'string' || UNBINDABLE_ACCOUNTS.includes(account)) {
    return { ok: false, reasonCode: 'unbindable_account' };
  }
  if (typeof agentTokenId !== 'number' || !Number.isInteger(agentTokenId)) {
    return { ok: false, reasonCode: 'unknown_agent' };
  }
  const perAgent = BINDINGS[agentTokenId];
  if (!perAgent) return { ok: false, reasonCode: 'unknown_agent' };
  if (role !== 'token-owner' && role !== 'operator') {
    return { ok: false, reasonCode: 'invalid_role' };
  }
  if (account !== perAgent[role]) {
    return { ok: false, reasonCode: 'role_account_mismatch' };
  }
  return { ok: true, binding: { account, agentTokenId, role } };
}

/** The account that holds (agentTokenId, role), or null when unbound. */
export function expectedAccountFor(
  agentTokenId: number,
  role: IdentityRole,
): string | null {
  return BINDINGS[agentTokenId]?.[role] ?? null;
}
