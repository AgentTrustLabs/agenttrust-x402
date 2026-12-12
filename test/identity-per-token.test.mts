/**
 * Per-token agent identity: #/identity?tokenId=<id> renders from the
 * `agent_of` record for that token — never from a hardcoded #1004.
 *
 * Server rules pinned here:
 *   - GET /api/agent/identity?tokenId=<id> returns the record's owner,
 *     agent wallet, status, on-chain metadata hash, and registered
 *     card URI; 400 for a bad token id, 502 when the registry cannot
 *     be read, 503 with no resolver;
 *   - GET /api/agent/card?tokenId=<id> returns the card bytes fetched
 *     server-side from the registry-named URI only (the client never
 *     supplies a URL), validated as an agent card; 502 when the
 *     record names no URI, the host cannot be read, or the bytes are
 *     not a valid card.
 *
 * UI rules pinned here:
 *   - no hardcoded expected card hash and no hardcoded token in the
 *     identity loader; the hash check compares the fetched bytes
 *     against the identity response's metadataHashHex;
 *   - the router strips a ?tokenId= query from the hash inline and
 *     passes it to the loader;
 *   - the identity page's token facts render into dynamic ids with a
 *     neutral initial paint ("not verified"), never static #1004 copy.
 *
 * Fixture records are the live ones: #1004 (owner 4dWn…, hash
 * 3f614404…, URI api.sabokun.my.id) and #1804 "ShopBot (defended)"
 * (owner 3zLzw…, hash cde6c243…, URI vouch.mdloglabs.org, card bytes
 * from test/fixtures/shopbot-1804-card.json).
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/identity-per-token.test.mts
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq, ok, notOk } from './helpers.mjs';
import { WalletSession } from '../src/pairing/walletSession.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { createHash } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'web', 'prototype-v5-6.html'), 'utf8');

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function extractFunctionSource(name: string): string {
  const start = html.indexOf(`function ${name}(`);
  ok(start >= 0, `function ${name} exists`);
  let depth = 0;
  for (let j = html.indexOf('{', start); j < html.length; j++) {
    if (html[j] === '{') depth++;
    else if (html[j] === '}') {
      depth--;
      if (depth === 0) return html.slice(start, j + 1);
    }
  }
  throw new Error(`unbalanced function ${name}`);
}

// ── fixtures ─────────────────────────────────────────────────────────────

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER_1004 = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const WALLET_1004 = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const HASH_1004 = '3f6144046d843b7bae1b071f279e26c4dc0c4711a30b925220c1dbf94aeab564';
const URI_1004 = 'https://api.sabokun.my.id/agenttrust/.well-known/agent-card.json';
const OWNER_1804 = '3zLzwFcYBkRE4LhWabzBtrBwo9nN8BY7eJqhHoUii5LgGVFLVG';
const CARD_URL_1804 = 'https://vouch.mdloglabs.org/agents/shopbot-defended/.well-known/agent-card.json';
const CARD_HASH_1804 = 'cde6c243887598d08d79eebd1c37de28d657f8aa2c3fcf55c7be40afe1a4d251';
const OWNER_1500 = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';

const cardBytes = readFileSync(join(root, 'test', 'fixtures', 'shopbot-1804-card.json'));
const cardText = cardBytes.toString('utf8');

const records: Record<string, Record<string, unknown>> = {
  '1004': { ownerAccount: OWNER_1004, agentWallet: WALLET_1004, status: 'Active', metadataHashHex: HASH_1004, agentUri: URI_1004 },
  '1804': { ownerAccount: OWNER_1804, agentWallet: OWNER_1804, status: 'Active', metadataHashHex: CARD_HASH_1804, agentUri: CARD_URL_1804 },
  '1500': { ownerAccount: OWNER_1500, agentWallet: null, status: 'Active', metadataHashHex: null, agentUri: null },
};

function handlerDeps(over: Record<string, unknown> = {}) {
  return {
    store: null as never,
    session: new WalletSession(),
    config: { network: CAIP2, defaultAgentId: '1004', genesisHash: GENESIS },
    getAccountInfo: async () => null,
    verifyAgentIdentity: async () => ({ ok: false, reason: 'unused' }) as never,
    resolveAgentOwner: async (agentId: string) => {
      const rec = records[agentId];
      if (!rec) return { ok: false, reason: 'record not found' };
      return { ok: true, ...rec };
    },
    fetchRegisteredCard: async (agentUri: string) => {
      if (agentUri === CARD_URL_1804) return { ok: true, rawText: cardText };
      if (agentUri === 'https://example.invalid/bad.json') return { ok: true, rawText: 'not json' };
      return { ok: false, reason: 'card fetch failed' };
    },
    ...over,
  } as Parameters<typeof createPairingHandler>[0];
}

async function startServer(deps: Parameters<typeof createPairingHandler>[0]) {
  const server = createServer(createPairingHandler(deps));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function get(port: number, path: string) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

// ── server: GET /api/agent/identity ───────────────────────────────────────

test('01. identity #1004 returns the record owner, wallet, status, hash, and URI', async () => {
  const s = await startServer(handlerDeps());
  try {
    const { status, body } = await get(s.port, '/api/agent/identity?tokenId=1004');
    eq(status, 200, '200');
    eq(body.ok, true, 'ok');
    eq(body.tokenId, 1004, 'tokenId numeric');
    eq(body.ownerAccount, OWNER_1004, 'registry owner');
    eq(body.agentWallet, WALLET_1004, 'agent wallet');
    eq(body.status, 'Active', 'status');
    eq(body.metadataHashHex, HASH_1004, 'on-chain metadata hash');
    eq(body.agentUri, URI_1004, 'registered card URI');
  } finally { await s.close(); }
});

test('02. identity #1804 returns the other token record, not the default', async () => {
  const s = await startServer(handlerDeps());
  try {
    const { status, body } = await get(s.port, '/api/agent/identity?tokenId=1804');
    eq(status, 200, '200');
    eq(body.tokenId, 1804, 'tokenId 1804');
    eq(body.ownerAccount, OWNER_1804, 'other owner');
    eq(body.metadataHashHex, CARD_HASH_1804, 'other hash');
    eq(body.agentUri, CARD_URL_1804, 'other URI');
    notOk(body.ownerAccount === OWNER_1004, 'never the default owner for another token');
    notOk(body.metadataHashHex === HASH_1004, 'never the default hash for another token');
  } finally { await s.close(); }
});

test('03. identity with no metadata hash or URI reports null, never a substitute', async () => {
  const s = await startServer(handlerDeps());
  try {
    const { status, body } = await get(s.port, '/api/agent/identity?tokenId=1500');
    eq(status, 200, '200');
    eq(body.metadataHashHex, null, 'hash null');
    eq(body.agentUri, null, 'URI null');
    eq(body.ownerAccount, OWNER_1500, 'owner still reported');
  } finally { await s.close(); }
});

test('04. identity rejects a missing or malformed token id with 400', async () => {
  const s = await startServer(handlerDeps());
  try {
    for (const path of ['/api/agent/identity', '/api/agent/identity?tokenId=', '/api/agent/identity?tokenId=abc', '/api/agent/identity?tokenId=0', '/api/agent/identity?tokenId=4294967296', '/api/agent/identity?tokenId=-5']) {
      const { status, body } = await get(s.port, path);
      eq(status, 400, `${path} is 400`);
      eq(body.error, 'invalid_token_id', `${path} names the error`);
    }
  } finally { await s.close(); }
});

test('05. identity fails closed 502 for an unknown token and a throwing resolver', async () => {
  const s = await startServer(handlerDeps());
  try {
    const { status, body } = await get(s.port, '/api/agent/identity?tokenId=9999');
    eq(status, 502, 'unknown token is 502');
    eq(body.error, 'registry_unavailable', 'names the error');
  } finally { await s.close(); }
  const throwing = await startServer(handlerDeps({
    resolveAgentOwner: async () => { throw new Error('registry down'); },
  }));
  try {
    const { status } = await get(throwing.port, '/api/agent/identity?tokenId=1004');
    eq(status, 502, 'throwing resolver is 502');
  } finally { await throwing.close(); }
});

test('06. identity fails closed 503 with no resolver', async () => {
  const s = await startServer(handlerDeps({ resolveAgentOwner: undefined }));
  try {
    const { status, body } = await get(s.port, '/api/agent/identity?tokenId=1004');
    eq(status, 503, '503');
    eq(body.error, 'discovery_unavailable', 'names the error');
  } finally { await s.close(); }
});

// ── server: GET /api/agent/card ───────────────────────────────────────────

test('07. card #1804 returns the exact served bytes and the parsed card', async () => {
  const s = await startServer(handlerDeps());
  try {
    const { status, body } = await get(s.port, '/api/agent/card?tokenId=1804');
    eq(status, 200, '200');
    eq(body.ok, true, 'ok');
    eq(body.tokenId, 1804, 'tokenId 1804');
    eq(body.agentUri, CARD_URL_1804, 'URI');
    eq(body.rawText, cardText, 'raw bytes are the exact served text');
    eq(createHash('sha256').update(Buffer.from(body.rawText, 'utf8')).digest('hex'), CARD_HASH_1804, 'raw bytes hash to the on-chain metadata hash');
    eq(body.card.name, 'ShopBot (defended) — Vouch demo target', 'parsed card name');
  } finally { await s.close(); }
});

test('08. card fails 502 when the record names no URI or the host cannot be read', async () => {
  const s = await startServer(handlerDeps());
  try {
    const noUri = await get(s.port, '/api/agent/card?tokenId=1500');
    eq(noUri.status, 502, 'no URI is 502');
    eq(noUri.body.error, 'card_unavailable', 'names the error');
    const noHost = await get(s.port, '/api/agent/card?tokenId=1004');
    eq(noHost.status, 502, 'unreadable host is 502');
    eq(noHost.body.error, 'card_unavailable', 'names the error');
  } finally { await s.close(); }
});

test('09. card fails 502 when the served bytes are not a valid card', async () => {
  const s = await startServer(handlerDeps({
    resolveAgentOwner: async () => ({ ok: true, ownerAccount: OWNER_1804, agentWallet: OWNER_1804, status: 'Active', metadataHashHex: CARD_HASH_1804, agentUri: 'https://example.invalid/bad.json' }),
  }));
  try {
    const { status, body } = await get(s.port, '/api/agent/card?tokenId=1804');
    eq(status, 502, '502');
    eq(body.error, 'card_invalid', 'names the error');
  } finally { await s.close(); }
});

test('10. card rejects a bad token id with 400 and fails 503 with no card fetch', async () => {
  const s = await startServer(handlerDeps());
  try {
    const { status } = await get(s.port, '/api/agent/card?tokenId=abc');
    eq(status, 400, 'bad token id is 400');
  } finally { await s.close(); }
  const noFetch = await startServer(handlerDeps({ fetchRegisteredCard: undefined }));
  try {
    const { status, body } = await get(noFetch.port, '/api/agent/card?tokenId=1804');
    eq(status, 503, 'no card fetch is 503');
    eq(body.error, 'discovery_unavailable', 'names the error');
  } finally { await noFetch.close(); }
});

// ── UI: per-token loader, router, dynamic ids ────────────────────────────

test('11. identity loader is per-token: no hardcoded hash, fetches identity + card', () => {
  notOk(html.includes('GATEWAY_CARD_EXPECTED_SHA256'), 'hardcoded expected-hash constant is gone');
  const loader = extractFunctionSource('loadIdentityCard');
  notOk(loader.includes('3f6144046d843b7'), 'loader carries no hardcoded hash');
  notOk(loader.includes('2777'), 'loader carries no hardcoded byte count');
  ok(loader.includes("'/api/agent/identity?tokenId='"), 'loader fetches the per-token identity');
  ok(loader.includes("'/api/agent/card?tokenId='"), 'loader fetches the per-token card');
  ok(loader.includes('metadataHashHex'), 'loader reads the hash from the identity response');
  ok(loader.includes('identityCardLoadedFor'), 'loader tracks the loaded token, not a boolean');
  const copy = extractFunctionSource('renderIdentityTokenCopy');
  ok(copy.includes("identity.metadataHashHex"), 'copy renderer uses the identity hash');
  ok(copy.includes("identity.agentUri"), 'copy renderer uses the identity URI');
});

test('12. router strips a ?tokenId= query inline and passes it to the loader', () => {
  const router = extractFunctionSource('handleRouteChange');
  ok(router.includes("cleaned.indexOf('?')"), 'router strips the query from the path');
  ok(router.includes('tokenId=([^&]*)'), 'router parses tokenId from the query');
  ok(router.includes('loadIdentityCard(routeTokenId)'), 'identity route passes the token id');
  notOk(router.includes('renderIdentityTokenCopy('), 'router calls no loader helper');
  notOk(router.includes('loadIdentityCard()'), 'router never loads identity without a token');
});

test('13. identity page renders token facts into dynamic ids with a neutral initial paint', () => {
  for (const id of ['identity-title-token', 'identity-title-name', 'identity-summary-line', 'identity-passport-heading', 'identity-trust-heading', 'identity-no-score-line', 'identity-l2-token', 'identity-l3-hash', 'identity-registry-status-value', 'identity-card-uri-value', 'identity-card-uri-copy', 'identity-card-hash-value', 'identity-card-hash-copy', 'identity-card-hash-label']) {
    ok(html.includes(`id="${id}"`), `dynamic id ${id} exists`);
  }
  ok(html.includes('id="identity-card-hash-value">not verified'), 'hash value starts neutral');
  ok(html.includes('id="identity-card-uri-value">not verified'), 'URI value starts neutral');
  ok(html.includes('id="identity-registry-status-value">not verified'), 'status starts neutral');
  ok(html.includes('id="identity-l3-hash">not verified'), 'evidence hash starts neutral');
  const section = html.slice(html.indexOf('PAGE 7: #/identity'), html.indexOf('PAGE 8: #/transactions'));
  notOk(section.includes('3f6144046d843b7'), 'identity page carries no hardcoded hash literal');
  notOk(section.includes('2,777 bytes'), 'identity page carries no hardcoded byte count');
});

// ── runner ──────────────────────────────────────────────────────────────

let failed = 0;
let n = 0;
for (const [name, fn] of tests) {
  n++;
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}\n       ${String((e as Error)?.message ?? e).replace(/\n/g, '\n       ')}`);
  }
}
console.log(`\nidentity-per-token: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
