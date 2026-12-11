/**
 * External-agent use flow (UI): from an external card to a sent A2A
 * message, through the same-origin proxy.
 *
 * Rules pinned here:
 *   - the detail for an ext-<tokenId> id renders from the verified
 *     on-chain record plus the full card: skills (name + description)
 *     and the A2A endpoint are shown; the full card is fetched from
 *     GET /api/agent/card?tokenId=, and a card failure still shows the
 *     record;
 *   - the send payload is exactly one A2A JSON-RPC message/send with
 *     the operator's text, nothing else;
 *   - a 402 challenge is parsed from the upstream body (accepts[0]):
 *     payTo and amount come from the challenge, never from the local
 *     registry; a challenge without a usable accept entry parses to
 *     null, so the UI shows the raw challenge instead of inventing a
 *     payTo;
 *   - the detail renderer never touches the registry services list.
 *
 * Pure helpers run in a capability-free session; the async inspector
 * (DOM + fetch) is pinned by source. Fixture record + card are the
 * live #1804 "ShopBot (defended)" values.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/external-agent-card.test.mts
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

const card1804 = JSON.parse(readFileSync(join(root, 'test', 'fixtures', 'shopbot-1804-card.json'), 'utf8')) as Record<string, unknown>;

// ── pure helpers ─────────────────────────────────────────────────────────

const session = new CapabilityFreeSession({
  sources: [
    extractFunctionSource('escapeHtml'),
    extractFunctionSource('middleTruncate'),
    extractFunctionSource('isLoopbackEndpoint'),
    extractFunctionSource('getServiceVerificationBadge'),
    extractFunctionSource('externalAgentToDiscoveryCard'),
    extractFunctionSource('buildExternalMessageSendPayload'),
    extractFunctionSource('parseExternalA2aChallenge'),
    extractFunctionSource('externalAgentDetailHtml'),
    "const LIVE_CATEGORY_LABELS = { data: 'Data', compute: 'Compute', content: 'Content', communication: 'Communication', utility: 'Utility', other: 'Other' };",
  ],
  exports: ['buildExternalMessageSendPayload', 'parseExternalA2aChallenge', 'externalAgentDetailHtml'],
  free: ['escapeHtml', 'middleTruncate', 'isLoopbackEndpoint', 'getServiceVerificationBadge', 'externalAgentToDiscoveryCard', 'LIVE_CATEGORY_LABELS'],
});

const buildPayload = (tokenId: unknown, text: unknown) => session.callSync('buildExternalMessageSendPayload', [tokenId, text]).value as Record<string, unknown>;
const parseChallenge = (body: unknown) => session.callSync('parseExternalA2aChallenge', [body]).value as Record<string, unknown> | null;
const detailHtml = (agent: unknown, card: unknown) => session.callSync('externalAgentDetailHtml', [agent, card]).value as string;

test('01. send payload is exactly one message/send with the operator text', () => {
  const p = buildPayload(1804, 'buy milk');
  eq(p.jsonrpc, '2.0', 'jsonrpc 2.0');
  eq(p.method, 'message/send', 'method message/send');
  ok(typeof p.id === 'string' && (p.id as string).startsWith('ext-1804-'), 'id names the token');
  const params = p.params as Record<string, unknown>;
  const message = params.message as Record<string, unknown>;
  eq(message.role, 'user', 'role user');
  ok(typeof message.messageId === 'string' && (message.messageId as string).length > 0, 'message id present');
  const parts = message.parts as Array<Record<string, unknown>>;
  eq(parts.length, 1, 'one part');
  eq(parts[0]!.kind, 'text', 'text part');
  eq(parts[0]!.text, 'buy milk', 'operator text verbatim');
  eq(JSON.stringify(Object.keys(p).sort()), JSON.stringify(['id', 'jsonrpc', 'method', 'params']), 'no extra top-level field');
});

test('02. challenge parse takes payTo and amount from accepts[0]', () => {
  const c = parseChallenge({
    x402Version: '1',
    accepts: [{
      scheme: 'exact',
      network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
      maxAmountRequired: '1',
      asset: 'CCD',
      payTo: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
      description: 'Pay 1 microCCD to call shop',
    }],
  });
  ok(c !== null, 'challenge parsed');
  eq(c!.payTo, '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d', 'payTo from the challenge');
  eq(c!.amount, '1', 'maxAmountRequired as the amount');
  eq(c!.asset, 'CCD', 'asset');
  eq(c!.network, 'ccd:4221332d34e1694168c2a0c0b3fd0f27', 'network');
  eq(c!.scheme, 'exact', 'scheme');
  const fallback = parseChallenge({ accepts: [{ payTo: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d', amount: '5' }] });
  eq(fallback!.amount, '5', 'amount field is the fallback when maxAmountRequired is absent');
});

test('03. challenge parse returns null when no usable accept entry exists', () => {
  for (const bad of [null, 'string', 42, {}, { accepts: [] }, { accepts: [{}] }, { accepts: [{ payTo: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d' }] }, { accepts: [{ amount: '1' }] }, { accepts: 'not-an-array' }]) {
    eq(parseChallenge(bad), null, `no requirement parsed from ${JSON.stringify(bad)}`);
  }
});

test('04. detail shows the full card: skills, endpoint, badge, send form', () => {
  const out = detailHtml(agent1804, card1804);
  ok(out.includes('ShopBot (defended)'), 'card name shown');
  ok(out.includes('Buy groceries'), 'skill name shown');
  ok(out.includes('shop'), 'skill id shown');
  ok(out.includes('Finds and buys groceries for its owner.'), 'skill description shown');
  ok(out.includes(ENDPOINT_1804), 'A2A endpoint shown');
  ok(out.includes('VERIFIED · ON-CHAIN HASH MATCH'), 'hash-match badge shown');
  ok(out.includes('id="external-a2a-message-input"'), 'message input present');
  ok(out.includes('id="external-a2a-send-btn"'), 'send button present');
  ok(out.includes('id="external-a2a-result"'), 'result area present');
  ok(out.includes('same-origin proxy'), 'proxy note shown');
  ok(out.includes('supported — paid skills sit behind an x402 challenge'), 'x402 support shown');
  notOk(out.includes('Full card unavailable'), 'no unavailable note when the card loaded');
  ok(out.includes('External agent wallet'), 'external wallet field shown');
  ok(out.includes('3zLzwFcY…GVFLVG'), 'external wallet truncated, full value in title');
  ok(out.includes('Concordium Testnet'), 'external wallet names its network');
  ok(out.includes('not an AgentTrust wallet'), 'external wallet disclaimed');
});

test('05. detail without a card still shows the record and the send form', () => {
  const out = detailHtml(agent1804, null);
  ok(out.includes('ShopBot (defended)'), 'record name shown');
  ok(out.includes('shop'), 'record skill id shown');
  ok(out.includes(ENDPOINT_1804), 'endpoint shown');
  ok(out.includes('Full card unavailable — showing the verified registry record only.'), 'honest record-only note');
  ok(out.includes('id="external-a2a-send-btn"'), 'send form still present');
  ok(out.includes('External agent wallet'), 'external wallet still shown from the record');
  ok(out.includes('3zLzwFcY…GVFLVG'), 'external wallet truncated, full value in title');
});

test('06. detail escapes hostile card and record text', () => {
  const hostile = {
    ...agent1804,
    name: '<script>alert(1)</script>',
    description: 'x" onmouseover="alert(2)',
  };
  const out = detailHtml(hostile, { ...card1804, name: '<img src=x onerror=alert(3)>' });
  notOk(out.includes('<script>alert(1)</script>'), 'record name escaped');
  notOk(out.includes('<img src=x onerror=alert(3)>'), 'card name escaped');
  ok(out.includes('&lt;script&gt;'), 'escaped form present');
});

// ── static: the async inspector wiring ───────────────────────────────────

test('07. registry detail routes ext- ids to the external inspector, never to a registry service', () => {
  const src = extractFunctionSource('renderServiceDetailInspector');
  ok(src.includes("serviceId.startsWith('ext-')"), 'ext- ids branch');
  ok(src.includes('renderExternalAgentDetailInspector(serviceId.slice(4), panel)'), 'token id passed to the external inspector');
  const ext = extractFunctionSource('renderExternalAgentDetailInspector');
  ok(ext.includes('fetchExternalAgents()'), 'record comes from the discovery list');
  ok(ext.includes("'/api/agent/card?tokenId='"), 'full card comes from the per-token card route');
  ok(ext.includes("walletApiJson('/api/a2a/external'"), 'send goes through the session-authenticated same-origin proxy');
  ok(ext.includes('buildExternalMessageSendPayload(agent.tokenId, text)'), 'send uses the message/send payload builder');
  ok(ext.includes('parseExternalA2aChallenge(upstreamBody)'), '402 is parsed as a challenge');
  ok(ext.includes('PAYMENT REQUIRED'), '402 shows the payment requirement');
  notOk(ext.includes('fetchRegistryServices'), 'external inspector never touches the registry list');
  notOk(ext.includes('pricing.payTo'), 'payTo never comes from registry pricing here');
  ok(ext.includes('No payment was attempted'), 'unpaid 402 says so');
});

test('08. discover card links point at the external detail route', () => {
  const card = extractFunctionSource('buildDiscoveryCardHTML');
  ok(card.includes("#/discover/${escapeHtml(s.id)}"), 'inspect link uses the card id');
  const loader = extractFunctionSource('loadDiscoverPage');
  ok(loader.includes('renderServiceDetailInspector(subParam || null)'), 'discover route passes its sub-param to the inspector');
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
console.log(`\nexternal-agent-card: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
