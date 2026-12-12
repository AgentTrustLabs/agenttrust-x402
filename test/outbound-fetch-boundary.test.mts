/**
 * Outbound fetch boundary — regression tests.
 *
 * Registry-supplied card URLs are untrusted: every production entry point
 * must reach them through the pinned transport (resolve, validate every
 * answer, connect to the validated address, never follow a redirect),
 * never through a plain global fetch that resolves DNS itself.
 */
import * as httpMod from 'node:http';
import { readFileSync } from 'node:fs';
import { fetchCardBytes, httpGetPinned, verifyAgent } from '../src/verify/crossAgent.js';
import { runCommerce } from '../src/commerce/orchestrator.js';
import { createA2AClient } from '../src/a2a/client.js';
import { eq, ok, notOk } from './helpers.mjs';

type Server = { close(): void; port: number; hits: () => number };
function listen(handler: httpMod.RequestListener): Promise<Server> {
  return new Promise((resolve, reject) => {
    let hits = 0;
    const srv = httpMod.createServer((req, res) => { hits++; handler(req, res); });
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const a = srv.address();
      if (!a || typeof a === 'string') return reject(new Error('server did not bind'));
      resolve({ close: () => srv.close(), port: a.port, hits: () => hits });
    });
  });
}

const CARD = JSON.stringify({ name: 'fixture', version: '1' });
const internal = await listen((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(CARD); });
const redirector = await listen((_req, res) => {
  res.writeHead(302, { location: `http://127.0.0.1:${internal.port}/card.json` });
  res.end();
});
const legit = await listen((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(CARD); });

const record = (agentUri: string) => ({
  network: 'testnet',
  token_address: 'JyP9YLib1wYgFmztkcKJL',
  token_id: '1004',
  token_id_u64: 1004,
  owner_account: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
  agent_uri: agentUri,
  metadata_hash_hex: '00'.repeat(32),
  agent_wallet: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
  status: 'Active',
});
const expect = {
  network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
  cis8004: '12802.0',
  cis8: '12801.0',
  tokenId: 1004,
  ownerAccount: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
};

const tests: Array<[string, () => void | Promise<void>]> = [];
const test = (name: string, fn: () => void | Promise<void>) => tests.push([name, fn]);

test('production entry points do not inject the global fetch for registry card URLs', () => {
  const files = [
    'src/cli/commerce.ts',
    'scripts/commerce-demo.mts',
    'scripts/discovery-verify.mts',
    'scripts/onboard-agenttrust.mts',
  ];
  for (const f of files) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    notOk(/fetchImpl\s*:/.test(src), `${f} must not inject a fetch implementation`);
    notOk(/fetch\(\s*record\.agent_uri\s*\)/.test(src), `${f} must not fetch agent_uri directly`);
  }
});

test('commerce orchestrator without an injected fetch refuses a loopback card URL', async () => {
  const before = internal.hits();
  const result = await runCommerce(
    { mcpBase: 'https://registry.invalid', network: 'testnet', caip2: expect.network, cis8004: '12802.0', cis8: '12801.0' },
    { tokenId: 1004 },
    { resourceUrl: 'https://example.com/paid', description: 'fixture', mimeType: 'application/json', amountMicroCcd: '1' },
    {
      facilitator: {
        verify: async () => ({ isValid: false }),
        settle: async () => { throw new Error('must not settle'); },
        getSupported: async () => ({ kinds: [] }),
      } as never,
      createPaymentPayload: async () => { throw new Error('must not pay'); },
      discover: async () => ({ agents: [record(`http://127.0.0.1:${internal.port}/card.json`)] }),
      contractInfo: async () => ({ cis8004_contract: { index: 12802, subindex: 0 }, cis8_contract: { index: 12801, subindex: 0 } }),
    },
  );
  notOk(result.granted, 'access is not granted');
  eq(internal.hits(), before, 'no request reached the internal server');
});

test('hostname resolving to loopback is refused before connecting', async () => {
  const before = internal.hits();
  const r = await verifyAgent({
    expect,
    discoveryPayload: { agents: [record(`http://cards.example.test:${internal.port}/card.json`)] },
    cardLookup: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  eq(r.card_retrieved, 'INCONCLUSIVE', 'card is not retrieved');
  eq(internal.hits(), before, 'no request reached the internal server');
});

test('hostname resolving to a link-local address is refused', async () => {
  const r = await fetchCardBytes('http://cards.example.test/card.json', undefined, {
    lookup: async () => [{ address: '169.254.169.254', family: 4 }],
    timeoutMs: 2000,
  });
  notOk(r.ok, 'fetch is refused');
  ok(String(r.error).includes('prohibited'), `error names the refusal: ${r.error}`);
});

test('one prohibited answer in the DNS set refuses the whole set', async () => {
  const before = internal.hits();
  const r = await fetchCardBytes(`http://cards.example.test:${internal.port}/card.json`, undefined, {
    lookup: async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ],
    timeoutMs: 2000,
  });
  notOk(r.ok, 'fetch is refused');
  eq(internal.hits(), before, 'no request reached the internal server');
});

test('rebinding cannot change the connected address after validation', async () => {
  let lookups = 0;
  const r = await fetchCardBytes(`http://cards.example.test:${legit.port}/card.json`, undefined, {
    allowPrivateHosts: true,
    lookup: async () => {
      lookups++;
      // A second resolution would answer a different, dead address.
      return lookups === 1
        ? [{ address: '127.0.0.1', family: 4 }]
        : [{ address: '127.0.0.2', family: 4 }];
    },
    timeoutMs: 2000,
  });
  ok(r.ok, `fetch succeeds through the validated address: ${r.error}`);
  eq(lookups, 1, 'the hostname is resolved exactly once');
});

test('redirect to a loopback target is never followed', async () => {
  const before = internal.hits();
  const r = await fetchCardBytes(`http://127.0.0.1:${redirector.port}/card.json`, undefined, {
    allowPrivateHosts: true,
    timeoutMs: 2000,
  });
  notOk(r.ok, 'redirect response is not accepted as the card');
  eq(r.status, 302, 'the redirect status is reported, not followed');
  eq(internal.hits(), before, 'no request reached the redirect target');
});

test('a legitimate card fetch succeeds through the pinned transport', async () => {
  const r = await fetchCardBytes(`http://cards.example.test:${legit.port}/card.json`, undefined, {
    allowPrivateHosts: true,
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    timeoutMs: 2000,
  });
  ok(r.ok, `fetch succeeds: ${r.error}`);
  eq(new TextDecoder().decode(r.bytes!), CARD, 'exact bytes returned');
});

test('an unusable explicit proxy fails closed instead of connecting directly', async () => {
  const before = legit.hits();
  const r = await httpGetPinned(`http://127.0.0.1:${legit.port}/card.json`, {
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    allowPrivateHosts: true,
    proxy: 'https://proxy.example.test:3128',
    timeoutMs: 2000,
  });
  notOk(r.ok, 'fetch is refused');
  ok(String(r.error).toLowerCase().includes('proxy'), `error names the proxy: ${r.error}`);
  eq(legit.hits(), before, 'no direct request was made');
});

test('A2A client does not follow a card interface URL to another origin', () => {
  const client = createA2AClient({
    baseUrl: 'https://agents.example.test/a2a/agents/1004',
    card: {
      supportedInterfaces: [{ url: `http://127.0.0.1:${internal.port}/jsonrpc`, protocolBinding: 'JSONRPC' }],
    } as never,
  });
  eq(client.jsonRpcUrl(), 'https://agents.example.test/a2a/agents/1004/jsonrpc', 'cross-origin interface URL is ignored');
});

test('A2A client keeps a same-origin card interface URL', () => {
  const client = createA2AClient({
    baseUrl: 'https://agents.example.test/a2a/agents/1004',
    card: {
      supportedInterfaces: [{ url: 'https://agents.example.test/a2a/agents/1004/rpc', protocolBinding: 'JSONRPC' }],
    } as never,
  });
  eq(client.jsonRpcUrl(), 'https://agents.example.test/a2a/agents/1004/rpc', 'same-origin interface URL is used');
});

test('A2A card discovery does not follow redirects', async () => {
  const before = internal.hits();
  const client = createA2AClient({ baseUrl: `http://127.0.0.1:${redirector.port}/a2a/agents/1004`, timeoutMs: 2000 });
  let threw = false;
  try {
    await client.discoverCard();
  } catch {
    threw = true;
  }
  ok(threw, 'discovery fails on a redirect response');
  eq(internal.hits(), before, 'no request reached the redirect target');
});

let passed = 0;
let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}`);
    console.log(`     ${e instanceof Error ? e.message : e}`);
  }
}
internal.close();
redirector.close();
legit.close();
console.log(`\noutbound-fetch-boundary: ${passed}/${passed + failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
