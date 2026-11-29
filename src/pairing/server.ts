/**
 * Local pairing server (wallet connection, pairing, permissions, agent wallets, skills, x402).
 *
 * A small, local-only HTTP server that backs the Connect Wallet / Agent Pairing
 * page. It owns the pairing session, issues challenges, verifies ownership against
 * on-chain account keys, verifies the agent's CIS-8004 identity + Agent Card, and
 * records an auditable, secret-free event log.
 *
 * Boundaries:
 *   - Binds to 127.0.0.1 by default and must never be exposed on a
 *     public interface.
 *   - The wallet read routes (`GET /api/wallets`, `GET /api/wallet`)
 *     require a valid active owner session (T3 bearer credential,
 *     `Authorization: Bearer <id>.<secret>`) bound to the wallet's
 *     owner — one owner can never enumerate or read another owner's
 *     wallets. The session API and the signed-challenge wallet routes
 *     were already authenticated; the wallet reads were the gap.
 *   - Never constructs, signs, or broadcasts a transaction.
 *   - Never stores a private key, recovery phrase, or signature. The wallet's
 *     signature is used transiently for verification and then discarded.
 *   - Fail-closed: with no node configured, verification returns `node_unavailable`
 *     rather than a simulated success.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AccountInfo } from '@concordium/web-sdk';
import { AccountAddress } from '@concordium/web-sdk';
import { PairingStore, verifyOwnership, type AgentIdentityVerification } from './pairing.js';
import { createWalletChallenge, walletChallengeMatches } from './agenticWallet.js';
import { WalletSkills } from './walletSkills.js';
import { WalletSession, TESTNET_GENESIS_HASH } from './walletSession.js';
import { discoverAgentsForOwner, networkNameForCaip2 } from '../discovery/walletDiscovery.js';
import { deriveProvisioningState, expectedRecoveryIdentityIndex } from './agentProvisioning.js';
import { recoveryGuaranteeFor } from './recoveryModel.js';
import type { ConcordiumWalletProvider } from './walletConnector.js';
import { createA2ATasksHandler } from '../a2a/server.js';
import { OWNER_PRIMARY_WALLET, PROVIDER_PAY_TO } from '../core/walletRoles.js';
import { OwnerAuthorizationStore } from './ownerAuthorization.js';

export interface PairingServerConfig {
  /** CAIP-2 this deployment is pinned to. */
  network: string;
  /** Default agent token id offered by the page. */
  defaultAgentId: string;
  /** Host to bind. Default 127.0.0.1. */
  host?: string;
  port?: number;
  /** Root directory for the static pairing page. */
  staticRoot?: string;
  /** Full genesis hash for the configured network. */
  genesisHash?: string;
  /** Provider/CIS-8004 identity account (public; from walletRoles default). */
  providerAccount?: string;
  /** Owner primary account for authorization (public; from walletRoles default). */
  ownerPrimaryAccount?: string;
}

/** Provisioning challenges issued by the wallet routes (short-lived, single-use). */
const challengeCache = new Map<string, ReturnType<typeof createWalletChallenge>>();
/** Owner-authorization challenges: a separate concept from provider pairing. */
const ownerChallengeCache = new Map<string, ReturnType<typeof createWalletChallenge>>();

export interface PairingServerDeps {
  store: PairingStore;
  session: WalletSession;
  /**
   * Read-only account lookup. Return `null` when the account does not exist.
   * Throwing is a node/RPC failure and is reported as such.
   */
  getAccountInfo: (address: string) => Promise<AccountInfo | null>;
  /** CIS-8004 identity + Agent Card verification. */
  verifyAgentIdentity: (agentId: string, network: string) => Promise<AgentIdentityVerification>;
  /** Permission manager. Optional; when absent, permission routes fail closed. */
  permissions?: import('./permissions.js').PermissionManager;
  /**
   * Session manager (T3). Optional; when absent, no session is issued on
   * pair and unlink/disconnect skip session revocation. The global
   * `WalletSession` below is NOT the session authority — it is a per-process
   * view of the currently-connected wallet, used only by /api/status and as
   * the wallet key for the disconnect/unlink endpoints.
   */
  sessions?: import('./sessions.js').SessionManager;
  /** Agentic wallet manager. Optional; when absent, wallet routes fail closed. */
  walletManager?: import('./agenticWallet.js').AgenticWalletManager;
  /** Durable owner authorization, independent of provider pairing. */
  ownerAuthorizations?: OwnerAuthorizationStore;
  /** Skills layer. Optional; when absent, skills routes fail closed. */
  skills?: WalletSkills;
  /** x402 provider + agent-wallet client. Optional. */
  x402?: {
    provider: import('../x402/provider.js').X402Provider;
    client: import('./walletX402Client.js').AgentWalletX402Client;
  };
  /**
   * Durable A2A task store (the SAME state DB file the A2A server writes
   * to). Optional; when absent, the /api/a2a/tasks routes fail closed with
   * 503. Owned by the wiring layer (the launcher), which opens it on the
   * state DB path and closes it on shutdown. Read-only from this server:
   * the pairing server never creates, updates, or settles a task.
   */
  a2aTasks?: import('../a2a/taskStore.js').A2ATaskStore;
  /**
   * Fetch for the read-only discovery route (GET /api/discovery). Optional;
   * defaults to the global fetch. Tests inject a mock; production uses the
   * real registry hosts. Only ever called with public registry/card URLs.
   */
  discoveryFetch?: typeof fetch;
  config: PairingServerConfig;
}

const MAX_BODY = 8 * 1024;

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function validAddress(address: unknown): address is string {
  if (typeof address !== 'string' || address.length < 1 || address.length > 64) return false;
  try {
    AccountAddress.fromBase58(address);
    return true;
  } catch {
    return false;
  }
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
}

/** Read a JSON body with a bounded size. Returns null on malformed input. */
async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  let raw: string;
  try {
    raw = await readBody(req);
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Authenticate a request by its `Authorization: Bearer <session-token>`
 * header, validated against the durable T3 SessionManager.
 *
 * The credential comes only from the header — never from a query parameter,
 * a URL path, or a request body — and all identity context comes only from
 * the resolved session record. Client-supplied wallet/agent/network claims
 * are never trusted. Errors are secret-free: a malformed token and an
 * unknown session fail identically (`invalid_session`), so a probe learns
 * nothing. No raw credential is ever logged.
 */
function authenticateSession(
  req: IncomingMessage,
  deps: PairingServerDeps,
):
  | { ok: true; session: import('./sessions.js').SessionRecord; sessions: import('./sessions.js').SessionManager }
  | { ok: false; status: number; error: string } {
  const sessions = deps.sessions;
  if (!sessions) return { ok: false, status: 503, error: 'session_unavailable' };
  const raw = req.headers['authorization'];
  if (raw === undefined) return { ok: false, status: 401, error: 'missing_authorization' };
  if (Array.isArray(raw)) return { ok: false, status: 401, error: 'invalid_authorization' };
  const match = /^Bearer\s+(\S+)$/i.exec(raw);
  if (!match) return { ok: false, status: 401, error: 'invalid_authorization' };
  const token = match[1] as string;
  const result = sessions.resolveSession(token);
  if (!result.ok) {
    switch (result.reason) {
      case 'session_expired':
        return { ok: false, status: 401, error: 'session_expired' };
      case 'session_revoked':
        return { ok: false, status: 401, error: 'session_revoked' };
      default:
        return { ok: false, status: 401, error: 'invalid_session' };
    }
  }
  return { ok: true, session: result.session, sessions };
}

export interface PairingHandlerOptions {
  /** Static file handler. Return true when it answered the request. */
  staticHandler?: (req: IncomingMessage, res: ServerResponse) => boolean;
}

/**
 * The pairing request handler. Composed into an `http.createServer` by the wiring
 * layer so the static page and the API share one origin (no CORS, no second port).
 */
export function createPairingHandler(
  deps: PairingServerDeps,
  opts: PairingHandlerOptions = {},
): (req: IncomingMessage, res: ServerResponse) => void {
  const api = createApiHandler(deps);
  return (req, res) => {
    if (opts.staticHandler?.(req, res)) return;
    api(req, res).catch(() => {
      // Never leak a stack trace across the boundary.
      if (!res.headersSent) json(res, 500, { ok: false, error: 'internal_error' });
    });
  };
}

function createApiHandler(deps: PairingServerDeps) {
  const { store, session, config } = deps;
  // A2A durable-task read API, mounted on the same store the A2A server
  // writes to. Built once here; the mount below delegates to it.
  const a2aTasksHandler = deps.a2aTasks ? createA2ATasksHandler(deps.a2aTasks) : null;

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = (req.url ?? '/').split('?')[0]!;
    const method = req.method ?? 'GET';

    if (method === 'GET' && url === '/api/config') {
      json(res, 200, {
        ok: true,
        network: config.network,
        defaultAgentId: config.defaultAgentId,
        providerAccount: config.providerAccount ?? PROVIDER_PAY_TO,
        ownerPrimaryAccount: config.ownerPrimaryAccount ?? OWNER_PRIMARY_WALLET,
        nodeConfigured: true,
        registryConfigured: true,
      });
      return;
    }

    if (method === 'GET' && url === '/api/status') {
      // R-L01: the legacy per-process WalletSession snapshot is NOT the
      // session authority — the durable T3 SessionManager is. With a valid
      // Bearer credential this endpoint reports the validated T3 session
      // (the same record GET /api/session returns); without one it keeps
      // the legacy snapshot, marked deprecated, so existing public callers
      // still get 200. A session is never reported without a bearer
      // credential proving it.
      const rawAuth = req.headers['authorization'];
      if (typeof rawAuth === 'string' && deps.sessions) {
        const bearer = /^Bearer\s+(\S+)$/i.exec(rawAuth);
        if (bearer) {
          const resolved = deps.sessions.resolveSession(bearer[1] as string);
          if (resolved.ok) {
            const s = resolved.session;
            json(res, 200, {
              ok: true,
              session: session.snapshot(),
              deprecated: 'legacy WalletSession snapshot; use GET /api/session for the T3 session',
              t3Session: {
                state: 'active',
                walletAddress: s.walletAddress,
                agentId: s.agentId,
                network: s.network,
                pairingId: s.pairingId,
                expiresAt: s.expiresAt,
              },
            });
            return;
          }
        }
      }
      json(res, 200, {
        ok: true,
        session: session.snapshot(),
        deprecated: 'legacy WalletSession snapshot; use GET /api/session for the T3 session',
        t3Session: null,
      });
      return;
    }

    // Wallet-centric multi-agent discovery (read-only, no session).
    // GET /api/discovery?owner=<account>&network=<testnet|mainnet>
    // Enumerates the owner's agents from the Agent Registry indexer and
    // verifies each per-token via badge-check (see
    // src/discovery/walletDiscovery.ts). No pairing session is required:
    // discovery reads public registry data only and never grants
    // authorization.
    //
    // G1 (Phase 4): authorization enrichment is sourced IN-PROCESS from
    // this server's own owner-authorization store (the same store behind
    // GET /api/owner/authorization), keyed (wallet, agent,
    // config.network). The deployed tree had no discovery route and the
    // staging proxy was the only enricher; this route is now the canonical
    // enriched source, so the staging proxy can become a thin pass-through
    // for it. `authorizationEnriched` is true only when at least one
    // per-agent check actually resolved (authorized / not_authorized) —
    // never a hardcoded claim (R-M03). With no store wired, every agent
    // reports 'unknown' and `authorizationEnriched` is false.
    if (method === 'GET' && url === '/api/discovery') {
      const params = new URL(req.url ?? '/', 'http://x').searchParams;
      const owner = params.get('owner');
      if (!owner) {
        json(res, 400, { ok: false, error: 'owner query param required' });
        return;
      }
      if (!validAddress(owner)) {
        json(res, 400, { ok: false, error: 'invalid_owner_account' });
        return;
      }
      const requestedNetwork = params.get('network');
      const network = requestedNetwork ?? networkNameForCaip2(config.network);
      if (network !== 'testnet' && network !== 'mainnet') {
        json(res, 400, { ok: false, error: 'invalid_network' });
        return;
      }
      try {
        const ownerAuthorizations = deps.ownerAuthorizations;
        const result = await discoverAgentsForOwner(
          (deps.discoveryFetch ?? fetch) as (url: string, init?: Record<string, unknown>) => Promise<{ status: number; json(): Promise<unknown> }>,
          {
            owner,
            network,
            caip2: config.network,
            // R-M01: the browser allows 15 s for /api/discovery. Bound the
            // run at 13 s so a large owner gets partial results (with
            // 'overall-timeout' in `unavailable`) instead of a client-side
            // timeout that discards the whole run.
            overallTimeoutMs: 13_000,
            checkAuthorization: ownerAuthorizations
              ? async (walletAddress: string, tokenId: number) => {
                  try {
                    return ownerAuthorizations.getActive(walletAddress, String(tokenId), config.network) !== null
                      ? 'authorized'
                      : 'not_authorized';
                  } catch {
                    return 'unavailable';
                  }
                }
              : undefined,
          },
        );
        json(res, 200, result);
      } catch {
        json(res, 502, { ok: false, error: 'discovery_unavailable' });
      }
      return;
    }

    // ── Session authentication API (T4) ────────────────────────────────
    // The only authenticated surface. Identity comes exclusively from the
    // validated session record; a session never implies payment, signing,
    // or any permission beyond the authenticated context itself.

    if (method === 'GET' && url === '/api/session') {
      const auth = authenticateSession(req, deps);
      if (!auth.ok) {
        json(res, auth.status, { ok: false, error: auth.error });
        return;
      }
      const s = auth.session;
      const remainingSeconds = Math.max(0, s.expiresAt - auth.sessions.nowSeconds());
      // Built field by field: the bearer secret and its hash never leave
      // the server. `cache-control: no-store` comes from `json()`.
      json(res, 200, {
        ok: true,
        authenticated: true,
        session: {
          id: s.id,
          walletAddress: s.walletAddress,
          agentId: s.agentId,
          network: s.network,
          pairingId: s.pairingId,
          status: s.status,
          createdAt: s.createdAt,
          expiresAt: s.expiresAt,
          remainingSeconds,
        },
      });
      return;
    }

    if (method === 'POST' && url === '/api/session/revoke') {
      const auth = authenticateSession(req, deps);
      if (!auth.ok) {
        json(res, auth.status, { ok: false, error: auth.error });
        return;
      }
      // The body is read (bounded by MAX_BODY) and ignored: the session to
      // revoke comes only from the Authorization header, never from a
      // client-supplied id in the body — so no one can revoke another
      // session by naming its id.
      await readJson(req);
      // The durable revocation must complete before the response claims it.
      // A false return means a concurrent revoke already revoked it; the
      // session is revoked either way, so the response is the same.
      auth.sessions.revokeSession(auth.session.id);
      json(res, 200, { ok: true, revoked: true, sessionId: auth.session.id });
      return;
    }

    if (method === 'GET' && url === '/api/session/health') {
      // Public, read-only operational health. No session ids, wallet
      // addresses, database paths, credentials, or stack traces.
      json(res, 200, {
        ok: true,
        service: 'agenttrust-session',
        status: 'ok',
        sessionsAvailable: deps.sessions !== undefined,
      });
      return;
    }

    if (method === 'POST' && url === '/api/challenge') {
      const body = await readJson(req);
      const agentId = body?.['agentId'];
      if (typeof agentId !== 'string' || agentId.length < 1 || agentId.length > 64) {
        json(res, 400, { ok: false, error: 'invalid agentId' });
        return;
      }
      const challenge = store.issueChallenge(agentId, config.network);
      json(res, 200, {
        ok: true,
        challengeId: challenge.id,
        message: challenge.message,
        network: challenge.network,
        expiresAt: challenge.expiresAt,
      });
      return;
    }

    if (method === 'POST' && url === '/api/verify') {
      const body = await readJson(req);
      const challengeId = body?.['challengeId'];
      const walletAddress = body?.['walletAddress'];
      if (!validId(challengeId) || !validAddress(walletAddress)) {
        json(res, 400, { ok: false, error: 'invalid challengeId or walletAddress' });
        return;
      }
      const challenge = store.getChallenge(challengeId);
      if (!challenge) {
        json(res, 404, { ok: false, error: 'unknown challenge' });
        return;
      }
      const signature = body?.['signature'];
      if (signature === undefined || signature === null) {
        json(res, 400, { ok: false, error: 'missing signature' });
        return;
      }
      let accountInfo: AccountInfo | null;
      try {
        accountInfo = await deps.getAccountInfo(walletAddress);
      } catch {
        json(res, 502, { ok: false, error: 'node_unavailable' });
        return;
      }
      if (accountInfo === null) {
        json(res, 422, { ok: false, error: 'account_not_found' });
        return;
      }
      const result = await verifyOwnership({
        walletAddress,
        challenge,
        signature,
        accountInfo,
        network: config.network,
        nowSeconds: store.nowSeconds(),
      });
      if (!result.ok) {
        json(res, 422, { ok: false, error: result.reason ?? 'verification_failed' });
        return;
      }
      json(res, 200, { ok: true, verified: true });
      return;
    }

    if (method === 'POST' && url === '/api/pair') {
      const body = await readJson(req);
      const agentId = body?.['agentId'];
      const challengeId = body?.['challengeId'];
      const walletAddress = body?.['walletAddress'];
      if (typeof agentId !== 'string' || agentId.length < 1 || agentId.length > 64 || !validId(challengeId) || !validAddress(walletAddress)) {
        json(res, 400, { ok: false, error: 'invalid agentId, challengeId, or walletAddress' });
        return;
      }
      let accountInfo: AccountInfo | null;
      try {
        accountInfo = await deps.getAccountInfo(walletAddress);
      } catch {
        json(res, 502, { ok: false, error: 'node_unavailable' });
        return;
      }
      const result = await store.verifyAndPair({
        agentId,
        walletAddress,
        challengeId,
        signature: body?.['signature'],
        accountInfo,
        network: config.network,
        verifyAgentIdentity: (a, n) => deps.verifyAgentIdentity(a, n),
        isOwnerAuthorized: (w, a, n) => deps.ownerAuthorizations?.isAuthorized(w, a, n) ?? false,
      });
      if (!result.ok) {
        const status = result.reason === 'already_paired' || result.reason === 'agent_rejected' ? 409 : 422;
        json(res, status, { ok: false, error: result.reason });
        return;
      }
      // A successful pairing opens an authenticated session for exactly this
      // (wallet, agent, network, pairing) tuple. The credential is returned
      // here and nowhere else — the database keeps only its hash. The pair
      // itself stands even if session issuance fails; that failure is
      // reported visibly rather than silently dropping the session.
      let sessionOut: { id: string; secret: string; expiresAt: number } | undefined;
      let sessionError: string | undefined;
      if (deps.sessions) {
        try {
          // Atomic session replacement: a successful reconnect supersedes
          // every still-valid session for this exact tuple in the same
          // transaction that creates the new one, so one identity has at
          // most one valid session. A failure here leaves the old sessions
          // untouched (the transaction rolls back).
          const created = deps.sessions.createSession({
            walletAddress,
            agentId,
            network: config.network,
            pairingId: result.pairing.id,
            supersede: true,
          });
          sessionOut = {
            id: created.session.id,
            secret: created.credential.secret,
            expiresAt: created.session.expiresAt,
          };
        } catch {
          sessionError = 'session_unavailable';
        }
      }
      json(res, 200, {
        ok: true,
        pairing: result.pairing,
        ...(sessionOut ? { session: sessionOut } : {}),
        ...(sessionError ? { sessionError } : {}),
      });
      return;
    }

    if (method === 'POST' && url === '/api/unlink') {
      const body = await readJson(req);
      const pairingId = body?.['pairingId'];
      if (!validId(pairingId)) {
        json(res, 400, { ok: false, error: 'invalid pairingId' });
        return;
      }
      const revoked = store.revoke(pairingId);
      session.unlinkAgent();
      // Unlinking a pairing revokes every durable session bound to it, so a
      // restart cannot restore the unlinked pairing's authenticated context.
      deps.sessions?.revokeSessionsForPairing(pairingId);
      json(res, 200, { ok: revoked, revoked });
      return;
    }

    if (method === 'POST' && url === '/api/disconnect') {
      // The wallet address may be given in the body. It is the only way the
      // endpoint can know which wallet is disconnecting: the global session
      // is never connected by any server endpoint, so its address is null in
      // practice and cannot be relied on. When the body carries no address,
      // fall back to the global session's address (possibly null).
      const body = await readJson(req);
      const bodyAddress = body?.['walletAddress'];
      if (bodyAddress !== undefined && bodyAddress !== null && !validAddress(bodyAddress)) {
        json(res, 400, { ok: false, error: 'invalid walletAddress' });
        return;
      }
      const walletAddress = typeof bodyAddress === 'string' ? bodyAddress : session.snapshot().address;
      store.disconnect(session.snapshot().pairingId ?? '');
      session.disconnect();
      // Unlinking a wallet invalidates every permission derived from it.
      if (walletAddress) deps.permissions?.invalidateWallet(walletAddress);
      // And every durable session for the wallet: a disconnect must not leave
      // an authenticated context that a restart could restore as valid.
      if (walletAddress) deps.sessions?.revokeSessionsForWallet(walletAddress);
      json(res, 200, { ok: true, session: session.snapshot() });
      return;
    }

    // ── Permission routes ──────────────────────────────────────
    const perms = deps.permissions;

    if (method === 'GET' && url === '/api/permission') {
      if (!perms) {
        json(res, 503, { ok: false, error: 'permission_store_unavailable' });
        return;
      }
      const wallet = new URL(req.url ?? '/', 'http://x').searchParams.get('wallet');
      const agent = new URL(req.url ?? '/', 'http://x').searchParams.get('agent');
      if (!wallet || !agent) {
        json(res, 400, { ok: false, error: 'wallet and agent query params required' });
        return;
      }
      const p = perms.getPermission(wallet, agent, config.network);
      json(res, 200, { ok: true, permission: p ? serialisePermission(p) : null, network: config.network });
      return;
    }

    if (method === 'POST' && url === '/api/permission/challenge') {
      if (!perms) {
        json(res, 503, { ok: false, error: 'permission_store_unavailable' });
        return;
      }
      const body = await readJson(req);
      const walletAddress = body?.['walletAddress'];
      const agentId = body?.['agentId'];
      if (!validAddress(walletAddress) || typeof agentId !== 'string' || agentId.length < 1 || agentId.length > 64) {
        json(res, 400, { ok: false, error: 'invalid walletAddress or agentId' });
        return;
      }
      const c = perms.issueChallenge({ walletAddress, agentId, network: config.network, action: 'grant' });
      json(res, 200, { ok: true, challengeId: c.id, message: c.message, network: c.network, expiresAt: c.expiresAt });
      return;
    }

    if (method === 'POST' && url === '/api/permission/grant') {
      if (!perms) {
        json(res, 503, { ok: false, error: 'permission_store_unavailable' });
        return;
      }
      const body = await readJson(req);
      const parsed = parseGrantInput(body);
      if (!parsed.ok) {
        json(res, 400, { ok: false, error: parsed.reason });
        return;
      }
      const accountInfo = await loadAccount(deps, parsed.walletAddress, res);
      if (accountInfo === undefined) return;
      const challenge = perms.getChallenge(parsed.challengeId);
      if (!challenge) {
        json(res, 404, { ok: false, error: 'unknown challenge' });
        return;
      }
      // The pairing proves the agent is paired; it does NOT have to be the
      // owner's own wallet. The provider wallet (4dWn...) paired agent 1004,
      // while the owner wallet (3o2...) grants the permission. Ownership is
      // verified by verifyOwnership (challenge signature) and by the
      // verifyWallet hook (owner wallet record + readiness), not by the
      // pairing's wallet. A pairing from another agent or a revoked pairing
      // is still refused: listPairings filters by agentId and state must be
      // 'paired'.
      const pairing = store.listPairings(parsed.agentId).find((p) => p.state === 'paired');
      if (!pairing) {
        json(res, 422, { ok: false, error: 'agent_not_paired' });
        return;
      }
      const result = parsed.policy === 'bounded_auto'
        ? await perms.grantBoundedAutoPolicy({
          walletAddress: parsed.walletAddress,
          agentId: parsed.agentId,
          network: config.network,
          pairingId: pairing.id,
          perTxMicroCcd: parsed.limits.perTxMicroCcd,
          dailyMicroCcd: parsed.limits.dailyMicroCcd,
          periodMicroCcd: parsed.limits.periodMicroCcd,
          periodSeconds: parsed.limits.periodSeconds,
          recipientAllowlist: parsed.recipientAllowlist,
          expiresAt: parsed.expiresAt,
          challenge,
          signature: body?.['signature'],
          accountInfo,
        })
        : await perms.grantPermission({
          walletAddress: parsed.walletAddress,
          agentId: parsed.agentId,
          network: config.network,
          pairingId: pairing.id,
          limits: parsed.limits,
          recipientAllowlist: parsed.recipientAllowlist,
          policy: parsed.policy,
          expiresAt: parsed.expiresAt,
          challenge,
          signature: body?.['signature'],
          accountInfo,
        });
      if (!result.ok) {
        json(res, 422, { ok: false, error: result.reason });
        return;
      }
      json(res, 200, { ok: true, permission: serialisePermission(result.permission!) });
      return;
    }

    if (method === 'POST' && url === '/api/permission/control') {
      if (!perms) {
        json(res, 503, { ok: false, error: 'permission_store_unavailable' });
        return;
      }
      const body = await readJson(req);
      const walletAddress = body?.['walletAddress'];
      const agentId = body?.['agentId'];
      const action = body?.['action'];
      if (!validAddress(walletAddress) || typeof agentId !== 'string' || typeof action !== 'string') {
        json(res, 400, { ok: false, error: 'invalid walletAddress, agentId, or action' });
        return;
      }
      // Control actions need a fresh owner challenge: pausing is a permission change.
      const challengeId = body?.['challengeId'];
      if (!validId(challengeId)) {
        json(res, 400, { ok: false, error: 'invalid challengeId' });
        return;
      }
      const challenge = perms.getChallenge(challengeId);
      if (!challenge) {
        json(res, 404, { ok: false, error: 'unknown challenge' });
        return;
      }
      const accountInfo = await loadAccount(deps, walletAddress, res);
      if (accountInfo === undefined) return;
      const owned = await verifyOwnership({
        walletAddress,
        challenge,
        signature: body?.['signature'],
        accountInfo,
        network: config.network,
        nowSeconds: perms.nowSecondsPublic(),
      });
      if (!owned.ok) {
        json(res, 403, { ok: false, error: owned.reason ?? 'invalid_signature' });
        return;
      }
      if (!perms.consumeChallenge(challengeId)) {
        json(res, 409, { ok: false, error: 'challenge_used' });
        return;
      }
      let okRes = false;
      if (action === 'pause') okRes = perms.pausePermission(walletAddress, agentId, config.network);
      else if (action === 'resume') okRes = perms.resumePermission(walletAddress, agentId, config.network);
      else if (action === 'revoke') okRes = perms.revokePermission(walletAddress, agentId, config.network);
      else {
        json(res, 400, { ok: false, error: 'unknown action' });
        return;
      }
      json(res, okRes ? 200 : 404, { ok: okRes, action });
      return;
    }

    if (method === 'GET' && url === '/api/approvals') {
      if (!perms) {
        json(res, 503, { ok: false, error: 'permission_store_unavailable' });
        return;
      }
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const wallet = q.get('wallet');
      const agent = q.get('agent');
      if (!wallet || !agent) {
        json(res, 400, { ok: false, error: 'wallet and agent query params required' });
        return;
      }
      json(res, 200, { ok: true, approvals: perms.listApprovals(wallet, agent, config.network) });
      return;
    }

    if (method === 'POST' && url === '/api/approval/request') {
      if (!perms) {
        json(res, 503, { ok: false, error: 'permission_store_unavailable' });
        return;
      }
      const body = await readJson(req);
      const walletAddress = body?.['walletAddress'];
      const agentId = body?.['agentId'];
      const recipient = body?.['recipient'];
      const amountMicroCcd = body?.['amountMicroCcd'];
      const context = body?.['context'];
      if (!validAddress(walletAddress) || typeof agentId !== 'string' || !validAddress(recipient)) {
        json(res, 400, { ok: false, error: 'invalid walletAddress, agentId, or recipient' });
        return;
      }
      if (typeof amountMicroCcd !== 'string' || !/^\d+$/.test(amountMicroCcd) || typeof context !== 'string') {
        json(res, 400, { ok: false, error: 'invalid amountMicroCcd or context' });
        return;
      }
      const approval = perms.requestApproval({ walletAddress, agentId, network: config.network, recipient, amountMicroCcd, context });
      json(res, 200, { ok: true, approval });
      return;
    }

    if (method === 'POST' && (url === '/api/approval/approve' || url === '/api/approval/reject')) {
      if (!perms) {
        json(res, 503, { ok: false, error: 'permission_store_unavailable' });
        return;
      }
      const body = await readJson(req);
      const approvalId = body?.['approvalId'];
      const walletAddress = body?.['walletAddress'];
      const agentId = body?.['agentId'];
      const challengeId = body?.['challengeId'];
      if (!validId(approvalId) || !validAddress(walletAddress) || typeof agentId !== 'string' || !validId(challengeId)) {
        json(res, 400, { ok: false, error: 'invalid approvalId, walletAddress, agentId, or challengeId' });
        return;
      }
      const challenge = perms.getChallenge(challengeId);
      if (!challenge) {
        json(res, 404, { ok: false, error: 'unknown challenge' });
        return;
      }
      const accountInfo = await loadAccount(deps, walletAddress, res);
      if (accountInfo === undefined) return;
      const approval = perms.getApproval(approvalId);
      if (!approval) {
        json(res, 404, { ok: false, error: 'unknown_approval' });
        return;
      }
      if (url === '/api/approval/approve') {
        const result = await perms.approveApproval({
          approvalId,
          walletAddress,
          agentId,
          network: config.network,
          recipient: approval.recipient,
          amountMicroCcd: approval.amountMicroCcd,
          context: approval.context,
          challenge,
          signature: body?.['signature'],
          accountInfo,
        });
        if (!result.ok) {
          json(res, 422, { ok: false, error: result.reason });
          return;
        }
        json(res, 200, { ok: true, token: result.token });
        return;
      }
      const result = await perms.rejectApproval({ approvalId, walletAddress, agentId, network: config.network, challenge, signature: body?.['signature'], accountInfo });
      json(res, result.ok ? 200 : 422, { ok: result.ok, error: result.ok ? undefined : result.reason });
      return;
    }

    if (method === 'GET' && url === '/api/activity') {
      if (!perms) {
        json(res, 503, { ok: false, error: 'permission_store_unavailable' });
        return;
      }
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const wallet = q.get('wallet');
      const limit = Number(q.get('limit') ?? '50');
      const events = perms.activity(Number.isSafeInteger(limit) && limit > 0 && limit <= 200 ? limit : 50);
      json(res, 200, { ok: true, events: wallet ? events.filter((e) => e.walletAddress === wallet) : events });
      return;
    }

    // ── Agentic wallet routes ──────────────────────────────────
    const wallets = deps.walletManager;

    // ── Authenticated wallet reads ───────────────────────────────────
    // GET /api/wallets and GET /api/wallet require a valid active owner
    // session (T3, `Authorization: Bearer <id>.<secret>`, validated by
    // `authenticateSession` above). The session binds the caller to one
    // owner wallet address: the `owner` query param (list) and the
    // wallet record's `ownerWalletAddress` (detail) must match it, so
    // one owner can never enumerate or read another owner's wallets.
    // The provisioning, recovery, and readiness data ride in the same
    // `serialiseWallet` response, so they inherit the same gate. Auth
    // failures reuse the session API's error codes
    // (`missing_authorization` / `invalid_authorization` /
    // `invalid_session` / `session_expired` / `session_revoked`, 401;
    // `session_unavailable`, 503 when no session manager is configured)
    // and ownership failures are `owner_mismatch` (403), matching the
    // wallet-control route. The session is owner-scoped, not
    // agent-scoped: one owner session lists all of that owner's agent
    // wallets (My Agents shows Agent A and Agent B together); the
    // Agent A / Agent B isolation lives in keys, signers, accounts,
    // and permissions, not in hiding one agent's wallet from its own
    // owner. No session secret or hash ever leaves the server. The
    // Agent Card and service discovery stay public: they live on the
    // resource / A2A servers, not on these routes.
    if (method === 'GET' && url === '/api/wallets') {
      if (!wallets) {
        json(res, 503, { ok: false, error: 'wallet_store_unavailable' });
        return;
      }
      const auth = authenticateSession(req, deps);
      if (!auth.ok) {
        json(res, auth.status, { ok: false, error: auth.error });
        return;
      }
      const owner = new URL(req.url ?? '/', 'http://x').searchParams.get('owner');
      if (!owner) {
        json(res, 400, { ok: false, error: 'owner query param required' });
        return;
      }
      if (auth.session.walletAddress !== owner) {
        json(res, 403, { ok: false, error: 'owner_mismatch' });
        return;
      }
      json(res, 200, { ok: true, network: config.network, wallets: wallets.listByOwner(owner).map((r) => serialiseWallet(r, wallets)) });
      return;
    }

    if (method === 'GET' && url === '/api/wallet') {
      if (!wallets) {
        json(res, 503, { ok: false, error: 'wallet_store_unavailable' });
        return;
      }
      const auth = authenticateSession(req, deps);
      if (!auth.ok) {
        json(res, auth.status, { ok: false, error: auth.error });
        return;
      }
      const walletId = new URL(req.url ?? '/', 'http://x').searchParams.get('walletId');
      if (!walletId) {
        json(res, 400, { ok: false, error: 'walletId query param required' });
        return;
      }
      const w = wallets.get(walletId);
      if (!w) {
        json(res, 404, { ok: false, error: 'wallet_not_found' });
        return;
      }
      if (w.ownerWalletAddress !== auth.session.walletAddress) {
        json(res, 403, { ok: false, error: 'owner_mismatch' });
        return;
      }
      json(res, 200, { ok: true, wallet: serialiseWallet(w, wallets), events: wallets.events(walletId, 50) });
      return;
    }

    // ── Owner authorization (independent of provider pairing) ───────────
    // GET /api/owner/authorization?walletAddress=&agentId= → current state.
    // POST /api/owner/challenge / authorize / revoke → signed owner action.
    if (method === 'GET' && url.startsWith('/api/owner/authorization')) {
      const store = deps.ownerAuthorizations;
      if (!store) { json(res, 503, { ok: false, error: 'owner_authorization_unavailable' }); return; }
      const q = new URL(req.url ?? '/', 'http://localhost').searchParams;
      const walletAddress = q.get('walletAddress') ?? '';
      const agentId = q.get('agentId') ?? config.defaultAgentId;
      if (!validAddress(walletAddress) || typeof agentId !== 'string' || agentId.length === 0) {
        json(res, 400, { ok: false, error: 'invalid walletAddress or agentId' }); return;
      }
      // D4: a grant is authorized only while active AND unexpired.
      // getActive() already returns null for an expired grant; the expired
      // grant is still reported (with its original authorizedAt and its
      // computed expiry) so the UI can say "expired on …" instead of
      // "never authorized". Expiry is computed, never written back here.
      const record = store.getActive(walletAddress, agentId, config.network);
      const lapsed = record === null ? store.getExpired(walletAddress, agentId, config.network) : null;
      const shown = record ?? lapsed;
      json(res, 200, {
        ok: true,
        authorized: record !== null,
        ...(lapsed !== null ? { expired: true } : {}),
        walletAddress,
        agentId,
        network: config.network,
        ...(shown !== null
          ? { authorizedAt: shown.authorizedAt, expiresAt: shown.expiresAt, scope: shown.scope }
          : {}),
      });
      return;
    }
    if (method === 'POST' && (url === '/api/owner/challenge' || url === '/api/owner/authorize' || url === '/api/owner/revoke')) {
      const store = deps.ownerAuthorizations;
      if (!store) { json(res, 503, { ok: false, error: 'owner_authorization_unavailable' }); return; }
      const body = await readJson(req);
      const ownerWalletAddress = body?.['ownerWalletAddress'];
      const agentId = body?.['agentId'];
      if (!validAddress(ownerWalletAddress) || typeof agentId !== 'string' || agentId.length === 0 || agentId.length > 64) {
        json(res, 400, { ok: false, error: 'invalid ownerWalletAddress or agentId' }); return;
      }
      const expectedOwner = config.ownerPrimaryAccount ?? OWNER_PRIMARY_WALLET;
      if (ownerWalletAddress.toLowerCase() !== expectedOwner.toLowerCase()) {
        json(res, 422, { ok: false, error: 'owner_account_mismatch' }); return;
      }
      if (url === '/api/owner/challenge') {
        const action = typeof body?.['action'] === 'string' && body['action'] === 'revoke' ? 'owner_revoke' : 'owner_authorize';
        const c = createWalletChallenge({ ownerWalletAddress, agentId, network: config.network, action });
        ownerChallengeCache.set(c.id, c);
        json(res, 200, { ok: true, challengeId: c.id, message: c.message, network: c.network, expiresAt: c.expiresAt, action });
        return;
      }
      const challengeId = body?.['challengeId'];
      if (!validId(challengeId)) { json(res, 400, { ok: false, error: 'invalid challengeId' }); return; }
      const challenge = ownerChallengeCache.get(challengeId);
      if (!challenge) { json(res, 404, { ok: false, error: 'unknown challenge' }); return; }
      const expectedAction = url === '/api/owner/revoke' ? 'owner_revoke' : 'owner_authorize';
      if (!walletChallengeMatches(challenge, ownerWalletAddress, agentId, expectedAction)) {
        json(res, 422, { ok: false, error: 'challenge_owner_mismatch' }); return;
      }
      const accountInfo = await loadAccount(deps, ownerWalletAddress, res);
      if (accountInfo === undefined) return;
      const ownership = await verifyOwnership({
        walletAddress: ownerWalletAddress,
        challenge,
        signature: body?.['signature'],
        accountInfo,
        network: config.network,
        nowSeconds: Math.floor(Date.now() / 1000),
      });
      if (!ownership.ok) { json(res, 422, { ok: false, error: ownership.reason ?? 'invalid_signature' }); return; }
      if (!store.consumeChallenge(challengeId)) { json(res, 422, { ok: false, error: 'challenge_used' }); return; }
      if (url === '/api/owner/revoke') {
        const result = store.revoke(ownerWalletAddress, agentId, config.network);
        json(res, 200, { ok: true, revoked: result.changed, walletAddress: ownerWalletAddress, agentId, network: config.network });
        return;
      }
      const result = store.authorize({ walletAddress: ownerWalletAddress, agentId, network: config.network, challengeId });
      if (!result.ok) { json(res, 422, { ok: false, error: result.reason, ...(result.detail ? { detail: result.detail } : {}) }); return; }
      json(res, 200, { ok: true, authorized: true, walletAddress: ownerWalletAddress, agentId, network: config.network, ...(result.record.authorizedAt !== null ? { authorizedAt: result.record.authorizedAt } : {}) });
      return;
    }

    if (method === 'POST' && (url === '/api/wallet/challenge' || url === '/api/wallet/provision')) {
      if (!wallets) {
        json(res, 503, { ok: false, error: 'wallet_store_unavailable' });
        return;
      }
      const body = await readJson(req);
      const ownerWalletAddress = body?.['ownerWalletAddress'];
      const agentId = body?.['agentId'];
      if (!validAddress(ownerWalletAddress) || typeof agentId !== 'string' || agentId.length < 1 || agentId.length > 64) {
        json(res, 400, { ok: false, error: 'invalid ownerWalletAddress or agentId' });
        return;
      }
      if (url === '/api/wallet/challenge') {
        const c = createWalletChallenge({ ownerWalletAddress, agentId, network: config.network, action: 'provision' });
        challengeCache.set(c.id, c);
        json(res, 200, { ok: true, challengeId: c.id, message: c.message, network: c.network, expiresAt: c.expiresAt });
        return;
      }
      const challengeId = body?.['challengeId'];
      if (!validId(challengeId)) {
        json(res, 400, { ok: false, error: 'invalid challengeId' });
        return;
      }
      const challenge = challengeCache.get(challengeId);
      if (!challenge) {
        json(res, 404, { ok: false, error: 'unknown challenge' });
        return;
      }
      if (!walletChallengeMatches(challenge, ownerWalletAddress, agentId)) {
        json(res, 422, { ok: false, error: 'challenge_owner_mismatch' });
        return;
      }
      // Owner authorization is mandatory and INDEPENDENT from provider
      // pairing (which stays active for CIS-8004 identity/discovery).
      const ownerAuth = deps.ownerAuthorizations;
      if (!ownerAuth) { json(res, 503, { ok: false, error: 'owner_authorization_unavailable' }); return; }
      if (!ownerAuth.isAuthorized(ownerWalletAddress, agentId, config.network)) {
        json(res, 403, { ok: false, error: 'owner_not_authorized' }); return;
      }
      const accountInfo = await loadAccount(deps, ownerWalletAddress, res);
      if (accountInfo === undefined) return;
      const result = await wallets.provision({
        ownerWalletAddress,
        agentId,
        network: config.network,
        genesisHash: config.genesisHash ?? '',
        pairingId: (store.listPairings(agentId).find((p) => p.state === 'paired' && p.walletAddress === ownerWalletAddress)?.id) ?? '',
        challenge,
        signature: body?.['signature'],
        accountInfo,
        ownerAuthorized: true,
      });
      if (!result.ok) {
        json(res, 422, { ok: false, error: result.reason });
        return;
      }
      json(res, 200, { ok: true, created: result.created, wallet: serialiseWallet(result.wallet, wallets) });
      return;
    }

    if (method === 'POST' && url === '/api/wallet/control') {
      if (!wallets) {
        json(res, 503, { ok: false, error: 'wallet_store_unavailable' });
        return;
      }
      const body = await readJson(req);
      const walletId = body?.['walletId'];
      const ownerWalletAddress = body?.['ownerWalletAddress'];
      const action = body?.['action'];
      const challengeId = body?.['challengeId'];
      if (typeof walletId !== 'string' || !validAddress(ownerWalletAddress) || typeof action !== 'string' || !validId(challengeId)) {
        json(res, 400, { ok: false, error: 'invalid walletId, ownerWalletAddress, action, or challengeId' });
        return;
      }
      const w = wallets.get(walletId);
      if (!w) {
        json(res, 404, { ok: false, error: 'wallet_not_found' });
        return;
      }
      if (w.ownerWalletAddress !== ownerWalletAddress) {
        json(res, 403, { ok: false, error: 'owner_mismatch' });
        return;
      }
      const challenge = challengeCache.get(challengeId);
      if (!challenge) {
        json(res, 404, { ok: false, error: 'unknown challenge' });
        return;
      }
      const accountInfo = await loadAccount(deps, ownerWalletAddress, res);
      if (accountInfo === undefined) return;
      const owned = await verifyOwnership({
        walletAddress: ownerWalletAddress,
        challenge,
        signature: body?.['signature'],
        accountInfo,
        network: config.network,
        nowSeconds: Math.floor(Date.now() / 1000),
      });
      if (!owned.ok) {
        json(res, 403, { ok: false, error: owned.reason ?? 'invalid_signature' });
        return;
      }
      challenge.used = true;
      // The owner authorized this action with a signed challenge, so the
      // owner wallet address is the authorizer; an optional `reason`
      // string from the request body is recorded with it in the audit
      // event (see `pause()` / `revoke()` in agenticWallet.ts).
      const reason = typeof body?.['reason'] === 'string' ? body['reason'] : undefined;
      let r: { ok: boolean; reason?: string };
      if (action === 'pause') r = wallets.pause(walletId, { reason, authorizedBy: ownerWalletAddress });
      else if (action === 'resume') r = wallets.resume(walletId);
      else if (action === 'revoke') r = wallets.revoke(walletId, { reason, authorizedBy: ownerWalletAddress });
      else {
        json(res, 400, { ok: false, error: 'unknown action' });
        return;
      }
      json(res, r.ok ? 200 : 422, { ok: r.ok, error: r.ok ? undefined : r.reason, wallet: serialiseWallet(wallets.get(walletId)!) });
      return;
    }

    // ── x402 routes ────────────────────────────────────────────
    const x402 = deps.x402;
    if (method === 'GET' && url === '/api/x402/requirement') {
      if (!x402) {
        json(res, 503, { ok: false, error: 'x402_unavailable' });
        return;
      }
      json(res, 402, { ok: true, challenge: x402.provider.challenge() });
      return;
    }

    if (method === 'POST' && url === '/api/x402/access') {
      if (!x402) {
        json(res, 503, { ok: false, error: 'x402_unavailable' });
        return;
      }
      const body = await readJson(req);
      const agentId = body?.['agentId'];
      const ownerWalletAddress = body?.['ownerWalletAddress'];
      const network = body?.['network'];
      if (typeof agentId !== 'string' || !validAddress(ownerWalletAddress) || typeof network !== 'string') {
        json(res, 400, { ok: false, error: 'invalid agentId, ownerWalletAddress, or network' });
        return;
      }
      const paired = store.listPairings(agentId).some(
        (p) => p.state === 'paired' && p.walletAddress === ownerWalletAddress && p.network === network,
      );
      if (!paired) {
        json(res, 403, { ok: false, error: 'agent_not_paired' });
        return;
      }
      const outcome = await x402.client.requestAccess(x402.provider, { agentId, ownerWalletAddress, network });
      json(res, outcome.status, { ok: outcome.status === 200, outcome });
      return;
    }

    // ── Skills routes ───────────────────────────────────────────
    if (method === 'GET' && url === '/api/skills') {
      const skills = deps.skills;
      if (!skills) {
        json(res, 503, { ok: false, error: 'skills_unavailable' });
        return;
      }
      json(res, 200, { ok: true, manifest: skills.manifest() });
      return;
    }

    if (method === 'POST' && url === '/api/skills/invoke') {
      const skills = deps.skills;
      if (!skills) {
        json(res, 503, { ok: false, error: 'skills_unavailable' });
        return;
      }
      const body = await readJson(req);
      const agentId = body?.['agentId'];
      const ownerWalletAddress = body?.['ownerWalletAddress'];
      const network = body?.['network'];
      const skillName = body?.['skill'];
      const args = body?.['args'];
      if (typeof agentId !== 'string' || !validAddress(ownerWalletAddress) || typeof network !== 'string' || typeof skillName !== 'string') {
        json(res, 400, { ok: false, error: 'invalid agentId, ownerWalletAddress, network, or skill' });
        return;
      }
      // The trusted context is resolved server-side from the verified pairing.
      const paired = store.listPairings(agentId).some(
        (p) => p.state === 'paired' && p.walletAddress === ownerWalletAddress && p.network === network,
      );
      if (!paired) {
        json(res, 403, { ok: false, error: 'agent_not_paired' });
        return;
      }
      const result = await skills.invoke({ agentId, ownerWalletAddress, network }, skillName, args);
      json(res, result.ok ? 200 : 422, { ok: result.ok, result });
      return;
    }

    // ── A2A durable-task read API ──────────────────────────────────────
    // Read-only: this surface never creates, updates, or settles a task.
    // It reads the same durable store the A2A server writes to (same state
    // DB file), so a task written by the A2A server is visible here and
    // survives a restart of either process. Public, like the standalone
    // A2A server's tasks API — task records are the agent's own evidence.
    if (method === 'GET' && (url === '/api/a2a/tasks' || url.startsWith('/api/a2a/tasks/'))) {
      if (!a2aTasksHandler) {
        json(res, 503, { ok: false, error: 'a2a_tasks_unavailable' });
        return;
      }
      if (a2aTasksHandler(req, res)) return;
      // Not a tasks route after all (e.g. an unknown /api/a2a/* path): fall through to 404.
    }

    json(res, 404, { ok: false, error: 'not found' });
  };
}

/** Serialise a wallet record for the wire: BigInt → decimal string. */
/**
 * Serialise a wallet record for the wire. Payment readiness is COMPUTED
 * at read time via `getPaymentReadiness()` — never a stored boolean (a
 * stored value would go stale the moment the chain state, the funding,
 * or the signing boundary changes). The full readiness result is
 * exposed as `paymentReadiness` (the 10-condition model) so callers
 * can show WHY an agent is not payment-ready; `paymentReady` /
 * `paymentReadinessMissing` remain the summary.
 *
 * Fail-closed: if the readiness computation throws (e.g. the signing
 * service is down AND the probe throws an unexpected error), the API
 * still responds — `paymentReady: false` with a record-derived
 * `paymentReadiness` fallback (`signing_key` / `signing_binding` /
 * `sponsor` / `policy` unknown, the other conditions derived from the
 * stored record). The wallet list is never 500'd because the signing
 * boundary is unavailable.
 */
function serialiseWallet(
  w: import('./walletStore.js').WalletRecord,
  wallets?: import('./agenticWallet.js').AgenticWalletManager,
) {
  let readiness: import('./agenticWallet.js').PaymentReadiness | null = null;
  try {
    if (wallets) {
      readiness = wallets.getPaymentReadiness(w.walletId);
    } else {
      throw new Error('no wallet manager');
    }
  } catch {
    readiness = null;
  }
  const paymentReadiness = readiness ?? fallbackReadiness(w);
  // Provisioning summary (Workstream D integration point 4): the
  // effective provisioning state for this wallet — `not_started` /
  // `prepared` / `submitted` / `confirmed` / `payment_ready` /
  // `failed` / `unknown` — with the confirmed-only account address
  // (null until the account is confirmed on chain; a `prepared`
  // build's *expected* address is never reported as an account).
  // Fail-closed: when the manager is absent or the join throws, the
  // record-only derivation is used (attempt null), never a 500.
  let provisioning: { state: string; accountAddress: string | null; detail: string };
  try {
    provisioning = wallets
      ? wallets.getProvisioningState(w.walletId)
      : deriveProvisioningState(w, null, paymentReadiness);
  } catch {
    provisioning = deriveProvisioningState(w, null, paymentReadiness);
  }
  return {
    walletId: w.walletId,
    agentId: w.agentId,
    ownerWalletAddress: w.ownerWalletAddress,
    network: w.network,
    genesisHash: w.genesisHash,
    accountAddress: w.accountAddress,
    signingPublicKeyHex: w.signingPublicKeyHex,
    status: w.status,
    fundingStatus: w.fundingStatus,
    balanceMicroCcd: w.balanceMicroCcd,
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
    deploymentStatus: w.deploymentStatus,
    recoveryCredentialStatus: w.recoveryCredentialStatus,
    credentialIndex: w.credentialIndex,
    threshold: w.threshold,
    recoveryPublicKeyHex: w.recoveryPublicKeyHex,
    paymentReady: paymentReadiness.ready,
    paymentReadinessMissing: paymentReadiness.missing,
    paymentReadiness,
    provisioning,
  };
}

/**
 * Record-derived readiness fallback for `serialiseWallet` when
 * `getPaymentReadiness()` throws. Probe-dependent conditions
 * (`signing_key`, `signing_binding`, `sponsor`, `policy`) are unknown
 * — the computation failed, so they cannot be evaluated — and are
 * reported missing; the other conditions are derived from the stored
 * record exactly as the live path derives them (including the index-25
 * rule: a credential index of 25 leaves no room for a recovery
 * credential, so `recovery_credential` is missing even when the
 * stored status claims verified).
 */
function fallbackReadiness(
  w: import('./walletStore.js').WalletRecord,
): import('./agenticWallet.js').PaymentReadiness {
  const agentCredential: import('./agenticWallet.js').PaymentReadiness['agentCredential'] =
    (w.deploymentStatus === 'step1_deployed' || w.deploymentStatus === 'step2_deployed') && w.accountAddress !== null
      ? 'deployed'
      : w.deploymentStatus === 'not_deployed'
        ? 'not_deployed'
        : 'unknown';
  const recoveryCredential: import('./agenticWallet.js').PaymentReadiness['recoveryCredential'] =
    w.recoveryCredentialStatus === 'verified'
      ? 'verified'
      : w.recoveryCredentialStatus === 'installed' || w.recoveryCredentialStatus === 'pending'
        ? 'installed_unverified'
        : w.recoveryCredentialStatus === 'not_installed'
          ? 'not_installed'
          : 'unknown';
  const recoveryBlockedByIndex =
    w.credentialIndex !== null && expectedRecoveryIdentityIndex(w.credentialIndex) === null;
  const network: import('./agenticWallet.js').PaymentReadiness['network'] =
    !w.genesisHash ? 'unknown' : w.genesisHash.toLowerCase() === TESTNET_GENESIS_HASH ? 'testnet' : 'wrong_network';
  const suspension: import('./agenticWallet.js').PaymentReadiness['suspension'] =
    w.status === 'paused' ? 'suspended' : w.status === 'revoked' ? 'revoked' : w.status === 'recovery_required' ? 'recovery_required' : 'clear';
  const missing: string[] = [];
  if (w.accountAddress === null) missing.push('account');
  if (agentCredential !== 'deployed') missing.push('agent_credential');
  if (recoveryCredential !== 'verified' || recoveryBlockedByIndex) missing.push('recovery_credential');
  missing.push('signing_key', 'signing_binding');
  if (w.fundingStatus !== 'funded') missing.push('funded');
  missing.push('sponsor', 'policy');
  if (suspension !== 'clear') missing.push('suspension');
  if (network !== 'testnet') missing.push('network');
  return {
    ready: false,
    missing,
    accountAddress: w.accountAddress,
    agentCredential,
    recoveryCredential,
    recoveryGuarantee: recoveryGuaranteeFor({ recoveryCredential, accountThreshold: w.threshold }),
    signingBoundary: 'unknown',
    funded: w.fundingStatus === 'funded',
    signingKey: 'unknown',
    signingBinding: 'unknown',
    sponsor: 'unknown',
    policy: 'unknown',
    suspension,
    network,
  };
}

/** Serialise a permission for the wire: BigInt → decimal string, Maps → counts. */
function serialisePermission(p: import('./permissions.js').AgentPermission) {
  const dayTotals: Record<string, string> = {};
  for (const [k, v] of p.dailySpent) dayTotals[k] = v.toString();
  const reservations = [...p.reservations.entries()].map(([id, r]) => ({
    id,
    amount: r.amount.toString(),
    status: r.status,
    createdAt: r.createdAt,
  }));
  return {
    agentId: p.agentId,
    walletAddress: p.walletAddress,
    network: p.network,
    pairingId: p.pairingId,
    enabled: p.enabled,
    paused: p.paused,
    revoked: p.revoked,
    policy: p.policy,
    limits: {
      perTxMicroCcd: p.limits.perTxMicroCcd === null ? null : p.limits.perTxMicroCcd.toString(),
      dailyMicroCcd: p.limits.dailyMicroCcd === null ? null : p.limits.dailyMicroCcd.toString(),
      periodMicroCcd: p.limits.periodMicroCcd === null ? null : p.limits.periodMicroCcd.toString(),
      periodSeconds: p.limits.periodSeconds,
    },
    recipientAllowlist: p.recipientAllowlist,
    expiresAt: p.expiresAt,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    dailySpent: dayTotals,
    periodSpent: p.periodSpent.toString(),
    periodStart: p.periodStart,
    reservations,
  };
}

/** Parse + validate a grant body into typed limits. */
function parseGrantInput(body: Record<string, unknown> | null):
  | { ok: true; walletAddress: string; agentId: string; challengeId: string; limits: import('./permissions.js').SpendingLimits; recipientAllowlist: string[] | null; policy: 'manual' | 'bounded_auto'; expiresAt: number | null }
  | { ok: false; reason: string } {
  if (!body) return { ok: false, reason: 'invalid body' };
  const walletAddress = body['walletAddress'];
  const agentId = body['agentId'];
  const challengeId = body['challengeId'];
  if (!validAddress(walletAddress)) return { ok: false, reason: 'invalid walletAddress' };
  if (typeof agentId !== 'string' || agentId.length < 1 || agentId.length > 64) return { ok: false, reason: 'invalid agentId' };
  if (!validId(challengeId)) return { ok: false, reason: 'invalid challengeId' };

  const policy = body['policy'] ?? 'manual';
  if (policy !== 'manual' && policy !== 'bounded_auto') return { ok: false, reason: 'invalid policy' };

  const limitsRaw = (body['limits'] ?? {}) as Record<string, unknown>;
  const parseLimit = (v: unknown, name: string): { ok: true; value: bigint | null } | { ok: false; reason: string } => {
    if (v === undefined || v === null) return { ok: true, value: null };
    if (typeof v !== 'string' || !/^\d+$/.test(v)) return { ok: false, reason: `invalid limits.${name}` };
    return { ok: true, value: BigInt(v) };
  };
  const perTx = parseLimit(limitsRaw['perTxMicroCcd'], 'perTxMicroCcd');
  if (!perTx.ok) return perTx;
  const daily = parseLimit(limitsRaw['dailyMicroCcd'], 'dailyMicroCcd');
  if (!daily.ok) return daily;
  const period = parseLimit(limitsRaw['periodMicroCcd'], 'periodMicroCcd');
  if (!period.ok) return period;

  let periodSeconds: number | null = null;
  const psRaw = limitsRaw['periodSeconds'];
  if (period.value !== null) {
    if (typeof psRaw !== 'number' || !Number.isSafeInteger(psRaw) || psRaw < 60 || psRaw > 366 * 86400) {
      return { ok: false, reason: 'invalid limits.periodSeconds' };
    }
    periodSeconds = psRaw;
  }

  let recipientAllowlist: string[] | null = null;
  const alRaw = body['recipientAllowlist'];
  if (alRaw !== undefined && alRaw !== null) {
    if (!Array.isArray(alRaw) || alRaw.length > 50) return { ok: false, reason: 'invalid recipientAllowlist' };
    for (const a of alRaw) {
      if (!validAddress(a)) return { ok: false, reason: 'recipientAllowlist has an invalid address' };
    }
    recipientAllowlist = alRaw as string[];
  }

  // Optional grant expiry (Unix seconds). A past expiry is refused by the
  // manager (`policy_expired`); the parser only checks the shape.
  let expiresAt: number | null = null;
  const expRaw = body['expiresAt'];
  if (expRaw !== undefined && expRaw !== null) {
    if (typeof expRaw !== 'number' || !Number.isSafeInteger(expRaw)) return { ok: false, reason: 'invalid expiresAt' };
    expiresAt = expRaw;
  }

  return {
    ok: true,
    walletAddress,
    agentId,
    challengeId,
    limits: { perTxMicroCcd: perTx.value, dailyMicroCcd: daily.value, periodMicroCcd: period.value, periodSeconds },
    recipientAllowlist,
    policy,
    expiresAt,
  };
}

/** Load account info, answering 502/422 on failure. Returns undefined when answered. */
async function loadAccount(deps: PairingServerDeps, address: string, res: ServerResponse): Promise<AccountInfo | null | undefined> {
  try {
    const info = await deps.getAccountInfo(address);
    if (info === null) {
      json(res, 422, { ok: false, error: 'account_not_found' });
      return undefined;
    }
    return info;
  } catch {
    json(res, 502, { ok: false, error: 'node_unavailable' });
    return undefined;
  }
}

export type { ConcordiumWalletProvider };
