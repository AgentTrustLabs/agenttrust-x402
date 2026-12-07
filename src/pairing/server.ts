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
import type { RuntimeRegistry } from './runtimeRegistry.js';
import type { SkillRegistry } from './skillRegistry.js';
import type { WorkflowEngine } from './workflowEngine.js';
import type { PolicyEngine } from './policyEngine.js';
import { validateWorkflowDefinition } from './workflowEngine.js';
import {
  RUNTIME_PROTOCOL_VERSION, MAX_CAPABILITIES, MAX_CAPABILITY_LENGTH, MAX_DIAGNOSTICS_LENGTH,
  MAX_HEARTBEAT_BODY_BYTES, MAX_REGISTER_BODY_BYTES,
} from './runtimeRegistry.js';
import { CredentialFailureLimiter, mintRuntimeCredential, parseRuntimeBearer, runtimeSecretMatches } from './runtimeAuth.js';
import { createHash as nodeCreateHash, timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto';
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
  /** CIS-8004 identity + Agent Card verification. */
  verifyAgentIdentity: (agentId: string, network: string) => Promise<AgentIdentityVerification>;
  /**
   * Registry owner resolution for one agent (the same `agent_of`
   * record the identity verifier checks). Optional; when absent,
   * GET /api/agent fails closed with `discovery_unavailable`. The
   * launcher wires it from the registry client; tests inject a
   * fixture. It never returns a guessed owner: an unreachable
   * registry, a missing record, or a non-active record is
   * `{ ok: false, reason }`.
   */
  resolveAgentOwner?: (
    agentId: string,
    network: string,
  ) => Promise<
    | { ok: true; ownerAccount: string; agentWallet: string | null; status: string | null; metadataHashHex: string | null; agentUri: string | null }
    | { ok: false; reason: string }
  >;
  /**
   * Runtime registry (PR5). Optional: when absent, runtime endpoints fail
   * closed with 503 runtime_unavailable and /api/agents reports no runtime
   * evidence. The launcher wires the SQLite-backed registry.
   */
  runtimeRegistry?: RuntimeRegistry;
  /**
   * Enrolment proof for first runtime registration (PR5): a shared
   * operator-issued token presented in X-AgentTrust-Enrolment. Compared
   * by hash, constant-time. Absent/empty = registration disabled (503).
   * Heartbeats never use this token — they use per-runtime credentials.
   */
  runtimeEnrolmentToken?: string;
  /**
   * Skills registry. Optional: when absent, skill routes fail closed with
   * 503 skills_unavailable and runtime execution uses the legacy in-process
   * path. The launcher wires the SQLite-backed registry.
   */
  skillsRegistry?: SkillRegistry;
  /**
   * Workflow engine. Optional: when absent, workflow routes fail closed with
   * 503 workflows_unavailable. The launcher wires it over the shared state DB
   * and task store.
   */
  workflows?: WorkflowEngine;
  /** Registry owner lookup for workflow delegation validation (null = unknown). */
  workflowsAgentOwner?: (agentId: string) => string | null;
  /**
   * Unified policy engine. Optional: when absent, policy routes fail closed
   * with 503 policy_unavailable and the signing boundary relies on the
   * signing service's own checks alone (documented, never presented as
   * policy-enforced). The launcher wires the SQLite-backed engine.
   */
  policy?: PolicyEngine;
  /**
   * Authenticated signing boundary for runtime signing requests. When
   * wired (production: the agent wallet manager), the control plane is the
   * only process that can reach signing keys; a runtime presents its own
   * credential but never sees key material. When absent (or the vault is
   * locked inside the manager), signing fails closed — there is no fallback
   * signer.
   */
  signing?: {
    signDigest(args: {
      walletId: string;
      agentId: string;
      ownerWalletAddress: string;
      network: string;
      digest: Uint8Array;
      reservationId?: string;
      params: { recipient?: string; amountMicroCcd?: string; context?: string };
    }): { ok: true; signature: { 0: { 0: string } }; publicKeyHex: string } | { ok: false; reason: string };
  };
  /** Permission manager. Optional; when absent, permission routes fail closed. */
  permissions?: import('./permissions.js').PermissionManager;
  /** Agentic wallet manager. Optional; when absent, wallet routes fail closed. */
  walletManager?: import('./agenticWallet.js').AgenticWalletManager;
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
    // passphrase is not detected here: decryption is attempted per file
    // at load time, so a wrong passphrase reads as no signing identity
    // (provisioning / signing fail with their own errors) until the
    // operator unlocks with the right one.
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
      });
      if (!result.ok) {
        const status = result.reason === 'already_paired' || result.reason === 'agent_rejected' ? 409 : 422;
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
      json(res, 200, result);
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
    // PR5: runtime registry (declared early: /api/activity/recent below also
    // reads it). Absent = no runtime evidence anywhere (fail closed).
    const runtimeRegistry = deps.runtimeRegistry;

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

    // ── Runtime registry (PR5) ────────────────────────────────
    // The agent runtime is a SEPARATE process. It authenticates with its own
    // credential (per-runtime bearer, or the operator enrolment proof for the
    // first registration) — never with an owner browser session, and never
    // with the Agent Wallet sender key. All liveness facts below are derived
    // server-side from persisted evidence.
    const runtimeLimiter = new CredentialFailureLimiter();
    const enrolmentHash = deps.runtimeEnrolmentToken && deps.runtimeEnrolmentToken.trim() !== ''
      ? nodeCreateHash('sha256').update(deps.runtimeEnrolmentToken.trim()).digest('hex')
      : null;
    const checkEnrolment = (req: IncomingMessage): boolean => {
      if (enrolmentHash === null) return false;
      const presented = req.headers['x-agenttrust-enrolment'];
      if (typeof presented !== 'string' || presented === '') return false;
      const h = nodeCreateHash('sha256').update(presented).digest('hex');
      const a = Buffer.from(h, 'hex');
      const b = Buffer.from(enrolmentHash, 'hex');
      return a.length === b.length && nodeTimingSafeEqual(a, b);
    };
    /** Agent must exist in the registry, must not be revoked, owner must match the session/record. */
    const resolveRuntimeAgent = async (
      agentId: string,
    ): Promise<{ ok: true; ownerAccount: string } | { ok: false; status: number; error: string; reason?: string }> => {
      const resolveOwner = deps.resolveAgentOwner;
      if (!resolveOwner) return { ok: false, status: 503, error: 'registry_unavailable' };
      let r: Awaited<ReturnType<NonNullable<PairingServerDeps['resolveAgentOwner']>>>;
      try {
        r = await resolveOwner(agentId, config.network);
      } catch (e) {
        return { ok: false, status: 502, error: 'registry_unavailable', reason: (e as Error)?.message ?? 'registry lookup failed' };
      }
      if (!r.ok) return { ok: false, status: 404, error: 'agent_not_found', reason: r.reason };
      if ((r.status ?? '').toLowerCase() === 'revoked') return { ok: false, status: 403, error: 'agent_revoked' };
      if ((r.status ?? '').toLowerCase() !== 'active') return { ok: false, status: 404, error: 'agent_not_found', reason: 'registry status is not active' };
      return { ok: true, ownerAccount: r.ownerAccount };
    };
    const runtimeJson = (res: ServerResponse, status: number, body: Record<string, unknown>): void => {
      json(res, status, body);
    };

    // ── Skills registry ───────────────────────────────────────
    // Discovery is metadata only. Execution authorization is separate: a
    // per-agent grant checked by the runtime at execution time. Lifecycle
    // changes are restricted to the manifest publisher or the configured
    // control-plane owner.
    const skillLifecycleAllowed = (session: SessionRecord, publisher: string): boolean =>
      session.walletAddress === publisher || session.walletAddress === config.ownerPrimaryAccount;

    // ── Unified policy (effective policy, decisions, approvals) ────────────
    if (url.startsWith('/api/policy')) {
      if (!deps.policy) {
        runtimeJson(res, 503, { ok: false, error: 'policy_unavailable' });
        return;
      }
      const session = requireBearerSession(req, res);
      if (!session) return;
      const owner = session.walletAddress;
      const engine = deps.policy;
      const agentOf = (id: string): string | null => {
        if (id === session.agentId) return owner;
        const resolved = deps.workflowsAgentOwner?.(id) ?? null;
        return resolved === owner ? owner : null;
      };

      if (method === 'GET' && url === '/api/policy/effective') {
        const agentId = new URL(req.url ?? '/', 'http://x').searchParams.get('agentId') ?? session.agentId;
        if (!agentOf(agentId)) { runtimeJson(res, 404, { ok: false, error: 'agent_not_found' }); return; }
        const permission = deps.permissions?.getPermission(owner, agentId, config.network) ?? null;
        const policies = engine.list(owner)
          .filter((pol) => pol.agentId === agentId)
          .map((pol) => ({
            policyId: pol.policyId, version: pol.version, action: pol.action, resource: pol.resource,
            status: pol.status, network: pol.network, approval: pol.approval,
            validFrom: pol.validFrom, validUntil: pol.validUntil,
          }));
        const grants = deps.skillsRegistry ? deps.skillsRegistry.listGrants(agentId).map((g) => ({
          skillId: g.skillId, version: g.version, status: g.status,
        })) : [];
        runtimeJson(res, 200, {
          ok: true,
          agentId,
          network: config.network,
          permission: permission ? {
            policyId: 'wallet:' + agentId + ':' + config.network,
            version: String(permission.updatedAt),
            enabled: permission.enabled, paused: permission.paused, revoked: permission.revoked,
            expiresAt: permission.expiresAt, approvalPolicy: permission.policy,
            limits: {
              perTxMicroCcd: permission.limits.perTxMicroCcd?.toString() ?? null,
              dailyMicroCcd: permission.limits.dailyMicroCcd?.toString() ?? null,
              periodMicroCcd: permission.limits.periodMicroCcd?.toString() ?? null,
              periodSeconds: permission.limits.periodSeconds,
            },
            recipientAllowlist: permission.recipientAllowlist,
          } : null,
          policies,
          skillGrants: grants,
        });
        return;
      }
      if (method === 'GET' && url === '/api/policy/decisions') {
        const agentId = new URL(req.url ?? '/', 'http://x').searchParams.get('agentId');
        const limitRaw = Number.parseInt(new URL(req.url ?? '/', 'http://x').searchParams.get('limit') ?? '50', 10);
        const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 200) : 50;
        let items = engine.decisions(owner, 500);
        if (agentId) items = items.filter((d) => d.agentId === agentId);
        runtimeJson(res, 200, { ok: true, items: items.slice(0, limit) });
        return;
      }
      if (method === 'GET' && url === '/api/policy/approvals') {
        const agentId = new URL(req.url ?? '/', 'http://x').searchParams.get('agentId') ?? session.agentId;
        if (!agentOf(agentId)) { runtimeJson(res, 404, { ok: false, error: 'agent_not_found' }); return; }
        const approvals = deps.permissions
          ? deps.permissions.listApprovals(owner, agentId, config.network).map((a) => ({
              id: a.id, status: a.status, recipient: a.recipient, amountMicroCcd: a.amountMicroCcd,
              context: a.context, expiresAt: a.expiresAt, createdAt: a.createdAt,
            }))
          : [];
        runtimeJson(res, 200, { ok: true, items: approvals });
        return;
      }
      if (method === 'POST' && url === '/api/policy/define') {
        const body = await readJson(req);
        if (!body || typeof body !== 'object') { runtimeJson(res, 400, { ok: false, error: 'invalid_body' }); return; }
        const out = engine.define(body, { owner });
        if (!out.ok) {
          runtimeJson(res, out.reason === 'conflict' ? 409 : 400, { ok: false, error: out.reason, errors: (out as { errors?: string[] }).errors });
          return;
        }
        runtimeJson(res, 200, { ok: true, policyId: out.policy.policyId, version: out.policy.version, integrityHash: out.integrityHash });
        return;
      }
      if (method === 'POST' && url === '/api/policy/revoke') {
        const body = await readJson(req);
        if (!body || typeof body !== 'object') { runtimeJson(res, 400, { ok: false, error: 'invalid_body' }); return; }
        const { policyId, version, reason } = body as Record<string, unknown>;
        const loaded = engine.load(String(policyId ?? ''), String(version ?? ''));
        if (!loaded.ok) { runtimeJson(res, 404, { ok: false, error: 'policy_not_found' }); return; }
        if (loaded.policy.owner !== owner) { runtimeJson(res, 404, { ok: false, error: 'policy_not_found' }); return; }
        const revoked: Record<string, unknown> = {
          ...loaded.policy, status: 'revoked', updatedAt: Math.floor(Date.now() / 1000),
          audit: { createdBy: owner, reason: typeof reason === 'string' ? reason.slice(0, 256) : 'revoked via API' },
        };
        // Revocation is a NEW document under the same identity with bumped version:
        const parts = loaded.policy.version.split('.').map(Number);
        const nextVersion = `${parts[0] ?? 0}.${parts[1] ?? 0}.${(parts[2] ?? 0) + 1}`;
        const out = engine.define({ ...revoked, version: nextVersion }, { owner });
        if (!out.ok) { runtimeJson(res, 400, { ok: false, error: out.reason, errors: (out as { errors?: string[] }).errors }); return; }
        runtimeJson(res, 200, { ok: true, policyId: out.policy.policyId, version: out.policy.version, status: 'revoked' });
        return;
      }
      runtimeJson(res, 404, { ok: false, error: 'not_found' });
      return;
    }

    // ── Workflows (durable orchestration) ──────────────────────────────────
    if (url.startsWith('/api/workflows')) {
      if (!deps.workflows) {
        runtimeJson(res, 503, { ok: false, error: 'workflows_unavailable' });
        return;
      }
      const session = requireBearerSession(req, res);
      if (!session) return;
      const owner = session.walletAddress;
      const engine = deps.workflows;

      if (method === 'POST' && url === '/api/workflows/validate') {
        const body = await readJson(req);
        if (!body || typeof body !== 'object') { runtimeJson(res, 400, { ok: false, error: 'invalid_body' }); return; }
        const def = { ...(body as Record<string, unknown>), owner: (body as Record<string, unknown>)['owner'] ?? owner, coordinatorAgentId: (body as Record<string, unknown>)['coordinatorAgentId'] ?? session.agentId };
        const v = validateWorkflowDefinition(def, {
          skills: deps.skillsRegistry ?? null,
          agentOwner: (agentId: string) => (agentId === session.agentId ? owner : (deps.workflowsAgentOwner?.(agentId) ?? null)),
        });
        runtimeJson(res, v.ok ? 200 : 400, v.ok
          ? { ok: true, workflowId: v.definition.workflowId, version: v.definition.version, integrityHash: v.integrityHash, stepCount: v.definition.steps.length }
          : { ok: false, error: v.reason, errors: v.errors });
        return;
      }
      if (method === 'POST' && url === '/api/workflows/define') {
        const body = await readJson(req);
        if (!body || typeof body !== 'object') { runtimeJson(res, 400, { ok: false, error: 'invalid_body' }); return; }
        const def = { ...(body as Record<string, unknown>), owner, coordinatorAgentId: (body as Record<string, unknown>)['coordinatorAgentId'] ?? session.agentId };
        if (String(def['coordinatorAgentId']) !== session.agentId) { runtimeJson(res, 403, { ok: false, error: 'agent_mismatch' }); return; }
        const out = engine.define(def, {
          skills: deps.skillsRegistry ?? null,
          agentOwner: (agentId: string) => (agentId === session.agentId ? owner : (deps.workflowsAgentOwner?.(agentId) ?? null)),
        });
        runtimeJson(res, out.ok ? 200 : 400, out.ok
          ? { ok: true, workflowId: out.stored!.workflowId, version: out.stored!.version, integrityHash: out.stored!.integrityHash }
          : { ok: false, error: out.reason, errors: (out as { errors?: string[] }).errors });
        return;
      }
      if (method === 'POST' && url === '/api/workflows/start') {
        const body = await readJson(req);
        if (!body || typeof body !== 'object') { runtimeJson(res, 400, { ok: false, error: 'invalid_body' }); return; }
        const { workflowId, version, idempotencyKey } = body as Record<string, unknown>;
        const out = engine.start({
          workflowId: String(workflowId ?? ''), version: String(version ?? ''),
          owner, idempotencyKey: String(idempotencyKey ?? ''),
        });
        if (!out.ok) { runtimeJson(res, 400, { ok: false, error: out.reason }); return; }
        runtimeJson(res, out.deduplicated ? 200 : 201, {
          ok: true, instanceId: out.instance.instanceId, workflowId: out.instance.workflowId,
          version: out.instance.version, status: out.instance.status, deduplicated: out.deduplicated,
        });
        return;
      }
      if (method === 'GET' && url === '/api/workflows') {
        const items = engine.listForOwner(owner).map((i) => ({
          instanceId: i.instanceId, workflowId: i.workflowId, version: i.version,
          status: i.status, coordinatorAgentId: i.coordinatorAgentId, createdAt: i.createdAt,
        }));
        runtimeJson(res, 200, { ok: true, items });
        return;
      }
      const m = url.match(/^\/api\/workflows\/([^/]+)(?:\/(tick|cancel|reconcile))?$/);
      if (m) {
        const instanceId = m[1]!;
        const action = m[2];
        const inst = engine.get(instanceId);
        if (!inst || inst.owner !== owner) { runtimeJson(res, 404, { ok: false, error: 'workflow_not_found' }); return; }
        if (method === 'GET' && !action) {
          const after = engine.advance(instanceId);
          runtimeJson(res, 200, {
            ok: true,
            instance: after ? { instanceId: after.instanceId, workflowId: after.workflowId, version: after.version, status: after.status, coordinatorAgentId: after.coordinatorAgentId, network: after.network, createdAt: after.createdAt, updatedAt: after.updatedAt } : null,
            steps: engine.stepsOf(instanceId).map((s) => ({
              stepId: s.stepId, agentId: s.agentId, skillId: s.skillId, skillVersion: s.skillVersion,
              state: s.state, attempt: s.attempt, taskId: s.taskId, outputText: s.outputText, detail: s.detail,
            })),
          });
          return;
        }
        if (method === 'POST' && action === 'tick') {
          const after = engine.advance(instanceId);
          runtimeJson(res, 200, { ok: true, status: after?.status ?? null });
          return;
        }
        if (method === 'POST' && action === 'cancel') {
          const out = engine.cancel(instanceId, owner);
          runtimeJson(res, out.ok ? 200 : 400, out.ok ? { ok: true, status: 'cancelled' } : { ok: false, error: out.reason });
          return;
        }
        if (method === 'POST' && action === 'reconcile') {
          const body = await readJson(req);
          const stepId = body && typeof body === 'object' ? String((body as Record<string, unknown>)['stepId'] ?? '') : '';
          const out = engine.reconcileStep(instanceId, stepId, owner);
          runtimeJson(res, out.ok ? 200 : 400, out.ok ? { ok: true, state: out.state } : { ok: false, error: out.reason });
          return;
        }
      }
      runtimeJson(res, 404, { ok: false, error: 'not_found' });
      return;
    }

    if (method === 'GET' && url === '/api/skills') {
      if (!deps.skillsRegistry) {
        runtimeJson(res, 503, { ok: false, error: 'skills_unavailable' });
        return;
      }
      const session = requireBearerSession(req, res);
      if (!session) return;
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const status = q.get('status');
      runtimeJson(res, 200, {
        ok: true,
        skills: deps.skillsRegistry.discover({
          ...(q.get('capability') !== null ? { capability: q.get('capability')! } : {}),
          ...(q.get('permission') !== null ? { permission: q.get('permission')! } : {}),
          ...(q.get('version') !== null ? { version: q.get('version')! } : {}),
          ...(status !== null ? { status: status as never } : {}),
        }),
      });
      return;
    }

    if (method === 'POST' && url === '/api/skills/register') {
      const session = requireBearerSession(req, res);
      if (!session) return;
      if (!deps.skillsRegistry) {
        runtimeJson(res, 503, { ok: false, error: 'skills_unavailable' });
        return;
      }
      const body = await readJson(req);
      const manifest = body?.['manifest'];
      if (!manifest || typeof manifest !== 'object') {
        runtimeJson(res, 400, { ok: false, error: 'invalid_manifest', errors: ['manifest is required'] });
        return;
      }
      // Publisher is stamped from the session; a body-supplied publisher is
      // never trusted. Registration lands in `validated` (schema passed).
      const stamped = { ...(manifest as Record<string, unknown>), publisher: session.walletAddress, status: 'validated' };
      const r = deps.skillsRegistry.register(stamped);
      if (!r.ok) {
        runtimeJson(res, r.reason === 'conflict' ? 409 : 400, { ok: false, error: r.reason, ...(r.reason === 'invalid_manifest' ? { errors: r.errors } : { detail: r.detail }) });
        return;
      }
      runtimeJson(res, 200, { ok: true, skillId: r.stored.manifest.skillId, version: r.stored.manifest.version, integrityHash: r.stored.integrityHash, status: r.stored.status });
      return;
    }

    const skillLifecycle = async (target: 'active' | 'disabled' | 'revoked'): Promise<void> => {
      const session = requireBearerSession(req, res);
      if (session === null) return;
      if (!deps.skillsRegistry) {
        runtimeJson(res, 503, { ok: false, error: 'skills_unavailable' });
        return;
      }
      const body = await readJson(req);
      const skillId = body?.['skillId'];
      const version = body?.['version'];
      if (typeof skillId !== 'string' || typeof version !== 'string') {
        runtimeJson(res, 400, { ok: false, error: 'skillId_and_version_required' });
        return;
      }
      const loaded = deps.skillsRegistry.get(skillId, version);
      if (!loaded.stored) {
        runtimeJson(res, 404, { ok: false, error: 'skill_not_found' });
        return;
      }
      if (!skillLifecycleAllowed(session, loaded.stored.publisher)) {
        runtimeJson(res, 403, { ok: false, error: 'not_authorized_for_skill' });
        return;
      }
      const r = deps.skillsRegistry.setStatus(skillId, version, target);
      if (!r.ok) {
        runtimeJson(res, 400, { ok: false, error: r.reason ?? 'invalid_transition' });
        return;
      }
      runtimeJson(res, 200, { ok: true, skillId, version, status: target });
    };
    if (method === 'POST' && url === '/api/skills/activate') { await skillLifecycle('active'); return; }
    if (method === 'POST' && url === '/api/skills/disable') { await skillLifecycle('disabled'); return; }
    if (method === 'POST' && url === '/api/skills/revoke') { await skillLifecycle('revoked'); return; }

    if (method === 'POST' && url === '/api/skills/grant') {
      const session = requireBearerSession(req, res);
      if (!session) return;
      if (!deps.skillsRegistry) {
        runtimeJson(res, 503, { ok: false, error: 'skills_unavailable' });
        return;
      }
      const body = await readJson(req);
      const skillId = body?.['skillId'];
      const version = body?.['version'];
      const agentIdHint = body?.['agentId'];
      if (typeof skillId !== 'string' || typeof version !== 'string' || (agentIdHint !== undefined && agentIdHint !== session.agentId)) {
        runtimeJson(res, agentIdHint !== undefined && agentIdHint !== session.agentId ? 403 : 400, { ok: false, error: agentIdHint !== undefined && agentIdHint !== session.agentId ? 'agent_mismatch' : 'skillId_and_version_required' });
        return;
      }
      const r = deps.skillsRegistry.grant({ agentId: session.agentId, skillId, version, grantedBy: session.walletAddress });
      if (!r.ok) {
        runtimeJson(res, 404, { ok: false, error: 'skill_not_found', reason: r.reason });
        return;
      }
      runtimeJson(res, 200, { ok: true, agentId: session.agentId, skillId, version });
      return;
    }

    if (method === 'POST' && url === '/api/skills/grant/revoke') {
      const session = requireBearerSession(req, res);
      if (!session) return;
      if (!deps.skillsRegistry) {
        runtimeJson(res, 503, { ok: false, error: 'skills_unavailable' });
        return;
      }
      const body = await readJson(req);
      const skillId = body?.['skillId'];
      const version = body?.['version'];
      if (typeof skillId !== 'string' || typeof version !== 'string') {
        runtimeJson(res, 400, { ok: false, error: 'skillId_and_version_required' });
        return;
      }
      const r = deps.skillsRegistry.revokeGrant({ agentId: session.agentId, skillId, version });
      if (!r.ok) {
        runtimeJson(res, 404, { ok: false, error: 'grant_not_found' });
        return;
      }
      runtimeJson(res, 200, { ok: true, agentId: session.agentId, skillId, version, status: 'revoked' });
      return;
    }

    if (method === 'POST' && url === '/api/runtime/register') {
      if (!runtimeRegistry) {
        runtimeJson(res, 503, { ok: false, error: 'runtime_unavailable' });
        return;
      }
      if (!checkEnrolment(req)) {
        runtimeLimiter.recordFailure('enrolment:' + String(req.socket.remoteAddress));
        runtimeJson(res, 401, { ok: false, error: 'invalid_enrolment' });
        return;
      }
      const raw = await readBody(req).catch(() => null);
      if (raw === null || Buffer.byteLength(raw, 'utf8') > MAX_REGISTER_BODY_BYTES) {
        runtimeJson(res, 413, { ok: false, error: 'payload_too_large' });
        return;
      }
      let body: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(raw);
        body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
      } catch {
        body = null;
      }
      if (!body) {
        runtimeJson(res, 400, { ok: false, error: 'malformed_payload' });
        return;
      }
      const agentId = body['agentId'];
      const runtimeVersion = body['runtimeVersion'];
      const protocolVersion = body['protocolVersion'];
      const network = body['network'];
      const capabilities = body['capabilities'];
      const startedAt = body['startedAt'];
      const runtimeId = body['runtimeId'];
      if (typeof agentId !== 'string' || !/^\d+$/.test(agentId)) {
        runtimeJson(res, 400, { ok: false, error: 'agentId_required' });
        return;
      }
      if (
        typeof runtimeVersion !== 'string' || runtimeVersion.length < 1 || runtimeVersion.length > 64 ||
        typeof protocolVersion !== 'string' || protocolVersion !== RUNTIME_PROTOCOL_VERSION ||
        typeof network !== 'string' || network !== config.network ||
        !Array.isArray(capabilities) || capabilities.length > MAX_CAPABILITIES ||
        capabilities.some((c) => typeof c !== 'string' || c.length > MAX_CAPABILITY_LENGTH) ||
        typeof startedAt !== 'number' || !Number.isSafeInteger(startedAt) || startedAt <= 0 ||
        (runtimeId !== undefined && (typeof runtimeId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(runtimeId)))
      ) {
        runtimeJson(res, 400, { ok: false, error: 'invalid_registration' });
        return;
      }
      const agent = await resolveRuntimeAgent(agentId);
      if (!agent.ok) {
        runtimeJson(res, agent.status, { ok: false, error: agent.error, ...(agent.reason !== undefined ? { reason: agent.reason } : {}) });
        return;
      }
      const result = runtimeRegistry.register(
        {
          agentId,
          ownerWalletAddress: agent.ownerAccount,
          network,
          ...(runtimeId !== undefined ? { runtimeId } : {}),
          runtimeVersion,
          protocolVersion,
          capabilities: capabilities.map((c) => String(c)),
          startedAt,
        },
        mintRuntimeCredential,
      );
      if (!result.ok) {
        const status = result.reason === 'runtime_id_conflict' ? 409 : result.reason === 'agent_revoked' ? 403 : 400;
        runtimeJson(res, status, { ok: false, error: result.reason });
        return;
      }
      console.log(`runtime registered runtimeId=${result.record.runtimeId} agentId=${result.record.agentId} version=${result.record.runtimeVersion}`);
      // The raw secret is returned exactly once, here. Never logged.
      runtimeJson(res, 200, {
        ok: true,
        runtimeId: result.record.runtimeId,
        agentId: result.record.agentId,
        ownerWalletAddress: result.record.ownerWalletAddress,
        network: result.record.network,
        protocolVersion: result.record.protocolVersion,
        leaseSeconds: runtimeRegistry.leaseSeconds,
        heartbeatIntervalSeconds: runtimeRegistry.heartbeatIntervalSeconds,
        lastSequence: result.record.lastSequence ?? 0,
        ...(result.secret !== '' ? { credential: `${result.record.runtimeId}.${result.secret}` } : { credential: null, note: 'existing runtime id: keep your stored credential' }),
      });
      return;
    }

    if (method === 'POST' && url === '/api/runtime/heartbeat') {
      if (!runtimeRegistry) {
        runtimeJson(res, 503, { ok: false, error: 'runtime_unavailable' });
        return;
      }
      const raw = await readBody(req).catch(() => null);
      if (raw === null || Buffer.byteLength(raw, 'utf8') > MAX_HEARTBEAT_BODY_BYTES) {
        runtimeJson(res, 413, { ok: false, error: 'payload_too_large' });
        return;
      }
      const parsedCred = parseRuntimeBearer(req.headers['authorization']);
      const limiterKey = parsedCred ? 'rt:' + parsedCred.runtimeId : 'rt:anon';
      if (runtimeLimiter.isLimited(limiterKey)) {
        runtimeJson(res, 429, { ok: false, error: 'rate_limited' });
        return;
      }
      let body: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(raw);
        body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
      } catch {
        body = null;
      }
      if (!body) {
        runtimeJson(res, 400, { ok: false, error: 'malformed_payload' });
        return;
      }
      const runtimeId = body['runtimeId'];
      const agentId = body['agentId'];
      const sequence = body['sequence'];
      const sentAt = body['sentAt'];
      const health = body['health'];
      const capabilities = body['capabilities'];
      const detail = body['diagnostics'];
      if (
        typeof runtimeId !== 'string' || typeof agentId !== 'string' ||
        typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1 ||
        typeof sentAt !== 'number' || !Number.isSafeInteger(sentAt) ||
        (health !== 'ok' && health !== 'degraded' && health !== 'unhealthy') ||
        (capabilities !== undefined && (!Array.isArray(capabilities) || capabilities.length > MAX_CAPABILITIES || capabilities.some((c) => typeof c !== 'string' || c.length > MAX_CAPABILITY_LENGTH))) ||
        (detail !== undefined && (typeof detail !== 'string' || detail.length > MAX_DIAGNOSTICS_LENGTH))
      ) {
        runtimeJson(res, 400, { ok: false, error: 'invalid_heartbeat' });
        return;
      }
      if (parsedCred !== null && parsedCred.runtimeId !== runtimeId) {
        runtimeJson(res, 403, { ok: false, error: 'runtime_mismatch' });
        return;
      }
      const result = runtimeRegistry.heartbeat(
        { runtimeId, agentId, sequence, sentAt, health, ...(capabilities !== undefined ? { capabilities: capabilities as string[] } : {}), ...(detail !== undefined ? { detail: detail as string } : {}) },
        parsedCred ? parsedCred.secret : null,
      );
      if (!result.ok) {
        runtimeLimiter.recordFailure(limiterKey);
        const status =
          result.reason === 'malformed_credential' || result.reason === 'unknown_runtime' || result.reason === 'credential_mismatch'
            ? 401
            : result.reason === 'agent_mismatch' || result.reason === 'runtime_revoked'
              ? 403
              : result.reason === 'stale_sequence' || result.reason === 'stale_timestamp' || result.reason === 'future_timestamp'
                ? 409
                : 400;
        console.log(`runtime heartbeat rejected runtimeId=${runtimeId} agentId=${agentId} reason=${result.reason}`);
        runtimeJson(res, status, { ok: false, error: result.reason });
        return;
      }
      runtimeLimiter.reset(limiterKey);
      runtimeJson(res, 200, {
        ok: true,
        runtimeId,
        agentId,
        sequence,
        leaseExpiresAt: result.leaseExpiresAt,
        status: result.status,
      });
      return;
    }

    if (method === 'GET' && url === '/api/runtime/status') {
      const session = requireBearerSession(req, res);
      if (!session) return;
      if (!runtimeRegistry) {
        runtimeJson(res, 200, { ok: true, agentId: session.agentId, status: 'UNKNOWN', instances: [], lastHeartbeatAt: null });
        return;
      }
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const hint = q.get('agentId');
      if (hint !== null && hint !== '' && hint !== session.agentId) {
        runtimeJson(res, 403, { ok: false, error: 'agent_mismatch' });
        return;
      }
      const agg = runtimeRegistry.agentRuntimeStatus(session.agentId);
      runtimeJson(res, 200, { ok: true, agentId: session.agentId, ...agg });
      return;
    }

    if (method === 'GET' && url === '/api/runtime/instances') {
      const session = requireBearerSession(req, res);
      if (!session) return;
      if (!runtimeRegistry) {
        runtimeJson(res, 200, { ok: true, instances: [] });
        return;
      }
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const owner = q.get('owner');
      if (owner !== null && owner !== '' && owner !== session.walletAddress) {
        runtimeJson(res, 403, { ok: false, error: 'owner_mismatch' });
        return;
      }
      const agentHint = q.get('agentId');
      if (agentHint !== null && agentHint !== '' && agentHint !== session.agentId) {
        runtimeJson(res, 403, { ok: false, error: 'agent_mismatch' });
        return;
      }
      const nowSec = runtimeRegistry.nowSeconds();
      const rows = runtimeRegistry.listForOwner(session.walletAddress, session.agentId);
      runtimeJson(res, 200, {
        ok: true,
        agentId: session.agentId,
        instances: rows.map((r) => ({
          runtimeId: r.runtimeId,
          runtimeVersion: r.runtimeVersion,
          protocolVersion: r.protocolVersion,
          capabilities: r.capabilities,
          status: runtimeRegistry.instanceStatus(r, nowSec),
          registeredAt: r.registeredAt,
          startedAt: r.startedAt,
          lastHeartbeatAt: r.lastHeartbeatAt,
          leaseExpiresAt: r.leaseExpiresAt,
          lastSequence: r.lastSequence,
          lastHealth: r.lastHealth,
          lastDetail: r.lastDetail,
          revokedAt: r.revokedAt,
        })),
      });
      return;
    }

    if (method === 'POST' && url === '/api/runtime/revoke') {
      const session = requireBearerSession(req, res);
      if (!session) return;
      if (!runtimeRegistry) {
        runtimeJson(res, 503, { ok: false, error: 'runtime_unavailable' });
        return;
      }
      const body = await readJson(req);
      const runtimeId = body?.['runtimeId'];
      if (typeof runtimeId !== 'string' || runtimeId === '') {
        runtimeJson(res, 400, { ok: false, error: 'runtimeId_required' });
        return;
      }
      const rec = runtimeRegistry.get(runtimeId);
      // Owner-scoped: another owner's runtime is indistinguishable from unknown.
      if (!rec || rec.ownerWalletAddress !== session.walletAddress) {
        runtimeJson(res, 404, { ok: false, error: 'runtime_not_found' });
        return;
      }
      const result = runtimeRegistry.revoke(runtimeId);
      if (!result.ok) {
        runtimeJson(res, 404, { ok: false, error: 'runtime_not_found' });
        return;
      }
      runtimeJson(res, 200, { ok: true, runtimeId, status: 'revoked' });
      return;
    }

    // Authenticated signing boundary: a runtime asks the control plane to
    // sign ONE digest for ITS agent/wallet. The request is bound to the
    // runtime credential, the agent, the wallet record and the network;
    // the wallet manager then applies its own binding + permission +
    // spending-limit + reservation checks and the vault gate. No key
    // material ever crosses this boundary. Fail closed: no signer wired or
    // a locked vault means no signature, ever.
    if (method === 'POST' && url === '/api/runtime/sign') {
      if (!runtimeRegistry) {
        runtimeJson(res, 503, { ok: false, error: 'signing_unavailable' });
        return;
      }
      const parsedCred = parseRuntimeBearer(req.headers['authorization']);
      const limiterKey = parsedCred ? 'sign:' + parsedCred.runtimeId : 'sign:anon';
      if (runtimeLimiter.isLimited(limiterKey)) {
        runtimeJson(res, 429, { ok: false, error: 'rate_limited' });
        return;
      }
      const body = await readJson(req);
      if (!body) {
        runtimeJson(res, 400, { ok: false, error: 'malformed_payload' });
        return;
      }
      const agentId = body['agentId'];
      const walletId = body['walletId'];
      const network = body['network'];
      const digestHex = body['digestHex'];
      const recipient = body['recipient'];
      const amountMicroCcd = body['amountMicroCcd'];
      const context = body['context'];
      const reservationId = body['reservationId'];
      const approvalToken = body['approvalToken'];
      if (
        typeof agentId !== 'string' || !/^\d+$/.test(agentId) ||
        typeof walletId !== 'string' || walletId === '' ||
        typeof network !== 'string' || network !== config.network ||
        typeof digestHex !== 'string' || !/^[0-9a-f]{64}$/.test(digestHex) ||
        (recipient !== undefined && (typeof recipient !== 'string' || !validAddress(recipient))) ||
        (amountMicroCcd !== undefined && (typeof amountMicroCcd !== 'string' || !/^\d+$/.test(amountMicroCcd))) ||
        (context !== undefined && (typeof context !== 'string' || context.length > 256)) ||
        (reservationId !== undefined && typeof reservationId !== 'string') ||
        (approvalToken !== undefined && (typeof approvalToken !== 'string' || approvalToken === ''))
      ) {
        runtimeJson(res, 400, { ok: false, error: 'invalid_sign_request' });
        return;
      }
      const fail = (status: number, error: string): void => {
        runtimeLimiter.recordFailure(limiterKey);
        console.log(`runtime sign rejected agentId=${agentId} walletId=${walletId} error=${error}`);
        runtimeJson(res, status, { ok: false, error });
      };
      if (parsedCred === null) {
        fail(401, 'malformed_credential');
        return;
      }
      const rec = runtimeRegistry.get(parsedCred.runtimeId);
      if (!rec) {
        fail(401, 'unknown_runtime');
        return;
      }
      if (rec.status === 'revoked') {
        fail(403, 'runtime_revoked');
        return;
      }
      if (!runtimeSecretMatches(parsedCred.secret, rec.secretHash)) {
        fail(401, 'credential_mismatch');
        return;
      }
      if (rec.agentId !== agentId) {
        fail(403, 'agent_mismatch');
        return;
      }
      if (rec.network !== network) {
        fail(403, 'wrong_network');
        return;
      }
      if (!wallets) {
        runtimeJson(res, 503, { ok: false, error: 'signing_unavailable' });
        return;
      }
      const wallet = wallets.get(walletId);
      if (!wallet) {
        runtimeJson(res, 404, { ok: false, error: 'wallet_not_found' });
        return;
      }
      if (wallet.agentId !== agentId) {
        fail(403, 'agent_mismatch');
        return;
      }
      if (wallet.network !== network) {
        fail(403, 'wrong_network');
        return;
      }
      if (!deps.signing) {
        runtimeJson(res, 503, { ok: false, error: 'signing_unavailable' });
        return;
      }
      // Unified policy boundary: every signing request is decided here
      // before the signing service is touched. A deny never reaches the
      // signer; an approval requirement must be satisfied by a single-use
      // approval bound to this exact request digest.
      if (deps.policy) {
        const decision = deps.policy.decide({
          agentId,
          runtimeId: rec.runtimeId,
          owner: wallet.ownerWalletAddress,
          action: 'wallet.sign',
          resource: walletId,
          network,
          ...(amountMicroCcd !== undefined ? { amountMicroCcd } : {}),
          ...(recipient !== undefined ? { recipient } : {}),
          domainCheck: () => {
            if (!deps.permissions || recipient === undefined || amountMicroCcd === undefined) return { ok: true };
            const assessed = deps.permissions.assessSpend({
              walletAddress: wallet.ownerWalletAddress, agentId, network, recipient, amountMicroCcd,
            });
            return assessed.ok ? { ok: true } : { ok: false, reason: assessed.reason };
          },
        });
        if (decision.result === 'DENY') {
          runtimeJson(res, 403, { ok: false, error: 'policy_denied', reason: decision.reasonCode, decisionId: decision.decisionId });
          return;
        }
        if (decision.result === 'REQUIRE_APPROVAL') {
          if (typeof approvalToken !== 'string' || approvalToken === '') {
            runtimeJson(res, 409, { ok: false, error: 'approval_required', reason: decision.reasonCode, decisionId: decision.decisionId });
            return;
          }
          const consumed = deps.permissions?.consumeApproval(approvalToken, {
            walletAddress: wallet.ownerWalletAddress, agentId, network,
            recipient: recipient ?? '', amountMicroCcd: amountMicroCcd ?? '0', context: digestHex,
          });
          if (!consumed?.ok) {
            runtimeJson(res, 403, { ok: false, error: 'approval_invalid', reason: consumed?.reason ?? 'approval_unavailable', decisionId: decision.decisionId });
            return;
          }
        }
      }
      const result = deps.signing.signDigest({
        walletId,
        agentId,
        ownerWalletAddress: wallet.ownerWalletAddress,
        network,
        digest: Buffer.from(digestHex, 'hex'),
        ...(reservationId !== undefined ? { reservationId } : {}),
        params: {
          ...(recipient !== undefined ? { recipient } : {}),
          ...(amountMicroCcd !== undefined ? { amountMicroCcd } : {}),
          ...(context !== undefined ? { context } : {}),
        },
      });
      if (!result.ok) {
        const status =
          result.reason === 'vault_locked' || result.reason === 'signing_identity_missing' || result.reason === 'key_absent'
            ? 423
            : result.reason === 'wallet_not_found'
              ? 404
              : result.reason === 'agent_mismatch' || result.reason === 'owner_mismatch' || result.reason === 'wrong_network'
                ? 403
                : 422;
        console.log(`runtime sign refused runtimeId=${rec.runtimeId} agentId=${agentId} walletId=${walletId} reason=${result.reason}`);
        runtimeJson(res, status, { ok: false, error: result.reason });
        return;
      }
      runtimeLimiter.reset(limiterKey);
      console.log(`runtime sign ok runtimeId=${rec.runtimeId} agentId=${agentId} walletId=${walletId} digest=${digestHex.slice(0, 8)}`);
      runtimeJson(res, 200, {
        ok: true,
        runtimeId: rec.runtimeId,
        agentId,
        walletId,
        signature: result.signature,
        publicKeyHex: result.publicKeyHex,
      });
      return;
    }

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
