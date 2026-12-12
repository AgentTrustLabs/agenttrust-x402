/**
 * Session status restore tests.
 *
 * The pairing server reports the real pairing state on GET /api/status:
 * the in-memory session view is rebuilt from the durable pairing store
 * at startup and on every status read while the view is empty, and a
 * successful pair or verification populates the view immediately. A
 * restart therefore never reports "disconnected" while an ACTIVE pairing
 * exists, unlink and disconnect still clear the view, and the restore
 * never overwrites a different live pairing. A durable permission grant
 * is likewise reported after a restart, read from the durable
 * permission store rather than the empty view.
 *
 * Offline: no node, no registry, no network, no transaction. Account
 * info is a local fixture keyed to a locally generated test key.
 */

import { eq, ok } from './helpers.mjs';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { createPersistentStores, type PersistentStores } from '../src/pairing/persistentStores.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { createPairingHandler, restoreSessionFromPairingStore } from '../src/pairing/server.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const SIGNER_1004 = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SIGNER_1500 = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
const AGENT_1004 = '1004';
const AGENT_1500 = '1500';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

async function makeTestKey(address: string) {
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
  return { signer, accountInfo: makeFakeAccountInfo({ address, verifyKey: rawPub }) };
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

interface Stack {
  dir: string;
  stores: PersistentStores;
  keys: Map<string, { signer: any; accountInfo: any }>;
  handle: ServerHandle;
  session: WalletSession;
}

async function buildStack(defaultAgentId = AGENT_1004): Promise<Stack> {
  const dir = mkdtempSync(join(tmpdir(), 'session-status-'));
  const stores = createPersistentStores(dir);
  const session = new WalletSession();
  const keys = new Map<string, { signer: any; accountInfo: any }>();
  for (const address of [SIGNER_1004, SIGNER_1500]) keys.set(address, await makeTestKey(address));
  const handle = await startServer({
    store: stores.store,
    session,
    sessions: stores.sessions,
    config: { network: CAIP2, defaultAgentId },
    getAccountInfo: async (address: string) => (keys.get(address)?.accountInfo as never) ?? null,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    permissions: stores.permissions,
  });
  return { dir, stores, keys, handle, session };
}

async function teardown(s: Stack): Promise<void> {
  await s.handle.close();
  s.stores.close();
  rmSync(s.dir, { recursive: true, force: true });
}

async function seedPairing(s: Stack, address: string, agentId: string) {
  const key = s.keys.get(address);
  if (!key) throw new Error('no test key for ' + address);
  const c = s.stores.store.issueChallenge(agentId, CAIP2);
  const sig = await signMessage(AccountAddress.fromBase58(address), c.message, key.signer as never);
  const r = await s.stores.store.verifyAndPair({
    agentId,
    walletAddress: address,
    challengeId: c.id,
    signature: sig,
    accountInfo: key.accountInfo as never,
    network: CAIP2,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
  });
  if (!r.ok) throw new Error('seed pairing failed: ' + (r as { reason?: string }).reason);
  return r.pairing;
}

async function pairOverHttp(s: Stack, address: string, agentId: string) {
  const key = s.keys.get(address);
  if (!key) throw new Error('no test key for ' + address);
  const ch = await api(s.handle.port, '/api/challenge', { agentId });
  if (ch.status !== 200) throw new Error('challenge failed: ' + JSON.stringify(ch.json));
  const sig = await signMessage(AccountAddress.fromBase58(address), ch.json.message, key.signer as never);
  const pair = await api(s.handle.port, '/api/pair', { agentId, challengeId: ch.json.challengeId, walletAddress: address, signature: sig });
  if (pair.status !== 200) throw new Error('pair failed: ' + JSON.stringify(pair.json));
  return pair.json.pairing;
}

test('01. status reports a durable pairing to a fresh session view', async () => {
  const s = await buildStack();
  try {
    const pairing = await seedPairing(s, SIGNER_1004, AGENT_1004);
    eq(s.session.snapshot().agentPaired, false, 'view starts empty');
    const status = await api(s.handle.port, '/api/status');
    eq(status.status, 200, 'status ok');
    eq(status.json.session.agentPaired, true, 'paired');
    eq(status.json.session.agentId, AGENT_1004, 'agent id');
    eq(status.json.session.address, SIGNER_1004, 'signer address');
    eq(status.json.session.pairingId, pairing.id, 'pairing id');
    eq(status.json.session.state, 'verified', 'state');
    eq(status.json.session.ownershipVerified, true, 'ownership verified');
    eq(s.session.snapshot().agentPaired, true, 'view itself was rebuilt');
  } finally {
    await teardown(s);
  }
});

test('02. pairing over HTTP populates the view immediately', async () => {
  const s = await buildStack();
  try {
    const pairing = await pairOverHttp(s, SIGNER_1004, AGENT_1004);
    eq(s.session.snapshot().agentPaired, true, 'view paired by the pair call');
    eq(s.session.snapshot().pairingId, pairing.id, 'pairing id in view');
    const status = await api(s.handle.port, '/api/status');
    eq(status.json.session.agentPaired, true, 'status paired');
    eq(status.json.session.agentId, AGENT_1004, 'agent id');
  } finally {
    await teardown(s);
  }
});

test('03. verification alone marks the view verified, not paired', async () => {
  const s = await buildStack();
  try {
    const key = s.keys.get(SIGNER_1004) as { signer: any; accountInfo: any };
    const ch = await api(s.handle.port, '/api/challenge', { agentId: AGENT_1004 });
    eq(ch.status, 200, 'challenge ok');
    const sig = await signMessage(AccountAddress.fromBase58(SIGNER_1004), ch.json.message, key.signer as never);
    // d1d3 requires agentId on POST /api/verify (400 missing agentId
    // without it); the reference suite omits it.
    const ver = await api(s.handle.port, '/api/verify', { challengeId: ch.json.challengeId, walletAddress: SIGNER_1004, agentId: AGENT_1004, signature: sig });
    eq(ver.status, 200, 'verify ok');
    const status = await api(s.handle.port, '/api/status');
    eq(status.json.session.ownershipVerified, true, 'verified');
    eq(status.json.session.agentPaired, false, 'not paired');
    eq(status.json.session.state, 'verified', 'state');
  } finally {
    await teardown(s);
  }
});

test('04. unlink clears the pairing view and the pairing stays revoked', async () => {
  const s = await buildStack();
  try {
    const pairing = await pairOverHttp(s, SIGNER_1004, AGENT_1004);
    const un = await api(s.handle.port, '/api/unlink', { pairingId: pairing.id });
    eq(un.json.ok, true, 'unlink ok');
    eq(s.stores.store.getPairing(pairing.id)?.state, 'revoked', 'pairing revoked');
    // Unlink drops the pairing binding while the wallet stays connected
    // and verified; only a disconnect drops the wallet itself.
    const status = await api(s.handle.port, '/api/status');
    eq(status.json.session.agentPaired, false, 'view cleared');
    eq(status.json.session.state, 'verified', 'wallet still verified');
    eq(status.json.session.address, SIGNER_1004, 'address kept');
    const again = await api(s.handle.port, '/api/status');
    eq(again.json.session.agentPaired, false, 'no resurrection on a second read');
    const dis = await api(s.handle.port, '/api/disconnect', {});
    eq(dis.json.ok, true, 'disconnect ok');
    eq(dis.json.session.state, 'disconnected', 'disconnected after disconnect');
    eq(dis.json.session.address, null, 'address dropped');
  } finally {
    await teardown(s);
  }
});

test('05. a rebuilt handler over the same durable store restores the view', async () => {
  const s = await buildStack();
  try {
    await seedPairing(s, SIGNER_1004, AGENT_1004);
    const fresh = new WalletSession();
    ok(restoreSessionFromPairingStore(s.stores.store, fresh, AGENT_1004, CAIP2), 'helper restores');
    eq(fresh.snapshot().agentPaired, true, 'fresh view paired');
    eq(fresh.snapshot().agentId, AGENT_1004, 'agent id');
    // A second handler with its own fresh view, same durable store.
    const secondSession = new WalletSession();
    const second = await startServer({
      store: s.stores.store,
      session: secondSession,
      sessions: s.stores.sessions,
      config: { network: CAIP2, defaultAgentId: AGENT_1004 },
      getAccountInfo: async (address: string) => (s.keys.get(address)?.accountInfo as never) ?? null,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
      permissions: s.stores.permissions,
    });
    try {
      const status = await api(second.port, '/api/status');
      eq(status.json.session.agentPaired, true, 'second handler reports paired');
      eq(secondSession.snapshot().agentPaired, true, 'second view rebuilt');
    } finally {
      await second.close();
    }
  } finally {
    await teardown(s);
  }
});

test('06. an empty store reports disconnected', async () => {
  const s = await buildStack();
  try {
    const status = await api(s.handle.port, '/api/status');
    eq(status.json.session.state, 'disconnected', 'disconnected');
    eq(status.json.session.agentPaired, false, 'not paired');
    eq(status.json.session.address, null, 'no address');
  } finally {
    await teardown(s);
  }
});

test('07. restore never overwrites a different live pairing', async () => {
  const s = await buildStack();
  try {
    await seedPairing(s, SIGNER_1004, AGENT_1004);
    await seedPairing(s, SIGNER_1500, AGENT_1500);
    const view = new WalletSession();
    ok(restoreSessionFromPairingStore(s.stores.store, view, AGENT_1500, CAIP2), 'restore 1500');
    eq(view.snapshot().agentId, AGENT_1500, 'view holds 1500');
    eq(restoreSessionFromPairingStore(s.stores.store, view, AGENT_1004, CAIP2), false, 'restore 1004 refuses to clobber');
    eq(view.snapshot().agentId, AGENT_1500, 'view still holds 1500');
    eq(view.snapshot().pairingId, s.stores.store.findPaired(AGENT_1500, CAIP2)?.id, 'pairing id unchanged');
  } finally {
    await teardown(s);
  }
});

test('08. status shows nothing for an agent with no pairing', async () => {
  const s = await buildStack(AGENT_1004);
  try {
    await seedPairing(s, SIGNER_1500, AGENT_1500);
    const status = await api(s.handle.port, '/api/status');
    eq(status.json.session.agentPaired, false, 'not paired for the default agent');
    eq(status.json.session.state, 'disconnected', 'disconnected');
  } finally {
    await teardown(s);
  }
});

test('09. status reflects a durable bounded-auto permission after a restart', async () => {
  const s = await buildStack();
  try {
    const pairing = await seedPairing(s, SIGNER_1004, AGENT_1004);
    // Grant a bounded-auto policy against the durable store, then
    // throw the in-memory view away: a restart must still report the
    // grant. The grant is keyed by the pairing signer here (the test
    // stack wires no wallet manager); the status read resolves the
    // permission by (agent, network) from the durable store.
    const key = s.keys.get(SIGNER_1004)!;
    const challenge = s.stores.permissions.issueChallenge({ walletAddress: SIGNER_1004, agentId: AGENT_1004, network: CAIP2, action: 'grant' });
    const signature = await signMessage(AccountAddress.fromBase58(SIGNER_1004), challenge.message, key.signer as never);
    // d1d3 enforces the single-payment ceiling (1 microCCD by default)
    // in the bounded-auto policy validation, so the fixture uses the
    // live 1/10/100 caps instead of the reference suite's 1000/10000/
    // 100000 — the larger caps are refused as per_tx_above_ceiling.
    const granted = await s.stores.permissions.grantBoundedAutoPolicy({
      walletAddress: SIGNER_1004,
      agentId: AGENT_1004,
      network: CAIP2,
      pairingId: pairing.id,
      perTxMicroCcd: 1n,
      dailyMicroCcd: 10n,
      periodMicroCcd: 100n,
      periodSeconds: 604800,
      recipientAllowlist: [SIGNER_1500],
      challenge,
      signature,
      accountInfo: key.accountInfo as never,
    });
    eq(granted.ok, true, 'grant ok');
    eq(s.session.snapshot().permissionGranted, false, 'fresh view knows no grant');
    const fresh = new WalletSession();
    const second = await startServer({
      store: s.stores.store,
      session: fresh,
      sessions: s.stores.sessions,
      config: { network: CAIP2, defaultAgentId: AGENT_1004 },
      getAccountInfo: async (address: string) => (s.keys.get(address)?.accountInfo as never) ?? null,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
      permissions: s.stores.permissions,
    });
    try {
      const status = await api(second.port, '/api/status');
      eq(status.status, 200, 'status ok');
      eq(status.json.session.agentPaired, true, 'paired after restart');
      eq(status.json.session.permissionGranted, true, 'durable grant survives the restart');
    } finally {
      await second.close();
    }
  } finally {
    await teardown(s);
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
console.log(`\nsession-status-restore: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
