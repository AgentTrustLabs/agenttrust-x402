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
 * re-authentication challenge for the already-paired agent
 * (`/api/reauth/challenge`) → the page shows the registered signer in
 * full and the purpose, the user confirms, then the wallet signs the
 * `AgentTrust re-authentication` message → the server verifies the
 * signature and issues a session bearer credential (`/api/reauth`) → the
 * session is validated through `GET /api/session` before the UI ever shows
 * an authenticated state. An agent with no pairing takes the original
 * pairing flow instead: backend challenge (`/api/challenge`) → wallet
 * signs it → the server verifies ownership (`/api/verify`) → the server
 * verifies the CIS-8004 identity and pairs (`/api/pair`) → session.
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
 *
 * Dual identity (see `./agent-identity.mjs`): the session belongs to the
 * pairing signer, the registry owner and the provisioning authorizer are
 * separate roles, and the payment sender is the agent wallet's own
 * account. Session-active is evaluated against the session (signer)
 * context only — switching the selected extension account to another
 * KNOWN identity (signer, owner, delegate) updates the selected account
 * and keeps the session; only a switch to an unrelated account clears
 * it. The identities are supplied by the page via `setAgentIdentities`
 * (resolved from the registry / server config / wallet record, never
 * from an address literal here).
 */

import { classifyAccountSwitch, sameAccount } from './agent-identity.mjs';

// ── States ──────────────────────────────────────────────────────────────────
// unavailable: no extension detected (or the helper script is missing).
// disconnected: no wallet connected, or the connection was cleared.
// connecting: detection / connect / account / chain in progress.
// connected-unverified: wallet connected on Testnet, not yet verified.
// verifying: challenge requested, signature requested, ownership verifying.
// awaiting-confirmation: a re-authentication challenge was issued for an
// already-paired agent and the page is showing the registered signer in
// full and the purpose; no signature is requested until the user confirms.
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
  'awaiting-confirmation',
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
  WRONG_SIGNER: 'wrong_signer',
  CONFIRMATION_CANCELLED: 'confirmation_cancelled',
  SESSION_UNAVAILABLE: 'session_unavailable',
  SESSION_VALIDATION_FAILED: 'session_validation_failed',
  REVOKE_FAILED: 'revoke_failed',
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
 * @param {function} [opts.fetchFn] fetch implementation (default: global fetch).
 * @param {function} [opts.detectProvider] provider detector (default: the official helper).
 * @param {number} [opts.timeoutMs=5000] provider-detection timeout.
 * @param {function} [opts.onStateChange] called with (state, context) on every transition.
 * @param {boolean} [opts.pairOnConnect=true] whether the full connect flow
 *        also pairs the connected account. Owner-only connections set this
 *        to false: connecting must not re-pair agent 1004 away from its
 *        provider wallet.
 * @param {object} [opts.agentIdentities] resolved agent identities
 *        (resolveAgentIdentities() shape) for the account-switch rule;
 *        also settable later via setAgentIdentities().
 */
export function createWalletConnection(opts = {}) {
  const apiBase = (opts.apiBase ?? '').replace(/\/+$/, '');
  const pairOnConnect = opts.pairOnConnect !== false;
  const fetchFn =
    opts.fetchFn ?? (typeof globalThis !== 'undefined' ? globalThis.fetch?.bind(globalThis) : undefined);
  const detectProvider =
    opts.detectProvider ?? ((timeoutMs) => defaultDetectProvider(timeoutMs));
  const timeoutMs = opts.timeoutMs ?? 5000;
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
  /**
   * The account the live session was issued for (the pairing signer).
   * Kept apart from `wallet.account`, which is the currently selected
   * extension account: after a switch to another known identity the
   * selected account changes but the session still belongs to the
   * signer, so validation compares against this, never against the
   * selection. Null until a session is issued.
   */
  let sessionAccount = null;
  /**
   * The resolved agent identities (signer / owner / delegate / sender),
   * as supplied by the page via setAgentIdentities(). Null until the
   * page resolves them; the account-switch rule then falls back to the
   * previous behaviour (any change clears the session).
   */
  let agentIdentities = opts.agentIdentities ?? null;
  /** @type {{ id: string; walletAddress: string; agentId: string; network: string; pairingId: string; status: string; createdAt: number; expiresAt: number; remainingSeconds: number } | null} */
  let session = null;
  /**
   * Outcome of the last server-side revocation attempt for the session that
   * was just cleared: null (none attempted), 'pending', 'confirmed', or
   * 'unconfirmed'. The UI shows it so a failed revoke is never mistaken for
   * a confirmed one. It is reset when a new session is issued.
   */
  let revocation = null;
  /** @type {{ message: string; expiresAt: number; walletAddress?: string; purpose?: 'pairing' | 'reauth' } | null} */
  let challenge = null;
  /**
   * Deferred for a re-authentication confirmation wait: set while the
   * state is `awaiting-confirmation`, resolved by confirmReauthSign() /
   * cancelReauthSign(). The epoch guards the silent-cancel path:
   * disconnect(), dispose(), and the provider event handlers resolve the
   * wait after setting their own state, and the waiter must not overwrite
   * that state when its promise resolves.
   */
  let pendingConfirmation = null;
  let confirmationEpoch = 0;
  const listeners = [];

  const apiUrl = (path) => (apiBase ? apiBase + path : path);

  function context() {
    return {
      state,
      lastError,
      notice,
      wallet: wallet ? { ...wallet } : null,
      session: session ? { ...session } : null,
      sessionAccount,
      identities: agentIdentities ? { ...agentIdentities } : null,
      challenge: challenge ? { ...challenge } : null,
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

  function clearCredential() {
    credential = null;
    session = null;
    sessionAccount = null;
  }

  /** Record a revocation outcome and re-render the current state. */
  function setRevocation(value) {
    revocation = value;
    onStateChange(state, context());
  }

  /**
   * Wait for the user to confirm a re-authentication signature request.
   * Resolves true on confirm, false on cancel.
   */
  function waitForReauthConfirmation() {
    return new Promise((resolve) => {
      pendingConfirmation = { resolve };
    });
  }

  /** The user confirmed the re-authentication signature request. */
  function confirmReauthSign() {
    if (!pendingConfirmation) return false;
    const { resolve } = pendingConfirmation;
    pendingConfirmation = null;
    resolve(true);
    return true;
  }

  /** The user declined the re-authentication signature request. */
  function cancelReauthSign() {
    if (!pendingConfirmation) return false;
    const { resolve } = pendingConfirmation;
    pendingConfirmation = null;
    resolve(false);
    return true;
  }

  /**
   * Drop a pending confirmation without a state change: the caller
   * (disconnect, dispose, or a provider event handler) already set the
   * new state, and the waiter must not overwrite it when its promise
   * resolves. Bumps the epoch so the waiter can tell a silent cancel
   * from a user cancel.
   */
  function cancelPendingConfirmationSilently() {
    if (!pendingConfirmation) return;
    const { resolve } = pendingConfirmation;
    pendingConfirmation = null;
    confirmationEpoch += 1;
    resolve(false);
  }

  /**
   * Revoke one session by its bearer token through the existing T4 endpoint.
   * The endpoint revokes only the session named by the presented credential,
   * so this can never revoke another user's session. Returns 'confirmed'
   * only when the server durably confirmed it, otherwise 'unconfirmed'.
   * Never throws; a hung request is aborted after 10 s.
   */
  async function revokeToken(token) {
    try {
      const signal =
        typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(10_000)
          : undefined;
      const { status, body } = await apiJson('/api/session/revoke', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({}),
        ...(signal ? { signal } : {}),
      });
      return status === 200 && body?.ok === true && body?.revoked === true ? 'confirmed' : 'unconfirmed';
    } catch {
      return 'unconfirmed';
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
    let res;
    try {
      res = await fetchFn(apiUrl(path), init);
    } catch {
      throw new Error(WalletErrors.API_UNREACHABLE);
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
    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(timeoutMs)
        : undefined;
    return apiJson(path, {
      ...(init ?? {}),
      headers: { ...(init?.headers ?? {}), authorization: `Bearer ${credential.token}` },
      ...(signal ? { signal } : {}),
    });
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
      accounts = await provider.requestAccounts();
    } catch {
      return { ok: false, reason: WalletErrors.CONNECTION_REJECTED };
    }
    if (!Array.isArray(accounts) || accounts.length === 0 || typeof accounts[0] !== 'string') {
      return { ok: false, reason: WalletErrors.NO_ACCOUNT };
    }
    let selected = null;
    if (typeof provider.getMostRecentlySelectedAccount === 'function') {
      try {
        const s = await provider.getMostRecentlySelectedAccount();
        if (typeof s === 'string' && s.length > 0) selected = s;
      } catch {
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
    // Dual identity: a switch to another KNOWN identity (pairing
    // signer, registry owner, provisioning authorizer) is not a
    // session break — the selected account changes, the session (which
    // belongs to the signer) stays live, and no re-pairing happens.
    // Only a switch to an unrelated account clears the credential and
    // revokes the old session server-side in the background. With no
    // resolved identities the previous behaviour applies (any change
    // clears), so an unresolved dashboard can never keep a session it
    // cannot attribute.
    if (agentIdentities && typeof accountAddress === 'string' && accountAddress.length > 0) {
      const switchDecision = classifyAccountSwitch(agentIdentities, wallet?.account ?? null, accountAddress);
      if (switchDecision.action === 'keep-session') {
        wallet = wallet ? { ...wallet, account: accountAddress } : { account: accountAddress, chain: '', agentId: '', network: '' };
        setState(state === 'session-active' ? 'session-active' : 'connected-unverified', null, 'account_changed_known_identity');
        // A pending re-authentication confirmation named the old account;
        // it is dropped: the session stays live, so no re-auth is needed.
        cancelPendingConfirmationSilently();
        return;
      }
    }
    // A new account is not the old session's account: clear it immediately,
    // require a fresh challenge and verification. Never auto-pair the new
    // account. The old session is also revoked server-side in the
    // background (revokeOldSession); the UI shows the outcome. A pending
    // re-authentication confirmation is dropped: it named the old account.
    cancelPendingConfirmationSilently();
    const oldToken = credential?.token ?? null;
    clearCredential();
    if (typeof accountAddress === 'string' && accountAddress.length > 0) {
      wallet = wallet ? { ...wallet, account: accountAddress } : { account: accountAddress, chain: '', agentId: '', network: '' };
    }
    setState('connected-unverified', null, 'account_changed');
    void revokeOldSession(oldToken);
  }

  async function onAccountDisconnectedAsync() {
    cancelPendingConfirmationSilently();
    const oldToken = credential?.token ?? null;
    clearCredential();
    setState('disconnected', null, 'wallet_disconnected');
    void revokeOldSession(oldToken);
  }

  async function onChainChangedAsync(chain) {
    // A network change invalidates the authenticated context immediately,
    // and the old session is revoked server-side in the background.
    cancelPendingConfirmationSilently();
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
      connected = await provider.connect();
    } catch {
      setState('disconnected', WalletErrors.CONNECTION_REJECTED);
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
      chain = await provider.getSelectedChain();
    } catch {
      setState('disconnected', WalletErrors.WALLET_UNAVAILABLE);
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
    // The agent id comes from the backend (/api/config) only: a
    // missing or malformed value fails the connect, never falls back
    // to a hardcoded agent — pairing the operator's wallet to a
    // different agent than the backend configured would be a silent
    // identity mismatch.
    if (typeof config.defaultAgentId !== 'string' || config.defaultAgentId.length === 0) {
      setState('error', WalletErrors.API_UNREACHABLE);
      return false;
    }
    wallet = {
      account,
      chain,
      agentId: config.defaultAgentId,
      network: config.network,
    };
    subscribeEvents();
    setState('connected-unverified');
    return true;
  }

  /**
   * Accept a session issued by the server (pairing or re-authentication):
   * keep the credential in memory only, then validate it against the
   * server before trusting it. Returns true only on a validated session.
   */
  async function acceptSession(sessionField) {
    if (!sessionField || typeof sessionField.secret !== 'string') {
      // Paired / re-authenticated, but no session was issued: never show
      // an authenticated state.
      setState('connected-unverified', WalletErrors.SESSION_UNAVAILABLE);
      return false;
    }
    credential = {
      id: sessionField.id,
      secret: sessionField.secret,
      token: `${sessionField.id}.${sessionField.secret}`,
      expiresAt: sessionField.expiresAt,
    };
    // The session belongs to the account that signed the challenge.
    // Record it apart from the selected account so a later switch to
    // another known identity does not break validation.
    sessionAccount = wallet.account;
    revocation = null;
    // Validate the returned session against the server before trusting it.
    const valid = await validateSession();
    if (!valid) return false;
    setState('session-active');
    return true;
  }

  /**
   * Re-authentication for an already-paired agent: show the registered
   * signer in full and the purpose, wait for the user's explicit
   * confirmation, then sign the re-authentication message and exchange
   * the signature for a session. No signature is requested before the
   * user confirms.
   */
  async function verifyAndReauth(reauthChallenge) {
    // The challenge names the only account that may sign. A different
    // selected account can never produce an accepted signature, so fail
    // closed here instead of prompting the wallet for a doomed signature.
    if (wallet.account !== reauthChallenge.walletAddress) {
      setState('connected-unverified', WalletErrors.WRONG_SIGNER);
      return false;
    }
    challenge = {
      message: reauthChallenge.message,
      expiresAt: reauthChallenge.expiresAt,
      walletAddress: reauthChallenge.walletAddress,
      purpose: 'reauth',
    };
    // The UI reads `challenge` from the context to display the registered
    // signer in full, the purpose, and the no-funds note before any
    // signature is requested.
    setState('awaiting-confirmation');
    const epochBefore = confirmationEpoch;
    const confirmed = await waitForReauthConfirmation();
    if (confirmationEpoch !== epochBefore) return false;
    if (!confirmed) {
      challenge = null;
      setState('connected-unverified', WalletErrors.CONFIRMATION_CANCELLED);
      return false;
    }
    // The account may have changed while the confirmation was pending;
    // re-check before signing so a stale confirmation can never sign
    // for the wrong account.
    if (wallet.account !== reauthChallenge.walletAddress) {
      challenge = null;
      setState('connected-unverified', WalletErrors.WRONG_SIGNER);
      return false;
    }
    setState('verifying');
    let signature;
    try {
      signature = await provider.signMessage(wallet.account, reauthChallenge.message);
    } catch {
      setState('connected-unverified', WalletErrors.SIGNATURE_REJECTED);
      return false;
    }
    const reauthRes = await apiJson('/api/reauth', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agentId: wallet.agentId,
        challengeId: reauthChallenge.challengeId,
        walletAddress: wallet.account,
        signature,
      }),
    });
    if (reauthRes.status !== 200 || !reauthRes.body || reauthRes.body.ok !== true) {
      const reason = reauthRes.body?.error;
      if (reason === 'wrong_signer') {
        setState('connected-unverified', WalletErrors.WRONG_SIGNER);
      } else if (
        reason === 'challenge_expired' ||
        reason === 'challenge_used' ||
        reason === 'unknown_challenge'
      ) {
        setState('connected-unverified', WalletErrors.CHALLENGE_FAILED);
      } else if (reason === 'not_paired') {
        setState('connected-unverified', WalletErrors.PAIRING_FAILED);
      } else {
        setState('connected-unverified', WalletErrors.OWNERSHIP_FAILED);
      }
      return false;
    }
    return acceptSession(reauthRes.body.session);
  }

  /**
   * Original pairing flow for an agent with no pairing yet: challenge →
   * sign → verify ownership → pair → session. Behaviour unchanged.
   */
  async function pairNewAgent() {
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
    challenge = { message: challengeRes.body.message, expiresAt: challengeRes.body.expiresAt, purpose: 'pairing' };
    // The UI reads `challenge` from the context to display the purpose and
    // the wallet context while the wallet prompts for the signature.
    setState('verifying');
    let signature;
    try {
      signature = await provider.signMessage(wallet.account, challengeRes.body.message);
    } catch {
      setState('connected-unverified', WalletErrors.SIGNATURE_REJECTED);
      return false;
    }
    const verifyRes = await apiJson('/api/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agentId: wallet.agentId,
        challengeId: challengeRes.body.challengeId,
        walletAddress: wallet.account,
        signature,
      }),
    });
    if (verifyRes.status !== 200 || !verifyRes.body || verifyRes.body.ok !== true) {
      setState('connected-unverified', WalletErrors.OWNERSHIP_FAILED);
      return false;
    }
    setState('pairing');
    const pairRes = await apiJson('/api/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agentId: wallet.agentId,
        challengeId: challengeRes.body.challengeId,
        walletAddress: wallet.account,
        signature,
      }),
    });
    if (pairRes.status !== 200 || !pairRes.body || pairRes.body.ok !== true) {
      const reason = pairRes.body?.error;
      if (reason === 'agent_rejected' || reason === 'untrusted_agent') {
        setState('connected-unverified', WalletErrors.IDENTITY_NOT_TRUSTED);
      } else {
        setState('connected-unverified', WalletErrors.PAIRING_FAILED);
      }
      return false;
    }
    return acceptSession(pairRes.body.session);
  }

  /**
   * Challenge → sign → verify ownership → pair → validate the session.
   * Already-paired agents renew their session through the
   * re-authentication endpoints first; the server answers 404 when the
   * agent has no pairing, and only then does the original pairing flow
   * run. Any other re-authentication failure fails closed here — a
   * transport or server error must never silently become a pairing
   * attempt, and no signature is requested before the user confirms.
   */
  async function verifyAndPair() {
    if (!provider || !wallet) {
      setState('error', WalletErrors.WALLET_UNAVAILABLE);
      return false;
    }
    if (pendingConfirmation) return false;
    setState('verifying');
    let reauthRes;
    try {
      reauthRes = await apiJson('/api/reauth/challenge', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agentId: wallet.agentId }),
      });
    } catch (err) {
      setState('error', err instanceof Error ? err.message : WalletErrors.API_UNREACHABLE);
      return false;
    }
    if (
      reauthRes.status === 200 &&
      reauthRes.body &&
      typeof reauthRes.body.message === 'string' &&
      typeof reauthRes.body.walletAddress === 'string'
    ) {
      return verifyAndReauth(reauthRes.body);
    }
    if (reauthRes.status !== 404) {
      setState('connected-unverified', WalletErrors.CHALLENGE_FAILED);
      return false;
    }
    return pairNewAgent();
  }

  /** Re-validate the current session against the server. */
  async function validateSession() {
    if (!credential) {
      setState('disconnected', WalletErrors.SESSION_UNAVAILABLE);
      return false;
    }
    const { status, body } = await apiJson('/api/session', {
      method: 'GET',
      headers: { authorization: `Bearer ${credential.token}` },
    });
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
    // Session-active is evaluated against the SESSION (signer) context
    // only: the session must name the account it was issued for, not
    // whichever account the extension currently has selected. After a
    // switch to another known identity the selection differs from the
    // signer and the session is still valid.
    const expectedSigner = sessionAccount ?? wallet?.account;
    if (
      s.id !== credential.id ||
      !sameAccount(s.walletAddress, expectedSigner) ||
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
    const okWallet = await connectWallet();
    if (!okWallet) return false;
    if (!pairOnConnect) return true;
    return verifyAndPair();
  }

  /**
   * Explicit disconnect: revoke the server session first, wait for the
   * durable response, then clear the credential and the UI state. A revoke
   * failure is reported honestly — the UI must not claim the server session
   * was revoked when it was not.
   */
  async function disconnect() {
    // A pending re-authentication confirmation dies with the disconnect;
    // the waiter must not overwrite the state set below.
    cancelPendingConfirmationSilently();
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
    agentIdentities = null;
    challenge = null;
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

  /** Remove all event listeners and clear the credential. */
  function dispose() {
    cancelPendingConfirmationSilently();
    unsubscribeEvents();
    clearCredential();
    provider = null;
    wallet = null;
    agentIdentities = null;
    challenge = null;
    revocation = null;
    setState('disconnected');
  }

  /**
   * Supply the resolved agent identities (see ./agent-identity.mjs).
   * The page resolves them from verified sources — registry owner for
   * the token, pairing signer from the session, configured authorizer
   * from GET /api/config, payment sender from the agent wallet record
   * — and hands them here so the account-switch rule can tell a known
   * identity from an unrelated account. Accepts the
   * resolveAgentIdentities() shape (or a plain object with the same
   * signer/owner/delegate/sender fields); passing null clears it.
   */
  function setAgentIdentities(identities) {
    agentIdentities = identities ? { ...identities } : null;
    onStateChange(state, context());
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
    verifyAndPair,
    confirmReauthSign,
    cancelReauthSign,
    disconnect,
    refreshSession,
    validateSession,
    authenticatedJson,
    setAgentIdentities,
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
 * button is hidden while a session is active or a flow is in progress (so
 * a second click cannot start a duplicate request); the Disconnect button
 * is shown only while a session is active (there is nothing to revoke
 * otherwise). `opts.fetchFn` / `opts.detectProvider` exist for tests.
 *
 * @param {object} els
 * @param {HTMLElement} els.connectButton the Connect Wallet button.
 * @param {HTMLElement} [els.disconnectButton] the Disconnect button.
 * @param {HTMLElement} [els.statusEl] an element that shows the state + server data.
 * @param {HTMLElement} [els.confirmReauthButton] the Confirm button for a
 *        re-authentication signature request; shown only while the state
 *        is `awaiting-confirmation`. Without it the flow waits at that
 *        state and never signs on its own — the page must provide it (or
 *        call `connection.confirmReauthSign()` itself).
 * @param {HTMLElement} [els.cancelReauthButton] the Cancel button for a
 *        re-authentication signature request; shown only while the state
 *        is `awaiting-confirmation`.
 * @param {object} [opts]
 * @param {string} [opts.apiBase] API origin; '' means same origin.
 * @param {number} [opts.timeoutMs] provider-detection timeout.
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
 *   session-active          'connected' (short address; Disconnect lives
 *                                        in the header popover)
 *   revocation pending      'loading'   ('Disconnecting…', disabled)
 *   revocation confirmed    'connect'   (back to Connect Wallet)
 *   revocation unconfirmed  'warning'   (warning pill; the popover offers
 *                                        a Reconnect, the only path to a
 *                                        fresh session that can be revoked)
 * The short address is the first 4 + last 4 characters, never the full
 * address, so the header fits a 390px viewport.
 */
export function headerWalletView(state, ctx) {
  const busy =
    state === 'connecting' ||
    state === 'verifying' ||
    state === 'awaiting-confirmation' ||
    state === 'pairing';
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
  } else if (state === 'session-active') {
    control = 'connected';
  } else if (state === 'connecting') {
    control = 'loading';
    loadingText = 'Connecting…';
  } else if (state === 'verifying') {
    control = 'loading';
    loadingText = 'Verifying…';
  } else if (state === 'awaiting-confirmation') {
    control = 'loading';
    loadingText = 'Confirm signature…';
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
    shortAddress: account ? `${account.slice(0, 4)}…${account.slice(-4)}` : null,
    // The popover shows the warning and the Reconnect button only in the
    // unconfirmed state. The Disconnect button itself is owned by
    // bindWalletUI (visible when session-active, visible-but-disabled
    // when unconfirmed).
    showWarning: unconfirmedRevocation,
    showReconnect: unconfirmedRevocation,
  };
}

export function bindWalletUI(els, opts = {}) {
  const { connectButton, disconnectButton, statusEl, confirmReauthButton, cancelReauthButton } = els;

  function render(state, ctx) {
    // Button visibility is driven by the state machine alone (one source
    // of truth). The table the page must show:
    //   disconnected            Connect visible, Disconnect hidden
    //   connecting/verifying/   both hidden (no duplicate request)
    //   pairing
    //   awaiting-confirmation   Connect + Disconnect hidden; the Confirm
    //                           and Cancel buttons below are shown instead
    //   session-active          Connect hidden, Disconnect visible
    //   revocation pending      both hidden
    //   revocation confirmed    Connect visible, Disconnect hidden
    //   revocation unconfirmed  Connect hidden, Disconnect visible but
    //                           disabled (the credential is already
    //                           cleared, so there is nothing left to
    //                           revoke; the warning is in the status).
    // The `hidden` attribute only works because the page CSS has a
    // `[hidden] { display: none !important; }` rule — the button classes
    // set `display: inline-flex`, which otherwise overrides it.
    const busy =
      state === 'connecting' ||
      state === 'verifying' ||
      state === 'awaiting-confirmation' ||
      state === 'pairing';
    const pendingRevocation = ctx.revocation === 'pending';
    const unconfirmedRevocation = state === 'disconnected' && ctx.revocation === 'unconfirmed';
    if (connectButton) {
      connectButton.hidden = state === 'session-active' || busy || pendingRevocation || unconfirmedRevocation;
      connectButton.disabled = false;
    }
    if (disconnectButton) {
      disconnectButton.hidden = !((state === 'session-active' && !pendingRevocation) || unconfirmedRevocation);
      disconnectButton.disabled = unconfirmedRevocation;
    }
    if (confirmReauthButton) {
      confirmReauthButton.hidden = state !== 'awaiting-confirmation';
    }
    if (cancelReauthButton) {
      cancelReauthButton.hidden = state !== 'awaiting-confirmation';
    }
    if (statusEl) {
      const lines = [];
      lines.push(`Wallet: ${state}`);
      if (ctx.lastError) lines.push(`Error: ${ctx.lastError}`);
      if (ctx.notice) lines.push(`Notice: ${ctx.notice}`);
      if (ctx.wallet) {
        lines.push(`Account: ${ctx.wallet.account}`);
        lines.push(`Network: ${ctx.wallet.network}`);
        lines.push(`Agent: ${ctx.wallet.agentId}`);
      }
      if (ctx.challenge) {
        lines.push(`Challenge: ${ctx.challenge.message}`);
        lines.push(`Challenge expires: ${new Date(ctx.challenge.expiresAt * 1000).toISOString()}`);
      }
      if (ctx.challenge && ctx.challenge.purpose === 'reauth') {
        // The registered signer is shown in full, before any signature
        // is requested, so the operator can check it character by
        // character against the account the wallet will sign with.
        lines.push(`Registered signer: ${ctx.challenge.walletAddress}`);
        lines.push('Purpose: pairing re-authentication only — no payment, no funds move, no broadcast.');
        if (state === 'awaiting-confirmation') {
          lines.push('Action needed: confirm below before the wallet is asked to sign.');
        }
      }
      if (ctx.session) {
        lines.push(`Pairing: ${ctx.session.pairingId}`);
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
    timeoutMs: opts.timeoutMs,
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
  if (confirmReauthButton) {
    confirmReauthButton.addEventListener('click', () => {
      connection.confirmReauthSign();
    });
  }
  if (cancelReauthButton) {
    cancelReauthButton.addEventListener('click', () => {
      connection.cancelReauthSign();
    });
  }
  render(connection.getState(), connection.getContext());
  return connection;
}
