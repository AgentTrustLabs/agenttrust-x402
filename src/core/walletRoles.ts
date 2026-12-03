/**
 * Canonical wallet roles (operator correction, Testnet only).
 *
 *  3o2g… = OWNER PRIMARY wallet: identity, ownership, authorization and
 *          recovery control. It is never Agent A's payment sender and is
 *          never, by itself, a provider/payTo recipient.
 *  3dX7… = RETIRED historical x402 payTo (pre-correction recipient). It is
 *          never an owner — the role table lists it UNBINDABLE —
 *          and it must never be configured as the owner primary account.
 *  3xRV… = sponsor / fee payer.
 *  Agent A = a separately provisioned account with its own signing key.
 *  Provider recipient = UNVERIFIED until independently established from
 *          actual provider configuration plus account evidence. Never
 *          default it to the owner wallet.
 *
 * Historical finalized transactions may name the owner wallet as recipient;
 * that is a historical fact, not a provider-recipient default.
 */

export const OWNER_PRIMARY_WALLET = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
/** Retired historical x402 payTo — never an owner, never a provider recipient. */
export const RETIRED_HISTORICAL_PAY_TO = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
export const SPONSOR_FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';

/**
 * Verified provider payment-routing wallet for svc_agenttrust_x402.
 * Independent Testnet evidence (read-only): CIS-8004 token 1004
 * `get_agent_wallet` + `agent_of` (agent_wallet = owner_account = 4dWn…,
 * status Active), the published Agent Card badge `agentWallet`, and the
 * hosted badge-check (owner_matches / hash_matches / badge_valid = true).
 * This is NOT the owner primary wallet and NOT the sponsor.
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

export function isOwnerPrimary(address: unknown): boolean {
  return isSameAccount(address, OWNER_PRIMARY_WALLET);
}

export function isSponsor(address: unknown): boolean {
  return isSameAccount(address, SPONSOR_FEE_PAYER);
}

/**
 * Fail-closed validator for a candidate provider payTo. Returns null when
 * acceptable, otherwise a reason naming the rejected role.
 */
export function providerPayToProblem(payTo: unknown): string | null {
  if (typeof payTo !== 'string' || payTo.trim().length === 0) return 'provider payTo is not configured';
  if (isOwnerPrimary(payTo)) return 'provider payTo is the owner primary wallet';
  if (isSponsor(payTo)) return 'provider payTo is the sponsor / fee payer';
  if (isSameAccount(payTo, RETIRED_HISTORICAL_PAY_TO)) return 'provider payTo is the retired historical payTo';
  return null;
}

/**
 * Fail-closed check for a configured provider payTo: the value must be
 * the single agreed provider recipient, not merely a well-formed address
 * in no forbidden role.
 *
 * The role check above is not enough on its own: it rejects the owner,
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
