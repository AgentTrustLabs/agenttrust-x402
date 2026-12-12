/**
 * Deployment recovery env regeneration — settle credential preservation.
 *
 * `deploy/recover-deployment.sh` regenerates the four service env files
 * on every run. Real mode requires the facilitator settle-token digest
 * (`FACILITATOR_SETTLE_TOKEN_SHA256`, enforced by `buildSettleAuth` in
 * `services/facilitator/src/auth.ts`) and the resource server's matching
 * token (`AGENTTRUST_FACILITATOR_SETTLE_TOKEN`, enforced by
 * `resolveSettleToken` in `src/x402/settleToken.ts`). Regeneration must
 * preserve both from the existing env files (or take them from the
 * script's environment on a fresh host) and must refuse, before changing
 * anything, when either is missing or the pair does not match — writing
 * env files the services cannot start from is the failure this guards.
 *
 * The checks extract the credential resolution block and the
 * facilitator/resource env heredocs from the real script and execute
 * them against synthetic env files in a temp directory. The recovery
 * script itself is never run against a deployment. Synthetic values
 * only; no real credential appears here, and the extracted code must
 * never print the token or digest it resolves.
 *
 * Run: node test/recover-deployment-env.test.mjs
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, ok } from './helpers.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const SCRIPT = readFileSync(join(ROOT, 'deploy/recover-deployment.sh'), 'utf8');

const TOKEN = 'synthetic-settle-token-0123456789';
const DIGEST = createHash('sha256').update(TOKEN).digest('hex');
const PREVIOUS_TOKEN = 'synthetic-previous-token-0123456789';
const PREVIOUS_DIGEST = createHash('sha256').update(PREVIOUS_TOKEN).digest('hex');
const FUTURE_MS = String(Date.now() + 3_600_000);
const OPERATOR_EXPIRY = String(Date.now() + 7_200_000);

function extract(startMarker, endMarker, label) {
  const start = SCRIPT.indexOf(startMarker);
  ok(start >= 0, `${label}: start marker not found in recover-deployment.sh`);
  const end = SCRIPT.indexOf(endMarker, start);
  ok(end > start, `${label}: end marker not found in recover-deployment.sh`);
  return SCRIPT.slice(start, end);
}

// The pieces under test, verbatim from the script: the env-file reader,
// the credential resolution preflight, and the facilitator/resource env
// generation (heredocs plus the preserved-lines appends between them).
const readerFn = extract('env_file_value() {', '\n}\n', 'env_file_value') + '\n}\n';
const resolution = extract('# 0e. Settle credential', '\nSETTLEMENT_SHA_BEFORE=', 'credential resolution');
const generation = extract('cat > "$TMPDIR_ENV/facilitator.env"', '\nunset SETTLE_TOKEN\n', 'env generation');

/**
 * Run the extracted resolution + generation in a temp dir.
 * `existing` maps file name -> contents for the pre-existing env files;
 * `env` is the script-environment input. Returns the spawn result plus
 * the generated/existing file contents afterwards.
 */
function simulate({ existing = {}, env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'recover-env-'));
  try {
    const facilitatorEnv = join(dir, 'facilitator.env');
    const resourceEnv = join(dir, 'resource.env');
    const outDir = join(dir, 'out');
    spawnSync('mkdir', ['-p', outDir]);
    if (existing.facilitator !== undefined) writeFileSync(facilitatorEnv, existing.facilitator);
    if (existing.resource !== undefined) writeFileSync(resourceEnv, existing.resource);
    const program = [
      'set -euo pipefail',
      `log() { printf '[recover] %s\\n' "$*"; }`,
      `die() { printf '[recover] FATAL: %s\\n' "$*" >&2; exit 1; }`,
      readerFn,
      `FACILITATOR_ENV_FILE=${JSON.stringify(facilitatorEnv)}`,
      `RESOURCE_ENV_FILE=${JSON.stringify(resourceEnv)}`,
      resolution,
      `TMPDIR_ENV=${JSON.stringify(outDir)}`,
      'NETWORK=ccd:test', 'SPONSOR=synthetic-sponsor', 'SETTLEMENT_DB=/synthetic/facilitator.db',
      'AUTHZ_SOCK=/synthetic/authz.sock', 'SIGN_SOCK=/synthetic/sign.sock', 'UID_SIGNING=1103',
      'HOME_SIGNING=/synthetic/signing-home', 'PUBLIC_URL=https://example.invalid/protected',
      'CORS_ORIGINS=https://example.invalid', 'DISCOVERY_DB=/synthetic/discovery.db',
      generation,
    ].join('\n');
    const childEnv = { PATH: process.env.PATH };
    for (const [k, v] of Object.entries(env)) childEnv[k] = v;
    const r = spawnSync('bash', ['-c', program], { encoding: 'utf8', env: childEnv });
    const read = p => (existsSync(p) ? readFileSync(p, 'utf8') : null);
    return {
      status: r.status,
      stdout: r.stdout,
      stderr: r.stderr,
      generatedFacilitator: read(join(outDir, 'facilitator.env')),
      generatedResource: read(join(outDir, 'resource.env')),
      existingFacilitator: read(facilitatorEnv),
      existingResource: read(resourceEnv),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('script parses and env files install mode 0600', () => {
  const r = spawnSync('bash', ['-n', join(ROOT, 'deploy/recover-deployment.sh')], { encoding: 'utf8' });
  eq(r.status, 0, `bash -n failed: ${r.stderr}`);
  ok(SCRIPT.includes('install -m 0600 -o "$SVC_USER"'), 'env files must install mode 0600');
});

test('facilitator heredoc carries the digest, resource heredoc the token', () => {
  ok(generation.includes('FACILITATOR_SETTLE_TOKEN_SHA256=$SETTLE_TOKEN_DIGEST'),
    'facilitator.env generation must include FACILITATOR_SETTLE_TOKEN_SHA256');
  ok(generation.includes('AGENTTRUST_FACILITATOR_SETTLE_TOKEN=$SETTLE_TOKEN'),
    'resource.env generation must include AGENTTRUST_FACILITATOR_SETTLE_TOKEN');
});

test('existing digest, token, rotation pair and operator expiry are preserved', () => {
  const r = simulate({
    existing: {
      facilitator: [
        'FACILITATOR_MODE=real',
        `FACILITATOR_SETTLE_TOKEN_SHA256=${DIGEST}`,
        `FACILITATOR_SETTLE_TOKEN_PREVIOUS_SHA256=${PREVIOUS_DIGEST}`,
        `FACILITATOR_SETTLE_TOKEN_PREVIOUS_EXPIRES_AT=${FUTURE_MS}`,
        `FACILITATOR_OPERATOR_TOKEN_EXPIRES_AT=${OPERATOR_EXPIRY}`,
        '',
      ].join('\n'),
      resource: `AGENTTRUST_FACILITATOR_SETTLE_TOKEN=${TOKEN}\n`,
    },
  });
  eq(r.status, 0, `simulation failed: ${r.stderr}`);
  ok(r.generatedFacilitator.includes(`FACILITATOR_SETTLE_TOKEN_SHA256=${DIGEST}\n`), 'digest preserved');
  ok(r.generatedFacilitator.includes(`FACILITATOR_SETTLE_TOKEN_PREVIOUS_SHA256=${PREVIOUS_DIGEST}\n`), 'previous digest preserved');
  ok(r.generatedFacilitator.includes(`FACILITATOR_SETTLE_TOKEN_PREVIOUS_EXPIRES_AT=${FUTURE_MS}\n`), 'previous expiry preserved');
  ok(r.generatedFacilitator.includes(`FACILITATOR_OPERATOR_TOKEN_EXPIRES_AT=${OPERATOR_EXPIRY}\n`), 'operator expiry preserved');
  ok(r.generatedResource.includes(`AGENTTRUST_FACILITATOR_SETTLE_TOKEN=${TOKEN}\n`), 'token preserved');
  ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN), 'token value must never be printed');
  ok(!r.stdout.includes(DIGEST) && !r.stderr.includes(DIGEST), 'digest value must never be printed');
});

test('missing digest in real mode fails closed and leaves existing files untouched', () => {
  const facilitator = 'FACILITATOR_MODE=real\nFACILITATOR_PORT=8787\n';
  const resource = `AGENTTRUST_FACILITATOR_SETTLE_TOKEN=${TOKEN}\n`;
  const r = simulate({ existing: { facilitator, resource } });
  ok(r.status !== 0, 'missing digest must refuse');
  ok(r.stderr.includes('FACILITATOR_SETTLE_TOKEN_SHA256 is missing'), `clear message: ${r.stderr}`);
  eq(r.generatedFacilitator, null, 'no facilitator.env generated on refusal');
  eq(r.generatedResource, null, 'no resource.env generated on refusal');
  eq(r.existingFacilitator, facilitator, 'existing facilitator.env untouched');
  eq(r.existingResource, resource, 'existing resource.env untouched');
});

test('missing token in real mode fails closed', () => {
  const r = simulate({ existing: { facilitator: `FACILITATOR_SETTLE_TOKEN_SHA256=${DIGEST}\n` } });
  ok(r.status !== 0, 'missing token must refuse');
  ok(r.stderr.includes('AGENTTRUST_FACILITATOR_SETTLE_TOKEN is missing'), `clear message: ${r.stderr}`);
  eq(r.generatedFacilitator, null, 'no facilitator.env generated on refusal');
});

test('fresh host takes the pair from the script environment', () => {
  const r = simulate({
    env: { FACILITATOR_SETTLE_TOKEN_SHA256: DIGEST, AGENTTRUST_FACILITATOR_SETTLE_TOKEN: TOKEN },
  });
  eq(r.status, 0, `simulation failed: ${r.stderr}`);
  ok(r.generatedFacilitator.includes(`FACILITATOR_SETTLE_TOKEN_SHA256=${DIGEST}\n`), 'digest from environment');
  ok(r.generatedResource.includes(`AGENTTRUST_FACILITATOR_SETTLE_TOKEN=${TOKEN}\n`), 'token from environment');
  ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN), 'token value must never be printed');
});

test('mismatched token/digest pair fails closed', () => {
  const r = simulate({
    existing: {
      facilitator: `FACILITATOR_SETTLE_TOKEN_SHA256=${DIGEST}\n`,
      resource: 'AGENTTRUST_FACILITATOR_SETTLE_TOKEN=synthetic-wrong-token-0123456789\n',
    },
  });
  ok(r.status !== 0, 'mismatched pair must refuse');
  ok(r.stderr.includes('does not match FACILITATOR_SETTLE_TOKEN_SHA256'), `clear message: ${r.stderr}`);
  eq(r.generatedFacilitator, null, 'no facilitator.env generated on refusal');
});

test('token matching the previous digest inside its window is accepted', () => {
  const r = simulate({
    existing: {
      facilitator: [
        `FACILITATOR_SETTLE_TOKEN_SHA256=${DIGEST}`,
        `FACILITATOR_SETTLE_TOKEN_PREVIOUS_SHA256=${PREVIOUS_DIGEST}`,
        `FACILITATOR_SETTLE_TOKEN_PREVIOUS_EXPIRES_AT=${FUTURE_MS}`,
        '',
      ].join('\n'),
      resource: `AGENTTRUST_FACILITATOR_SETTLE_TOKEN=${PREVIOUS_TOKEN}\n`,
    },
  });
  eq(r.status, 0, `simulation failed: ${r.stderr}`);
  ok(r.generatedResource.includes(`AGENTTRUST_FACILITATOR_SETTLE_TOKEN=${PREVIOUS_TOKEN}\n`), 'previous token preserved');
});

test('previous digest without expiry fails closed', () => {
  const r = simulate({
    existing: {
      facilitator: `FACILITATOR_SETTLE_TOKEN_SHA256=${DIGEST}\nFACILITATOR_SETTLE_TOKEN_PREVIOUS_SHA256=${PREVIOUS_DIGEST}\n`,
      resource: `AGENTTRUST_FACILITATOR_SETTLE_TOKEN=${TOKEN}\n`,
    },
  });
  ok(r.status !== 0, 'unbounded previous digest must refuse');
  ok(r.stderr.includes('must be set together'), `clear message: ${r.stderr}`);
});

test('previous-token expiry of 0 fails closed and leaves existing files untouched', () => {
  const facilitator = [
    `FACILITATOR_SETTLE_TOKEN_SHA256=${DIGEST}`,
    `FACILITATOR_SETTLE_TOKEN_PREVIOUS_SHA256=${PREVIOUS_DIGEST}`,
    'FACILITATOR_SETTLE_TOKEN_PREVIOUS_EXPIRES_AT=0',
    '',
  ].join('\n');
  const resource = `AGENTTRUST_FACILITATOR_SETTLE_TOKEN=${TOKEN}\n`;
  const r = simulate({ existing: { facilitator, resource } });
  ok(r.status !== 0, 'zero previous-token expiry must refuse');
  ok(r.stderr.includes('FACILITATOR_SETTLE_TOKEN_PREVIOUS_EXPIRES_AT is malformed'),
    `clear message: ${r.stderr}`);
  eq(r.generatedFacilitator, null, 'no facilitator.env generated on refusal');
  eq(r.generatedResource, null, 'no resource.env generated on refusal');
  eq(r.existingFacilitator, facilitator, 'existing facilitator.env untouched');
  eq(r.existingResource, resource, 'existing resource.env untouched');
  ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN), 'token value must never be printed');
});

test('operator-token expiry of 0 fails closed and leaves existing files untouched', () => {
  const facilitator = [
    `FACILITATOR_SETTLE_TOKEN_SHA256=${DIGEST}`,
    'FACILITATOR_OPERATOR_TOKEN_EXPIRES_AT=0',
    '',
  ].join('\n');
  const resource = `AGENTTRUST_FACILITATOR_SETTLE_TOKEN=${TOKEN}\n`;
  const r = simulate({ existing: { facilitator, resource } });
  ok(r.status !== 0, 'zero operator-token expiry must refuse');
  ok(r.stderr.includes('FACILITATOR_OPERATOR_TOKEN_EXPIRES_AT is malformed'),
    `clear message: ${r.stderr}`);
  eq(r.generatedFacilitator, null, 'no facilitator.env generated on refusal');
  eq(r.generatedResource, null, 'no resource.env generated on refusal');
  eq(r.existingFacilitator, facilitator, 'existing facilitator.env untouched');
  eq(r.existingResource, resource, 'existing resource.env untouched');
  ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN), 'token value must never be printed');
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}\n       ${e.message.replace(/\n/g, '\n       ')}`);
  }
}
console.log(`\nrecover-deployment-env: ${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
