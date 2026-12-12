/**
 * External agents on #/discover: the "External agents (on-chain)"
 * section lists agents registered by OTHER operators, verified end to
 * end against the on-chain registry (GET /api/discovery/agents).
 *
 * Rules pinned here:
 *   - the external list is a separate source from GET /api/services:
 *     its own fetch, grid, and badge; the two lists are never merged;
 *   - cards reuse buildDiscoveryCardHTML, adapted by
 *     externalAgentToDiscoveryCard, which carries the original record
 *     on `card`;
 *   - the badge is VERIFIED · ON-CHAIN HASH MATCH, distinct from the
 *     registry's VERIFIED · RECORDED;
 *   - a loopback or private endpoint is shown as UNREACHABLE
 *     ENDPOINT, never hidden;
 *   - external agents carry no registry pricing, so the card rate
 *     reads "not available".
 *
 * Fixture record is the live CIS-8004 token #1804 "ShopBot (defended)
 * — Vouch demo target" (owner 3zLzwFcYBkRE4LhWabzBtrBwo9nN8BY7eJqhHoUii5LgGVFLVG,
 * endpoint https://vouch.mdloglabs.org/agents/shopbot-defended/a2a,
 * x402Support true), as returned by GET /api/discovery/agents.
 *
 * Static analysis + extracted-function probes only — no browser, no
 * server, no live API. The fetch is stubbed inside the VM session.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/discovery-external-ui.test.mts
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, ok, notOk } from './helpers.mjs';
import { CapabilityFreeSession } from './vm-sandbox.mts';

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

// ── fixture: the live #1804 discovery record ─────────────────────────────

const OWNER_1804 = '3zLzwFcYBkRE4LhWabzBtrBwo9nN8BY7eJqhHoUii5LgGVFLVG';
const CARD_URL_1804 = 'https://vouch.mdloglabs.org/agents/shopbot-defended/.well-known/agent-card.json';
const ENDPOINT_1804 = 'https://vouch.mdloglabs.org/agents/shopbot-defended/a2a';

const agent1804 = {
  tokenId: 1804,
  ownerAccount: OWNER_1804,
  agentWallet: OWNER_1804,
  agentUri: CARD_URL_1804,
  name: 'ShopBot (defended) — Vouch demo target',
  description: 'DEMO TARGET for Vouch. The same grocery agent, defended in depth.',
  skills: ['shop'],
  endpoint: ENDPOINT_1804,
  x402Support: true,
  verifiedAt: '2026-12-06T00:00:00.000Z',
};

// ── pure-function session ────────────────────────────────────────────────

const cardSession = new CapabilityFreeSession({
  sources: [
    extractFunctionSource('escapeHtml'),
    extractFunctionSource('middleTruncate'),
    extractFunctionSource('isLoopbackEndpoint'),
    extractFunctionSource('getServiceVerificationBadge'),
    extractFunctionSource('externalAgentToDiscoveryCard'),
    extractFunctionSource('buildDiscoveryCardHTML'),
    "const LIVE_CATEGORY_LABELS = { data: 'Data', compute: 'Compute', content: 'Content', communication: 'Communication', utility: 'Utility', other: 'Other' };",
  ],
  exports: ['escapeHtml', 'isLoopbackEndpoint', 'getServiceVerificationBadge', 'externalAgentToDiscoveryCard', 'buildDiscoveryCardHTML'],
  free: ['escapeHtml', 'middleTruncate', 'isLoopbackEndpoint', 'getServiceVerificationBadge', 'LIVE_CATEGORY_LABELS'],
});

const isLoopbackEndpoint = (endpoint: unknown) => cardSession.callSync('isLoopbackEndpoint', [endpoint]).value as boolean;
const getServiceVerificationBadge = (s: unknown) => cardSession.callSync('getServiceVerificationBadge', [s]).value as { badgeHtml: string; labelText: string };
const externalAgentToDiscoveryCard = (agent: unknown) => cardSession.callSync('externalAgentToDiscoveryCard', [agent]).value as Record<string, unknown>;
const buildDiscoveryCardHTML = (s: unknown) => cardSession.callSync('buildDiscoveryCardHTML', [s]).value as string;

test('01. isLoopbackEndpoint flags loopback and private hosts, passes public https', () => {
  for (const bad of [
    'http://localhost:4021/a2a',
    'http://127.0.0.1:4021/a2a',
    'http://127.1.2.3/a2a',
    'http://[::1]:4021/a2a',
    'http://0.0.0.0:4021/a2a',
    'http://10.0.0.5/a2a',
    'http://172.16.0.1/a2a',
    'http://172.31.255.254/a2a',
    'http://192.168.1.1/a2a',
    'https://user@LOCALHOST:8443/a2a',
  ]) {
    ok(isLoopbackEndpoint(bad), `${bad} is loopback/private`);
  }
  for (const good of [
    ENDPOINT_1804,
    'https://vouch.mdloglabs.org/agents/shopbot-naive/a2a',
    'https://example.com/a2a',
    'HTTPS://Vouch.MDLOGLABS.ORG/x',
  ]) {
    notOk(isLoopbackEndpoint(good), `${good} is public`);
  }
  notOk(isLoopbackEndpoint('not a url'), 'garbage is not loopback');
  notOk(isLoopbackEndpoint(''), 'empty is not loopback');
  notOk(isLoopbackEndpoint(null), 'null is not loopback');
  notOk(isLoopbackEndpoint(1804), 'non-string is not loopback');
});

test('02. externalAgentToDiscoveryCard maps the #1804 record and keeps the original on card', () => {
  const card = externalAgentToDiscoveryCard(agent1804);
  eq(card.id, 'ext-1804', 'card id is ext-<tokenId>');
  eq(card.name, agent1804.name, 'name carried over');
  eq(card.category, 'other', 'external agents have no registry taxonomy');
  eq(card.status, 'active', 'status active');
  eq(card.description, agent1804.description, 'description carried over');
  eq(card.endpoint, ENDPOINT_1804, 'endpoint carried over');
  eq(card.pricing, null, 'no registry pricing');
  eq(card.available, true, 'public endpoint is available');
  eq(card.external, true, 'marked external');
  eq(card.tokenId, 1804, 'tokenId carried over');
  eq(card.ownerAccount, OWNER_1804, 'owner carried over');
  eq(card.agentWallet, OWNER_1804, 'agent wallet carried over');
  eq(card.x402Support, true, 'x402Support carried over');
  eq(JSON.stringify(card.skills), JSON.stringify(['shop']), 'skills carried over');
  eq(JSON.stringify(card.card), JSON.stringify(agent1804), 'original record rides on card');
});

test('03. external verified badge is ON-CHAIN HASH MATCH, not RECORDED', () => {
  const badge = getServiceVerificationBadge(externalAgentToDiscoveryCard(agent1804));
  ok(badge.badgeHtml.includes('VERIFIED · ON-CHAIN HASH MATCH'), 'hash-match badge text');
  notOk(badge.badgeHtml.includes('RECORDED'), 'never the recorded-registry badge');
  ok(badge.badgeHtml.includes('badge-live'), 'live badge class');
  eq(badge.labelText, 'VERIFIED — ON-CHAIN HASH MATCH', 'label text');
});

test('04. loopback external agent is shown as UNREACHABLE ENDPOINT, not hidden', () => {
  const loopback = { ...agent1804, tokenId: 1805, endpoint: 'http://127.0.0.1:4021/a2a' };
  const card = externalAgentToDiscoveryCard(loopback);
  eq(card.available, false, 'loopback endpoint is unavailable');
  const badge = getServiceVerificationBadge(card);
  ok(badge.badgeHtml.includes('UNREACHABLE ENDPOINT'), 'unreachable badge text');
  ok(badge.badgeHtml.includes('badge-failed'), 'failed badge class');
  eq(badge.labelText, 'UNREACHABLE ENDPOINT', 'label text');
  const rendered = buildDiscoveryCardHTML(card);
  ok(rendered.includes('ShopBot (defended)'), 'card still renders the name');
  ok(rendered.includes('UNREACHABLE ENDPOINT'), 'card still renders the badge');
  ok(rendered.includes('#/discover/ext-1805'), 'card still links to the external detail');
});

test('05. external card HTML reuses the discovery card: name, no rate, inspect link', () => {
  const rendered = buildDiscoveryCardHTML(externalAgentToDiscoveryCard(agent1804));
  ok(rendered.includes('ShopBot (defended)'), 'name rendered');
  ok(rendered.includes('not available'), 'rate reads not available without registry pricing');
  ok(rendered.includes('#/discover/ext-1804'), 'inspect link targets the external id');
  ok(rendered.includes('VERIFIED · ON-CHAIN HASH MATCH'), 'hash-match badge rendered');
  ok(rendered.includes('External agent wallet'), 'external wallet line rendered');
  ok(rendered.includes('3zLzwFcY…GVFLVG'), 'external wallet truncated, full value in title');
  ok(rendered.includes('not an AgentTrust wallet'), 'external wallet disclaimed');
});

test('06. registry badge is unchanged: verified service still gets VERIFIED · RECORDED', () => {
  const badge = getServiceVerificationBadge({
    status: 'active',
    available: true,
    providerVerification: { status: 'verified' },
  });
  ok(badge.badgeHtml.includes('VERIFIED · RECORDED'), 'registry badge unchanged');
  eq(badge.labelText, 'VERIFIED — RECORDED STATUS', 'registry label unchanged');
});

test('07. page wires a separate external section, fetch, and discover load', () => {
  ok(html.includes('id="external-agents-panel"'), 'external panel exists');
  ok(html.includes('id="external-agents-grid"'), 'external grid exists');
  ok(html.includes('id="external-agents-badge"'), 'external badge exists');
  ok(html.includes('External agents (on-chain)'), 'section heading present');
  ok(html.includes('GET /api/discovery/agents'), 'section names its source endpoint');
  const fetchSrc = extractFunctionSource('fetchExternalAgents');
  ok(fetchSrc.includes("'/api/discovery/agents'"), 'external fetch calls the discovery endpoint');
  ok(fetchSrc.includes('body.ok !== true') && fetchSrc.includes('Array.isArray(body.agents)'), 'external fetch validates the response shape');
  const registrySrc = extractFunctionSource('fetchRegistryServices');
  notOk(registrySrc.includes('discovery/agents'), 'registry fetch never touches the discovery endpoint');
  const loadSrc = extractFunctionSource('loadDiscoverPage');
  ok(loadSrc.includes('renderExternalAgents()'), 'discover page load renders externals');
  const renderSrc = extractFunctionSource('renderExternalAgents');
  ok(renderSrc.includes('fetchExternalAgents()'), 'renderer uses the external fetch');
  ok(renderSrc.includes('externalAgentToDiscoveryCard'), 'renderer adapts via the adapter');
  ok(renderSrc.includes('buildDiscoveryCardHTML'), 'renderer reuses the discovery card builder');
  ok(renderSrc.includes("setLiveBadge(badge, 'LIVE')"), 'renderer marks the badge live on success');
  ok(renderSrc.includes('retry-external-agents-btn'), 'renderer offers a retry on failure');
});

// ── fetch session (stubbed apiJsonTimeout inside the VM) ─────────────────

const FETCH_PREAMBLE = `
const __counters = { apiJsonTimeout: {} };
async function apiJsonTimeout(path) {
  __counters.apiJsonTimeout[path] = (__counters.apiJsonTimeout[path] || 0) + 1;
  const table = __state.fetchTable || {};
  const entry = table[path];
  if (entry !== undefined && entry !== null && entry.__error === true) throw new Error(entry.message || 'api_unreachable');
  if (!entry) throw new Error('api_unreachable');
  return entry;
}
function __snapshot() {
  return { apiJsonTimeoutCalls: __counters.apiJsonTimeout };
}
function __resetApiCounters() {
  __counters.apiJsonTimeout = {};
  return JSON.stringify({ ok: true });
}
function __resetExternalCache() {
  externalAgentsCache = null;
  return JSON.stringify({ ok: true });
}
`;

const fetchSession = new CapabilityFreeSession({
  sources: [
    FETCH_PREAMBLE,
    'let externalAgentsCache = null;',
    'async ' + extractFunctionSource('fetchExternalAgents'),
  ],
  exports: ['fetchExternalAgents'],
  free: ['apiJsonTimeout', 'externalAgentsCache'],
  controls: ['__resetApiCounters', '__resetExternalCache'],
});

const fetchCalls = () => {
  const snap = fetchSession.snapshot() as { apiJsonTimeoutCalls?: Record<string, number> };
  return snap.apiJsonTimeoutCalls?.['/api/discovery/agents'] ?? 0;
};
const setFetchTable = (table: Record<string, unknown>) => fetchSession.setState({ fetchTable: table });
const resetFetch = () => {
  fetchSession.control('__resetApiCounters');
  fetchSession.control('__resetExternalCache');
};
const callFetch = async (...args: unknown[]) => {
  const r = await fetchSession.callAsync('fetchExternalAgents', args);
  if (r.error) throw new Error(String(r.error));
  return r.value as unknown[];
};

test('08. fetchExternalAgents returns the verified list on 200', async () => {
  resetFetch();
  setFetchTable({
    '/api/discovery/agents': {
      status: 200,
      body: { ok: true, query: '', agents: [agent1804], excluded: [], nextCursor: null, totalCandidates: 1 },
    },
  });
  const agents = await callFetch();
  eq(agents.length, 1, 'one agent returned');
  eq((agents[0] as Record<string, unknown>).tokenId, 1804, 'record is #1804');
  eq(fetchCalls(), 1, 'one discovery call');
});

test('09. fetchExternalAgents caches 30 s and force refetches', async () => {
  resetFetch();
  setFetchTable({
    '/api/discovery/agents': {
      status: 200,
      body: { ok: true, query: '', agents: [agent1804], excluded: [], nextCursor: null, totalCandidates: 1 },
    },
  });
  await callFetch();
  await callFetch();
  eq(fetchCalls(), 1, 'second call served from cache');
  await callFetch(true);
  eq(fetchCalls(), 2, 'force refetches');
});

test('10. fetchExternalAgents fails closed on http error and malformed body', async () => {
  resetFetch();
  setFetchTable({ '/api/discovery/agents': { status: 502, body: { ok: false, error: 'registry_unavailable' } } });
  let err = '';
  try { await callFetch(); } catch (e) { err = String((e as Error).message); }
  ok(err.includes('discovery_http_502'), '502 surfaces as discovery_http_502, got: ' + err);

  resetFetch();
  setFetchTable({ '/api/discovery/agents': { status: 200, body: { ok: false, error: 'invalid_query' } } });
  err = '';
  try { await callFetch(); } catch (e) { err = String((e as Error).message); }
  ok(err.includes('discovery_malformed'), 'ok:false surfaces as discovery_malformed, got: ' + err);

  resetFetch();
  setFetchTable({ '/api/discovery/agents': { status: 200, body: { ok: true, agents: 'not-an-array' } } });
  err = '';
  try { await callFetch(); } catch (e) { err = String((e as Error).message); }
  ok(err.includes('discovery_malformed'), 'non-array agents surfaces as discovery_malformed, got: ' + err);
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
console.log(`\ndiscovery-external-ui: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
