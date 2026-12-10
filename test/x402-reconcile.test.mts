/**
 * POST /api/x402/reconcile — manual trigger + status for the internal
 * `reconcileCheckout` (a checkout left `pending` or `unknown` after
 * confirm is re-read on chain and finalized or released).
 *
 * Rules pinned here:
 *   - the route is session-gated: no bearer <redacted> is 401, and a live
 *     session for another agent is 403 `agent_mismatch` — a session
 *     reconciles only its own agent's checkouts;
 *   - unknown checkout is 404; already-finalized/rejected/expired is
 *     409 `checkout_not_reconcilable`; still-unresolved on chain is
 *     200 with ok:false and `still_unresolved` (retry later);
 *   - without a checkout service wired the route is 503.
 *
 * The checkout service is a stub here: this suite pins the HTTP gate
 * and status mapping, not the chain read (covered by
 * test/x402-checkout.test.mts).
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/x402-reconcile.test.mts
 */

import { eq, ok } from './helpers.mjs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WalletSession } from '../src/pairing/walletSession.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { createPairingHandler } from '../src/pairing/server.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name, fn) => tests.push([name, fn]);

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';

function fakeCheckoutView(checkoutId: string, agentId: string) {
  return {
    checkoutId,
    status: 'pending',
    agentId,
    ownerWalletAddress: OWNER,
    walletId: 'w_' + 'a1'.repeat(12),
    network: CAIP2,
    resourceUrl: 'https://example.com/protected',
    requirements: {},
    txJson: {},
    digest: 'aa'.repeat(32),
    energy: '1000',
    nonce: 11,
    expiry: 1_800_000_000,
    sender: OWNER,
    sponsor: '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK',
    amountMicroCcd: '1',
    payTo: OWNER,
  };
}

function stubCheckout(behavior: Record<string, { ok: boolean; status?: string; reason?: string }>) {
  const views = new Map<string, Record<string, unknown>>();
  for (const id of Object.keys(behavior)) views.set(id, fakeCheckoutView(id, '1004'));
  return {
    get: (id: string) => views.get(id) ?? null,
    reconcileCheckout: async ({ checkoutId }: { checkoutId: string }) => {
      const b = behavior[checkoutId];
      if (!b) return { ok: false, reason: 'unknown_checkout' };
      if (b.ok) {
        const checkout = { ...views.get(checkoutId), status: b.status ?? 'finalized' };
        return { ok: true, status: 'finalized', checkout };
      }
      return { ok: false, reason: b.reason ?? 'still_unresolved', status: b.status ?? 'pending', checkout: views.get(checkoutId) };
    },
  } as never;
}

async function startServer(deps: Parameters<typeof createPairingHandler>[0]) {
  const server = createServer(createPairingHandler(deps));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

function handlerDeps(over: Record<string, unknown> = {}) {
  return {
    store: null as never,
    session: new WalletSession(),
    config: { network: CAIP2, defaultAgentId: '1004', genesisHash: GENESIS },
    getAccountInfo: async () => null,
    verifyAgentIdentity: async () => ({ ok: false, reason: 'unused' }) as never,
    ...over,
  } as Parameters<typeof createPairingHandler>[0];
}

async function post(port: number, path: string, body: unknown, token?: string) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

test('01. no bearer token is 401; a session for another agent is 403', async () => {
  const sessions = new SessionManager();
  const s1004 = sessions.createSession({ walletAddress: OWNER, agentId: '1004', network: CAIP2, pairingId: 'p1' });
  const s1500 = sessions.createSession({ walletAddress: OWNER, agentId: '1500', network: CAIP2, pairingId: 'p2' });
  const checkout = stubCheckout({ co1: { ok: true } });
  const { port, close } = await startServer(handlerDeps({ sessions, checkout }));
  try {
    const anon = await post(port, '/api/x402/reconcile', { checkoutId: 'co1' });
    eq(anon.status, 401, 'anonymous is 401');
    const other = await post(port, '/api/x402/reconcile', { checkoutId: 'co1' }, s1500.token);
    eq(other.status, 403, 'other agent is 403');
    eq(other.body.error, 'agent_mismatch', 'names the mismatch');
    const own = await post(port, '/api/x402/reconcile', { checkoutId: 'co1' }, s1004.token);
    eq(own.status, 200, 'own agent reconciles');
    eq(own.body.status, 'finalized', 'finalized');
  } finally {
    await close();
  }
  sessions.close();
});

test('02. unknown checkout 404, not-reconcilable 409, still-unresolved 200 ok:false', async () => {
  const sessions = new SessionManager();
  const s1004 = sessions.createSession({ walletAddress: OWNER, agentId: '1004', network: CAIP2, pairingId: 'p1' });
  const checkout = stubCheckout({
    coFinal: { ok: false, reason: 'checkout_not_reconcilable', status: 'finalized' },
    coPend: { ok: false, reason: 'still_unresolved', status: 'pending' },
  });
  const { port, close } = await startServer(handlerDeps({ sessions, checkout }));
  try {
    const unknown = await post(port, '/api/x402/reconcile', { checkoutId: 'coMissing' }, s1004.token);
    eq(unknown.status, 404, 'unknown is 404');
    eq(unknown.body.error, 'unknown_checkout', 'names it');
    const done = await post(port, '/api/x402/reconcile', { checkoutId: 'coFinal' }, s1004.token);
    eq(done.status, 409, 'not reconcilable is 409');
    eq(done.body.error, 'checkout_not_reconcilable', 'names it');
    const pend = await post(port, '/api/x402/reconcile', { checkoutId: 'coPend' }, s1004.token);
    eq(pend.status, 200, 'still unresolved is 200');
    eq(pend.body.ok, false, 'ok false');
    eq(pend.body.error, 'still_unresolved', 'names it');
    eq(pend.body.status, 'pending', 'status carried');
    const bad = await post(port, '/api/x402/reconcile', {}, s1004.token);
    eq(bad.status, 400, 'missing checkoutId is 400');
  } finally {
    await close();
  }
  sessions.close();
});

test('03. without a checkout service the route is 503', async () => {
  const { port, close } = await startServer(handlerDeps({}));
  try {
    const r = await post(port, '/api/x402/reconcile', { checkoutId: 'co1' });
    eq(r.status, 503, '503');
    eq(r.body.error, 'checkout_unavailable', 'names it');
  } finally {
    await close();
  }
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name} — ${(e as Error).message}`);
  }
}
console.log(`\nx402-reconcile: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
