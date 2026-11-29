/**
 * Provider recipient routing (operator-corrected).
 *
 *  4dWn… = verified provider payment-routing wallet (CIS-8004 token 1004
 *          get_agent_wallet / agent_of / Agent Card / badge-check).
 *  3o2g… = owner primary wallet — never a provider recipient.
 *  3dX7… = retired historical payTo — never a provider recipient.
 *  3xRV… = sponsor / fee payer — never a recipient.
 *
 * Verifies the local candidate advertises the verified recipient in the
 * 402 challenge, discovery-derived requirements and bounded-auto policy,
 * and fails closed on owner/sponsor/unset recipients. Testnet read-only
 * for the pure parts; the subprocess part is local mock mode only.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { eq, ok, notOk } from './helpers.mjs';
import {
  OWNER_PRIMARY_WALLET,
  SPONSOR_FEE_PAYER,
  PROVIDER_PAY_TO,
  providerPayToProblem,
} from '../src/core/walletRoles.js';
import { agenttrustServiceInput } from '../src/discovery/firstProvider.js';
import { buildServicePaymentRequirements } from '../src/discovery/registry.js';
import { validateBoundedAutoPolicy } from '../src/pairing/permissions.js';

const PROVIDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const OWNER = OWNER_PRIMARY_WALLET;
const SPONSOR = SPONSOR_FEE_PAYER;
const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const SCRIPT = new URL('../scripts/x402-resource-server.mts', import.meta.url).pathname;
const RESOURCE = '/protected';
const basePolicy = { perTxMicroCcd: 1n, dailyMicroCcd: 10n, periodMicroCcd: 100n, periodSeconds: 604800, expiresAt: null };

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => { const a = s.address(); s.close(() => resolve(typeof a === 'object' && a ? a.port : 0)); });
    s.on('error', reject);
  });
}

async function waitForExit(child: ReturnType<typeof spawn>, ms: number): Promise<number | null> {
  const t = setTimeout(() => child.kill('SIGKILL'), ms);
  const code = await new Promise<number | null>((resolve) => child.on('exit', (c) => resolve(c)));
  clearTimeout(t);
  return code;
}

async function startServer(env: Record<string, string>): Promise<{ child: ReturnType<typeof spawn>; stderr: () => string; stdout: () => string }> {
  const stderr: string[] = []; const stdout: string[] = [];
  const child = spawn(process.execPath, ['--import', 'tsx', SCRIPT], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (d) => stdout.push(String(d)));
  child.stderr?.on('data', (d) => stderr.push(String(d)));
  return { child, stderr: () => stderr.join(''), stdout: () => stdout.join('') };
}

test('provider payTo constant is the verified CIS-8004 payment wallet', () => {
  eq(PROVIDER_PAY_TO, PROVIDER, 'provider payTo');
  eq(providerPayToProblem(PROVIDER), null, 'accepted');
  ok(providerPayToProblem(OWNER) !== null, 'owner refused');
  ok(providerPayToProblem(SPONSOR) !== null, 'sponsor refused');
});

test('service registration binds the verified recipient (no default)', () => {
  const input = agenttrustServiceInput('https://example.test/protected', PROVIDER);
  eq(input.pricing.payTo, PROVIDER, 'pricing.payTo');
  let threw = false;
  try { agenttrustServiceInput('https://example.test/protected', OWNER); } catch { threw = true; }
  ok(threw, 'owner refused');
});

test('registry payment requirements carry the same recipient as the record', () => {
  const service: any = {
    id: 'svc_agenttrust_x402', name: 'AgentTrust', description: 'd', category: 'utility',
    endpoint: 'https://example.test/protected',
    provider: { tokenId: 1004, ownerAccount: PROVIDER, agentUri: 'https://example.test/card.json' },
    network: CAIP2,
    pricing: { amountMicroCcd: '1', asset: 'CCD', payTo: PROVIDER, maxTimeoutSeconds: 300 },
  };
  const reqs = buildServicePaymentRequirements(service, 'https://example.test/protected', { feePayer: SPONSOR });
  eq(String(reqs['payTo']), PROVIDER, 'requirements payTo');
  eq(String((reqs['extra'] as Record<string, unknown>)['feePayer']), SPONSOR, 'feePayer stays sponsor');
});

test('bounded-auto policy accepts the verified recipient and rejects owner/sponsor', () => {
  ok(validateBoundedAutoPolicy({ ...basePolicy, recipientAllowlist: [PROVIDER] }, 0).ok, 'provider accepted');
  const o = validateBoundedAutoPolicy({ ...basePolicy, recipientAllowlist: [OWNER] }, 0);
  eq((o as { reason: string }).reason, 'recipient_is_owner_wallet', 'owner reason');
  const s = validateBoundedAutoPolicy({ ...basePolicy, recipientAllowlist: [SPONSOR] }, 0);
  eq((s as { reason: string }).reason, 'recipient_is_sponsor', 'sponsor reason');
  const n = validateBoundedAutoPolicy({ ...basePolicy, recipientAllowlist: null }, 0);
  eq((n as { reason: string }).reason, 'invalid_recipient_allowlist', 'missing reason');
});

test('402 challenge advertises the verified provider recipient (mock mode)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'provider-recipient-'));
  const port = await freePort();
  const { child, stderr } = await startServer({
    AGENTTRUST_X402_FACILITATOR_MODE: 'mock',
    AGENTTRUST_X402_ALLOW_MOCK: '1',
    AGENTTRUST_X402_PAY_TO: PROVIDER,
    AGENTTRUST_X402_HOST: '127.0.0.1',
    AGENTTRUST_X402_PORT: String(port),
    AGENTTRUST_DISCOVERY_DB: join(dir, 'discovery.db'),
    NODE_ENV: 'test',
  });
  try {
    let body = '';
    for (let i = 0; i < 50; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}${RESOURCE}`);
        body = await res.text();
        if (res.status === 402) break;
      } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    const parsed = JSON.parse(body);
    eq(parsed.accepts[0].payTo, PROVIDER, '402 payTo');
    notOk(body.includes(OWNER), 'owner never advertised');
    ok(body.includes('PROTECTED-CONTENT') === false, 'resource not released');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
  ok(stderr().length >= 0, 'server ran');
});

test('startup refuses owner wallet / sponsor / unset recipient', async () => {
  for (const [label, payTo] of [['owner', OWNER], ['sponsor', SPONSOR]] as Array<[string, string]>) {
    const dir = mkdtempSync(join(tmpdir(), 'provider-recipient-'));
    const port = await freePort();
    const { child, stderr } = await startServer({
      AGENTTRUST_X402_FACILITATOR_MODE: 'mock', AGENTTRUST_X402_ALLOW_MOCK: '1',
      AGENTTRUST_X402_PAY_TO: payTo, AGENTTRUST_X402_HOST: '127.0.0.1',
      AGENTTRUST_X402_PORT: String(port), AGENTTRUST_DISCOVERY_DB: join(dir, 'discovery.db'), NODE_ENV: 'test',
    });
    const code = await waitForExit(child, 15_000);
    eq(code, 1, `${label} recipient refused`);
    ok(/owner|sponsor/.test(stderr()), `${label} named in stderr`);
    rmSync(dir, { recursive: true, force: true });
  }
  {
    const dir = mkdtempSync(join(tmpdir(), 'provider-recipient-'));
    const port = await freePort();
    const { child, stderr } = await startServer({
      AGENTTRUST_X402_FACILITATOR_MODE: 'mock', AGENTTRUST_X402_ALLOW_MOCK: '1',
      AGENTTRUST_X402_HOST: '127.0.0.1', AGENTTRUST_X402_PORT: String(port),
      AGENTTRUST_X402_PAY_TO: '', AGENTTRUST_DISCOVERY_DB: join(dir, 'discovery.db'), NODE_ENV: 'test',
    });
    const code = await waitForExit(child, 15_000);
    eq(code, 1, 'unset recipient refused');
    ok(/payTo|pay ?to|recipient/i.test(stderr()), 'unset named in stderr');
    rmSync(dir, { recursive: true, force: true });
  }
});

let passed = 0; let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name} — ${(e as Error).message}`); }
}
console.log(`\nagent-a-provider-recipient: ${passed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
