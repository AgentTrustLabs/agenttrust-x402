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
 * This module selects and constructs the facilitator only. It never
 * configures a settle token or a sponsor signing service — flipping
 * a live facilitator to real mode is a separate operator decision.
 */

import { createHttpFacilitator } from '../payments/x402Sdk.js';
import type { ConsumerFacilitator } from '../payments/x402.js';
import { mockFacilitator } from '../commerce/simulation.js';

export type PairingFacilitatorSelection = { kind: 'http'; url: string } | { kind: 'mock' };

export const MOCK_FACILITATOR_ENV = 'AGENTTRUST_X402_MOCK_FACILITATOR';
export const FACILITATOR_URL_ENV = 'AGENTTRUST_FACILITATOR_URL';

/**
 * Resolve which facilitator the pairing server settles through.
 * Throws on an unconfigured or malformed selection — the caller
 * refuses startup with the message.
 */
export function resolvePairingFacilitator(env: NodeJS.ProcessEnv): PairingFacilitatorSelection {
  const url = (env[FACILITATOR_URL_ENV] ?? '').trim();
  if (url !== '') {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`invalid ${FACILITATOR_URL_ENV}: not a URL: '${url}'`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`invalid ${FACILITATOR_URL_ENV}: scheme must be http or https, got '${parsed.protocol}'`);
    }
    return { kind: 'http', url: url.replace(/\/+$/, '') };
  }
  if ((env[MOCK_FACILITATOR_ENV] ?? '').trim() === '1') return { kind: 'mock' };
  throw new Error(
    `pairing facilitator is not configured: set ${FACILITATOR_URL_ENV} to the facilitator to settle through (real mode), ` +
      `or ${MOCK_FACILITATOR_ENV}=1 for the explicit mock (staging rehearsal only — the mock never settles a real transaction)`,
  );
}

/**
 * Build the pairing server's facilitator from the environment, plus
 * the selection (for the startup log). Throws when unconfigured.
 */
export function createPairingFacilitator(env: NodeJS.ProcessEnv): {
  facilitator: ConsumerFacilitator;
  selection: PairingFacilitatorSelection;
} {
  const selection = resolvePairingFacilitator(env);
  const facilitator =
    selection.kind === 'http' ? createHttpFacilitator({ url: selection.url }) : mockFacilitator('ok');
  return { facilitator, selection };
}
