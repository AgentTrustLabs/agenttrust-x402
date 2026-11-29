/**
 * Wallet connection persistence + connect-flow tests (Phase 1 fix).
 *
 * UNIT/MOCK ONLY: a fake Concordium Browser Wallet provider (same method
 * surface the real extension exposes: connect / requestAccounts /
 * getMostRecentlySelectedAccount / getSelectedChain / signMessage plus
 * accountChanged / accountDisconnected / chainChanged events), a fake
 * pairing-API fetch, and fake DOM elements for bindWalletUI. No browser,
 * no real wallet, no network, no transaction, no signature by a real key.
 *
 * What this proves: the state machine restores a still-connected wallet
 * on load without prompting or re-pairing, guards re-entrant connects,
 * bounds every provider/API call with a timeout, and never shows a
 * connected state before the handshake succeeds. What it does NOT prove:
 * the physical extension behaviour (whether requestAccounts() on load
 * silently returns already-connected accounts when the site was never
 * connected or the extension is locked) — that needs the physical
 * reload/relog test on a real browser + extension.
 */

import { eq, ok, notOk } from './helpers.mjs';
import { readFileSync } from 'node:fs';
import { createWalletConnection, bindWalletUI, headerWalletView, walletSessionNote } from '../web/wallet-connect.mjs';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const TESTNET_GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const MAINNET_GENESIS = '9dd9ca4d19e9393877d2c44b70f89acbfc0883c2243e5eeaecc0d1cd0503f478';
const OWNER_1500 = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const OWNER_1004 = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = (ms = 25) => new Promise<void>((r) => setTimeout(r, ms));

// ── fakes ──────────────────────────────────────────────────────────────────

function fakeProvider(over: Record<string, unknown> = {}): any {
  const handlers = new Map<string, Array<(arg?: unknown) => unknown>>();
  const calls = { connect: 0, requestAccounts: 0, getMostRecentlySelectedAccount: 0, getSelectedChain: 0, signMessage: 0 };
  const p: any = {
    _calls: calls,
    _handlers: handlers,
    accounts: [OWNER_1500],
    selected: OWNER_1500,
    chain: TESTNET_GENESIS,
    connect: async () => {
      calls.connect++;
      return p.selected;
    },
    requestAccounts: async () => {
      calls.requestAccounts++;
      return [...p.accounts];
    },
    getMostRecentlySelectedAccount: async () => {
      calls.getMostRecentlySelectedAccount++;
      return p.selected;
    },
    getSelectedChain: async () => {
      calls.getSelectedChain++;
      return p.chain;
    },
    signMessage: async () => {
      calls.signMessage++;
      return { '0': { '0': 'aa'.repeat(64) } };
    },
    on(event: string, fn: (arg?: unknown) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    removeListener(event: string, fn: (arg?: unknown) => unknown) {
      handlers.set(event, (handlers.get(event) ?? []).filter((f) => f !== fn));
    },
    emit(event: string, arg?: unknown) {
      for (const fn of handlers.get(event) ?? []) fn(arg);
    },
    ...over,
  };
  return p;
}

interface FakeFetchOpts {
  sessionMode?: 'valid' | 'revoked' | 'expired';
  identityStatus?: 'VERIFIED' | 'UNVERIFIED' | null;
  hangPaths?: Set<string>;
}

function fakeFetch(opts: FakeFetchOpts = {}) {
  const calls: string[] = [];
  let sessionMode = opts.sessionMode ?? 'valid';
  const identityStatus = opts.identityStatus ?? null;
  const hang = opts.hangPaths ?? new Set<string>();
  const fn: any = async (url: string, init?: any) => {
    const path = String(url).split('?')[0];
    calls.push(path);
    if (hang.has(path)) {
      // Never resolves unless the caller's AbortSignal fires.
      await new Promise<void>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    }
    const body = (b: unknown, status = 200) => ({
      status,
      json: async () => b,
    });
    switch (path) {
      case '/api/config':
        return body({ network: CAIP2, defaultAgentId: '1500' });
      case '/api/challenge':
        return body({ message: 'test pairing challenge', challengeId: 'a1', expiresAt: 1999999999 });
      case '/api/verify':
        return body({ ok: true });
      case '/api/pair':
        return body({ ok: true, session: { id: 'sess-1', secret: 'sec-1', expiresAt: 1999999999 } });
      case '/api/session':
        if (sessionMode === 'revoked') return body({ error: 'session_revoked' }, 401);
        if (sessionMode === 'expired') return body({ error: 'session_expired' }, 401);
        return body({
          authenticated: true,
          session: {
            id: 'sess-1',
            walletAddress: OWNER_1500,
            agentId: '1500',
            network: CAIP2,
            pairingId: 'pair-1',
            status: 'active',
            createdAt: 1000,
            expiresAt: 1999999999,
            remainingSeconds: 3600,
          },
        });
      case '/api/session/revoke':
        return body({ ok: true, revoked: true });
      case '/identity/status':
        if (identityStatus === 'VERIFIED') {
          return body({
            status: 'VERIFIED',
            role: 'token-owner',
            verifiedAt: '2026-11-29T02:58:05.513Z',
            verificationExpiresAt: '2027-02-27T02:58:05.513Z',
          });
        }
        return body({ status: 'UNVERIFIED' });
      default:
        return body({ error: 'not_found' }, 404);
    }
  };
  fn.calls = calls;
  fn.setSessionMode = (m: 'valid' | 'revoked' | 'expired') => {
    sessionMode = m;
  };
  return fn;
}

function makeConn(provider: any, fetchFn: any, extraOpts: Record<string, unknown> = {}) {
  const states: Array<[string, any]> = [];
  const conn = createWalletConnection({
    detectProvider: async () => provider,
    fetchFn,
    pairOnConnect: false,
    timeoutMs: 1000,
    providerTimeoutMs: 100,
    signTimeoutMs: 100,
    apiTimeoutMs: 100,
    onStateChange: (s: string, ctx: any) => states.push([s, ctx]),
    ...extraOpts,
  });
  return { conn, states };
}

function fakeEl(): any {
  const listeners: Record<string, Array<(e?: unknown) => unknown>> = {};
  const el: any = {
    hidden: false,
    disabled: false,
    textContent: '',
    title: '',
    listeners,
    addEventListener(type: string, fn: (e?: unknown) => unknown) {
      (listeners[type] ??= []).push(fn);
    },
    setAttribute() {},
    async click() {
      for (const fn of listeners.click ?? []) await fn();
    },
  };
  return el;
}

// ── 1. first-time connect is a real handshake ────────────────────────────────

test('01. first-time connect runs the real handshake (provider.connect + account + chain + config)', async () => {
  const provider = fakeProvider();
  const fetchFn = fakeFetch();
  const { conn, states } = makeConn(provider, fetchFn);
  eq(conn.getState(), 'disconnected', 'starts disconnected');
  eq(await conn.connect(), true, 'connect ok');
  eq(conn.getState(), 'connected-unverified', 'connected-unverified (pairOnConnect:false)');
  eq(provider._calls.connect, 1, 'provider.connect called once');
  eq(provider._calls.requestAccounts, 1, 'requestAccounts called');
  eq(provider._calls.getSelectedChain, 1, 'getSelectedChain called');
  const ctx = conn.getContext();
  eq(ctx.wallet?.account, OWNER_1500, 'account from provider');
  eq(ctx.wallet?.chain, TESTNET_GENESIS, 'chain from provider');
  eq(ctx.wallet?.agentId, '1500', 'agent from server config');
  eq(ctx.wallet?.network, CAIP2, 'network from server config');
  notOk(fetchFn.calls.includes('/api/challenge'), 'no pairing challenge when pairOnConnect:false');
  notOk(states.some(([s]) => s === 'session-active'), 'never session-active');
});

test('02. full connect with pairing reaches session-active through challenge/sign/verify/pair/validate', async () => {
  const provider = fakeProvider();
  const fetchFn = fakeFetch();
  const { conn } = makeConn(provider, fetchFn, { pairOnConnect: true });
  eq(await conn.connect(), true, 'connect ok');
  eq(conn.getState(), 'session-active', 'session-active');
  eq(provider._calls.signMessage, 1, 'wallet signed exactly once');
  for (const p of ['/api/challenge', '/api/verify', '/api/pair', '/api/session']) {
    ok(fetchFn.calls.includes(p), `called ${p}`);
  }
  eq(conn.getContext().hasCredential, true, 'bearer issued (memory only)');
});

// ── 2. silent restore ────────────────────────────────────────────────────────

test('03. restore after refresh: new instance, no provider.connect, no signature, no pairing', async () => {
  const fetchFn = fakeFetch();
  const first = makeConn(fakeProvider(), fetchFn);
  eq(await first.conn.connect(), true, 'first connect ok');
  // Refresh = a fresh module instance; the extension is still connected.
  const provider2 = fakeProvider();
  const second = makeConn(provider2, fetchFn);
  eq(second.conn.getState(), 'disconnected', 'fresh instance starts disconnected');
  eq(await second.conn.restoreWallet(), true, 'restore ok');
  eq(second.conn.getState(), 'connected-unverified', 'restored to connected-unverified');
  eq(provider2._calls.connect, 0, 'provider.connect NEVER called by restore');
  eq(provider2._calls.signMessage, 0, 'no signature on restore');
  eq(provider2._calls.requestAccounts, 1, 'requestAccounts re-derives the account');
  notOk(fetchFn.calls.includes('/api/challenge'), 'no pairing challenge on restore');
  const ctx = second.conn.getContext();
  eq(ctx.wallet?.account, OWNER_1500, 'account re-derived from provider');
  eq(ctx.wallet?.network, CAIP2, 'network re-validated');
  eq(ctx.hasCredential, false, 'no bearer restored (memory-only by design)');
});

test('04. restore after logout/login: disconnect then restore, and relog as a different account', async () => {
  const fetchFn = fakeFetch();
  const provider = fakeProvider();
  const first = makeConn(provider, fetchFn);
  eq(await first.conn.connect(), true, 'connect ok');
  eq(await first.conn.disconnect(), true, 'disconnect ok');
  eq(first.conn.getState(), 'disconnected', 'disconnected after logout');
  // Relog: the extension now authorizes a different account.
  const provider2 = fakeProvider({ accounts: [OWNER_1004], selected: OWNER_1004 });
  const second = makeConn(provider2, fetchFn);
  eq(await second.conn.restoreWallet(), true, 'restore after relog ok');
  eq(second.conn.getContext().wallet?.account, OWNER_1004, 'restore reflects the newly logged-in account');
});

test('05. restore re-reads the server-side VERIFIED identity without a new signature', async () => {
  const fetchFn = fakeFetch({ identityStatus: 'VERIFIED' });
  const provider = fakeProvider();
  const { conn } = makeConn(provider, fetchFn);
  eq(await conn.restoreWallet(), true, 'restore ok');
  eq(conn.getState(), 'connected-unverified', 'connected-unverified');
  const ctx = conn.getContext();
  eq(ctx.identity?.status, 'VERIFIED', 'VERIFIED re-read from server');
  eq(ctx.identity?.role, 'token-owner', 'role re-read');
  eq(provider._calls.signMessage, 0, 'no signature to re-read identity');
});

test('06. restore never trusts a cached address: empty accounts stay disconnected', async () => {
  const fetchFn = fakeFetch();
  const provider = fakeProvider({ requestAccounts: async () => [] });
  const { conn } = makeConn(provider, fetchFn);
  eq(await conn.restoreWallet(), false, 'restore fails');
  eq(conn.getState(), 'disconnected', 'stays disconnected');
  eq(conn.getContext().lastError, 'no_account', 'honest code');
  eq(conn.getContext().wallet, null, 'no wallet without a provider account');
});

// ── 3. failure modes ─────────────────────────────────────────────────────────

test('07. wallet locked: requestAccounts throws → restore and connect fail closed', async () => {
  const fetchFn = fakeFetch();
  const locked = fakeProvider({
    requestAccounts: async () => {
      throw new Error('locked');
    },
  });
  const a = makeConn(locked, fetchFn);
  eq(await a.conn.restoreWallet(), false, 'restore fails');
  eq(a.conn.getState(), 'disconnected', 'disconnected');
  eq(a.conn.getContext().lastError, 'connection_rejected', 'honest code');
  const b = makeConn(locked, fetchFn);
  eq(await b.conn.connect(), false, 'connect fails');
  eq(b.conn.getState(), 'disconnected', 'disconnected');
  eq(b.conn.getContext().lastError, 'connection_rejected', 'honest code');
});

test('08. extension unavailable: helper missing → restore stays disconnected, connect stays unavailable', async () => {
  const fetchFn = fakeFetch();
  const noHelper = () => Promise.reject(new Error('helper_missing'));
  const a = createWalletConnection({ detectProvider: noHelper, fetchFn, pairOnConnect: false });
  eq(await a.restoreWallet(), false, 'restore fails');
  eq(a.getState(), 'disconnected', 'restore stays disconnected');
  eq(a.getContext().lastError, 'helper_missing', 'honest code');
  const b = createWalletConnection({ detectProvider: noHelper, fetchFn, pairOnConnect: false });
  eq(await b.connect(), false, 'connect fails');
  eq(b.getState(), 'unavailable', 'connect maps to unavailable');
  eq(b.getContext().lastError, 'helper_missing', 'honest code');
});

test('09. user rejects connection: provider.connect throws, restore never calls it', async () => {
  const fetchFn = fakeFetch();
  const rejecting = fakeProvider({
    connect: async () => {
      throw new Error('user rejected');
    },
  });
  const { conn } = makeConn(rejecting, fetchFn);
  eq(await conn.restoreWallet(), true, 'restore does not need connect()');
  eq(rejecting._calls.connect, 0, 'restore never called provider.connect');
  const second = makeConn(
    fakeProvider({
      connect: async () => {
        throw new Error('user rejected');
      },
    }),
    fetchFn,
  );
  eq(await second.conn.connect(), false, 'connect fails');
  eq(second.conn.getState(), 'disconnected', 'disconnected');
  eq(second.conn.getContext().lastError, 'connection_rejected', 'honest code');
});

test('10. wrong network: mainnet chain is rejected by connect and by restore', async () => {
  const fetchFn = fakeFetch();
  const a = makeConn(fakeProvider({ chain: MAINNET_GENESIS }), fetchFn);
  eq(await a.conn.connect(), false, 'connect fails');
  eq(a.conn.getState(), 'disconnected', 'disconnected');
  eq(a.conn.getContext().lastError, 'wrong_network', 'honest code');
  const b = makeConn(fakeProvider({ chain: MAINNET_GENESIS }), fetchFn);
  eq(await b.conn.restoreWallet(), false, 'restore fails');
  eq(b.conn.getState(), 'disconnected', 'disconnected');
  eq(b.conn.getContext().lastError, 'wrong_network', 'honest code');
});

test('11. account changed: session cleared immediately, never auto-paired, old session revoked', async () => {
  const fetchFn = fakeFetch();
  const provider = fakeProvider();
  const { conn } = makeConn(provider, fetchFn, { pairOnConnect: true });
  eq(await conn.connect(), true, 'session-active');
  const challengesBefore = fetchFn.calls.filter((p: string) => p === '/api/challenge').length;
  provider.emit('accountChanged', OWNER_1004);
  await tick();
  eq(conn.getState(), 'connected-unverified', 'back to connected-unverified');
  eq(conn.getContext().wallet?.account, OWNER_1004, 'wallet follows the new account');
  eq(conn.getContext().hasCredential, false, 'credential cleared');
  eq(conn.getContext().revocation, 'confirmed', 'old session revoked server-side');
  const challengesAfter = fetchFn.calls.filter((p: string) => p === '/api/challenge').length;
  eq(challengesAfter, challengesBefore, 'new account is never auto-paired');
});

test('12. session revoked/expired on the server is detected by refreshSession', async () => {
  const provider = fakeProvider();
  const fetchFn = fakeFetch({ sessionMode: 'valid' });
  const { conn } = makeConn(provider, fetchFn, { pairOnConnect: true });
  eq(await conn.connect(), true, 'session-active');
  fetchFn.setSessionMode('revoked');
  eq(await conn.refreshSession(), false, 'refresh fails');
  eq(conn.getState(), 'session-revoked', 'session-revoked');
  eq(conn.getContext().hasCredential, false, 'credential cleared');
  // Expired variant.
  const fetchFn2 = fakeFetch({ sessionMode: 'valid' });
  const d = makeConn(fakeProvider(), fetchFn2, { pairOnConnect: true });
  eq(await d.conn.connect(), true, 'session-active');
  fetchFn2.setSessionMode('expired');
  eq(await d.conn.refreshSession(), false, 'refresh fails');
  eq(d.conn.getState(), 'session-expired', 'session-expired');
  eq(d.conn.getContext().hasCredential, false, 'credential cleared');
});

// ── 4. timeouts ──────────────────────────────────────────────────────────────

test('13. provider.connect that never settles times out instead of hanging', async () => {
  const fetchFn = fakeFetch();
  const hanging = fakeProvider({ connect: () => new Promise(() => {}) });
  const { conn } = makeConn(hanging, fetchFn, { providerTimeoutMs: 50 });
  eq(await conn.connect(), false, 'connect fails');
  eq(conn.getState(), 'disconnected', 'disconnected');
  eq(conn.getContext().lastError, 'provider_timeout', 'distinct timeout code');
});

test('14. requestAccounts / getSelectedChain that never settle time out on restore/connect', async () => {
  const fetchFn = fakeFetch();
  const hangingAccounts = fakeProvider({ requestAccounts: () => new Promise(() => {}) });
  const a = makeConn(hangingAccounts, fetchFn, { providerTimeoutMs: 50 });
  eq(await a.conn.restoreWallet(), false, 'restore fails');
  eq(a.conn.getState(), 'disconnected', 'disconnected');
  eq(a.conn.getContext().lastError, 'provider_timeout', 'distinct timeout code');
  const hangingChain = fakeProvider({ getSelectedChain: () => new Promise(() => {}) });
  const b = makeConn(hangingChain, fetchFn, { providerTimeoutMs: 50 });
  eq(await b.conn.connect(), false, 'connect fails');
  eq(b.conn.getContext().lastError, 'provider_timeout', 'distinct timeout code');
});

test('15. pairing-API fetch that never settles times out instead of hanging', async () => {
  const fetchFn = fakeFetch({ hangPaths: new Set(['/api/config']) });
  const { conn } = makeConn(fakeProvider(), fetchFn, { apiTimeoutMs: 50 });
  eq(await conn.connect(), false, 'connect fails');
  eq(conn.getState(), 'error', 'error state');
  eq(conn.getContext().lastError, 'api_timeout', 'distinct timeout code');
});

test('16. signMessage that never settles times out; ownership is not attempted', async () => {
  const fetchFn = fakeFetch();
  const hangingSign = fakeProvider({ signMessage: () => new Promise(() => {}) });
  const { conn } = makeConn(hangingSign, fetchFn, { pairOnConnect: true, signTimeoutMs: 50 });
  eq(await conn.connect(), false, 'connect fails');
  eq(conn.getState(), 'connected-unverified', 'wallet stays connected-unverified');
  eq(conn.getContext().lastError, 'provider_timeout', 'distinct timeout code');
  notOk(fetchFn.calls.includes('/api/verify'), 'no verify without a signature');
});

// ── 5. re-entrancy guard ─────────────────────────────────────────────────────

test('17. repeated Connect clicks: the second concurrent connect returns false, one handshake only', async () => {
  const fetchFn = fakeFetch();
  const provider = fakeProvider();
  const { conn } = makeConn(provider, fetchFn);
  const [first, second] = await Promise.all([conn.connect(), conn.connect()]);
  eq(first, true, 'first connect wins');
  eq(second, false, 'second connect refused');
  eq(provider._calls.connect, 1, 'exactly one provider.connect');
  eq(conn.getState(), 'connected-unverified', 'connected-unverified');
});

test('18. connect during a restore is refused; a second concurrent restore is refused', async () => {
  const fetchFn = fakeFetch();
  const gate = deferred<string[]>();
  const provider = fakeProvider({
    requestAccounts: () => gate.promise,
  });
  const { conn } = makeConn(provider, fetchFn);
  const restoring = conn.restoreWallet();
  eq(conn.getState(), 'connecting', 'restore claims connecting synchronously');
  eq(await conn.connect(), false, 'connect during restore refused');
  eq(await conn.restoreWallet(), false, 'second restore refused');
  gate.resolve([OWNER_1500]);
  eq(await restoring, true, 'first restore completes');
  eq(conn.getState(), 'connected-unverified', 'connected-unverified');
});

// ── 6. UI honesty ────────────────────────────────────────────────────────────

test('19. UI never shows a connected state before the handshake succeeds', async () => {
  const locked = fakeProvider({
    requestAccounts: async () => {
      throw new Error('locked');
    },
  });
  const fetchFn = fakeFetch();
  const connectButton = fakeEl();
  const disconnectButton = fakeEl();
  const statusEl = fakeEl();
  const verifyButton = fakeEl();
  const seen: string[] = [];
  const conn = bindWalletUI(
    { connectButton, disconnectButton, statusEl, verifyButton },
    {
      fetchFn,
      detectProvider: async () => locked,
      pairOnConnect: false,
      timeoutMs: 1000,
      onStateChange: (s: string) => seen.push(s),
    },
  );
  eq(statusEl.textContent.includes('Wallet: DISCONNECTED — Browser Wallet extension connection'), true, 'initial status is disconnected');
  notOk(statusEl.textContent.includes('session-active'), 'no session-active before handshake');
  notOk(/PASS/.test(statusEl.textContent), 'no PASS before handshake');
  await connectButton.click();
  eq(conn.getState(), 'disconnected', 'locked wallet stays disconnected');
  notOk(seen.includes('session-active'), 'never session-active');
  notOk(/PASS/.test(statusEl.textContent), 'no PASS after failed connect');
  const view = headerWalletView(conn.getState(), conn.getContext());
  eq(view.control, 'connect', 'header still offers Connect');
});

test('20. UI after a successful restore shows the account, still never session-active', async () => {
  const provider = fakeProvider();
  const fetchFn = fakeFetch({ identityStatus: 'VERIFIED' });
  const connectButton = fakeEl();
  const disconnectButton = fakeEl();
  const statusEl = fakeEl();
  const verifyButton = fakeEl();
  const conn = bindWalletUI(
    { connectButton, disconnectButton, statusEl, verifyButton },
    { fetchFn, detectProvider: async () => provider, pairOnConnect: false, timeoutMs: 1000 },
  );
  eq(await conn.restoreWallet(), true, 'restore ok');
  eq(conn.getState(), 'connected-unverified', 'connected-unverified');
  ok(statusEl.textContent.includes(`Account: ${OWNER_1500}`), 'status shows the restored account');
  ok(statusEl.textContent.includes('Identity: VERIFIED'), 'status shows the re-read identity');
  notOk(statusEl.textContent.includes('session-active'), 'still never session-active');
  notOk(/PASS/.test(statusEl.textContent), 'no PASS');
  // A restored wallet is connected: the header shows the address +
  // Disconnect, never "Connect Wallet" (addendum A2/B7).
  eq(connectButton.hidden, true, 'Connect hidden once the wallet is connected');
  eq(disconnectButton.hidden, false, 'Disconnect visible in connected-unverified');
  eq(disconnectButton.disabled, false, 'Disconnect enabled in connected-unverified');
  const view = headerWalletView(conn.getState(), conn.getContext());
  eq(view.control, 'connected', 'header shows connected after restore');
  eq(view.shortAddress, '3o2g\u2026y2Zf', 'header shows the short address');
});

// ── 7. no persistence by design ──────────────────────────────────────────────

test('21. nothing is persisted: no storage access in the module, fresh instances start disconnected', async () => {
  const src = readFileSync(new URL('../web/wallet-connect.mjs', import.meta.url), 'utf8');
  for (const banned of ['localStorage.setItem', 'localStorage.getItem', 'sessionStorage.setItem', 'sessionStorage.getItem']) {
    eq(src.includes(banned), false, `no ${banned}`);
  }
  const { conn } = makeConn(fakeProvider(), fakeFetch());
  eq(conn.getState(), 'disconnected', 'fresh instance starts disconnected');
  eq(conn.getContext().wallet, null, 'no wallet without a provider round-trip');
});


// ── 8. restored connection is visible as connected (A2/B7) ────────────────────

test('22. header view in connected-unverified shows the address + Disconnect, never Connect', async () => {
  const provider = fakeProvider();
  const fetchFn = fakeFetch();
  const connectButton = fakeEl();
  const disconnectButton = fakeEl();
  const statusEl = fakeEl();
  const verifyButton = fakeEl();
  const conn = bindWalletUI(
    { connectButton, disconnectButton, statusEl, verifyButton },
    { fetchFn, detectProvider: async () => provider, pairOnConnect: false, timeoutMs: 1000 },
  );
  await conn.connect();
  eq(conn.getState(), 'connected-unverified', 'connected-unverified');
  const view = headerWalletView(conn.getState(), conn.getContext());
  eq(view.control, 'connected', 'header control is connected');
  eq(view.shortAddress, '3o2g\u2026y2Zf', 'header shows the short address');
  eq(view.account, OWNER_1500, 'header view carries the full account');
  eq(connectButton.hidden, true, 'Connect hidden');
  eq(disconnectButton.hidden, false, 'Disconnect visible');
  eq(disconnectButton.disabled, false, 'Disconnect enabled');
});

test('23. header view in disconnected still shows Connect Wallet', async () => {
  const { conn } = makeConn(fakeProvider(), fakeFetch());
  eq(conn.getState(), 'disconnected', 'starts disconnected');
  const view = headerWalletView(conn.getState(), conn.getContext());
  eq(view.control, 'connect', 'header control is connect');
  eq(view.shortAddress, null, 'no short address while disconnected');
  const connectButton = fakeEl();
  const disconnectButton = fakeEl();
  const statusEl = fakeEl();
  const verifyButton = fakeEl();
  bindWalletUI(
    { connectButton, disconnectButton, statusEl, verifyButton },
    { fetchFn: fakeFetch(), detectProvider: async () => fakeProvider(), pairOnConnect: false, timeoutMs: 1000 },
  );
  eq(connectButton.hidden, false, 'Connect visible while disconnected');
  eq(disconnectButton.hidden, true, 'Disconnect hidden while disconnected');
});

test('24. session note in connected-unverified never instructs tapping Connect', () => {
  const note = walletSessionNote('connected-unverified', { lastError: null, revocation: null });
  ok(note.includes('Wallet connected'), 'note says the wallet is connected');
  ok(note.includes('pairing is a separate step'), 'note says pairing is a separate step');
  notOk(note.includes('Connect Wallet'), 'note never names the Connect button');
  notOk(/tap Connect/i.test(note), 'note never instructs tapping Connect');
  // The disconnected copy still tells the user to connect (regression guard).
  const off = walletSessionNote('disconnected', { lastError: null, revocation: null });
  ok(off.includes('Connect Wallet'), 'disconnected note still points at Connect Wallet');
});

test('25. a failed pairing attempt surfaces its real failure code in the note', async () => {
  const provider = fakeProvider();
  const base = fakeFetch();
  const pairFails: any = async (url: string, init?: any) => {
    if (String(url).split('?')[0] === '/api/pair') {
      return { status: 500, json: async () => ({ error: 'pairing_failed' }) };
    }
    return base(url, init);
  };
  const connectButton = fakeEl();
  const disconnectButton = fakeEl();
  const statusEl = fakeEl();
  const verifyButton = fakeEl();
  const conn = bindWalletUI(
    { connectButton, disconnectButton, statusEl, verifyButton },
    { fetchFn: pairFails, detectProvider: async () => provider, pairOnConnect: true, timeoutMs: 1000 },
  );
  eq(await conn.connect(), false, 'connect fails at pairing');
  eq(conn.getState(), 'connected-unverified', 'wallet stays connected-unverified');
  eq(conn.getContext().lastError, 'pairing_failed', 'real failure code is carried');
  const note = walletSessionNote(conn.getState(), conn.getContext());
  ok(note.includes('(code: pairing_failed)'), 'note surfaces the failure code distinctly');
  notOk(note.includes('Connect Wallet'), 'note never instructs tapping Connect after a failure');
  ok(statusEl.textContent.includes('pairing_failed'), 'status element shows the failure code');
  const view = headerWalletView(conn.getState(), conn.getContext());
  eq(view.control, 'connected', 'header still shows connected after a pairing failure');
});

test('26. restore-then-header consistency after a simulated reload', async () => {
  const provider = fakeProvider();
  const fetchFn = fakeFetch({ identityStatus: 'VERIFIED' });
  // First "page load": connect, then throw the state machine away.
  const first = bindWalletUI(
    { connectButton: fakeEl(), disconnectButton: fakeEl(), statusEl: fakeEl(), verifyButton: fakeEl() },
    { fetchFn, detectProvider: async () => provider, pairOnConnect: false, timeoutMs: 1000 },
  );
  await first.connect();
  eq(first.getState(), 'connected-unverified', 'first load connected');
  // Second "page load": a fresh instance restores from the provider only.
  const connectButton = fakeEl();
  const disconnectButton = fakeEl();
  const statusEl = fakeEl();
  const verifyButton = fakeEl();
  const second = bindWalletUI(
    { connectButton, disconnectButton, statusEl, verifyButton },
    { fetchFn, detectProvider: async () => provider, pairOnConnect: false, timeoutMs: 1000 },
  );
  eq(await second.restoreWallet(), true, 'restore ok');
  eq(second.getState(), 'connected-unverified', 'restored to connected-unverified');
  const view = headerWalletView(second.getState(), second.getContext());
  eq(view.control, 'connected', 'header shows connected after the simulated reload');
  eq(view.shortAddress, '3o2g\u2026y2Zf', 'header shows the restored short address');
  eq(connectButton.hidden, true, 'Connect hidden after restore');
  eq(disconnectButton.hidden, false, 'Disconnect visible after restore');
  ok(statusEl.textContent.includes('Identity: VERIFIED'), 'identity re-read without a new signature');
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
console.log(`\nwallet-connect-persistence: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
