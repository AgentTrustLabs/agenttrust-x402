/**
 * Create Agent prepare flow (PR4).
 *
 * Pins the prepare-only contract of POST /api/agents/prepareRegister:
 * canonical card + metadata hash from the registry builders, exact
 * CIS-8004 register payload, owner from the bearer session (never the
 * body), explicit token for connect/external, and NO side effects (no
 * signing, broadcast, wallet provisioning, or registry mutation).
 * Synthetic fixtures only; the registry builders are stubs that mimic the
 * MCP tool shapes (the real payload format is pinned against #1848 below).
 */

import { eq, ok } from './helpers.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { createPairingHandler } from '../src/pairing/server.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { WalletStore, type WalletRecord } from '../src/pairing/walletStore.js';
import { ProvisioningStore } from '../src/pairing/agentProvisioning.js';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { TOKEN1004 } from './helpers.mjs';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => { tests.push([name, fn]); };

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const OTHER_OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AGENT = '1004';

function walletRecord(): WalletRecord {
  return {
    walletId: 'w_prepare', agentId: AGENT, ownerWalletAddress: OWNER, network: CAIP2, genesisHash: GENESIS,
    accountAddress: null, signingPublicKeyHex: 'aa'.repeat(32), status: 'active', fundingStatus: 'unfunded',
    balanceMicroCcd: null, createdAt: 1700000000, updatedAt: 1700000000, deploymentStatus: 'not_deployed',
    recoveryCredentialStatus: 'not_installed', credentialIndex: null, threshold: null,
    pendingSigningPublicKeyHex: null, recoveryPublicKeyHex: 'bb'.repeat(32), agentCredentialId: null,
    recoveryCredentialId: null, recoveryIdentityCredentialIndex: null,
  };
}

/** Stub registry builders: canonical JSON card + sha256, MCP-shaped register payload. */
function makeRegistryStubs(seen: { cardArgs: unknown[]; registerArgs: unknown[] }) {
  return {
    buildRegistryCard: async (args: { name: string; description: string; agentUri: string; ownerAccount: string; skills: unknown[] }) => {
      seen.cardArgs.push(args);
      const card = JSON.stringify({ name: args.name, description: args.description, url: args.agentUri, version: '1.0.0', skills: args.skills, owner: args.ownerAccount });
      return { agent_card_json: card, metadata_hash_hex: createHash('sha256').update(new TextEncoder().encode(card)).digest('hex'), agent_uri: args.agentUri };
    },
    buildRegistryRegister: async (args: { sender: string; agentUri: string; metadataHashHex: string }) => {
      seen.registerArgs.push(args);
      const uriBytes = Buffer.from(args.agentUri, 'utf8');
      const hash = Buffer.from(args.metadataHashHex, 'hex');
      const parameter = Buffer.concat([Buffer.from([0x01]), Buffer.from([uriBytes.length, 0, 0, 0]), uriBytes, Buffer.from([0x01]), hash, Buffer.from([0, 0, 0, 0, 0])]);
      return {
        network: CAIP2,
        contract_address: { index: 12802, subindex: 0 },
        receive_name: 'CIS-8004.register',
        parameter_json: {},
        parameter_hex: parameter.toString('hex'),
        suggested_energy: 2217,
        sender: args.sender,
      };
    },
  };
}

interface Stack {
  dir: string;
  port: number;
  token: string;
  seen: { cardArgs: unknown[]; registerArgs: unknown[] };
  close: () => Promise<void>;
}

async function buildStack(opts: {
  withBuilders?: boolean;
  registryOwner?: string;
  registryStatus?: string;
  registryHash?: string;
  cardText?: string;
} = {}): Promise<Stack> {
  const dir = mkdtempSync(join(tmpdir(), 'prepare-create-'));
  const store = new PairingStore({});
  const perms = new PermissionManager({});
  const provisioning = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
  const walletStore = new WalletStore({ path: ':memory:' });
  walletStore.save(walletRecord(), 'created', 'test');
  const sessions = new SessionManager();
  const token = sessions.createSession({ walletAddress: OWNER, agentId: AGENT, network: CAIP2, pairingId: 'pp' }).token;
  const seen = { cardArgs: [] as unknown[], registerArgs: [] as unknown[] };
  const stubs = makeRegistryStubs(seen);
  const walletManager = {
    listByOwner: (o: string) => walletStore.listByOwner(o),
    get: (id: string) => walletStore.get(id),
    events: (id: string, n: number) => walletStore.events(id, n),
    findByAgent: (a: string, n: string) => walletStore.findByAgent(a, n),
  } as never;
  const handler = createPairingHandler({
    store,
    session: new WalletSession(),
    sessions,
    config: { network: CAIP2, defaultAgentId: AGENT, genesisHash: GENESIS, ownerPrimaryAccount: OWNER },
    getAccountInfo: async () => makeFakeAccountInfo({}) as never,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }) as never,
    permissions: perms,
    walletManager,
    provisioning,
    resolveAgentOwner: async () => ({
      ok: true as const,
      ownerAccount: opts.registryOwner ?? OWNER,
      agentWallet: null,
      status: opts.registryStatus ?? 'Active',
      metadataHashHex: opts.registryHash ?? null,
      agentUri: 'https://example.org/.well-known/agent-card.json',
    }),
    fetchRegisteredCard: async () => ({ ok: true as const, rawText: opts.cardText ?? '{"name":"n","description":"d","url":"https://example.org","version":"1","skills":[]}' }),
    ...(opts.withBuilders === false ? {} : stubs),
  } as never);
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    dir, port, token, seen,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      perms.close();
      provisioning.close();
      walletStore.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function post(s: Stack, path: string, body: unknown, token?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token !== undefined) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`http://127.0.0.1:${s.port}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

const META = {
  mode: 'register_new',
  name: 'Synthetic Agent',
  description: 'A synthetic agent for prepare tests',
  agentUri: 'https://example.org/.well-known/agent-card.json',
  skills: [{ id: 'research', name: 'Research', description: 'Reads sources' }],
};

test('01. valid metadata prepares: canonical hash, exact payload, unsigned/unbroadcast', async () => {
  const s = await buildStack();
  try {
    const r = await post(s, '/api/agents/prepareRegister', META, s.token);
    eq(r.status, 200, 'prepare status: ' + JSON.stringify(r.body));
    eq(r.body.mode, 'register_new', 'mode');
    eq(r.body.stage, 'prepared', 'stage prepared');
    eq(r.body.signed, false, 'not signed');
    eq(r.body.broadcast, false, 'not broadcast');
    eq(r.body.ownerAccount, OWNER, 'owner from session');
    eq(r.body.contract.index, 12802, 'CIS-8004 contract');
    eq(r.body.contract.entrypoint, 'CIS-8004.register', 'entrypoint');
    eq(r.body.amountMicroCcd, '0', 'no transfer amount');
    // Canonical card bytes hash deterministically:
    const expected = createHash('sha256').update(new TextEncoder().encode(r.body.cardBytes)).digest('hex');
    eq(r.body.metadataHashHex, expected, 'metadata hash is sha256 of the canonical card bytes');
    // Parameter format: 0x01 || u32le(len) || uri || 0x01 || sha256 || 5 zero bytes.
    const param = Buffer.from(r.body.parameterHex, 'hex');
    const uri = Buffer.from(r.body.agentUri, 'utf8');
    eq(param[0], 1, 'tag');
    eq(param.readUInt32LE(1), uri.length, 'uri length prefix');
    eq(param.subarray(5, 5 + uri.length).toString('utf8'), r.body.agentUri, 'uri bytes');
    eq(param[5 + uri.length], 1, 'hash tag');
    eq(param.subarray(6 + uri.length, 38 + uri.length).toString('hex'), r.body.metadataHashHex, 'hash embedded');
    ok(typeof r.body.operationId === 'string' && r.body.operationId.length === 32, 'operation id');
    ok(r.body.expiresAt > Math.floor(Date.now() / 1000), 'expiry in the future');
    eq(r.body.authorization.required, true, 'authorization boundary explicit');
    eq(r.body.authorization.sender, OWNER, 'authorization names the sender');
  } finally { await s.close(); }
});

test('02. invalid metadata is rejected before any builder runs', async () => {
  const s = await buildStack();
  try {
    for (const [label, body] of [
      ['missing name', { ...META, name: '' }],
      ['bad uri', { ...META, agentUri: 'not-a-url' }],
      ['non-http uri', { ...META, agentUri: 'ftp://example.org/card' }],
      ['no skills', { ...META, skills: [] }],
      ['bad skill', { ...META, skills: [{ id: 1 }] }],
      ['bad mode', { ...META, mode: 'mint' }],
    ] as Array<[string, unknown]>) {
      const r = await post(s, '/api/agents/prepareRegister', body, s.token);
      eq(r.status, 400, label);
    }
    eq(s.seen.cardArgs.length, 0, 'no builder call for invalid input');
  } finally { await s.close(); }
});

test('03. the owner is the session, never the body; network mismatch rejected', async () => {
  const s = await buildStack();
  try {
    const r = await post(s, '/api/agents/prepareRegister', { ...META, ownerAccount: OTHER_OWNER, sender: OTHER_OWNER, ownerWalletAddress: OTHER_OWNER }, s.token);
    eq(r.status, 200, 'prepare ok');
    eq(r.body.ownerAccount, OWNER, 'body owner ignored');
    eq((s.seen.registerArgs[0] as { sender: string }).sender, OWNER, 'builder got the session owner');
    const wrongNet = await post(s, '/api/agents/prepareRegister', { ...META, network: 'ccd:00000000000000000000000000000000' }, s.token);
    eq(wrongNet.status, 400, 'network mismatch');
    eq(wrongNet.body.error, 'network_mismatch', 'explicit error');
  } finally { await s.close(); }
});

test('04. missing session cannot prepare; no builders without MCP', async () => {
  const s = await buildStack();
  try {
    const anon = await post(s, '/api/agents/prepareRegister', META);
    eq(anon.status, 401, 'no session');
    const bad = await post(s, '/api/agents/prepareRegister', META, 'garbage');
    eq(bad.status, 401, 'invalid session');
  } finally { await s.close(); }
  const noMcp = await buildStack({ withBuilders: false });
  try {
    const r = await post(noMcp, '/api/agents/prepareRegister', META, noMcp.token);
    eq(r.status, 503, 'no builders = fail closed');
    eq(r.body.error, 'registry_mcp_unavailable', 'explicit error');
  } finally { await noMcp.close(); }
});

test('05. prepare has no side effects: no wallet created, no session change, registry untouched', async () => {
  const s = await buildStack();
  try {
    const before = await (await fetch(`http://127.0.0.1:${s.port}/api/wallets`, { headers: { Authorization: `Bearer ${s.token}` } })).json() as Record<string, any>;
    const r = await post(s, '/api/agents/prepareRegister', META, s.token);
    eq(r.status, 200, 'prepared');
    const after = await (await fetch(`http://127.0.0.1:${s.port}/api/wallets`, { headers: { Authorization: `Bearer ${s.token}` } })).json() as Record<string, any>;
    eq(JSON.stringify(after.wallets), JSON.stringify(before.wallets), 'wallet list unchanged');
    eq((after.wallets as any[]).length, 1, 'no wallet was provisioned');
  } finally { await s.close(); }
});

test('06. connect requires an explicit token and reports ownership honestly', async () => {
  const s = await buildStack({ registryOwner: OWNER });
  try {
    const missing = await post(s, '/api/agents/prepareRegister', { mode: 'connect' }, s.token);
    eq(missing.status, 400, 'missing tokenId');
    const bad = await post(s, '/api/agents/prepareRegister', { mode: 'connect', tokenId: 'abc' }, s.token);
    eq(bad.status, 400, 'malformed tokenId');
    const own = await post(s, '/api/agents/prepareRegister', { mode: 'connect', tokenId: '1004' }, s.token);
    eq(own.status, 200, 'connect ok');
    eq(own.body.tokenId, '1004', 'token echoed');
    eq(own.body.ownership, 'session_owner', 'owner match from registry');
    eq(own.body.signed, false, 'unsigned');
    eq(own.body.broadcast, false, 'unbroadcast');
  } finally { await s.close(); }
  const other = await buildStack({ registryOwner: OTHER_OWNER });
  try {
    const r = await post(other, '/api/agents/prepareRegister', { mode: 'connect', tokenId: '1004' }, other.token);
    eq(r.status, 200, 'connect of another owner still answers');
    eq(r.body.ownership, 'not_session_owner', 'ownership not claimed');
  } finally { await other.close(); }
});

test('07. external discovery never claims ownership and never creates a wallet', async () => {
  const s = await buildStack({ registryOwner: OTHER_OWNER });
  try {
    const r = await post(s, '/api/agents/prepareRegister', { mode: 'external', tokenId: '1004' }, s.token);
    eq(r.status, 200, 'external ok');
    eq(r.body.ownership, 'not_claimed', 'no ownership claim');
    ok(String(r.body.nextStep).includes('no AgentTrust wallet was created'), 'next step says no wallet');
    const list = await (await fetch(`http://127.0.0.1:${s.port}/api/wallets`, { headers: { Authorization: `Bearer ${s.token}` } })).json() as Record<string, any>;
    eq((list.wallets as any[]).length, 1, 'wallet count unchanged');
  } finally { await s.close(); }
});

test('08. card hash mismatch is reported, not hidden', async () => {
  const wrongHash = '00'.repeat(32);
  const s = await buildStack({ registryHash: wrongHash });
  try {
    const r = await post(s, '/api/agents/prepareRegister', { mode: 'connect', tokenId: '1004' }, s.token);
    eq(r.status, 200, 'answered');
    eq(r.body.card.hashMatches, false, 'hash mismatch surfaced');
  } finally { await s.close(); }
});

test('09. #1848 registration evidence remains the contract format reference', () => {
  // The live #1848 parameter (from helpers) has the same layout this prepare
  // produces: 0x01 || u32le(uriLen) || uri || 0x01 || sha256 || 5 zero bytes.
  const p = Buffer.from(TOKEN1004.registerParamHex, 'hex');
  eq(p[0], 1, 'tag 0x01');
  const uriLen = p.readUInt32LE(1);
  eq(p.length, 5 + uriLen + 1 + 32 + 5, 'exact length layout');
  eq(p[5 + uriLen], 1, 'hash tag');
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log('ok   ' + name); }
  catch (e) { failed++; console.error('FAIL ' + name + ': ' + (e instanceof Error ? e.message : String(e))); }
}
console.log(`create-agent-prepare: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
