/**
 * Dashboard Connect flow — re-authentication wiring for already-paired agents.
 *
 * Exercises `web/wallet-connect.mjs` against a real loopback pairing server
 * (`createPairingHandler`) with a fake provider whose `signMessage` uses the
 * official SDK over a locally generated key — no browser, no real wallet,
 * no network beyond loopback, no transaction.
 *
 * Covers:
 *   - an already-paired agent takes the re-authentication endpoints
 *     (challenge → confirm → sign `AgentTrust re-authentication` →
 *     `/api/reauth` → session, validated through `GET /api/session`),
 *     and never touches the pairing endpoints;
 *   - no signature is requested before the user confirms: the flow pauses
 *     at `awaiting-confirmation` with the registered signer in full and
 *     the purpose in the context, and cancel leaves no session and no
 *     signature;
 *   - an unpaired agent falls back to the original pairing flow, whose
 *     message and endpoints are unchanged;
 *   - a connected account that is not the registered signer fails closed
 *     as `wrong_signer` without a signature request;
 *   - a non-404 re-authentication challenge failure fails closed without
 *     falling back to pairing;
 *   - the dashboard confirm/cancel buttons drive the confirmation, and
 *     the header view reports the wait as loading.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/wallet-connect-reauth.test.mts
 */

import { eq, ok, notOk } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import type { AccountInfo } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { createPairingHandler } from '../src/pairing/server.js';
import {
  createWalletConnection,
  bindWalletUI,
  headerWalletView,
  WalletErrors,
} from '../web/wallet-connect.mjs';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const NOW_MS = 1_000_000_000_000;
const TESTNET_GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
// The registered pairing signer and a different connected account (the
// provisioning authorizer shape): only the signer may re-authenticate.
const SIGNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const OTHER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';

function makeTestKey(address: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      return { 0: { 0: edSign(null, Buffer.from(digest), privateKey).toString('hex') } };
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

async function startServer(): Promise<ServerHandle & { signerKey: ReturnType<typeof makeTestKey>; otherKey: ReturnType<typeof makeTestKey> }> {
  const clock = { ms: NOW_MS };
  const pairing = new PairingStore({ now: () => clock.ms });
  const sessions = new SessionManager({ now: () => clock.ms, ttlSeconds: 3600 });
  const signerKey = makeTestKey(SIGNER);
  const otherKey = makeTestKey(OTHER);
  const infos = new Map<string, unknown>([
    [SIGNER, signerKey.accountInfo],
    [OTHER, otherKey.accountInfo],
  ]);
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
  return { port, close: () => new Promise<void>((r) => server.close(() => r())), signerKey, otherKey };
}

async function api(port: number, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}

/** Pair an agent over HTTP with a real signature (the original flow). */
async function pairAgent(port: number, key: ReturnType<typeof makeTestKey>, agentId: string, walletAddress: string) {
  const ch = await api(port, '/api/challenge', { agentId });
  eq(ch.status, 200, `challenge for ${agentId}`);
  const sig = await signMessage(AccountAddress.fromBase58(walletAddress), ch.json.message, key.signer as never);
  const pair = await api(port, '/api/pair', {
    agentId,
    challengeId: ch.json.challengeId,
    walletAddress,
    signature: sig,
  });
  eq(pair.status, 200, `pair ${agentId}`);
  eq(pair.json.ok, true, `paired ${agentId}`);
}

interface CallLog {
  calls: string[];
  fetchFn: (url: string, init?: any) => Promise<Response>;
}

function recordingFetch(): CallLog {
  const calls: string[] = [];
  const fetchFn = async (url: string, init?: any) => {
    // No apiBase is configured, so the module passes same-origin paths.
    const u = new URL(url, 'http://127.0.0.1');
    calls.push(`${init?.method ?? 'GET'} ${u.pathname}`);
    return fetch(url, init);
  };
  return { calls, fetchFn };
}

interface FakeProvider {
  signCalls: Array<{ account: string; message: string }>;
  provider: any;
}

/** Fake provider mirroring the Browser Wallet surface the module uses. */
function fakeProvider(key: ReturnType<typeof makeTestKey>, account: string): FakeProvider {
  const signCalls: Array<{ account: string; message: string }> = [];
  const provider = {
    requestAccounts: async () => [account],
    connect: async () => account,
    getMostRecentlySelectedAccount: async () => account,
    getSelectedChain: async () => TESTNET_GENESIS,
    signMessage: async (a: string, message: string) => {
      signCalls.push({ account: a, message });
      return signMessage(AccountAddress.fromBase58(a), message, key.signer as never);
    },
    on: () => {},
    removeListener: () => {},
  };
  return { signCalls, provider };
}

/** Resolve when the connection reports the given state (or throw on timeout). */
function waitForState(conn: ReturnType<typeof createWalletConnection>, wanted: string, timeoutMs = 5000): Promise<void> {
  if (conn.getState() === wanted) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for state ${wanted}, at ${conn.getState()}`)), timeoutMs);
    // Poll: the connection has no state-wait API, and the flow under test
    // is local, so a short interval is enough.
    const iv = setInterval(() => {
      if (conn.getState() === wanted) {
        clearInterval(iv);
        clearTimeout(timer);
        resolve();
      }
    }, 5);
  });
}

function connectArgs(port: number, log: CallLog, fake: FakeProvider) {
  return {
    apiBase: `http://127.0.0.1:${port}`,
    fetchFn: log.fetchFn,
    detectProvider: async () => fake.provider,
  };
}

// ── 1. already-paired agent: re-authentication path ─────────────────────────

test('01. paired agent pauses for confirmation, then signs the re-authentication message and opens a session', async () => {
  const s = await startServer();
  try {
    await pairAgent(s.port, s.signerKey, '1004', SIGNER);
    const log = recordingFetch();
    const fake = fakeProvider(s.signerKey, SIGNER);
    const conn = createWalletConnection(connectArgs(s.port, log, fake));
    const done = conn.connect();
    await waitForState(conn, 'awaiting-confirmation');
    // No signature before the user confirms.
    eq(fake.signCalls.length, 0, 'no signature before confirmation');
    const ctx = conn.getContext();
    eq(ctx.challenge?.purpose, 'reauth', 'challenge purpose');
    eq(ctx.challenge?.walletAddress, SIGNER, 'registered signer in full');
    ok(ctx.challenge?.message.startsWith('AgentTrust re-authentication\n'), 're-auth verb');
    ok(ctx.challenge?.message.includes('agent=1004'), 'agent bound');
    notOk(ctx.challenge?.message.startsWith('AgentTrust pairing\n'), 'not a pairing message');
    eq(log.calls.filter((c) => c === 'POST /api/reauth/challenge').length, 1, 're-auth challenge requested');
    notOk(log.calls.includes('POST /api/challenge'), 'no pairing challenge');
    eq(conn.confirmReauthSign(), true, 'confirm accepted');
    eq(await done, true, 'connect succeeds after confirmation');
    eq(conn.getState(), 'session-active', 'session active');
    eq(fake.signCalls.length, 1, 'exactly one signature');
    eq(fake.signCalls[0]?.message, ctx.challenge?.message, 'signed the re-auth message');
    eq(fake.signCalls[0]?.account, SIGNER, 'signed with the registered signer');
    ok(log.calls.includes('POST /api/reauth'), 'session issued via /api/reauth');
    ok(log.calls.includes('GET /api/session'), 'session validated');
    notOk(log.calls.includes('POST /api/verify'), 'no ownership verify call');
    notOk(log.calls.includes('POST /api/pair'), 'no pair call');
    conn.dispose();
  } finally {
    await s.close();
  }
});

test('02. cancelling the confirmation requests no signature and opens no session', async () => {
  const s = await startServer();
  try {
    await pairAgent(s.port, s.signerKey, '1004', SIGNER);
    const log = recordingFetch();
    const fake = fakeProvider(s.signerKey, SIGNER);
    const conn = createWalletConnection(connectArgs(s.port, log, fake));
    const done = conn.connect();
    await waitForState(conn, 'awaiting-confirmation');
    eq(conn.cancelReauthSign(), true, 'cancel accepted');
    eq(await done, false, 'connect reports failure on cancel');
    eq(conn.getState(), 'connected-unverified', 'back to unverified');
    eq(conn.getContext().lastError, WalletErrors.CONFIRMATION_CANCELLED, 'cancel reason');
    eq(fake.signCalls.length, 0, 'no signature on cancel');
    notOk(log.calls.includes('POST /api/reauth'), 'no re-auth submission');
    eq(conn.getContext().hasCredential, false, 'no credential');
    conn.dispose();
  } finally {
    await s.close();
  }
});

test('03. disconnect while waiting for confirmation leaves no signature and no session', async () => {
  const s = await startServer();
  try {
    await pairAgent(s.port, s.signerKey, '1004', SIGNER);
    const log = recordingFetch();
    const fake = fakeProvider(s.signerKey, SIGNER);
    const conn = createWalletConnection(connectArgs(s.port, log, fake));
    const done = conn.connect();
    await waitForState(conn, 'awaiting-confirmation');
    eq(await conn.disconnect(), true, 'disconnect succeeds');
    eq(await done, false, 'pending connect resolves false');
    eq(conn.getState(), 'disconnected', 'disconnected, not overwritten by the waiter');
    eq(fake.signCalls.length, 0, 'no signature after disconnect');
    notOk(log.calls.includes('POST /api/reauth'), 'no re-auth submission');
    conn.dispose();
  } finally {
    await s.close();
  }
});

// ── 2. unpaired agent: original pairing flow, unchanged ─────────────────────

test('04. unpaired agent falls back to the original pairing flow', async () => {
  const s = await startServer();
  try {
    const log = recordingFetch();
    const fake = fakeProvider(s.signerKey, SIGNER);
    const conn = createWalletConnection(connectArgs(s.port, log, fake));
    eq(await conn.connect(), true, 'connect succeeds');
    eq(conn.getState(), 'session-active', 'session active');
    eq(log.calls.filter((c) => c === 'POST /api/reauth/challenge').length, 1, 're-auth tried first');
    ok(log.calls.includes('POST /api/challenge'), 'pairing challenge requested');
    ok(log.calls.includes('POST /api/verify'), 'ownership verified');
    ok(log.calls.includes('POST /api/pair'), 'paired');
    notOk(log.calls.includes('POST /api/reauth'), 'no re-auth submission');
    eq(fake.signCalls.length, 1, 'exactly one signature');
    ok(fake.signCalls[0]?.message.startsWith('AgentTrust pairing\n'), 'pairing message unchanged');
    eq(conn.getContext().challenge?.purpose, 'pairing', 'challenge purpose');
    conn.dispose();
  } finally {
    await s.close();
  }
});

// ── 3. fail-closed cases ─────────────────────────────────────────────────────

test('05. a connected account that is not the registered signer fails closed without a signature', async () => {
  const s = await startServer();
  try {
    await pairAgent(s.port, s.signerKey, '1004', SIGNER);
    const log = recordingFetch();
    const fake = fakeProvider(s.otherKey, OTHER);
    const conn = createWalletConnection(connectArgs(s.port, log, fake));
    eq(await conn.connect(), false, 'connect fails');
    eq(conn.getState(), 'connected-unverified', 'unverified');
    eq(conn.getContext().lastError, WalletErrors.WRONG_SIGNER, 'wrong signer reason');
    eq(fake.signCalls.length, 0, 'no signature for the wrong account');
    notOk(log.calls.includes('POST /api/reauth'), 'no re-auth submission');
    conn.dispose();
  } finally {
    await s.close();
  }
});

test('06. a non-404 re-authentication challenge failure fails closed without falling back to pairing', async () => {
  const fake = fakeProvider(makeTestKey(SIGNER), SIGNER);
  let challengeCalls = 0;
  const fetchFn = async (url: string, init?: any) => {
    // No apiBase is configured, so the module passes same-origin paths.
    const u = new URL(url, 'http://127.0.0.1');
    if (u.pathname === '/api/config') {
      return new Response(JSON.stringify({ ok: true, network: CAIP2, defaultAgentId: '1004' }), { status: 200 });
    }
    if (u.pathname === '/api/reauth/challenge') {
      return new Response(JSON.stringify({ ok: false, error: 'unavailable' }), { status: 500 });
    }
    if (u.pathname === '/api/challenge') challengeCalls += 1;
    return new Response(JSON.stringify({ ok: false, error: 'not_found' }), { status: 404 });
  };
  const conn = createWalletConnection({ fetchFn, detectProvider: async () => fake.provider });
  eq(await conn.connect(), false, 'connect fails');
  eq(conn.getState(), 'connected-unverified', 'unverified');
  eq(conn.getContext().lastError, WalletErrors.CHALLENGE_FAILED, 'challenge failure');
  eq(challengeCalls, 0, 'no pairing fallback on a server error');
  eq(fake.signCalls.length, 0, 'no signature');
  conn.dispose();
});

// ── 4. dashboard buttons + header ────────────────────────────────────────────

test('06b. a config without a default agent id fails the connect instead of falling back to a hardcoded agent', async () => {
  const fake = fakeProvider(makeTestKey(SIGNER), SIGNER);
  const fetchFn = async (url: string, init?: any) => {
    const u = new URL(url, 'http://127.0.0.1');
    if (u.pathname === '/api/config') {
      // The backend answers, but names no default agent: the client
      // must fail closed, never silently pair to a hardcoded agent.
      return new Response(JSON.stringify({ ok: true, network: CAIP2 }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: false, error: 'not_found' }), { status: 404 });
  };
  const conn = createWalletConnection({ fetchFn, detectProvider: async () => fake.provider });
  eq(await conn.connect(), false, 'connect fails');
  eq(conn.getState(), 'error', 'error state');
  eq(conn.getContext().lastError, WalletErrors.API_UNREACHABLE, 'unreachable reason');
  eq(fake.signCalls.length, 0, 'no signature');
  conn.dispose();
});

function fakeEl() {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  return {
    hidden: false,
    disabled: false,
    textContent: '',
    handlers,
    addEventListener(type: string, fn: (...args: any[]) => unknown) {
      handlers.set(type, fn);
    },
    setAttribute(_name: string, _value: string) {},
    click() {
      const fn = handlers.get('click');
      if (fn) return fn();
      return undefined;
    },
  };
}

test('07. dashboard confirm/cancel buttons drive the confirmation and the status shows the full signer', async () => {
  const s = await startServer();
  try {
    await pairAgent(s.port, s.signerKey, '1004', SIGNER);
    const log = recordingFetch();
    const fake = fakeProvider(s.signerKey, SIGNER);
    const connectButton = fakeEl();
    const disconnectButton = fakeEl();
    const statusEl = fakeEl();
    const confirmButton = fakeEl();
    const cancelButton = fakeEl();
    const conn = bindWalletUI(
      {
        connectButton: connectButton as never,
        disconnectButton: disconnectButton as never,
        statusEl: statusEl as never,
        confirmReauthButton: confirmButton as never,
        cancelReauthButton: cancelButton as never,
      },
      connectArgs(s.port, log, fake),
    );
    const done = connectButton.click() as Promise<boolean>;
    await waitForState(conn, 'awaiting-confirmation');
    eq(connectButton.hidden, true, 'connect hidden while waiting');
    eq(confirmButton.hidden, false, 'confirm shown while waiting');
    eq(cancelButton.hidden, false, 'cancel shown while waiting');
    ok(statusEl.textContent.includes(`Registered signer: ${SIGNER}`), 'full signer shown');
    ok(statusEl.textContent.includes('no payment, no funds move, no broadcast'), 'purpose shown');
    ok(statusEl.textContent.includes('AgentTrust re-authentication'), 'challenge shown');
    confirmButton.click();
    // The button handler awaits the connection but returns nothing, so
    // the click promise itself carries no value; the state is the signal.
    await done;
    eq(conn.getState(), 'session-active', 'session active after the button confirm');
    eq(confirmButton.hidden, true, 'confirm hidden after the session');
    eq(cancelButton.hidden, true, 'cancel hidden after the session');
    conn.dispose();
  } finally {
    await s.close();
  }
});

test('08. header view reports the confirmation wait as loading', () => {
  const ctx = {
    state: 'awaiting-confirmation',
    lastError: null,
    notice: null,
    wallet: { account: SIGNER, chain: TESTNET_GENESIS, agentId: '1004', network: CAIP2 },
    session: null,
    challenge: { message: 'AgentTrust re-authentication\nagent=1004', expiresAt: 1_000_000_300, walletAddress: SIGNER, purpose: 'reauth' },
    revocation: null,
    hasCredential: false,
  } as never;
  const view = headerWalletView('awaiting-confirmation', ctx);
  eq(view.control, 'loading', 'loading control');
  eq(view.loadingText, 'Confirm signature…', 'loading text');
  eq(view.shortAddress, '4dWn…Zg4d', 'short address only in the header');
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
console.log(`\nwallet-connect-reauth: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
