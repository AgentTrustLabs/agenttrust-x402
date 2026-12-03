/**
 * Single-payment amount ceiling (product policy).
 *
 * The standard payment amount is 1 microCCD — the only priced skill
 * (`reverse_text`) charges 1 microCCD, and every live payment to date
 * is 1 microCCD. A single payment above the ceiling is refused in the
 * payment path itself, so a misconfigured or over-generous per-grant
 * cap can never authorize one large payment on its own. Per-grant caps
 * (per-transaction / daily / period) still apply underneath the ceiling;
 * funding amounts are not payments and are never capped here.
 *
 * The ceiling is a named constant with a conservative default, enforced
 * at the requirement-validation layer, the provider-challenge parse
 * layer, and the settlement gate. It is overridable ONLY through
 * explicit operator configuration: the
 * `AGENTTRUST_MAX_SINGLE_PAYMENT_MICRO_CCD` environment variable (a
 * positive integer string in microCCD). An unset or empty value keeps
 * the default; a malformed value fails closed (callers refuse the
 * payment, launchers refuse to start). Nothing in code silently raises
 * it to fit a fixture or a caller.
 */

export const DEFAULT_MAX_SINGLE_PAYMENT_MICRO_CCD = 1n;

/** Environment variable that overrides the single-payment ceiling. */
export const MAX_SINGLE_PAYMENT_ENV_VAR = 'AGENTTRUST_MAX_SINGLE_PAYMENT_MICRO_CCD';

/**
 * Resolve the effective single-payment ceiling in microCCD. Reads the
 * operator override on every call (no caching), so a test may set and
 * clear the variable around one call. Throws on a malformed override
 * so the caller fails closed instead of paying under a misread limit.
 */
export function resolveMaxSinglePaymentMicroCcd(env: NodeJS.ProcessEnv = process.env): bigint {
  const raw = env[MAX_SINGLE_PAYMENT_ENV_VAR];
  if (raw === undefined || raw.trim() === '') return DEFAULT_MAX_SINGLE_PAYMENT_MICRO_CCD;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `${MAX_SINGLE_PAYMENT_ENV_VAR} must be a positive integer string in microCCD, got "${raw}"`,
    );
  }
  const value = BigInt(trimmed);
  if (value <= 0n) {
    throw new Error(`${MAX_SINGLE_PAYMENT_ENV_VAR} must be greater than zero, got "${raw}"`);
  }
  return value;
}

/**
 * True when `amountMicroCcd` (a digit string already validated by the
 * caller) exceeds the ceiling. Unparseable input counts as exceeding:
 * it must never slip past as a payment.
 */
export function exceedsSinglePaymentCeiling(amountMicroCcd: string, ceiling: bigint): boolean {
  let amount: bigint;
  try {
    amount = BigInt(amountMicroCcd);
  } catch {
    return true;
  }
  return amount > ceiling;
}
