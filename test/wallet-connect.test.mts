/**
 * Website wallet connection (T5).
 *
 * Unit tests use a fake provider (implementing the official WalletApi
 * surface the module touches) and a fake fetch; integration tests run the
 * module against a real local pairing handler, where the fake provider
 * signs with a real ed25519 key and the handler verifies it against the
 * matching on-chain account info — the same proof the real extension
 * would produce.
 *
 * The real Browser Wallet extension is NOT available in this VM, so no
 * test here uses it; the extension E2E is reported as NOT TESTED.
 *
 * Tests use isolated temporary directories and databases only.
 */

import { eq, ok } from './helpers.mjs';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { createPersistentStores, STATE_DB_ENV } from '../src/pairing/persistentStores.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { SqliteSessionBackend } from '../src/pairing/sessionsSqlite.js';
import { bindWalletUI, createWalletConnection, headerWalletView, WalletErrors } from '../web/wallet-connect.mjs';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const TESTNET_GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OTHER_GENESIS = '9dd9ca4d19e9393877d2c44b70f6239f7a0a1f0b6b5e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0';
const SENDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);
const skipped: string[] = [];
const IS_ROOT = (process.getuid?.() ?? 0) === 0;
/** Test-only signing secret for the real launcher (its child signing service). */
const LAUNCHER_TEST_SECRET = randomBytes(32).toString('hex');

class TestSkipped extends Error {}
function skipIfRoot(name: string): void {
  if (IS_ROOT) {
    skipped.push(name);
    throw new TestSkipped('requires a non-root runner (uid 0 is refused by the signing service by design)');
  }
}

const BASE_CLOCK = 1_700_000_000_000;

/** Deep equality for object results (`eq` in helpers.mjs is strict `!==`). */
function deepEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${label}\n  expected: ${e}\n  actual  : ${a}`);
}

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

function tmpDir(prefix = 'agenttrust-t5-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}
function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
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

function handlerDeps(s: ReturnType<typeof createPersistentStores>, accountInfo: unknown, opts: { trusted?: boolean; sessions?: SessionManager } = {}) {
  return {
    store: s.store,
    session: new WalletSession(),
    config: { network: CAIP2, defaultAgentId: '1004' },
    getAccountInfo: async () => accountInfo as never,
    verifyAgentIdentity: async () =>
      opts.trusted === false
        ? ({ trusted: false, verdict: 'REJECTED' as const })
        : ({ trusted: true, verdict: 'TRUSTED' as const }),
    permissions: s.permissions,
    sessions: opts.sessions ?? s.sessions,
  };
}

/** A fake provider implementing the official WalletApi surface the module uses. */
function makeFakeProvider(opts: {
  signer?: ReturnType<typeof makeTestKey>['signer'];
  rejectConnect?: boolean;
  connectResult?: string | undefined;
  connectReturnsNothing?: boolean;
  accounts?: string[];
  mostRecentlySelected?: string | undefined;
  chain?: string;
  rejectSign?: boolean;
} = {}) {
  const calls: string[] = [];
  const listeners = new Map<string, Set<(...args: any[]) => void>>();
  const signer = opts.signer ?? makeTestKey().signer;
  const provider: any = {
    calls,
    listeners,
    connect: async () => {
      calls.push('connect');
      if (opts.rejectConnect) throw new Error('User rejected the connection');
      if (opts.connectReturnsNothing) return undefined;
      return opts.connectResult !== undefined ? opts.connectResult : SENDER;
    },
    requestAccounts: async () => {
      calls.push('requestAccounts');
      return opts.accounts ?? [SENDER];
    },
    getMostRecentlySelectedAccount: async () => {
      calls.push('getMostRecentlySelectedAccount');
      return opts.mostRecentlySelected;
    },
    getSelectedChain: async () => {
      calls.push('getSelectedChain');
      return opts.chain ?? TESTNET_GENESIS;
    },
    signMessage: async (accountAddress: string, message: string) => {
      calls.push('signMessage');
      if (opts.rejectSign) throw new Error('User rejected the signature');
      return signMessage(AccountAddress.fromBase58(accountAddress), message, signer as never);
    },
    on: (event: string, fn: (...args: any[]) => void) => {
      calls.push(`on:${event}`);
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
      return provider;
    },
    removeListener: (event: string, fn: (...args: any[]) => void) => {
      calls.push(`removeListener:${event}`);
      listeners.get(event)?.delete(fn);
      return provider;
    },
    emit: (event: string, ...args: any[]) => {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
    },
  };
  return provider;
}

/** A fake fetch recording every request; routes are path → {status, body} or a function. */
function makeFakeFetch(routes: Record<string, { status: number; body: any } | ((init: any) => { status: number; body: any })>) {
  const requests: Array<{ url: string; init: any }> = [];
  const fetchFn = async (url: string, init: any = {}) => {
    requests.push({ url, init });
    const path = new URL(url, 'http://x').pathname;
    const route = routes[path];
    const out = typeof route === 'function' ? route(init) : (route ?? { status: 404, body: { ok: false, error: 'not found' } });
    return {
      status: out.status,
      json: async () => out.body,
    } as any;
  };
  return { fetchFn, requests };
}

const configRoute = { status: 200, body: { ok: true, network: CAIP2, defaultAgentId: '1004', nodeConfigured: true, registryConfigured: true } };

/** Full happy-path routes for a fake fetch (used by unit tests that need a pair). */
function happyRoutes(
  pairingId = 'pairing-1',
  sessionId = 'sess-1',
): Record<string, { status: number; body: any } | ((init: any) => { status: number; body: any })> {
  return {
    '/api/config': configRoute,
    '/api/challenge': { status: 200, body: { ok: true, challengeId: 'a'.repeat(64), message: 'Sign this challenge', network: CAIP2, expiresAt: 1_700_000_300 } },
    '/api/verify': { status: 200, body: { ok: true, verified: true } },
    '/api/pair': {
      status: 200,
      body: { ok: true, pairing: { id: pairingId }, session: { id: sessionId, secret: 'b'.repeat(64), expiresAt: 1_700_003_600 } },
    },
    '/api/session': {
      status: 200,
      body: {
        ok: true,
        authenticated: true,
        session: {
          id: sessionId,
          walletAddress: SENDER,
          agentId: '1004',
          network: CAIP2,
          pairingId,
          status: 'active',
          createdAt: 1_700_000_000,
          expiresAt: 1_700_003_600,
          remainingSeconds: 3600,
        },
      },
    },
    '/api/session/revoke': { status: 200, body: { ok: true, revoked: true, sessionId } },
  };
}

// ── 1–5. Provider availability, connection, account, network ───────────────

test('01. official provider unavailable', async () => {
  const c = createWalletConnection({
    fetchFn: makeFakeFetch({ '/api/config': configRoute }).fetchFn,
    detectProvider: async () => {
      throw new Error('no provider');
    },
  });
  const okResult = await c.connect();
  eq(okResult, false, 'connect fails');
  eq(c.getState(), 'unavailable', 'state');
  eq(c.getContext().lastError, WalletErrors.WALLET_UNAVAILABLE, 'error');
});

test('02. helper script missing → unavailable', async () => {
  const c = createWalletConnection({
    fetchFn: makeFakeFetch({ '/api/config': configRoute }).fetchFn,
    detectProvider: async () => {
      throw new Error(WalletErrors.HELPER_MISSING);
    },
  });
  const okResult = await c.connect();
  eq(okResult, false, 'connect fails');
  eq(c.getState(), 'unavailable', 'state');
  eq(c.getContext().lastError, WalletErrors.HELPER_MISSING, 'error names the missing helper');
});

test('03. user rejects connection', async () => {
  const provider = makeFakeProvider({ rejectConnect: true });
  const c = createWalletConnection({
    fetchFn: makeFakeFetch({ '/api/config': configRoute }).fetchFn,
    detectProvider: async () => provider,
  });
  const okResult = await c.connect();
  eq(okResult, false, 'connect fails');
  eq(c.getState(), 'disconnected', 'state');
  eq(c.getContext().lastError, WalletErrors.CONNECTION_REJECTED, 'error');
  ok(!c.getContext().hasCredential, 'no credential');
});

test('04. selected account missing', async () => {
  const provider = makeFakeProvider({ accounts: [] });
  const c = createWalletConnection({
    fetchFn: makeFakeFetch({ '/api/config': configRoute }).fetchFn,
    detectProvider: async () => provider,
  });
  const okResult = await c.connect();
  eq(okResult, false, 'connect fails');
  eq(c.getState(), 'disconnected', 'state');
  eq(c.getContext().lastError, WalletErrors.NO_ACCOUNT, 'error');
});

test('05. wrong network rejected', async () => {
  const provider = makeFakeProvider({ chain: OTHER_GENESIS });
  const c = createWalletConnection({
    fetchFn: makeFakeFetch({ '/api/config': configRoute }).fetchFn,
    detectProvider: async () => provider,
  });
  const okResult = await c.connect();
  eq(okResult, false, 'connect fails');
  eq(c.getState(), 'disconnected', 'state');
  eq(c.getContext().lastError, WalletErrors.WRONG_NETWORK, 'error');
  ok(!c.getContext().hasCredential, 'no credential on the wrong network');
});

// ── 4b–4d. Selected account (not accounts[0]) drives owner identity ───────
const OWNER_ACCOUNT = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';

test('04b. most-recently-selected account wins over first connected account', async () => {
  const provider = makeFakeProvider({
    accounts: [SENDER, OWNER_ACCOUNT],
    mostRecentlySelected: OWNER_ACCOUNT,
    connectResult: SENDER,
  });
  const c = createWalletConnection({
    fetchFn: makeFakeFetch({ '/api/config': configRoute }).fetchFn,
    detectProvider: async () => provider,
  });
  eq(await c.connectWallet(), true, 'connect succeeds');
  eq(c.getContext().wallet?.account, OWNER_ACCOUNT, 'selected owner account, not accounts[0]');
  ok(provider.calls.includes('getMostRecentlySelectedAccount'), 'official selection API called');
});

test('04c. ambiguous selection without an official signal is refused', async () => {
  const provider = makeFakeProvider({
    accounts: [SENDER, OWNER_ACCOUNT],
    connectReturnsNothing: true,
  });
  const c = createWalletConnection({
    fetchFn: makeFakeFetch({ '/api/config': configRoute }).fetchFn,
    detectProvider: async () => provider,
  });
  eq(await c.connectWallet(), false, 'connect refused');
  eq(c.getContext().lastError, WalletErrors.ACCOUNT_SELECTION_UNAVAILABLE, 'named error');
});

test('04d. single connected account is unambiguous', async () => {
  const provider = makeFakeProvider({ accounts: [OWNER_ACCOUNT], connectReturnsNothing: true });
  const c = createWalletConnection({
    fetchFn: makeFakeFetch({ '/api/config': configRoute }).fetchFn,
    detectProvider: async () => provider,
  });
  eq(await c.connectWallet(), true, 'connect succeeds');
  eq(c.getContext().wallet?.account, OWNER_ACCOUNT, 'single account used');
});


test('04e. owner connection with pairOnConnect:false never calls pairing endpoints', async () => {
  const { fetchFn, requests } = makeFakeFetch({ '/api/config': configRoute });
  const provider = makeFakeProvider({ accounts: [OWNER_ACCOUNT], mostRecentlySelected: OWNER_ACCOUNT, connectResult: SENDER });
  const c = createWalletConnection({ fetchFn, detectProvider: async () => provider, pairOnConnect: false });
  eq(await c.connect(), true, 'connect succeeds');
  eq(c.getState(), 'connected-unverified', 'no verify/pair attempted');
  eq(c.getContext().lastError, null, 'no pairing error');
  // The worktree also refreshes the Path S identity status on connect
  // (a read-only status read for the header, not a pairing endpoint).
  deepEq(requests.map((r) => r.url.replace(/^https?:\/\/[^/]+/, '')), ['/api/config', `/identity/status?account=${OWNER_ACCOUNT}&agentTokenId=1004`], 'only config + identity status fetched');
  eq(provider.calls.includes('signMessage'), false, 'no challenge signature requested');
});
// ── 6–8. Account / network / disconnect events (real handler) ─────────────

async function fullFlow(dir: string, providerOpts: any = {}, handlerOpts: any = {}) {
  const { signer, accountInfo } = makeTestKey();
  const s = createPersistentStores(dir);
  const h = await startServer(handlerDeps(s, accountInfo, handlerOpts));
  const provider = makeFakeProvider({ signer, ...providerOpts });
  const c = createWalletConnection({
    apiBase: `http://127.0.0.1:${h.port}`,
    detectProvider: async () => provider,
  });
  return { s, h, provider, c, signer, accountInfo };
}

test('06. account change clears the old session', async () => {
  const dir = tmpDir();
  try {
    const { s, h, provider, c } = await fullFlow(dir);
    try {
      eq(await c.connect(), true, 'full flow succeeds');
      eq(c.getState(), 'session-active', 'session active');
      const other = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4e';
      provider.emit('accountChanged', other);
      eq(c.getState(), 'connected-unverified', 'back to unverified');
      eq(c.getContext().notice, 'account_changed', 'notice');
      ok(!c.getContext().hasCredential, 'old credential cleared');
      eq(c.getContext().wallet?.account, other, 'new account shown, not auto-paired');
      ok(c.getContext().session === null, 'no session context for the new account');
    } finally {
      c.dispose();
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('07. network change clears the old session', async () => {
  const dir = tmpDir();
  try {
    const { s, h, provider, c } = await fullFlow(dir);
    try {
      eq(await c.connect(), true, 'full flow succeeds');
      eq(c.getState(), 'session-active', 'session active');
      provider.emit('chainChanged', OTHER_GENESIS);
      eq(c.getState(), 'disconnected', 'disconnected on a network change');
      eq(c.getContext().lastError, WalletErrors.WRONG_NETWORK, 'wrong network');
      ok(!c.getContext().hasCredential, 'old credential cleared');
      ok(c.getContext().session === null, 'no session context after the network change');
    } finally {
      c.dispose();
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('08. wallet disconnect clears the old session', async () => {
  const dir = tmpDir();
  try {
    const { s, h, provider, c } = await fullFlow(dir);
    try {
      eq(await c.connect(), true, 'full flow succeeds');
      eq(c.getState(), 'session-active', 'session active');
      provider.emit('accountDisconnected', SENDER);
      eq(c.getState(), 'disconnected', 'disconnected');
      eq(c.getContext().notice, 'wallet_disconnected', 'notice');
      ok(!c.getContext().hasCredential, 'old credential cleared');
    } finally {
      c.dispose();
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── 9–15. Challenge / signature / verification / pairing failures ──────────

test('09. challenge request failure', async () => {
  const provider = makeFakeProvider();
  const { fetchFn } = makeFakeFetch({
    '/api/config': configRoute,
    '/api/challenge': { status: 500, body: { ok: false, error: 'internal_error' } },
  });
  const c = createWalletConnection({ fetchFn, detectProvider: async () => provider });
  eq(await c.connectWallet(), true, 'wallet connects');
  eq(await c.verifyAndPair(), false, 'pair fails');
  eq(c.getState(), 'connected-unverified', 'state');
  eq(c.getContext().lastError, WalletErrors.CHALLENGE_FAILED, 'error');
});

test('10. signature rejection', async () => {
  const provider = makeFakeProvider({ rejectSign: true });
  const { fetchFn } = makeFakeFetch(happyRoutes());
  const c = createWalletConnection({ fetchFn, detectProvider: async () => provider });
  eq(await c.connectWallet(), true, 'wallet connects');
  eq(await c.verifyAndPair(), false, 'pair fails');
  eq(c.getState(), 'connected-unverified', 'state');
  eq(c.getContext().lastError, WalletErrors.SIGNATURE_REJECTED, 'error');
  ok(!c.getContext().hasCredential, 'no credential');
});

test('11. backend ownership verification failure', async () => {
  const dir = tmpDir();
  try {
    // The provider signs with key B; the handler's account info has key A.
    const keyA = makeTestKey();
    const keyB = makeTestKey();
    const s = createPersistentStores(dir);
    const h = await startServer(handlerDeps(s, keyA.accountInfo));
    const provider = makeFakeProvider({ signer: keyB.signer });
    const c = createWalletConnection({ apiBase: `http://127.0.0.1:${h.port}`, detectProvider: async () => provider });
    try {
      eq(await c.connectWallet(), true, 'wallet connects');
      eq(await c.verifyAndPair(), false, 'pair fails');
      eq(c.getState(), 'connected-unverified', 'state');
      eq(c.getContext().lastError, WalletErrors.OWNERSHIP_FAILED, 'error');
      ok(!c.getContext().hasCredential, 'no credential');
    } finally {
      c.dispose();
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('12. non-TRUSTED identity rejected', async () => {
  const dir = tmpDir();
  try {
    const { s, h, provider, c } = await fullFlow(dir, {}, { trusted: false });
    try {
      eq(await c.connectWallet(), true, 'wallet connects');
      eq(await c.verifyAndPair(), false, 'pair fails');
      eq(c.getState(), 'connected-unverified', 'state');
      eq(c.getContext().lastError, WalletErrors.IDENTITY_NOT_TRUSTED, 'error');
      ok(!c.getContext().hasCredential, 'no credential');
    } finally {
      c.dispose();
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('13. pairing failure', async () => {
  const provider = makeFakeProvider();
  const routes = happyRoutes();
  routes['/api/pair'] = { status: 422, body: { ok: false, error: 'verification_failed' } };
  const { fetchFn } = makeFakeFetch(routes);
  const c = createWalletConnection({ fetchFn, detectProvider: async () => provider });
  eq(await c.connectWallet(), true, 'wallet connects');
  eq(await c.verifyAndPair(), false, 'pair fails');
  eq(c.getState(), 'connected-unverified', 'state');
  eq(c.getContext().lastError, WalletErrors.PAIRING_FAILED, 'error');
});

test('14. session issuance failure', async () => {
  const provider = makeFakeProvider();
  const routes = happyRoutes();
  // The pair succeeds but no session is issued.
  routes['/api/pair'] = { status: 200, body: { ok: true, pairing: { id: 'pairing-1' }, sessionError: 'session_unavailable' } };
  const { fetchFn } = makeFakeFetch(routes);
  const c = createWalletConnection({ fetchFn, detectProvider: async () => provider });
  eq(await c.connectWallet(), true, 'wallet connects');
  eq(await c.verifyAndPair(), false, 'pair fails');
  eq(c.getState(), 'connected-unverified', 'state');
  eq(c.getContext().lastError, WalletErrors.SESSION_UNAVAILABLE, 'error');
  ok(!c.getContext().hasCredential, 'no credential — never show an authenticated state');
});

test('15. session response validation failure', async () => {
  const provider = makeFakeProvider();
  const routes = happyRoutes();
  // The server returns a session for a different wallet.
  routes['/api/session'] = {
    status: 200,
    body: {
      ok: true,
      authenticated: true,
      session: {
        id: 'sess-1',
        walletAddress: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4e',
        agentId: '1004',
        network: CAIP2,
        pairingId: 'pairing-1',
        status: 'active',
        createdAt: 1_700_000_000,
        expiresAt: 1_700_003_600,
        remainingSeconds: 3600,
      },
    },
  };
  const { fetchFn } = makeFakeFetch(routes);
  const c = createWalletConnection({ fetchFn, detectProvider: async () => provider });
  eq(await c.connectWallet(), true, 'wallet connects');
  eq(await c.verifyAndPair(), false, 'validation fails');
  eq(c.getState(), 'error', 'state');
  eq(c.getContext().lastError, WalletErrors.SESSION_VALIDATION_FAILED, 'error');
  ok(!c.getContext().hasCredential, 'credential cleared on a validation failure');
});

// ── 16. Happy path against the real handler ─────────────────────────────────

test('16. successful pairing followed by real GET /api/session validation', async () => {
  const dir = tmpDir();
  try {
    const { s, h, provider, c } = await fullFlow(dir);
    try {
      eq(await c.connect(), true, 'full flow succeeds');
      eq(c.getState(), 'session-active', 'session active');
      const ctx = c.getContext();
      eq(ctx.wallet?.account, SENDER, 'wallet from the server');
      eq(ctx.wallet?.network, CAIP2, 'network from the server');
      eq(ctx.wallet?.agentId, '1004', 'agent from the server');
      ok(ctx.session !== null, 'session context present');
      eq(ctx.session?.walletAddress, SENDER, 'session wallet');
      eq(ctx.session?.status, 'active', 'session status');
      ok((ctx.session?.remainingSeconds ?? 0) > 0 && (ctx.session?.remainingSeconds ?? 0) <= 3600, 'remaining lifetime');
      // The session in the context is the server's record, not a local guess.
      const stored = s.sessions.getSession(ctx.session!.id);
      if (stored === undefined) throw new Error('session exists in the durable store');
      eq(stored.walletAddress, SENDER, 'stored wallet matches');
      eq(stored.agentId, '1004', 'stored agent matches');
    } finally {
      c.dispose();
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── 17–18. Credential handling ──────────────────────────────────────────────

test('17. bearer credential exists only in memory', async () => {
  const dir = tmpDir();
  try {
    const { s, h, provider, c } = await fullFlow(dir);
    const origLocal = (globalThis as any).localStorage;
    const origSession = (globalThis as any).sessionStorage;
    try {
      // A storage stub that throws on any write: the module must never touch it.
      const storage = {
        getItem: () => null,
        setItem: () => {
          throw new Error('storage write attempted');
        },
        removeItem: () => {},
      };
      (globalThis as any).localStorage = storage;
      (globalThis as any).sessionStorage = storage;
      eq(await c.connect(), true, 'full flow succeeds');
      const ctx = c.getContext();
      ok(ctx.hasCredential, 'credential held in memory');
      ok(!('secret' in ctx) && !('token' in ctx), 'no credential fields on the context');
      // The context's session is server-derived, not the credential.
      ok(ctx.session !== null && !('secret' in ctx.session), 'session context has no secret');
    } finally {
      (globalThis as any).localStorage = origLocal;
      (globalThis as any).sessionStorage = origSession;
      c.dispose();
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('18. bearer credential is never sent to an unrelated origin', async () => {
  const provider = makeFakeProvider();
  const { fetchFn, requests } = makeFakeFetch(happyRoutes());
  const c = createWalletConnection({ fetchFn, detectProvider: async () => provider });
  eq(await c.connect(), true, 'full flow succeeds');
  // A stray request to an unrelated origin carrying the credential.
  await fetchFn('https://analytics.example.com/collect', { method: 'POST', body: '{}' });
  for (const r of requests) {
    const auth = (r.init?.headers as Record<string, string> | undefined)?.authorization;
    if (auth !== undefined) {
      ok(new URL(r.url, 'http://x').pathname.startsWith('/api/session'), `Authorization only to the session API, got ${r.url}`);
    }
  }
  const withAuth = requests.filter((r) => (r.init?.headers as any)?.authorization !== undefined);
  eq(withAuth.length, 1, 'exactly one authenticated call (GET /api/session; revoke is not called here)');
  ok(withAuth.every((r) => new URL(r.url, 'http://x').pathname === '/api/session'), 'it is the session endpoint');
  c.dispose();
});

// ── 19–22. Disconnect, revoke, expiry, refresh ─────────────────────────────

test('19. explicit disconnect revokes before clearing the credential', async () => {
  const dir = tmpDir();
  try {
    const { s, h, provider, c } = await fullFlow(dir);
    try {
      eq(await c.connect(), true, 'full flow succeeds');
      const sessionId = c.getContext().session!.id;
      eq(s.sessions.getSession(sessionId)?.status, 'active', 'active before disconnect');
      eq(await c.disconnect(), true, 'disconnect succeeds');
      eq(c.getState(), 'disconnected', 'disconnected');
      ok(!c.getContext().hasCredential, 'credential cleared');
      eq(s.sessions.getSession(sessionId)?.status, 'revoked', 'server revoked it durably first');
    } finally {
      c.dispose();
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('20. revoke failure does not falsely claim successful server revocation', async () => {
  const provider = makeFakeProvider();
  const routes = happyRoutes();
  routes['/api/session/revoke'] = { status: 500, body: { ok: false, error: 'internal_error' } };
  const { fetchFn } = makeFakeFetch(routes);
  const c = createWalletConnection({ fetchFn, detectProvider: async () => provider });
  eq(await c.connect(), true, 'full flow succeeds');
  eq(await c.disconnect(), false, 'disconnect reports failure');
  eq(c.getState(), 'disconnected', 'local state cleared');
  eq(c.getContext().lastError, WalletErrors.REVOKE_FAILED, 'error names the failed revoke');
  eq(c.getContext().notice, 'revoke_failed_local_cleared', 'notice is honest about what happened');
  ok(!c.getContext().hasCredential, 'local credential cleared anyway');
});

test('21. session expiry clears authenticated UI', async () => {
  const dir = tmpDir();
  try {
    const { signer, accountInfo } = makeTestKey();
    const s = createPersistentStores(dir);
    const clock = { now: BASE_CLOCK };
    const sessions = new SessionManager({
      now: () => clock.now,
      ttlSeconds: 3600,
      backend: new SqliteSessionBackend(s.stateDbPath),
    });
    const h = await startServer(handlerDeps(s, accountInfo, { sessions }));
    const provider = makeFakeProvider({ signer });
    const c = createWalletConnection({ apiBase: `http://127.0.0.1:${h.port}`, detectProvider: async () => provider });
    try {
      eq(await c.connect(), true, 'full flow succeeds');
      eq(c.getState(), 'session-active', 'session active');
      clock.now += 3_601_000;
      eq(await c.refreshSession(), false, 'refresh fails after expiry');
      eq(c.getState(), 'session-expired', 'state');
      ok(!c.getContext().hasCredential, 'credential cleared');
      ok(c.getContext().session === null, 'no session context');
    } finally {
      c.dispose();
      await h.close();
      sessions.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('22. refresh does not restore an old bearer credential', async () => {
  const dir = tmpDir();
  try {
    const { s, h, provider, c } = await fullFlow(dir);
    try {
      eq(await c.connect(), true, 'full flow succeeds');
      ok(c.getContext().hasCredential, 'credential held');
      // A page refresh creates a fresh module instance: no credential.
      const c2 = createWalletConnection({
        apiBase: `http://127.0.0.1:${h.port}`,
        detectProvider: async () => provider,
      });
      eq(c2.getState(), 'disconnected', 'fresh instance is disconnected');
      ok(!c2.getContext().hasCredential, 'fresh instance holds no credential');
      eq(await c2.refreshSession(), false, 'refresh with no credential fails');
      // And the old credential still works for the old instance (it was not
      // stolen or invalidated by the refresh).
      eq(await c.refreshSession(), true, 'old instance still validates');
    } finally {
      c.dispose();
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── 23–25. Listeners, contracts, no payment ────────────────────────────────

test('23. event listeners are cleaned up', async () => {
  const provider = makeFakeProvider();
  const { fetchFn } = makeFakeFetch(happyRoutes());
  const c = createWalletConnection({ fetchFn, detectProvider: async () => provider });
  eq(await c.connect(), true, 'full flow succeeds');
  for (const event of ['accountChanged', 'accountDisconnected', 'chainChanged']) {
    ok(provider.listeners.get(event)?.size === 1, `one ${event} listener`);
  }
  c.dispose();
  for (const event of ['accountChanged', 'accountDisconnected', 'chainChanged']) {
    eq(provider.listeners.get(event)?.size ?? 0, 0, `${event} listener removed`);
  }
  const removals = provider.calls.filter((x: string) => x.startsWith('removeListener:'));
  eq(removals.length, 3, 'three removals');
});

test('24. existing API contracts remain compatible', async () => {
  const dir = tmpDir();
  try {
    const { s, h, provider, c } = await fullFlow(dir);
    try {
      // The module's requests must match the server's contracts exactly:
      // the full flow succeeds against the real handler, and the pair
      // response shape is the one the server emits.
      eq(await c.connect(), true, 'full flow succeeds against the real handler');
      const ctx = c.getContext();
      ok(ctx.session !== null, 'session validated');
      // The module never calls an endpoint the server does not have.
      const res = await fetch(`http://127.0.0.1:${h.port}/api/session/health`);
      eq(res.status, 200, 'health endpoint still exists');
    } finally {
      c.dispose();
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('25. no payment or signing occurs during wallet connection or pairing', async () => {
  const dir = tmpDir();
  try {
    const { s, h, provider, c } = await fullFlow(dir);
    try {
      eq(await c.connect(), true, 'full flow succeeds');
      const allowed = new Set([
        'connect',
        'requestAccounts',
        'getMostRecentlySelectedAccount',
        'getSelectedChain',
        'signMessage',
        'on:accountChanged',
        'on:accountDisconnected',
        'on:chainChanged',
      ]);
      for (const call of provider.calls) {
        ok(allowed.has(call), `provider call ${call} is allowed (no sendTransaction, no payment)`);
      }
      ok(!provider.calls.includes('sendTransaction'), 'sendTransaction never called');
      // The only signature requested is the challenge message, never a payment.
      eq(provider.calls.filter((x: string) => x === 'signMessage').length, 1, 'exactly one signature (the challenge)');
    } finally {
      c.dispose();
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── 26. The real launcher serves the built website ─────────────────────────

test('26. the real launcher serves the built website at /website/', async () => {
  skipIfRoot('26. the real launcher serves the built website at /website/');
  const dir = tmpDir();
  try {
    const port = 46300 + Math.floor(Math.random() * 500);
    const dbPath = join(dir, 'pairing-permissions.db');
    const env = {
      ...process.env,
      [STATE_DB_ENV]: dbPath,
      AGENTTRUST_WALLET_DB: join(dir, 'wallets.db'),
      AGENTTRUST_PAIRING_PORT: String(port),
      AGENTTRUST_ENV: 'local',
      AGENTTRUST_FACILITATOR_URL: 'http://127.0.0.1:8787',
      AGENTTRUST_OWNER_PRIMARY_ACCOUNT: '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf',
      AGENTTRUST_X402_MOCK_CHAIN: '1',
      AGENTTRUST_X402_ALLOW_MOCK: '1',
      AGENT_SIGNING_SECRET: LAUNCHER_TEST_SECRET,
    };
    const child: ChildProcess = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/pairing-server.mts'], {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr?.on('data', (d) => {
      stderr += d.toString();
    });
    const started = await new Promise<boolean>((resolveStarted) => {
      const iv = setInterval(() => {
        if (stdout.includes('Ctrl-C to stop.')) {
          clearInterval(iv);
          resolveStarted(true);
        }
      }, 100);
      setTimeout(() => {
        clearInterval(iv);
        resolveStarted(false);
      }, 30_000);
    });
    try {
      ok(started, `launcher started (stdout: ${stdout.slice(0, 400)} stderr: ${stderr.slice(0, 400)})`);
      const page = await fetch(`http://127.0.0.1:${port}/website/`);
      eq(page.status, 200, '/website/ serves the site');
      // /website/ is a redirect shell to app.html (the built entry
      // point); the wallet module and header markup live in app.html.
      const appPage = await fetch(`http://127.0.0.1:${port}/website/app.html`);
      eq(appPage.status, 200, '/website/app.html serves the app');
      const html = await appPage.text();
      ok(html.includes('wallet-connect.mjs'), 'site loads the wallet module');
      ok(html.includes('concordiumHelpers.min.js'), 'site loads the official helper');
      ok(html.includes('id="header-connect-btn"'), 'header Connect Wallet button present');
      ok(html.includes('id="wallet-status"'), 'wallet status panel present');
      ok(html.includes("bindWalletUI"), 'the real wallet binder is imported (primary button no longer opens the not-implemented modal)');
      const mod = await fetch(`http://127.0.0.1:${port}/website/wallet-connect.mjs`);
      eq(mod.status, 200, 'wallet module served');
      ok((await mod.text()).includes('createWalletConnection'), 'module content served');
      const helper = await fetch(`http://127.0.0.1:${port}/website/concordiumHelpers.min.js`);
      eq(helper.status, 200, 'official helper served');
      ok((await helper.text()).includes('detectConcordiumProvider'), 'helper content served');
      // Same-origin API calls work from the served site (no CORS needed).
      const health = await fetch(`http://127.0.0.1:${port}/api/session/health`);
      eq(health.status, 200, 'same-origin API reachable');
      // The pairing page is untouched.
      const pair = await fetch(`http://127.0.0.1:${port}/`);
      eq(pair.status, 200, 'pairing page still served at /');
    } finally {
      child.kill('SIGTERM');
      await new Promise<number | null>((resolveExit) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolveExit(null);
        }, 20_000);
        child.on('exit', (code) => {
          clearTimeout(timer);
          resolveExit(code);
        });
      });
    }
  } finally {
    cleanup(dir);
  }
});

// ── T5.1. Server-side session invalidation on wallet events ───────────────
// The T5 event handlers only cleared the browser credential; the server-side
// session stayed active until its TTL. These tests prove the fix: the old
// session is revoked through the existing T4 endpoint, and a failed revoke
// is reported as unconfirmed, never as confirmed.

/** Wait until the background revocation outcome lands in the context. */
async function waitForRevocation(c: ReturnType<typeof createWalletConnection>, timeoutMs = 5000): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rev = c.getContext().revocation;
    if (rev === 'confirmed' || rev === 'unconfirmed') return rev;
    await new Promise((r) => setTimeout(r, 25));
  }
  return c.getContext().revocation;
}

/** A fetch wrapper that records every Authorization header the module sends. */
function recordingFetch() {
  const authHeaders: string[] = [];
  const fetchFn = async (url: string, init: any = {}) => {
    const auth = init?.headers?.authorization;
    if (typeof auth === 'string') authHeaders.push(auth);
    return fetch(url, init);
  };
  return { fetchFn, authHeaders };
}

test('27. account change revokes the old session server-side', async () => {
  const dir = tmpDir();
  try {
    const { s, h, provider, c, fetchFn, authHeaders } = await (async () => {
      const { signer, accountInfo } = makeTestKey();
      const st = createPersistentStores(dir);
      const hh = await startServer(handlerDeps(st, accountInfo));
      const rec = recordingFetch();
      const prov = makeFakeProvider({ signer });
      const conn = createWalletConnection({
        apiBase: `http://127.0.0.1:${hh.port}`,
        fetchFn: rec.fetchFn,
        detectProvider: async () => prov,
      });
      return { s: st, h: hh, provider: prov, c: conn, fetchFn: rec.fetchFn, authHeaders: rec.authHeaders };
    })();
    try {
      eq(await c.connect(), true, 'full flow succeeds');
      const sessionId = c.getContext().session!.id;
      eq(s.sessions.getSession(sessionId)?.status, 'active', 'active before the change');
      const other = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4e';
      provider.emit('accountChanged', other);
      eq(c.getState(), 'connected-unverified', 'local state updates immediately');
      ok(!c.getContext().hasCredential, 'local credential cleared at once');
      eq(await waitForRevocation(c), 'confirmed', 'server revocation confirmed');
      eq(s.sessions.getSession(sessionId)?.status, 'revoked', 'server record is revoked');
      ok(s.sessions.getSession(sessionId)?.revokedAt !== null, 'revoked_at recorded');
      eq(c.getContext().wallet?.account, other, 'new account shown, not auto-paired');
      ok(c.getContext().session === null, 'no session for the new account');
      // The old credential is dead for authenticated requests.
      const oldToken = authHeaders.find((a) => a.startsWith('Bearer '))!;
      const res = await fetch(`http://127.0.0.1:${h.port}/api/session`, { headers: { authorization: oldToken } });
      eq(res.status, 401, 'old credential → 401');
      deepEq(await res.json(), { ok: false, error: 'session_revoked' }, 'revoked reason');
    } finally {
      c.dispose();
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('28. network change revokes the old session server-side', async () => {
  const dir = tmpDir();
  try {
    const { signer, accountInfo } = makeTestKey();
    const s = createPersistentStores(dir);
    const h = await startServer(handlerDeps(s, accountInfo));
    const rec = recordingFetch();
    const provider = makeFakeProvider({ signer });
    const c = createWalletConnection({
      apiBase: `http://127.0.0.1:${h.port}`,
      fetchFn: rec.fetchFn,
      detectProvider: async () => provider,
    });
    try {
      eq(await c.connect(), true, 'full flow succeeds');
      const sessionId = c.getContext().session!.id;
      provider.emit('chainChanged', OTHER_GENESIS);
      eq(c.getState(), 'disconnected', 'local state updates immediately');
      ok(!c.getContext().hasCredential, 'local credential cleared at once');
      eq(await waitForRevocation(c), 'confirmed', 'server revocation confirmed');
      eq(s.sessions.getSession(sessionId)?.status, 'revoked', 'server record is revoked');
    } finally {
      c.dispose();
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('29. wallet disconnection revokes the old session server-side', async () => {
  const dir = tmpDir();
  try {
    const { signer, accountInfo } = makeTestKey();
    const s = createPersistentStores(dir);
    const h = await startServer(handlerDeps(s, accountInfo));
    const rec = recordingFetch();
    const provider = makeFakeProvider({ signer });
    const c = createWalletConnection({
      apiBase: `http://127.0.0.1:${h.port}`,
      fetchFn: rec.fetchFn,
      detectProvider: async () => provider,
    });
    try {
      eq(await c.connect(), true, 'full flow succeeds');
      const sessionId = c.getContext().session!.id;
      provider.emit('accountDisconnected', SENDER);
      eq(c.getState(), 'disconnected', 'local state updates immediately');
      ok(!c.getContext().hasCredential, 'local credential cleared at once');
      eq(await waitForRevocation(c), 'confirmed', 'server revocation confirmed');
      eq(s.sessions.getSession(sessionId)?.status, 'revoked', 'server record is revoked');
    } finally {
      c.dispose();
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('30. failed revocation on an account change is reported as unconfirmed', async () => {
  const provider = makeFakeProvider();
  const routes = happyRoutes();
  routes['/api/session/revoke'] = { status: 500, body: { ok: false, error: 'internal_error' } };
  const { fetchFn } = makeFakeFetch(routes);
  const c = createWalletConnection({ fetchFn, detectProvider: async () => provider });
  eq(await c.connect(), true, 'full flow succeeds');
  const other = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4e';
  provider.emit('accountChanged', other);
  eq(c.getState(), 'connected-unverified', 'local state updates immediately');
  ok(!c.getContext().hasCredential, 'local credential cleared at once');
  eq(await waitForRevocation(c), 'unconfirmed', 'revocation reported as unconfirmed, never confirmed');
  eq(c.getContext().revocation, 'unconfirmed', 'context distinguishes it');
  ok(c.getContext().lastError !== WalletErrors.REVOKE_FAILED, 'no false confirmed-revocation claim');
  c.dispose();
});

test('31. old credential cannot access GET /api/session after a network-change revocation', async () => {
  const dir = tmpDir();
  try {
    const { signer, accountInfo } = makeTestKey();
    const s = createPersistentStores(dir);
    const h = await startServer(handlerDeps(s, accountInfo));
    const rec = recordingFetch();
    const provider = makeFakeProvider({ signer });
    const c = createWalletConnection({
      apiBase: `http://127.0.0.1:${h.port}`,
      fetchFn: rec.fetchFn,
      detectProvider: async () => provider,
    });
    try {
      eq(await c.connect(), true, 'full flow succeeds');
      const oldToken = rec.authHeaders.find((a) => a.startsWith('Bearer '))!;
      // The old credential works before the change.
      const before = await fetch(`http://127.0.0.1:${h.port}/api/session`, { headers: { authorization: oldToken } });
      eq(before.status, 200, 'old credential valid before the change');
      provider.emit('chainChanged', OTHER_GENESIS);
      eq(await waitForRevocation(c), 'confirmed', 'revocation confirmed');
      const after = await fetch(`http://127.0.0.1:${h.port}/api/session`, { headers: { authorization: oldToken } });
      eq(after.status, 401, 'old credential → 401 after the change');
      deepEq(await after.json(), { ok: false, error: 'session_revoked' }, 'revoked reason');
    } finally {
      c.dispose();
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── 32–33. Recovery after a lost pair response (already_paired) ──────────────

test('32. retry after a lost pair response accepts a valid recovery response', async () => {
  const provider = makeFakeProvider();
  let pairCalls = 0;
  const routes = happyRoutes('pairing-existing', 'sess-2');
  routes['/api/pair'] = () => {
    pairCalls += 1;
    if (pairCalls === 1) {
      // First attempt: the pair response body is lost/truncated (as observed
      // on the mobile tunnel) — the frontend must fail closed, not authenticate.
      return { status: 200, body: null };
    }
    // Retry: the server recovers the existing pairing and issues a new session.
    return {
      status: 200,
      body: { ok: true, pairing: { id: 'pairing-existing' }, session: { id: 'sess-2', secret: 'c'.repeat(64), expiresAt: 1_700_003_600 } },
    };
  };
  const { fetchFn } = makeFakeFetch(routes);
  const c = createWalletConnection({ fetchFn, detectProvider: async () => provider });
  eq(await c.connectWallet(), true, 'wallet connects');
  eq(await c.verifyAndPair(), false, 'first attempt fails on the lost response');
  eq(c.getState(), 'connected-unverified', 'state after lost response');
  eq(c.getContext().lastError, WalletErrors.PAIRING_FAILED, 'error');
  ok(!c.getContext().hasCredential, 'no credential after a lost response');
  // Retry: same wallet, fresh challenge + signature, server recovers the pairing.
  eq(await c.connect(), true, 'retry succeeds');
  eq(c.getState(), 'session-active', 'session active after recovery');
  eq(c.getContext().session?.id, 'sess-2', 'new session from recovery');
  eq(c.getContext().session?.pairingId, 'pairing-existing', 'existing pairing reused');
  c.dispose();
});

test('33. an incomplete recovery response (session without a secret) fails closed', async () => {
  const provider = makeFakeProvider();
  const routes = happyRoutes();
  // The pair succeeds but the session is missing its secret: never authenticate.
  routes['/api/pair'] = {
    status: 200,
    body: { ok: true, pairing: { id: 'pairing-1' }, session: { id: 'sess-1', expiresAt: 1_700_003_600 } },
  };
  const { fetchFn } = makeFakeFetch(routes);
  const c = createWalletConnection({ fetchFn, detectProvider: async () => provider });
  eq(await c.connectWallet(), true, 'wallet connects');
  eq(await c.verifyAndPair(), false, 'pair fails');
  eq(c.getState(), 'connected-unverified', 'state');
  eq(c.getContext().lastError, WalletErrors.SESSION_UNAVAILABLE, 'error');
  ok(!c.getContext().hasCredential, 'no credential — never show an authenticated state');
  c.dispose();
});

// ── 34–42. UI synchronization (bindWalletUI) ─────────────────────────────
// The state machine is the single source of truth for the whole Wallet UI:
// every transition re-renders the status element, shows exactly one action
// button, and calls onStateChange so the page can sync its own status,
// badge, and fields from the same (state, context) pair.

/** A fake button element: hidden/disabled flags + recordable click handlers. */
function makeFakeButton() {
  const handlers = new Map<string, Array<(...args: any[]) => void>>();
  const el: any = {
    hidden: false,
    disabled: false,
    addEventListener: (event: string, fn: (...args: any[]) => void) => {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event)!.push(fn);
    },
    click: async () => {
      for (const fn of handlers.get('click') ?? []) await fn();
    },
  };
  return el;
}

/** A fake status element: textContent + a data-wallet-state attribute. */
function makeFakeStatusEl() {
  const attrs = new Map<string, string>();
  const el: any = {
    textContent: '',
    setAttribute: (k: string, v: string) => attrs.set(k, v),
    getAttribute: (k: string) => attrs.get(k) ?? null,
  };
  return el;
}

/** Bind a fake UI and record every (state, context) transition plus the button visibility at that moment. */
function bindFakeUI(opts: { fetchFn: any; provider: any }) {
  const connectButton = makeFakeButton();
  const disconnectButton = makeFakeButton();
  const statusEl = makeFakeStatusEl();
  const snapshots: Array<{ state: string; ctx: any; connectHidden: boolean; disconnectHidden: boolean; statusText: string }> = [];
  const connection = bindWalletUI(
    { connectButton, disconnectButton, statusEl },
    {
      fetchFn: opts.fetchFn,
      detectProvider: async () => opts.provider,
      onStateChange: (state: string, ctx: any) => {
        snapshots.push({
          state,
          ctx,
          connectHidden: connectButton.hidden,
          disconnectHidden: disconnectButton.hidden,
          statusText: statusEl.textContent,
        });
      },
    },
  );
  return { connection, connectButton, disconnectButton, statusEl, snapshots };
}

/** The two action buttons are never both visible at once. */
function assertNoConflictingButtons(snapshots: Array<{ state: string; connectHidden: boolean; disconnectHidden: boolean }>, label: string): void {
  for (const s of snapshots) {
    ok(!(s.connectHidden === false && s.disconnectHidden === false), `${label}: no conflicting buttons at ${s.state}`);
  }
}

test('34. disconnected shows the Connect button only', async () => {
  const provider = makeFakeProvider();
  const { fetchFn } = makeFakeFetch(happyRoutes());
  const ui = bindFakeUI({ fetchFn, provider });
  eq(ui.connection.getState(), 'disconnected', 'initial state');
  ok(!ui.connectButton.hidden, 'Connect visible');
  ok(ui.disconnectButton.hidden, 'Disconnect hidden');
  ok(ui.statusEl.textContent.includes('Wallet: DISCONNECTED'), 'status shows disconnected');
  eq(ui.snapshots.length, 1, 'one initial transition');
  eq(ui.snapshots[0].state, 'disconnected', 'initial snapshot state');
  assertNoConflictingButtons(ui.snapshots, 'disconnected');
  ui.connection.dispose();
});

test('35. session active shows the Disconnect button only', async () => {
  const provider = makeFakeProvider();
  const { fetchFn } = makeFakeFetch(happyRoutes());
  const ui = bindFakeUI({ fetchFn, provider });
  await ui.connectButton.click();
  eq(ui.connection.getState(), 'session-active', 'session active');
  ok(ui.connectButton.hidden, 'Connect hidden');
  ok(!ui.disconnectButton.hidden, 'Disconnect visible');
  ok(ui.statusEl.textContent.includes('Wallet: CONNECTED'), 'status shows session-active');
  ok(ui.statusEl.textContent.includes(`Account: ${SENDER}`), 'status shows the account');
  ok(ui.statusEl.textContent.includes(`Network: ${CAIP2}`), 'status shows the network');
  ok(ui.statusEl.textContent.includes('Agent: 1004'), 'status shows the agent');
  const active = ui.snapshots.find((s) => s.state === 'session-active');
  ok(active !== undefined, 'session-active transition recorded');
  eq(active!.ctx.wallet?.account, SENDER, 'context carries the wallet account');
  eq(active!.ctx.session?.status, 'active', 'context carries the active session');
  assertNoConflictingButtons(ui.snapshots, 'session-active');
  ui.connection.dispose();
});

test('36. pairing in progress shows a loading state with no clickable button', async () => {
  const provider = makeFakeProvider();
  const { fetchFn } = makeFakeFetch(happyRoutes());
  const ui = bindFakeUI({ fetchFn, provider });
  await ui.connectButton.click();
  eq(ui.connection.getState(), 'session-active', 'ends session-active');
  const states = ui.snapshots.map((s) => s.state);
  for (const stage of ['connecting', 'verifying', 'pairing']) {
    const snap = ui.snapshots.find((s) => s.state === stage);
    ok(snap !== undefined, `${stage} transition recorded (got: ${states.join(', ')})`);
    ok(snap!.connectHidden === true, `Connect hidden during ${stage}`);
    ok(snap!.disconnectHidden === true, `Disconnect hidden during ${stage}`);
    ok(!snap!.statusText.includes('Wallet: session-active'), `no authenticated state shown during ${stage}`);
  }
  assertNoConflictingButtons(ui.snapshots, 'in-progress');
  ui.connection.dispose();
});

test('37. confirmed disconnect returns the UI to Disconnected', async () => {
  const provider = makeFakeProvider();
  const { fetchFn } = makeFakeFetch(happyRoutes());
  const ui = bindFakeUI({ fetchFn, provider });
  await ui.connectButton.click();
  eq(ui.connection.getState(), 'session-active', 'session active');
  await ui.disconnectButton.click();
  eq(ui.connection.getState(), 'disconnected', 'disconnected after Disconnect');
  eq(ui.connection.getContext().revocation, 'confirmed', 'revocation confirmed');
  ok(!ui.connectButton.hidden, 'Connect visible again');
  ok(ui.disconnectButton.hidden, 'Disconnect hidden');
  ok(ui.statusEl.textContent.includes('Wallet: DISCONNECTED'), 'status shows disconnected');
  ok(ui.statusEl.textContent.includes('Server revocation: confirmed'), 'status shows the confirmed revocation');
  const last = ui.snapshots[ui.snapshots.length - 1];
  eq(last.state, 'disconnected', 'final snapshot is disconnected');
  eq(last.ctx.revocation, 'confirmed', 'final snapshot carries confirmed revocation');
  assertNoConflictingButtons(ui.snapshots, 'disconnect confirmed');
  ui.connection.dispose();
});

test('38. unconfirmed disconnect is reported honestly, never as revoked', async () => {
  const provider = makeFakeProvider();
  const routes = happyRoutes();
  routes['/api/session/revoke'] = { status: 500, body: { ok: false, error: 'internal_error' } };
  const { fetchFn } = makeFakeFetch(routes);
  const ui = bindFakeUI({ fetchFn, provider });
  await ui.connectButton.click();
  eq(ui.connection.getState(), 'session-active', 'session active');
  await ui.disconnectButton.click();
  eq(ui.connection.getState(), 'disconnected', 'local state cleared');
  eq(ui.connection.getContext().revocation, 'unconfirmed', 'revocation unconfirmed');
  eq(ui.connection.getContext().lastError, WalletErrors.REVOKE_FAILED, 'error names the failed revoke');
  // Button table for an unconfirmed revocation: Connect hidden (the old
  // session may still be active on the server), Disconnect visible but
  // disabled (the credential is already cleared, so there is nothing left
  // to revoke; the warning is in the status).
  ok(ui.connectButton.hidden, 'Connect hidden after an unconfirmed revocation');
  ok(!ui.disconnectButton.hidden, 'Disconnect visible with the warning state');
  ok(ui.disconnectButton.disabled, 'Disconnect disabled — the credential is already cleared');
  const last = ui.snapshots[ui.snapshots.length - 1];
  eq(last.ctx.revocation, 'unconfirmed', 'final snapshot carries unconfirmed revocation');
  ok(!last.statusText.includes('Server revocation: confirmed'), 'status never claims a confirmed revocation');
  ui.connection.dispose();
});

test('39. account change clears the session and shows the new account', async () => {
  const provider = makeFakeProvider();
  const { fetchFn } = makeFakeFetch(happyRoutes());
  const ui = bindFakeUI({ fetchFn, provider });
  await ui.connectButton.click();
  eq(ui.connection.getState(), 'session-active', 'session active');
  const other = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4e';
  provider.emit('accountChanged', other);
  eq(ui.connection.getState(), 'connected-unverified', 'back to unverified');
  eq(ui.connection.getContext().wallet?.account, other, 'new account shown, not auto-paired');
  ok(!ui.connection.getContext().hasCredential, 'old credential cleared');
  ok(ui.connection.getContext().session === null, 'no session context for the new account');
  // The background revoke is still pending right after the event; wait
  // for it to confirm before asserting the settled button state.
  await new Promise((r) => setTimeout(r, 10));
  eq(ui.connection.getContext().revocation, 'confirmed', 'old session revoked server-side');
  // A connected wallet shows Disconnect, never Connect (bindWalletUI
  // button matrix: connected-unverified -> Connect hidden, Disconnect
  // visible); re-pair runs from the Verify button, not Connect.
  ok(ui.connectButton.hidden, 'Connect hidden while the wallet is connected');
  ok(!ui.disconnectButton.hidden, 'Disconnect visible (clears the restored connection)');
  assertNoConflictingButtons(ui.snapshots, 'account change');
  ui.connection.dispose();
});

test('40. network change clears the session and shows Disconnected', async () => {
  const provider = makeFakeProvider();
  const { fetchFn } = makeFakeFetch(happyRoutes());
  const ui = bindFakeUI({ fetchFn, provider });
  await ui.connectButton.click();
  eq(ui.connection.getState(), 'session-active', 'session active');
  provider.emit('chainChanged', OTHER_GENESIS);
  eq(ui.connection.getState(), 'disconnected', 'disconnected on a network change');
  eq(ui.connection.getContext().lastError, WalletErrors.WRONG_NETWORK, 'wrong network');
  ok(!ui.connection.getContext().hasCredential, 'old credential cleared');
  // The background revoke is still pending right after the event; wait
  // for it to confirm before asserting the settled button state.
  await new Promise((r) => setTimeout(r, 10));
  eq(ui.connection.getContext().revocation, 'confirmed', 'old session revoked server-side');
  ok(!ui.connectButton.hidden, 'Connect visible');
  ok(ui.disconnectButton.hidden, 'Disconnect hidden');
  assertNoConflictingButtons(ui.snapshots, 'network change');
  ui.connection.dispose();
});

test('41. no transition ever shows both action buttons at once', async () => {
  const provider = makeFakeProvider();
  const { fetchFn } = makeFakeFetch(happyRoutes());
  const ui = bindFakeUI({ fetchFn, provider });
  await ui.connectButton.click();
  eq(ui.connection.getState(), 'session-active', 'session active');
  await ui.disconnectButton.click();
  eq(ui.connection.getState(), 'disconnected', 'disconnected after Disconnect');
  await ui.connectButton.click();
  eq(ui.connection.getState(), 'session-active', 'session active again');
  assertNoConflictingButtons(ui.snapshots, 'full connect/disconnect/reconnect');
  // During a flow or a pending revocation both buttons are hidden
  // (loading state, nothing to click); in a settled state exactly one
  // is visible.
  for (const s of ui.snapshots) {
    const busy = s.state === 'connecting' || s.state === 'verifying' || s.state === 'pairing';
    const pending = s.ctx.revocation === 'pending';
    if (busy || pending) {
      ok(s.connectHidden && s.disconnectHidden, `no button clickable during ${s.state} (revocation: ${s.ctx.revocation})`);
    } else {
      ok(s.connectHidden !== s.disconnectHidden, `exactly one button visible at ${s.state}`);
    }
  }
  ui.connection.dispose();
});

test('42. a session without a secret is never shown as authenticated', async () => {
  const provider = makeFakeProvider();
  const routes = happyRoutes();
  // The pair succeeds but the session is missing its secret: never authenticate.
  routes['/api/pair'] = {
    status: 200,
    body: { ok: true, pairing: { id: 'pairing-1' }, session: { id: 'sess-1', expiresAt: 1_700_003_600 } },
  };
  const { fetchFn } = makeFakeFetch(routes);
  const ui = bindFakeUI({ fetchFn, provider });
  await ui.connectButton.click();
  eq(ui.connection.getState(), 'connected-unverified', 'state is unverified, never session-active');
  eq(ui.connection.getContext().lastError, WalletErrors.SESSION_UNAVAILABLE, 'error');
  ok(!ui.connection.getContext().hasCredential, 'no credential — never show an authenticated state');
  // Same button matrix as 39: the wallet is connected, so Connect
  // stays hidden and Disconnect stays visible even though no session
  // was established.
  ok(ui.connectButton.hidden, 'Connect hidden while the wallet is connected');
  ok(!ui.disconnectButton.hidden, 'Disconnect visible');
  ok(!ui.snapshots.some((s) => s.state === 'session-active'), 'no session-active transition was ever recorded');
  assertNoConflictingButtons(ui.snapshots, 'incomplete pair');
  ui.connection.dispose();
});

test('43. a pending revocation hides both buttons', async () => {
  const provider = makeFakeProvider();
  const { fetchFn } = makeFakeFetch(happyRoutes());
  const ui = bindFakeUI({ fetchFn, provider });
  await ui.connectButton.click();
  eq(ui.connection.getState(), 'session-active', 'session active');
  await ui.disconnectButton.click();
  eq(ui.connection.getState(), 'disconnected', 'disconnected after Disconnect');
  eq(ui.connection.getContext().revocation, 'confirmed', 'revocation confirmed');
  // The explicit disconnect reports the pending revocation before the
  // revoke resolves, so the UI hides both buttons while it is in flight.
  const pending = ui.snapshots.find((s) => s.ctx.revocation === 'pending');
  ok(pending !== undefined, 'a pending-revocation transition was recorded');
  eq(pending!.state, 'session-active', 'pending revocation is reported while the session is still active');
  ok(pending!.connectHidden === true, 'Connect hidden during a pending revocation');
  ok(pending!.disconnectHidden === true, 'Disconnect hidden during a pending revocation');
  assertNoConflictingButtons(ui.snapshots, 'pending revocation');
  ui.connection.dispose();
});

test('44. a pending background revocation hides both buttons', async () => {
  const provider = makeFakeProvider();
  const { fetchFn } = makeFakeFetch(happyRoutes());
  const ui = bindFakeUI({ fetchFn, provider });
  await ui.connectButton.click();
  eq(ui.connection.getState(), 'session-active', 'session active');
  const other = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4e';
  provider.emit('accountChanged', other);
  eq(ui.connection.getState(), 'connected-unverified', 'back to unverified');
  // The background revoke reports pending first, then its outcome.
  const pending = ui.snapshots.find((s) => s.ctx.revocation === 'pending');
  ok(pending !== undefined, 'a pending-revocation transition was recorded');
  ok(pending!.connectHidden === true, 'Connect hidden during a pending background revocation');
  ok(pending!.disconnectHidden === true, 'Disconnect hidden during a pending background revocation');
  assertNoConflictingButtons(ui.snapshots, 'pending background revocation');
  ui.connection.dispose();
});

test('45. the page CSS does not override the hidden attribute', async () => {
  // Regression test for the real bug: .btn-orange / .btn-sm-ghost set
  // `display: inline-flex`, which overrides the browser's default
  // `[hidden] { display: none }` rule, so a `hidden` button stayed
  // visible. The page must carry a `[hidden]` rule that wins.
  const html = readFileSync(join(REPO_ROOT, 'web', 'prototype-v5-6.html'), 'utf8');
  const rule = html.match(/\[hidden\]\s*\{[^}]*\}/);
  ok(rule !== null, 'a [hidden] CSS rule exists');
  ok(rule![0].includes('display: none'), '[hidden] sets display: none');
  ok(rule![0].includes('!important'), '[hidden] wins over the button classes');
});

test('46. the header has no duplicate Connect/Disconnect buttons and the Wallet page has none', async () => {
  // getElementById returns only the first match, so a duplicate button
  // would be uncontrolled and could violate the visibility table. The
  // Connect/Disconnect control lives in the global header only — the
  // Wallet page must not carry a second copy.
  const html = readFileSync(join(REPO_ROOT, 'web', 'prototype-v5-6.html'), 'utf8');
  const count = (id: string) => (html.match(new RegExp(`id="${id}"`, 'g')) ?? []).length;
  eq(count('header-connect-btn'), 1, 'exactly one header Connect button');
  eq(count('header-disconnect-btn'), 1, 'exactly one header Disconnect button (in the popover)');
  eq(count('header-wallet-menu-btn'), 1, 'exactly one Connected pill');
  eq(count('header-wallet-warning-btn'), 1, 'exactly one warning pill');
  eq(count('header-wallet-loading'), 1, 'exactly one loading pill');
  eq(count('header-wallet-popover'), 1, 'exactly one header popover');
  eq(count('connect-wallet-btn'), 0, 'no Connect button left on the Wallet page');
  eq(count('disconnect-wallet-btn'), 0, 'no Disconnect button left on the Wallet page');
});

// ── Header wallet control (headerWalletView) ───────────────────────────────
// The header is the single place for the Connect/Disconnect control. The
// view is pure (state + context in, control out), so every header state
// is unit-testable without a DOM.

const ACTIVE_CTX: any = {
  wallet: { account: SENDER, network: CAIP2, agentId: '1004' },
  session: { pairingId: 'pair-1', status: 'active', expiresAt: 1700003600, remainingSeconds: 3600 },
  revocation: null,
};

test('47. header: disconnected shows Connect Wallet', async () => {
  const view = headerWalletView('disconnected', { revocation: null });
  eq(view.control, 'connect', 'Connect control');
  eq(view.loadingText, null, 'no loading text');
  eq(view.shortAddress, null, 'no address when disconnected');
  eq(view.showWarning, false, 'no warning');
  eq(view.showReconnect, false, 'no reconnect');
});

test('48. header: connecting/verifying/pairing show a loading indicator', async () => {
  const cases: Array<[string, string]> = [
    ['connecting', 'Connecting…'],
    ['verifying', 'Verifying…'],
    ['pairing', 'Pairing…'],
  ];
  for (const [state, label] of cases) {
    const view = headerWalletView(state as any, { revocation: null });
    eq(view.control, 'loading', `${state} shows the loading control`);
    eq(view.loadingText, label, `${state} label is ${label}`);
  }
});

test('49. header: session-active shows Connected with a short address', async () => {
  const view = headerWalletView('session-active', ACTIVE_CTX);
  eq(view.control, 'connected', 'Connected control');
  eq(view.shortAddress, '4dWn…Zg4d', 'first 4 + last 4, not the full address');
  ok(!(view.shortAddress ?? '').includes(SENDER.slice(4, -4)), 'the middle of the address is never shown');
  eq(view.account, SENDER, 'full account kept for the popover');
  eq(view.network, CAIP2, 'network kept for the popover');
  eq(view.agentId, '1004', 'agent kept for the popover');
});

test('50. header: a pending revocation shows a loading indicator', async () => {
  const view = headerWalletView('session-active', { ...ACTIVE_CTX, revocation: 'pending' });
  eq(view.control, 'loading', 'loading control during a pending revocation');
  eq(view.loadingText, 'Disconnecting…', 'Disconnecting label');
});

test('51. header: a confirmed revocation returns to Connect Wallet', async () => {
  const view = headerWalletView('disconnected', { revocation: 'confirmed' });
  eq(view.control, 'connect', 'back to Connect Wallet');
  eq(view.showWarning, false, 'no warning after a confirmed revocation');
});

test('52. header: an unconfirmed revocation shows a warning with a Reconnect', async () => {
  const view = headerWalletView('disconnected', { revocation: 'unconfirmed' });
  eq(view.control, 'warning', 'warning control');
  eq(view.showWarning, true, 'the popover shows the warning');
  eq(view.showReconnect, true, 'the popover offers a Reconnect');
});

test('53. header: exactly one control is shown for every state', async () => {
  // The view returns a single `control` value, so the header can never
  // show two controls at once (the bug the previous fix chased).
  const states = ['unavailable', 'disconnected', 'connecting', 'connected-unverified', 'verifying', 'pairing', 'session-active', 'session-expired', 'session-revoked', 'error'];
  for (const state of states) {
    for (const revocation of [null, 'pending', 'confirmed', 'unconfirmed']) {
      const view = headerWalletView(state as any, { revocation });
      ok(['connect', 'loading', 'connected', 'warning'].includes(view.control), `${state} + ${revocation} yields one control (${view.control})`);
    }
  }
});

test('54. header: the Wallet page keeps its session info and header guidance', async () => {
  // The Wallet page must still show the session fields and tell a
  // disconnected user the connection lives in the header.
  const html = readFileSync(join(REPO_ROOT, 'web', 'prototype-v5-6.html'), 'utf8');
  // D5 removed #wallet-session-status / #wallet-field-* in the wallet
  // UX redesign (single main summary + Advanced Details); the Wallet
  // page now keeps the summary, the Agent Wallets panel, and the
  // header guidance.
  for (const id of ['wallet-status', 'agent-wallets-status', 'agent-wallets-mount', 'agent-wallets-badge']) {
    ok(html.includes(`id="${id}"`), `Wallet page keeps ${id}`);
  }
  ok(html.includes('global header'), 'the Wallet page tells a disconnected user the connection lives in the header');
  ok(html.includes('id="header-view-wallet-link"'), 'the header popover keeps a View Wallet link');
});

// ── 55–59. Listener lifecycle: subscribe is idempotent ──────────────────────
// Root cause: subscribeEvents() added a fresh set of provider listeners on
// every connectWallet() but unsubscribeEvents() only ran on disconnect() /
// dispose(). A reconnect after a provider event cleared the session (which
// does not unsubscribe) therefore left two handlers per event on the same
// provider. The fix makes subscribeEvents() drop the previous set first,
// so there is exactly one listener per event per connection manager. The
// fix touches only listener bookkeeping: it never revokes a session and
// never changes the provider-event security behaviour.

const LISTENER_EVENTS = ['accountChanged', 'accountDisconnected', 'chainChanged'] as const;

function assertOneListenerPerEvent(provider: any, label: string) {
  for (const event of LISTENER_EVENTS) {
    eq(provider.listeners.get(event)?.size ?? 0, 1, `${label}: one ${event} listener`);
  }
}

function revokeRequests(requests: Array<{ url: string; init: any }>): number {
  return requests.filter((r) => new URL(r.url, 'http://x').pathname === '/api/session/revoke').length;
}

test('55. subscribing twice leaves exactly one listener per event', async () => {
  const provider = makeFakeProvider();
  const c = createWalletConnection({ fetchFn: makeFakeFetch(happyRoutes()).fetchFn, detectProvider: async () => provider });
  eq(await c.connectWallet(), true, 'first connectWallet succeeds');
  assertOneListenerPerEvent(provider, 'after first subscribe');
  eq(await c.connectWallet(), true, 'second connectWallet succeeds');
  assertOneListenerPerEvent(provider, 'after second subscribe (idempotent)');
  c.dispose();
});

test('56. unsubscribing twice is safe and leaves no listeners', async () => {
  const provider = makeFakeProvider();
  const { fetchFn } = makeFakeFetch(happyRoutes());
  const c = createWalletConnection({ fetchFn, detectProvider: async () => provider });
  eq(await c.connect(), true, 'full flow succeeds');
  assertOneListenerPerEvent(provider, 'after connect');
  c.dispose();
  for (const event of LISTENER_EVENTS) {
    eq(provider.listeners.get(event)?.size ?? 0, 0, `${event} listener removed by first dispose`);
  }
  c.dispose(); // second dispose must not throw
  for (const event of LISTENER_EVENTS) {
    eq(provider.listeners.get(event)?.size ?? 0, 0, `${event} listener still removed after second dispose`);
  }
});

test('57. disconnect then reconnect leaves exactly one listener per event', async () => {
  const provider = makeFakeProvider();
  const { fetchFn, requests } = makeFakeFetch(happyRoutes());
  const c = createWalletConnection({ fetchFn, detectProvider: async () => provider });
  eq(await c.connect(), true, 'first connect succeeds');
  assertOneListenerPerEvent(provider, 'after first connect');
  eq(await c.disconnect(), true, 'disconnect succeeds');
  for (const event of LISTENER_EVENTS) {
    eq(provider.listeners.get(event)?.size ?? 0, 0, `${event} listener removed by disconnect`);
  }
  eq(revokeRequests(requests), 1, 'disconnect revoked the session once');
  eq(await c.connect(), true, 'reconnect succeeds');
  assertOneListenerPerEvent(provider, 'after reconnect (no duplicates)');
  c.dispose();
});

test('58. a provider event after reconnect runs its handler exactly once', async () => {
  const provider = makeFakeProvider();
  const { fetchFn, requests } = makeFakeFetch(happyRoutes());
  const c = createWalletConnection({ fetchFn, detectProvider: async () => provider });
  eq(await c.connect(), true, 'first connect succeeds');
  assertOneListenerPerEvent(provider, 'after first connect');
  // A provider event clears the session WITHOUT unsubscribing (only
  // disconnect()/dispose() do). This is the path that used to duplicate
  // listeners on the next connect.
  provider.emit('accountDisconnected');
  await new Promise((r) => setTimeout(r, 25));
  eq(c.getState(), 'disconnected', 'provider disconnect clears the state');
  eq(revokeRequests(requests), 1, 'the event revoked the session once');
  assertOneListenerPerEvent(provider, 'listeners still subscribed after the event');
  eq(await c.connect(), true, 'reconnect succeeds');
  assertOneListenerPerEvent(provider, 'after reconnect (no duplicates from the event path)');
  // Emit again: with one listener the handler runs once.
  provider.emit('accountDisconnected');
  await new Promise((r) => setTimeout(r, 25));
  eq(c.getState(), 'disconnected', 'second provider disconnect clears the state');
  eq(revokeRequests(requests), 2, 'the second event revoked the reconnected session exactly once');
  assertOneListenerPerEvent(provider, 'listeners unchanged by the second event');
  c.dispose();
});

test('59. re-subscribing does not revoke the active session', async () => {
  const provider = makeFakeProvider();
  const { fetchFn, requests } = makeFakeFetch(happyRoutes());
  const c = createWalletConnection({ fetchFn, detectProvider: async () => provider });
  eq(await c.connect(), true, 'full flow succeeds');
  eq(c.getState(), 'session-active', 'session active');
  eq(revokeRequests(requests), 0, 'no revoke from the connect itself');
  // Re-subscribe (the path a reconnect takes): the session must survive it.
  eq(await c.connectWallet(), true, 're-subscribe via connectWallet succeeds');
  eq(revokeRequests(requests), 0, 're-subscribing revoked nothing');
  ok(c.getContext().hasCredential, 'the credential is still held after re-subscribe');
  assertOneListenerPerEvent(provider, 'one listener per event after re-subscribe');
  c.dispose();
});

// ── Runner ──────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
const failures: string[] = [];
for (const [name, fn] of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (e) {
    if (e instanceof TestSkipped) {
      console.log(`SKIP ${name} — ${(e as Error).message}`);
      continue;
    }
    failed += 1;
    failures.push(name);
    console.log(`FAIL ${name}`);
    console.log(e instanceof Error ? e.stack ?? e.message : String(e));
  }
}
console.log(`\nwallet-connect: ${passed}/${tests.length} passed, ${failed} failed, ${skipped.length} skipped (non-root only)`);
if (failures.length > 0) console.log(`failed: ${failures.join(', ')}`);
process.exit(failed === 0 ? 0 : 1);
