/**
 * AgentTrust website — Concordium Browser Wallet connection + session.
 *
 * Real product integration, not a demo: it uses the official Concordium
 * Browser Wallet helper (`window.concordiumHelpers.detectConcordiumProvider`,
 * vendored from @concordium/browser-wallet-api-helpers 3.3.0) for provider
 * discovery and the provider's own `connect` / `requestAccounts` /
 * `getSelectedChain` / `signMessage` methods plus its `accountChanged` /
 * `accountDisconnected` / `chainChanged` events. It never reimplements the
 * wallet API, never requests private keys, and never calls `sendTransaction`
 * or any payment API.
 *
 * Flow: detect the extension → connect → selected Testnet account →
 * backend challenge → wallet signs it → the server verifies ownership
 * (`/api/verify`) → the server verifies the CIS-8004 identity and pairs
 * (`/api/pair`) → the server issues a session bearer credential → the
 * session is validated through `GET /api/session` before the UI ever shows
 * an authenticated state.
 *
 * On load, `restoreWallet()` silently re-derives a still-connected wallet
 * from the provider (`requestAccounts()` → `getMostRecentlySelectedAccount()`
 * → `getSelectedChain()`, no `provider.connect()` prompt, no re-pairing)
 * and re-reads the server-side Path S identity record, so a refresh or a
 * relog shows the wallet as connected again without a new signature. The
 * pairing session bearer is never persisted, so a restore lands in
 * `connected-unverified` and one user click re-runs the full flow to
 * `session-active`.
 *
 * Path S owner-identity verification (`verifyOwnerIdentity`, after a
 * successful owner connect) is a separate, explicit step on top of the
 * flow above — it is NOT part of connect(): the wallet signs a second,
 * backend-issued challenge bound to (account, agentTokenId, role,
 * network) and the facilitator verifies it (`/identity/*`). It proves
 * control of the account only and grants nothing. It does NOT depend on
 * the pairing session (the website↔pairing-server session contract is
 * broken at main — audit A2, still open).
 *
 * The bearer credential lives in memory only (a closure variable). It is
 * never written to localStorage, sessionStorage, IndexedDB, a URL, a log,
 * or page markup, never persists across a page refresh, and is sent only
 * as `Authorization: Bearer …` to the configured pairing API origin.
 *
 * The pairing server binds to loopback and has no CORS, so a page hosted
 * elsewhere cannot reach it. The supported path is the local-dev workflow:
 * the pairing server serves this site at `/website/` (same origin), and
 * `apiBase` is empty there. A configured `apiBase` is an explicitly chosen
 * API origin; when it is unreachable the connection reports an honest
 * `api_unreachable` error instead of pretending to connect.
 *
 * This module is UI-agnostic: `createWalletConnection` returns the state
 * machine, and `bindWalletUI` wires it to the page's elements. Tests inject
 * a fake provider detector and a fake fetch, so no real extension is needed
 * for the unit/integration suites.
 */

// Path S owner-identity verification client (pure, no DOM).
import {
  verifyOwnerIdentity as runIdentityVerification,
  fetchIdentityStatus,
  identityRoleForAccount,
  identityRolesForAccount,
} from './identity-verify.mjs';

// ── States ──────────────────────────────────────────────────────────────────
// unavailable: no extension detected (or the helper script is missing).
// disconnected: no wallet connected, or the connection was cleared.
// connecting: detection / connect / account / chain in progress.
// connected-unverified: wallet connected on Testnet, not yet verified.
// verifying: challenge requested, signature requested, ownership verifying.
// pairing: ownership verified, pairing + session issuance in progress.
// session-active: session validated against the server.
// session-expired / session-revoked: the server rejected the credential.
// error: a step failed; `lastError` names the reason.
export const WalletStates = Object.freeze([
  'unavailable',
  'disconnected',
  'connecting',
  'connected-unverified',
  'verifying',
  'pairing',
  'session-active',
  'session-expired',
  'session-revoked',
  'error',
]);

/** Short, secret-free error codes surfaced to the UI. */
export const WalletErrors = Object.freeze({
  HELPER_MISSING: 'helper_missing',
  WALLET_UNAVAILABLE: 'wallet_unavailable',
  CONNECTION_REJECTED: 'connection_rejected',
  NO_ACCOUNT: 'no_account',
  ACCOUNT_SELECTION_UNAVAILABLE: 'account_selection_unavailable',
  ACCOUNT_SELECTION_MISMATCH: 'account_selection_mismatch',
  WRONG_NETWORK: 'wrong_network',
  API_UNREACHABLE: 'api_unreachable',
  CHALLENGE_FAILED: 'challenge_failed',
  SIGNATURE_REJECTED: 'signature_rejected',
  OWNERSHIP_FAILED: 'ownership_failed',
  IDENTITY_NOT_TRUSTED: 'identity_not_trusted',
  PAIRING_FAILED: 'pairing_failed',
  SESSION_UNAVAILABLE: 'session_unavailable',
  SESSION_VALIDATION_FAILED: 'session_validation_failed',
  REVOKE_FAILED: 'revoke_failed',
  IDENTITY_REQUIRES_CONNECTION: 'identity_requires_connection',
  PROVIDER_TIMEOUT: 'provider_timeout',
  API_TIMEOUT: 'api_timeout',
});

function defaultDetectProvider(timeoutMs) {
  const helpers =
    typeof globalThis !== 'undefined' ? globalThis.window?.concordiumHelpers : undefined;
  if (!helpers || typeof helpers.detectConcordiumProvider !== 'function') {
    return Promise.reject(new Error(WalletErrors.HELPER_MISSING));
  }
  return helpers.detectConcordiumProvider(timeoutMs);
}


/**
 * Create a wallet connection.
 *
 * @param {object} opts
 * @param {string} [opts.apiBase=''] API origin; '' means same origin.
 * @param {string} [opts.identityApiBase] facilitator origin for /identity/*;
 *        defaults to `apiBase` (same origin when empty).
 * @param {function} [opts.fetchFn] fetch implementation (default: global fetch).
 * @param {function} [opts.detectProvider] provider detector (default: the official helper).
 * @param {number} [opts.timeoutMs=5000] provider-detection timeout.
 * @param {number} [opts.providerTimeoutMs=15000] timeout for the provider
 *        calls that need no user interaction (`connect`, `requestAccounts`,
 *        `getMostRecentlySelectedAccount`, `getSelectedChain`).
 * @param {number} [opts.signTimeoutMs=120000] timeout for `signMessage`.
 *        Long on purpose: signing waits on the human approving the prompt
 *        in the wallet; the bound only stops an unbounded hang.
 * @param {number} [opts.apiTimeoutMs=10000] timeout for pairing-API fetches
 *        that carry no caller-supplied signal (same bound `authenticatedJson`
 *        already applies to its own calls).
 * @param {function} [opts.onStateChange] called with (state, context) on every transition.
 * @param {boolean} [opts.pairOnConnect=true] whether the full connect flow
 *        also pairs the connected account. Owner-only connections set this
 *        to false: connecting must not re-pair agent 1004 away from its
 *        provider wallet.
 */
export function createWalletConnection(opts = {}) {
  const apiBase = (opts.apiBase ?? '').replace(/\/+$/, '');
  const identityApiBase = (opts.identityApiBase ?? opts.apiBase ?? '').replace(/\/+$/, '');
  const pairOnConnect = opts.pairOnConnect !== false;
  const fetchFn =
    opts.fetchFn ?? (typeof globalThis !== 'undefined' ? globalThis.fetch?.bind(globalThis) : undefined);
  const detectProvider =
    opts.detectProvider ?? ((timeoutMs) => defaultDetectProvider(timeoutMs));
  const timeoutMs = opts.timeoutMs ?? 5000;
  const providerTimeoutMs = opts.providerTimeoutMs ?? 15000;
  const signTimeoutMs = opts.signTimeoutMs ?? 120000;
  const apiTimeoutMs = opts.apiTimeoutMs ?? 10000;
  const onStateChange = opts.onStateChange ?? (() => {});

  // ── In-memory state. The bearer credential lives ONLY here. ──────────────
  let state = 'disconnected';
  let lastError = null;
  let notice = null;
  /** @type {{ id: string; secret: string; token: string; expiresAt: number } | null} */
  let credential = null;
  /** @type {object | null} */
  let provider = null;
  /** @type {{ account: string; chain: string; agentId: string; network: string } | null} */
  let wallet = null;
  /** @type {{ id: string; walletAddress: string; agentId: string; network: string; pairingId: string; status: string; createdAt: number; expiresAt: number; remainingSeconds: number } | null} */
  let session = null;
  /**
   * Outcome of the last server-side revocation attempt for the session that
   * was just cleared: null (none attempted), 'pending', 'confirmed', or
   * 'unconfirmed'. The UI shows it so a failed revoke is never mistaken for
   * a confirmed one. It is reset when a new session is issued.
   */
  let revocation = null;
  /** @type {{ message: string; expiresAt: number } | null} */
  let challenge = null;
  /**
   * Outcome of the last Path S owner-identity verification for the
   * connected account: null (never attempted) or
   * { status, role, agentTokenId, verifiedAt, verificationExpiresAt,
   *   lastError, explanation }. VERIFIED proves control of the account
   * only — it grants no permission and changes no authorization state.
   * The record itself lives on the facilitator; this is display state.
   */
  let identity = null;
  /**
   * Latest GET /api/owner/authorization result for the shown
   * (account, agent), as reported by the page (see setAuthorizationStatus):
   * null (server state not confirmed) or
   * { authorized, role, agentTokenId, authorizedAt }. This is the fourth
   * status source: the IPC owner-authorization grant, independent of the
   * wallet connection, the Path S record, and the pairing session.
   */
  let authorization = null;
  const listeners = [];

  const apiUrl = (path) => (apiBase ? apiBase + path : path);

  function context() {
    return {
      state,
      lastError,
      notice,
      wallet: wallet ? { ...wallet } : null,
      session: session ? { ...session } : null,
      challenge: challenge ? { ...challenge } : null,
      identity: identity ? { ...identity } : null,
      authorization: authorization ? { ...authorization } : null,
      revocation,
      // The credential is deliberately absent: the UI never sees it.
      hasCredential: credential !== null,
    };
  }

  function setState(next, error = null, note = null) {
    state = next;
    lastError = error;
    notice = note;
    onStateChange(state, context());
  }

  /**
   * Race a promise against a timeout. The loser is ignored (a late
   * provider resolution can never overwrite the timeout outcome), and
   * the timer is always cleared. Rejects with `new Error(code)` so the
   * caller can map it to a distinct error code.
   */
  function withTimeout(promise, ms, code) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(code)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  function isTimeoutError(err, code) {
    return err instanceof Error && err.message === code;
  }

  /**
   * Abort signal that fires after `ms`, backed by an explicit refed
   * timer. `AbortSignal.timeout()` is NOT used here on purpose: its
   * timer does not keep a Node event loop alive, so a hung request in
   * a test (or any non-browser host) would exit the process before the
   * timeout fired instead of aborting. In the browser the behaviour is
   * identical. The caller must call `cancel()` when the request
   * settles. Same pattern as `identityJson` in identity-verify.mjs.
   */
  function abortTimeout(ms) {
    if (typeof AbortController === 'undefined') return { signal: undefined, cancel: () => {} };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    return { signal: ctrl.signal, cancel: () => clearTimeout(timer) };
  }

  /**
   * State-machine re-entrancy guard: a flow is already in flight while
   * the state is `connecting` / `verifying` / `pairing`. Every entry
   * point checks this synchronously before its first await, so a second
   * concurrent connect / restore / verify call returns false instead of
   * starting a duplicate handshake. Button-hiding in render() is only
   * the visual half of this; the guard is the real one.
   */
  function isBusy() {
    return state === 'connecting' || state === 'verifying' || state === 'pairing';
  }

  function clearCredential() {
    credential = null;
    session = null;
  }

  /** Record a revocation outcome and re-render the current state. */
  function setRevocation(value) {
    revocation = value;
    onStateChange(state, context());
  }

  /**
   * Record the latest GET /api/owner/authorization result for the shown
   * (account, agent), as reported by the page — the fourth status source.
   * Accepts null (server state not confirmed) or
   * { authorized, role, roles, agentId, authorizedAt, expiresAt, scope,
   * expired }. Re-renders only when the value actually changed: the page
   * calls this from its own render path, so an unconditional re-render
   * would loop (report → render → report).
   */
  function setAuthorizationStatus(value) {
    const next =
      value && typeof value === 'object'
        ? {
            authorized: value.authorized ?? null,
            role: value.role ?? null,
            roles: Array.isArray(value.roles) ? [...value.roles] : null,
            agentId: value.agentId ?? null,
            authorizedAt: value.authorizedAt ?? null,
            expiresAt: value.expiresAt ?? null,
            scope: value.scope ?? null,
            expired: value.expired ?? false,
          }
        : null;
    const same =
      (authorization === null && next === null) ||
      (authorization !== null &&
        next !== null &&
        authorization.authorized === next.authorized &&
        authorization.role === next.role &&
        JSON.stringify(authorization.roles ?? null) === JSON.stringify(next.roles ?? null) &&
        String(authorization.agentId ?? '') === String(next.agentId ?? '') &&
        authorization.authorizedAt === next.authorizedAt &&
        authorization.expiresAt === next.expiresAt &&
        authorization.scope === next.scope &&
        authorization.expired === next.expired);
    if (same) return;
    authorization = next;
    onStateChange(state, context());
  }

  /**
   * Revoke one session by its bearer token through the existing T4 endpoint.
   * The endpoint revokes only the session named by the presented credential,
   * so this can never revoke another user's session. Returns 'confirmed'
   * only when the server durably confirmed it, otherwise 'unconfirmed'.
   * Never throws; a hung request is aborted after 10 s.
   */
  async function revokeToken(token) {
    const bound = abortTimeout(10_000);
    try {
      const { status, body } = await apiJson('/api/session/revoke', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({}),
        ...(bound.signal ? { signal: bound.signal } : {}),
      });
      return status === 200 && body?.ok === true && body?.revoked === true ? 'confirmed' : 'unconfirmed';
    } catch {
      return 'unconfirmed';
    } finally {
      bound.cancel();
    }
  }

  /**
   * Attempt the server-side revocation of a session whose local credential
   * was already cleared. Runs in the background: the caller must clear the
   * credential and set the new state first, so the UI updates immediately
   * and the wallet event is never blocked. The outcome is recorded in the
   * context (`revocation`: 'pending' → 'confirmed' | 'unconfirmed') so the
   * UI can show whether the server confirmed it.
   */
  async function revokeOldSession(token) {
    if (token === null) return;
    setRevocation('pending');
    setRevocation(await revokeToken(token));
  }

  async function api(path, init) {
    if (!fetchFn) throw new Error(WalletErrors.API_UNREACHABLE);
    // Bound every pairing-API fetch the caller did not already bound:
    // a hung request used to hang `connecting` / `verifying` / `pairing`
    // forever. A caller-supplied signal (revokeToken, authenticatedJson)
    // is never overridden. An abort surfaces as the distinct
    // `api_timeout` code instead of `api_unreachable`.
    const requestInit = init ?? {};
    const hasSignal = requestInit.signal !== undefined && requestInit.signal !== null;
    const bound = hasSignal ? null : abortTimeout(apiTimeoutMs);
    let res;
    try {
      res = await fetchFn(apiUrl(path), bound && bound.signal ? { ...requestInit, signal: bound.signal } : requestInit);
    } catch (err) {
      if (err && err.name === 'AbortError') throw new Error(WalletErrors.API_TIMEOUT);
      throw new Error(WalletErrors.API_UNREACHABLE);
    } finally {
      bound?.cancel();
    }
    return res;
  }

  async function apiJson(path, init) {
    const res = await api(path, init);
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { status: res.status, body };
  }

  /**
   * Authenticated JSON fetch against the pairing API using the live
   * session credential. The token never leaves this closure: the caller
   * gets { status, body } and never sees the credential — the website's
   * wallet pages use this for the authenticated wallet reads
   * (GET /api/wallets, GET /api/wallet). Throws
   * Error('session_unavailable') when there is no live session, so a
   * stale page state can never silently fetch without auth. A 401 from
   * the server (expired / revoked) is returned, not thrown, so the
   * caller can render the reconnect state. The request goes to the
   * same pairing apiBase as every other session call in this module
   * (same origin in the default build).
   */
  async function authenticatedJson(path, init, timeoutMs = 10000) {
    if (!credential) throw new Error(WalletErrors.SESSION_UNAVAILABLE);
    const bound = abortTimeout(timeoutMs);
    try {
      return await apiJson(path, {
        ...(init ?? {}),
        headers: { ...(init?.headers ?? {}), authorization: `Bearer ${credential.token}` },
        ...(bound.signal ? { signal: bound.signal } : {}),
      });
    } finally {
      bound.cancel();
    }
  }

  /** Fetch the server's public config: expected network + default agent id. */
  async function fetchConfig() {
    const { status, body } = await apiJson('/api/config');
    if (status !== 200 || !body || typeof body.network !== 'string') {
      throw new Error(WalletErrors.API_UNREACHABLE);
    }
    return body;
  }

  function expectedChainPrefix(network) {
    // The config network is a CAIP-2 id, `ccd:<first 16 bytes of the
    // genesis hash, hex>`. The wallet's `getSelectedChain()` returns the
    // full 32-byte genesis hash, so the check is a prefix match — the
    // CAIP-2 id is defined as that prefix.
    return network.startsWith('ccd:') ? network.slice(4).toLowerCase() : network.toLowerCase();
  }

  function chainMatchesExpected(chain, network) {
    if (typeof chain !== 'string' || chain.length === 0) return false;
    return chain.toLowerCase().startsWith(expectedChainPrefix(network));
  }

  /**
   * Resolve the account the wallet actually selected/authorized, NOT merely
   * the first connected account. The official Browser Wallet API exposes
   * `getMostRecentlySelectedAccount()` for exactly this; the deprecated
   * `connect()` return value is the next-best official signal. `accounts[0]`
   * is connection-list order and may be a different (e.g. provider) wallet —
   * it is never used when more than one account is connected.
   */
  async function resolveSelectedAccount(connected) {
    if (!provider) return { ok: false, reason: WalletErrors.WALLET_UNAVAILABLE };
    let accounts;
    try {
      // A locked wallet may leave requestAccounts() hanging; bound it
      // like every other provider call instead of hanging `connecting`.
      accounts = await withTimeout(provider.requestAccounts(), providerTimeoutMs, WalletErrors.PROVIDER_TIMEOUT);
    } catch (err) {
      if (isTimeoutError(err, WalletErrors.PROVIDER_TIMEOUT)) {
        return { ok: false, reason: WalletErrors.PROVIDER_TIMEOUT };
      }
      return { ok: false, reason: WalletErrors.CONNECTION_REJECTED };
    }
    if (!Array.isArray(accounts) || accounts.length === 0 || typeof accounts[0] !== 'string') {
      return { ok: false, reason: WalletErrors.NO_ACCOUNT };
    }
    let selected = null;
    if (typeof provider.getMostRecentlySelectedAccount === 'function') {
      try {
        const s = await withTimeout(
          provider.getMostRecentlySelectedAccount(),
          providerTimeoutMs,
          WalletErrors.PROVIDER_TIMEOUT,
        );
        if (typeof s === 'string' && s.length > 0) selected = s;
      } catch {
        // Selector unavailable (or timed out): fall through to the
        // fail-closed rules below — a single connected account is still
        // unambiguous, several are not. Never guess.
        selected = null;
      }
    }
    if (selected === null && typeof connected === 'string' && connected.length > 0) {
      selected = connected;
    }
    if (selected === null) {
      // Unambiguous only when exactly one account is connected. Otherwise
      // fail closed rather than guessing which account the operator chose.
      if (accounts.length === 1) selected = accounts[0];
      else return { ok: false, reason: WalletErrors.ACCOUNT_SELECTION_UNAVAILABLE };
    }
    if (!accounts.includes(selected)) {
      return { ok: false, reason: WalletErrors.ACCOUNT_SELECTION_MISMATCH };
    }
    return { ok: true, account: selected, accounts };
  }

  function subscribeEvents() {
    // Idempotent: drop any listeners from a previous subscribe first.
    // A reconnect after a provider event cleared the session does not
    // unsubscribe (only disconnect()/dispose() do), so without this a
    // second connectWallet() would leave two handlers per event on the
    // same provider. Unsubscribing first keeps exactly one listener per
    // event per connection manager, and never touches the session.
    unsubscribeEvents();
    if (!provider || typeof provider.on !== 'function') return;
    const onAccountChanged = (accountAddress) => {
      void onAccountChangedAsync(accountAddress);
    };
    const onAccountDisconnected = () => {
      void onAccountDisconnectedAsync();
    };
    const onChainChanged = (chain) => {
      void onChainChangedAsync(chain);
    };
    provider.on('accountChanged', onAccountChanged);
    provider.on('accountDisconnected', onAccountDisconnected);
    provider.on('chainChanged', onChainChanged);
    listeners.push(['accountChanged', onAccountChanged]);
    listeners.push(['accountDisconnected', onAccountDisconnected]);
    listeners.push(['chainChanged', onChainChanged]);
  }

  function unsubscribeEvents() {
    // Safe to call repeatedly: with no listeners registered the loop is
    // a no-op, and a missing removeListener still clears the tracking
    // array. A throw from one removal never stops the rest.
    if (!provider || typeof provider.removeListener !== 'function') {
      listeners.length = 0;
      return;
    }
    for (const [event, fn] of listeners) {
      try {
        provider.removeListener(event, fn);
      } catch {
        /* best effort on teardown */
      }
    }
    listeners.length = 0;
  }

  async function onAccountChangedAsync(accountAddress) {
    // A new account is not the old session's account: clear it immediately,
    // require a fresh challenge and verification. Never auto-pair the new
    // account. The old session is also revoked server-side in the
    // background (revokeOldSession); the UI shows the outcome.
    const oldToken = credential?.token ?? null;
    clearCredential();
    if (typeof accountAddress === 'string' && accountAddress.length > 0) {
      wallet = wallet ? { ...wallet, account: accountAddress } : { account: accountAddress, chain: '', agentId: '', network: '' };
    }
    setState('connected-unverified', null, 'account_changed');
    void revokeOldSession(oldToken);
  }

  async function onAccountDisconnectedAsync() {
    const oldToken = credential?.token ?? null;
    clearCredential();
    setState('disconnected', null, 'wallet_disconnected');
    void revokeOldSession(oldToken);
  }

  async function onChainChangedAsync(chain) {
    // A network change invalidates the authenticated context immediately,
    // and the old session is revoked server-side in the background.
    const oldToken = credential?.token ?? null;
    clearCredential();
    if (wallet && !chainMatchesExpected(chain, wallet.network)) {
      setState('disconnected', WalletErrors.WRONG_NETWORK, 'network_changed');
      void revokeOldSession(oldToken);
      return;
    }
    setState('connected-unverified', null, 'network_changed');
    void revokeOldSession(oldToken);
  }

  // ── Public API ────────────────────────────────────────────────────────────

  /** Detect the extension, connect, and validate the Testnet account/chain. */
  async function connectWallet() {
    // Re-entrancy guard: a second concurrent connect (programmatic, or
    // the separately-wired header Reconnect button) returns immediately.
    if (isBusy()) return false;
    setState('connecting');
    let detected;
    try {
      detected = await detectProvider(timeoutMs);
    } catch (err) {
      if (err instanceof Error && err.message === WalletErrors.HELPER_MISSING) {
        setState('unavailable', WalletErrors.HELPER_MISSING);
      } else {
        setState('unavailable', WalletErrors.WALLET_UNAVAILABLE);
      }
      return false;
    }
    provider = detected;
    let connected;
    try {
      connected = await withTimeout(provider.connect(), providerTimeoutMs, WalletErrors.PROVIDER_TIMEOUT);
    } catch (err) {
      if (isTimeoutError(err, WalletErrors.PROVIDER_TIMEOUT)) {
        setState('disconnected', WalletErrors.PROVIDER_TIMEOUT);
      } else {
        setState('disconnected', WalletErrors.CONNECTION_REJECTED);
      }
      return false;
    }
    // `connect()` is deprecated and may return undefined even when
    // `requestAccounts()` succeeds. It is only used as a selection signal,
    // never as the sole source of truth. Do not treat undefined as rejection
    // here; resolveSelectedAccount() below requires an unambiguous account.
    const resolved = await resolveSelectedAccount(connected);
    if (!resolved.ok) {
      setState('disconnected', resolved.reason);
      return false;
    }
    const account = resolved.account;
    let chain;
    try {
      chain = await withTimeout(provider.getSelectedChain(), providerTimeoutMs, WalletErrors.PROVIDER_TIMEOUT);
    } catch (err) {
      if (isTimeoutError(err, WalletErrors.PROVIDER_TIMEOUT)) {
        setState('disconnected', WalletErrors.PROVIDER_TIMEOUT);
      } else {
        setState('disconnected', WalletErrors.WALLET_UNAVAILABLE);
      }
      return false;
    }
    let config;
    try {
      config = await fetchConfig();
    } catch (err) {
      setState('error', err instanceof Error ? err.message : WalletErrors.API_UNREACHABLE);
      return false;
    }
    if (!chainMatchesExpected(chain, config.network)) {
      setState('disconnected', WalletErrors.WRONG_NETWORK);
      return false;
    }
    wallet = {
      account,
      chain,
      agentId: typeof config.defaultAgentId === 'string' ? config.defaultAgentId : '1004',
      network: config.network,
    };
    subscribeEvents();
    setState('connected-unverified');
    return true;
  }

  /** Challenge → sign → verify ownership → pair → validate the session. */
  async function verifyAndPair() {
    if (!provider || !wallet) {
      setState('error', WalletErrors.WALLET_UNAVAILABLE);
      return false;
    }
    // Re-entrancy guard: pairing is already in flight.
    if (isBusy()) return false;
    setState('verifying');
    let challengeRes;
    try {
      challengeRes = await apiJson('/api/challenge', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agentId: wallet.agentId }),
      });
    } catch (err) {
      setState('error', err instanceof Error ? err.message : WalletErrors.API_UNREACHABLE);
      return false;
    }
    if (challengeRes.status !== 200 || !challengeRes.body || typeof challengeRes.body.message !== 'string') {
      setState('connected-unverified', WalletErrors.CHALLENGE_FAILED);
      return false;
    }
    challenge = { message: challengeRes.body.message, expiresAt: challengeRes.body.expiresAt };
    // The UI reads `challenge` from the context to display the purpose and
    // the wallet context while the wallet prompts for the signature.
    setState('verifying');
    let signature;
    try {
      // Bounded, but long: signing waits on the human approving the
      // prompt. A timeout is a provider timeout, not a rejection.
      signature = await withTimeout(
        provider.signMessage(wallet.account, challengeRes.body.message),
        signTimeoutMs,
        WalletErrors.PROVIDER_TIMEOUT,
      );
    } catch (err) {
      if (isTimeoutError(err, WalletErrors.PROVIDER_TIMEOUT)) {
        setState('connected-unverified', WalletErrors.PROVIDER_TIMEOUT);
      } else {
        setState('connected-unverified', WalletErrors.SIGNATURE_REJECTED);
      }
      return false;
    }
    let verifyRes;
    try {
      verifyRes = await apiJson('/api/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          challengeId: challengeRes.body.challengeId,
          walletAddress: wallet.account,
          signature,
        }),
      });
    } catch (err) {
      // Transport failure (including the api() timeout) used to reject
      // the whole flow unhandled; surface it as connected-unverified
      // with the distinct code instead.
      setState(
        'connected-unverified',
        isTimeoutError(err, WalletErrors.API_TIMEOUT) ? WalletErrors.API_TIMEOUT : WalletErrors.OWNERSHIP_FAILED,
      );
      return false;
    }
    if (verifyRes.status !== 200 || !verifyRes.body || verifyRes.body.ok !== true) {
      setState('connected-unverified', WalletErrors.OWNERSHIP_FAILED);
      return false;
    }
    setState('pairing');
    let pairRes;
    try {
      pairRes = await apiJson('/api/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          agentId: wallet.agentId,
          challengeId: challengeRes.body.challengeId,
          walletAddress: wallet.account,
          signature,
        }),
      });
    } catch (err) {
      setState(
        'connected-unverified',
        isTimeoutError(err, WalletErrors.API_TIMEOUT) ? WalletErrors.API_TIMEOUT : WalletErrors.PAIRING_FAILED,
      );
      return false;
    }
    if (pairRes.status !== 200 || !pairRes.body || pairRes.body.ok !== true) {
      const reason = pairRes.body?.error;
      if (reason === 'agent_rejected' || reason === 'untrusted_agent') {
        setState('connected-unverified', WalletErrors.IDENTITY_NOT_TRUSTED);
      } else {
        setState('connected-unverified', WalletErrors.PAIRING_FAILED);
      }
      return false;
    }
    if (!pairRes.body.session || typeof pairRes.body.session.secret !== 'string') {
      // Paired, but no session was issued: never show an authenticated state.
      setState('connected-unverified', WalletErrors.SESSION_UNAVAILABLE);
      return false;
    }
    credential = {
      id: pairRes.body.session.id,
      secret: pairRes.body.session.secret,
      token: `${pairRes.body.session.id}.${pairRes.body.session.secret}`,
      expiresAt: pairRes.body.session.expiresAt,
    };
    revocation = null;
    // Validate the returned session against the server before trusting it.
    const valid = await validateSession();
    if (!valid) return false;
    setState('session-active');
    return true;
  }

  /** Re-validate the current session against the server. */
  async function validateSession() {
    if (!credential) {
      setState('disconnected', WalletErrors.SESSION_UNAVAILABLE);
      return false;
    }
    let status;
    let body;
    try {
      ({ status, body } = await apiJson('/api/session', {
        method: 'GET',
        headers: { authorization: `Bearer ${credential.token}` },
      }));
    } catch (err) {
      // Transport failure (including the api() timeout) used to reject
      // the whole verifyAndPair flow unhandled. The session is not
      // validated, so clear it and report the transport code.
      clearCredential();
      setState('error', err instanceof Error ? err.message : WalletErrors.SESSION_VALIDATION_FAILED);
      return false;
    }
    if (status === 401) {
      const err = body?.error;
      clearCredential();
      if (err === 'session_revoked') setState('session-revoked', WalletErrors.SESSION_UNAVAILABLE);
      else setState('session-expired', WalletErrors.SESSION_UNAVAILABLE);
      return false;
    }
    if (status !== 200 || !body || body.authenticated !== true || !body.session) {
      clearCredential();
      setState('error', WalletErrors.SESSION_VALIDATION_FAILED);
      return false;
    }
    const s = body.session;
    if (
      s.id !== credential.id ||
      s.walletAddress !== wallet?.account ||
      s.agentId !== wallet?.agentId ||
      s.network !== wallet?.network ||
      typeof s.expiresAt !== 'number'
    ) {
      clearCredential();
      setState('error', WalletErrors.SESSION_VALIDATION_FAILED);
      return false;
    }
    session = {
      id: s.id,
      walletAddress: s.walletAddress,
      agentId: s.agentId,
      network: s.network,
      pairingId: s.pairingId,
      status: s.status,
      createdAt: s.createdAt,
      expiresAt: s.expiresAt,
      remainingSeconds: s.remainingSeconds,
    };
    return true;
  }

  /**
   * Full flow: connect the wallet, then verify and pair — unless this
   * connection is owner-only (`pairOnConnect:false`), in which case the
   * account stays `connected-unverified` and NO pairing endpoint is touched.
   */
  async function connect() {
    // Re-entrancy guard: a flow is already in flight.
    if (isBusy()) return false;
    const okWallet = await connectWallet();
    if (!okWallet) return false;
    let paired = true;
    if (pairOnConnect) paired = await verifyAndPair();
    // Re-read the server-side Path S record after every connect/pair, so
    // the identity row shows the stored record without a Verify click or
    // a reload. A failure here changes nothing: the wallet state stands
    // and the identity just stays unread until the next refresh.
    if (wallet) await refreshIdentityStatus({ agentTokenId: Number(wallet.agentId) });
    return paired;
  }

  /**
   * Load-time silent restore: re-derive the wallet from the extension
   * provider after a refresh or relog, WITHOUT `provider.connect()` and
   * WITHOUT re-pairing.
   *
   * Mechanism (the only one that exists — neither @concordium/web-sdk
   * 12.0.2 nor the vendored @concordium/browser-wallet-api-helpers 3.3.0
   * exposes a reconnect/session API): `detectConcordiumProvider` →
   * `requestAccounts()` → `getMostRecentlySelectedAccount()` →
   * `getSelectedChain()`, then the same `fetchConfig()` + chain-prefix
   * check `connectWallet()` runs. When the extension is still connected
   * to this site, `requestAccounts()` returns the authorized accounts
   * without a prompt; when it is not (never connected, locked, or the
   * user revoked access) it returns empty / throws, and this fails
   * gracefully: state stays `disconnected` with the existing honest
   * code, no prompt loop, no spurious error surfaced beyond the code
   * in the context. Nothing is read from storage — there is nothing
   * stored to read; the provider is the only source of truth, and a
   * stored address alone would never count as proof of connection.
   *
   * On success the state is `connected-unverified` (the pairing bearer
   * is memory-only by design and cannot be restored) and the existing
   * `refreshIdentityStatus()` re-reads the server-side Path S record
   * (90-day TTL), so a VERIFIED identity re-renders without a new
   * signature. One user click on Connect then re-runs the full flow
   * to `session-active`. Never throws.
   */
  async function restoreWallet() {
    try {
      if (state !== 'disconnected' && state !== 'unavailable' && state !== 'error') return false;
      // Claim the busy state synchronously: a click during the restore
      // hits the connect() guard instead of starting a second handshake.
      setState('connecting');
      let detected;
      try {
        detected = await detectProvider(timeoutMs);
      } catch (err) {
        if (err instanceof Error && err.message === WalletErrors.HELPER_MISSING) {
          setState('disconnected', WalletErrors.HELPER_MISSING);
        } else {
          setState('disconnected', WalletErrors.WALLET_UNAVAILABLE);
        }
        return false;
      }
      provider = detected;
      // No provider.connect(): a silent restore must never prompt.
      const resolved = await resolveSelectedAccount();
      if (!resolved.ok) {
        setState('disconnected', resolved.reason);
        return false;
      }
      const account = resolved.account;
      let chain;
      try {
        chain = await withTimeout(provider.getSelectedChain(), providerTimeoutMs, WalletErrors.PROVIDER_TIMEOUT);
      } catch (err) {
        if (isTimeoutError(err, WalletErrors.PROVIDER_TIMEOUT)) {
          setState('disconnected', WalletErrors.PROVIDER_TIMEOUT);
        } else {
          setState('disconnected', WalletErrors.WALLET_UNAVAILABLE);
        }
        return false;
      }
      let config;
      try {
        config = await fetchConfig();
      } catch (err) {
        setState('disconnected', err instanceof Error ? err.message : WalletErrors.API_UNREACHABLE);
        return false;
      }
      if (!chainMatchesExpected(chain, config.network)) {
        setState('disconnected', WalletErrors.WRONG_NETWORK);
        return false;
      }
      wallet = {
        account,
        chain,
        agentId: typeof config.defaultAgentId === 'string' ? config.defaultAgentId : '1004',
        network: config.network,
      };
      subscribeEvents();
      setState('connected-unverified');
      // Re-read the server-side VERIFIED record (90-day TTL) without a
      // new signature. A failure here changes nothing: the wallet is
      // restored, the identity just stays unread until the next refresh.
      await refreshIdentityStatus({ agentTokenId: Number(wallet.agentId) });
      return true;
    } catch {
      // Final guard: a restore must never reject into the page's load
      // path (e.g. a provider event-subscription throw). The wallet
      // simply stays disconnected; the user can still click Connect.
      if (state === 'connecting') setState('disconnected', WalletErrors.WALLET_UNAVAILABLE);
      return false;
    }
  }

  /**
   * Explicit disconnect: revoke the server session first, wait for the
   * durable response, then clear the credential and the UI state. A revoke
   * failure is reported honestly — the UI must not claim the server session
   * was revoked when it was not.
   */
  async function disconnect() {
    let revokeError = null;
    if (credential) {
      // The explicit disconnect waits for the durable server confirmation
      // before reporting success (unlike the background event revokes).
      // Show the pending revocation immediately so both buttons hide
      // while the revoke is in flight (see the button table in render).
      setRevocation('pending');
      const outcome = await revokeToken(credential.token);
      revocation = outcome;
      if (outcome !== 'confirmed') revokeError = WalletErrors.REVOKE_FAILED;
    }
    clearCredential();
    challenge = null;
    identity = null;
    unsubscribeEvents();
    // The Browser Wallet provides no dApp disconnect method: the extension
    // itself stays connected. Only this site's session is revoked/cleared.
    if (revokeError) {
      setState('disconnected', revokeError, 'revoke_failed_local_cleared');
    } else {
      setState('disconnected');
    }
    return revokeError === null;
  }

  /** Re-check the session (expiry/revocation detection for the UI). */
  async function refreshSession() {
    if (!credential) {
      setState('disconnected', WalletErrors.SESSION_UNAVAILABLE);
      return false;
    }
    return validateSession();
  }

  /**
   * Path S owner-identity verification — an explicit step AFTER a
   * successful owner connect. The connect flow above is untouched: this
   * never runs inside connect() and never changes the wallet state
   * machine; it only updates `identity` in the context and re-renders.
   *
   * Requires a connected wallet (`session-active`, or
   * `connected-unverified` for owner-only connections). Binds the proof
   * to (account, agentTokenId, role, network) — never to the pairing
   * session, which is broken at main (audit A2, still open). A VERIFIED
   * result proves control of the account only; it grants nothing.
   */
  async function verifyOwnerIdentity({ agentTokenId, role }) {
    if (!provider || !wallet) {
      identity = {
        status: 'UNVERIFIED',
        role: role ?? null,
        agentTokenId: agentTokenId ?? null,
        verifiedAt: null,
        verificationExpiresAt: null,
        lastError: WalletErrors.IDENTITY_REQUIRES_CONNECTION,
        explanation: 'Connect the owner wallet first.',
      };
      onStateChange(state, context());
      return false;
    }
    if (state !== 'session-active' && state !== 'connected-unverified') {
      identity = {
        status: 'UNVERIFIED',
        role: role ?? null,
        agentTokenId: agentTokenId ?? null,
        verifiedAt: null,
        verificationExpiresAt: null,
        lastError: WalletErrors.IDENTITY_REQUIRES_CONNECTION,
        explanation: 'Connect the owner wallet first.',
      };
      onStateChange(state, context());
      return false;
    }
    // NOTE: the identity client names this parameter `fetchImpl`, not
    // `fetchFn` — passing the wrong name silently falls back to the global
    // fetch (same-origin in a browser, a throw in tests). Caught by the
    // identity-role-binding wiring test, 2026-11-29.
    const out = await runIdentityVerification({
      fetchImpl: fetchFn,
      base: identityApiBase,
      provider,
      account: wallet.account,
      agentTokenId,
      role,
    });
    identity = {
      status: out.status,
      role: role ?? null,
      agentTokenId: agentTokenId ?? null,
      verifiedAt: out.verifiedAt ?? null,
      verificationExpiresAt: out.verificationExpiresAt ?? null,
      lastError: out.ok ? null : (out.reasonCode ?? 'identity_failed'),
      explanation: out.explanation ?? null,
    };
    onStateChange(state, context());
    return out.ok;
  }

  /** Re-read the facilitator's verification status for this account. */
  async function refreshIdentityStatus({ agentTokenId }) {
    if (!wallet) return false;
    try {
      const { status, body } = await fetchIdentityStatus(fetchFn, identityApiBase, {
        account: wallet.account,
        agentTokenId,
      });
      if (status !== 200 || !body || typeof body.status !== 'string') return false;
      identity = {
        status: body.status,
        role: body.role ?? identity?.role ?? null,
        agentTokenId,
        verifiedAt: body.verifiedAt ?? null,
        verificationExpiresAt: body.verificationExpiresAt ?? null,
        lastError: body.reasonCode ?? null,
        explanation: identity?.explanation ?? null,
      };
      onStateChange(state, context());
      return true;
    } catch {
      return false;
    }
  }

  /** Remove all event listeners and clear the credential. */
  function dispose() {
    unsubscribeEvents();
    clearCredential();
    provider = null;
    wallet = null;
    challenge = null;
    identity = null;
    revocation = null;
    setState('disconnected');
  }

  function getState() {
    return state;
  }

  function getContext() {
    return context();
  }

  return {
    connect,
    connectWallet,
    restoreWallet,
    verifyAndPair,
    disconnect,
    refreshSession,
    validateSession,
    verifyOwnerIdentity,
    refreshIdentityStatus,
    setAuthorizationStatus,
    authenticatedJson,
    dispose,
    getState,
    getContext,
  };
}

// ── UI binding ──────────────────────────────────────────────────────────────

/**
 * Wire a connection to the page's Connect Wallet elements.
 *
 * The state machine is the single source of truth for the whole Wallet UI:
 * every transition re-renders the status element, shows exactly one action
 * button, and calls `opts.onStateChange` so the page can sync its own
 * status/badge/fields from the same (state, context) pair. The Connect
 * button is hidden while a session is active, while a wallet is
 * connected without a session, or while a flow is in progress (so
 * a second click cannot start a duplicate request); the Disconnect button
 * is shown while a session is active or a wallet is connected without
 * one (there is nothing to revoke otherwise). `opts.fetchFn` /
 * `opts.detectProvider` exist for tests.
 *
 * @param {object} els
 * @param {HTMLElement} els.connectButton the Connect Wallet button.
 * @param {HTMLElement} [els.disconnectButton] the Disconnect button.
 * @param {HTMLElement} [els.statusEl] an element that shows the state + server data.
 * @param {object} [opts]
 * @param {string} [opts.apiBase] API origin; '' means same origin.
 * @param {number} [opts.timeoutMs] provider-detection timeout.
 * @param {number} [opts.providerTimeoutMs] timeout for provider calls
 *        that need no user interaction (forwarded).
 * @param {number} [opts.signTimeoutMs] timeout for `signMessage`
 *        (forwarded).
 * @param {number} [opts.apiTimeoutMs] timeout for pairing-API fetches
 *        without a caller-supplied signal (forwarded).
 * @param {function} [opts.fetchFn] fetch implementation (tests).
 * @param {function} [opts.detectProvider] provider detector (tests).
 * @param {function} [opts.onStateChange] called with (state, context) on every transition.
 * @param {boolean} [opts.pairOnConnect] forwarded to createWalletConnection.
 */
/**
 * Compute the global-header wallet control view for a state + context.
 * Pure (no DOM): the page applies the returned view to the header.
 * The header is the single place for the Connect/Disconnect control; the
 * Wallet page shows session info only. The view is derived from the same
 * (state, ctx) the Wallet page reads, so the header and the page can never
 * disagree. Exactly one control is shown at a time:
 *   disconnected            'connect'   (Connect Wallet)
 *   connecting/verifying/   'loading'   (stage label, disabled)
 *   pairing
 *   session-active /        'connected' (short address; Disconnect lives
 *   connected-unverified    in the header popover). A restored wallet
 *                           is connected even without a pairing session,
 *                           so it must never show "Connect Wallet".
 *                           The view also carries `pairingState`
 *                           ('paired' / 'not-paired' / null) so the
 *                           popover can show the pairing state, not just
 *                           account/network/agent.
 *   revocation pending      'loading'   ('Disconnecting…', disabled)
 *   revocation confirmed    'connect'   (back to Connect Wallet)
 *   revocation unconfirmed  'warning'   (warning pill; the popover offers
 *                                        a Reconnect, the only path to a
 *                                        fresh session that can be revoked)
 * The short address is the first 4 + last 4 characters, never the full
 * address, so the header fits a 390px viewport.
 */
export function headerWalletView(state, ctx) {
  const busy = state === 'connecting' || state === 'verifying' || state === 'pairing';
  const pendingRevocation = ctx.revocation === 'pending';
  const unconfirmedRevocation = state === 'disconnected' && ctx.revocation === 'unconfirmed';
  const account = ctx.wallet ? ctx.wallet.account : null;
  const network = (ctx.wallet && ctx.wallet.network) || (ctx.session && ctx.session.network) || null;
  const agentId = (ctx.wallet && ctx.wallet.agentId) || (ctx.session && ctx.session.agentId) || null;
  let control = 'connect';
  let loadingText = null;
  if (unconfirmedRevocation) {
    control = 'warning';
  } else if (pendingRevocation) {
    // A revoke in flight hides both buttons (bindWalletUI does the same),
    // even though the state is still 'session-active' until it confirms.
    control = 'loading';
    loadingText = 'Disconnecting…';
  } else if (state === 'session-active' || state === 'connected-unverified') {
    // A restored wallet is connected even without a pairing session:
    // the header shows the connected address, never "Connect Wallet".
    control = 'connected';
  } else if (state === 'connecting') {
    control = 'loading';
    loadingText = 'Connecting…';
  } else if (state === 'verifying') {
    control = 'loading';
    loadingText = 'Verifying…';
  } else if (state === 'pairing') {
    control = 'loading';
    loadingText = 'Pairing…';
  }
  return {
    control,
    loadingText,
    account,
    network,
    agentId,
    // Pairing state for the header popover: 'paired' only while a session
    // is active; 'not-paired' while the wallet is connected without one.
    pairingState:
      state === 'session-active' ? 'paired' : state === 'connected-unverified' ? 'not-paired' : null,
    shortAddress: account ? `${account.slice(0, 4)}…${account.slice(-4)}` : null,
    // The popover shows the warning and the Reconnect button only in the
    // unconfirmed state. The Disconnect button itself is owned by
    // bindWalletUI (visible when session-active, visible-but-disabled
    // when unconfirmed).
    showWarning: unconfirmedRevocation,
    showReconnect: unconfirmedRevocation,
  };
}

/**
 * Session-note copy for the Wallet page, for a state + context.
 * Pure (no DOM): the page applies the returned text to the session note.
 * The note must never tell a connected wallet to tap Connect Wallet:
 *   disconnected            default note (tap Connect in the header)
 *   connected-unverified    wallet connected; pairing is a separate step.
 *                           A failed pairing attempt surfaces its real
 *                           failure code (ctx.lastError), never a generic
 *                           "pairing not verified" + another Connect tap.
 *   session-active          extension stays connected; Disconnect revokes
 *                           only this site's session.
 *   revocation unconfirmed  server did not confirm the revocation.
 */
export function walletSessionNote(state, ctx) {
  if (state === 'session-active') {
    return 'The wallet extension stays connected; only this site\u2019s session is revoked on Disconnect.';
  }
  if (state === 'connected-unverified') {
    if (ctx.lastError) {
      return `Wallet connected, but the last pairing attempt failed (code: ${ctx.lastError}). Pairing is a separate step from connecting; the wallet itself is still connected.`;
    }
    return 'Wallet connected. No pairing session yet \u2014 pairing is a separate step from connecting; the wallet itself stays connected.';
  }
  if (state === 'disconnected' && ctx.revocation === 'unconfirmed') {
    return 'Disconnected locally, but the server did not confirm the revocation. The session may still be active on the server; reconnect and disconnect again, or wait for it to expire.';
  }
  return 'Connect your Concordium Browser Wallet using the Connect Wallet button in the global header above to verify ownership and open an AgentTrust session on Testnet. No balance is shown \u2014 it is not fetched from the chain. Agent payments are signed by each agent\'s own key, never by this wallet.';
}

/**
 * Four separate Wallet-page statuses, each from its own source. Pure (no DOM).
 * This replaces the old single "CONNECTED — UNVERIFIED" badge, which folded
 * three different facts (extension connected, no Path S record, no pairing
 * session) into one label:
 *
 *   wallet    — the Browser Wallet extension connection ONLY. CONNECTED
 *               says the extension is connected on Testnet; it says
 *               nothing about pairing or identity.
 *   identity  — the Path S record for (account, agent) from the
 *               facilitator (`/identity/status`). VERIFIED proves control
 *               of the account only — not KYC, not permission, not
 *               ownership by itself. REJECTED means the last attempt was
 *               rejected (still unverified); UNVERIFIED means no verified
 *               record. The record's role/agent/verifiedAt/expiresAt are
 *               carried alongside so the page can show them.
 *   pairing   — the pairing session ONLY (POST /api/challenge →
 *               /api/verify → /api/pair, validated by GET /api/session).
 *               ACTIVE / IN PROGRESS / NOT PAIRED / FAILED / EXPIRED /
 *               REVOKED / NONE. A FAILED attempt carries its real failure
 *               code and never downgrades the wallet status.
 *   Authorization is deliberately NOT derived here: it comes from GET
 *   /api/owner/authorization on the page — see authorizationStatusLabel()
 *   and setAuthorizationStatus() on the connection, which feeds it into
 *   the context so the status block and the page agree.
 */
export function deriveWalletStatuses(state, ctx = {}) {
  const walletConnected =
    state === 'session-active' ||
    state === 'connected-unverified' ||
    state === 'verifying' ||
    state === 'pairing';
  const wallet =
    state === 'connecting'
      ? {
          value: 'CONNECTING',
          source: 'Browser Wallet extension connection',
          detail: 'Detecting the wallet extension…',
        }
      : state === 'unavailable'
        ? {
            value: 'UNAVAILABLE',
            source: 'Browser Wallet extension connection',
            detail: 'No Concordium Wallet extension detected.',
          }
        : state === 'error'
          ? {
              value: 'ERROR',
              source: 'Browser Wallet extension connection',
              detail: ctx.lastError ? `Connection error (${ctx.lastError}).` : 'Connection error.',
            }
          : walletConnected
            ? {
                value: 'CONNECTED',
                source: 'Browser Wallet extension connection',
                detail: 'Extension connected on Testnet. Says nothing about pairing or identity.',
              }
            : {
                value: 'DISCONNECTED',
                source: 'Browser Wallet extension connection',
                detail: 'No wallet connected. Use Connect Wallet in the header above.',
              };

  const id = ctx.identity ?? null;
  const identity =
    id && id.status === 'VERIFIED'
      ? {
          value: 'VERIFIED',
          source: 'Path S identity record (facilitator /identity/status)',
          role: id.role ?? null,
          agentTokenId: id.agentTokenId ?? null,
          verifiedAt: id.verifiedAt ?? null,
          verificationExpiresAt: id.verificationExpiresAt ?? null,
          detail: 'Proves control of this account only — not KYC, not permission, not ownership by itself.',
        }
      : id && id.status === 'REJECTED'
        ? {
            value: 'REJECTED',
            source: 'Path S identity record (facilitator /identity/status)',
            role: id.role ?? null,
            agentTokenId: id.agentTokenId ?? null,
            verifiedAt: null,
            verificationExpiresAt: null,
            detail: `Unverified — the last verification attempt was rejected${id.lastError ? ` (${id.lastError})` : ''}.`,
          }
        : {
            value: 'UNVERIFIED',
            source: 'Path S identity record (facilitator /identity/status)',
            role: id?.role ?? null,
            agentTokenId: id?.agentTokenId ?? null,
            verifiedAt: null,
            verificationExpiresAt: null,
            detail: 'No verified Path S record for this account on this agent.',
          };

  const pairing =
    state === 'session-active'
      ? {
          value: 'ACTIVE',
          source: 'Pairing session (GET /api/session)',
          detail: 'Session validated against the pairing server.',
        }
      : state === 'verifying' || state === 'pairing'
        ? {
            value: 'IN PROGRESS',
            source: 'Pairing session (GET /api/session)',
            detail: 'Pairing attempt in flight.',
          }
        : state === 'connected-unverified' && ctx.lastError
          ? {
              value: 'FAILED',
              source: 'Pairing session (POST /api/challenge → /api/verify → /api/pair)',
              code: ctx.lastError,
              detail: `Last pairing attempt failed (code: ${ctx.lastError}). The wallet itself is still connected.`,
            }
          : state === 'connected-unverified'
            ? {
                value: 'NOT PAIRED',
                source: 'Pairing session (GET /api/session)',
                detail: 'Wallet connected; no pairing session yet. Pairing is a separate step from connecting.',
              }
            : state === 'session-expired'
              ? {
                  value: 'EXPIRED',
                  source: 'Pairing session (GET /api/session)',
                  detail: 'The pairing session expired — reconnect to pair again.',
                }
              : state === 'session-revoked'
                ? {
                    value: 'REVOKED',
                    source: 'Pairing session (GET /api/session)',
                    detail: 'The pairing session was revoked on the server.',
                  }
                : {
                    value: 'NONE',
                    source: 'Pairing session (GET /api/session)',
                    detail: 'No pairing session.',
                  };

  return { wallet, identity, pairing };
}

/**
 * Authorization label for one GET /api/owner/authorization result. Pure.
 * The result is the server-side IPC owner-authorization grant for
 * provisioning/permissions — a DIFFERENT system from Path S account-control
 * verification, and a different fact from the Path S role. The label names
 * the grant, states the role the account actually holds for the agent, and
 * never labels an operator as an owner: an operator with an AUTHORIZED
 * grant is shown as "AUTHORIZED" + "role: operator", never "OWNER".
 */
export function authorizationStatusLabel(auth = {}) {
  const role = auth.role ?? null;
  // R-M06: an account can hold both roles (3o2g… is token-owner AND
  // operator for 1500). When the caller passes `roles`, list all of them;
  // otherwise fall back to the single `role`.
  const roles = Array.isArray(auth.roles) && auth.roles.length ? auth.roles : role ? [role] : [];
  const agentId = auth.agentId ?? null;
  const agentText = agentId !== null && agentId !== undefined && agentId !== '' ? `agent #${agentId}` : 'this agent';
  const roleText =
    roles.length > 1
      ? `roles from the verified role table (1004/1500 only) for this account on ${agentText}: ${roles.join(' + ')} (this account holds both roles).`
      : roles[0] === 'operator'
        ? `role from the verified role table (1004/1500 only) for this account on ${agentText}: operator (operator, not owner).`
        : roles[0] === 'token-owner'
          ? `role from the verified role table (1004/1500 only) for this account on ${agentText}: token-owner.`
          : roles[0]
            ? `role from the verified role table (1004/1500 only) for this account on ${agentText}: ${roles[0]}.`
            : `No role in the verified role table (1004/1500 only) for this account on ${agentText}.`;
  // D4: the grant carries an explicit scope and a 90-day expiry. Both are
  // shown whenever the server reported them, so AUTHORIZED is never shown
  // without its scope and its end date.
  const scopeText = typeof auth.scope === 'string' && auth.scope.length > 0 ? ` Scope: ${auth.scope}.` : '';
  const expiryText =
    typeof auth.expiresAt === 'number'
      ? ` Expires ${new Date(auth.expiresAt * 1000).toISOString()} (90 days from authorization).`
      : '';
  if (auth.authorized === true) {
    return {
      value: 'AUTHORIZED',
      role,
      roles,
      agentId,
      detail:
        `Server-side IPC owner-authorization grant for ${agentText} provisioning/permissions ` +
        `(GET /api/owner/authorization). This is NOT identity verification and does NOT prove account control.${scopeText}${expiryText} ${roleText}`,
    };
  }
  if (auth.authorized === false) {
    if (auth.expired === true) {
      return {
        value: 'NOT AUTHORIZED',
        role,
        roles,
        agentId,
        detail:
          `Server state: the IPC owner-authorization grant for ${agentText} expired` +
          `${typeof auth.expiresAt === 'number' ? ` on ${new Date(auth.expiresAt * 1000).toISOString()}` : ''} — it no longer authorizes provisioning or permissions. Re-authorize with a fresh owner signature to renew it (new 90-day grant).${scopeText} ${roleText}`,
      };
    }
    return {
      value: 'NOT AUTHORIZED',
      role,
      roles,
      agentId,
      detail:
        `Server state: this account holds no IPC owner-authorization grant for ${agentText}. ` +
        `This says nothing about identity verification. ${roleText}`,
    };
  }
  return {
    value: 'UNKNOWN',
    role,
    agentId,
    detail:
      `Server authorization state not confirmed for this (account, agent) — the server did not answer ` +
      `GET /api/owner/authorization. ${roleText}`,
  };
}

/**
 * Short account display for the Wallet main summary. The full 50-char
 * address lives in Advanced Details (the diagnostic dump); the summary
 * shows the first/last 4 chars so the line wraps on a 360px viewport.
 */
export function shortAccountAddress(account) {
  if (typeof account !== 'string' || account.length <= 12) return account ?? null;
  return `${account.slice(0, 4)}…${account.slice(-4)}`;
}

/**
 * Short network display for the Wallet main summary. The config carries
 * the CAIP-2 id (`ccd:<first 16 bytes of the genesis hash, hex>`); the
 * summary shows Testnet/Mainnet, the full CAIP-2 value stays in Advanced
 * Details. Anything unrecognised is returned verbatim — never guessed.
 */
export function networkDisplayName(network) {
  if (typeof network !== 'string' || network.length === 0) return null;
  const n = network.trim().toLowerCase();
  if (n === 'ccd:4221332d34e1694168c2a0c0b3fd0f27') return 'Testnet';
  if (n === 'ccd:9dd9ca4d19e9393877d2c44b70f89acb') return 'Mainnet';
  return network;
}

/**
 * One short, scoped explanation for the Authorization row of the Wallet
 * main summary. The value (AUTHORIZED / NOT AUTHORIZED / UNKNOWN) stays
 * in the row; this is its only explanation, and it always names the
 * scope — provisioning for one agent — so AUTHORIZED is never shown
 * without context. The long disclaimer (NOT identity verification, role
 * wording) lives in Advanced Details via authorizationStatusLabel().
 */
export function authorizationShortLabel(auth = {}) {
  const agentId = auth.agentId ?? null;
  const agentText =
    agentId !== null && agentId !== undefined && agentId !== '' ? `Agent #${agentId}` : 'this agent';
  if (auth.authorized === true) return `Provisioning authorization — ${agentText}.`;
  if (auth.authorized === false) return `No provisioning authorization for ${agentText}.`;
  return `Provisioning authorization not confirmed for ${agentText}.`;
}

/**
 * The agent-context line of the Wallet main summary. Agent #1004 here is
 * the page context (defaultAgentId from /api/config), NOT a discovery
 * result and NOT the wallet's only agent: My Agents discovers all of the
 * connected account's agents separately. The role is the Path S role for
 * (account, agent) — operator is shown as Operator, never as an owner.
 */
export function walletAgentContextText(identity = null, agentId = null) {
  const role = identity?.role ?? null;
  const agent = identity?.agentTokenId ?? agentId;
  const roleLabel =
    role === 'operator'
      ? 'Operator'
      : role === 'token-owner'
        ? 'Token-owner'
        : role
          ? String(role)
          : null;
  if (agent !== null && agent !== undefined && agent !== '' && roleLabel) {
    return `Identity verification context: Agent #${agent} — ${roleLabel}`;
  }
  if (agent !== null && agent !== undefined && agent !== '') {
    return `Identity verification context: Agent #${agent} — no verified role`;
  }
  return 'Identity verification context: no agent connected';
}

/**
 * Verify-button view for a state + context. Pure (no DOM): bindWalletUI
 * applies the returned { disabled, text, title } to the button.
 * The label names the actual action — account-control verification — and
 * the role the account holds for the agent. It never says "owner identity"
 * for an operator: the operator's button reads "Verify account control —
 * operator (agent 1004)".
 */
export function verifyButtonView(state, ctx, identityVerifying = false) {
  const connected = state === 'connected-unverified' || state === 'session-active';
  const role = connected && ctx.wallet ? identityRoleForAccount(Number(ctx.wallet.agentId), ctx.wallet.account) : null;
  // R-M06: show both roles where the account holds both (3o2g… on 1500).
  const roles = connected && ctx.wallet ? identityRolesForAccount(Number(ctx.wallet.agentId), ctx.wallet.account) : [];
  const roleLabel = roles.length > 1 ? roles.join(' + ') : role;
  if (identityVerifying) {
    return {
      disabled: true,
      text: 'Verifying account control…',
      title: 'Verification in progress — the wallet will ask you to sign a challenge.',
    };
  }
  if (!connected) {
    return { disabled: true, text: 'Verify account control', title: 'Connect the wallet first.' };
  }
  if (!role) {
    return {
      disabled: true,
      text: 'Verify account control',
      title: `This account has no verifiable role for agent ${ctx.wallet.agentId}.`,
    };
  }
  return {
    disabled: false,
    text: `Verify account control — ${roleLabel} (agent ${ctx.wallet.agentId})`,
    title: 'Sign a backend-issued challenge with the connected wallet to prove control of this account. Proves account control only; grants no permission.',
  };
}

export function bindWalletUI(els, opts = {}) {
  const { connectButton, disconnectButton, statusEl, verifyButton } = els;

  // True while a Path S verification run is in flight (challenge → sign →
  // verify). render() owns the verify button's disabled state; the click
  // handler only flips this flag and re-renders.
  let identityVerifying = false;

  function render(state, ctx) {
    // Button visibility is driven by the state machine alone (one source
    // of truth). The table the page must show:
    //   disconnected            Connect visible, Disconnect hidden
    //   connecting/verifying/   both hidden (no duplicate request)
    //   pairing
    //   session-active          Connect hidden, Disconnect visible
    //   connected-unverified    Connect hidden, Disconnect visible (the
    //                           wallet is connected; only the pairing
    //                           session is missing — Disconnect clears
    //                           the restored connection, Connect then
    //                           re-runs the full flow to pair)
    //   revocation pending      both hidden
    //   revocation confirmed    Connect visible, Disconnect hidden
    //   revocation unconfirmed  Connect hidden, Disconnect visible but
    //                           disabled (the credential is already
    //                           cleared, so there is nothing left to
    //                           revoke; the warning is in the status).
    // The `hidden` attribute only works because the page CSS has a
    // `[hidden] { display: none !important; }` rule — the button classes
    // set `display: inline-flex`, which otherwise overrides it.
    // The Verify account control button is always visible in the wallet
    // card; only its enabled state and label change (see verifyButtonView):
    //   not connected           disabled, "Connect the wallet first."
    //   connected, known role   enabled, label names the role + agent
    //   connected, no role      disabled, account has no role for agent 1004
    //   verification in flight  disabled, label "Verifying…"
    const busy = state === 'connecting' || state === 'verifying' || state === 'pairing';
    const pendingRevocation = ctx.revocation === 'pending';
    const unconfirmedRevocation = state === 'disconnected' && ctx.revocation === 'unconfirmed';
    // A connected wallet — with or without a pairing session — shows
    // Disconnect, never Connect: the header must not ask for Connect
    // again while the wallet is already connected (addendum A2/B7).
    const walletConnected = state === 'session-active' || state === 'connected-unverified';
    if (connectButton) {
      connectButton.hidden = walletConnected || busy || pendingRevocation || unconfirmedRevocation;
      connectButton.disabled = false;
    }
    if (disconnectButton) {
      disconnectButton.hidden = !((walletConnected && !pendingRevocation) || unconfirmedRevocation);
      disconnectButton.disabled = unconfirmedRevocation;
    }
    if (verifyButton) {
      const view = verifyButtonView(state, ctx, identityVerifying);
      verifyButton.disabled = view.disabled;
      verifyButton.textContent = view.text;
      verifyButton.title = view.title;
    }
    if (statusEl) {
      // Four separate statuses, each from its own source (see
      // deriveWalletStatuses / authorizationStatusLabel). The old single
      // `Wallet: connected-unverified` line is gone: a failed pairing
      // attempt no longer reads as a wallet problem, and a verified
      // identity no longer reads as an authorization.
      const statuses = deriveWalletStatuses(state, ctx);
      const auth = authorizationStatusLabel(ctx.authorization ?? {});
      const lines = [];
      lines.push(`Wallet: ${statuses.wallet.value} — ${statuses.wallet.source}`);
      lines.push(`Identity: ${statuses.identity.value} — ${statuses.identity.source}`);
      if (statuses.identity.role) {
        lines.push(
          `Identity role: ${statuses.identity.role} (agent #${statuses.identity.agentTokenId}) — account control only, not KYC, not permission.`,
        );
      }
      if (statuses.identity.verifiedAt) lines.push(`Identity verified: ${statuses.identity.verifiedAt}`);
      if (statuses.identity.verificationExpiresAt) {
        lines.push(`Identity expires: ${statuses.identity.verificationExpiresAt}`);
      }
      if (ctx.identity?.lastError) lines.push(`Identity error: ${ctx.identity.lastError}`);
      if (ctx.identity?.explanation) lines.push(ctx.identity.explanation);
      lines.push(
        `Pairing: ${statuses.pairing.value}${statuses.pairing.code ? ` (${statuses.pairing.code})` : ''} — ${statuses.pairing.source}`,
      );
      lines.push(`Authorization: ${auth.value} — IPC owner-authorization grant (GET /api/owner/authorization)`);
      if (ctx.lastError) lines.push(`Error: ${ctx.lastError}`);
      if (ctx.notice) lines.push(`Notice: ${ctx.notice}`);
      if (ctx.wallet) {
        lines.push(`Account: ${ctx.wallet.account}`);
        lines.push(`Network: ${ctx.wallet.network}`);
        lines.push(`Agent: ${ctx.wallet.agentId} (page context: defaultAgentId from /api/config — not a discovery result)`);
      }
      if (ctx.challenge) {
        lines.push(`Challenge: ${ctx.challenge.message}`);
        lines.push(`Challenge expires: ${new Date(ctx.challenge.expiresAt * 1000).toISOString()}`);
      }
      if (ctx.session) {
        lines.push(`Pairing id: ${ctx.session.pairingId}`);
        lines.push(`Session: ${ctx.session.status}`);
        lines.push(`Session expires: ${new Date(ctx.session.expiresAt * 1000).toISOString()}`);
        lines.push(`Remaining: ${ctx.session.remainingSeconds}s`);
      }
      if (ctx.revocation) {
        lines.push(`Server revocation: ${ctx.revocation}`);
      }
      if (state === 'session-active') {
        lines.push('The wallet extension stays connected; only this site\u2019s session is revoked on Disconnect.');
      }
      statusEl.textContent = lines.join('\n');
      statusEl.setAttribute('data-wallet-state', state);
    }
    if (typeof opts.onStateChange === 'function') {
      opts.onStateChange(state, ctx);
    }
  }

  const connection = createWalletConnection({
    apiBase:
      opts.apiBase ??
      (typeof globalThis !== 'undefined' ? globalThis.window?.AGENTTRUST_API_BASE_URL ?? '' : ''),
    identityApiBase: opts.identityApiBase,
    timeoutMs: opts.timeoutMs,
    providerTimeoutMs: opts.providerTimeoutMs,
    signTimeoutMs: opts.signTimeoutMs,
    apiTimeoutMs: opts.apiTimeoutMs,
    fetchFn: opts.fetchFn,
    detectProvider: opts.detectProvider,
    pairOnConnect: opts.pairOnConnect,
    onStateChange: (state, ctx) => render(state, ctx),
  });

  // The buttons hide themselves the moment a flow starts (the state
  // transitions synchronously at the start of connect/disconnect), so no
  // manual `disabled` toggling is needed here — and it must not be added,
  // because the render above owns `disabled` and a click handler's
  // `finally` would re-enable a button the state machine disabled
  // (e.g. Disconnect after an unconfirmed revocation).
  if (connectButton) {
    connectButton.addEventListener('click', async () => {
      await connection.connect();
    });
  }
  if (disconnectButton) {
    disconnectButton.addEventListener('click', async () => {
      await connection.disconnect();
    });
  }
  if (verifyButton) {
    verifyButton.addEventListener('click', async () => {
      if (identityVerifying) return;
      const walletNow = connection.getContext().wallet;
      if (!walletNow) return;
      const role = identityRoleForAccount(Number(walletNow.agentId), walletNow.account);
      if (!role) return;
      identityVerifying = true;
      render(connection.getState(), connection.getContext());
      try {
        await connection.verifyOwnerIdentity({ agentTokenId: Number(walletNow.agentId), role });
      } finally {
        identityVerifying = false;
        render(connection.getState(), connection.getContext());
      }
    });
  }
  render(connection.getState(), connection.getContext());
  return connection;
}
