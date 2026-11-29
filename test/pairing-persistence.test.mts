/**
 * Persistent pairing state (T2).
 *
 * Pairing records and the audit event log survive closing and reopening the
 * SQLite database. Tests use isolated temporary databases only — never a
 * production database, never the agent-wallet store (`wallets.db`).
 *
 * Challenges are deliberately NOT persisted: they are 300-second single-use
 * nonces held in memory, and a restart invalidates them fail-closed (test
 * 03). Ownership is verified through the official SDK using a locally
 * generated test key.
 */

import { eq, ok } from './helpers.mjs';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore, type PairingRecord } from '../src/pairing/pairing.js';
import { SqlitePairingBackend } from '../src/pairing/pairingSqlite.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const SENDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const BASE_CLOCK = 1_000_000_000_000;

function makeTestKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      const sig = sign(null, Buffer.from(digest), privateKey);
      return { 0: { 0: sig.toString('hex') } };
    },
    getSignatureCount() {
      return 1n;
    },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address: SENDER, verifyKey: rawPub }) };
}

function tmpDb(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'agenttrust-t2-pair-'));
  return { dir, path: join(dir, 'state.db') };
}

function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/** A store backed by the SQLite file at `dbPath`, on a mutable clock. */
function openStore(dbPath: string, clock: { now: number }): PairingStore {
  return new PairingStore({ now: () => clock.now, backend: new SqlitePairingBackend(dbPath) });
}

/** Pair agent-1 to SENDER through a freshly signed challenge. */
async function seedPairing(store: PairingStore, agentId = 'agent-1'): Promise<PairingRecord> {
  const { signer, accountInfo } = makeTestKey();
  const challenge = store.issueChallenge(agentId, CAIP2);
  const signature = await signMessage(AccountAddress.fromBase58(SENDER), challenge.message, signer as never);
  const r = await store.verifyAndPair({
    agentId,
    walletAddress: SENDER,
    challengeId: challenge.id,
    signature,
    accountInfo: accountInfo as never,
    network: CAIP2,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
  });
  ok(r.ok, 'seed pairing ok');
  return (r as { pairing: PairingRecord }).pairing;
}

interface ServerHandle {
  port: number;
  close: () => Promise<void>;
}

async function startServer(deps: Parameters<typeof createPairingHandler>[0]): Promise<ServerHandle> {
  const server = createServer(createPairingHandler(deps));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function api(port: number, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

// ── 1. pairing records ───────────────────────────────────────────────────────

test('01. pairing survives close and reopen', async () => {
  const { dir, path } = tmpDb();
  try {
    const clock = { now: BASE_CLOCK };
    const s1 = openStore(path, clock);
    const pairing = await seedPairing(s1);
    s1.close();

    const s2 = openStore(path, clock);
    const found = s2.getPairing(pairing.id);
    ok(found !== undefined, 'pairing found after restart');
    eq(found!.state, 'paired', 'still paired');
    eq(found!.walletAddress, SENDER, 'address');
    eq(found!.network, CAIP2, 'network');
    eq(found!.agentId, 'agent-1', 'agent');
    const listed = s2.listPairings('agent-1');
    eq(listed.length, 1, 'one pairing listed');
    // The pairing survives restart, and a second pair from the same wallet
    // recovers it (no duplicate, no 409) once ownership is re-verified.
    const { signer, accountInfo } = makeTestKey();
    const challenge = s2.issueChallenge('agent-1', CAIP2);
    const signature = await signMessage(AccountAddress.fromBase58(SENDER), challenge.message, signer as never);
    const again = await s2.verifyAndPair({
      agentId: 'agent-1',
      walletAddress: SENDER,
      challengeId: challenge.id,
      signature,
      accountInfo: accountInfo as never,
      network: CAIP2,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
    });
    eq(again.ok, true, 'second pair recovers');
    eq((again as { pairing: { id: string } }).pairing.id, pairing.id, 'same pairing reused');
    eq(s2.listPairings('agent-1').length, 1, 'still one pairing');
    s2.close();
  } finally {
    cleanup(dir);
  }
});

test('02. a revoked pairing stays revoked after restart', async () => {
  const { dir, path } = tmpDb();
  try {
    const clock = { now: BASE_CLOCK };
    const s1 = openStore(path, clock);
    const pairing = await seedPairing(s1);
    eq(s1.revoke(pairing.id), true, 'revoked');
    s1.close();

    const s2 = openStore(path, clock);
    const found = s2.getPairing(pairing.id);
    ok(found !== undefined, 'record found after restart');
    eq(found!.state, 'revoked', 'still revoked');
    ok(found!.revokedAt !== null, 'revokedAt set');
    eq(s2.revoke(pairing.id), true, 'revoke is idempotent after restart');
    // Re-pairing after revoke works (same frozen second, so the record id is
    // the same and the upsert replaces the revoked record, as in memory).
    const repaired = await seedPairing(s2);
    eq(repaired.id, pairing.id, 'same content-derived id');
    eq(repaired.state, 'paired', 're-paired');
    eq(s2.getPairing(pairing.id)?.state, 'paired', 'record now paired');
    const actions = s2.audit().map((e) => e.action);
    ok(actions.includes('revoked'), 'revocation event preserved in the audit log');
    eq(actions.filter((a) => a === 'paired').length, 2, 'both pairings audited');
    s2.close();
  } finally {
    cleanup(dir);
  }
});

test('03. a challenge does not survive restart (fail-closed invalidation)', async () => {
  const { dir, path } = tmpDb();
  try {
    const clock = { now: BASE_CLOCK };
    const s1 = openStore(path, clock);
    const challenge = s1.issueChallenge('agent-1', CAIP2);
    s1.close();

    const s2 = openStore(path, clock);
    eq(s2.getChallenge(challenge.id), undefined, 'challenge gone after restart');
    const r = await s2.verifyAndPair({
      agentId: 'agent-1',
      walletAddress: SENDER,
      challengeId: challenge.id,
      signature: {},
      accountInfo: null,
      network: CAIP2,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
    });
    eq(r.ok, false, 'pair with a pre-restart challenge refused');
    eq((r as { reason: string }).reason, 'unknown_agent', 'reason');
    s2.close();
  } finally {
    cleanup(dir);
  }
});

test('04. two concurrent pairings for one agent leave exactly one active pairing', async () => {
  const { dir, path } = tmpDb();
  try {
    // Clocks one second apart so the two pairings get different record ids;
    // the partial unique index (not the id) must decide the winner.
    const clockA = { now: BASE_CLOCK };
    const clockB = { now: BASE_CLOCK + 1000 };
    const s1 = openStore(path, clockA);
    const s2 = openStore(path, clockB);
    const pair = (store: PairingStore) => seedPairing(store, 'agent-1');
    const results = await Promise.allSettled([pair(s1), pair(s2)]);
    const okCount = results.filter((r) => r.status === 'fulfilled').length;
    // Both attempts resolve (one creates, one recovers the same pairing);
    // the atomicity guarantee is that exactly one pairing record exists.
    eq(okCount, 2, 'both attempts resolve');
    const ids = results
      .filter((r): r is PromiseFulfilledResult<PairingRecord> => r.status === 'fulfilled')
      .map((r) => r.value.id);
    eq(new Set(ids).size, 1, 'both return the same pairing');
    s1.close();
    s2.close();

    const s3 = openStore(path, { now: BASE_CLOCK });
    const paired = s3.listPairings('agent-1').filter((p) => p.state === 'paired');
    eq(paired.length, 1, 'exactly one active pairing after restart');
    s3.close();
  } finally {
    cleanup(dir);
  }
});

test('05. audit log survives restart', async () => {
  const { dir, path } = tmpDb();
  try {
    const clock = { now: BASE_CLOCK };
    const s1 = openStore(path, clock);
    const pairing = await seedPairing(s1);
    eq(s1.revoke(pairing.id), true, 'revoked');
    s1.close();

    const s2 = openStore(path, clock);
    const actions = s2.audit().map((e) => e.action);
    eq(JSON.stringify(actions), JSON.stringify(['challenge_created', 'ownership_verified', 'paired', 'revoked']), 'events in order');
    s2.close();
  } finally {
    cleanup(dir);
  }
});

// ── 2. pairing server over a real loopback socket ────────────────────────────

test('06. pairing survives a server restart (HTTP layer)', async () => {
  const { dir, path } = tmpDb();
  try {
    const clock = { now: BASE_CLOCK };
    const { signer, accountInfo } = makeTestKey();
    const deps = (store: PairingStore) => ({
      store,
      session: new WalletSession(),
      config: { network: CAIP2, defaultAgentId: '1004' },
      getAccountInfo: async () => accountInfo as never,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
    });

    const s1 = openStore(path, clock);
    const h1 = await startServer(deps(s1));
    const ch1 = await api(h1.port, '/api/challenge', { agentId: 'agent-1' });
    eq(ch1.status, 200, 'challenge ok');
    const sig1 = await signMessage(AccountAddress.fromBase58(SENDER), ch1.json.message, signer as never);
    const pair1 = await api(h1.port, '/api/pair', { agentId: 'agent-1', challengeId: ch1.json.challengeId, walletAddress: SENDER, signature: sig1 });
    eq(pair1.status, 200, 'paired over HTTP');
    eq(pair1.json.ok, true, 'pair ok');
    await h1.close();
    s1.close();

    // Restart: new server, new session, same database file.
    const s2 = openStore(path, clock);
    const h2 = await startServer(deps(s2));
    const ch2 = await api(h2.port, '/api/challenge', { agentId: 'agent-1' });
    eq(ch2.status, 200, 'challenge ok after restart');
    const sig2 = await signMessage(AccountAddress.fromBase58(SENDER), ch2.json.message, signer as never);
    const pair2 = await api(h2.port, '/api/pair', { agentId: 'agent-1', challengeId: ch2.json.challengeId, walletAddress: SENDER, signature: sig2 });
    eq(pair2.status, 200, 'second pair recovers after restart');
    eq(pair2.json.ok, true, 'pair ok');
    eq(pair2.json.pairing.id, pair1.json.pairing.id, 'same pairing reused');
    const oldVerify = await api(h2.port, '/api/verify', { challengeId: ch1.json.challengeId, walletAddress: SENDER, signature: sig1 });
    eq(oldVerify.status, 404, 'pre-restart challenge unknown after restart');
    eq(s2.listPairings('agent-1').filter((p) => p.state === 'paired').length, 1, 'one active pairing');
    await h2.close();
    s2.close();
  } finally {
    cleanup(dir);
  }
});

// ── runner ───────────────────────────────────────────────────────────────────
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
console.log(`\npairing-persistence: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
