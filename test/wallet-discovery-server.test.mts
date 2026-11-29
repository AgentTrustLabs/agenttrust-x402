/**
 * Wallet-centric multi-agent discovery — pairing-server route tests.
 *
 * Exercises GET /api/discovery on the real pairing handler over a loopback
 * HTTP socket, with an injected mock registry fetch (no network, no chain,
 * no session, no signature). Also asserts the server implementation and
 * the browser module (web/discovery.mjs) return field-identical results
 * for the same fixture inputs — the two implementations share one
 * response contract.
 *
 * NOTE: this route is implemented in this worktree only. The live pairing
 * server runs a different tree, so the route is NOT live until reconciled
 * (docs/wallet-centric-discovery.md §8). These tests prove the worktree
 * route, not the deployed server.
 */

import { eq, ok } from './helpers.mjs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PairingStore } from '../src/pairing/pairing.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { fetchCardInfo, isPublicHttpsUrl } from '../src/discovery/walletDiscovery.js';
import { discoverAgents as browserDiscover } from '../web/discovery.mjs';
import {
  OWNER_3O2G,
  OWNER_4DWN,
  buildMockFetch,
} from './fixtures/wallet-discovery-fixtures.mjs';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

async function startServer(scenario: string, overrides: Record<string, unknown> = {}) {
  const store = new PairingStore({ now: () => 1_000_000_000_000 });
  const session = new WalletSession();
  const handler = createPairingHandler({
    store,
    session,
    getAccountInfo: async () => null,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    discoveryFetch: buildMockFetch(scenario, overrides) as unknown as typeof fetch,
    config: { network: CAIP2, defaultAgentId: '1004' },
  });
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function getDiscovery(base: string, query: string) {
  const res = await fetch(`${base}/api/discovery${query}`);
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

test('route: 3o2g discovers exactly 1500, verified, authorization unknown', async () => {
  const { base, close } = await startServer('live');
  try {
    const { status, body } = await getDiscovery(base, `?owner=${OWNER_3O2G}&network=testnet`);
    eq(status, 200, '200');
    eq(body.ok, true, 'ok');
    eq(body.network, 'testnet', 'network');
    eq(body.caip2, CAIP2, 'caip2 echoed from server config');
    eq(body.authorizationEnriched, false, 'server route never enriches authorization');
    const agents = body.agents as Array<Record<string, unknown>>;
    eq(agents.length, 1, 'one agent');
    eq(agents[0].tokenId, 1500, 'token 1500');
    eq(agents[0].name, 'AgentTrust A2A Text Utility Agent', 'card name');
    eq(agents[0].verification, 'verified', 'verified');
    eq((agents[0].relationship as Record<string, unknown>).isOwner, true, 'isOwner');
    eq((agents[0].relationship as Record<string, unknown>).isOperator, true, 'isOperator');
    eq((agents[0].relationship as Record<string, unknown>).authorization, 'unknown', 'authorization unknown, never guessed');
    eq(body.partial, false, 'not partial');
  } finally {
    await close();
  }
});

test('route: 4dWn discovers 1004 with owner/operator kept separate', async () => {
  const { base, close } = await startServer('live');
  try {
    const { status, body } = await getDiscovery(base, `?owner=${OWNER_4DWN}&network=testnet`);
    eq(status, 200, '200');
    const agents = body.agents as Array<Record<string, unknown>>;
    eq(agents.length, 1, 'one agent');
    eq(agents[0].tokenId, 1004, 'token 1004');
    eq((agents[0].relationship as Record<string, unknown>).isOwner, true, '4dWn owns 1004');
    eq((agents[0].relationship as Record<string, unknown>).isOperator, false, '4dWn does not operate 1004');
    eq(agents[0].operatorAccount, OWNER_3O2G, 'operator is 3o2g, shown separately');
  } finally {
    await close();
  }
});

test('route: network defaults from server config when omitted', async () => {
  const { base, close } = await startServer('live');
  try {
    const { status, body } = await getDiscovery(base, `?owner=${OWNER_3O2G}`);
    eq(status, 200, '200 without an explicit network');
    eq(body.network, 'testnet', 'testnet derived from config CAIP-2');
  } finally {
    await close();
  }
});

test('route: missing owner is 400, invalid owner is 400, invalid network is 400', async () => {
  const { base, close } = await startServer('live');
  try {
    const missing = await getDiscovery(base, '?network=testnet');
    eq(missing.status, 400, 'missing owner 400');
    eq(missing.body.error, 'owner query param required', 'missing owner error');
    const invalid = await getDiscovery(base, '?owner=not-an-account&network=testnet');
    eq(invalid.status, 400, 'invalid owner 400');
    eq(invalid.body.error, 'invalid_owner_account', 'invalid owner error');
    const badNet = await getDiscovery(base, `?owner=${OWNER_3O2G}&network=devnet`);
    eq(badNet.status, 400, 'invalid network 400');
    eq(badNet.body.error, 'invalid_network', 'invalid network error');
  } finally {
    await close();
  }
});

test('route: indexer down is 502 discovery_unavailable, never an empty list', async () => {
  const { base, close } = await startServer('live', { indexerThrows: true });
  try {
    const { status, body } = await getDiscovery(base, `?owner=${OWNER_3O2G}&network=testnet`);
    eq(status, 502, '502');
    eq(body.error, 'discovery_unavailable', 'discovery_unavailable');
  } finally {
    await close();
  }
});

test('route: multi / empty / duplicate / new-agent scenarios match the fixtures', async () => {
  const multi = await startServer('multi');
  try {
    const { body } = await getDiscovery(multi.base, `?owner=${OWNER_3O2G}&network=testnet`);
    eq((body.agents as unknown[]).length, 2, 'multi: two agents');
    eq(body.partial, true, 'multi: partial (9999 has no card/badge)');
  } finally {
    await multi.close();
  }
  const empty = await startServer('empty');
  try {
    const { body } = await getDiscovery(empty.base, `?owner=${OWNER_3O2G}&network=testnet`);
    eq((body.agents as unknown[]).length, 0, 'empty: zero agents');
    eq(body.partial, false, 'empty: not partial');
  } finally {
    await empty.close();
  }
  const dup = await startServer('duplicate');
  try {
    const { body } = await getDiscovery(dup.base, `?owner=${OWNER_3O2G}&network=testnet`);
    eq((body.agents as unknown[]).length, 1, 'duplicate: one merged agent');
  } finally {
    await dup.close();
  }
  const fresh = await startServer('new-agent');
  try {
    const { body } = await getDiscovery(fresh.base, `?owner=${OWNER_3O2G}&network=testnet`);
    const agents = body.agents as Array<Record<string, unknown>>;
    eq(agents.length, 2, 'new-agent: two agents');
    const agent7777 = agents.find((a) => a.tokenId === 7777);
    ok(agent7777, '7777 discovered with no frontend/server code mentioning it');
    eq(agent7777.verification, 'verified', '7777 verified');
    eq(agent7777.operatorKnown, false, '7777 operator honestly unknown');
  } finally {
    await fresh.close();
  }
});

test('route: no session is required — discovery works with no pairing state', async () => {
  const { base, close } = await startServer('live');
  try {
    // No /api/session, no /api/pair, no cookie, no bearer: the route must
    // still answer 200. (A 401 here would mean discovery was gated on a
    // session, which the design forbids.)
    const { status } = await getDiscovery(base, `?owner=${OWNER_3O2G}&network=testnet`);
    eq(status, 200, '200 without any session');
  } finally {
    await close();
  }
});

test('server: card fetch never touches a loopback/private URL (SSRF guard)', async () => {
  const fetchImpl = buildMockFetch('live') as unknown as (url: string) => Promise<{ status: number; json(): Promise<unknown> }>;
  let calls = 0;
  const counting = async (url: string) => {
    calls++;
    return fetchImpl(url);
  };
  eq(await fetchCardInfo(counting, 'http://127.0.0.1:4518/api/config'), null, 'loopback card yields null');
  eq(await fetchCardInfo(counting, 'https://10.0.0.5/card.json'), null, 'private card yields null');
  eq(calls, 0, 'no request was made');
  ok(isPublicHttpsUrl('https://api.sabokun.my.id/agenttrust/.well-known/agent-card.json'), 'public https card allowed');
  ok(!isPublicHttpsUrl('http://api.sabokun.my.id/x.json'), 'plain http rejected');
});

test('contract: server route and browser module agree field-for-field per scenario', async () => {
  for (const scenario of ['live', 'multi', 'empty', 'duplicate', 'new-agent']) {
    const { base, close } = await startServer(scenario);
    try {
      for (const owner of [OWNER_3O2G, OWNER_4DWN]) {
        const { body } = await getDiscovery(base, `?owner=${owner}&network=testnet`);
        const browser = await browserDiscover(buildMockFetch(scenario), { owner, network: 'testnet', caip2: CAIP2 });
        const strip = (r: Record<string, unknown>) => {
          const { discoveredAt: _d, ...rest } = r;
          return rest;
        };
        eq(
          JSON.stringify(strip(body as Record<string, unknown>)),
          JSON.stringify(strip(browser as unknown as Record<string, unknown>)),
          `server == browser for scenario ${scenario}, owner ${owner.slice(0, 4)}…`,
        );
      }
    } finally {
      await close();
    }
  }
});

// ─── runner ──────────────────────────────────────────────────────────────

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
console.log(`\nwallet-discovery-server: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
