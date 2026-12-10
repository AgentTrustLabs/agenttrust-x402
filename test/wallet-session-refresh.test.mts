/**
 * Wallet session refresh tests (`web/prototype-v5-6.html` wiring +
 * `web/wallet-connect.mjs` `refreshSession`).
 *
 * The page re-validates the session every 60 s and on tab-visible, via
 * `walletConnection.refreshSession()`, guarded by `hasCredential` and
 * an in-flight flag. The behavioural tests drive a real connection
 * against a loopback pairing server (same harness as
 * wallet-connect-reauth): a live session re-validates, an expired
 * session surfaces as session-expired, a revoked session as
 * session-revoked, and a credential-less connection never calls the
 * server. No network beyond loopback, no chain, no broadcast. Keys
 * are generated in-test.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/wallet-session-refresh.test.mts
 */

import { eq, ok, notOk } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import type { AccountInfo } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { createWalletConnection } from '../web/wallet-connect.mjs';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const html = readFileSync(join(process.cwd(), 'web/prototype-v5-6.html'), 'utf8');

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const NOW_MS = 1_000_000_000_000;
const TESTNET_GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const SIGNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';

function makeTestKey(address: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      return { 0: { 0: edSign(null, Buffer.from(digest), privateKey).toString('hex') } };
    },
    getSignatureCount() { return 1n; },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address, verifyKey: rawPub }) };
}

async function startServer() {
  const clock = { ms: NOW_MS };
  const pairing = new PairingStore({ now: () => clock.ms });
  const sessions = new SessionManager({ now: () => clock.ms, ttlSeconds: 3600 });
  const signerKey = makeTestKey(SIGNER);
  const infos = new Map<string, unknown>([[SIGNER, signerKey.accountInfo]]);
  const server = createServer(
    createPairingHandler({
      store: pairing,
      session: new WalletSession(),
      sessions,
      config: { network: CAIP2, defaultAgentId: '1004' },
      getAccountInfo: async (address: string) => (infos.get(address) ?? null) as unknown as AccountInfo,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { port, clock, sessions, signerKey, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function api(port: number, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}

async function pairAgent(port: number, key: ReturnType<typeof makeTestKey>, agentId: string, walletAddress: string) {
  const ch = await api(port, '/api/challenge', { agentId });
  eq(ch.status, 200, `challenge for ${agentId}`);
  const sig = await signMessage(AccountAddress.fromBase58(walletAddress), ch.json.message, key.signer as never);
  const pair = await api(port, '/api/pair', { agentId, challengeId: ch.json.challengeId, walletAddress, signature: sig });
  eq(pair.status, 200, `pair ${agentId}`);
  eq(pair.json.ok, true, `paired ${agentId}`);
}

function recordingFetch() {
  const calls: string[] = [];
  const fetchFn = async (url: string, init?: any) => {
    const u = new URL(url, 'http://127.0.0.1');
    calls.push(`${init?.method ?? 'GET'} ${u.pathname}`);
    return fetch(url, init);
  };
  return { calls, fetchFn };
}

function fakeProvider(key: ReturnType<typeof makeTestKey>, account: string) {
  const provider = {
    requestAccounts: async () => [account],
    connect: async () => account,
    getMostRecentlySelectedAccount: async () => account,
    getSelectedChain: async () => TESTNET_GENESIS,
    signMessage: async (a: string, message: string) => signMessage(AccountAddress.fromBase58(a), message, key.signer as never),
    on: () => {},
    removeListener: () => {},
  };
  return { provider };
}

function waitForState(conn: ReturnType<typeof createWalletConnection>, wanted: string, timeoutMs = 5000): Promise<void> {
  if (conn.getState() === wanted) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for state ${wanted}, at ${conn.getState()}`)), timeoutMs);
    const iv = setInterval(() => {
      if (conn.getState() === wanted) {
        clearInterval(iv);
        clearTimeout(timer);
        resolve();
      }
    }, 5);
  });
}

async function connectActive(port: number, log: ReturnType<typeof recordingFetch>, fake: ReturnType<typeof fakeProvider>) {
  const conn = createWalletConnection({
    apiBase: `http://127.0.0.1:${port}`,
    fetchFn: log.fetchFn,
    detectProvider: async () => fake.provider,
  });
  const done = conn.connect();
  await waitForState(conn, 'awaiting-confirmation');
  eq(conn.confirmReauthSign(), true, 'confirm accepted');
  eq(await done, true, 'connect succeeds after confirmation');
  eq(conn.getState(), 'session-active', 'session active');
  return conn;
}

test('01. page polls the session every 60 s and on tab-visible, credential-gated', () => {
  ok(html.includes('setInterval(pollWalletSession, 60000)'), '60 s poll wired');
  ok(html.includes("document.addEventListener('visibilitychange'"), 'visibility change wired');
  ok(html.includes('walletConnection.refreshSession()'), 'poll calls walletConnection.refreshSession()');
  ok(html.includes('ctx.hasCredential'), 'poll is gated on a credential');
  ok(html.includes('sessionRefreshInFlight'), 'poll never overlaps itself');
  ok(html.includes('if (!document.hidden) void pollWalletSession();'), 'visible tab re-validates');
});

test('02. refreshSession re-validates a live session and stays active', async () => {
  const s = await startServer();
  try {
    await pairAgent(s.port, s.signerKey, '1004', SIGNER);
    const log = recordingFetch();
    const fake = fakeProvider(s.signerKey, SIGNER);
    const conn = await connectActive(s.port, log, fake);
    try {
      log.calls.length = 0;
      eq(await conn.refreshSession(), true, 'live session re-validates');
      eq(conn.getState(), 'session-active', 'still session-active after refresh');
      ok(log.calls.includes('GET /api/session'), 'refresh hit GET /api/session');
    } finally {
      conn.dispose();
    }
  } finally {
    await s.close();
  }
});

test('03. refreshSession surfaces an expired session', async () => {
  const s = await startServer();
  try {
    await pairAgent(s.port, s.signerKey, '1004', SIGNER);
    const log = recordingFetch();
    const fake = fakeProvider(s.signerKey, SIGNER);
    const conn = await connectActive(s.port, log, fake);
    try {
      s.clock.ms += 3601 * 1000;
      eq(await conn.refreshSession(), false, 'expired session fails refresh');
      eq(conn.getState(), 'session-expired', 'expired state surfaces');
      eq(conn.getContext().hasCredential, false, 'credential cleared on expiry');
    } finally {
      conn.dispose();
    }
  } finally {
    await s.close();
  }
});

test('04. refreshSession surfaces a revoked session', async () => {
  const s = await startServer();
  try {
    await pairAgent(s.port, s.signerKey, '1004', SIGNER);
    const log = recordingFetch();
    const fake = fakeProvider(s.signerKey, SIGNER);
    const conn = await connectActive(s.port, log, fake);
    try {
      const sessionId = conn.getContext().session?.id as string;
      ok(sessionId, 'session id known');
      eq(s.sessions.revokeSession(sessionId, Math.floor(s.clock.ms / 1000)), true, 'server revoked the session');
      eq(await conn.refreshSession(), false, 'revoked session fails refresh');
      eq(conn.getState(), 'session-revoked', 'revoked state surfaces');
      eq(conn.getContext().hasCredential, false, 'credential cleared on revoke');
    } finally {
      conn.dispose();
    }
  } finally {
    await s.close();
  }
});

test('05. refreshSession without a credential never calls the server', async () => {
  const s = await startServer();
  try {
    const log = recordingFetch();
    const fake = fakeProvider(s.signerKey, SIGNER);
    const conn = createWalletConnection({
      apiBase: `http://127.0.0.1:${s.port}`,
      fetchFn: log.fetchFn,
      detectProvider: async () => fake.provider,
    });
    try {
      eq(conn.getContext().hasCredential, false, 'no credential before connect');
      eq(await conn.refreshSession(), false, 'refresh without credential fails closed');
      eq(conn.getState(), 'disconnected', 'stays disconnected');
      notOk(log.calls.includes('GET /api/session'), 'no session validation call without a credential');
    } finally {
      conn.dispose();
    }
  } finally {
    await s.close();
  }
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
console.log(`\nwallet-session-refresh: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
