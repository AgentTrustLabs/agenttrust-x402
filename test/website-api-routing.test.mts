/**
 * Website API routing layer + A2A client (web/api-routing.mjs,
 * web/a2a-client.mjs).
 *
 * Covers:
 *   - route ownership: every real API path resolves to the service that
 *     owns it (pairing / resource / a2a); unknown paths resolve to none;
 *   - configuration: missing, invalid, and legacy bases; the 'same-origin'
 *     literal; unbuilt placeholders;
 *   - URL building: same-origin vs absolute bases, unconfigured services
 *     fail closed, unknown services and bad paths are rejected;
 *   - service unavailability: unreachable fetch, HTTP 404/503, timeout,
 *     non-JSON bodies — all through an injected mock fetch, never a live
 *     host;
 *   - A2A data display: Agent Card validation, gateway-card raw bytes +
 *     SHA-256 integrity, task list/detail parsing, JSON-RPC SendMessage /
 *     GetTask request shapes, payment-required and receipts extraction,
 *     artifact extraction, paid/free skill detection.
 *
 * Fully offline. No network, no broadcast, no signing, no credentials.
 * Fixture values only (digests/hashes are invented, never real payments).
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/website-api-routing.test.mts
 */

import { createHash } from 'node:crypto';
import { eq, notOk, ok, throws } from './helpers.mjs';
import {
  API_BASE_UNSET,
  apiUrlFor,
  apiUrlForPath,
  fetchJson,
  fetchJsonForPath,
  resolveApiConfig,
  resolveServiceBase,
  routeOwnerFor,
} from '../web/api-routing.mjs';
import {
  a2aJsonRpcPath,
  a2aRpc,
  cancelA2ATask,
  fetchAgentCard,
  fetchGatewayCardRaw,
  getA2ATask,
  getA2ATaskViaRpc,
  listA2ATasks,
  listA2ATasksViaRpc,
  parsePaymentRequiredFromTask,
  parseReceiptsFromTask,
  sendA2AMessage,
  sha256HexText,
  skillPaidState,
  taskArtifacts,
  taskIsTerminal,
  taskState,
  validateDisplayCard,
} from '../web/a2a-client.mjs';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// ── mock fetch ────────────────────────────────────────────────────────────

type MockResponse = {
  status: number;
  ok: boolean;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
};

function mockResponse(status: number, body: unknown, rawText?: string): MockResponse {
  const text = rawText !== undefined ? rawText : typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => {
      if (typeof body === 'string') throw new SyntaxError('not JSON');
      return body;
    },
    text: async () => text,
  };
}

function mockFetch(handler: (url: string, init?: Record<string, unknown>) => MockResponse | Promise<MockResponse>) {
  const calls: Array<{ url: string; init?: Record<string, unknown> }> = [];
  const fn = async (url: string, init?: Record<string, unknown>) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { fn: fn as unknown as typeof fetch, calls };
}

const throwingFetch = async (): Promise<never> => {
  throw new Error('fetch failed: connection refused');
};

const neverFetch = (url: string, init?: { signal?: AbortSignal }): Promise<never> =>
  new Promise((_resolve, reject) => {
    // A real fetch rejects with an AbortError when its signal aborts; the
    // mock must do the same or the timeout path can never settle.
    const signal = init && init.signal;
    if (signal) {
      if (signal.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
        return;
      }
      signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    }
  });

// ── fixtures ──────────────────────────────────────────────────────────────

const CARD = {
  name: 'AgentTrust Agent #1004',
  description: 'AgentTrust autonomous agent on Concordium Testnet.',
  version: '1.0.0',
  defaultInputModes: ['text/markdown'],
  defaultOutputModes: ['text/markdown'],
  capabilities: { streaming: false, pushNotifications: false, extensions: [] },
  supportedInterfaces: [{ url: 'http://127.0.0.1:4020/a2a/agents/1004/jsonrpc', protocolBinding: 'JSONRPC', protocolVersion: '2.0' }],
  skills: [
    { id: 'echo', name: 'Echo', description: 'Returns the input text verbatim. Free — no payment required.', tags: ['echo', 'free', 'text'] },
    { id: 'reverse_text', name: 'Reverse text', description: 'Reverses the input text. Costs 1 µCCD per call, paid via x402.', tags: ['reverse', 'paid', 'text', 'x402'] },
  ],
};

const GATEWAY_CARD = {
  name: 'AgentTrust Gateway',
  description: 'Reusable trust and commerce gateway.',
  url: 'https://api.sabokun.my.id/agenttrust/.well-known/agent-card.json',
  version: '1.0.0',
  defaultInputModes: ['text/markdown'],
  defaultOutputModes: ['text/markdown'],
  authentication: { schemes: [] },
  skills: [
    { id: 'identity-verification', name: 'Agent Identity Verification', description: 'Resolve a CIS-8004 agent.', tags: [] },
  ],
  capabilities: { streaming: false, pushNotifications: false, extensions: [] },
};

const TASK_COMPLETED = {
  id: 'task-1',
  contextId: 'ctx-1',
  status: {
    state: 'TASK_STATE_COMPLETED',
    message: {
      role: 'ROLE_AGENT',
      parts: [{ text: 'done' }],
      metadata: {
        'x402.payment.receipts': [{ paymentDigest: 'aa'.repeat(32), transactionHash: 'bb'.repeat(32), block: 51107042 }],
      },
    },
  },
  artifacts: [{ name: 'result', parts: [{ text: 'cba' }, { data: { inputChars: 3 } }] }],
};

const TASK_PAYMENT_REQUIRED = {
  id: 'task-2',
  contextId: 'ctx-1',
  status: {
    state: 'TASK_STATE_INPUT_REQUIRED',
    message: {
      role: 'ROLE_AGENT',
      parts: [{ text: 'Payment required.' }],
      metadata: {
        'x402.payment.status': 'payment-required',
        'x402.payment.required': {
          x402Version: 2,
          accepts: [{
            scheme: 'exact', network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27', asset: 'CCD',
            amount: '1', payTo: '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5',
            maxTimeoutSeconds: 300, extra: { feePayer: '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK' },
          }],
        },
      },
    },
  },
};

function fullConfig() {
  return resolveApiConfig({
    pairing: 'http://127.0.0.1:4518',
    resource: 'https://api.sabokun.my.id/agenttrust',
    a2a: 'http://127.0.0.1:4020',
    legacy: API_BASE_UNSET,
  });
}

// ── 1. route ownership ────────────────────────────────────────────────────

test('01. pairing routes resolve to the pairing service', () => {
  for (const path of [
    '/api/config', '/api/status', '/api/session', '/api/session/health', '/api/session/revoke',
    '/api/challenge', '/api/verify', '/api/pair', '/api/unlink', '/api/disconnect',
    '/api/permission', '/api/permission/challenge', '/api/permission/grant', '/api/permission/control',
    '/api/approvals', '/api/approval/request', '/api/approval/approve', '/api/approval/reject',
    '/api/activity', '/api/wallets', '/api/wallets?owner=x', '/api/wallet', '/api/wallet/challenge',
    '/api/wallet/provision', '/api/wallet/control', '/api/x402/requirement', '/api/x402/access',
    '/api/owner/authorization?walletAddress=x&agentId=1004', '/api/owner/challenge',
    '/api/owner/authorize', '/api/owner/revoke',
    '/api/skills', '/api/skills/invoke', '/api/a2a/tasks', '/api/a2a/tasks/some-id',
  ]) {
    eq(routeOwnerFor(path), 'pairing', `owner of ${path}`);
  }
});

test('02. resource routes resolve to the resource service', () => {
  for (const path of [
    '/protected', '/api/services', '/api/services/svc-1', '/api/payments', '/api/payments/abc',
    '/.well-known/agent-card.json',
  ]) {
    eq(routeOwnerFor(path), 'resource', `owner of ${path}`);
  }
});

test('03. A2A routes resolve to the a2a service', () => {
  for (const path of [
    '/a2a/agents/1004/.well-known/agent-card.json',
    '/a2a/agents/1004/jsonrpc',
    '/a2a/agents/1004',
  ]) {
    eq(routeOwnerFor(path), 'a2a', `owner of ${path}`);
  }
});

test('04. unknown routes resolve to no service', () => {
  for (const path of ['/api/unknown', '/foo', '/api', '/a2a', '/api/payments2', '', 'api/payments', '/api/a2a/other']) {
    eq(routeOwnerFor(path), null, `owner of ${JSON.stringify(path)}`);
  }
});

test('05. longest prefix wins and /api/wallets does not collide with /api/wallet', () => {
  eq(routeOwnerFor('/api/wallets'), 'pairing', '/api/wallets');
  eq(routeOwnerFor('/api/wallet'), 'pairing', '/api/wallet');
  eq(routeOwnerFor('/api/approval/approve'), 'pairing', '/api/approval/approve');
  eq(routeOwnerFor('/api/approvals'), 'pairing', '/api/approvals');
});

// ── 2. configuration ──────────────────────────────────────────────────────

test('06. all three bases configured from URLs (trailing slash stripped)', () => {
  const cfg = resolveApiConfig({
    pairing: 'http://127.0.0.1:4518/',
    resource: 'https://api.sabokun.my.id/agenttrust/',
    a2a: 'http://127.0.0.1:4020',
    legacy: API_BASE_UNSET,
  });
  eq(cfg.pairing.base, 'http://127.0.0.1:4518', 'pairing base');
  eq(cfg.resource.base, 'https://api.sabokun.my.id/agenttrust', 'resource base');
  eq(cfg.a2a.base, 'http://127.0.0.1:4020', 'a2a base');
  ok(cfg.pairing.configured && cfg.resource.configured && cfg.a2a.configured, 'all configured');
});

test('07. empty pairing means same origin; empty resource/a2a means not configured', () => {
  const cfg = resolveApiConfig({ pairing: '', resource: '', a2a: '', legacy: API_BASE_UNSET });
  eq(cfg.pairing.configured, true, 'pairing configured');
  eq(cfg.pairing.base, '', 'pairing same origin');
  eq(cfg.resource.configured, false, 'resource not configured');
  eq(cfg.a2a.configured, false, 'a2a not configured');
});

test('08. all unset means pairing same-origin, resource and a2a not configured', () => {
  const cfg = resolveApiConfig({ pairing: API_BASE_UNSET, resource: API_BASE_UNSET, a2a: API_BASE_UNSET, legacy: API_BASE_UNSET });
  eq(cfg.pairing.configured, false, 'pairing not configured when explicitly unset');
  eq(cfg.resource.configured, false, 'resource not configured');
  eq(cfg.a2a.configured, false, 'a2a not configured');
});

test('09. an invalid base URL is a configuration error per service', () => {
  throws(() => resolveApiConfig({ pairing: 'ftp://example.com', resource: '', a2a: '', legacy: '' }), 'invalid_api_base_url:pairing', 'bad pairing base');
  throws(() => resolveApiConfig({ pairing: '', resource: 'not a url', a2a: '', legacy: '' }), 'invalid_api_base_url:resource', 'bad resource base');
  throws(() => resolveApiConfig({ pairing: '', resource: '', a2a: 'http://', legacy: '' }), 'invalid_api_base_url:a2a', 'bad a2a base');
  throws(() => resolveServiceBase('notaurl', false), 'invalid_api_base_url', 'bare resolve throws');
});

test('10. legacy single base is used only as the resource fallback', () => {
  const cfg = resolveApiConfig({ pairing: '', resource: '', a2a: '', legacy: 'https://api.sabokun.my.id/agenttrust' });
  eq(cfg.resource.base, 'https://api.sabokun.my.id/agenttrust', 'legacy becomes resource base');
  eq(cfg.resource.source, 'legacy', 'source is legacy');
  const cfg2 = resolveApiConfig({
    pairing: '', resource: 'https://resource.example.test', a2a: '', legacy: 'https://api.sabokun.my.id/agenttrust',
  });
  eq(cfg2.resource.base, 'https://resource.example.test', 'explicit resource base wins over legacy');
  eq(cfg2.resource.source, 'url', 'source is url');
});

test('11. the same-origin literal and unbuilt placeholders resolve to same origin', () => {
  const same = resolveServiceBase('same-origin', false);
  eq(same.configured, true, 'same-origin is configured');
  eq(same.base, '', 'same-origin base is empty');
  const unbuilt = resolveServiceBase('__AGENTTRUST_API_BASE_URL__', false);
  eq(unbuilt.configured, true, 'unbuilt placeholder is configured');
  eq(unbuilt.source, 'unbuilt', 'source is unbuilt');
});

// ── 3. URL building ───────────────────────────────────────────────────────

test('12. apiUrlFor builds absolute and same-origin URLs', () => {
  const cfg = fullConfig();
  eq(apiUrlFor(cfg, 'pairing', '/api/wallets'), 'http://127.0.0.1:4518/api/wallets', 'pairing absolute');
  eq(apiUrlFor(cfg, 'resource', '/api/payments'), 'https://api.sabokun.my.id/agenttrust/api/payments', 'resource absolute');
  eq(apiUrlFor(cfg, 'a2a', '/a2a/agents/1004/jsonrpc'), 'http://127.0.0.1:4020/a2a/agents/1004/jsonrpc', 'a2a absolute');
  const sameOrigin = resolveApiConfig({ pairing: '', resource: '', a2a: '', legacy: API_BASE_UNSET });
  eq(apiUrlFor(sameOrigin, 'pairing', '/api/config'), '/api/config', 'pairing same origin');
});

test('13. apiUrlFor fails closed on an unconfigured service, unknown service, bad path', () => {
  const cfg = resolveApiConfig({ pairing: '', resource: '', a2a: '', legacy: API_BASE_UNSET });
  throws(() => apiUrlFor(cfg, 'resource', '/api/payments'), 'service_not_configured:resource', 'resource not configured');
  throws(() => apiUrlFor(cfg, 'a2a', '/a2a/agents/1004/jsonrpc'), 'service_not_configured:a2a', 'a2a not configured');
  throws(() => apiUrlFor(cfg, 'payments', '/healthz'), 'unknown_service:payments', 'unknown service');
  // The worktree adds a fourth service, facilitator (Path S identity
  // verification), which defaults to same origin — it is a known
  // service, so it resolves instead of throwing.
  eq(apiUrlFor(cfg, 'facilitator', '/healthz'), '/healthz', 'facilitator known, same-origin by default');
  throws(() => apiUrlFor(cfg, 'pairing', 'api/config'), 'invalid_api_path', 'path without leading slash');
});

test('14. apiUrlForPath routes by ownership and rejects unknown routes', () => {
  const cfg = fullConfig();
  eq(apiUrlForPath(cfg, '/api/payments'), 'https://api.sabokun.my.id/agenttrust/api/payments', 'payments via resource');
  eq(apiUrlForPath(cfg, '/api/wallets'), 'http://127.0.0.1:4518/api/wallets', 'wallets via pairing');
  eq(apiUrlForPath(cfg, '/a2a/agents/1004/jsonrpc'), 'http://127.0.0.1:4020/a2a/agents/1004/jsonrpc', 'jsonrpc via a2a');
  throws(() => apiUrlForPath(cfg, '/api/unknown'), 'unknown_api_route:/api/unknown', 'unknown route');
});

// ── 4. service unavailability ────────────────────────────────────────────

test('15. fetchJson returns status + parsed body, and null body for non-JSON', async () => {
  const cfg = fullConfig();
  const { fn } = mockFetch(() => mockResponse(200, { ok: true, wallets: [] }));
  const res = await fetchJson(fn, cfg, 'pairing', '/api/wallets', undefined, 1000);
  eq(res.status, 200, 'status 200');
  eq((res.body as { ok: boolean }).ok, true, 'body parsed');
  const { fn: fn2 } = mockFetch(() => mockResponse(200, 'plain text'));
  const res2 = await fetchJson(fn2, cfg, 'resource', '/api/services', undefined, 1000);
  eq(res2.body, null, 'non-JSON body is null');
});

test('16. fetchJson surfaces HTTP 404 and 503 as statuses, not exceptions', async () => {
  const cfg = fullConfig();
  const { fn } = mockFetch(() => mockResponse(404, { ok: false, error: 'not_found' }));
  eq((await fetchJson(fn, cfg, 'pairing', '/api/a2a/tasks', undefined, 1000)).status, 404, '404 status');
  const { fn: fn2 } = mockFetch(() => mockResponse(503, { ok: false, error: 'a2a_tasks_unavailable' }));
  eq((await fetchJson(fn2, cfg, 'pairing', '/api/a2a/tasks', undefined, 1000)).status, 503, '503 status');
});

test('17. fetchJson throws api_unreachable when the fetch itself fails', async () => {
  const cfg = fullConfig();
  let caught = '';
  try {
    await fetchJson(throwingFetch as unknown as typeof fetch, cfg, 'pairing', '/api/config', undefined, 1000);
  } catch (e) {
    caught = (e as Error).message;
  }
  eq(caught, 'api_unreachable', 'unreachable error');
});

test('18. fetchJson throws request_timeout when the service never responds', async () => {
  const cfg = fullConfig();
  let caught = '';
  try {
    await fetchJson(neverFetch as unknown as typeof fetch, cfg, 'resource', '/api/payments', undefined, 10);
  } catch (e) {
    caught = (e as Error).message;
  }
  eq(caught, 'request_timeout', 'timeout error');
});

test('19. fetchJson never calls fetch for an unconfigured service', async () => {
  const cfg = resolveApiConfig({ pairing: '', resource: '', a2a: '', legacy: API_BASE_UNSET });
  let called = false;
  const spy = async () => {
    called = true;
    return mockResponse(200, {});
  };
  let caught = '';
  try {
    await fetchJson(spy as unknown as typeof fetch, cfg, 'resource', '/api/payments', undefined, 1000);
  } catch (e) {
    caught = (e as Error).message;
  }
  eq(caught, 'service_not_configured:resource', 'not configured error');
  eq(called, false, 'fetch never called');
});

test('20. fetchJsonForPath routes to the owning service and rejects unknown paths', async () => {
  const cfg = fullConfig();
  const { fn, calls } = mockFetch(() => mockResponse(200, { payments: [] }));
  await fetchJsonForPath(fn, cfg, '/api/payments', undefined, 1000);
  ok(calls[0].url.startsWith('https://api.sabokun.my.id/agenttrust/api/payments'), 'payments went to resource');
  let caught = '';
  try {
    await fetchJsonForPath(fn, cfg, '/nope', undefined, 1000);
  } catch (e) {
    caught = (e as Error).message;
  }
  eq(caught, 'unknown_api_route:/nope', 'unknown route error');
});

// ── 5. A2A data display ──────────────────────────────────────────────────

test('21. fetchAgentCard returns a valid card and its skills', async () => {
  const cfg = fullConfig();
  const { fn, calls } = mockFetch(() => mockResponse(200, CARD));
  const card = await fetchAgentCard(fn, cfg, '1004');
  eq(card.name, 'AgentTrust Agent #1004', 'card name');
  eq(card.skills.length, 2, 'two skills');
  eq(card.skills[0].id, 'echo', 'first skill echo');
  eq(card.skills[1].id, 'reverse_text', 'second skill reverse_text');
  eq(calls[0].url, 'http://127.0.0.1:4020/a2a/agents/1004/.well-known/agent-card.json', 'card URL');
});

test('22. fetchAgentCard rejects a malformed card and a non-200 response', async () => {
  const cfg = fullConfig();
  const { fn } = mockFetch(() => mockResponse(200, { name: 'x' }));
  let caught = '';
  try {
    await fetchAgentCard(fn, cfg, '1004');
  } catch (e) {
    caught = (e as Error).message;
  }
  ok(caught.startsWith('agent_card_invalid'), 'malformed card rejected');
  const { fn: fn2 } = mockFetch(() => mockResponse(404, { ok: false }));
  try {
    await fetchAgentCard(fn2, cfg, '1004');
  } catch (e) {
    caught = (e as Error).message;
  }
  eq(caught, 'agent_card_http_404', '404 rejected');
});

test('23. gateway card raw bytes hash to the expected SHA-256 (integrity check)', async () => {
  const cfg = fullConfig();
  const rawText = JSON.stringify(GATEWAY_CARD);
  const expected = createHash('sha256').update(rawText).digest('hex');
  const { fn } = mockFetch(() => mockResponse(200, GATEWAY_CARD, rawText));
  const { card, rawText: got } = await fetchGatewayCardRaw(fn, cfg);
  eq(card.name, 'AgentTrust Gateway', 'gateway card name');
  eq(got, rawText, 'raw bytes preserved');
  eq(await sha256HexText(got), expected, 'SHA-256 of raw bytes matches node:crypto');
});

test('24. listA2ATasks returns tasks + total, and fails closed on 503/404/malformed', async () => {
  const cfg = fullConfig();
  const payload = { ok: true, tasks: [{ taskId: 't1', taskState: 'TASK_STATE_COMPLETED', paymentStatus: 'not_required' }], total: 1 };
  const { fn, calls } = mockFetch(() => mockResponse(200, payload));
  const { tasks, total } = await listA2ATasks(fn, cfg, { limit: 50 });
  eq(total, 1, 'total 1');
  eq(tasks[0].taskId, 't1', 'task id');
  ok(calls[0].url.includes('/api/a2a/tasks?limit=50'), 'limit param sent');
  ok(calls[0].url.startsWith('http://127.0.0.1:4518/'), 'tasks went to pairing');
  const { fn: fn503 } = mockFetch(() => mockResponse(503, { ok: false, error: 'a2a_tasks_unavailable' }));
  let caught = '';
  try {
    await listA2ATasks(fn503, cfg, {});
  } catch (e) {
    caught = (e as Error).message;
  }
  eq(caught, 'a2a_tasks_unavailable', '503 means store not wired');
  const { fn: fn404 } = mockFetch(() => mockResponse(404, { ok: false }));
  try {
    await listA2ATasks(fn404, cfg, {});
  } catch (e) {
    caught = (e as Error).message;
  }
  eq(caught, 'a2a_tasks_not_mounted', '404 means deployment predates the mount');
  const { fn: fnBad } = mockFetch(() => mockResponse(200, { ok: true, tasks: 'nope' }));
  try {
    await listA2ATasks(fnBad, cfg, {});
  } catch (e) {
    caught = (e as Error).message;
  }
  eq(caught, 'a2a_tasks_malformed', 'malformed payload rejected');
});

test('25. getA2ATask returns the record and throws task_not_found on 404', async () => {
  const cfg = fullConfig();
  const record = { ok: true, taskId: 't1', taskState: 'TASK_STATE_COMPLETED', paymentStatus: 'settled', task: TASK_COMPLETED, events: [] };
  const { fn } = mockFetch(() => mockResponse(200, record));
  const got = await getA2ATask(fn, cfg, 't1');
  eq(got.taskId, 't1', 'record task id');
  const { fn: fn404 } = mockFetch(() => mockResponse(404, { ok: false, error: 'task_not_found' }));
  let caught = '';
  try {
    await getA2ATask(fn404, cfg, 'missing');
  } catch (e) {
    caught = (e as Error).message;
  }
  eq(caught, 'task_not_found', '404 is task_not_found');
});

test('26. sendA2AMessage posts the correct JSON-RPC request and returns the task', async () => {
  const cfg = fullConfig();
  let seenBody: Record<string, unknown> = {};
  let seenHeaders: Record<string, string> = {};
  const { fn, calls } = mockFetch((_url, init) => {
    const b = (init as { body?: string }).body || '';
    seenBody = JSON.parse(b) as Record<string, unknown>;
    seenHeaders = ((init as { headers?: Record<string, string> }).headers || {}) as Record<string, string>;
    return mockResponse(200, { jsonrpc: '2.0', id: seenBody.id, result: { task: TASK_COMPLETED } });
  });
  const result = await sendA2AMessage(fn, cfg, '1004', 'abc', 'reverse_text', undefined, CARD);
  eq((result.task as { id: string }).id, 'task-1', 'task returned');
  eq(seenBody.method, 'SendMessage', 'method SendMessage');
  eq(seenHeaders['a2a-version'], '1.0', 'A2A-Version header');
  ok(typeof seenHeaders['a2a-extensions'] === 'string' && seenHeaders['a2a-extensions'].includes('a2a-x402'), 'a2a-x402 extension header');
  const params = seenBody.params as { message: Record<string, unknown> };
  eq(params.message.role, 'ROLE_USER', 'role ROLE_USER');
  eq((params.message.metadata as Record<string, unknown>)['agenttrust.skillId'], 'reverse_text', 'skillId in message metadata');
  const parts = params.message.parts as Array<Record<string, unknown>>;
  eq(parts[0].text, 'abc', 'message text');
  eq(calls[0].url, 'http://127.0.0.1:4020/a2a/agents/1004/jsonrpc', 'JSON-RPC URL from the card');
});

test('27. a2aRpc surfaces JSON-RPC errors and malformed responses', async () => {
  const cfg = fullConfig();
  const { fn } = mockFetch(() => mockResponse(200, { jsonrpc: '2.0', id: '1', error: { code: -32602, message: 'bad params' } }));
  let caught = '';
  try {
    await a2aRpc(fn, cfg, '1004', 'GetTask', { id: 't1' });
  } catch (e) {
    caught = (e as Error).message;
  }
  ok(caught.includes('a2a_GetTask_error_-32602'), 'JSON-RPC error surfaced');
  const { fn: fn2 } = mockFetch(() => mockResponse(200, { notJsonRpc: true }));
  try {
    await a2aRpc(fn2, cfg, '1004', 'GetTask', { id: 't1' });
  } catch (e) {
    caught = (e as Error).message;
  }
  eq(caught, 'a2a_GetTask_malformed', 'malformed JSON-RPC rejected');
});

test('28. payment-required and receipts are parsed from a task, and absent when missing', () => {
  const req = parsePaymentRequiredFromTask(TASK_PAYMENT_REQUIRED);
  ok(req !== null, 'requirement found');
  eq(req!.scheme, 'exact', 'scheme exact');
  eq(req!.network, 'ccd:4221332d34e1694168c2a0c0b3fd0f27', 'network testnet');
  eq(req!.amount, '1', 'amount 1 microCCD');
  eq(req!.payTo, '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5', 'payTo');
  eq(parsePaymentRequiredFromTask(TASK_COMPLETED), null, 'completed task has no requirement');
  eq(parsePaymentRequiredFromTask({}), null, 'empty task has no requirement');
  const receipts = parseReceiptsFromTask(TASK_COMPLETED);
  ok(Array.isArray(receipts) && receipts!.length === 1, 'one receipt');
  eq(receipts![0].transactionHash, 'bb'.repeat(32), 'receipt tx hash');
  eq(receipts![0].block, 51107042, 'receipt block');
  eq(parseReceiptsFromTask(TASK_PAYMENT_REQUIRED), null, 'payment-required task has no receipts');
});

test('33. the task state is read from status.state (A2A v1.0), with a flat fallback', () => {
  // The A2A server nests the state at task.status.state; a task with
  // only a flat task.state is still read. This guards the submit-result
  // display, which previously showed "not stated" for a completed task.
  eq(taskState(TASK_COMPLETED), 'TASK_STATE_COMPLETED', 'nested status.state');
  eq(taskState({ state: 'TASK_STATE_FAILED' }), 'TASK_STATE_FAILED', 'flat state fallback');
  eq(taskState({}), null, 'no state anywhere');
  eq(taskState(null), null, 'null task');
  ok(taskIsTerminal(TASK_COMPLETED), 'COMPLETED is terminal');
  ok(taskIsTerminal({ status: { state: 'TASK_STATE_FAILED' } }), 'FAILED is terminal');
  ok(taskIsTerminal({ status: { state: 'TASK_STATE_CANCELED' } }), 'CANCELED is terminal');
  notOk(taskIsTerminal(TASK_PAYMENT_REQUIRED), 'INPUT_REQUIRED is not terminal');
  notOk(taskIsTerminal({ status: { state: 'TASK_STATE_WORKING' } }), 'WORKING is not terminal');
});

test('29. task artifacts are extracted as displayable text + data', () => {
  const artifacts = taskArtifacts(TASK_COMPLETED);
  eq(artifacts.length, 1, 'one artifact');
  eq(artifacts[0].text, 'cba', 'artifact text is the reversal');
  eq((artifacts[0].data as { inputChars: number }).inputChars, 3, 'artifact data');
  eq(taskArtifacts({}).length, 0, 'no artifacts on an empty task');
  eq(taskArtifacts(TASK_PAYMENT_REQUIRED).length, 0, 'no artifacts on a payment-required task');
});

test('30. skill paid state comes from the card tags', () => {
  eq(skillPaidState(CARD.skills[0]), 'free', 'echo is free');
  eq(skillPaidState(CARD.skills[1]), 'paid', 'reverse_text is paid');
  eq(skillPaidState({ id: 'x', name: 'X', description: 'd', tags: [] }), 'unknown', 'no tag means unknown');
});

test('31. GetTask / ListTasks / CancelTask use the JSON-RPC path and validate results', async () => {
  const cfg = fullConfig();
  const seen: string[] = [];
  const { fn } = mockFetch((_url, init) => {
    const b = JSON.parse((init as { body?: string }).body || '{}') as Record<string, unknown>;
    seen.push(String(b.method));
    if (b.method === 'GetTask') return mockResponse(200, { jsonrpc: '2.0', id: b.id, result: { task: TASK_COMPLETED } });
    if (b.method === 'ListTasks') return mockResponse(200, { jsonrpc: '2.0', id: b.id, result: { tasks: [TASK_COMPLETED], total: 1 } });
    return mockResponse(200, { jsonrpc: '2.0', id: b.id, result: { task: { ...TASK_COMPLETED, status: { state: 'TASK_STATE_CANCELED' } } } });
  });
  const task = await getA2ATaskViaRpc(fn, cfg, '1004', 'task-1', CARD);
  eq(task.id, 'task-1', 'GetTask returns the task');
  const list = await listA2ATasksViaRpc(fn, cfg, '1004', {}, CARD);
  eq((list as { total: number }).total, 1, 'ListTasks total');
  await cancelA2ATask(fn, cfg, '1004', 'task-1', CARD);
  eq(seen.join(','), 'GetTask,ListTasks,CancelTask', 'methods called in order');
});

test('32. the JSON-RPC URL falls back to the base convention when the card has no interface URL', () => {
  const cardNoIface = { ...CARD, supportedInterfaces: [] };
  eq(a2aJsonRpcPath('1004', cardNoIface), '/a2a/agents/1004/jsonrpc', 'convention fallback');
  eq(a2aJsonRpcPath('1004', CARD), 'http://127.0.0.1:4020/a2a/agents/1004/jsonrpc', 'card URL wins');
});

// ── runner ──────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
const failures: string[] = [];
for (const [name, fn] of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed += 1;
    failures.push(name);
    console.log(`FAIL ${name}`);
    console.log(e instanceof Error ? e.stack ?? e.message : String(e));
  }
}
console.log(`\nwebsite-api-routing: ${passed}/${passed + failed} passed, ${failed} failed`);
if (failures.length > 0) console.log(`failed: ${failures.join(', ')}`);
process.exit(failed === 0 ? 0 : 1);
