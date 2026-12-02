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
  return typeof a === 'string' && typeof b === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase();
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
