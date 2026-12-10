/**
 * Local pairing server (wallet connection, pairing, permissions, agent wallets, skills, x402).
 *
 * A small, local-only HTTP server that backs the Connect Wallet / Agent Pairing
 * page. It owns the pairing session, issues challenges, verifies ownership against
 * on-chain account keys, verifies the agent's CIS-8004 identity + Agent Card, and
 * records an auditable, secret-free event log.
 *
 * Boundaries:
 *   - Binds to 127.0.0.1 by default. No authentication: it is a single-user local
 *     tool and must never be exposed on a public interface.
 *   - Never constructs, signs, or broadcasts a transaction.
 *   - Never stores a private key, recovery phrase, or signature. The wallet's
 *     signature is used transiently for verification and then discarded.
 *     The optional vault dependency holds encrypted key files
 *     (operator-unlocked); this handler never reads key material from it,
 *     only its lock state.
 *   - Fail-closed: with no node configured, verification returns `node_unavailable`
 *     rather than a simulated success.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AccountInfo } from '@concordium/web-sdk';
import { AccountAddress } from '@concordium/web-sdk';
import { PairingStore, verifyOwnership, type AgentIdentityVerification } from './pairing.js';
import type { SessionManager, SessionRecord } from './sessions.js';
import { createWalletChallenge } from './agenticWallet.js';
import { receiptFromTaskRecord } from '../a2a/commerceReceipt.js';
import { estimateDeploymentFeeMicroCcd } from './agentCredentialDeployment.js';
import { microCcdToCcd } from '../payments/x402.js';
import { OWNER_PRIMARY_WALLET } from '../core/walletRoles.js';
import { WalletSkills } from './walletSkills.js';
import { WalletSession } from './walletSession.js';
import type { ConcordiumWalletProvider } from './walletConnector.js';
import { createA2ATasksHandler } from '../a2a/server.js';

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
  /**
   * Owner primary account shown by the page (role summary, passport).
   * Defaults to `OWNER_PRIMARY_WALLET`; the wiring layer may override
   * it from the environment. It is a display/role value only —
   * authorization always uses the pairing record's wallet address.
   */
  ownerPrimaryAccount?: string;
}

/** Provisioning challenges issued by the wallet routes (short-lived, single-use). */
const challengeCache = new Map<string, ReturnType<typeof createWalletChallenge>>();

export interface PairingServerDeps {
  store: PairingStore;
  session: WalletSession;
  /**
   * Bearer-session manager. Optional; when absent, /api/pair returns
   * no session, GET /api/session and POST /api/session/revoke fail closed
   * with `session_unavailable`, and unlink/disconnect clear only the
   * in-memory WalletSession view. The production launcher wires
   * `stores.sessions` (SQLite-backed, durable).
   */
  sessions?: SessionManager;
  /**
   * Read-only account lookup. Return `null` when the account does not exist.
   * Throwing is a node/RPC failure and is reported as such.
   */
  getAccountInfo: (address: string) => Promise<AccountInfo | null>;
  /**
   * Live chain parameters (euroPerEnergy / microGTUPerEuro) for the
   * approval-page fee estimate. Optional; when absent or failing, the
   * estimate is null/unavailable — never a hardcoded fallback rate.
   */
  getChainParameters?: () => Promise<unknown>;
  /** CIS-8004 identity + Agent Card verification. */
  verifyAgentIdentity: (agentId: string, network: string) => Promise<AgentIdentityVerification>;
  /** Permission manager. Optional; when absent, permission routes fail closed. */
  permissions?: import('./permissions.js').PermissionManager;
  /** Agentic wallet manager. Optional; when absent, wallet routes fail closed. */
  walletManager?: import('./agenticWallet.js').AgenticWalletManager;
  /** Skills layer. Optional; when absent, skills routes fail closed. */
  skills?: WalletSkills;
  /**
   * Unified policy engine. Optional; when absent, the preflight reports
   * no policy boundary. Typed unknown here because policyEngine.ts is
   * not in this tree yet — the handler only presence-checks it; the
   * real PolicyEngine type arrives with the policy work.
   */
  policy?: unknown;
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
   * the pairing server never creates, updates, or settles a task through
   * this store handle — task writes happen only inside the mounted A2A
   * server. Reads through the mount are scoped to this server's default
   * provider and require a live pairing bearer session whenever a
   * session manager is wired.
   */
  a2aTasks?: import('../a2a/taskStore.js').A2ATaskStore;
  /**
   * Mounted A2A server (discovery + JSON-RPC execution/settlement +
   * task records) for the configured provider agent. Optional; when
   * absent, the A2A paths are not served here (the pairing 404
   * answers). When present, requests matching the server's own surface
   * (its `handlesRequest` predicate: per-agent card, per-agent
   * JSON-RPC, /api/a2a/tasks) are delegated to it untouched — the
   * pairing server adds no rewriting and no second payment path; the
   * mounted server enforces its own task token on the task surfaces
   * and keeps its own readiness, reservation, attribution, and
   * chain-verification gates. The mounted server never reads or
   * modifies owner authorizations. When absent, the read-only tasks
   * mount below serves the same records from the shared store, scoped
   * to this server's default provider and gated on a live pairing
   * bearer session whenever a session manager is wired.
   */
  a2aServer?: import('../a2a/server.js').A2AServer;
  /**
   * Embedded-wallet signing context (agent-wallet approval page). Optional;
   * when absent, the agent-wallet signing routes fail closed. The wiring
   * layer builds the context bound to one session and one wallet.
   *
   * Two shapes are accepted:
   *   - `{ context }` — a single pre-built context (tests, single session).
   *   - `{ resolveContext, decideApproval?, onSessionWalletReady? }` —
   *     per-session contexts from a registry: `resolveContext(sessionId)`
   *     returns the context for that pairing (creating it when the
   *     pairing is paired and its agent wallet has a confirmed on-chain
   *     account) or null; `decideApproval` consumes a token across all
   *     cached contexts (the token names its own context);
   *     `onSessionWalletReady(sessionId)` is called after a successful
   *     pairing / wallet provisioning so the context exists before the
   *     first signing request, instead of only on first use.
   */
  agentWallet?: {
    context?: import('./embeddedWalletContext.js').EmbeddedWalletContext;
    resolveContext?: (sessionId: string) => import('./embeddedWalletContext.js').EmbeddedWalletContext | null;
    decideApproval?: (args: {
      approvalToken: string;
      decision: 'approve' | 'reject';
    }) => Promise<import('./embeddedWalletContext.js').DecideApprovalResult>;
    onSessionWalletReady?: (sessionId: string) => void;
  };
  /**
   * Checkout service (`/prepare` → approval → signing → `/confirm`).
   * Optional; when absent, the checkout routes fail closed.
   */
  checkout?: import('./checkout.js').CheckoutService;
  /**
   * Encrypted key vault (operator-unlocked). Optional; when absent, the
   * vault routes fail closed with `vault_unavailable` and provisioning /
   * signing report the store's own errors. Only the lock state and the
   * unlock/lock operations are exposed here — no key material, no
   * passphrase, no vault paths. The launcher enforces loopback-only
   * access at the socket level; this handler adds no authentication of
   * its own, like every other route here.
   */
  vault?: {
    isUnlocked(): boolean;
    unlock(passphrase: string): void;
    lock(): void;
  };
  config: PairingServerConfig;
}

/** Conservative energy for a plain CCD transfer (NRG); the signed header is authoritative. */
const TRANSFER_ENERGY_NRG = 700n;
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

/**
 * Read a `Bearer <id>.<secret>` token from the Authorization header.
 * Header only — a token in a query param or body is never accepted, so a
 * bearer credential can never leak into a URL, a log line, or a referrer.
 */
function bearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? (match[1] as string).trim() : null;
}

/**
 * Public session view for GET /api/session: the exact fields the dashboard
 * validates (`wallet-connect.mjs`), and nothing else. The record's
 * `secretHash` is never serialised — it is not a field the client needs
 * and it must never cross the wire.
 */
function publicSession(session: SessionRecord, nowSec: number) {
  return {
    id: session.id,
    walletAddress: session.walletAddress,
    agentId: session.agentId,
    network: session.network,
    pairingId: session.pairingId,
    status: session.status,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
    remainingSeconds: Math.max(0, session.expiresAt - nowSec),
  };
}

/** Resolve the signing context for a session id (per-session registry, else the single context). */
function agentWalletContextFor(
  deps: PairingServerDeps,
  sessionId: string,
): import('./embeddedWalletContext.js').EmbeddedWalletContext | null {
  const aw = deps.agentWallet;
  if (!aw) return null;
  if (aw.resolveContext) return aw.resolveContext(sessionId);
  return aw.context ?? null;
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
  // writes to. Built once here; the mount below delegates to it when no
  // full A2A server is mounted (the mounted server serves the same
  // records from its own store handle). When a session manager is wired,
  // every read requires a live pairing bearer session (the same
  // credential the dashboard holds after pairing), and the read scope
  // is the agent bound to that session — never the caller-supplied
  // filter, never the static default. With no session manager wired
  // there is no gate, as before, and reads fall back to this server's
  // default provider; the production launcher always wires one.
  const a2aTasksHandler = deps.a2aTasks
    ? createA2ATasksHandler(deps.a2aTasks, {
        providerAgentId: config.defaultAgentId,
        // The scope is the agent bound to the live bearer session.
        // No session manager wired means no per-request identity, so
        // the static default applies (legacy unwired mount; the
        // production launcher always wires one). A manager that is
        // wired but resolves no live session — missing, expired, or
        // revoked token, including a session that lapsed after the
        // gate check — denies the request instead of falling back:
        // the static default must never stand in for a dead session.
        // A live session whose record carries no agent id denies the
        // request the same way.
        resolveProvider: (req) => {
          if (!deps.sessions) return undefined;
          const session = resolveBearerSession(req, deps.sessions);
          if (session === null) return null;
          return session.agentId.length > 0 ? session.agentId : null;
        },
        ...(deps.sessions
          ? { authorize: (req) => hasValidBearerSession(req, deps.sessions as SessionManager) }
          : {}),
      })
    : null;

  // JSON responder for the commerce routes, mirroring the alias the
  // runtime routes define in the source tree (those routes are not in
  // this tree yet). It is exactly the module-level json helper.
  const runtimeJson = (res: ServerResponse, status: number, body: Record<string, unknown>): void => {
    json(res, status, body);
  };

  /**
   * Resolve the bearer session for this request, or null when there is
   * no session manager, no bearer token, or no live session. The
   * session record carries the agent the session is bound to, which is
   * the provider scope for the mounted tasks read API.
   */
  function resolveBearerSession(req: IncomingMessage, sessions: SessionManager | undefined): SessionRecord | null {
    if (!sessions) return null;
    const token = bearerToken(req);
    if (token === null) return null;
    const resolved = sessions.resolveSession(token);
    return resolved.ok ? resolved.session : null;
  }

  /**
   * Pure session check for the mounted tasks read API: true only when
   * the request carries a live pairing bearer session. Answers nothing
   * itself (the handler answers 401); a missing manager means no
   * session can be valid.
   */
  function hasValidBearerSession(req: IncomingMessage, sessions: SessionManager | undefined): boolean {
    if (!sessions) return false;
    return resolveBearerSession(req, sessions) !== null;
  }

  /**
   * Resolve the bearer session for this request. Returns the record, or
   * null after answering the failure (401 with the manager's reason
   * verbatim; 503 when no session manager is wired). A missing or
   * malformed Authorization header is a 401 `malformed_token`, never a
   * 400 — the caller treats any 401 as an unauthenticated state.
   */
  function requireBearerSession(req: IncomingMessage, res: ServerResponse): SessionRecord | null {
    const sessions = deps.sessions;
    if (!sessions) {
      json(res, 503, { ok: false, error: 'session_unavailable' });
      return null;
    }
    const token = bearerToken(req);
    if (token === null) {
      json(res, 401, { ok: false, error: 'malformed_token' });
      return null;
    }
    const resolved = sessions.resolveSession(token);
    if (!resolved.ok) {
      json(res, 401, { ok: false, error: resolved.reason });
      return null;
    }
    return resolved.session;
  }

  /**
   * A live session is not yet an operator credential for the vault: the
   * session's pairing signer must also be the configured owner of the
   * default agent. A session minted for any other account (another
   * agent's owner, a stale pairing identity) is refused with 403
   * `owner_mismatch` — the same name the payment routes use. When no
   * owner is configured (dev/test deployments), any live paired
   * session remains the gate, exactly as before.
   */
  function isConfiguredOperatorSession(session: SessionRecord): boolean {
    const owner = deps.config.ownerPrimaryAccount;
    return !owner || session.walletAddress === owner;
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = (req.url ?? '/').split('?')[0]!;
    const method = req.method ?? 'GET';

    if (method === 'GET' && url === '/api/config') {
      json(res, 200, {
        ok: true,
        network: config.network,
        defaultAgentId: config.defaultAgentId,
        ownerPrimaryAccount: config.ownerPrimaryAccount ?? OWNER_PRIMARY_WALLET,
        nodeConfigured: true,
        registryConfigured: true,
      });
      return;
    }

    // ── Vault (operator unlock / lock / status) ────────────────────────
    // The passphrase is read from the request body, used once to unlock,
    // and never logged, echoed, or stored. The status answer carries the
    // lock boolean only — never key material, paths, or counts. A wrong
    // passphrase is refused here with a generic 422 (`vault_unlock_failed`):
    // unlock validates the passphrase against the sealed vault files
    // before replacing any state, so a failed unlock leaves the vault
    // exactly as it was — still locked, or still unlocked under the
    // previous passphrase — and never leaks which file failed.
    if (method === 'GET' && url === '/api/vault/status') {
      if (!deps.vault) {
        json(res, 503, { ok: false, error: 'vault_unavailable' });
        return;
      }
      json(res, 200, { ok: true, locked: !deps.vault.isUnlocked() });
      return;
    }

    if (method === 'POST' && url === '/api/vault/unlock') {
      if (!deps.vault) {
        json(res, 503, { ok: false, error: 'vault_unavailable' });
        return;
      }
      // Operator gate: only a live owner-paired bearer session may open
      // the signing vault. Loopback binding alone is not access control
      // (the site proxy forwards any local caller), so an unauthenticated
      // request is refused before the body is even parsed — no online
      // passphrase guessing without a session, and no lock/unlock DoS.
      const operator = requireBearerSession(req, res);
      if (!operator) return;
      if (!isConfiguredOperatorSession(operator)) {
        json(res, 403, { ok: false, error: 'owner_mismatch' });
        return;
      }
      const body = await readJson(req);
      const passphrase = body?.['passphrase'];
      if (typeof passphrase !== 'string' || passphrase.length === 0) {
        json(res, 400, { ok: false, error: 'passphrase required' });
        return;
      }
      try {
        deps.vault.unlock(passphrase);
      } catch {
        json(res, 422, { ok: false, error: 'vault_unlock_failed' });
        return;
      }
      json(res, 200, { ok: true, locked: false });
      return;
    }

    if (method === 'POST' && url === '/api/vault/lock') {
      if (!deps.vault) {
        json(res, 503, { ok: false, error: 'vault_unavailable' });
        return;
      }
      // Same operator gate as unlock: a live owner-paired bearer session
      // is required before the vault state may be changed at all.
      const operator = requireBearerSession(req, res);
      if (!operator) return;
      if (!isConfiguredOperatorSession(operator)) {
        json(res, 403, { ok: false, error: 'owner_mismatch' });
        return;
      }
      deps.vault.lock();
      json(res, 200, { ok: true, locked: true });
      return;
    }

    if (method === 'GET' && url === '/api/status') {
      json(res, 200, { ok: true, session: session.snapshot() });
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
      // The check answers only for the flow that issued the challenge:
      // a challenge issued for another flow, or for another agent, must
      // not verify here. Same order as the pairing fast path below, and
      // before any node lookup or signature verification. A refused
      // challenge is not consumed, so it stays usable for the flow it
      // was issued for. The agent is always bound: the only supported
      // caller (web wallet-connect) always states one, and a pairing
      // challenge cannot be issued without one, so a request without
      // an agentId has no legitimate sender.
      if (challenge.purpose !== 'pairing') {
        json(res, 422, { ok: false, error: 'wrong_challenge_purpose' });
        return;
      }
      const agentId = body?.['agentId'];
      if (agentId === undefined || agentId === null) {
        json(res, 400, { ok: false, error: 'missing agentId' });
        return;
      }
      if (typeof agentId !== 'string' || agentId.length < 1 || agentId.length > 64) {
        json(res, 400, { ok: false, error: 'invalid agentId' });
        return;
      }
      if (challenge.agentId !== agentId) {
        json(res, 422, { ok: false, error: 'challenge_agent_mismatch' });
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

    // ── Re-authentication (already-paired agents only) ───────────────
    // A fresh session for an existing pairing, without unlinking and
    // without changing the signer. The challenge is bound to the agent
    // and to the pairing's registered wallet address; only a signature
    // from that address, over a live single-use re-auth challenge,
    // issues a session. No pairing record is created, modified, or
    // deleted here, and no payment, signing, or permission state is
    // touched.
    if (method === 'POST' && url === '/api/reauth/challenge') {
      const body = await readJson(req);
      const agentId = body?.['agentId'];
      if (typeof agentId !== 'string' || agentId.length < 1 || agentId.length > 64) {
        json(res, 400, { ok: false, error: 'invalid agentId' });
        return;
      }
      const existing = store.findPaired(agentId, config.network);
      if (!existing) {
        json(res, 404, { ok: false, error: 'not_paired' });
        return;
      }
      const challenge = store.issueChallenge(agentId, config.network, undefined, 'reauth');
      json(res, 200, {
        ok: true,
        challengeId: challenge.id,
        message: challenge.message,
        network: challenge.network,
        expiresAt: challenge.expiresAt,
        walletAddress: existing.walletAddress,
      });
      return;
    }

    if (method === 'POST' && url === '/api/reauth') {
      const body = await readJson(req);
      const agentId = body?.['agentId'];
      const challengeId = body?.['challengeId'];
      const walletAddress = body?.['walletAddress'];
      if (typeof agentId !== 'string' || agentId.length < 1 || agentId.length > 64 || !validId(challengeId) || !validAddress(walletAddress)) {
        json(res, 400, { ok: false, error: 'invalid agentId, challengeId, or walletAddress' });
        return;
      }
      // A session is the whole point of this endpoint: fail closed
      // before consuming the challenge when no session manager is wired.
      if (!deps.sessions) {
        json(res, 503, { ok: false, error: 'session_unavailable' });
        return;
      }
      // Fast path before any node lookup or signature verification, in
      // the same order the store enforces: challenge binding, then
      // pairing, then registered signer. Only the pairing's wallet
      // address may re-authenticate this agent.
      const presented = store.getChallenge(challengeId);
      if (!presented) {
        json(res, 404, { ok: false, error: 'unknown_challenge' });
        return;
      }
      if (presented.purpose !== 'reauth') {
        json(res, 422, { ok: false, error: 'wrong_challenge_purpose' });
        return;
      }
      if (presented.agentId !== agentId) {
        json(res, 422, { ok: false, error: 'challenge_agent_mismatch' });
        return;
      }
      const existing = store.findPaired(agentId, config.network);
      if (!existing) {
        json(res, 404, { ok: false, error: 'not_paired' });
        return;
      }
      if (existing.walletAddress !== walletAddress) {
        json(res, 422, { ok: false, error: 'wrong_signer' });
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
      const result = await store.verifyAndReauth({
        agentId,
        walletAddress,
        challengeId,
        signature,
        accountInfo,
        network: config.network,
      });
      if (!result.ok) {
        const status = result.reason === 'unknown_challenge' || result.reason === 'not_paired' ? 404 : 422;
        json(res, status, { ok: false, error: result.reason });
        return;
      }
      // Issue the bearer token for the verified (wallet, agent,
      // network, pairing) tuple. supersede:true keeps one live session
      // per tuple: the session this replaces is revoked in the same
      // transaction that creates this one.
      let sessionField: { id: string; secret: string; expiresAt: number } | undefined;
      try {
        const created = deps.sessions.createSession({
          walletAddress: result.pairing.walletAddress,
          agentId,
          network: config.network,
          pairingId: result.pairing.id,
          supersede: true,
        });
        sessionField = {
          id: created.credential.id,
          secret: created.credential.secret,
          expiresAt: created.session.expiresAt,
        };
      } catch (e) {
        // Secret-free: a creation failure carries no token material.
        // The challenge is already consumed, so the client must request
        // a fresh one; the pairing itself is untouched.
        console.error(
          `session issuance failed for re-auth pairing ${result.pairing.id}: ${e instanceof Error ? e.message : 'unknown error'}`,
        );
      }
      if (!sessionField) {
        json(res, 503, { ok: false, error: 'session_unavailable' });
        return;
      }
      json(res, 200, { ok: true, session: sessionField, agentId, walletAddress: result.pairing.walletAddress, pairingId: result.pairing.id });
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
      // Fast path before any node lookup or signature verification, in
      // the same order the store enforces: challenge binding first. Only
      // a live pairing challenge issued for this agent may pair it.
      const presented = store.getChallenge(challengeId);
      if (!presented) {
        json(res, 404, { ok: false, error: 'unknown_challenge' });
        return;
      }
      if (presented.purpose !== 'pairing') {
        json(res, 422, { ok: false, error: 'wrong_challenge_purpose' });
        return;
      }
      if (presented.agentId !== agentId) {
        json(res, 422, { ok: false, error: 'challenge_agent_mismatch' });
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
      });
      if (!result.ok) {
        const status =
          result.reason === 'unknown_challenge'
            ? 404
            : result.reason === 'already_paired' || result.reason === 'agent_rejected'
              ? 409
              : 422;
        json(res, status, { ok: false, error: result.reason });
        return;
      }
      // A successful pairing is a session a signing context can bind to:
      // build it now so the agent-wallet routes work before the first
      // signing request (the registry also builds lazily on first use).
      deps.agentWallet?.onSessionWalletReady?.(result.pairing.id);
      // Issue the bearer session for this verified (wallet, agent,
      // network, pairing) tuple. The session evidences the pairing, so
      // walletAddress is the pairing signer (pairings.wallet_address),
      // not the provisioning authorizer. supersede:true keeps one live
      // session per tuple. A session-creation failure must not fail a
      // pairing that already succeeded (a retry would hit
      // already_paired): return the pairing with no session field and
      // let the client report SESSION_UNAVAILABLE.
      let sessionField: { id: string; secret: string; expiresAt: number } | undefined;
      if (deps.sessions) {
        try {
          const created = deps.sessions.createSession({
            walletAddress: result.pairing.walletAddress,
            agentId,
            network: config.network,
            pairingId: result.pairing.id,
            supersede: true,
          });
          sessionField = {
            id: created.credential.id,
            secret: created.credential.secret,
            expiresAt: created.session.expiresAt,
          };
        } catch (e) {
          // Secret-free: a creation failure carries no token material.
          console.error(
            `session issuance failed for pairing ${result.pairing.id}: ${e instanceof Error ? e.message : 'unknown error'}`,
          );
        }
      }
      json(res, 200, { ok: true, pairing: result.pairing, ...(sessionField ? { session: sessionField } : {}) });
      return;
    }

    if (method === 'POST' && url === '/api/unlink') {
      const body = await readJson(req);
      const pairingId = body?.['pairingId'];
      if (!validId(pairingId)) {
        json(res, 400, { ok: false, error: 'invalid pairingId' });
        return;
      }
      // The record names the agent / network / wallet the revocation
      // covers: read it before revoking, so the cleanup below targets
      // exactly this pairing.
      const pairing = store.getPairing(pairingId);
      const revoked = store.revoke(pairingId);
      if (pairing) {
        // A prepared checkout must not outlive its pairing: cancel
        // every still-prepared checkout for this agent (releasing each
        // reservation) and invalidate the wallet permission, so no
        // prepared checkout can confirm after the unlink. This runs
        // synchronously with the revocation above, so a confirm that
        // has not already started cannot slip in between.
        deps.checkout?.cancelPreparedForAgent(pairing.agentId, pairing.network);
        deps.permissions?.invalidateWallet(pairing.walletAddress);
      }
      // Durable sessions bound to this pairing die with it.
      deps.sessions?.revokeSessionsForPairing(pairingId);
      session.unlinkAgent();
      json(res, 200, { ok: revoked, revoked });
      return;
    }

    if (method === 'POST' && url === '/api/disconnect') {
      const snap = session.snapshot();
      const walletAddress = snap.address;
      const pairingId = snap.pairingId;
      store.disconnect(pairingId ?? '');
      session.disconnect();
      // Durable sessions die with the wallet context: pairing-scoped
      // when the view names a pairing, else wallet-scoped.
      if (pairingId) deps.sessions?.revokeSessionsForPairing(pairingId);
      else if (walletAddress) deps.sessions?.revokeSessionsForWallet(walletAddress);
      // Unlinking a wallet invalidates every permission derived from it.
      if (walletAddress) deps.permissions?.invalidateWallet(walletAddress);
      json(res, 200, { ok: true, session: session.snapshot() });
      return;
    }

    // ── Bearer sessions ─────────────────────────────────────
    // Evidence of authentication only: a valid session proves the
    // presenter completed a verified pairing. It authorises no payment,
    // signing, or permission change — the payment routes keep enforcing
    // pairing existence + presenter-vs-owner checks regardless of
    // session state.
    if (method === 'GET' && url === '/api/session') {
      const record = requireBearerSession(req, res);
      if (!record) return;
      json(res, 200, {
        authenticated: true,
        session: publicSession(record, deps.sessions!.nowSeconds()),
      });
      return;
    }

    if (method === 'POST' && url === '/api/session/revoke') {
      const sessions = deps.sessions;
      if (!sessions) {
        json(res, 503, { ok: false, error: 'session_unavailable' });
        return;
      }
      const token = bearerToken(req);
      if (token === null) {
        json(res, 401, { ok: false, error: 'malformed_token' });
        return;
      }
      const resolved = sessions.resolveSession(token);
      if (!resolved.ok) {
        // Already revoked is the desired end state: confirm it instead
        // of reporting a failure for an idempotent disconnect.
        if (resolved.reason === 'session_revoked') {
          json(res, 200, { ok: true, revoked: true });
          return;
        }
        json(res, 401, { ok: false, error: resolved.reason });
        return;
      }
      const revoked = sessions.revokeSession(resolved.session.id);
      json(res, 200, { ok: true, revoked });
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
      // Pairing gate is existence-only: an ACTIVE pairing for (agent,
      // network). The grantor proves the grant with a fresh challenge
      // signature below; the pairing's signer need not equal the grantor.
      const pairing = store.findPaired(parsed.agentId, config.network);
      if (!pairing) {
        json(res, 422, { ok: false, error: 'agent_not_paired' });
        return;
      }
      // A `bounded_auto` grant goes through the strict creation path:
      // the spec is validated (finite ordered caps, non-empty allowlist,
      // per-transaction cap within the single-payment ceiling) before
      // any challenge is consumed. `manual` grants stay on the
      // permissive legacy path.
      const result =
        parsed.policy === 'bounded_auto'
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

    // ── Agent-wallet signing routes (embedded-wallet approval page) ──
    // Distinct from the owner registration pages and from the permission
    // approval routes above: these serve signing requests from an
    // embedded wallet context (iframe), minting a single-use approval
    // token per request exactly like the permission-approval model, and
    // signing only after an explicit decision on that token.
    //
    // What binds a request here — and what does not:
    // - The session id IS the pairing id: a deterministic hash of public
    //   inputs (agent id, wallet address, network) plus the creation
    //   second. Anyone who knows those inputs can compute it. It is a
    //   lookup key for the pairing's own session context, never a
    //   credential, and must never be treated as one.
    // - `origin` arrives in the request body and is checked against the
    //   context's allow-list. It is a caller-supplied string, not a
    //   verified HTTP Origin header.
    // - What the server does enforce: the pairing server binds
    //   loopback-only (a non-loopback bind refuses startup, and
    //   requests that did not arrive on a loopback socket are refused);
    //   the request is validated against the pairing's own live session
    //   context and wallet; each nonce is accepted once; the approval
    //   token is single-use, expires, and is consumed before any
    //   signing; the transaction is re-validated before signing and the
    //   signer runs its own permission gates.
    // - Residual risk: a caller that already reaches this loopback
    //   server can mint a request and approve it with the returned
    //   token without a human in the loop. The approval page is the
    //   human step; the server cannot tell it apart from a direct
    //   loopback caller. The exposure is bounded by the loopback bind
    //   plus the signer's permission gates (caps, recipient allow-list)
    //   and transaction validation.
    if (method === 'POST' && url === '/api/agent-wallet/request') {
      const body = await readJson(req);
      const origin = body?.['origin'];
      const requestId = body?.['requestId'];
      const sessionId = body?.['sessionId'];
      const nonce = body?.['nonce'];
      const txJson = body?.['txJson'];
      if (
        typeof origin !== 'string' || typeof requestId !== 'string' ||
        typeof sessionId !== 'string' || typeof nonce !== 'string' ||
        txJson === undefined || txJson === null || typeof txJson !== 'object' || Array.isArray(txJson)
      ) {
        json(res, 400, { ok: false, error: 'invalid origin, requestId, sessionId, nonce, or txJson' });
        return;
      }
      // Per-session context: the session id is the pairing id, so the
      // request is validated against the pairing's own wallet — never
      // against another session's context.
      const context = agentWalletContextFor(deps, sessionId);
      if (!context) {
        json(res, 503, { ok: false, error: 'agent_wallet_unavailable' });
        return;
      }
      const result = context.handleRequest({ origin, requestId, sessionId, nonce, txJson });
      if (!result.ok) {
        json(res, 422, { ok: false, error: result.reason });
        return;
      }
      // Live fee estimate from chain parameters — never a hardcoded
      // rate. Without a provider, or when the node read fails, the
      // estimate is explicitly unavailable; the page must not show a
      // fabricated number, and the estimate never gates signing.
      let feeEstimateMicroCcd: string | null = null;
      if (deps.getChainParameters) {
        try {
          const est = estimateDeploymentFeeMicroCcd(BigInt(result.summary.energy), await deps.getChainParameters());
          if (est.ok) feeEstimateMicroCcd = est.fee.toString();
        } catch { feeEstimateMicroCcd = null; }
      }
      json(res, 200, { ...result, summary: { ...result.summary, feeEstimateMicroCcd, feeEstimateSource: feeEstimateMicroCcd !== null ? 'live-chain-parameters' : 'unavailable' } });
      return;
    }

    if (method === 'POST' && url === '/api/agent-wallet/decision') {
      const body = await readJson(req);
      const approvalToken = body?.['approvalToken'];
      const decision = body?.['decision'];
      if (typeof approvalToken !== 'string' || (decision !== 'approve' && decision !== 'reject')) {
        json(res, 400, { ok: false, error: 'invalid approvalToken or decision' });
        return;
      }
      // The token names its own context: a per-session registry searches
      // its cached contexts; a single pre-built context decides directly.
      // No context at all fails closed.
      const aw = deps.agentWallet;
      const result = aw?.decideApproval
        ? await aw.decideApproval({ approvalToken, decision })
        : aw?.context
          ? await aw.context.decideApproval({ approvalToken, decision })
          : null;
      if (!result) {
        json(res, 503, { ok: false, error: 'agent_wallet_unavailable' });
        return;
      }
      if (!result.ok) {
        json(res, 422, { ok: false, error: result.reason });
        return;
      }
      json(res, 200, { ok: true, response: result.response });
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

    // Wallet reads stay unauthenticated query-param reads (documented
    // limitation — do not "fix" by gating without a separate decision):
    // (signing-site/pair.html) reads /api/wallets + /api/wallet after a
    // plain wallet connect, with no bearer session at all, and the
    // prototype dashboard's owner-balance read sends no bearer either.
    // The prototype dashboard does send a bearer on these reads via
    // authenticatedJson, but the server does not require it. Gating
    // them would break the served page's wallet panel. These reads
    // expose no key material (signing keys stay in the vault) and the
    // balance read is public chain data; payment and signing routes
    // keep their own pairing + owner_mismatch gates regardless.
    if (method === 'GET' && url === '/api/wallets') {
      if (!wallets) {
        json(res, 503, { ok: false, error: 'wallet_store_unavailable' });
        return;
      }
      const owner = new URL(req.url ?? '/', 'http://x').searchParams.get('owner');
      if (!owner) {
        json(res, 400, { ok: false, error: 'owner query param required' });
        return;
      }
      json(res, 200, { ok: true, network: config.network, wallets: wallets.listByOwner(owner).map(serialiseWallet) });
      return;
    }

    if (method === 'GET' && url === '/api/wallet') {
      if (!wallets) {
        json(res, 503, { ok: false, error: 'wallet_store_unavailable' });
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
      json(res, 200, { ok: true, wallet: serialiseWallet(w), events: wallets.events(walletId, 50) });
      return;
    }

    // Live chain balance for one wallet (or one account address). This is
    // a REAL `getAccountInfo` read against the configured node — never a
    // stored record value, never a placeholder, never a mock. The stored
    // `balanceMicroCcd` on the wallet record is a funding observation,
    // not a chain read; this route is the one the dashboard shows.
    // Failures are honest: a down node is 502, a missing account is 422,
    // a wallet with no on-chain account yet is 200 with available:false.
    // No number is ever invented.
    if (method === 'GET' && url === '/api/wallet/balance') {
      if (!wallets) {
        json(res, 503, { ok: false, error: 'wallet_store_unavailable' });
        return;
      }
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const walletId = q.get('walletId');
      const address = q.get('address');
      let accountAddress: string | null = null;
      let resolvedWalletId: string | null = null;
      if (walletId) {
        const w = wallets.get(walletId);
        if (!w) {
          json(res, 404, { ok: false, error: 'wallet_not_found' });
          return;
        }
        resolvedWalletId = w.walletId;
        accountAddress = w.accountAddress;
      } else if (address) {
        if (!validAddress(address)) {
          json(res, 400, { ok: false, error: 'invalid address' });
          return;
        }
        accountAddress = address;
      } else {
        json(res, 400, { ok: false, error: 'walletId or address query param required' });
        return;
      }
      if (accountAddress === null) {
        json(res, 200, {
          ok: true,
          available: false,
          reason: 'account_not_found',
          ...(resolvedWalletId ? { walletId: resolvedWalletId } : {}),
          accountAddress: null,
          balanceMicroCcd: null,
          balanceCcd: null,
        });
        return;
      }
      let info: AccountInfo | null;
      try {
        info = await deps.getAccountInfo(accountAddress);
      } catch {
        json(res, 502, { ok: false, error: 'node_unavailable' });
        return;
      }
      if (info === null) {
        json(res, 422, { ok: false, error: 'account_not_found' });
        return;
      }
      const balanceMicroCcd = accountBalanceMicroCcd(info);
      if (balanceMicroCcd === null) {
        json(res, 502, { ok: false, error: 'node_unavailable' });
        return;
      }
      json(res, 200, {
        ok: true,
        available: true,
        source: 'chain',
        ...(resolvedWalletId ? { walletId: resolvedWalletId } : {}),
        accountAddress,
        balanceMicroCcd,
        balanceCcd: microCcdToCcd(balanceMicroCcd),
      });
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
      const accountInfo = await loadAccount(deps, ownerWalletAddress, res);
      if (accountInfo === undefined) return;
      const result = await wallets.provision({
        ownerWalletAddress,
        agentId,
        network: config.network,
        genesisHash: config.genesisHash ?? '',
        pairingId: store.findPaired(agentId, config.network)?.id ?? '',
        challenge,
        signature: body?.['signature'],
        accountInfo,
      });
      if (!result.ok) {
        json(res, 422, { ok: false, error: result.reason });
        return;
      }
      // A provisioned wallet completes the session's signing context:
      // build it now (the registry also builds lazily on first use).
      const provisionedPairing = store.findPaired(agentId, config.network);
      if (provisionedPairing) deps.agentWallet?.onSessionWalletReady?.(provisionedPairing.id);
      json(res, 200, { ok: true, created: result.created, wallet: serialiseWallet(result.wallet) });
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
      let r: { ok: boolean; reason?: string };
      if (action === 'pause') r = wallets.pause(walletId);
      else if (action === 'resume') r = wallets.resume(walletId);
      else if (action === 'revoke') r = wallets.revoke(walletId);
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
      // Pairing gate is existence-only: an ACTIVE pairing for (agent,
      // network). The presented account is validated against the
      // resolved wallet's owner inside the access flow
      // (`wallet_get_status` → `owner_mismatch`); a pairing whose
      // signer differs from the authorizer no longer blocks access.
      const paired = store.findPaired(agentId, network) !== undefined;
      if (!paired) {
        json(res, 403, { ok: false, error: 'agent_not_paired' });
        return;
      }
      const outcome = await x402.client.requestAccess(x402.provider, { agentId, ownerWalletAddress, network });
      json(res, outcome.status, { ok: outcome.status === 200, outcome });
      return;
    }

    // ── x402 checkout routes (`/prepare` → approval → signing → `/confirm`) ──
    // Thin orchestration over the existing core (see `src/pairing/checkout.ts`):
    // prepare builds the unsigned transaction, the caller signs it through
    // the embedded-wallet approval page, confirm settles it through
    // `authorizePayment` + the provider's independent chain verification.
    // Only a provider-confirmed finalized transaction is a success; every
    // other outcome is reported with its own status, never as success.
    const checkout = deps.checkout;

    if (method === 'POST' && url === '/api/x402/prepare') {
      if (!checkout) {
        json(res, 503, { ok: false, error: 'checkout_unavailable' });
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
      // Explicit send terms are optional (all three, or none): a dashboard
      // send names its recipient + amount; a resource checkout uses the
      // provider's challenge terms. The sponsor still comes from the
      // challenge, never from the caller.
      const payTo = body?.['payTo'];
      const amountMicroCcd = body?.['amountMicroCcd'];
      const resourceUrl = body?.['resourceUrl'];
      if (
        (payTo !== undefined && typeof payTo !== 'string') ||
        (amountMicroCcd !== undefined && typeof amountMicroCcd !== 'string') ||
        (resourceUrl !== undefined && typeof resourceUrl !== 'string')
      ) {
        json(res, 400, { ok: false, error: 'invalid payTo, amountMicroCcd, or resourceUrl' });
        return;
      }
      const result = await checkout.prepare({
        agentId,
        ownerWalletAddress,
        network,
        ...(payTo !== undefined ? { payTo } : {}),
        ...(amountMicroCcd !== undefined ? { amountMicroCcd } : {}),
        ...(resourceUrl !== undefined ? { resourceUrl } : {}),
      });
      if (!result.ok) {
        const status = result.reason === 'agent_not_paired' ? 403 : 422;
        json(res, status, { ok: false, error: result.reason });
        return;
      }
      json(res, 200, { ok: true, checkout: result.checkout });
      return;
    }

    if (method === 'POST' && url === '/api/x402/confirm') {
      if (!checkout) {
        json(res, 503, { ok: false, error: 'checkout_unavailable' });
        return;
      }
      const body = await readJson(req);
      const checkoutId = body?.['checkoutId'];
      const signedTransaction = body?.['signedTransaction'];
      if (typeof checkoutId !== 'string' || signedTransaction === undefined || signedTransaction === null || typeof signedTransaction !== 'object' || Array.isArray(signedTransaction)) {
        json(res, 400, { ok: false, error: 'invalid checkoutId or signedTransaction' });
        return;
      }
      const result = await checkout.confirm({ checkoutId, signedTransaction });
      if (result.ok) {
        json(res, 200, { ok: true, status: result.status, checkout: result.checkout, receipt: result.receipt });
        return;
      }
      const status =
        result.reason === 'unknown_checkout' ? 404
        : result.reason === 'checkout_already_confirmed' ? 409
        : result.reason === 'checkout_expired' || result.reason.startsWith('signed_transaction_mismatch') ? 422
        : result.reason === 'agent_not_paired' || result.reason === 'permission_revoked' ? 403
        : 200;
      json(res, status, {
        ok: false,
        status: result.status,
        error: result.reason,
        ...(result.checkout ? { checkout: result.checkout } : {}),
      });
      return;
    }

    if (method === 'POST' && url === '/api/x402/cancel') {
      if (!checkout) {
        json(res, 503, { ok: false, error: 'checkout_unavailable' });
        return;
      }
      const body = await readJson(req);
      const checkoutId = body?.['checkoutId'];
      if (typeof checkoutId !== 'string') {
        json(res, 400, { ok: false, error: 'invalid checkoutId' });
        return;
      }
      const result = checkout.cancel({ checkoutId });
      if (!result.ok) {
        const status = result.reason === 'unknown_checkout' ? 404 : 409;
        json(res, status, { ok: false, error: result.reason });
        return;
      }
      json(res, 200, { ok: true, status: result.status, reason: result.reason, checkout: result.checkout });
      return;
    }

    if (method === 'GET' && url === '/api/x402/checkout') {
      if (!checkout) {
        json(res, 503, { ok: false, error: 'checkout_unavailable' });
        return;
      }
      const checkoutId = new URL(req.url ?? '/', 'http://x').searchParams.get('checkoutId');
      if (!checkoutId) {
        json(res, 400, { ok: false, error: 'checkoutId query param required' });
        return;
      }
      const view = checkout.get(checkoutId);
      if (!view) {
        json(res, 404, { ok: false, error: 'unknown_checkout' });
        return;
      }
      json(res, 200, { ok: true, checkout: view });
      return;
    }

    // Manual reconcile for a checkout left `pending` or `unknown`
    // after confirm: re-read its settlement hash on chain and finalize
    // or release it (see `reconcileCheckout`). Session-gated — the
    // caller must hold the live pairing bearer <redacted> for the agent
    // the checkout belongs to, the same credential the dashboard
    // holds after pairing. A checkout that is already finalized,
    // rejected, or expired is not reconcilable (409); a checkout the
    // chain cannot resolve yet answers 200 with ok:false and
    // `still_unresolved`, so the caller retries later.
    if (method === 'POST' && url === '/api/x402/reconcile') {
      if (!checkout) {
        json(res, 503, { ok: false, error: 'checkout_unavailable' });
        return;
      }
      const session = requireBearerSession(req, res);
      if (session === null) return;
      const body = await readJson(req);
      const checkoutId = body?.['checkoutId'];
      if (typeof checkoutId !== 'string') {
        json(res, 400, { ok: false, error: 'invalid checkoutId' });
        return;
      }
      // A session reconciles only its own agent's checkouts: a live
      // session for another agent is 403, never a cross-agent
      // reconcile. Unknown checkouts stay 404 from the service.
      const existing = checkout.get(checkoutId);
      if (existing !== null && existing.agentId !== session.agentId) {
        json(res, 403, { ok: false, error: 'agent_mismatch' });
        return;
      }
      const result = await checkout.reconcileCheckout({ checkoutId });
      if (result.ok) {
        json(res, 200, { ok: true, status: result.status, checkout: result.checkout });
        return;
      }
      const status =
        result.reason === 'unknown_checkout'
          ? 404
          : result.reason === 'checkout_not_reconcilable'
            ? 409
            : 200;
      json(res, status, {
        ok: false,
        ...(result.status ? { status: result.status } : {}),
        error: result.reason,
        ...(result.checkout ? { checkout: result.checkout } : {}),
      });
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
      // The trusted context is resolved server-side from the wallet
      // record: the pairing gate is existence-only, and the presented
      // account is validated against the resolved wallet's owner inside
      // `skills.invoke` (`owner_mismatch`).
      const paired = store.findPaired(agentId, network) !== undefined;
      if (!paired) {
        json(res, 403, { ok: false, error: 'agent_not_paired' });
        return;
      }
      const result = await skills.invoke({ agentId, ownerWalletAddress, network }, skillName, args);
      json(res, result.ok ? 200 : 422, { ok: result.ok, result });
      return;
    }

    // ── A2A tasks (mounted) ──────────────────────────────────────────────
    // Discovery, execution, status, and settlement for the configured
    // provider agent, served by the ported A2A implementation — this
    // handler adds no route logic of its own. Precedence: a mounted
    // A2A server owns the whole surface (card + JSON-RPC + task
    // records); otherwise the durable-task read API alone is served
    // from the shared store. Neither option reads or modifies owner
    // authorizations, and neither creates a delegate or grant.
    if (deps.a2aServer?.handlesRequest(req)) {
      deps.a2aServer.requestListener(req, res);
      return;
    }
    // ── Commerce preflight (read-only plan, no signing/broadcast) ──────────
    if (method === 'POST' && url === '/api/commerce/preflight') {
      const session = requireBearerSession(req, res);
      if (!session) return;
      const body = await readJson(req);
      if (!body || typeof body !== 'object') { runtimeJson(res, 400, { ok: false, error: 'invalid_body' }); return; }
      const recipient = body['recipient'];
      const amountMicroCcd = body['amountMicroCcd'];
      if (typeof recipient !== 'string' || !validAddress(recipient) || typeof amountMicroCcd !== 'string' || !/^\d+$/.test(amountMicroCcd)) {
        runtimeJson(res, 400, { ok: false, error: 'invalid_request' });
        return;
      }
      const agentId = session.agentId;
      const wallet = wallets ? wallets.listByAgent(agentId, config.network)[0] ?? null : null;
      let balance: string | null = null;
      if (wallet?.accountAddress && deps.getAccountInfo) {
        try {
          const info = await deps.getAccountInfo(wallet.accountAddress);
          const raw = (info as { accountAmount?: { microCcdAmount?: bigint } } | null)?.accountAmount?.microCcdAmount;
          balance = raw !== undefined ? raw.toString() : null;
        } catch {
          balance = null;
        }
      }
      const permission = deps.permissions?.getPermission(session.walletAddress, agentId, config.network);
      const nowSec = Math.floor(Date.now() / 1000);
      let estimatedFee = '0';
      if (deps.getChainParameters) {
        try {
          const est = estimateDeploymentFeeMicroCcd(TRANSFER_ENERGY_NRG, await deps.getChainParameters());
          estimatedFee = est.ok ? est.fee.toString() : '0';
        } catch { estimatedFee = '0'; }
      }
      const { buildCommercePreflight } = await import('./commercePreflight.js');
      const plan = buildCommercePreflight({
        agentId, network: config.network, amountMicroCcd, recipient,
        senderAccount: wallet?.accountAddress ?? null,
        senderBalanceMicroCcd: balance,
        // Conservative transfer-energy estimate at the live exchange rate
        // (the authoritative fee comes from the signed transaction header).
        estimatedFeeMicroCcd: estimatedFee,
        // x402 exact-scheme requirements carry extra.feePayer (the sponsor):
        // the sponsor covers the network fee, so the sender is debited the
        // payment amount only. The fee is still reported, never hidden.
        sponsorPaysFee: true,
        permission: permission ? {
          exists: true, enabled: permission.enabled, paused: permission.paused, revoked: permission.revoked,
          expired: permission.expiresAt !== null && nowSec > permission.expiresAt,
          policy: permission.policy,
          perTxMicroCcd: permission.limits.perTxMicroCcd?.toString() ?? null,
          dailyMicroCcd: permission.limits.dailyMicroCcd?.toString() ?? null,
          periodMicroCcd: permission.limits.periodMicroCcd?.toString() ?? null,
          periodSeconds: permission.limits.periodSeconds,
          recipientAllowlist: permission.recipientAllowlist,
        } : { exists: false, enabled: false, paused: false, revoked: false, expired: false, policy: null, perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null, recipientAllowlist: null },
        facilitatorSupports: null,
        policyBoundaryConfigured: deps.policy !== undefined,
      });
      runtimeJson(res, 200, {
        ok: true,
        plan,
        // Wiring evidence from this process, not from caller-supplied flags:
        // whether the policy engine is actually wired into this handler and
        // whether the vault is locked (status read only, never an unlock).
        policyEngineWired: deps.policy !== undefined,
        vaultLocked: deps.vault ? !deps.vault.isUnlocked() : null,
        // Stated explicitly so a plan is never mistaken for an executed payment.
        unsigned: true, signed: false, broadcast: false, settled: false,
      });
      return;
    }

    // ── Commerce receipts (settled evidence, owner-scoped) ────────────────
    if (method === 'GET' && url === '/api/commerce/receipts') {
      if (!deps.a2aTasks) {
        runtimeJson(res, 503, { ok: false, error: 'a2a_tasks_unavailable' });
        return;
      }
      const session = requireBearerSession(req, res);
      if (!session) return;
      const agentId = session.agentId;
      const asCaller = deps.a2aTasks.list({ callerAgentId: agentId, limit: 200 }).records;
      const asProvider = deps.a2aTasks.list({ providerAgentId: agentId, limit: 200 }).records;
      const seen = new Set<string>();
      const receipts = [...asCaller, ...asProvider]
        .filter((r) => { if (seen.has(r.taskId)) return false; seen.add(r.taskId); return true; })
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, 100)
        .map((r) => receiptFromTaskRecord(r, { events: deps.a2aTasks!.events(r.taskId) }));
      runtimeJson(res, 200, { ok: true, agentId, receipts });
      return;
    }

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

/**
 * Read the microCCD balance out of a node `AccountInfo`, or null when the
 * shape is unreadable (the caller then reports the node as unavailable
 * rather than inventing a number). The SDK's amount is an object carrying
 * `microCcdAmount`; plain bigint / number / decimal-string shapes are
 * accepted too, so a shape change fails closed instead of misreading.
 */
function accountBalanceMicroCcd(info: AccountInfo): string | null {
  const amount = (info as unknown as { accountAmount?: unknown })?.accountAmount;
  const unwrap = (v: unknown): string | null => {
    if (typeof v === 'bigint') return v.toString();
    if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return String(v);
    if (typeof v === 'string' && /^\d+$/.test(v)) return v;
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      if (o['microCcdAmount'] !== undefined) return unwrap(o['microCcdAmount']);
      if (o['value'] !== undefined) return unwrap(o['value']);
    }
    return null;
  };
  return unwrap(amount);
}

/** Serialise a wallet record for the wire: BigInt → decimal string. */
function serialiseWallet(w: import('./walletStore.js').WalletRecord) {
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
  | { ok: true; walletAddress: string; agentId: string; challengeId: string; limits: import('./permissions.js').SpendingLimits; recipientAllowlist: string[] | null; policy: 'manual' | 'bounded_auto' }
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

  return {
    ok: true,
    walletAddress,
    agentId,
    challengeId,
    limits: { perTxMicroCcd: perTx.value, dailyMicroCcd: daily.value, periodMicroCcd: period.value, periodSeconds },
    recipientAllowlist,
    policy,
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
