/**
 * External agent discovery: GET /api/discovery/agents.
 *
 * Fixture data is the LIVE record for CIS-8004 token #1804 "ShopBot
 * (defended) — Vouch demo target", captured 2026-12-06:
 *   owner 3zLzwFcYBkRE4LhWabzBtrBwo9nN8BY7eJqhHoUii5LgGVFLVG
 *   (agent wallet = owner), agent_uri
 *   https://vouch.mdloglabs.org/agents/shopbot-defended/.well-known/agent-card.json
 *   metadata_hash_hex cde6c243887598d08d79eebd1c37de28d657f8aa2c3fcf55c7be40afe1a4d251
 *   (= SHA-256 of test/fixtures/shopbot-1804-card.json, 2690 bytes),
 *   A2A endpoint https://vouch.mdloglabs.org/agents/shopbot-defended/a2a,
 *   skill `shop`, x402Support true.
 * Token #1803 (same owner, the naive sibling) is the negative
 * control: its card is NOT served here, so it is excluded.
 *
 * Rules pinned here:
 *   - only Active + TRUSTED + hash-matching + badge-owner-matching
 *     candidates with a public https A2A endpoint are returned;
 *   - a loopback/private/non-https endpoint excludes with a reason;
 *   - a dead registry is 502, never an empty list;
 *   - results are cached 30 s per (query, limit, cursor).
 *
 * No network: the MCP and the card fetch are fixtures. The card file
 * is the exact live bytes (hash-checked in test 01).
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/external-discovery-api.test.mts
 */

import { eq, ok, notOk } from './helpers.mjs';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createExternalDiscovery, sha256Hex, encodeCursor } from '../src/discovery/externalAgents.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { routeOwnerFor } from '../web/api-routing.mjs';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name, fn) => tests.push([name, fn]);

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '3zLzwFcYBkRE4LhWabzBtrBwo9nN8BY7eJqhHoUii5LgGVFLVG';
const CARD_URL = 'https://vouch.mdloglabs.org/agents/shopbot-defended/.well-known/agent-card.json';
const NAIVE_CARD_URL = 'https://vouch.mdloglabs.org/agents/shopbot-naive/.well-known/agent-card.json';
const CARD_HASH = 'cde6c243887598d08d79eebd1c37de28d657f8aa2c3fcf55c7be40afe1a4d251';
const A2A_ENDPOINT = 'https://vouch.mdloglabs.org/agents/shopbot-defended/a2a';

const cardBytes = readFileSync(new URL('./fixtures/shopbot-1804-card.json', import.meta.url));
const cardText = cardBytes.toString('utf8');

function agentOfRecord(tokenId: number, over: Record<string, unknown> = {}) {
  const base1804 = {
    network: 'testnet',
    token_address: 'JyP9U7ZhtuM9Ayx9rnDSo',
    token_id: '1804',
    token_id_u64: 1804,
    owner_account: OWNER,
    agent_uri: CARD_URL,
    metadata_hash_hex: CARD_HASH,
    agent_wallet: OWNER,
    status: 'Active',
    registered_at: '2026-12-06T01:41:30.604+00:00',
  };
  const base1803 = {
    network: 'testnet',
    token_id: '1803',
    owner_account: OWNER,
    agent_uri: NAIVE_CARD_URL,
    metadata_hash_hex: '047c1609493751ca52bc229bb198826edc5a0a8cf2a157a7c38f0480d99ce380',
    agent_wallet: OWNER,
    status: 'Active',
    registered_at: '2026-12-06T01:41:16.604+00:00',
    last_event_block: 51731060,
  };
  return { ...(tokenId === 1804 ? base1804 : base1803), ...over };
}

function searchPayload(over: Record<string, unknown> = {}) {
  return {
    network: 'testnet',
    count: 2,
    total: 2,
    agents: [
      { ...agentOfRecord(1803), token_id: 1803 },
      { ...agentOfRecord(1804), token_id: 1804 },
    ],
    ...over,
  };
}

/** Fake MCP: counts calls, honours the search limit, serves records by token id. */
function fakeMcp(over: Record<string, unknown> = {}) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const records = new Map<number, Record<string, unknown>>([
    [1803, agentOfRecord(1803)],
    [1804, agentOfRecord(1804)],
  ]);
  const failSearch = over['failSearch'] as boolean | undefined;
  const recordOverrides = (over['records'] ?? {}) as Record<number, Record<string, unknown>>;
  for (const [id, rec] of Object.entries(recordOverrides)) records.set(Number(id), rec);
  return {
    calls,
    async callToolRaw<T>(name: string, args: Record<string, unknown>): Promise<T> {
      calls.push({ name, args });
      if (name === 'search_agents') {
        if (failSearch) throw new Error('registry down');
        const limit = Number(args['limit'] ?? 10);
        const payload = searchPayload();
        return { ...payload, agents: (payload.agents as unknown[]).slice(0, limit), count: Math.min(limit, 2) } as T;
      }
      if (name === 'agent_of') {
        const rec = records.get(Number(args['token_id']));
        if (!rec) throw new Error(`no record for token ${String(args['token_id'])}`);
        return rec as T;
      }
      throw new Error(`unexpected tool ${name}`);
    },
  };
}

/** Fake card fetch: serves the live #1804 bytes for its URL, 404 otherwise. */
function cardFetch(bytesByUrl: Map<string, Buffer> = new Map([[CARD_URL, cardBytes]])) {
  return async (u: string) => {
    const bytes = bytesByUrl.get(u);
    if (!bytes) {
      return { ok: false, status: 404, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) };
    }
    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    return { ok: true, status: 200, headers: { get: (n: string) => (n.toLowerCase() === 'content-type' ? 'application/json' : null) }, arrayBuffer: async () => buf };
  };
}

/** A card variant (fresh bytes + the hash that matches them) for mutation tests. */
function cardVariant(mutator: (card: Record<string, any>) => void): { bytes: Buffer; hash: string } {
  const card = JSON.parse(cardText) as Record<string, any>;
  mutator(card);
  const bytes = Buffer.from(JSON.stringify(card), 'utf8');
  return { bytes, hash: sha256Hex(bytes) };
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

async function get(port: number, path: string) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

// ─── fixture integrity + module ─────────────────────────────────────────────

test('01. fixture card bytes hash to the live metadata hash', () => {
  eq(sha256Hex(cardBytes), CARD_HASH, 'card SHA-256 equals the on-chain metadata hash');
  eq(cardBytes.byteLength, 2690, 'card is 2690 bytes as served live');
});

test('02. q=shopbot returns #1804 verified, excludes #1803 with a reason', async () => {
  const mcp = fakeMcp();
  const discovery = createExternalDiscovery({ mcp: mcp as never, fetchImpl: cardFetch() as never });
  const r = await discovery.search({ q: 'shopbot' });
  ok(r.ok, 'search ok');
  if (!r.ok) return;
  eq(r.agents.length, 1, 'one verified agent');
  const a = r.agents[0]!;
  eq(a.tokenId, 1804, 'token 1804');
  eq(a.ownerAccount, OWNER, 'owner');
  eq(a.agentWallet, OWNER, 'agent wallet is the owner');
  eq(a.agentUri, CARD_URL, 'card URI');
  eq(a.name, 'ShopBot (defended) — Vouch demo target', 'name');
  eq(JSON.stringify(a.skills), JSON.stringify(['shop']), 'skill shop');
  eq(a.endpoint, A2A_ENDPOINT, 'public A2A endpoint');
  eq(a.x402Support, true, 'x402Support true');
  ok(typeof a.verifiedAt === 'string' && a.verifiedAt.length > 0, 'verifiedAt set');
  eq(r.excluded.length, 1, 'one excluded');
  eq(r.excluded[0]!.tokenId, 1803, '1803 excluded');
  ok(r.excluded[0]!.reason.length > 0, 'exclusion names a reason');
  eq(r.nextCursor, null, 'no further page');
});

test('03. a Revoked record is excluded, never verified', async () => {
  const mcp = fakeMcp({ records: { 1804: agentOfRecord(1804, { status: 'Revoked' }) } });
  const discovery = createExternalDiscovery({ mcp: mcp as never, fetchImpl: cardFetch() as never });
  const r = await discovery.search({ q: 'shopbot' });
  ok(r.ok, 'search ok');
  if (!r.ok) return;
  eq(r.agents.length, 0, 'nothing verified');
  const ex = r.excluded.find((e) => e.tokenId === 1804);
  ok(ex !== undefined && ex.reason.startsWith('record_not_active'), 'revoked excluded as not active');
});

test('04. a loopback A2A endpoint excludes the candidate with a reason', async () => {
  const variant = cardVariant((card) => {
    card.services[0].endpoint = 'http://127.0.0.1:9999/a2a';
  });
  const mcp = fakeMcp({ records: { 1804: agentOfRecord(1804, { metadata_hash_hex: variant.hash }) } });
  const fetch = cardFetch(new Map([[CARD_URL, variant.bytes]]));
  const discovery = createExternalDiscovery({ mcp: mcp as never, fetchImpl: fetch as never });
  const r = await discovery.search({ q: 'shopbot', limit: 1, cursor: encodeCursor(1) });
  ok(r.ok, 'search ok');
  if (!r.ok) return;
  eq(r.agents.length, 0, 'loopback endpoint is not listed');
  const ex = r.excluded.find((e) => e.tokenId === 1804);
  ok(ex !== undefined && ex.reason.startsWith('no_public_a2a_endpoint'), `loopback excluded with reason, got: ${ex?.reason ?? 'none'}`);
});

test('05. a badge owner that disagrees with the registry excludes the candidate', async () => {
  const variant = cardVariant((card) => {
    const ext = card.capabilities.extensions.find((e: any) => e.uri.includes('concordium-badge'));
    ext.params.owner.account = `${CAIP2}:3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf`;
  });
  const mcp = fakeMcp({ records: { 1804: agentOfRecord(1804, { metadata_hash_hex: variant.hash }) } });
  const fetch = cardFetch(new Map([[CARD_URL, variant.bytes]]));
  const discovery = createExternalDiscovery({ mcp: mcp as never, fetchImpl: fetch as never });
  const r = await discovery.search({ q: 'shopbot', limit: 1, cursor: encodeCursor(1) });
  ok(r.ok, 'search ok');
  if (!r.ok) return;
  eq(r.agents.length, 0, 'badge mismatch is not listed');
  ok(r.excluded.some((e) => e.tokenId === 1804), '1804 excluded');
});

test('06. a tampered metadata hash excludes the candidate (verification fails)', async () => {
  const mcp = fakeMcp({ records: { 1804: agentOfRecord(1804, { metadata_hash_hex: '00'.repeat(32) }) } });
  const discovery = createExternalDiscovery({ mcp: mcp as never, fetchImpl: cardFetch() as never });
  const r = await discovery.search({ q: 'shopbot', limit: 1, cursor: encodeCursor(1) });
  ok(r.ok, 'search ok');
  if (!r.ok) return;
  eq(r.agents.length, 0, 'tampered hash is not listed');
  ok(r.excluded.some((e) => e.tokenId === 1804 && e.reason.includes('verification_')), 'excluded at verification');
});

test('07. identical searches within 30 s hit the registry once (cache)', async () => {
  const mcp = fakeMcp();
  const discovery = createExternalDiscovery({ mcp: mcp as never, fetchImpl: cardFetch() as never });
  await discovery.search({ q: 'shopbot' });
  await discovery.search({ q: 'shopbot' });
  eq(mcp.calls.filter((c) => c.name === 'search_agents').length, 1, 'search_agents called once');
});

test('08. pagination: limit=1 walks 1803 (excluded) then 1804 (verified)', async () => {
  const mcp = fakeMcp();
  const discovery = createExternalDiscovery({ mcp: mcp as never, fetchImpl: cardFetch() as never });
  const p1 = await discovery.search({ q: 'shopbot', limit: 1 });
  ok(p1.ok, 'page 1 ok');
  if (!p1.ok) return;
  eq(p1.agents.length, 0, 'page 1 has no verified agent');
  ok(p1.nextCursor !== null, 'page 1 has a next cursor');
  const p2 = await discovery.search({ q: 'shopbot', limit: 1, cursor: p1.nextCursor as string });
  ok(p2.ok, 'page 2 ok');
  if (!p2.ok) return;
  eq(p2.agents.length, 1, 'page 2 verifies 1804');
  eq(p2.agents[0]!.tokenId, 1804, 'page 2 is 1804');
  eq(p2.nextCursor, null, 'no page 3');
});

// ─── HTTP route ─────────────────────────────────────────────────────────────

test('09. GET /api/discovery/agents serves the verified list; registry down is 502', async () => {
  const mcp = fakeMcp();
  const discovery = createExternalDiscovery({ mcp: mcp as never, fetchImpl: cardFetch() as never });
  const { port, close } = await startServer(handlerDeps({ externalDiscovery: discovery }));
  try {
    const good = await get(port, '/api/discovery/agents?q=shopbot');
    eq(good.status, 200, '200');
    eq(good.body.agents.length, 1, 'one agent');
    eq(good.body.agents[0].tokenId, 1804, '1804 served');
    const noQ = await get(port, '/api/discovery/agents');
    eq(noQ.status, 200, 'no q browses the registry (the UI list has no search box)');
    eq(noQ.body.agents.length, 1, 'browse serves the same verified list');
    eq(noQ.body.agents[0].tokenId, 1804, 'browse serves 1804');
    const badLimit = await get(port, '/api/discovery/agents?q=shopbot&limit=99');
    eq(badLimit.status, 400, 'limit 99 is 400');
    const badCursor = await get(port, '/api/discovery/agents?q=shopbot&cursor=!!!');
    eq(badCursor.status, 400, 'bad cursor is 400');
  } finally {
    await close();
  }
  const down = fakeMcp({ failSearch: true });
  const downDiscovery = createExternalDiscovery({ mcp: down as never, fetchImpl: cardFetch() as never });
  const s2 = await startServer(handlerDeps({ externalDiscovery: downDiscovery }));
  try {
    const r = await get(s2.port, '/api/discovery/agents?q=shopbot');
    eq(r.status, 502, 'dead registry is 502, not an empty list');
    eq(r.body.error, 'registry_unavailable', 'names the failure');
  } finally {
    await s2.close();
  }
});

test('10. unwired discovery fails closed with 503; route ownership is pairing', async () => {
  const { port, close } = await startServer(handlerDeps({}));
  try {
    const r = await get(port, '/api/discovery/agents?q=shopbot');
    eq(r.status, 503, 'unwired is 503');
    eq(r.body.error, 'discovery_unavailable', 'names the missing wiring');
  } finally {
    await close();
  }
  eq(routeOwnerFor('/api/discovery/agents'), 'pairing', 'route owned by pairing');
  eq(routeOwnerFor('/api/discovery/agents?q=shopbot'), 'pairing', 'query does not change ownership');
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
console.log(`\nexternal-discovery-api: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
