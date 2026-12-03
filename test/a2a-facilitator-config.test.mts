/**
 * Facilitator staging/production separation tests.
 *
 * `resolveFacilitatorConfig` (`src/x402/facilitatorConfig.ts`) is pure
 * (no I/O, no environment access): the staging/production boundary is
 * enforced at config resolution, before any network contact. These
 * tests pin the boundary:
 *
 *   - staging + the production facilitator port (8787) is refused;
 *   - an undeclared environment + 8787 is refused (no silent default);
 *   - local + 8787 and production + 8787 are allowed (explicit);
 *   - a missing facilitator URL is refused (there is no default);
 *   - a malformed URL is refused.
 *
 * The 8787 strings below are refusal assertions only — nothing here
 * connects to any facilitator.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/a2a-facilitator-config.test.mts
 */

import { eq, ok } from './helpers.mjs';
import {
  resolveFacilitatorConfig,
  resolveFacilitatorConfigFromEnv,
  FacilitatorConfigError,
  STAGING_FACILITATOR_URL,
  LOCAL_FACILITATOR_URL,
} from '../src/x402/facilitatorConfig.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function throwsConfigError(fn: () => unknown, label: string): Error {
  try {
    fn();
  } catch (e) {
    ok(e instanceof FacilitatorConfigError, `${label}: throws FacilitatorConfigError (got ${String(e)})`);
    return e as Error;
  }
  throw new Error(`${label}: expected a FacilitatorConfigError, nothing was thrown`);
}

test('staging + 8787 refused (staging must never reach the production facilitator)', () => {
  const err = throwsConfigError(
    () => resolveFacilitatorConfig({ environment: 'staging', facilitatorUrl: 'http://127.0.0.1:8787' }),
    'staging + 8787',
  );
  ok(err.message.includes('8787'), `refusal names the production port (got: ${err.message})`);
});

test('unset env + 8787 refused (no silent default to the production facilitator)', () => {
  const err = throwsConfigError(
    () => resolveFacilitatorConfig({ facilitatorUrl: 'http://127.0.0.1:8787' }),
    'unset env + 8787',
  );
  ok(err.message.includes('8787'), `refusal names the production port (got: ${err.message})`);
  const errFromEnv = throwsConfigError(
    () => resolveFacilitatorConfigFromEnv({ AGENTTRUST_FACILITATOR_URL: 'http://127.0.0.1:8787' }),
    'unset env + 8787 (from env)',
  );
  ok(errFromEnv.message.includes('8787'), 'env-path refusal names the production port');
});

test('local + 8787 allowed (explicit local development)', () => {
  const resolved = resolveFacilitatorConfig({ environment: 'local', facilitatorUrl: 'http://127.0.0.1:8787' });
  eq(resolved.environment, 'local', 'environment resolves to local');
  eq(resolved.url, 'http://127.0.0.1:8787', 'URL resolves unchanged');
});

test('production + 8787 allowed (explicit production facilitator)', () => {
  const resolved = resolveFacilitatorConfig({ environment: 'production', facilitatorUrl: 'http://127.0.0.1:8787' });
  eq(resolved.environment, 'production', 'environment resolves to production');
  eq(resolved.url, 'http://127.0.0.1:8787', 'URL resolves unchanged');
});

test('staging + its own facilitator (8788) allowed — positive control', () => {
  const resolved = resolveFacilitatorConfig({ environment: 'staging', facilitatorUrl: STAGING_FACILITATOR_URL });
  eq(resolved.environment, 'staging', 'environment resolves to staging');
  eq(resolved.url, 'http://127.0.0.1:8788', 'staging URL resolves unchanged');
});

test('missing facilitator URL refused (there is no default)', () => {
  for (const environment of ['local', 'staging', 'production', undefined] as const) {
    const err = throwsConfigError(
      () => resolveFacilitatorConfig({ environment, facilitatorUrl: undefined }),
      `missing URL (env=${environment ?? 'unset'})`,
    );
    ok(err.message.includes('required'), `refusal says the URL is required (got: ${err.message})`);
  }
  const errFromEnv = throwsConfigError(
    () => resolveFacilitatorConfigFromEnv({ AGENTTRUST_ENV: 'local' }),
    'missing URL (from env)',
  );
  ok(errFromEnv.message.includes('required'), 'env-path refusal says the URL is required');
});

test('malformed URL refused', () => {
  for (const bad of ['not-a-url', 'ftp://127.0.0.1:8787', 'http://127.0.0.1:8787/path', 'http://user:pass@127.0.0.1:8787', 'http://127.0.0.1:8787?x=1', 'http://[::1', '']) {
    throwsConfigError(
      () => resolveFacilitatorConfig({ environment: 'local', facilitatorUrl: bad }),
      `malformed URL ${JSON.stringify(bad)}`,
    );
  }
});

test('environment is case-insensitive and whitespace-tolerant; unknown env refused', () => {
  const resolved = resolveFacilitatorConfig({ environment: '  LOCAL ', facilitatorUrl: LOCAL_FACILITATOR_URL });
  eq(resolved.environment, 'local', 'LOCAL with whitespace resolves to local');
  throwsConfigError(
    () => resolveFacilitatorConfig({ environment: 'dev', facilitatorUrl: LOCAL_FACILITATOR_URL }),
    'unknown env dev',
  );
});

// ── runner ──────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (e) {
    failed++;
    console.error(`FAIL - ${name}\n  ${(e as Error).message}`);
  }
}
console.log(`\na2a-facilitator-config: ${passed} passed, ${failed} failed (${tests.length} total)`);
process.exit(failed ? 1 : 0);
