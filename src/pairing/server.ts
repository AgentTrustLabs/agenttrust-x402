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
import { assertSigningDeps, signWithPolicy } from './signingBoundary.js';
import { validateTransactionSigningIntent } from './transactionSigningIntent.js';
import { receiptFromTaskRecord } from '../a2a/commerceReceipt.js';
import { estimateDeploymentFeeMicroCcd } from './agentCredentialDeployment.js';
import { validateCard, postJsonPinned, type PostJsonResult } from '../verify/crossAgent.js';
import { deriveAgentStatus, type AgentStatusView } from './agentStatus.js';
import type { ExternalDiscovery } from '../discovery/externalAgents.js';
import type { ScopedIdentityManager } from './scopedIdentity.js';
import type { RegistryLookupService } from '../a2a/registryLookup.js';
import { deriveProvisioningState, type ProvisioningStore } from './agentProvisioning.js';
import { evaluateWalletLifecycle, type WalletLifecycleEvaluation } from './walletLifecycleStatus.js';
import { createHash, randomBytes } from 'node:crypto';
import { MAINNET, TESTNET } from '../core/types.js';
import type { RuntimeRegistry } from './runtimeRegistry.js';
import type { SkillRegistry } from './skillRegistry.js';
import type { WorkflowEngine } from './workflowEngine.js';
import type { PolicyEngine } from './policyEngine.js';
import { validateWorkflowDefinition } from './workflowEngine.js';
import {
  RUNTIME_PROTOCOL_VERSION, MAX_CAPABILITIES, MAX_CAPABILITY_LENGTH, MAX_DIAGNOSTICS_LENGTH,
  MAX_HEARTBEAT_BODY_BYTES, MAX_REGISTER_BODY_BYTES,
} from './runtimeRegistry.js';
import { CredentialFailureLimiter, WindowedRequestLimiter, mintRuntimeCredential, parseRuntimeBearer, runtimeSecretMatches } from './runtimeAuth.js';
import { createHash as nodeCreateHash, timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto';
import { microCcdToCcd } from '../payments/x402.js';
import { agreedPayToProblem, isSameAccount } from '../core/walletRoles.js';
import type { ExternalPaidTaskRunner } from '../a2a/externalPayment.js';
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
   * Owner account shown by the page (role summary, passport). The
   * wiring layer supplies the registry-resolved owner for the
   * configured agent; when it is absent the value is unresolved
   * (null in /api/config) rather than a static default. It is a
   * display/role value only — authorization always uses the pairing
   * record's wallet address.
   */
  ownerPrimaryAccount?: string;
  /**
   * Provisioning authorizer (delegate / operator) for the configured
   * agent: the registry owner for that agent's token, resolved per
   * token by the launcher from verified agent identity — never a
   * global constant and never a default. It names the same account
   * as the registry owner for the token (and the same account as
   * `ownerPrimaryAccount` for the configured agent). When absent
   * the config reports null and the page leaves the delegate
   * unresolved (fail closed) rather than guessing an authorizer.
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
  /**
   * Live chain parameters (euroPerEnergy / microGTUPerEuro) for the
   * approval-page fee estimate. Optional; when absent or failing, the
   * estimate is null/unavailable — never a hardcoded fallback rate.
   */
  getChainParameters?: () => Promise<unknown>;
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
   * Interoperable identity: agent keys, external pairing, scoped
   * credentials. Optional: when absent, /api/external routes fail closed
   * with 503 external_identity_unavailable.
   */
  identity?: ScopedIdentityManager;
  /** Authoritative CIS-8004 registry lookup (chain-backed in production). */
  registryLookup?: RegistryLookupService;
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
  /**
   * Runtime registry. Optional: when absent, runtime endpoints fail
   * closed with 503 runtime_unavailable and /api/agents reports no runtime
   * evidence. The launcher wires the SQLite-backed registry.
   */
  runtimeRegistry?: RuntimeRegistry;
  /**
   * Enrolment proof for first runtime registration: a shared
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
   * with 503 policy_unavailable. Absent `policy` with `signing` wired
   * refuses startup (`assertSigningDeps`); the signing boundary never
   * proceeds without a valid policy decision. The launcher wires the
   * SQLite-backed engine.
   */
  policy?: PolicyEngine;
  /**
   * Authenticated signing boundary for runtime signing requests. When
   * wired (production: the agent wallet manager), the control plane is the
   * only process that can reach signing keys; a runtime presents its own
   * credential but never sees key material. When absent (or the vault is
   * locked inside the manager), signing fails closed — there is no fallback
   * signer. Only reachable via `signWithPolicy`; no direct call site
   * exists in this file.
   */
  signing?: {
    signDigest(args: {
      walletId: string;
      agentId: string;
      ownerWalletAddress: string;
      network: string;
      digest: Uint8Array;
      transaction: unknown;
      reservationId?: string;
      params: { recipient: string; amountMicroCcd: string; context?: string };
    }): { ok: true; signature: { 0: { 0: string } }; publicKeyHex: string } | { ok: false; reason: string };
  };
  /** Permission manager. Optional; when absent, permission routes fail closed. */
  permissions?: import('./permissions.js').PermissionManager;
  /**
   * Owner-authorization store. Optional; when absent, the owner routes
   * fail closed with `owner_authorization_unavailable`. The production
   * launcher wires `stores.ownerAuthorizations` (same state file as the
   * pairings). Owner authorization is independent from provider pairing:
   * authorizing an owner never creates or edits a pairing.
   */
  ownerAuthorizations?: import('./ownerAuthorization.js').OwnerAuthorizationStore;
  /** Agentic wallet manager. Optional; when absent, wallet routes fail closed. */
  walletManager?: import('./agenticWallet.js').AgenticWalletManager;
  /**
   * External agent discovery (GET /api/discovery/agents). Optional;
   * when absent the route fails closed with `discovery_unavailable`.
   * The launcher wires the registry client; tests inject a fixture.
   */
  externalDiscovery?: ExternalDiscovery;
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
  /**
  /**
   * External-agent paid task runner (POST /api/a2a/external/pay).
   * Optional; when absent the route fails closed with
   * `external_payment_unavailable`. The launcher wires it from the
   * registry + card + pinned transport + the agent payment executor
   * + the facilitator mode probe; tests inject a fixture runner.
   */
  externalPaidTask?: ExternalPaidTaskRunner;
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
      requestHash: string;
      approver: import('./embeddedWalletContext.js').ApprovalApprover;
      origin?: string;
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

/**
 * Rebuild the in-memory session view from the durable pairing store.
 *
 * The durable store is authoritative for pairing state; the in-memory
 * view is a single-wallet mirror of it. Called at startup (the wiring
 * layer) and by GET /api/status when the view is empty, so a restart —
 * or any path that never touched the view — never reports "disconnected"
 * while an ACTIVE pairing exists for the configured agent.
 *
 * A view already paired to the same pairing is left alone (idempotent);
 * a view paired to a different pairing is never overwritten — the most
 * recent pairing action owns the view, and only an explicit unlink or
 * disconnect clears it. Returns false when there is no ACTIVE pairing
 * for (agentId, network) or the view cannot take it (wrong network).
 */
export function restoreSessionFromPairingStore(
  store: PairingStore,
  session: WalletSession,
  agentId: string,
  network: string,
): boolean {
  const pairing = store.findPaired(agentId, network);
  if (!pairing) return false;
  const current = session.snapshot();
  if (current.agentPaired && current.pairingId === pairing.id) return true;
  if (current.agentPaired) return false;
  if (!session.connect(pairing.walletAddress, network).ok) return false;
  session.markOwnershipVerified();
  return session.markAgentPaired(pairing.id, pairing.agentId, pairing.walletAddress);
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


export function createPairingHandler(
  deps: PairingServerDeps,
  opts: PairingHandlerOptions = {},
): (req: IncomingMessage, res: ServerResponse) => void {
  // Fail-closed startup: a signer wired without a valid policy engine or
  // permission store refuses construction — no request can ever reach a
  // policy-less signer.
  assertSigningDeps(deps);
  const api = createApiHandler(deps);
  return (req, res) => {
    if (opts.staticHandler?.(req, res)) return;
    api(req, res).catch(() => {
      // Never leak a stack trace across the boundary.
      if (!res.headersSent) json(res, 500, { ok: false, error: 'internal_error' });
    });
  };
}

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
   * Owner challenges issued by this handler, bound to their intended
   * action. The permission manager holds the challenge itself (message
   * + expiry + single-use consumption), but its stored challenge carries
   * no action field — so this map is what stops a challenge issued for
   * revocation from authorizing a grant (and vice versa). Entries are
   * in-memory only, like every other challenge here: a restart
   * invalidates them fail-closed.
   */
  const ownerChallenges = new Map<string, { action: 'owner_authorize' | 'owner_revoke'; expiresAt: number }>();

  /**
   * Runtime-signed transaction digests, by wallet. A digest is reserved
   * synchronously before policy evaluation so concurrent duplicates sign
   * at most once; the reservation is released when signing does not
   * produce a signature (a locked vault may be retried after unlock) and
   * kept until the transaction expiry once a signature is produced, so
   * the same transaction cannot be signed again through this boundary.
   */
  const runtimeSignedDigests = new Map<string, { expiresAtSec: number; signed: boolean }>();

  /**
   * Per-session admitted-request limiter for the external-agent write
   * endpoints. Instantiated once per handler so the window is shared
   * across requests. Counts every request admitted past the session
   * check, including ones that later fail body validation.
   */
  const externalRequestLimiter = new WindowedRequestLimiter();

  /**
   * Approval-mint volume limiters for POST /api/agent-wallet/request.
   * Minting is unauthenticated, so attempts are counted in two buckets
   * (see the route for the key design): per socket peer + pairing, and
   * per pairing across all peers. Ten attempts a minute from one peer
   * is far above a human approval pace; thirty a minute into one
   * pairing bounds total validation work per context even when sources
   * rotate. Instantiated once per handler so windows are shared.
   */
  const approvalMintPeerLimiter = new WindowedRequestLimiter(10, 60_000);
  const approvalMintPairingLimiter = new WindowedRequestLimiter(30, 60_000);

  /**
   * Runtime credential failure limiter (enrolment, heartbeat, signing).
   * Instantiated once per handler so failures accumulate across
   * requests; a per-request instance would start empty every time and
   * could never throttle a guessing loop.
   */
  const runtimeLimiter = new CredentialFailureLimiter();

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

  /**
   * A checkout belongs to one agent on one network. Only a live session
   * bound to that agent and network, held by the wallet owner or by the
   * pairing signer for that agent, may read or mutate it — knowledge of
   * the checkout id alone is never authority.
   */
  function checkoutSessionAllowed(
    session: SessionRecord,
    view: { agentId: string; ownerWalletAddress: string; network: string },
  ): boolean {
    if (session.agentId !== view.agentId || session.network !== view.network) return false;
    if (session.walletAddress === view.ownerWalletAddress) return true;
    const pairing = store.findPaired(view.agentId, view.network);
    return pairing !== undefined
      && pairing.id === session.pairingId
      && pairing.walletAddress === session.walletAddress;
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
      // Explicit agent, always: a missing or malformed agentId is a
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
      const session = requireBearerSession(req, res);
      if (!session) return;
      if (externalRequestLimiter.isLimited(`external-proxy:${session.id}`)) {
        json(res, 429, { ok: false, error: 'rate_limited' });
        return;
      }
      externalRequestLimiter.record(`external-proxy:${session.id}`);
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
      const post = deps.postExternalMessage ?? ((e: string, t: string) => postJsonPinned(e, t, {}));
      let upstream: PostJsonResult;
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
      const session = requireBearerSession(req, res);
      if (!session) return;
      // The runner pays from the configured default agent's Agent
      // Wallet, so only a session bound to that agent may trigger it.
      // A live session for another agent is refused before any
      // external contact or signing.
      if (session.agentId !== config.defaultAgentId) {
        json(res, 403, { ok: false, error: 'agent_mismatch' });
        return;
      }
      if (externalRequestLimiter.isLimited(`external-pay:${session.id}`)) {
        json(res, 429, { ok: false, error: 'rate_limited' });
        return;
      }
      externalRequestLimiter.record(`external-pay:${session.id}`);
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
      // The durable store is authoritative: rebuild an empty view from it
      // before answering, so a restart never reports "disconnected" while
      // an ACTIVE pairing exists for the configured agent.
      if (!session.snapshot().agentPaired) {
        restoreSessionFromPairingStore(store, session, config.defaultAgentId, config.network);
      }
      // The in-memory view forgets grants on restart: a durable
      // permission still exists in the store, so report it from the
      // store instead of the empty view. A permission is keyed by the
      // provisioning authorizer, not by the pairing signer, so the
      // lookup is by (agent, network) over the durable rows — any live
      // (enabled, not revoked) grant for this agent counts.
      const snap = session.snapshot();
      let permissionGranted = snap.permissionGranted;
      if (!permissionGranted && snap.agentPaired && snap.agentId !== null && deps.permissions) {
        permissionGranted = deps.permissions.listPermissions().some(
          (p) => p.agentId === snap.agentId && p.network === config.network && p.enabled && !p.revoked,
        );
      }
      json(res, 200, { ok: true, session: { ...snap, permissionGranted } });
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
      // Ownership is now proven for this address: reflect it in the
      // session view unless a pairing is already recorded — a verified
      // pairing must never be dropped by a later verification.
      if (!session.snapshot().agentPaired) {
        if (session.connect(walletAddress, config.network).ok) session.markOwnershipVerified();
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
      // A successful pairing is verified ownership bound to a trusted
      // agent: the session view must reflect it, or /api/status reports
      // a pairing that exists as "disconnected". The pairing itself has
      // already succeeded — a view failure here is logged, never fatal.
      if (session.connect(result.pairing.walletAddress, config.network).ok) {
        session.markOwnershipVerified();
        if (!session.markAgentPaired(result.pairing.id, agentId, result.pairing.walletAddress)) {
          console.error(`session view population failed for pairing ${result.pairing.id}`);
        }
      } else {
        console.error(`session view population failed for pairing ${result.pairing.id}`);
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

    // ── Owner authorization routes ─────────────────────────────
    // Separate from provider pairing: these record which primary account
    // may manage provisioning + permissions for an agent. Authorizing an
    // owner never creates or edits a pairing; unlinking a pairing never
    // revokes owner authorization. Every grant and revocation needs a
    // fresh signed owner challenge (challenge → authorize / revoke), the
    // signature is verified against the node account, and the challenge
    // is single-use. The store enforces the 90-day grant TTL and the
    // configured primary-account allowlist (when the wiring layer passes
    // one); an expired grant authorizes nothing until re-authorized.
    const ownerAuthz = deps.ownerAuthorizations;
    const perms = deps.permissions;

    if (method === 'GET' && url === '/api/owner/authorization') {
      if (!ownerAuthz) {
        json(res, 503, { ok: false, error: 'owner_authorization_unavailable' });
        return;
      }
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const walletAddress = q.get('walletAddress');
      const agentId = q.get('agentId');
      if (!validAddress(walletAddress) || !agentId || agentId.length > 64) {
        json(res, 400, { ok: false, error: 'walletAddress and agentId query params required' });
        return;
      }
      const active = ownerAuthz.getActive(walletAddress, agentId, config.network);
      const expired = active === null ? ownerAuthz.getExpired(walletAddress, agentId, config.network) : null;
      const revoked = active === null && expired === null ? ownerAuthz.getRevoked(walletAddress, agentId, config.network) : null;
      const superseded = active === null && expired === null && revoked === null
        ? ownerAuthz.getSuperseded(walletAddress, agentId, config.network)
        : null;
      const row = active ?? expired ?? revoked ?? superseded;
      json(res, 200, {
        ok: true,
        authorized: active !== null,
        walletAddress,
        agentId,
        network: config.network,
        state: active ? 'active' : expired ? 'expired' : revoked ? 'revoked' : superseded ? 'superseded' : 'none',
        authorizedAt: row?.authorizedAt ?? null,
        expiresAt: row?.expiresAt ?? null,
        scope: row?.scope ?? null,
        expired: expired !== null,
        revoked: revoked !== null,
        revokedAt: row?.revokedAt ?? null,
        superseded: superseded !== null,
        supersededAt: superseded?.supersededAt ?? null,
        supersededBy: superseded?.supersededBy ?? null,
      });
      return;
    }

    if (method === 'POST' && url === '/api/owner/challenge') {
      if (!ownerAuthz) {
        json(res, 503, { ok: false, error: 'owner_authorization_unavailable' });
        return;
      }
      if (!perms) {
        json(res, 503, { ok: false, error: 'permission_store_unavailable' });
        return;
      }
      const body = await readJson(req);
      const ownerWalletAddress = body?.['ownerWalletAddress'];
      const agentId = body?.['agentId'];
      const action = body?.['action'];
      if (
        !validAddress(ownerWalletAddress) || typeof agentId !== 'string' || agentId.length < 1 || agentId.length > 64 ||
        (action !== 'authorize' && action !== 'revoke')
      ) {
        json(res, 400, { ok: false, error: 'invalid ownerWalletAddress, agentId, or action' });
        return;
      }
      const ownerAction = action === 'revoke' ? 'owner_revoke' as const : 'owner_authorize' as const;
      const c = perms.issueChallenge({ walletAddress: ownerWalletAddress, agentId, network: config.network, action: ownerAction });
      ownerChallenges.set(c.id, { action: ownerAction, expiresAt: c.expiresAt });
      json(res, 200, { ok: true, challengeId: c.id, message: c.message, network: c.network, expiresAt: c.expiresAt });
      return;
    }

    if (method === 'POST' && (url === '/api/owner/authorize' || url === '/api/owner/revoke')) {
      if (!ownerAuthz) {
        json(res, 503, { ok: false, error: 'owner_authorization_unavailable' });
        return;
      }
      if (!perms) {
        json(res, 503, { ok: false, error: 'permission_store_unavailable' });
        return;
      }
      const body = await readJson(req);
      const ownerWalletAddress = body?.['ownerWalletAddress'];
      const agentId = body?.['agentId'];
      const challengeId = body?.['challengeId'];
      if (!validAddress(ownerWalletAddress) || typeof agentId !== 'string' || agentId.length < 1 || agentId.length > 64 || !validId(challengeId)) {
        json(res, 400, { ok: false, error: 'invalid ownerWalletAddress, agentId, or challengeId' });
        return;
      }
      const expectedAction = url === '/api/owner/revoke' ? 'owner_revoke' : 'owner_authorize';
      const bound = ownerChallenges.get(challengeId);
      if (!bound || bound.action !== expectedAction) {
        json(res, 422, { ok: false, error: 'challenge_action_mismatch' });
        return;
      }
      const challenge = perms.getChallenge(challengeId);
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
      ownerChallenges.delete(challengeId);
      if (url === '/api/owner/authorize') {
        // No displacement: a live grant for another wallet still blocks
        // a new grant (`owner_already_authorized`). A superseded grant
        // does not block — after the owner record is re-keyed the old
        // grant reads `superseded`, so the new owner records here.
        const result = ownerAuthz.authorize({
          walletAddress: ownerWalletAddress,
          agentId,
          network: config.network,
          challengeId,
        });
        if (!result.ok) {
          json(res, 422, { ok: false, error: result.reason });
          return;
        }
        json(res, 200, { ok: true, authorization: serialiseOwnerAuthorization(result.record), idempotent: result.idempotent });
        return;
      }
      const revoked = ownerAuthz.revoke(ownerWalletAddress, agentId, config.network);
      // Report the grant's resulting state: a superseded row is not
      // revoked by this call and must read as superseded, never active.
      const state = revoked.changed
        ? 'revoked'
        : ownerAuthz.getSuperseded(ownerWalletAddress, agentId, config.network) !== null
          ? 'superseded'
          : ownerAuthz.getRevoked(ownerWalletAddress, agentId, config.network) !== null
            ? 'revoked'
            : 'none';
      json(res, 200, { ok: true, revoked: revoked.changed, state });
      return;
    }

    // ── Permission routes ──────────────────────────────────────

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
    //   verified HTTP Origin header, and it grants nothing by itself.
    // - Minting a request is unauthenticated, but deciding one is not:
    //   the decision route requires a live owner session (the pairing
    //   bearer credential) bound to the same agent, network, and
    //   pairing, plus the single-use token and the canonical request
    //   hash minted with the request. A loopback caller that mints its
    //   own request holds the token and hash but no owner session, so
    //   it cannot approve its own request; loopback reachability is
    //   not identity. The approver identity recorded in the audit
    //   trail comes only from the verified session record.
    // - The pending request is immutable, each nonce is accepted once,
    //   the token is claimed atomically and consumed before signing,
    //   and the signer runs its own permission gates.
    // - Mint volume is bounded because minting is unauthenticated.
    //   Attempts count in two buckets keyed only on server-side facts:
    //   the socket peer address (never a forwarded-for header, which a
    //   caller can forge and no trusted-proxy configuration vouches
    //   for) combined with the pairing the resolved context is bound
    //   to, and that pairing alone across all peers. The body session
    //   id only selects which context to resolve; the bucket identity
    //   is the context's own binding, and a session id that resolves
    //   to no paired context creates no limiter state at all. There is
    //   deliberately no peer-only bucket: behind a loopback reverse
    //   proxy every caller shares one peer address, so a peer-only cap
    //   would let one flooder lock minting for every pairing, while
    //   the per-pairing buckets confine the damage to the targeted
    //   pairing and bound the work each context can be made to do.
    //   The context additionally hard-caps its pending requests and
    //   retained nonces. A targeted flood can still spend one
    //   pairing's mint budget for a window — unauthenticated minting
    //   cannot distinguish the flooder from the legitimate requester —
    //   but already-pending requests stay decidable and no other
    //   pairing is affected.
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
      // Volume accounting before validation, so refused attempts (bad
      // origin, invalid transaction) count too: they cost the same
      // validation work a flood would spend. Keys are the socket peer
      // and the context's server-bound pairing, never body claims.
      const peer = String(req.socket.remoteAddress ?? 'unknown')
        .toLowerCase()
        .replace(/^::ffff:/, '');
      const peerPairingKey = `approval-mint:${peer}:${context.sessionId}`;
      const pairingKey = `approval-mint-pairing:${context.sessionId}`;
      if (
        approvalMintPeerLimiter.isLimited(peerPairingKey) ||
        approvalMintPairingLimiter.isLimited(pairingKey)
      ) {
        const retryAfterMs = Math.max(
          1000,
          approvalMintPeerLimiter.retryAfterMs(peerPairingKey),
          approvalMintPairingLimiter.retryAfterMs(pairingKey),
        );
        res.setHeader('retry-after', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
        json(res, 429, { ok: false, error: 'rate_limited', retryAfterMs });
        return;
      }
      approvalMintPeerLimiter.record(peerPairingKey);
      approvalMintPairingLimiter.record(pairingKey);
      const result = context.handleRequest({ origin, requestId, sessionId, nonce, txJson });
      if (!result.ok) {
        if (result.reason === 'approval_capacity_exceeded') {
          json(res, 429, { ok: false, error: 'approval_capacity_exceeded' });
          return;
        }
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
      // Authenticated human approval: a live owner session is required
      // before the body is even read. The approver identity is taken
      // only from the verified session record — never from the origin,
      // the deterministic pairing id, or any body claim.
      const approverSession = requireBearerSession(req, res);
      if (!approverSession) return;
      const body = await readJson(req);
      const approvalToken = body?.['approvalToken'];
      const requestHash = body?.['requestHash'];
      const decision = body?.['decision'];
      const origin = body?.['origin'];
      if (
        typeof approvalToken !== 'string' || typeof requestHash !== 'string' ||
        (decision !== 'approve' && decision !== 'reject') ||
        (origin !== undefined && typeof origin !== 'string')
      ) {
        json(res, 400, { ok: false, error: 'invalid approvalToken, requestHash, decision, or origin' });
        return;
      }
      const approver = {
        walletAddress: approverSession.walletAddress,
        agentId: approverSession.agentId,
        network: approverSession.network,
        pairingId: approverSession.pairingId,
        sessionId: approverSession.id,
      };
      // The token names its own context: a per-session registry searches
      // its cached contexts; a single pre-built context decides directly.
      // No context at all fails closed.
      const aw = deps.agentWallet;
      const decideArgs = {
        approvalToken,
        decision: decision as 'approve' | 'reject',
        requestHash,
        approver,
        ...(typeof origin === 'string' ? { origin } : {}),
      };
      const result = aw?.decideApproval
        ? await aw.decideApproval(decideArgs)
        : aw?.context
          ? await aw.context.decideApproval(decideArgs)
          : null;
      if (!result) {
        json(res, 503, { ok: false, error: 'agent_wallet_unavailable' });
        return;
      }
      if (!result.ok) {
        if (result.reason === 'approver_mismatch' || result.reason === 'origin_mismatch') {
          json(res, 403, { ok: false, error: result.reason, reason: result.reason });
          return;
        }
        // Policy refusals from the embedded-wallet context carry the
        // signing error taxonomy, not the route's generic 422.
        if (result.reason === 'policy_denied') {
          json(res, 403, { ok: false, error: 'policy_denied', reason: result.reason });
          return;
        }
        if (result.reason === 'policy_unavailable' || result.reason === 'approval_required') {
          json(res, 503, { ok: false, error: result.reason === 'approval_required' ? 'approval_required' : 'policy_unavailable', reason: result.reason });
          return;
        }
        json(res, 422, { ok: false, error: result.reason });
        return;
      }
      // Durable, secret-free audit: verified approver, request hash,
      // decision, and target. No token, no session secret.
      deps.sessions?.recordEvent(
        approverSession,
        'agent_wallet_decision',
        `decision=${result.approval.decision} approved=${result.approval.approved} requestHash=${result.approval.requestHash} recipient=${result.approval.recipient} amountMicroCcd=${result.approval.amountMicroCcd}`,
      );
      json(res, 200, { ok: true, response: result.response, approval: result.approval });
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
    // Runtime registry (declared early: /api/activity/recent below also
    // reads it). Absent = no runtime evidence anywhere (fail closed).
    const runtimeRegistry = deps.runtimeRegistry;

    // Owner scoping: every wallet / activity read below requires a live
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

    // ── Unified agent registry ───────────────────────────────
    // One owner-scoped view of the session owner's agents:
    //   identity  pairing-store agent ids for this owner (a durable record,
    //             never a browser-supplied id)
    //   registry  resolveAgentOwner (CIS-8004 agent_of) when wired
    //   verify    verifyAgentIdentity (registry record + card + hash)
    //   wallet    agent_wallets for THIS owner (owner+agent keyed, never a
    //             singleton)
    //   funding   wallet record's authoritative fundingStatus
    // Status channels stay separate (see agentStatus.ts); runtime is never
    // claimed. Public registry discovery is a different surface
    // (/api/discovery/*, /api/services) and never appears here.
    // Server-derived runtime status for one agent from persisted evidence.
    // UNKNOWN when nothing registered, never ONLINE without a lease.
    const agentRuntimeStatusFor = (agentId: string): 'ONLINE' | 'OFFLINE' | 'DEGRADED' | 'UNKNOWN' | 'REVOKED' =>
      deps.runtimeRegistry ? deps.runtimeRegistry.agentRuntimeStatus(agentId).status : 'UNKNOWN';
    const AGENT_ID_MAX = 64;
    const agentAggregation = async (agentIdHint: string | null, res: ServerResponse): Promise<void> => {
      const session = requireBearerSession(req, res);
      if (!session) return;
      if (!wallets) {
        json(res, 503, { ok: false, error: 'wallet_store_unavailable' });
        return;
      }
      if (agentIdHint !== null && agentIdHint !== '' && !/^\d+$/.test(agentIdHint)) {
        json(res, 400, { ok: false, error: 'invalid_agentId' });
        return;
      }
      const ownerWalletAddress = session.walletAddress;
      const ownerWallets = wallets.listByOwner(ownerWalletAddress);
      const pairedAgentIds = store
        .listPairings()
        .filter((p) => p.walletAddress === ownerWalletAddress && p.state === 'paired')
        .map((p) => String(p.agentId));
      const agentIds = [...new Set([...ownerWallets.map((w) => String(w.agentId)), ...pairedAgentIds])].sort();
      // The session agent is the selected one when no explicit hint is given:
      // it is the agent the bearer was issued for, not a configured default.
      const selected = agentIdHint !== null && agentIdHint !== '' ? agentIdHint : session.agentId;
      if (agentIdHint !== null && agentIdHint !== '' && !agentIds.includes(agentIdHint)) {
        // Unknown or another owner's agent: same answer for both, so the
        // route never confirms another owner's agent exists.
        json(res, 404, { ok: false, error: 'agent_not_found' });
        return;
      }
      const agents: Array<{ agentId: string; walletId: string | null; selected: boolean; identity: { source: string }; status: AgentStatusView }> = [];
      for (const agentId of agentIds) {
        const wallet = ownerWallets.find((w) => String(w.agentId) === agentId) ?? null;
        let registry: { status: string | null } | null = null;
        if (deps.resolveAgentOwner) {
          try {
            const r = await deps.resolveAgentOwner(agentId, config.network);
            if (r.ok) registry = { status: r.status };
          } catch {
            registry = null; // unreadable registry is 'unknown', never a guess
          }
        }
        let verification: { trusted: boolean; verdict?: 'TRUSTED' | 'REJECTED' | 'INCONCLUSIVE'; reason?: string } | null = null;
        try {
          const v = await deps.verifyAgentIdentity(agentId, config.network);
          verification = { trusted: v.trusted, ...(v.verdict !== undefined ? { verdict: v.verdict } : {}), ...(v.reason !== undefined ? { reason: v.reason } : {}) };
        } catch {
          verification = null; // failed verification attempt is 'unknown'
        }
        const derived = deriveAgentStatus({
          registry,
          verification,
          wallet: wallet ? { status: wallet.status, fundingStatus: wallet.fundingStatus } : null,
          ...(runtimeRegistry
            ? {
                runtime: registry !== null && (registry.status ?? '').toLowerCase() === 'revoked'
                  ? ('REVOKED' as const)
                  : agentRuntimeStatusFor(agentId),
              }
            : {}),
        });
        if (runtimeRegistry) {
          const rt = runtimeRegistry.agentRuntimeStatus(agentId);
          derived.runtimeInstances = rt.instances;
          derived.lastHeartbeatAt = rt.lastHeartbeatAt;
        }
        agents.push({
          agentId,
          walletId: wallet ? wallet.walletId : null,
          selected: agentId === selected,
          identity: { source: 'pairing store (agent id) + agent_wallets (owner keyed) + CIS-8004 agent_of' },
          status: derived,
        });
      }
      json(res, 200, {
        ok: true,
        network: config.network,
        ownerWalletAddress,
        selectedAgentId: selected,
        agents,
        sources: {
          identity: 'pairing store + agent_wallets + CIS-8004 agent_of',
          session: 'bearer session (owner = session.walletAddress, agent = session.agentId)',
          funding: 'agent_wallets funding_status (authoritative record flag)',
          runtime: 'none in this release (no heartbeat)',
        },
      });
    };

    if (method === 'GET' && url === '/api/agents') {
      const hint = new URL(req.url ?? '/', 'http://x').searchParams.get('agentId');
      await agentAggregation(hint, res);
      return;
    }

    // Owner-scoped recent activity across the sources that can be attributed
    // to this owner: permission/payment log (PermissionManager.activity),
    // wallet events (agent_wallets), and pairing audit events. Each row keeps
    // its source id; the same (kind, at, agentId, detail) from two sources is
    // collapsed once. Payment lifecycle rows are labelled by state: reserved
    // or prepared is NOT settled.
    if (method === 'GET' && url === '/api/activity/recent') {
      const session = requireBearerSession(req, res);
      if (!session) return;
      if (!perms) {
        json(res, 503, { ok: false, error: 'permission_store_unavailable' });
        return;
      }
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const ownerHint = q.get('wallet');
      if (ownerHint !== null && ownerHint !== '' && ownerHint !== session.walletAddress) {
        json(res, 403, { ok: false, error: 'owner_mismatch' });
        return;
      }
      const agentHint = q.get('agentId');
      if (agentHint !== null && agentHint !== '' && agentHint !== session.agentId) {
        json(res, 403, { ok: false, error: 'agent_mismatch' });
        return;
      }
      const limitRaw = Number(q.get('limit') ?? '50');
      const limit = Number.isSafeInteger(limitRaw) && limitRaw > 0 && limitRaw <= 200 ? limitRaw : 50;
      const owner = session.walletAddress;
      const rows: Array<{ at: number; category: string; kind: string; agentId: string; source: string; sourceId: string; detail: string; settled: boolean | null }> = [];
      // 1. Permission/payment activity log (already owner-filterable).
      const PAYMENT_KINDS = new Set(['payment_reserved', 'payment_released', 'payment_retained', 'payment_finalized', 'payment_reconciled', 'reservation_expired', 'payment_denied']);
      for (const e of perms.activity(200)) {
        if (e.walletAddress !== owner) continue;
        const payment = PAYMENT_KINDS.has(e.kind);
        rows.push({
          at: e.at,
          category: payment ? 'payment' : e.kind.startsWith('approval_') ? 'approval' : 'administrative',
          kind: e.kind,
          agentId: String(e.agentId),
          source: 'permission-log',
          sourceId: `${e.kind}:${e.at}:${e.agentId}:${e.detail}`,
          detail: e.detail,
          // Only an explicit finalization is settled; reserved/prepared is not.
          settled: payment ? e.kind === 'payment_finalized' : null,
        });
      }
      // 2. Wallet events for this owner's wallets.
      if (wallets) {
        for (const w of wallets.listByOwner(owner)) {
          for (const ev of wallets.events(w.walletId, 100)) {
            if (ev.ownerWalletAddress !== owner) continue;
            rows.push({
              at: ev.at,
              category: 'wallet',
              kind: ev.event,
              agentId: String(ev.agentId),
              source: 'wallet-events',
              sourceId: `${ev.walletId}:${ev.event}:${ev.at}`,
              detail: ev.detail,
              settled: null,
            });
          }
        }
      }
      // 3. Pairing audit events for this owner.
      for (const p of store.listPairings()) {
        if (p.walletAddress !== owner) continue;
        for (const ev of store.audit().filter((a) => a.pairingId === p.id)) {
          rows.push({
            at: Math.floor(ev.at / 1000),
            category: 'administrative',
            kind: `pairing_${ev.action}`,
            agentId: String(p.agentId),
            source: 'pairing-audit',
            sourceId: `pairing:${ev.pairingId}:${ev.action}:${ev.at}`,
            detail: `pairing ${ev.action}`,
            settled: null,
          });
        }
      }
      // 4. Runtime lifecycle events for this owner.
      if (runtimeRegistry) {
        for (const ev of runtimeRegistry.eventsForOwner(owner, 100)) {
          rows.push({
            at: ev.at,
            category: 'runtime',
            kind: `runtime_${ev.action}`,
            agentId: String(ev.agentId),
            source: 'runtime-registry',
            sourceId: `rt:${ev.runtimeId}:${ev.action}:${ev.at}`,
            detail: ev.detail,
            settled: null,
          });
        }
      }
      // Deduplicate: the same logical event seen through two sources.
      const seen = new Set<string>();
      const deduped = rows
        .sort((a, b) => b.at - a.at)
        .filter((r) => {
          const k = `${r.kind}|${r.at}|${r.agentId}|${r.detail}`;
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        })
        .slice(0, limit);
      json(res, 200, {
        ok: true,
        network: config.network,
        ownerWalletAddress: owner,
        events: deduped,
        sources: ['permission-log', 'wallet-events', 'pairing-audit'],
        limitations: [
          'permission-log rows are the in-process activity journal; older rows are not replayed from a separate table',
          'payment rows: only payment_finalized is settled; reserved/prepared/released rows are not settlement',
        ],
      });
      return;
    }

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
        // The challenge names the one action it can authorize. A
        // signature over a provisioning challenge must never pause,
        // resume, or revoke a wallet, and vice versa.
        const requestedAction = body?.['action'] ?? 'provision';
        if (!['provision', 'pause', 'resume', 'revoke'].includes(requestedAction as string)) {
          json(res, 400, { ok: false, error: 'invalid action' });
          return;
        }
        const c = createWalletChallenge({ ownerWalletAddress, agentId, network: config.network, action: requestedAction as string });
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
      if (challenge.action !== 'provision' || challenge.ownerWalletAddress !== ownerWalletAddress || challenge.agentId !== agentId) {
        json(res, 403, { ok: false, error: 'challenge_action_mismatch' });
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
      if (!['pause', 'resume', 'revoke'].includes(action)) {
        json(res, 400, { ok: false, error: 'unknown action' });
        return;
      }
      const challenge = challengeCache.get(challengeId);
      if (!challenge) {
        json(res, 404, { ok: false, error: 'unknown challenge' });
        return;
      }
      // The signed challenge must name this exact action, owner, and
      // agent. A challenge issued for any other purpose authorizes
      // nothing here, however valid its signature is.
      if (challenge.action !== action || challenge.ownerWalletAddress !== ownerWalletAddress || challenge.agentId !== w.agentId || challenge.network !== config.network) {
        json(res, 403, { ok: false, error: 'challenge_action_mismatch' });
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
      // Running the agent payment pipeline is an owner-scoped action:
      // a live session bound to the exact (owner, agent, network) tuple
      // is required. Naming the tuple in the body is not authority.
      const accessSession = requireBearerSession(req, res);
      if (!accessSession) return;
      const body = await readJson(req);
      const agentId = body?.['agentId'];
      const ownerWalletAddress = body?.['ownerWalletAddress'];
      const network = body?.['network'];
      if (typeof agentId !== 'string' || !validAddress(ownerWalletAddress) || typeof network !== 'string') {
        json(res, 400, { ok: false, error: 'invalid agentId, ownerWalletAddress, or network' });
        return;
      }
      if (ownerWalletAddress !== accessSession.walletAddress || agentId !== accessSession.agentId || network !== accessSession.network) {
        json(res, 403, { ok: false, error: 'owner_mismatch' });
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

    // ── External agents: signed cards, pairing, scoped credentials ─────────
    if (url.startsWith('/api/external')) {
      if (!deps.identity) {
        json(res, 503, { ok: false, error: 'external_identity_unavailable' });
        return;
      }
      const session = requireBearerSession(req, res);
      if (!session) return;
      const owner = session.walletAddress;
      const identity = deps.identity;
      const mine = session.agentId;

      if (method === 'POST' && url === '/api/external/verify-card') {
        const body = await readJson(req);
        if (!body || typeof body !== 'object') { json(res, 400, { ok: false, error: 'invalid_body' }); return; }
        const cardUrl = body['cardUrl'];
        const agentId = body['agentId'];
        if (typeof cardUrl !== 'string' || cardUrl === '' || cardUrl.length > 2048 || typeof agentId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(agentId)) {
          json(res, 400, { ok: false, error: 'invalid_request' });
          return;
        }
        const { verifyExternalAgentCard } = await import('../a2a/identityVerification.js');
        const result = await verifyExternalAgentCard({
          cardUrl, expectedAgentId: agentId, network: config.network,
          resolveKey: (kid, id) => { const r = identity.resolveKey(id, kid); return r.ok ? { ok: true, publicKey: r.publicKey, revoked: r.revoked } : { ok: false, reason: r.reason }; },
          // Registry status comes from the authoritative lookup when the
          // launcher wired one; a failed lookup is UNKNOWN, never active.
          // Without it, only the locally managed agent can be corroborated.
          ...(deps.registryLookup
            ? { registryLookupAsync: async (id: string) => {
                const found = await deps.registryLookup!.lookup(id);
                return {
                  status: found.status === 'active' ? 'active' : found.status === 'revoked' ? 'revoked' : found.status === 'not_found' ? 'unregistered' : 'unknown',
                  ownerAccount: found.ownerAccount,
                  agentUri: found.record?.agent_uri ?? null,
                  metadataHashHex: found.record?.metadata_hash_hex ?? null,
                  source: found.source, fetchedAt: found.fetchedAt, stale: found.stale,
                };
              } }
            : { registryLookup: (id: string) => (id === mine ? { status: 'active' as const, ownerAccount: owner, source: 'local wallet record (not chain)' } : { status: 'unregistered' as const, ownerAccount: null, source: 'no registry lookup wired' }) }),
        });
        json(res, 200, { ok: true, verification: result });
        return;
      }

      if (method === 'POST' && url === '/api/external/keys') {
        const body = await readJson(req);
        if (!body || typeof body !== 'object') { json(res, 400, { ok: false, error: 'invalid_body' }); return; }
        const kid = body['kid'];
        const publicKeyPem = body['publicKeyPem'];
        if (typeof kid !== 'string' || typeof publicKeyPem !== 'string' || publicKeyPem.length > 4096) {
          json(res, 400, { ok: false, error: 'invalid_request' });
          return;
        }
        const out = identity.registerKey({ agentId: mine, kid, publicKeyPem });
        json(res, out.ok ? 200 : 400, out.ok ? { ok: true, kid } : { ok: false, error: out.reason });
        return;
      }

      if (method === 'GET' && url === '/api/external/keys') {
        const keys = identity.listKeys(mine).map((k) => ({ kid: k.kid, status: k.status, createdAt: k.createdAt, revokedAt: k.revokedAt }));
        json(res, 200, { ok: true, agentId: mine, keys });
        return;
      }

      if (method === 'POST' && url === '/api/external/pairing/initiate') {
        const body = await readJson(req);
        if (!body || typeof body !== 'object') { json(res, 400, { ok: false, error: 'invalid_body' }); return; }
        const recipientId = body['recipientId'];
        if (typeof recipientId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(recipientId)) {
          json(res, 400, { ok: false, error: 'invalid_recipient' });
          return;
        }
        const out = identity.initiatePairing({ initiatorId: mine, recipientId, network: config.network });
        json(res, out.ok ? 200 : 400, out);
        return;
      }

      if (method === 'POST' && url === '/api/external/pairing/complete') {
        const body = await readJson(req);
        if (!body || typeof body !== 'object') { json(res, 400, { ok: false, error: 'invalid_body' }); return; }
        const fields: Record<string, string> = {};
        for (const key of ['challengeId', 'recipientId', 'kidInitiator', 'kidRecipient', 'initiatorSignature', 'recipientSignature', 'nonce']) {
          const v = body[key];
          if (typeof v !== 'string' || v === '' || v.length > 4096) { json(res, 400, { ok: false, error: 'invalid_' + key }); return; }
          fields[key] = v;
        }
        const out = identity.completePairing(fields['challengeId']!, {
          initiatorId: mine, recipientId: fields['recipientId']!,
          network: config.network,
          kidInitiator: fields['kidInitiator']!, kidRecipient: fields['kidRecipient']!,
          initiatorSignature: fields['initiatorSignature']!, recipientSignature: fields['recipientSignature']!,
          nonce: fields['nonce']!,
        });
        json(res, out.ok ? 200 : 400, { ...out });
        return;
      }

      if (method === 'GET' && url === '/api/external/pairings') {
        const pairings = identity.listPairingsFor(mine).map((p) => ({
          pairingId: p.pairingId, initiatorId: p.initiatorId, recipientId: p.recipientId,
          network: p.network, status: p.status, createdAt: p.createdAt, revokedAt: p.revokedAt,
        }));
        json(res, 200, { ok: true, agentId: mine, pairings });
        return;
      }

      const credRevoke = url.match(/^\/api\/external\/credentials\/([a-zA-Z0-9_]+)\/revoke$/);
      if (credRevoke && method === 'POST') {
        const credentialId = credRevoke[1]!;
        const owned = identity.listPairingsFor(mine).some((p) => identity.listCredentials(p.pairingId).some((c) => c.credentialId === credentialId));
        if (!owned) { json(res, 404, { ok: false, error: 'credential_not_found' }); return; }
        const okRevoked = identity.revokeCredential(credentialId);
        json(res, okRevoked ? 200 : 400, okRevoked ? { ok: true, credentialId, revoked: true } : { ok: false, error: 'credential_not_found' });
        return;
      }
      const pairMatch = url.match(/^\/api\/external\/pairings\/([a-zA-Z0-9_]+)(?:\/(unpair|credentials))?$/);
      if (pairMatch) {
        const pairingId = pairMatch[1]!;
        const action = pairMatch[2];
        const pairing = identity.listPairingsFor(mine).find((p) => p.pairingId === pairingId);
        if (!pairing) { json(res, 404, { ok: false, error: 'pairing_not_found' }); return; }
        if (method === 'POST' && action === 'unpair') {
          const out = identity.unpair(pairingId);
          json(res, out.ok ? 200 : 400, out);
          return;
        }
        if (method === 'GET' && action === 'credentials') {
          const credentials = identity.listCredentials(pairingId).map((c) => ({
            credentialId: c.credentialId, audienceId: c.audienceId, actions: c.actions, resources: c.resources,
            status: c.status, uses: c.uses, maxUses: c.maxUses, expiresAt: c.expiresAt,
          }));
          json(res, 200, { ok: true, credentials });
          return;
        }
        if (method === 'POST' && action === 'credentials') {
          const body = await readJson(req);
          if (!body || typeof body !== 'object') { json(res, 400, { ok: false, error: 'invalid_body' }); return; }
          const audienceId = body['audienceId'];
          const actions = body['actions'];
          const resources = body['resources'];
          if (typeof audienceId !== 'string' || !Array.isArray(actions) || !Array.isArray(resources)) {
            json(res, 400, { ok: false, error: 'invalid_request' });
            return;
          }
          const out = identity.issueCredential({
            pairingId, issuerId: mine, subjectId: mine, audienceId, network: config.network,
            actions: actions.map(String), resources: resources.map(String),
            ...(typeof body['ttlSeconds'] === 'number' ? { ttlSeconds: body['ttlSeconds'] } : {}),
            ...(typeof body['maxUses'] === 'number' ? { maxUses: body['maxUses'] } : {}),
          });
          // The secret is returned exactly once, to the creating owner.
          json(res, out.ok ? 200 : 400, out);
          return;
        }
      }
      json(res, 404, { ok: false, error: 'not_found' });
      return;
    }
    // ── Agent creation prepare (prepare-only) ─────────────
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
      // Preparing a payment is an owner-scoped operation. The body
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
      const confirmSession = requireBearerSession(req, res);
      if (!confirmSession) return;
      const body = await readJson(req);
      const checkoutId = body?.['checkoutId'];
      const signedTransaction = body?.['signedTransaction'];
      if (typeof checkoutId !== 'string' || signedTransaction === undefined || signedTransaction === null || typeof signedTransaction !== 'object' || Array.isArray(signedTransaction)) {
        json(res, 400, { ok: false, error: 'invalid checkoutId or signedTransaction' });
        return;
      }
      const confirmView = checkout.get(checkoutId);
      if (confirmView !== null && !checkoutSessionAllowed(confirmSession, confirmView)) {
        json(res, 403, { ok: false, error: 'owner_mismatch' });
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
      const cancelSession = requireBearerSession(req, res);
      if (!cancelSession) return;
      const body = await readJson(req);
      const checkoutId = body?.['checkoutId'];
      if (typeof checkoutId !== 'string') {
        json(res, 400, { ok: false, error: 'invalid checkoutId' });
        return;
      }
      const cancelView = checkout.get(checkoutId);
      if (cancelView !== null && !checkoutSessionAllowed(cancelSession, cancelView)) {
        json(res, 403, { ok: false, error: 'owner_mismatch' });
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
      const checkoutSession = requireBearerSession(req, res);
      if (!checkoutSession) return;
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
      if (!checkoutSessionAllowed(checkoutSession, view)) {
        json(res, 403, { ok: false, error: 'owner_mismatch' });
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

    // ── Runtime registry ─────────────────────────────────────
    // The agent runtime is a SEPARATE process. It authenticates with its own
    // credential (per-runtime bearer, or the operator enrolment proof for the
    // first registration) — never with an owner browser session, and never
    // with the Agent Wallet sender key. All liveness facts below are derived
    // server-side from persisted evidence.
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
          // A read never advances the instance: dispatch happens only
          // through the explicit tick endpoint below.
          const after = engine.get(instanceId);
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
      const enrolmentKey = 'enrolment:' + String(req.socket.remoteAddress);
      if (runtimeLimiter.isLimited(enrolmentKey)) {
        runtimeJson(res, 429, { ok: false, error: 'rate_limited' });
        return;
      }
      if (!checkEnrolment(req)) {
        runtimeLimiter.recordFailure(enrolmentKey);
        runtimeJson(res, 401, { ok: false, error: 'invalid_enrolment' });
        return;
      }
      runtimeLimiter.reset(enrolmentKey);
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
    // sign ONE sponsored transfer transaction for ITS agent/wallet. The
    // runtime credential is a scoped authorization only: the sender is
    // resolved from the wallet record, the recipient, amount, type, nonce
    // and digest are derived from the validated transaction itself, and
    // any caller-asserted copy of those fields must match exactly. A bare
    // digest is never signed. The wallet manager then applies its own
    // binding + permission + spending-limit + reservation checks and the
    // vault check. No key material ever crosses this boundary. Fail
    // closed: no signer wired or a locked vault means no signature, ever.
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
      const transaction = body['transaction'];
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
        typeof transaction !== 'object' || transaction === null || Array.isArray(transaction) ||
        typeof digestHex !== 'string' || !/^[0-9a-f]{64}$/.test(digestHex) ||
        typeof recipient !== 'string' || !validAddress(recipient) ||
        typeof amountMicroCcd !== 'string' || !/^(0|[1-9]\d*)$/.test(amountMicroCcd) ||
        (context !== undefined && (typeof context !== 'string' || context.length > 256)) ||
        (reservationId !== undefined && (typeof reservationId !== 'string' || reservationId === '')) ||
        (approvalToken !== undefined && (typeof approvalToken !== 'string' || approvalToken === ''))
      ) {
        runtimeJson(res, 400, { ok: false, error: 'invalid_sign_request' });
        return;
      }
      const fail = (status: number, error: string, detail?: { reason?: string; decisionId?: string | null }): void => {
        runtimeLimiter.recordFailure(limiterKey);
        console.log(`runtime sign rejected agentId=${agentId} walletId=${walletId} error=${error}`);
        runtimeJson(res, status, {
          ok: false,
          error,
          ...(detail?.reason !== undefined ? { reason: detail.reason } : {}),
          ...(detail?.decisionId !== undefined && detail.decisionId !== null ? { decisionId: detail.decisionId } : {}),
        });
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
      if (!deps.policy) {
        runtimeJson(res, 503, { ok: false, error: 'policy_unavailable' });
        return;
      }
      if (!deps.permissions) {
        runtimeJson(res, 503, { ok: false, error: 'permission_store_unavailable' });
        return;
      }
      // The sender identity comes from the wallet record, never from the
      // runtime: a wallet with no recorded on-chain account cannot sign.
      if (!validAddress(wallet.accountAddress)) {
        fail(422, 'wallet_sender_unavailable');
        return;
      }
      const validated = validateTransactionSigningIntent(transaction, wallet.accountAddress);
      if (!validated.ok) {
        fail(422, 'invalid_transaction', { reason: validated.reason });
        return;
      }
      const intent = validated.intent;
      if (
        digestHex !== intent.digestHex ||
        recipient !== intent.recipient ||
        amountMicroCcd !== intent.amountMicroCcd
      ) {
        fail(422, 'transaction_mismatch');
        return;
      }
      // Replay guard: reserve this wallet+digest synchronously, before
      // the first await below, so a duplicate (sequential or concurrent)
      // cannot obtain a second signature for the same transaction.
      const nowSec = Math.floor(Date.now() / 1000);
      for (const [key, entry] of runtimeSignedDigests) {
        if (entry.expiresAtSec <= nowSec) runtimeSignedDigests.delete(key);
      }
      const replayKey = `${walletId}:${intent.digestHex}`;
      if (runtimeSignedDigests.has(replayKey)) {
        fail(409, 'transaction_replayed');
        return;
      }
      runtimeSignedDigests.set(replayKey, { expiresAtSec: intent.expiry, signed: false });
      const releaseReservation = (): void => {
        const entry = runtimeSignedDigests.get(replayKey);
        if (entry && !entry.signed) runtimeSignedDigests.delete(replayKey);
      };
      // The single signing boundary: a valid policy decision is required
      // before the signer is touched. Only ALLOW, or REQUIRE_APPROVAL with
      // a consumed single-use token, proceeds to the signer. The policy,
      // permission, approval and signer arguments all carry the intent
      // derived from the transaction; the boundary re-derives it and
      // refuses any mismatch. The caller-supplied context is validated
      // above but never trusted: the signing context is fixed here.
      let signed: Awaited<ReturnType<typeof signWithPolicy>>;
      try {
        signed = await signWithPolicy({
          policy: deps.policy,
          permissions: deps.permissions,
          signing: deps.signing,
          request: {
            agentId,
            runtimeId: rec.runtimeId,
            owner: wallet.ownerWalletAddress,
            action: 'wallet.sign',
            resource: walletId,
            network,
            amountMicroCcd: intent.amountMicroCcd,
            recipient: intent.recipient,
            domainCheck: () => {
              try {
                const assessed = deps.permissions!.assessSpend({
                  walletAddress: wallet.ownerWalletAddress, agentId, network,
                  recipient: intent.recipient, amountMicroCcd: intent.amountMicroCcd,
                });
                return assessed.ok ? { ok: true } : { ok: false, reason: assessed.reason };
              } catch {
                return { ok: false, reason: 'permission_store_unavailable' };
              }
            },
          },
          signArgs: {
            walletId,
            agentId,
            ownerWalletAddress: wallet.ownerWalletAddress,
            network,
            digest: Buffer.from(intent.digestHex, 'hex'),
            transaction,
            ...(reservationId !== undefined ? { reservationId } : {}),
            params: {
              recipient: intent.recipient,
              amountMicroCcd: intent.amountMicroCcd,
              context: 'runtime-sign',
            },
          },
          intent,
          ...(approvalToken !== undefined ? { approvalToken } : {}),
          approvalContext: intent.digestHex,
        });
      } catch (e) {
        releaseReservation();
        throw e;
      }
      if (!signed.ok) {
        releaseReservation();
        fail(signed.status, signed.error, { reason: signed.reason, decisionId: signed.decisionId });
        return;
      }
      const result = signed.result;
      if (!result.ok) {
        releaseReservation();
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
      runtimeSignedDigests.set(replayKey, { expiresAtSec: intent.expiry, signed: true });
      runtimeLimiter.reset(limiterKey);
      console.log(`runtime sign ok runtimeId=${rec.runtimeId} agentId=${agentId} walletId=${walletId} digest=${intent.digestHex.slice(0, 8)} decisionId=${signed.decision.decisionId}`);
      runtimeJson(res, 200, {
        ok: true,
        runtimeId: rec.runtimeId,
        agentId,
        walletId,
        sender: intent.sender,
        recipient: intent.recipient,
        amountMicroCcd: intent.amountMicroCcd,
        digestHex: intent.digestHex,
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
      // Preparing a payment is an owner-scoped operation. The body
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
      const confirmSession = requireBearerSession(req, res);
      if (!confirmSession) return;
      const body = await readJson(req);
      const checkoutId = body?.['checkoutId'];
      const signedTransaction = body?.['signedTransaction'];
      if (typeof checkoutId !== 'string' || signedTransaction === undefined || signedTransaction === null || typeof signedTransaction !== 'object' || Array.isArray(signedTransaction)) {
        json(res, 400, { ok: false, error: 'invalid checkoutId or signedTransaction' });
        return;
      }
      const confirmView = checkout.get(checkoutId);
      if (confirmView !== null && !checkoutSessionAllowed(confirmSession, confirmView)) {
        json(res, 403, { ok: false, error: 'owner_mismatch' });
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
      const cancelSession = requireBearerSession(req, res);
      if (!cancelSession) return;
      const body = await readJson(req);
      const checkoutId = body?.['checkoutId'];
      if (typeof checkoutId !== 'string') {
        json(res, 400, { ok: false, error: 'invalid checkoutId' });
        return;
      }
      const cancelView = checkout.get(checkoutId);
      if (cancelView !== null && !checkoutSessionAllowed(cancelSession, cancelView)) {
        json(res, 403, { ok: false, error: 'owner_mismatch' });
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
      const checkoutSession = requireBearerSession(req, res);
      if (!checkoutSession) return;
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
      if (!checkoutSessionAllowed(checkoutSession, view)) {
        json(res, 403, { ok: false, error: 'owner_mismatch' });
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
      // Skill invocation can request a payment, so the HTTP surface
      // requires a live session bound to the exact tuple it names.
      // The in-process skill layer keeps its own trusted-context checks.
      const skillSession = requireBearerSession(req, res);
      if (!skillSession) return;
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
      if (ownerWalletAddress !== skillSession.walletAddress || agentId !== skillSession.agentId || network !== skillSession.network) {
        json(res, 403, { ok: false, error: 'owner_mismatch' });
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

/**
 * Read the payment routing out of a live x402 challenge body, or null
 * when the shape is unreadable. A null here is reported as
 * `requirement_unreadable`, never patched up with a configured
 * address: the requirement is the live source of payTo / amount /
 * feePayer, and an unreadable one carries no routing fact at all.
 */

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
    expiresAt: p.expiresAt,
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
