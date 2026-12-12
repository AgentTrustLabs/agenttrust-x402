/**
 * Pairing-server facilitator selection (fail-closed).
 *
 * Exactly two configurations exist:
 *   - `AGENTTRUST_FACILITATOR_URL` set → the real HTTP facilitator
 *     (`createHttpFacilitator`): verify + settle go to that URL.
 *     This is the mode a checkout settles a real transaction through.
 *   - `AGENTTRUST_X402_MOCK_FACILITATOR=1` → the explicit mock
 *     (`mockFacilitator('ok')`, staging rehearsal only). The mock
 *     never touches a chain: its settlements are simulated
 *     (`simulated: true`), no spending is recorded from them, and no
 *     receipt carries an explorer URL for its derived hash.
 *
 * With neither set the launcher refuses to start instead of silently
 * settling through a mock. A malformed URL refuses startup the same
 * way. There is no default, no fallback, and no silent mock.
 *
 * Setting BOTH the URL and the mock flag is a configuration error: the
 * mock can never win over a configured URL, so the ambiguity is refused
 * instead of resolved silently.
 *
 * The URL is resolved through `resolveFacilitatorConfig`
 * (`src/x402/facilitatorConfig.ts`) with `AGENTTRUST_ENV`, so the
 * pairing server obeys the same staging/production port gate as every
 * other launcher: a staging deployment cannot reach the production
 * facilitator on 8787 by accident.
 *
 * When the selection is HTTP and `AGENTTRUST_FACILITATOR_SETTLE_TOKEN`
 * is set, the token is attached as a bearer for `/verify` and `/settle`
 * (the facilitator gates both). The token value is never logged; the
 * launcher logs only whether one is configured, and verifies it against
 * the facilitator at startup.
 */

import { createHttpFacilitator } from '../payments/x402Sdk.js';
import type { ConsumerFacilitator } from '../payments/x402.js';
import { mockFacilitator } from '../commerce/simulation.js';
import { resolveFacilitatorConfig } from '../x402/facilitatorConfig.js';
import { resolveSettleToken } from '../x402/settleToken.js';
import { probeFacilitatorHealth, type FacilitatorModeInfo } from '../a2a/externalPayment.js';

export type PairingFacilitatorSelection = { kind: 'http'; url: string } | { kind: 'mock' };

export const MOCK_FACILITATOR_ENV = 'AGENTTRUST_X402_MOCK_FACILITATOR';
export const FACILITATOR_URL_ENV = 'AGENTTRUST_FACILITATOR_URL';
export const FACILITATOR_ENV_ENV = 'AGENTTRUST_ENV';
export const SETTLE_TOKEN_ENV = 'AGENTTRUST_FACILITATOR_SETTLE_TOKEN';

/**
 * Resolve which facilitator the pairing server settles through.
 * Throws on an unconfigured, ambiguous, or malformed selection — the
 * caller refuses startup with the message.
 */
export function resolvePairingFacilitator(env: NodeJS.ProcessEnv): PairingFacilitatorSelection {
  const url = (env[FACILITATOR_URL_ENV] ?? '').trim();
  const mockFlag = (env[MOCK_FACILITATOR_ENV] ?? '').trim() === '1';
  if (url !== '' && mockFlag) {
    throw new Error(
      `ambiguous facilitator configuration: both ${FACILITATOR_URL_ENV} and ${MOCK_FACILITATOR_ENV}=1 are set. ` +
        'Unset one of them: the mock is only for staging rehearsal and never wins over a configured URL.',
    );
  }
  if (url !== '') {
    const config = resolveFacilitatorConfig({ environment: env[FACILITATOR_ENV_ENV], facilitatorUrl: url });
    return { kind: 'http', url: config.url };
  }
  if (mockFlag) return { kind: 'mock' };
  throw new Error(
    `pairing facilitator is not configured: set ${FACILITATOR_URL_ENV} to the facilitator to settle through (real mode), ` +
      `or ${MOCK_FACILITATOR_ENV}=1 for the explicit mock (staging rehearsal only — the mock never settles a real transaction)`,
  );
}

/**
 * The bearer token for the facilitator's gated /verify and /settle, or
 * null when unset (mock mode, or a facilitator without a token gate).
 * Throws when a token is set in mock mode together with the explicit
 * mock flag, because a mock never contacts a facilitator.
 */
export function resolvePairingSettleToken(env: NodeJS.ProcessEnv, selection: PairingFacilitatorSelection): string | null {
  if (selection.kind === 'mock') {
    // Mock mode ignores any token (documented, not an error) exactly like
    // the resource server: no facilitator is contacted.
    return resolveSettleToken(env[SETTLE_TOKEN_ENV], 'mock');
  }
  const raw = env[SETTLE_TOKEN_ENV];
  return raw === undefined || raw.trim() === '' ? null : resolveSettleToken(raw, 'real');
}

/**
 * Build the pairing server's facilitator from the environment, plus
 * the selection (for the startup log). Throws when unconfigured.
 */
export function createPairingFacilitator(env: NodeJS.ProcessEnv): {
  facilitator: ConsumerFacilitator;
  selection: PairingFacilitatorSelection;
  settleToken: string | null;
} {
  const selection = resolvePairingFacilitator(env);
  const settleToken = resolvePairingSettleToken(env, selection);
  const facilitator =
    selection.kind === 'http'
      ? createHttpFacilitator({
          url: selection.url,
          ...(settleToken ? { settleToken } : {}),
        })
      : mockFacilitator('ok');
  return { facilitator, selection, settleToken };
}

/**
 * Mode probe for the external paid-task flow, bound to the facilitator
 * this process actually settles through. The explicit mock selection
 * probes as mock without any network contact. An HTTP selection probes
 * that facilitator's own `/healthz`: a real facilitator is reported as
 * real, one reporting mock stays mock, and an unreachable or
 * unrecognisable answer is `unknown` — the caller fails closed on
 * anything that is not `real`, so a misconfigured facilitator surfaces
 * as itself instead of being masked as a mock.
 */
export function createFacilitatorModeProbe(
  selection: PairingFacilitatorSelection,
  fetchImpl: typeof fetch = fetch,
): () => Promise<FacilitatorModeInfo> {
  if (selection.kind === 'mock') {
    return async () => ({
      mode: 'mock',
      canSign: false,
      settleAuthConfigured: false,
      reason: 'explicit in-process mock facilitator — it never settles a real transaction',
    });
  }
  const url = selection.url;
  return () => probeFacilitatorHealth(url, fetchImpl);
}
