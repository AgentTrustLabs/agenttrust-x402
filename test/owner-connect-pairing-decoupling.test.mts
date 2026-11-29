/**
 * Owner connect pairing decoupling.
 *
 * The Connect Wallet flow (POST /api/pair) used to require the connecting
 * wallet to be the pairing's wallet. That conflated the provider wallet
 * (which paired agent 1004) with the owner wallet (which connects to manage
 * the agent). A user connecting with the owner wallet got `already_paired`
 * (409) and the website kept showing "Connect Wallet" / "No active owner
 * session", even though the owner authorization was active and the owner
 * had just proved ownership with a fresh challenge signature.
 *
 * This file pins the decoupling: when the agent is already paired with a
 * different wallet, a freshly verified wallet that is the AUTHORIZED OWNER
 * for that agent may still connect (the session is owner-scoped, bound to
 * the existing pairing); a wallet that is neither the paired wallet nor the
 * authorized owner is still refused with `already_paired`.
 *
 * Identities (Testnet):
 * - OWNER    = 3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf
 * - PROVIDER = 4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d
 * - OTHER    = 3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB
 * - agentId  = '1004'
 *
 * Mocks only: no browser, no real wallet, no node, no transaction. Ownership
 * is verified through the official SDK using locally generated test keys.
 */

import { eq, ok } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { createPersistentStores } from '../src/pairing/persistentStores.js';
import { TESTNET_CAIP2, TESTNET_GENESIS_HASH } from '../src/pairing/agentCredentialDeployment.js';
import { WalletSession } from '../src/pairing/walletSession.js';

const CAIP2 = TESTNET_CAIP2;
const GENESIS = TESTNET_GENESIS_HASH;
const OWNER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const PROVIDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const OTHER = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
const AGENT_ID = '1004';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function tmpDir(prefix = 'agenttrust-owner-connect-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}
function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

function makeTestKey(address: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      const sig = edSign(null, Buffer.from(digest), privateKey);
      return { 0: { 0: sig.toString('hex') } };
    },
    getSignatureCount() {
      return 1n;
    },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address, verifyKey: rawPub }), rawPub };
}

interface ServerHandle {
  port: number;
  close: () => Promise<void>;
}

async function startServer(deps: Parameters<typeof createPairingHandler>[0]): Promise<ServerHandle> {
  const server = createServer(createPairingHandler(deps));
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise()));
  const port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

interface ApiResult {
  status: number;
  json: any;
}

async function api(
  port: number,
  method: string,
  path: string,
  opts: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<ApiResult> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

interface Setup {
  s: ReturnType<typeof createPersistentStores>;
  h: ServerHandle;
  keys: Record<string, ReturnType<typeof makeTestKey>>;
  dir: string;
}

async function openHandler(dir: string): Promise<Setup> {
  const s = createPersistentStores(dir, {});
  const keys: Record<string, ReturnType<typeof makeTestKey>> = {
    [OWNER]: makeTestKey(OWNER),
    [PROVIDER]: makeTestKey(PROVIDER),
    [OTHER]: makeTestKey(OTHER),
  };
  const getAccountInfo = async (address: string) => {
    const k = keys[address];
    return (k ? k.accountInfo : null) as never;
  };
  const h = await startServer({
    store: s.store,
    session: new WalletSession(),
    config: { network: CAIP2, defaultAgentId: AGENT_ID },
    getAccountInfo,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
    sessions: s.sessions,
    ownerAuthorizations: s.ownerAuthorizations,
  });
  return { s, h, keys, dir };
}

/** Pair (agentId, wallet) over HTTP, the way the website Connect flow does. */
async function pairHttp(setup: Setup, agentId: string, wallet: string): Promise<ApiResult> {
  const k = setup.keys[wallet]!;
  const ch = await api(setup.h.port, 'POST', '/api/challenge', { body: { agentId } });
  eq(ch.status, 200, 'challenge status');
  ok(ch.json.ok, 'challenge ok');
  const signature = await signMessage(AccountAddress.fromBase58(wallet), ch.json.message, k.signer as never);
  return api(setup.h.port, 'POST', '/api/pair', {
    body: { agentId, challengeId: ch.json.challengeId, walletAddress: wallet, signature },
  });
}

/** Authorize (owner, agent) directly in the store (owner authorization record). */
function authorizeOwner(setup: Setup, wallet: string, agentId: string): void {
  const r = setup.s.ownerAuthorizations.authorize({
    walletAddress: wallet,
    agentId,
    network: CAIP2,
    challengeId: `test-owner-challenge-${agentId}`,
  });
  ok(r.ok, `authorize owner ok (${(r as { reason?: string }).reason ?? ''})`);
}

// ── C01. Authorized owner connects when agent is paired with provider ─────

test('C01. authorized owner connects via /api/pair when agent is paired with the provider wallet', async () => {
  const dir = tmpDir();
  const setup = await openHandler(dir);
  try {
    // Seed: provider pairs agent 1004.
    const seed = await pairHttp(setup, AGENT_ID, PROVIDER);
    eq(seed.status, 200, 'provider pair status');
    ok(seed.json.ok, 'provider pair ok');
    ok(seed.json.session, 'provider pair returns a session');
    const pairingId = seed.json.pairing.id as string;
    // Authorize the owner for this agent.
    authorizeOwner(setup, OWNER, AGENT_ID);
    // Owner connects: must succeed and reuse the existing pairing.
    const r = await pairHttp(setup, AGENT_ID, OWNER);
    eq(r.status, 200, 'owner pair status');
    ok(r.json.ok, 'owner pair ok');
    eq(r.json.pairing.id, pairingId, 'owner reuses the existing pairing (no second pairing)');
    eq(r.json.pairing.walletAddress, PROVIDER, 'pairing still belongs to the provider');
    ok(r.json.session, 'owner pair returns a session');
    ok(typeof r.json.session.secret === 'string' && r.json.session.secret.length > 0, 'session secret present');
    // The session is usable: GET /api/session with the bearer token.
    const sess = await api(setup.h.port, 'GET', '/api/session', {
      headers: { Authorization: `Bearer ${r.json.session.id}.${r.json.session.secret}` },
    });
    eq(sess.status, 200, 'session status');
    ok(sess.json.ok, 'session ok');
    eq(sess.json.session.walletAddress, OWNER, 'session is scoped to the owner wallet');
    eq(sess.json.session.agentId, AGENT_ID, 'session agent matches');
  } finally {
    await setup.h.close();
    setup.s.close();
    cleanup(dir);
  }
});

// ── C02. Non-owner, non-paired wallet is still refused ─────────────────────

test('C02. a wallet that is neither the paired wallet nor the authorized owner gets already_paired', async () => {
  const dir = tmpDir();
  const setup = await openHandler(dir);
  try {
    const seed = await pairHttp(setup, AGENT_ID, PROVIDER);
    eq(seed.status, 200, 'provider pair status');
    // OTHER is not the paired wallet and is not an authorized owner.
    const r = await pairHttp(setup, AGENT_ID, OTHER);
    eq(r.status, 409, 'other pair status');
    eq(r.json.error, 'already_paired', 'other pair error');
  } finally {
    await setup.h.close();
    setup.s.close();
    cleanup(dir);
  }
});

// ── C03. Owner WITHOUT authorization is still refused (fail-closed) ────────

test('C03. owner wallet without an owner authorization still gets already_paired', async () => {
  const dir = tmpDir();
  const setup = await openHandler(dir);
  try {
    const seed = await pairHttp(setup, AGENT_ID, PROVIDER);
    eq(seed.status, 200, 'provider pair status');
    // Do NOT authorize the owner. The owner signature alone must not open a session.
    const r = await pairHttp(setup, AGENT_ID, OWNER);
    eq(r.status, 409, 'unauthorized owner pair status');
    eq(r.json.error, 'already_paired', 'unauthorized owner pair error');
  } finally {
    await setup.h.close();
    setup.s.close();
    cleanup(dir);
  }
});

// ── C04. Paired wallet reconnect still works (recovery path unchanged) ─────

test('C04. the paired wallet itself reconnects via /api/pair (recovery path)', async () => {
  const dir = tmpDir();
  const setup = await openHandler(dir);
  try {
    const seed = await pairHttp(setup, AGENT_ID, PROVIDER);
    eq(seed.status, 200, 'provider pair status');
    const pairingId = seed.json.pairing.id as string;
    const r = await pairHttp(setup, AGENT_ID, PROVIDER);
    eq(r.status, 200, 'provider reconnect status');
    ok(r.json.ok, 'provider reconnect ok');
    eq(r.json.pairing.id, pairingId, 'provider reconnect reuses the pairing');
    ok(r.json.session, 'provider reconnect returns a session');
  } finally {
    await setup.h.close();
    setup.s.close();
    cleanup(dir);
  }
});

// ── runner ─────────────────────────────────────────────────────────────────

const failures: string[] = [];
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (e) {
    failures.push(name);
    console.error(`FAIL ${name}\n  ${(e as Error).message}`);
  }
}
if (failures.length > 0) {
  console.error(`${failures.length} test(s) failed`);
  process.exit(1);
}
console.log(`${tests.length}/${tests.length} passed`);
