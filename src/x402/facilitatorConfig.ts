/**
 * Staging facilitator isolation — facilitator URL configuration.
 *
 * The verified production boundary (Runtime Integration sprint, 2026-11-23):
 * the production facilitator listens on `127.0.0.1:8787` and the staging
 * pairing server defaulted to it whenever `AGENTTRUST_FACILITATOR_URL`
 * was absent — so a staging deployment silently probed and paid through
 * production. There was no staging facilitator at all.
 *
 * This module is the single place that resolves a facilitator URL for
 * every deployment launcher (`scripts/pairing-server.mts`,
 * `scripts/x402-resource-server.mts`, `scripts/a2a-server.mts`). It is
 * pure (no I/O), so the rule is unit-testable without spawning a server.
 *
 * Fail-closed rules:
 *
 *   1. `AGENTTRUST_FACILITATOR_URL` is REQUIRED. There is no default to
 *      `127.0.0.1:8787` (or anywhere else) in any launcher. A missing
 *      URL refuses startup with an error naming the variable.
 *   2. The URL must be a well-formed absolute `http:`/`https:` URL with
 *      a host, no credentials, no query/fragment, and a root path only
 *      (the facilitator is addressed at its root; `/supported`,
 *      `/verify`, `/settle` are appended by the client). Anything else
 *      refuses startup.
 *   3. Port 8787 is the production facilitator's port. A URL on port
 *      8787 is usable ONLY when the deployment environment is
 *      explicitly declared `local` or `production`:
 *        - `AGENTTRUST_ENV=staging` + port 8787 → refused. Staging
 *          must use its own facilitator (e.g. `http://127.0.0.1:8788`).
 *        - `AGENTTRUST_ENV` unset + port 8787 → refused. An undeclared
 *          environment may not reach the production endpoint; declare
 *          `AGENTTRUST_ENV=local` explicitly, or point at a
 *          non-production facilitator.
 *        - `AGENTTRUST_ENV=local` / `production` + port 8787 → allowed.
 *      The gate is on the port, not the host: any host on port 8787 is
 *      treated as the production endpoint (the facilitator is reached
 *      through its port on the deployment host, loopback or otherwise).
 *   4. `AGENTTRUST_ENV`, when set, must be exactly `local`, `staging`,
 *      or `production` (case-insensitive, whitespace ignored). Any
 *      other value refuses startup naming the variable.
 *
 * The only way a staging deployment can reach the production facilitator
 * is an explicit, deliberate misdeclaration (`AGENTTRUST_ENV=local` or
 * `production` in a staging env file). There is no silent path: no
 * default, no fallback, no omitted variable leads to port 8787.
 *
 * The facilitator's own `FACILITATOR_PORT` default (8787, in
 * `services/facilitator/src/config.ts`) is unchanged: the facilitator
 * is the service itself, and a staging facilitator is given its own
 * port explicitly (`FACILITATOR_PORT=8788`) in its env file
 * (`deploy/staging/facilitator.env.example`). A staging facilitator
 * started without that variable would try to bind 8787 and fail with
 * EADDRINUSE while production is running — loud, not silent.
 *
 * Operator tools that take an explicit URL on the command line
 * (`scripts/facilitator-probe.mts`, `scripts/facilitator-compat.mts`,
 * `scripts/x402-pay.mts`) and the Testnet E2E runner
 * (`scripts/a2a-testnet-e2e.mts`, whose 8787 default is the documented
 * real-facilitator target for the operator-approved 1-microCCD run)
 * are NOT routed through this module: they are explicit operator
 * invocations, not deployments, and their defaults are documented
 * where they are used. See the isolation doc for the full trace.
 */

/** Deployment environment, declared by `AGENTTRUST_ENV`. */
export type DeploymentEnvironment = 'local' | 'staging' | 'production';

/** The production facilitator's port. Staging must never use it. */
export const PRODUCTION_FACILITATOR_PORT = 8787;

/** The recommended staging facilitator endpoint (port 8788, free on the VPS). */
export const STAGING_FACILITATOR_URL = 'http://127.0.0.1:8788';

/** The local-dev facilitator endpoint (used only as an example in errors). */
export const LOCAL_FACILITATOR_URL = 'http://127.0.0.1:8787';

const ENVIRONMENTS = new Set<string>(['local', 'staging', 'production']);

export class FacilitatorConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FacilitatorConfigError';
  }
}

/** Inputs to the facilitator configuration resolver. */
export interface FacilitatorConfigInput {
  /** Value of `AGENTTRUST_ENV` (undeclared when undefined/empty). */
  environment?: string;
  /**
   * The explicit facilitator URL: the `--facilitator-url` flag when
   * given, else `AGENTTRUST_FACILITATOR_URL`. There is no default.
   */
  facilitatorUrl?: string;
}

/** A resolved facilitator configuration. */
export interface ResolvedFacilitatorConfig {
  /** The declared environment, or `null` when `AGENTTRUST_ENV` is unset. */
  environment: DeploymentEnvironment | null;
  /** The normalized facilitator base URL (no trailing slash, no path). */
  url: string;
}

function parseEnvironment(raw?: string): DeploymentEnvironment | null {
  const value = raw?.trim().toLowerCase();
  if (value === undefined || value === '') return null;
  if (!ENVIRONMENTS.has(value)) {
    throw new FacilitatorConfigError(
      `AGENTTRUST_ENV must be 'local', 'staging', or 'production' (got ${JSON.stringify(raw)}). ` +
        'Staging must declare AGENTTRUST_ENV=staging; local development declares AGENTTRUST_ENV=local.',
    );
  }
  return value as DeploymentEnvironment;
}

function missingUrlError(environment: DeploymentEnvironment | null): FacilitatorConfigError {
  if (environment === 'staging') {
    return new FacilitatorConfigError(
      'AGENTTRUST_FACILITATOR_URL is required when AGENTTRUST_ENV=staging. ' +
        `Staging must use its own facilitator (e.g. ${STAGING_FACILITATOR_URL}) and must never ` +
        'fall back to the production facilitator (http://127.0.0.1:8787). ' +
        'Set AGENTTRUST_FACILITATOR_URL in the staging env file.',
    );
  }
  if (environment === 'production') {
    return new FacilitatorConfigError(
      'AGENTTRUST_FACILITATOR_URL is required when AGENTTRUST_ENV=production. ' +
        'Name the production facilitator explicitly (e.g. http://127.0.0.1:8787); ' +
        'there is no implicit default.',
    );
  }
  return new FacilitatorConfigError(
    'AGENTTRUST_FACILITATOR_URL is required — there is no default facilitator URL. ' +
      `Local development uses ${LOCAL_FACILITATOR_URL} (declare AGENTTRUST_ENV=local); ` +
      `staging uses its own facilitator (e.g. ${STAGING_FACILITATOR_URL}, with AGENTTRUST_ENV=staging).`,
  );
}

/**
 * Resolve the facilitator configuration from an explicit URL and an
 * optional environment declaration. Throws `FacilitatorConfigError`
 * (fail-closed) when the URL is missing, malformed, or would let a
 * staging/undeclared deployment reach the production facilitator.
 * Pure: no I/O, no environment access — pass values in, get a config
 * (or a throw) out.
 */
export function resolveFacilitatorConfig(input: FacilitatorConfigInput): ResolvedFacilitatorConfig {
  const environment = parseEnvironment(input.environment);

  const rawUrl = input.facilitatorUrl?.trim();
  if (rawUrl === undefined || rawUrl === '') {
    throw missingUrlError(environment);
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new FacilitatorConfigError(
      `AGENTTRUST_FACILITATOR_URL is not a valid URL: ${JSON.stringify(rawUrl)}. ` +
        'It must be an absolute http(s) URL, e.g. http://127.0.0.1:8788.',
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new FacilitatorConfigError(
      `AGENTTRUST_FACILITATOR_URL must use http: or https: (got ${parsed.protocol}).`,
    );
  }
  if (parsed.hostname === '') {
    throw new FacilitatorConfigError(
      `AGENTTRUST_FACILITATOR_URL must name a host: ${JSON.stringify(rawUrl)}.`,
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new FacilitatorConfigError(
      'AGENTTRUST_FACILITATOR_URL must not contain credentials (username/password in the URL).',
    );
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new FacilitatorConfigError(
      'AGENTTRUST_FACILITATOR_URL must not contain a query string or fragment.',
    );
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new FacilitatorConfigError(
      `AGENTTRUST_FACILITATOR_URL must address the facilitator root (got path ${JSON.stringify(parsed.pathname)}). ` +
        'The client appends /supported, /verify, and /settle itself.',
    );
  }

  // Production-port gate: port 8787 is the production facilitator.
  // It is usable only when the deployment environment is explicitly
  // declared `local` or `production`. Staging — or an undeclared
  // environment — must never reach it.
  if (parsed.port === String(PRODUCTION_FACILITATOR_PORT)) {
    if (environment === 'staging') {
      throw new FacilitatorConfigError(
        `AGENTTRUST_FACILITATOR_URL ${JSON.stringify(rawUrl)} uses port ${PRODUCTION_FACILITATOR_PORT} — ` +
          'the production facilitator port. AGENTTRUST_ENV=staging must use its own facilitator ' +
          `(e.g. ${STAGING_FACILITATOR_URL}) and must never point at production.`,
      );
    }
    if (environment === null) {
      throw new FacilitatorConfigError(
        `AGENTTRUST_FACILITATOR_URL ${JSON.stringify(rawUrl)} uses port ${PRODUCTION_FACILITATOR_PORT} — ` +
          'the production facilitator port — but AGENTTRUST_ENV is not set. ' +
          'Set AGENTTRUST_ENV=local explicitly to use the local facilitator on 8787, ' +
          `or point AGENTTRUST_FACILITATOR_URL at a non-production facilitator (staging: ${STAGING_FACILITATOR_URL}).`,
      );
    }
  }

  return { environment, url: parsed.origin };
}

/**
 * Resolve the facilitator configuration from an environment-like
 * record (normally `process.env`). Reads `AGENTTRUST_ENV` and
 * `AGENTTRUST_FACILITATOR_URL`. Same fail-closed rules as
 * `resolveFacilitatorConfig`.
 */
export function resolveFacilitatorConfigFromEnv(
  env: Record<string, string | undefined>,
): ResolvedFacilitatorConfig {
  return resolveFacilitatorConfig({
    environment: env['AGENTTRUST_ENV'],
    facilitatorUrl: env['AGENTTRUST_FACILITATOR_URL'],
  });
}
