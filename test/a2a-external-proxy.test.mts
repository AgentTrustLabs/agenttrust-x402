/**
 * External-agent A2A proxy: POST /api/a2a/external sends one A2A
 * JSON-RPC message/send to an agent registered by ANOTHER operator.
 *
 * Server rules pinned here:
 *   - the endpoint is resolved server-side from the registry
 *     (agent_of → card URI → the card's A2A service endpoint), never
 *     taken from the client: no open proxy;
 *   - only method message/send is proxied; anything else is 400;
 *   - a bad body, a bad token id, or a payload without a message is
 *     400; an oversized body is 400;
 *   - an unknown token, an unreadable registry, a missing card URI,
 *     or a card without an A2A endpoint is 502; missing deps are 503;
 *   - the upstream answer is returned verbatim (status + body): a 402
 *     carries the x402 challenge with its own payTo, never the local
 *     registry's;
 *   - the pinned transport refuses non-https, loopback, private,
 *     link-local, CGNAT, multicast, and IPv4-mapped-IPv6 destinations,
 *     and verifies TLS against the destination hostname.
 *
 * Transport rules pinned here (postJsonPinned, src/verify/crossAgent):
 *   - https only; DNS-pinned; response size-capped; deadline-bounded;
 *   - a 402 is a successful transport result; a refused destination,
 *     a timeout, or an oversized body is a transport failure.
 *
 * The real-socket happy path runs against a local HTTPS server whose
 * certificate is generated with openssl for the name a2a.test, with an
 * injected lookup mapping a2a.test to 127.0.0.1 and the test CA passed
 * explicitly. Without the test CA the handshake fails; without the
 * test-only allowPrivateHosts flag the pinned destination is refused.
 *
 * Fixture card is the live #1804 "ShopBot (defended)" card
 * (test/fixtures/shopbot-1804-card.json). No chain, no broadcast.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/a2a-external-proxy.test.mts
 */

import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { execSync } from 'node:child_process';
import { eq, ok, notOk } from './helpers.mjs';
import { WalletSession } from '../src/pairing/walletSession.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { postJsonPinned } from '../src/verify/crossAgent.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER_1804 = '3zLzwFcYBkRE4LhWabzBtrBwo9nN8BY7eJqhHoUii5LgGVFLVG';
const OWNER_1004 = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const CARD_URL_1804 = 'https://vouch.mdloglabs.org/agents/shopbot-defended/.well-known/agent-card.json';
const A2A_ENDPOINT_1804 = 'https://vouch.mdloglabs.org/agents/shopbot-defended/a2a';
const URI_1004 = 'https://api.sabokun.my.id/agenttrust/.well-known/agent-card.json';
const PAYTO_402 = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';

const cardText = readFileSync(join(root, 'test', 'fixtures', 'shopbot-1804-card.json'), 'utf8');
const cardJson = JSON.parse(cardText) as Record<string, unknown>;

const CHALLENGE_402 = {
  x402Version: '1',
  accepts: [{
    scheme: 'exact',
    network: CAIP2,
    maxAmountRequired: '1',
    asset: 'CCD',
    payTo: PAYTO_402,
    description: 'Pay 1 microCCD to call shop',
  }],
};
const RESULT_200 = { jsonrpc: '2.0', id: 'ext-1804-x', result: { kind: 'task', id: 'task-1', status: { state: 'completed' } } };

function sendPayload(text = 'buy milk') {
  return {
    jsonrpc: '2.0',
    id: 'ext-1804-test',
    method: 'message/send',
    params: { message: { messageId: 'msg-1', role: 'user', parts: [{ kind: 'text', text }] } },
  };
}

// ── transport: injected fetch ────────────────────────────────────────────

test('01. postJsonPinned refuses non-https endpoints', async () => {
  const r = await postJsonPinned('http://example.com/a2a', '{}');
  eq(r.ok, false, 'http refused');
  ok(String(r.error).includes('https'), 'names https, got: ' + r.error);
});

test('02. postJsonPinned refuses loopback, localhost, and private hosts', async () => {
  for (const endpoint of [
    'https://127.0.0.1:4021/a2a',
    'https://localhost:4021/a2a',
    'https://10.0.0.5/a2a',
    'https://192.168.1.1/a2a',
    'https://169.254.169.254/a2a',
    'https://[::ffff:127.0.0.1]/a2a',
  ]) {
    const r = await postJsonPinned(endpoint, '{}');
    eq(r.ok, false, `${endpoint} refused`);
    ok(r.error !== null && r.error.length > 0, 'names a reason');
  }
});

test('03. postJsonPinned passes a 200 JSON-RPC result through an injected fetch', async () => {
  let seen: { url: string; method: string; contentType: string; body: string } | null = null;
  const r = await postJsonPinned('https://example.com/a2a', JSON.stringify(sendPayload()), {
    fetchImpl: async (url, init) => {
      seen = { url, method: init.method, contentType: init.headers['content-type'], body: init.body };
      return { ok: true, status: 200, text: async () => JSON.stringify(RESULT_200) };
    },
  });
  eq(r.ok, true, 'transport ok');
  eq(r.status, 200, 'status 200');
  eq((r.body as Record<string, unknown>).result !== undefined, true, 'result carried');
  eq(seen!.method, 'POST', 'POST method');
  eq(seen!.contentType, 'application/json', 'JSON content type');
  eq(JSON.parse(seen!.body).method, 'message/send', 'payload forwarded verbatim');
});

test('04. postJsonPinned passes a 402 challenge through as a transport success', async () => {
  const r = await postJsonPinned('https://example.com/a2a', JSON.stringify(sendPayload('expensive')), {
    fetchImpl: async () => ({ ok: true, status: 402, text: async () => JSON.stringify(CHALLENGE_402) }),
  });
  eq(r.ok, true, '402 is a transport success');
  eq(r.status, 402, 'status 402');
  eq(((r.body as Record<string, unknown>).accepts as Array<Record<string, unknown>>)[0]!.payTo, PAYTO_402, 'challenge payTo carried');
});

test('05. postJsonPinned fails on a non-JSON body and an oversized body', async () => {
  const notJson = await postJsonPinned('https://example.com/a2a', '{}', {
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'not json' }),
  });
  eq(notJson.ok, false, 'non-JSON fails');
  ok(String(notJson.error).includes('not JSON'), 'names the problem');
  const big = await postJsonPinned('https://example.com/a2a', '{}', {
    maxBytes: 10,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(RESULT_200) }),
  });
  eq(big.ok, false, 'oversized fails');
  ok(String(big.error).includes('exceeds'), 'names the cap');
});

test('06. postJsonPinned fails closed when the fetch throws', async () => {
  const r = await postJsonPinned('https://example.com/a2a', '{}', {
    fetchImpl: async () => { throw new Error('socket hangup'); },
  });
  eq(r.ok, false, 'throw fails closed');
  eq(r.status, 0, 'no status');
});

// ── transport: real socket against a local HTTPS server ──────────────────

interface LocalA2a {
  port: number;
  certPem: string;
  close: () => Promise<void>;
}

async function startLocalA2a(): Promise<LocalA2a> {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-proxy-'));
  execSync(`openssl req -x509 -newkey rsa:2048 -keyout ${dir}/key.pem -out ${dir}/cert.pem -days 1 -nodes -subj "/CN=a2a.test" -addext "subjectAltName=DNS:a2a.test"`, { stdio: 'pipe' });
  const key = readFileSync(join(dir, 'key.pem'), 'utf8');
  const certPem = readFileSync(join(dir, 'cert.pem'), 'utf8');
  const server = createHttpsServer({ key, cert: certPem }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => { chunks.push(c); });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.includes('expensive')) {
        res.writeHead(402, { 'content-type': 'application/json' });
        res.end(JSON.stringify(CHALLENGE_402));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(RESULT_200));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    certPem,
    close: () => new Promise<void>((resolve) => {
      server.close(() => { rmSync(dir, { recursive: true, force: true }); resolve(); });
    }),
  };
}

const testLookup = async (host: string) => {
  if (host === 'a2a.test') return [{ address: '127.0.0.1', family: 4 }];
  throw new Error(`unexpected lookup for ${host}`);
};

test('07. postJsonPinned reaches a local HTTPS server over the pinned transport', async () => {
  const local = await startLocalA2a();
  try {
    const r = await postJsonPinned(`https://a2a.test:${local.port}/a2a`, JSON.stringify(sendPayload()), {
      lookup: testLookup,
      ca: local.certPem,
      allowPrivateHosts: true,
    });
    eq(r.ok, true, 'transport ok, got: ' + r.error);
    eq(r.status, 200, 'status 200');
    eq(((r.body as Record<string, unknown>).result as Record<string, unknown>).kind, 'task', 'task result carried');
  } finally { await local.close(); }
});

test('08. postJsonPinned carries a real 402 from the local server', async () => {
  const local = await startLocalA2a();
  try {
    const r = await postJsonPinned(`https://a2a.test:${local.port}/a2a`, JSON.stringify(sendPayload('expensive')), {
      lookup: testLookup,
      ca: local.certPem,
      allowPrivateHosts: true,
    });
    eq(r.ok, true, '402 is a transport success');
    eq(r.status, 402, 'status 402');
    eq(((r.body as Record<string, unknown>).accepts as Array<Record<string, unknown>>)[0]!.payTo, PAYTO_402, 'challenge payTo');
  } finally { await local.close(); }
});

test('09. postJsonPinned refuses the pinned destination without the test-only flag', async () => {
  const local = await startLocalA2a();
  try {
    const r = await postJsonPinned(`https://a2a.test:${local.port}/a2a`, JSON.stringify(sendPayload()), {
      lookup: testLookup,
      ca: local.certPem,
    });
    eq(r.ok, false, 'private destination refused by default');
    ok(String(r.error).includes('prohibited'), 'names the prohibition, got: ' + r.error);
  } finally { await local.close(); }
});

test('10. postJsonPinned verifies TLS: an untrusted CA fails the handshake', async () => {
  const local = await startLocalA2a();
  try {
    const r = await postJsonPinned(`https://a2a.test:${local.port}/a2a`, JSON.stringify(sendPayload()), {
      lookup: testLookup,
      allowPrivateHosts: true,
    });
    eq(r.ok, false, 'untrusted certificate fails');
    ok(r.error !== null && r.error.length > 0, 'names a reason');
  } finally { await local.close(); }
});

// ── route: POST /api/a2a/external ─────────────────────────────────────────

const records: Record<string, Record<string, unknown>> = {
  '1804': { ownerAccount: OWNER_1804, agentWallet: OWNER_1804, status: 'Active', metadataHashHex: 'cde6c243887598d08d79eebd1c37de28d657f8aa2c3fcf55c7be40afe1a4d251', agentUri: CARD_URL_1804 },
  '1004': { ownerAccount: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d', agentWallet: '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E', status: 'Active', metadataHashHex: '3f6144046d843b7bae1b071f279e26c4dc0c4711a30b925220c1dbf94aeab564', agentUri: URI_1004 },
  '1500': { ownerAccount: '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf', agentWallet: null, status: 'Active', metadataHashHex: null, agentUri: null },
};

function cardWithEndpoint(endpoint: string | null): string {
  const copy = JSON.parse(cardText) as Record<string, any>;
  if (endpoint === null) delete copy.services;
  else copy.services = [{ name: 'A2A', endpoint, version: '0.3.0' }];
  return JSON.stringify(copy);
}

function handlerDeps(over: Record<string, unknown> = {}) {
  const calls: Array<{ endpoint: string; payloadText: string }> = [];
  const sessions = new SessionManager();
  const token = sessions.createSession({ walletAddress: OWNER_1004, agentId: '1004', network: CAIP2, pairingId: 'p-ext' }).token;
  const deps = {
    store: null as never,
    session: new WalletSession(),
    sessions,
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
      if (agentUri === URI_1004) return { ok: true, rawText: cardWithEndpoint(null) };
      return { ok: false, reason: 'card fetch failed' };
    },
    postExternalMessage: async (endpoint: string, payloadText: string) => {
      calls.push({ endpoint, payloadText });
      return { ok: true, status: 200, body: RESULT_200, rawText: JSON.stringify(RESULT_200), error: null, failure: 'none' as const };
    },
    ...over,
  } as Parameters<typeof createPairingHandler>[0];
  return { deps, calls, token };
}

async function startServer(deps: Parameters<typeof createPairingHandler>[0]) {
  const server = createServer(createPairingHandler(deps));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function post(port: number, path: string, body: unknown, raw?: string, token?: string) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: raw ?? JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

test('11. route resolves the endpoint from the registry and returns the upstream answer', async () => {
  const { deps, calls, token } = handlerDeps();
  const s = await startServer(deps);
  try {
    const { status, body } = await post(s.port, '/api/a2a/external', { tokenId: 1804, payload: sendPayload() }, undefined, token);
    eq(status, 200, '200');
    eq(body.ok, true, 'ok');
    eq(body.tokenId, 1804, 'token id');
    eq(body.endpoint, A2A_ENDPOINT_1804, 'endpoint from the registered card');
    eq(body.status, 200, 'upstream status');
    eq((body.body as Record<string, unknown>).result !== undefined, true, 'upstream body carried');
    eq(calls.length, 1, 'one upstream call');
    eq(calls[0]!.endpoint, A2A_ENDPOINT_1804, 'transport called with the registered endpoint');
    eq(JSON.parse(calls[0]!.payloadText).method, 'message/send', 'payload forwarded');
  } finally { await s.close(); }
});

test('12. route passes a 402 challenge through with the challenge payTo', async () => {
  const { deps, token } = handlerDeps({
    postExternalMessage: async () => ({ ok: true, status: 402, body: CHALLENGE_402, rawText: JSON.stringify(CHALLENGE_402), error: null, failure: 'none' as const }),
  });
  const s = await startServer(deps);
  try {
    const { status, body } = await post(s.port, '/api/a2a/external', { tokenId: 1804, payload: sendPayload('expensive') }, undefined, token);
    eq(status, 200, 'route answers 200 for a proxied 402');
    eq(body.status, 402, 'upstream status 402');
    eq((body.body as Record<string, unknown>).accepts !== undefined, true, 'challenge carried');
    eq(((body.body as Record<string, unknown>).accepts as Array<Record<string, unknown>>)[0]!.payTo, PAYTO_402, 'challenge payTo, never the local registry');
  } finally { await s.close(); }
});

test('13. route rejects a wrong method, a missing payload, and a bad token id with 400', async () => {
  const { deps, token } = handlerDeps();
  const s = await startServer(deps);
  try {
    const wrongMethod = await post(s.port, '/api/a2a/external', { tokenId: 1804, payload: { jsonrpc: '2.0', id: 'x', method: 'tasks/list', params: {} } }, undefined, token);
    eq(wrongMethod.status, 400, 'wrong method is 400');
    eq(wrongMethod.body.error, 'unsupported_method', 'names the error');
    const noPayload = await post(s.port, '/api/a2a/external', { tokenId: 1804 }, undefined, token);
    eq(noPayload.status, 400, 'missing payload is 400');
    const noMessage = await post(s.port, '/api/a2a/external', { tokenId: 1804, payload: { jsonrpc: '2.0', id: 'x', method: 'message/send', params: {} } }, undefined, token);
    eq(noMessage.status, 400, 'payload without a message is 400');
    const badToken = await post(s.port, '/api/a2a/external', { tokenId: 'abc', payload: sendPayload() }, undefined, token);
    eq(badToken.status, 400, 'bad token id is 400');
    eq(badToken.body.error, 'invalid_token_id', 'names the error');
    const badJson = await post(s.port, '/api/a2a/external', null, '{not json', token);
    eq(badJson.status, 400, 'malformed JSON is 400');
    eq(badJson.body.error, 'invalid_body', 'names the error');
  } finally { await s.close(); }
});

test('14. route never answers an oversized body: the connection is torn down', async () => {
  const { deps, token } = handlerDeps();
  const s = await startServer(deps);
  try {
    // readBody destroys the socket past 8 KiB, so the client sees a
    // failed fetch instead of a 400 — the route never sees the body
    // and nothing is proxied. That is the property pinned here.
    let threw = false;
    try {
      await post(s.port, '/api/a2a/external', null, JSON.stringify({ tokenId: 1804, payload: sendPayload('x'.repeat(9000)) }), token);
    } catch {
      threw = true;
    }
    ok(threw, 'oversized body gets no answer');
  } finally { await s.close(); }
});

test('15. route fails 502 for an unknown token, a missing card URI, and a card without an endpoint', async () => {
  const { deps, token } = handlerDeps();
  const s = await startServer(deps);
  try {
    const unknown = await post(s.port, '/api/a2a/external', { tokenId: 9999, payload: sendPayload() }, undefined, token);
    eq(unknown.status, 502, 'unknown token is 502');
    eq(unknown.body.error, 'registry_unavailable', 'names the error');
    const noUri = await post(s.port, '/api/a2a/external', { tokenId: 1500, payload: sendPayload() }, undefined, token);
    eq(noUri.status, 502, 'missing card URI is 502');
    eq(noUri.body.error, 'card_unavailable', 'names the error');
    const noEndpoint = await post(s.port, '/api/a2a/external', { tokenId: 1004, payload: sendPayload() }, undefined, token);
    eq(noEndpoint.status, 502, 'card without an A2A endpoint is 502');
    eq(noEndpoint.body.error, 'endpoint_unavailable', 'names the error');
  } finally { await s.close(); }
});

test('16. route fails 502 when the upstream transport fails, and 503 with missing deps', async () => {
  const { deps, token } = handlerDeps({
    postExternalMessage: async () => ({ ok: false, status: 0, body: null, rawText: null, error: 'socket hangup', failure: 'transient' as const }),
  });
  const s = await startServer(deps);
  try {
    const { status, body } = await post(s.port, '/api/a2a/external', { tokenId: 1804, payload: sendPayload() }, undefined, token);
    eq(status, 502, 'transport failure is 502');
    eq(body.error, 'a2a_unavailable', 'names the error');
  } finally { await s.close(); }
  const noDepsBuilt = handlerDeps({ resolveAgentOwner: undefined, fetchRegisteredCard: undefined });
  const noDeps = await startServer(noDepsBuilt.deps);
  try {
    const { status, body } = await post(noDeps.port, '/api/a2a/external', { tokenId: 1804, payload: sendPayload() }, undefined, noDepsBuilt.token);
    eq(status, 503, 'missing deps are 503');
    eq(body.error, 'discovery_unavailable', 'names the error');
  } finally { await noDeps.close(); }
});

test('17. route refuses a loopback endpoint from a card through the real transport', async () => {
  const { deps, token } = handlerDeps({
    fetchRegisteredCard: async () => ({ ok: true, rawText: cardWithEndpoint('http://127.0.0.1:4021/a2a') }),
    postExternalMessage: undefined,
  });
  const s = await startServer(deps);
  try {
    const { status, body } = await post(s.port, '/api/a2a/external', { tokenId: 1804, payload: sendPayload() }, undefined, token);
    eq(status, 502, 'loopback endpoint is refused');
    eq(body.error, 'a2a_unavailable', 'names the error');
  } finally { await s.close(); }
});

test('18. route drives the real pinned transport end to end to a local agent', async () => {
  const local = await startLocalA2a();
  try {
    const { deps, token } = handlerDeps({
      fetchRegisteredCard: async () => ({ ok: true, rawText: cardWithEndpoint(`https://a2a.test:${local.port}/a2a`) }),
      postExternalMessage: (endpoint: string, payloadText: string) =>
        postJsonPinned(endpoint, payloadText, { lookup: testLookup, ca: local.certPem, allowPrivateHosts: true }),
    });
    const s = await startServer(deps);
    try {
      const { status, body } = await post(s.port, '/api/a2a/external', { tokenId: 1804, payload: sendPayload() }, undefined, token);
      eq(status, 200, '200');
      eq(body.status, 200, 'upstream status 200');
      eq(body.endpoint, `https://a2a.test:${local.port}/a2a`, 'endpoint from the card');
      const challenge = await post(s.port, '/api/a2a/external', { tokenId: 1804, payload: sendPayload('expensive') }, undefined, token);
      eq(challenge.body.status, 402, 'upstream 402 carried');
      eq(((challenge.body.body as Record<string, unknown>).accepts as Array<Record<string, unknown>>)[0]!.payTo, PAYTO_402, 'challenge payTo');
    } finally { await s.close(); }
  } finally { await local.close(); }
});

test('19. route answers 401 without a bearer session', async () => {
  const { deps, token } = handlerDeps();
  const s = await startServer(deps);
  try {
    const noToken = await post(s.port, '/api/a2a/external', { tokenId: 1804, payload: sendPayload() });
    eq(noToken.status, 401, 'no token is 401');
    eq(noToken.body.error, 'malformed_token', 'names the error');
    const badToken = await post(s.port, '/api/a2a/external', { tokenId: 1804, payload: sendPayload() }, undefined, 'bogus');
    eq(badToken.status, 401, 'unknown token is 401');
    const authed = await post(s.port, '/api/a2a/external', { tokenId: 1804, payload: sendPayload() }, undefined, token);
    eq(authed.status, 200, 'bearer session admitted');
  } finally { await s.close(); }
});

test('20. route answers 429 on the eleventh admitted request in a window', async () => {
  const { deps, calls, token } = handlerDeps();
  const s = await startServer(deps);
  try {
    for (let i = 0; i < 10; i++) {
      const r = await post(s.port, '/api/a2a/external', { tokenId: 1804, payload: sendPayload() }, undefined, token);
      eq(r.status, 200, `admitted ${i + 1}`);
    }
    eq(calls.length, 10, 'ten upstream calls admitted');
    const limited = await post(s.port, '/api/a2a/external', { tokenId: 1804, payload: sendPayload() }, undefined, token);
    eq(limited.status, 429, 'eleventh is 429');
    eq(limited.body.error, 'rate_limited', 'names the error');
    eq(calls.length, 10, 'no eleventh upstream call');
  } finally { await s.close(); }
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
console.log(`\na2a-external-proxy: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
