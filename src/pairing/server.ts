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
import { deriveProvisioningState, type ProvisioningStore } from './agentProvisioning.js';
import { evaluateWalletLifecycle, type WalletLifecycleEvaluation } from './walletLifecycleStatus.js';
import { validateCard } from '../verify/crossAgent.js';
import { createHash, randomBytes } from 'node:crypto';
import { MAINNET, TESTNET } from '../core/types.js';
import { microCcdToCcd } from '../payments/x402.js';
import { OWNER_PRIMARY_WALLET, agreedPayToProblem, isSameAccount } from '../core/walletRoles.js';
import { WalletSkills } from './walletSkills.js';
import { WalletSession } from './walletSession.js';
import type { OwnerAuthorizationRow } from './ownerAuthorization.js';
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
  /**
   * Provisioning authorizer (registry owner) for the configured
   * agent. The wiring layer supplies it; when absent the value is
   * unresolved (null in /api/config) rather than a static default.
   */
  provisioningAuthorizer?: string;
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
   * Resolve the provisioning authorizer (registry owner) for one
   * agent token id. The production launcher wires the registry
   * resolver; when absent, GET /api/config answers a non-default
   * `agentId` with a null authorizer (fail closed) instead of
   * reporting the default agent's authorizer for another token.
   */
  resolveProvisioningAuthorizer?: (agentId: string) => Promise<string | null>;
  /**
   * CIS-8004 Agent Card builder (the registry MCP `build_agent_card`
   * tool). Optional: when absent, POST /api/agents/prepareRegister fails
   * closed with `registry_mcp_unavailable` instead of building a local
   * approximation of the canonical bytes. The launcher wires it from the
   * registry MCP client. Prepare-only: never submits anything.
   */
  buildRegistryCard?: (args: {
    name: string;
    description: string;
    agentUri: string;
    ownerAccount: string;
    skills: Array<{ id: string; name: string; description: string }>;
  }) => Promise<{ agent_card_json: string; metadata_hash_hex: string; agent_uri: string }>;
  /**
   * CIS-8004 register payload builder (the registry MCP `build_register`
   * tool). Optional: when absent, prepare fails closed. Prepare-only.
   */
  buildRegistryRegister?: (args: {
    sender: string;
    agentUri: string;
    metadataHashHex: string;
  }) => Promise<{
    network: string;
    contract_address: { index: number; subindex: number };
    receive_name: string;
    parameter_hex: string;
    suggested_energy: number;
    sender: string;
  }>;
  /** Permission manager. Optional; when absent, permission routes fail closed. */
  permissions?: import('./permissions.js').PermissionManager;
  /** Agentic wallet manager. Optional; when absent, wallet routes fail closed. */
  walletManager?: import('./agenticWallet.js').AgenticWalletManager;
  /**
   * Provisioning attempt store (SQLite, `provisioning.db` in the state
   * dir). Optional; when absent, wallet serialisation reports
   * `provisioning: null` ("not reported") and GET
   * /api/wallet/provisioning fails closed with
   * `provisioning_unavailable`. The launcher wires it from the same
   * state directory as the pairing stores. The attempt's build JSON
   * (which holds commitment randomness) is never serialised to the
   * wire — only the derived state and a randomness-free attempt
   * summary are served.
   */
  provisioning?: ProvisioningStore;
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
    /** Presence attestation for the lifecycle VAULT_STORED stage: true only when a sealed vault file exists for the wallet. Optional so lightweight test doubles keep working; without it the stage is reported unmet, never assumed. */
    has?(walletId: string): boolean;
  };
  /**
   * Resolve the registry owner for one agent token (CIS-8004 agent_of).
   * Optional; when absent the agent-discovery routes fail closed. The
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
   * Fetch the registered Agent Card bytes for one agent URI, over the
   * pinned transport (no loopback/private hosts, size-capped, timed
   * out). Optional; when absent, GET /api/agent/card fails closed.
   * The launcher wires it from fetchCardBytes; tests inject a fixture.
   * The URI is always the one the registry names for the token — the
   * client never supplies a URL, so this is not an open fetch proxy.
   */
  fetchRegisteredCard?: (
    agentUri: string,
  ) => Promise<
    | { ok: true; rawText: string }
    | { ok: false; reason: string }
  >;
  /**
   * Transport for one proxied A2A JSON-RPC POST to an external agent.
   * Optional; when absent the route uses the pinned transport
   * (postJsonPinned) directly. Tests inject a stub or the real
   * transport bound with test options. The endpoint is always
   * resolved server-side from the registry — the client never
   * supplies a URL.
   */
  postExternalMessage?: (
    endpoint: string,
    payloadText: string,
  ) => Promise<{ ok: boolean; status: number; body: unknown; rawText: string | null; error: string | null; failure: 'none' | 'permanent' | 'transient' }>;
  /**
   * External agent discovery (GET /api/discovery/agents). Optional;
   * when absent the route fails closed with `discovery_unavailable`.
   * The launcher wires the registry client; tests inject a fixture.
   * Structural type: the full ExternalDiscovery type lives in
   * PR-09 (src/discovery/externalAgents.ts), not in this tree.
   */
  externalDiscovery?: {
    search: (args: { q: string; limit?: number; cursor?: string }) => Promise<{ ok: boolean; error?: string; reason?: string; [k: string]: unknown }>;
  };
  /**
   * External-agent paid task runner (POST /api/a2a/external/pay).
   * Optional; when absent the route fails closed with
   * `external_payment_unavailable`. Structural type: the full
   * ExternalPaidTaskRunner type lives in PR-09/PR-10
   * (src/a2a/externalPayment.ts), not in this tree.
   */
  externalPaidTask?: {
    run: (args: { tokenId: number; text: string; skillId?: string; expectedAmountMicroCcd?: string }) => Promise<{ ok: boolean; reason: string; [k: string]: unknown }>;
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
      // Per-agent resolution: a caller asking for another token gets
      // that token's registry owner as the authorizer (and owner),
      // never the default agent's. Without a resolver, or when the
      // resolution fails, the answer is null for that agent — fail
      // closed, never the wrong agent's authorizer.
      const query = new URL(req.url ?? '/', 'http://x').searchParams;
      const requestedAgent = query.get('agentId');
      let ownerPrimaryAccount = config.ownerPrimaryAccount ?? null;
      let provisioningAuthorizer = config.provisioningAuthorizer ?? null;
      if (requestedAgent !== null && requestedAgent !== config.defaultAgentId) {
        const resolved = deps.resolveProvisioningAuthorizer
          ? await deps.resolveProvisioningAuthorizer(requestedAgent).catch(() => null)
          : null;
        ownerPrimaryAccount = resolved;
        provisioningAuthorizer = resolved;
      }
      json(res, 200, {
        ok: true,
        network: config.network,
        defaultAgentId: config.defaultAgentId,
        ownerPrimaryAccount,
        provisioningAuthorizer,
        nodeConfigured: true,
        registryConfigured: true,
      });
      return;
    }

    // ── Agent discovery (read-only) ──────────────────────────────────
    // Resolve the configured default agent from verified sources and
    // report every identity fact with its source. No configured value
    // is ever presented as verified, and no mismatch is silently
    // papered over with a fallback wallet:
    //   registry  → owner account, agent wallet, record status
    //               (CIS-8004 `agent_of`, via resolveAgentOwner)
    //   wallet DB → provisioned sender account, status, funding
    //               (agent_wallets via walletManager.findByAgent)
    //   state DB  → pairing state for (agent, network)
    //   x402      → live payment requirement (payTo / amount / feePayer)
    // A registry that cannot be read is a 502 with the reason, never a
    // served guess; a missing or ambiguous wallet record is reported
    // as null with its reason, never resolved to another wallet. The
    // paid-readiness flag mirrors the A2A server's own gate: a wallet
    // record exists for the REGISTRY owner (not merely for the agent)
    // and the configured payTo is the agreed recipient.
    if (method === 'GET' && url === '/api/agent') {
      // Explicit agent, always (PR2): a missing or malformed agentId is a
      // 400 — never silently the configured default agent's facts.
      const requestedAgentId = new URL(req.url ?? '/', 'http://x').searchParams.get('agentId');
      if (requestedAgentId === null || requestedAgentId === '') {
        json(res, 400, { ok: false, error: 'agentId_required' });
        return;
      }
      if (!/^\d+$/.test(requestedAgentId)) {
        json(res, 400, { ok: false, error: 'invalid_agentId' });
        return;
      }
      const agentId = requestedAgentId;
      const network = config.network;
      const resolveOwner = deps.resolveAgentOwner;
      if (!resolveOwner) {
        json(res, 503, { ok: false, error: 'discovery_unavailable' });
        return;
      }
      let resolution: Awaited<ReturnType<typeof resolveOwner>>;
      try {
        resolution = await resolveOwner(agentId, network);
      } catch (e) {
        json(res, 502, { ok: false, error: 'registry_unavailable', reason: (e as Error)?.message ?? 'registry lookup failed' });
        return;
      }
      if (!resolution.ok) {
        json(res, 502, { ok: false, error: 'registry_unavailable', reason: resolution.reason });
        return;
      }
      const operatorGrantor = config.ownerPrimaryAccount ?? null;
      let wallet: import('./walletStore.js').WalletRecord | null = null;
      let walletReason: string | null = null;
      if (!deps.walletManager) {
        walletReason = 'wallet_manager_unavailable';
      } else {
        const found = deps.walletManager.findByAgent(agentId, network);
        if (found.ok) wallet = found.wallet;
        else walletReason = found.reason;
      }
      const paired = store.findPaired(agentId, network) ?? null;
      let payment: { payTo: string; amountMicroCcd: string; feePayer: string | null } | null = null;
      let paymentReason: string | null = null;
      if (!deps.x402) {
        paymentReason = 'x402_unavailable';
      } else {
        payment = readPaymentRequirement(deps.x402.provider.challenge());
        if (!payment) paymentReason = 'requirement_unreadable';
      }
      const walletForRegistryOwner = wallet !== null && wallet.ownerWalletAddress === resolution.ownerAccount;
      const payToAgreed = payment !== null && agreedPayToProblem(payment.payTo) === null;
      const mismatches: string[] = [];
      if (!wallet) mismatches.push(`no wallet record for agent ${agentId} (${walletReason ?? 'unknown'})`);
      else if (!walletForRegistryOwner) mismatches.push(`wallet record for agent ${agentId} is keyed to grantor ${wallet.ownerWalletAddress}, not registry owner ${resolution.ownerAccount} — paid skills stay disabled on the A2A server`);
      if (!payment) mismatches.push(`no payment requirement (${paymentReason ?? 'unknown'})`);
      else if (!payToAgreed) mismatches.push(`payment payTo ${payment.payTo} is not the agreed provider recipient`);
      if (operatorGrantor === null) mismatches.push('operator grantor is not configured (AGENTTRUST_OWNER_PRIMARY_ACCOUNT is empty) — the grantor for this agent is unknown');
      else if (!isSameAccount(operatorGrantor, resolution.ownerAccount)) mismatches.push(`configured operator grantor ${operatorGrantor} is not the registry owner ${resolution.ownerAccount} for agent ${agentId} — set AGENTTRUST_OWNER_PRIMARY_ACCOUNT to the registry owner`);
      json(res, 200, {
        ok: true,
        agentId,
        network,
        sources: {
          agentId: 'explicit ?agentId= request parameter (no default agent)',
          registry: 'registry agent_of (CIS-8004) via resolveAgentOwner',
          wallet: 'wallets.db agent_wallets via walletManager.findByAgent',
          pairing: 'state DB pairings via store.findPaired',
          payment: 'live x402 requirement via provider.challenge()',
        },
        registry: { ownerAccount: resolution.ownerAccount, agentWallet: resolution.agentWallet, status: resolution.status },
        wallet: wallet
          ? {
              walletId: wallet.walletId,
              accountAddress: wallet.accountAddress,
              status: wallet.status,
              fundingStatus: wallet.fundingStatus,
              ownerWalletAddress: wallet.ownerWalletAddress,
            }
          : null,
        walletReason,
        walletForRegistryOwner,
        pairing: paired ? { pairingId: paired.id, state: paired.state, walletAddress: paired.walletAddress } : null,
        payment,
        paymentReason,
        roles: {
          owner: resolution.ownerAccount,
          operatorGrantor,
          sender: wallet?.accountAddress ?? null,
          sponsorFeePayer: payment?.feePayer ?? null,
          payTo: payment?.payTo ?? null,
        },
        paidReady: walletForRegistryOwner && payToAgreed,
        mismatches,
      });
      return;
    }

    // ── Per-token agent identity (read-only) ────────────────────────
    // GET /api/agent/identity?tokenId=<id> — the `agent_of` record for
    // one token: registry owner, agent wallet, record status, the
    // on-chain metadata hash, and the registered card URI. The
    // identity page renders from this, never from a hardcoded token.
    // Fail-closed like /api/agent: 503 with no resolver, 400 for a bad
    // token id, 502 when the registry cannot be read.
    if (method === 'GET' && url === '/api/agent/identity') {
      const resolveOwner = deps.resolveAgentOwner;
      if (!resolveOwner) {
        json(res, 503, { ok: false, error: 'discovery_unavailable' });
        return;
      }
      const params = new URL(req.url ?? '/', 'http://x').searchParams;
      const tokenIdRaw = params.get('tokenId') ?? '';
      const tokenId = Number(tokenIdRaw);
      if (!/^[1-9]\d*$/.test(tokenIdRaw) || !Number.isSafeInteger(tokenId) || tokenId < 1 || tokenId > 0xffffffff) {
        json(res, 400, { ok: false, error: 'invalid_token_id' });
        return;
      }
      let resolution: Awaited<ReturnType<typeof resolveOwner>>;
      try {
        resolution = await resolveOwner(String(tokenId), config.network);
      } catch (e) {
        json(res, 502, { ok: false, error: 'registry_unavailable', reason: (e as Error)?.message ?? 'registry lookup failed' });
        return;
      }
      if (!resolution.ok) {
        json(res, 502, { ok: false, error: 'registry_unavailable', reason: resolution.reason });
        return;
      }
      json(res, 200, {
        ok: true,
        tokenId,
        ownerAccount: resolution.ownerAccount,
        agentWallet: resolution.agentWallet,
        status: resolution.status,
        metadataHashHex: resolution.metadataHashHex,
        agentUri: resolution.agentUri,
      });
      return;
    }

    // ── Per-token registered card (read-only) ─────────────────────────
    // GET /api/agent/card?tokenId=<id> — the Agent Card bytes for one
    // token, fetched server-side from the card URI the registry names
    // for that token, over the pinned transport. The browser cannot
    // fetch a foreign card host directly (no CORS), and the client
    // never supplies a URL here, so this is not an open fetch proxy:
    // the only fetchable URI is the registry's own `agent_uri`. The
    // card is validated (required A2A fields) before it is returned;
    // the caller hashes `rawText` against the metadata hash from
    // GET /api/agent/identity. 503 with no resolver or no card fetch,
    // 400 for a bad token id, 502 when the registry or the card host
    // cannot be read, or the served bytes are not a valid card.
    if (method === 'GET' && url === '/api/agent/card') {
      const resolveOwner = deps.resolveAgentOwner;
      const fetchCard = deps.fetchRegisteredCard;
      if (!resolveOwner || !fetchCard) {
        json(res, 503, { ok: false, error: 'discovery_unavailable' });
        return;
      }
      const params = new URL(req.url ?? '/', 'http://x').searchParams;
      const tokenIdRaw = params.get('tokenId') ?? '';
      const tokenId = Number(tokenIdRaw);
      if (!/^[1-9]\d*$/.test(tokenIdRaw) || !Number.isSafeInteger(tokenId) || tokenId < 1 || tokenId > 0xffffffff) {
        json(res, 400, { ok: false, error: 'invalid_token_id' });
        return;
      }
      let resolution: Awaited<ReturnType<typeof resolveOwner>>;
      try {
        resolution = await resolveOwner(String(tokenId), config.network);
      } catch (e) {
        json(res, 502, { ok: false, error: 'registry_unavailable', reason: (e as Error)?.message ?? 'registry lookup failed' });
        return;
      }
      if (!resolution.ok) {
        json(res, 502, { ok: false, error: 'registry_unavailable', reason: resolution.reason });
        return;
      }
      if (typeof resolution.agentUri !== 'string' || !resolution.agentUri) {
        json(res, 502, { ok: false, error: 'card_unavailable', reason: 'registry record names no agent card URI' });
        return;
      }
      let fetched: Awaited<ReturnType<typeof fetchCard>>;
      try {
        fetched = await fetchCard(resolution.agentUri);
      } catch (e) {
        json(res, 502, { ok: false, error: 'card_unavailable', reason: (e as Error)?.message ?? 'card fetch failed' });
        return;
      }
      if (!fetched.ok) {
        json(res, 502, { ok: false, error: 'card_unavailable', reason: fetched.reason });
        return;
      }
      const checked = validateCard(new TextEncoder().encode(fetched.rawText));
      if (!checked.ok || !checked.json) {
        json(res, 502, { ok: false, error: 'card_invalid', reason: (checked.errors ?? ['served bytes are not a valid agent card']).join('; ') });
        return;
      }
      json(res, 200, { ok: true, tokenId, agentUri: resolution.agentUri, rawText: fetched.rawText, card: checked.json });
      return;
    }

    // ── External agent A2A proxy (write) ─────────────────────────────
    // POST /api/a2a/external — send one A2A JSON-RPC message/send to
    // an agent registered by ANOTHER operator. The endpoint is resolved
    // server-side from the registry (agent_of → card URI → the card's
    // first service URL), never taken from the client, so this is not
    // an open proxy: the only reachable host is the one the registry
    // names for that token, and the pinned transport refuses non-https,
    // loopback, private, link-local, CGNAT, multicast, and
    // IPv4-mapped-IPv6 destinations. Only method message/send is
    // proxied. The upstream answer is returned verbatim (status +
    // body): a 402 carries the x402 payment challenge the UI shows,
    // with the payTo from the challenge — never from the local
    // registry. Transport failures are 502; a bad request is 400;
    // missing deps are 503.
    if (method === 'POST' && url === '/api/a2a/external') {
      const body = await readJson(req);
      if (!body) {
        json(res, 400, { ok: false, error: 'invalid_body' });
        return;
      }
      const tokenIdRaw = body.tokenId;
      const tokenId = typeof tokenIdRaw === 'number' || typeof tokenIdRaw === 'string' ? Number(tokenIdRaw) : NaN;
      if (!Number.isSafeInteger(tokenId) || tokenId < 1 || tokenId > 0xffffffff) {
        json(res, 400, { ok: false, error: 'invalid_token_id' });
        return;
      }
      const payload = body.payload;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        json(res, 400, { ok: false, error: 'invalid_payload' });
        return;
      }
      const p = payload as Record<string, unknown>;
      if (p.method !== 'message/send') {
        json(res, 400, { ok: false, error: 'unsupported_method' });
        return;
      }
      if (p.jsonrpc !== '2.0' || (typeof p.id !== 'string' && typeof p.id !== 'number')) {
        json(res, 400, { ok: false, error: 'invalid_payload' });
        return;
      }
      const params = p.params;
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        json(res, 400, { ok: false, error: 'invalid_payload' });
        return;
      }
      const message = (params as Record<string, unknown>).message;
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        json(res, 400, { ok: false, error: 'invalid_payload' });
        return;
      }
      const resolveOwner = deps.resolveAgentOwner;
      const fetchCard = deps.fetchRegisteredCard;
      if (!resolveOwner || !fetchCard) {
        json(res, 503, { ok: false, error: 'discovery_unavailable' });
        return;
      }
      let resolution: Awaited<ReturnType<typeof resolveOwner>>;
      try {
        resolution = await resolveOwner(String(tokenId), config.network);
      } catch (e) {
        json(res, 502, { ok: false, error: 'registry_unavailable', reason: (e as Error)?.message ?? 'registry lookup failed' });
        return;
      }
      if (!resolution.ok) {
        json(res, 502, { ok: false, error: 'registry_unavailable', reason: resolution.reason });
        return;
      }
      if (typeof resolution.agentUri !== 'string' || !resolution.agentUri) {
        json(res, 502, { ok: false, error: 'card_unavailable', reason: 'registry record names no agent card URI' });
        return;
      }
      let fetched: Awaited<ReturnType<typeof fetchCard>>;
      try {
        fetched = await fetchCard(resolution.agentUri);
      } catch (e) {
        json(res, 502, { ok: false, error: 'card_unavailable', reason: (e as Error)?.message ?? 'card fetch failed' });
        return;
      }
      if (!fetched.ok) {
        json(res, 502, { ok: false, error: 'card_unavailable', reason: fetched.reason });
        return;
      }
      let card: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(fetched.rawText);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('card is not an object');
        card = parsed as Record<string, unknown>;
      } catch {
        json(res, 502, { ok: false, error: 'card_invalid', reason: 'served bytes are not a valid agent card' });
        return;
      }
      const services = card.services;
      // The A2A service is the one named 'a2a' (same lookup the
      // discovery listing uses); its endpoint is the `endpoint` field.
      const a2a = Array.isArray(services)
        ? services.find((s: unknown) => !!s && typeof s === 'object' && !Array.isArray(s) && typeof (s as Record<string, unknown>).name === 'string' && ((s as Record<string, unknown>).name as string).toLowerCase() === 'a2a')
        : undefined;
      const endpoint = a2a && typeof (a2a as Record<string, unknown>).endpoint === 'string'
        ? (a2a as Record<string, unknown>).endpoint as string
        : null;
      if (!endpoint) {
        json(res, 502, { ok: false, error: 'endpoint_unavailable', reason: 'registered card names no A2A endpoint' });
        return;
      }
      const post = deps.postExternalMessage;
      if (!post) {
        json(res, 503, { ok: false, error: 'transport_unavailable', reason: 'no external message transport wired' });
        return;
      }
      let upstream: Awaited<ReturnType<typeof post>>;
      try {
        upstream = await post(endpoint, JSON.stringify(p));
      } catch (e) {
        json(res, 502, { ok: false, error: 'a2a_unavailable', reason: (e as Error)?.message ?? 'upstream request failed' });
        return;
      }
      if (!upstream.ok) {
        json(res, 502, { ok: false, error: 'a2a_unavailable', reason: upstream.error ?? 'upstream unreachable' });
        return;
      }
      json(res, 200, { ok: true, tokenId, endpoint, status: upstream.status, body: upstream.body });
      return;
    }

    // ── External agent x402 payment (write) ──────────────────────────
    // POST /api/a2a/external/pay — run one paid A2A task against an
    // agent registered by ANOTHER operator: send → payment demand →
    // validate against the registry owner → facilitator mode gate →
    // (real mode only) pay with the calling Agent Wallet through the
    // facilitator → resubmit → receipts. The caller agent is always
    // this server's configured default agent; the client supplies only
    // the token, the text, and optionally the skill id / expected
    // amount — never an identity, endpoint, or payTo. A mock (or
    // unknown-mode) facilitator stops the flow with
    // `settlement_unavailable` before any signing; the route answers
    // 200 for every flow outcome (including that honest stop) and
    // reserves 400 for a bad body, 502 for a registry/transport
    // failure, 503 for a missing runner.
    if (method === 'POST' && url === '/api/a2a/external/pay') {
      const runner = deps.externalPaidTask;
      if (!runner) {
        json(res, 503, { ok: false, error: 'external_payment_unavailable' });
        return;
      }
      const body = await readJson(req);
      if (!body) {
        json(res, 400, { ok: false, error: 'invalid_body' });
        return;
      }
      const tokenIdRaw = body.tokenId;
      const tokenId = typeof tokenIdRaw === 'number' || typeof tokenIdRaw === 'string' ? Number(tokenIdRaw) : NaN;
      if (!Number.isSafeInteger(tokenId) || tokenId < 1 || tokenId > 0xffffffff) {
        json(res, 400, { ok: false, error: 'invalid_token_id' });
        return;
      }
      const text = body.text;
      if (typeof text !== 'string' || text.trim().length === 0 || text.length > 2000) {
        json(res, 400, { ok: false, error: 'invalid_text' });
        return;
      }
      const skillId = body.skillId;
      if (skillId !== undefined && (typeof skillId !== 'string' || skillId.length === 0)) {
        json(res, 400, { ok: false, error: 'invalid_skill_id' });
        return;
      }
      const expectedAmountMicroCcd = body.expectedAmountMicroCcd;
      if (expectedAmountMicroCcd !== undefined && (typeof expectedAmountMicroCcd !== 'string' || !/^\d+$/.test(expectedAmountMicroCcd))) {
        json(res, 400, { ok: false, error: 'invalid_expected_amount' });
        return;
      }
      let outcome: Awaited<ReturnType<typeof runner.run>>;
      try {
        outcome = await runner.run({
          tokenId,
          text,
          ...(skillId !== undefined ? { skillId } : {}),
          ...(expectedAmountMicroCcd !== undefined ? { expectedAmountMicroCcd } : {}),
        });
      } catch (e) {
        json(res, 502, { ok: false, error: 'external_payment_failed', reason: (e as Error)?.message ?? 'runner failed' });
        return;
      }
      if (!outcome.ok) {
        const error = outcome.reason.split(':')[0] ?? 'external_payment_failed';
        json(res, 502, { ok: false, error, reason: outcome.reason });
        return;
      }
      json(res, 200, outcome);
      return;
    }

    // ── External agent discovery (read-only) ─────────────────────────
    // GET /api/discovery/agents?q=&limit=&cursor= — agents registered
    // by OTHER operators, verified end to end (see
    // src/discovery/externalAgents.ts): only candidates that pass
    // `agent_of` Active + TRUSTED card verification + SHA-256 + badge
    // owner + a public https A2A endpoint are returned. A registry
    // that cannot be read is 502 with the reason, never an empty
    // list passed off as "no agents".
    if (method === 'GET' && url === '/api/discovery/agents') {
      const discovery = deps.externalDiscovery;
      if (!discovery) {
        json(res, 503, { ok: false, error: 'discovery_unavailable' });
        return;
      }
      const params = new URL(req.url ?? '/', 'http://x').searchParams;
      const limitRaw = params.get('limit');
      const result = await discovery.search({
        q: params.get('q') ?? '',
        ...(limitRaw === null ? {} : { limit: Number(limitRaw) }),
        ...(params.get('cursor') === null ? {} : { cursor: params.get('cursor') as string }),
      });
      if (!result.ok) {
        const status = result.error === 'registry_unavailable' ? 502 : 400;
        json(res, status, { ok: false, error: result.error, reason: result.reason });
        return;
      }
      json(res, 200, result);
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
      const session = requireBearerSession(req, res);
      if (!session) return;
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
      if (wallet !== session.walletAddress) {
        json(res, 403, { ok: false, error: 'owner_mismatch' });
        return;
      }
      if (agent !== session.agentId) {
        json(res, 403, { ok: false, error: 'agent_mismatch' });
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
      const session = requireBearerSession(req, res);
      if (!session) return;
      if (!perms) {
        json(res, 503, { ok: false, error: 'permission_store_unavailable' });
        return;
      }
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const wallet = q.get('wallet');
      if (wallet !== null && wallet !== '' && wallet !== session.walletAddress) {
        json(res, 403, { ok: false, error: 'owner_mismatch' });
        return;
      }
      const limit = Number(q.get('limit') ?? '50');
      const events = perms.activity(Number.isSafeInteger(limit) && limit > 0 && limit <= 200 ? limit : 50);
      json(res, 200, { ok: true, events: events.filter((e) => e.walletAddress === session.walletAddress) });
      return;
    }

    // ── Agentic wallet routes ──────────────────────────────────
    const wallets = deps.walletManager;

    // Owner scoping (PR1): every wallet / activity read below requires a live
    // pairing bearer session and answers only for the owner bound to it. The
    // session's walletAddress IS the owner account (the pairing signer); the
    // `owner`, `wallet`, `walletId`, `address`, `agentId`, `agent` query
    // parameters are request hints only, never authority. A hint naming a
    // different owner is refused with 403 owner_mismatch; a hint naming a
    // resource that does not exist under the session owner is 404
    // wallet_not_found (identical for "belongs to someone else" and "does not
    // exist", so the route never confirms another owner's data). Missing or
    // invalid session is 401. There is no default owner or default agent.
    const ownerScoped = (req: IncomingMessage, res: ServerResponse): SessionRecord | null => {
      const session = requireBearerSession(req, res);
      if (!session) return null;
      return session;
    };
    // True when a request hint (if present) names the session owner.
    const hintMatchesOwner = (hint: string | null, session: SessionRecord): boolean =>
      hint === null || hint === '' || hint === session.walletAddress;
    const refuseForeignHint = (res: ServerResponse): void => {
      json(res, 403, { ok: false, error: 'owner_mismatch' });
    };
    const walletForSession = (walletId: string, session: SessionRecord) => {
      const w = wallets?.get(walletId);
      if (!w || w.ownerWalletAddress !== session.walletAddress) return null;
      return w;
    };

    if (method === 'GET' && url === '/api/wallets') {
      const session = ownerScoped(req, res);
      if (!session) return;
      if (!wallets) {
        json(res, 503, { ok: false, error: 'wallet_store_unavailable' });
        return;
      }
      const owner = new URL(req.url ?? '/', 'http://x').searchParams.get('owner');
      if (!hintMatchesOwner(owner, session)) {
        refuseForeignHint(res);
        return;
      }
      json(res, 200, { ok: true, network: config.network, wallets: wallets.listByOwner(session.walletAddress).map((w) => serialiseWallet(w, deps.provisioning, deps.vault)) });
      return;
    }

    if (method === 'GET' && url === '/api/wallet') {
      const session = ownerScoped(req, res);
      if (!session) return;
      if (!wallets) {
        json(res, 503, { ok: false, error: 'wallet_store_unavailable' });
        return;
      }
      const walletId = new URL(req.url ?? '/', 'http://x').searchParams.get('walletId');
      if (!walletId) {
        json(res, 400, { ok: false, error: 'walletId query param required' });
        return;
      }
      const w = walletForSession(walletId, session);
      if (!w) {
        json(res, 404, { ok: false, error: 'wallet_not_found' });
        return;
      }
      json(res, 200, { ok: true, wallet: serialiseWallet(w, deps.provisioning, deps.vault), events: wallets.events(walletId, 50) });
      return;
    }

    // Provisioning state for one wallet (read-only). The derived state
    // is the same `deriveProvisioningState` the list serialisation
    // carries: the address is non-null ONLY for `confirmed` or
    // `payment_ready`. The attempt summary names no build bytes and no
    // randomness — the stored build JSON stays in the provisioning DB
    // and is never served.
    if (method === 'GET' && url === '/api/wallet/provisioning') {
      const session = ownerScoped(req, res);
      if (!session) return;
      if (!wallets) {
        json(res, 503, { ok: false, error: 'wallet_store_unavailable' });
        return;
      }
      const provisioning = deps.provisioning;
      if (!provisioning) {
        json(res, 503, { ok: false, error: 'provisioning_unavailable' });
        return;
      }
      const walletId = new URL(req.url ?? '/', 'http://x').searchParams.get('walletId');
      if (!walletId) {
        json(res, 400, { ok: false, error: 'walletId query param required' });
        return;
      }
      const w = walletForSession(walletId, session);
      if (!w) {
        json(res, 404, { ok: false, error: 'wallet_not_found' });
        return;
      }
      const attempt = provisioning.getActiveAttempt(walletId) ?? provisioning.getConfirmedAttempt(walletId);
      json(res, 200, {
        ok: true,
        walletId,
        deploymentStatus: w.deploymentStatus,
        provisioning: deriveProvisioningState(w, attempt),
        attempt: attempt
          ? {
              attemptId: attempt.attemptId,
              state: attempt.state,
              identityCredentialIndex: attempt.identityCredentialIndex,
              recoveryIdentityCredentialIndex: attempt.recoveryIdentityCredentialIndex,
              txHash: attempt.txHash,
              failureReason: attempt.failureReason,
              createdAt: attempt.createdAt,
              updatedAt: attempt.updatedAt,
            }
          : null,
      });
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
      const session = ownerScoped(req, res);
      if (!session) return;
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
        const w = walletForSession(walletId, session);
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
        // An address is a hint too: it must be the on-chain account of one of
        // the session owner's wallets (never an arbitrary account read).
        const owned = address === session.walletAddress || wallets.listByOwner(session.walletAddress).some((w) => w.accountAddress === address);
        if (!owned) {
          json(res, 404, { ok: false, error: 'wallet_not_found' });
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
      json(res, 200, { ok: true, created: result.created, wallet: serialiseWallet(result.wallet, deps.provisioning, deps.vault) });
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
      json(res, r.ok ? 200 : 422, { ok: r.ok, error: r.ok ? undefined : r.reason, wallet: serialiseWallet(wallets.get(walletId)!, deps.provisioning, deps.vault) });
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

    // ── Agent creation prepare (PR4, prepare-only) ─────────────
    // Modes are operations, not one button:
    //   register_new  build a CIS-8004 register payload for owner review
    //   connect       verify an already-registered token (registry + card)
    //   external      verify a discovered card without claiming ownership
    // Nothing here signs, broadcasts, provisions a wallet, or funds
    // anything; every response says so. Owner identity comes from the
    // bearer session, never from the body.
    const agentPrepareStore = new Map<string, { operationId: string; mode: string; sessionKey: string; expiresAt: number; consumed: boolean; payload: Record<string, unknown> }>();
    const agentPrepareKey = (session: SessionRecord): string =>
      `${session.walletAddress}|${session.agentId}|${session.network}|${session.pairingId}`;
    const pruneAgentPreparations = (): void => {
      const nowSec = Math.floor(Date.now() / 1000);
      for (const [k, v] of agentPrepareStore) if (v.expiresAt < nowSec) agentPrepareStore.delete(k);
    };

    if (method === 'POST' && url === '/api/agents/prepareRegister') {
      const session = requireBearerSession(req, res);
      if (!session) return;
      const body = await readJson(req);
      const mode = body?.['mode'];
      if (mode !== 'register_new' && mode !== 'connect' && mode !== 'external') {
        json(res, 400, { ok: false, error: 'invalid_mode', detail: 'mode must be register_new, connect, or external' });
        return;
      }
      pruneAgentPreparations();

      // ── connect / external: explicit token, verified evidence ──
      if (mode === 'connect' || mode === 'external') {
        const tokenIdRaw = body?.['tokenId'];
        if (typeof tokenIdRaw !== 'string' || !/^[1-9]\d*$/.test(tokenIdRaw)) {
          json(res, 400, { ok: false, error: 'invalid_token_id', detail: 'an explicit numeric tokenId is required' });
          return;
        }
        const tokenId = Number(tokenIdRaw);
        if (!Number.isSafeInteger(tokenId) || tokenId < 1 || tokenId > 0xffffffff) {
          json(res, 400, { ok: false, error: 'invalid_token_id' });
          return;
        }
        if (!deps.resolveAgentOwner) {
          json(res, 503, { ok: false, error: 'discovery_unavailable' });
          return;
        }
        let resolution: Awaited<ReturnType<NonNullable<PairingServerDeps['resolveAgentOwner']>>>;
        try {
          resolution = await deps.resolveAgentOwner(tokenIdRaw, config.network);
        } catch (e) {
          json(res, 502, { ok: false, error: 'registry_unavailable', reason: (e as Error)?.message ?? 'registry lookup failed' });
          return;
        }
        if (!resolution.ok) {
          json(res, 502, { ok: false, error: 'registry_unavailable', reason: resolution.reason });
          return;
        }
        // Card bytes: fetched only when a fetcher is wired; the hash is
        // checked against the registry metadata hash when both exist.
        let cardCheck: { ok: boolean; errors: string[] } | null = null;
        let cardHashMatches: boolean | null = null;
        if (deps.fetchRegisteredCard && resolution.agentUri) {
          const fetched = await deps.fetchRegisteredCard(resolution.agentUri);
          if (!fetched.ok) {
            cardCheck = { ok: false, errors: [`card fetch failed: ${fetched.reason}`] };
          } else {
            const bytes = new TextEncoder().encode(fetched.rawText);
            const check = validateCard(bytes);
            cardCheck = { ok: check.ok, errors: check.errors };
            if (resolution.metadataHashHex) {
              const digest = createHash('sha256').update(bytes).digest('hex');
              cardHashMatches = digest.toLowerCase() === resolution.metadataHashHex.toLowerCase().replace(/^0x/, '');
            }
          }
        } else if (resolution.agentUri) {
          cardCheck = { ok: false, errors: ['card fetch not configured with this server'] };
        }
        const isOwner = resolution.ownerAccount === session.walletAddress;
        const operationId = randomBytes(16).toString('hex');
        const expiresAt = Math.floor(Date.now() / 1000) + 600;
        const payload: Record<string, unknown> = {
          ok: true,
          mode,
          stage: 'prepared',
          signed: false,
          broadcast: false,
          tokenId: tokenIdRaw,
          network: config.network,
          registry: {
            ownerAccount: resolution.ownerAccount,
            agentWallet: resolution.agentWallet,
            status: resolution.status,
            metadataHashHex: resolution.metadataHashHex,
            agentUri: resolution.agentUri,
          },
          card: cardCheck ? { valid: cardCheck.ok, errors: cardCheck.errors, hashMatches: cardHashMatches } : null,
          ownership: mode === 'external' ? 'not_claimed' : isOwner ? 'session_owner' : 'not_session_owner',
          nextStep: mode === 'external'
            ? 'Discovery only. Pairing/ownership requires the external owner authorization flow; no AgentTrust wallet was created.'
            : isOwner
              ? 'This token belongs to the session owner. Connecting provisions/pairs through the existing signed flows; registration is already done on-chain.'
              : 'This token belongs to another owner. Pairing requires that owner to authorize; discovery alone claims nothing.',
          operationId,
          expiresAt,
          summary: `Token #${tokenIdRaw} on ${config.network}: registry owner ${resolution.ownerAccount}, status ${resolution.status ?? 'unknown'}.`,
        };
        agentPrepareStore.set(operationId, { operationId, mode, sessionKey: agentPrepareKey(session), expiresAt, consumed: false, payload });
        json(res, 200, payload);
        return;
      }

      // ── register_new: build the exact CIS-8004 payload ──
      // Body supplies metadata only. Owner/sender/network come from the
      // session + server config; any body-supplied owner or sender is ignored.
      const name = body?.['name'];
      const description = body?.['description'];
      const agentUri = body?.['agentUri'];
      const skillsRaw = body?.['skills'];
      const networkHint = body?.['network'];
      if (
        typeof name !== 'string' || name.trim() === '' || name.length > 200 ||
        typeof description !== 'string' || description.length > 2000 ||
        typeof agentUri !== 'string' || agentUri.length === 0 || agentUri.length > 1024 ||
        !Array.isArray(skillsRaw) || skillsRaw.length === 0 || skillsRaw.length > 50 ||
        skillsRaw.some((sk) => !sk || typeof sk !== 'object' || typeof (sk as Record<string, unknown>)['id'] !== 'string' || typeof (sk as Record<string, unknown>)['name'] !== 'string')
      ) {
        json(res, 400, { ok: false, error: 'invalid_metadata', detail: 'name (1-200 chars), description, agentUri, and skills [{id,name}] are required' });
        return;
      }
      let parsedUri: URL;
      try {
        parsedUri = new URL(agentUri);
      } catch {
        json(res, 400, { ok: false, error: 'invalid_metadata', detail: 'agentUri is not a valid URL' });
        return;
      }
      if (parsedUri.protocol !== 'https:' && parsedUri.protocol !== 'http:') {
        json(res, 400, { ok: false, error: 'invalid_metadata', detail: 'agentUri must be http(s)' });
        return;
      }
      if (networkHint !== undefined && networkHint !== config.network) {
        json(res, 400, { ok: false, error: 'network_mismatch', detail: `server network is ${config.network}` });
        return;
      }
      const networkConst = config.network === MAINNET.caip2 ? MAINNET : config.network === TESTNET.caip2 ? TESTNET : null;
      if (!networkConst) {
        json(res, 400, { ok: false, error: 'network_mismatch', detail: `unsupported network ${config.network}` });
        return;
      }
      if (!deps.buildRegistryCard || !deps.buildRegistryRegister) {
        json(res, 503, { ok: false, error: 'registry_mcp_unavailable', detail: 'registry card/register builders are not wired on this server' });
        return;
      }
      const skills = (skillsRaw as Array<Record<string, unknown>>).map((sk) => ({
        id: String(sk['id']),
        name: String(sk['name']),
        description: typeof sk['description'] === 'string' ? sk['description'] : '',
      }));
      const ownerAccount = session.walletAddress;
      let builtCard: { agent_card_json: string; metadata_hash_hex: string; agent_uri: string };
      let registerPayload: { network: string; contract_address: { index: number; subindex: number }; receive_name: string; parameter_hex: string; suggested_energy: number; sender: string };
      try {
        builtCard = await deps.buildRegistryCard({ name: name.trim(), description, agentUri, ownerAccount, skills });
        registerPayload = await deps.buildRegistryRegister({ sender: ownerAccount, agentUri: builtCard.agent_uri, metadataHashHex: builtCard.metadata_hash_hex });
      } catch (e) {
        json(res, 502, { ok: false, error: 'registry_mcp_unavailable', reason: (e as Error)?.message ?? 'registry builder failed' });
        return;
      }
      // Contract/network assertions: the payload must name THIS network's
      // CIS-8004 contract and entrypoint, from THIS owner. Anything else is
      // a mismatch — never silently retargeted.
      const expectedIndex = Number(networkConst.cis8004.index);
      if (
        registerPayload.contract_address?.index !== expectedIndex ||
        registerPayload.contract_address?.subindex !== 0 ||
        registerPayload.receive_name !== 'CIS-8004.register' ||
        registerPayload.network !== config.network ||
        registerPayload.sender !== ownerAccount
      ) {
        json(res, 502, {
          ok: false,
          error: 'network_mismatch',
          detail: `registry payload does not match ${config.network} CIS-8004.register for the session owner`,
        });
        return;
      }
      const cardBytes = new TextEncoder().encode(builtCard.agent_card_json);
      const metadataHashHex = createHash('sha256').update(cardBytes).digest('hex');
      if (metadataHashHex !== builtCard.metadata_hash_hex.toLowerCase().replace(/^0x/, '')) {
        json(res, 502, { ok: false, error: 'metadata_hash_mismatch', detail: 'built card bytes do not hash to the registry metadata hash' });
        return;
      }
      const operationId = randomBytes(16).toString('hex');
      const expiresAt = Math.floor(Date.now() / 1000) + 600;
      const payload: Record<string, unknown> = {
        ok: true,
        mode: 'register_new',
        stage: 'prepared',
        signed: false,
        broadcast: false,
        network: config.network,
        ownerAccount,
        agentUri: builtCard.agent_uri,
        metadataHashHex,
        cardBytes: builtCard.agent_card_json,
        contract: { index: registerPayload.contract_address.index, subindex: registerPayload.contract_address.subindex, entrypoint: registerPayload.receive_name },
        parameterHex: registerPayload.parameter_hex,
        suggestedEnergy: registerPayload.suggested_energy,
        amountMicroCcd: '0',
        operationId,
        expiresAt,
        authorization: {
          required: true,
          description: 'The owner must sign the CIS-8004 register transaction in the Concordium Browser Wallet. This preparation is UNSIGNED and UNBROADCAST; signing happens only in a later, separately approved step.',
          sender: ownerAccount,
        },
        summary: `Prepared (unsigned) CIS-8004 register for ${config.network}: contract ${registerPayload.contract_address.index}.0 ${registerPayload.receive_name}, energy ${registerPayload.suggested_energy}, metadata ${metadataHashHex.slice(0, 12)}….`,
      };
      agentPrepareStore.set(operationId, { operationId, mode, sessionKey: agentPrepareKey(session), expiresAt, consumed: false, payload });
      json(res, 200, payload);
      return;
    }

    if (method === 'POST' && url === '/api/x402/prepare') {
      if (!checkout) {
        json(res, 503, { ok: false, error: 'checkout_unavailable' });
        return;
      }
      // PR2: preparing a payment is an owner-scoped operation. The body
      // may name the agent/owner/network, but the bearer session must
      // bind exactly that tuple — a caller cannot prepare a payment for
      // another owner's agent, and the sender is always resolved from
      // the selected agent's wallet record server-side (never the body).
      const prepareSession = requireBearerSession(req, res);
      if (!prepareSession) return;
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
      if (ownerWalletAddress !== prepareSession.walletAddress || agentId !== prepareSession.agentId || network !== prepareSession.network) {
        json(res, 403, { ok: false, error: 'owner_mismatch' });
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

/**
 * Read the payment routing out of a live x402 challenge body, or null
 * when the shape is unreadable. A null here is reported as
 * `requirement_unreadable`, never patched up with a configured
 * address: the requirement is the live source of payTo / amount /
 * feePayer, and an unreadable one carries no routing fact at all.
 */
function readPaymentRequirement(challenge: unknown): { payTo: string; amountMicroCcd: string; feePayer: string | null } | null {
  if (!challenge || typeof challenge !== 'object') return null;
  const accepts = (challenge as Record<string, unknown>)['accepts'];
  if (!Array.isArray(accepts) || accepts.length === 0) return null;
  const first = accepts[0];
  if (!first || typeof first !== 'object') return null;
  const entry = first as Record<string, unknown>;
  const payTo = entry['payTo'];
  const amount = entry['amount'];
  if (typeof payTo !== 'string' || payTo.length === 0) return null;
  if (typeof amount !== 'string' || !/^\d+$/.test(amount)) return null;
  const extra = entry['extra'];
  const feePayer = extra && typeof extra === 'object' ? (extra as Record<string, unknown>)['feePayer'] : null;
  return { payTo, amountMicroCcd: amount, feePayer: typeof feePayer === 'string' ? feePayer : null };
}

/** Serialise an owner-authorization record for the wire: no challenge id, no internals. */
function serialiseOwnerAuthorization(r: OwnerAuthorizationRow) {
  return {
    walletAddress: r.walletAddress,
    agentId: r.agentId,
    network: r.network,
    state: r.state,
    authorizedAt: r.authorizedAt,
    expiresAt: r.expiresAt,
    scope: r.scope,
  };
}

/**
 * Serialise a wallet record for the wire: BigInt → decimal string.
 *
 * `deploymentStatus` is the wallet record's own credential-deployment
 * state. `provisioning` is the derived effective state
 * (`deriveProvisioningState` over the wallet record + the active or
 * confirmed attempt): its `accountAddress` is non-null ONLY for
 * `confirmed` or `payment_ready` — a `prepared` attempt's expected
 * address is never presented as an account. When no provisioning
 * store is wired the field is null ("not reported"), never a guess.
 *
 * The stored `balanceMicroCcd` is deliberately NOT serialised: it is
 * a funding observation recorded at funding time, not a chain read,
 * and it goes stale the moment the account moves (the record held
 * 18,131.04716 CCD while the chain read 18,119.091738). Serving it
 * next to a live-looking balance invites exactly the misreading the
 * audit found. A chain read per row on list would only move the
 * staleness by seconds, slow the list, and fail it when the node is
 * down — and the page already renders the absent field honestly as
 * "funding observation not reported". The live balance stays on
 * GET /api/wallet/balance (real `getAccountInfo` read).
 */
function serialiseWallet(w: import('./walletStore.js').WalletRecord, provisioning?: ProvisioningStore, vault?: { has?(walletId: string): boolean }) {
  const provisioningState = provisioning
    ? deriveProvisioningState(
        w,
        provisioning.getActiveAttempt(w.walletId) ?? provisioning.getConfirmedAttempt(w.walletId),
      )
    : null;
  // The six creation stages, evaluated from the record only: a provisioned
  // wallet is never presented as transaction-ready on the strength of the
  // keypair / vault record alone. `vaultKeyPresent` is an attestation from
  // the vault store's presence check (no key material is read); when no
  // vault handle is wired the stage is reported unmet, never assumed.
  const lifecycle: WalletLifecycleEvaluation = evaluateWalletLifecycle({
    signingPublicKeyHex: w.signingPublicKeyHex,
    accountAddress: w.accountAddress,
    status: w.status,
    fundingStatus: w.fundingStatus,
    deploymentStatus: w.deploymentStatus,
    recoveryCredentialStatus: w.recoveryCredentialStatus,
    provisioningState: provisioningState?.state ?? null,
    balanceMicroCcd: null,
    vaultKeyPresent: vault?.has?.(w.walletId) === true,
  });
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
    deploymentStatus: w.deploymentStatus,
    recoveryCredentialStatus: w.recoveryCredentialStatus,
    provisioning: provisioningState,
    lifecycle: { stages: lifecycle.stages, ready: lifecycle.ready, firstUnmet: lifecycle.firstUnmet },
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
