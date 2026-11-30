/**
 * Facilitator settle-token resolution for the x402 resource server.
 *
 * The facilitator gates POST /verify and POST /settle behind a bearer
 * token (services/facilitator/src/auth.ts `buildSettleAuth`); the
 * resource server is the legitimate caller and must present it as
 * `Authorization: Bearer <token>` on every facilitator request.
 *
 * Sourcing is `process.env` only. The token is delivered to the service
 * via its systemd EnvironmentFile
 * (`deploy/systemd/agenttrust-resource.service` →
 * `/home/agenttrust/.agenttrust/resource.env`), so the code never reads
 * an env file and cannot identify one at runtime. Honest consequence:
 * the code CANNOT verify that file is mode 0600 or owned by the
 * service UID — that stays a deployment-time preflight check, not a
 * runtime check, and nothing here pretends otherwise. There is no
 * `*_FILE` override.
 *
 * Fail-closed rules (enforced by the launcher before any probe or
 * network I/O, so an unset-token run fails with the token error even
 * against a dead facilitator):
 *
 *   - real mode + unset (undefined, empty, or whitespace-only) → throw.
 *   - real mode + malformed → throw. The shape is the server's exact
 *     token shape (`SETTLE_TOKEN_RE`, kept identical to the
 *     facilitator's `TOKEN_RE` — if the server ever changes it, this
 *     must change with it). A set value is NOT trimmed before testing:
 *     a whitespace-padded token is malformed and fails closed.
 *   - mock mode → return null. The token is NOT required and NOT used:
 *     mock mode never contacts a facilitator, so a token set in mock
 *     mode is ignored (documented, not an error).
 *
 * Error messages name only `AGENTTRUST_FACILITATOR_SETTLE_TOKEN` and
 * the shape failure (unset / malformed). They never include the value,
 * its length, or any substring of it.
 *
 * Well-formed is not the same as accepted: the launcher also verifies
 * the token against the facilitator at startup
 * (`verifySettleTokenAccepted`, an empty-body POST /verify — the gate
 * runs before the body is read, so 401/403 means rejection and any
 * other status means acceptance). A token the facilitator rejects
 * fails caller startup before any payment is attempted.
 */

/**
 * The exact token shape the facilitator accepts (services/facilitator/
 * src/auth.ts `TOKEN_RE`). 16–512 chars from the URL-safe base64-ish
 * alphabet plus `=` padding. Keep identical to the server's regex.
 */
export const SETTLE_TOKEN_RE: RegExp = /^[A-Za-z0-9._~+/=-]{16,512}$/;

import type { FacilitatorMode } from './resourceServer.js';

export function resolveSettleToken(raw: string | undefined, mode: 'real'): string;
export function resolveSettleToken(raw: string | undefined, mode: 'mock'): null;
export function resolveSettleToken(raw: string | undefined, mode: FacilitatorMode): string | null {
  if (mode === 'mock') return null;
  if (raw === undefined || raw.trim() === '') {
    throw new Error(
      'AGENTTRUST_FACILITATOR_SETTLE_TOKEN is required in real mode: ' +
        'the facilitator gates POST /verify and POST /settle behind a bearer token, ' +
        'and the resource server cannot pay without one. ' +
        'Set it to the shared secret (see deploy/systemd/agenttrust-resource.service).',
    );
  }
  if (!SETTLE_TOKEN_RE.test(raw)) {
    throw new Error(
      'AGENTTRUST_FACILITATOR_SETTLE_TOKEN is malformed: ' +
        'it must match the facilitator token shape (16–512 characters, ' +
        'letters, digits, and . _ ~ + / = - only, no surrounding whitespace).',
    );
  }
  return raw;
}

export interface SettleTokenVerification {
  /** True when the facilitator accepted the credential. */
  ok: boolean;
  /** HTTP status of the verification request, null when no response arrived. */
  status: number | null;
  /** Short reason, naming the outcome only — never the token value. */
  reason: string;
}

/**
 * Verify the configured token is actually ACCEPTED by the facilitator,
 * not merely well-formed.
 *
 * `GET /supported` is unauthenticated by design, so a successful probe
 * proves nothing about the credential. This sends `POST /verify` with
 * an empty body and the bearer token: the facilitator's gate runs
 * before the body is read, so a 401/403 means the credential was
 * rejected, while any other status (400 for the empty body, 200) means
 * the gate passed and the token is accepted. No payment is attempted:
 * the empty body never reaches settlement, and a 400 is the expected
 * "accepted" answer for it. Callers run this at startup, before any
 * payment, so a mismatched token fails startup with a clear error
 * instead of failing the first payment.
 *
 * The reason names only the outcome (rejected / unreachable / the HTTP
 * status). It never includes the token value, its length, or any
 * substring of it.
 */
export async function verifySettleTokenAccepted(
  opts: {
    url: string;
    token: string;
    timeoutMs?: number;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<SettleTokenVerification> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const url = `${opts.url.replace(/\/+$/, '')}/verify`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${opts.token}` },
        signal: ac.signal,
      });
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      return {
        ok: false,
        status: null,
        reason: `facilitator unreachable during settle-token verification (${(e as Error).name === 'AbortError' ? 'timeout' : msg})`,
      };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        status: res.status,
        reason: `facilitator rejected the settle token (HTTP ${res.status})`,
      };
    }
    return { ok: true, status: res.status, reason: 'facilitator accepted the settle token' };
  } finally {
    clearTimeout(timer);
  }
}
