/**
 * Canonical wallet roles (operator correction, Testnet only).
 *
 * Ownership is PER TOKEN — there is no single global owner account:
 *  4dWn… = owner of Agent #1004 and the provider payTo for #1004.
 *          On-chain CIS-8004 `agent_of` for #1004 names it as both
 *          owner_account and agent_wallet; the live wallet record
 *          and the live payment requirement agree.
 *  32Vs… = payment sender / agent wallet for #1004: the separately
 *          provisioned embedded sender. Never the owner, never payTo.
 *  3o2g… = OPERATOR GRANTOR: the human operator's account and the
 *          owner of Agent #1500. It is NOT the owner of #1004 (its
 *          #1004 grant is superseded), never a provider payTo, and
 *          never a payment sender.
 *  3dX7… = RETIRED historical x402 payTo. Never an owner, never a
 *          provider recipient.
 *  3xRV… = sponsor / fee payer. Never an owner, never a payTo.
 *
 * Historical finalized transactions, superseded grants, and old
 * signing events may name 3o2g… (or 3dX7…) — that is a historical
 * fact, not a current role. Nothing here rewrites history: the
 * per-token table below names current owners only.
 */

/** Operator / grantor account: owner of Agent #1500, never owner of #1004. */
export const OPERATOR_GRANTOR = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
/** Retired historical x402 payTo — never an owner, never a provider recipient. */
export const RETIRED_HISTORICAL_PAY_TO = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
export const SPONSOR_FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';

/**
 * Current owner account per CIS-8004 token id. The registry's
 * `agent_of` record is authoritative at runtime; this table is the
 * static cross-check for configuration defaults and guards. An
 * unknown token resolves to null — never to another token's owner
 * and never to the operator grantor.
 */
export const AGENT_OWNER_ACCOUNTS: Readonly<Record<string, string>> = {
  '1004': '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
  '1500': '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf',
};

/** Current owner account for a token id, or null when the token is unknown. Pure. */
export function ownerAccountForAgent(agentId: string): string | null {
  if (typeof agentId !== 'string') return null;
  return AGENT_OWNER_ACCOUNTS[agentId.trim()] ?? null;
}

/**
 * Verified provider payment-routing wallet for svc_agenttrust_x402.
 * Independent Testnet evidence (read-only): CIS-8004 token 1004
 * `get_agent_wallet` + `agent_of` (agent_wallet = owner_account = 4dWn…,
 * status Active), the published Agent Card badge `agentWallet`, and the
 * hosted badge-check (owner_matches / hash_matches / badge_valid = true).
 * This is the owner of token #1004 AND the provider recipient: the two
 * roles name the same account for this token, by design. It is NOT the
 * sender (32Vs…) and NOT the sponsor.
 *
 * The registry's `agent_wallet` (4dWn…) is the token's on-chain owner
 * account. It is NOT the wallet record's `account_address` (32Vs…):
 * that is the separately provisioned embedded sender for token 1004 —
 * a different account in a different role. The two addresses name
 * different things; neither substitutes for the other, and this comment
 * changing does not change any identity.
 *
 * It is an operator-supplied value, never a silent default: the resource
 * server and the onboarding script still require explicit configuration.
 */
export const PROVIDER_PAY_TO = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';

export function isSameAccount(a: unknown, b: unknown): boolean {
  // Concordium account addresses are case-sensitive base58: a case-variant
  // names a different account (or no account at all), so the comparison is
  // byte-exact after trimming surrounding whitespace. Case folding here
  // previously accepted a case-variant of the agreed recipient as the
  // recipient itself.
  return typeof a === 'string' && typeof b === 'string' && a.trim() === b.trim();
}

export function isOperatorGrantor(address: unknown): boolean {
  return isSameAccount(address, OPERATOR_GRANTOR);
}

export function isSponsor(address: unknown): boolean {
  return isSameAccount(address, SPONSOR_FEE_PAYER);
}

/**
 * Fail-closed validator for a candidate provider payTo. Returns null when
 * acceptable, otherwise a reason naming the rejected role.
 *
 * Deliberately no owner rejection: the owner of token #1004 IS the
 * agreed provider recipient, so rejecting "the owner" would reject the
 * correct payTo. The rejections that stand are the accounts that must
 * never receive provider payments: the operator grantor, the sponsor /
 * fee payer, and the retired historical recipient.
 */
export function providerPayToProblem(payTo: unknown): string | null {
  if (typeof payTo !== 'string' || payTo.trim().length === 0) return 'provider payTo is not configured';
  if (isOperatorGrantor(payTo)) return 'provider payTo is the operator grantor';
  if (isSponsor(payTo)) return 'provider payTo is the sponsor / fee payer';
  if (isSameAccount(payTo, RETIRED_HISTORICAL_PAY_TO)) return 'provider payTo is the retired historical payTo';
  return null;
}

/**
 * Fail-closed check for a configured provider payTo: the value must be
 * the single agreed provider recipient, not merely a well-formed address
 * in no forbidden role.
 *
 * The role check above is not enough on its own: it rejects the grantor,
 * the sponsor, and the retired recipient, but it accepts any other
 * well-formed address, so a launcher literal that names a different
 * account would pass it. The comparison against PROVIDER_PAY_TO is the
 * deciding check. A launcher that serves payments to two different
 * recipients depending on which process answers, or to a recipient
 * nobody agreed, can silently route a real payment to the wrong
 * account; this guard refuses that configuration instead of rewriting
 * it. It never changes an address and never supplies a fallback: an
 * absent, mismatched, or wrong-role value is a startup refusal, and
 * the operator fixes it by setting AGENTTRUST_X402_PAY_TO explicitly.
 */
export function agreedPayToProblem(payTo: unknown): string | null {
  const roleProblem = providerPayToProblem(payTo);
  if (roleProblem !== null) return roleProblem;
  if (!isSameAccount(payTo, PROVIDER_PAY_TO)) return 'provider payTo does not match the agreed provider recipient';
  return null;
}

/** Throwing form of `agreedPayToProblem`, for launcher startup guards. */
export function assertAgreedPayTo(payTo: unknown): void {
  const problem = agreedPayToProblem(payTo);
  if (problem !== null) {
    throw new Error(`refusing to start: ${problem} — set AGENTTRUST_X402_PAY_TO to the agreed provider recipient`);
  }
}
