/**
 * Agent Card B route tests for the x402 resource server.
 *
 * Coverage (mirrors test/agent-card-route.test.mts for Token #1004):
 *   1. GET /.well-known/agent-card-b.json → 200 + Content-Type: application/json
 *      + body byte-identical to signing-site/.well-known/agent-card-b.json
 *   2. served body SHA-256 equals the MCP metadata hash for Token #1492
 *      (31833374…) and the parsed card names Token #1492 at the on-chain URI,
 *      with skill reverse_text and token address JyP9XtTXRhLajMtEAWF3L
 *   3. Agent A card (/.well-known/agent-card.json) still serves alongside,
 *      byte-identical and unchanged (SHA-256 3f614404…)
 *   4. unknown paths still 404 (/.well-known/other.json, /agent-card-b.json,
 *      /.well-known/agent-card-b.json/extra, /nope)
 *   5. POST /.well-known/agent-card-b.json → 404 (only GET is served)
 *   6. route off when no card B file is configured → 404 (card A unaffected)
 *   7. configured card B file missing on disk → 404, not 500
 *   8. GET /protected still returns 402 (payment flow untouched)
 *
 * The facilitator and the chain are fakes, so every path is reachable with
 * no node, no signing, and no transaction. The card files are read from the
 * repo (never modified by this suite). No credentials anywhere.
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eq, ok, TOKEN1004, TOKEN1492, ROOT, sha256Hex } from './helpers.mjs';
import { createServiceRegistry } from '../src/discovery/registry.js';
import { createX402Provider, ReplayStore, type ChainTransferSummary } from '../src/x402/provider.js';
import { buildPaymentRequirements, buildPaymentRequired, preflightPaymentPayload } from '../src/payments/x402.js';
import { startX402ResourceServer, AGENT_CARD_PATH, AGENT_CARD_B_PATH } from '../src/x402/resourceServer.js';

console.log('── agent-card-b-route ──');

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const SENDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SPONSOR = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const RECIPIENT = '4MyVHYbRkAU6fqQsoSDzni6mrVz1KEvhDJoMVmDmrCgPBD8b7S';
const HASH = 'ab'.repeat(32);
const BLOCK_HASH = 'cd'.repeat(32);
const CARD_FILE = join(ROOT, 'signing-site', '.well-known', 'agent-card.json');
const CARD_B_FILE = join(ROOT, 'signing-site', '.well-known', 'agent-card-b.json');

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

const chainFinalized = (over: Partial<ChainTransferSummary> = {}): ChainTransferSummary => ({
  status: 'finalized',
  sender: SENDER,
  sponsor: SPONSOR,
  recipient: RECIPIENT,
  amount: '1',
  network: CAIP2,
  blockHash: BLOCK_HASH,
  failed: false,
  ...over,
});

const fakeFacilitator = () => ({
  verify: async () => ({ isValid: true }),
  settle: async () => ({ success: true, transaction: HASH, network: CAIP2 }),
});

interface ServerCtx {
  url: string;
  close: () => Promise<void>;
}

async function withServer(opts: {
  /** Card A file. Omit (undefined) = the repo card; false = no route. */
  cardFile?: string | false;
  /** Card B file. Omit (undefined) = the repo card B; false = no route. */
  cardBFile?: string | false;
}): Promise<ServerCtx> {
  const port = await freePort();
  const resourcePath = '/protected';
  const endpoint = `http://127.0.0.1:${port}${resourcePath}`;
  const registry = createServiceRegistry();
  const requirements = buildPaymentRequirements({
    payTo: RECIPIENT,
    amountMicroCcd: '1',
    resourceUrl: endpoint,
    network: CAIP2,
    maxTimeoutSeconds: 300,
    feePayer: SPONSOR,
  });
  const provider = createX402Provider(
    { requirements, resourceUrl: endpoint, resource: { body: 'PROTECTED-CONTENT', url: endpoint } },
    { facilitator: fakeFacilitator() as never, chain: { readTransfer: async () => chainFinalized() } },
    {
      preflight: preflightPaymentPayload,
      buildRequired: buildPaymentRequired,
      replayStore: new ReplayStore(),
      expectSender: SENDER,
      expectSponsor: SPONSOR,
    },
  );
  const cardFile = opts.cardFile === undefined ? CARD_FILE : opts.cardFile;
  const cardBFile = opts.cardBFile === undefined ? CARD_B_FILE : opts.cardBFile;
  const started = await startX402ResourceServer({
    provider,
    resourcePath,
    host: '127.0.0.1',
    port,
    discovery: registry,
    ...(cardFile ? { agentCardFile: cardFile } : {}),
    ...(cardBFile ? { agentCardBFile: cardBFile } : {}),
  });
  return {
    url: started.url,
    close: async () => {
      await started.close();
      registry.close();
    },
  };
}

test('card B route returns 200 + application/json + body byte-identical to the file', async () => {
  const { url, close } = await withServer({});
  try {
    const res = await fetch(`${url}${AGENT_CARD_B_PATH}`);
    eq(res.status, 200, 'GET /.well-known/agent-card-b.json returns 200');
    eq(res.headers.get('content-type'), 'application/json', 'Content-Type is application/json');
    const body = await res.text();
    const file = await readFile(CARD_B_FILE, 'utf8');
    eq(body, file, 'served body is byte-identical to the Agent B Card file');
    eq(Buffer.byteLength(body, 'utf8'), TOKEN1492.cardBytes, 'served body is 2182 bytes');
    eq(sha256Hex(Buffer.from(body, 'utf8')), TOKEN1492.cardSha256, 'served body SHA-256 is the MCP metadata hash');
    const card = JSON.parse(body) as Record<string, unknown>;
    eq(card.name, 'AgentTrust A2A Text Utility Agent', 'card names Agent B');
    eq(card.url, TOKEN1492.agentUri, 'card url is the on-chain URI for Token #1492');
    const skills = card.skills as Array<Record<string, unknown>>;
    eq(skills.length, 1, 'card advertises exactly one skill');
    eq(skills[0].id, 'reverse_text', 'the skill is reverse_text');
    const regs = card.registrations as Array<Record<string, unknown>>;
    eq(regs.length, 1, 'card has one registration');
    // Re-pinned card: Agent B's live token is 1500 (the 1492
    // registration was superseded by the re-pin).
    eq(regs[0].agentId, 1500, 'registration names token 1500');
    eq(regs[0].agentRegistry, 'ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0', 'registration names the Testnet CIS-8004 registry');
    const caps = card.capabilities as Record<string, unknown>;
    const exts = caps.extensions as Array<Record<string, unknown>>;
    const params = exts[0].params as Record<string, unknown>;
    eq(
      params.tokenAddress,
      'ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:JyP9Y3DNsuL1NMnVnq4JE',
      'badge token address is the deterministic address for token 1500',
    );
    const owner = params.owner as Record<string, unknown>;
    eq(owner.account, `ccd:4221332d34e1694168c2a0c0b3fd0f27:${TOKEN1492.owner}`, 'badge owner is 3o2…');
    ok(!('agentWallet' in params), 'badge params have NO agentWallet field (Agent B has no wallet yet; the owner is not a payment wallet)');
  } finally {
    await close();
  }
});

test('Agent A card still serves alongside, byte-identical and unchanged', async () => {
  const { url, close } = await withServer({});
  try {
    const resA = await fetch(`${url}${AGENT_CARD_PATH}`);
    eq(resA.status, 200, 'GET /.well-known/agent-card.json returns 200');
    const bodyA = await resA.text();
    const fileA = await readFile(CARD_FILE, 'utf8');
    eq(bodyA, fileA, 'Agent A served body is byte-identical to its file');
    eq(sha256Hex(Buffer.from(bodyA, 'utf8')), TOKEN1004.cardSha256, 'Agent A SHA-256 is the on-chain hash (unchanged)');
    const resB = await fetch(`${url}${AGENT_CARD_B_PATH}`);
    eq(resB.status, 200, 'GET /.well-known/agent-card-b.json returns 200 on the same server');
    const bodyB = await resB.text();
    ok(bodyA !== bodyB, 'the two cards are different files');
  } finally {
    await close();
  }
});

test('unknown paths still 404', async () => {
  const { url, close } = await withServer({});
  try {
    for (const p of ['/.well-known/other.json', '/agent-card-b.json', '/.well-known/agent-card-b.json/extra', '/nope']) {
      const res = await fetch(`${url}${p}`);
      eq(res.status, 404, `GET ${p} returns 404`);
    }
  } finally {
    await close();
  }
});

test('POST /.well-known/agent-card-b.json returns 404 (only GET is served)', async () => {
  const { url, close } = await withServer({});
  try {
    const res = await fetch(`${url}${AGENT_CARD_B_PATH}`, { method: 'POST' });
    eq(res.status, 404, 'POST card B returns 404');
  } finally {
    await close();
  }
});

test('card B route off when no card B file is configured (card A unaffected)', async () => {
  const { url, close } = await withServer({ cardBFile: false });
  try {
    const resB = await fetch(`${url}${AGENT_CARD_B_PATH}`);
    eq(resB.status, 404, 'GET card B returns 404 when unconfigured');
    const resA = await fetch(`${url}${AGENT_CARD_PATH}`);
    eq(resA.status, 200, 'GET card A still returns 200');
  } finally {
    await close();
  }
});

test('configured card B file missing on disk returns 404, not 500', async () => {
  const { url, close } = await withServer({ cardBFile: '/nonexistent/agent-card-b.json' });
  try {
    const res = await fetch(`${url}${AGENT_CARD_B_PATH}`);
    eq(res.status, 404, 'GET card B returns 404 when the file is missing');
  } finally {
    await close();
  }
});

test('GET /protected still returns 402 (payment flow untouched)', async () => {
  const { url, close } = await withServer({});
  try {
    const res = await fetch(`${url}/protected`);
    eq(res.status, 402, 'GET /protected returns 402');
  } finally {
    await close();
  }
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL ${name}`);
    console.error(err);
  }
}
console.log(`\nagent-card-b-route: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
