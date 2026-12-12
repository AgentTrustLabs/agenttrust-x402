/**
 * AgentTrust A2A server (v1.0, JSON-RPC 2.0 binding, no SDK).
 *
 * Serves one provider agent at a per-agent base path
 * (`/a2a/agents/<agentId>`):
 *   GET  {base}/.well-known/agent-card.json   — the A2A AgentCard
 *   POST {base}/jsonrpc                      — JSON-RPC 2.0 (SendMessage,
 *     SendStreamingMessage, GetTask, ListTasks, CancelTask, SubscribeToTask)
 *   GET  /api/a2a/tasks                      — durable task records (AgentTrust read API)
 *   GET  /api/a2a/tasks/:id                  — one task record + payment evidence + events
 *
 * The CIS-8004 card (`GET /.well-known/agent-card.json`, served by the x402
 * resource server) is untouched — this server never mounts the root
 * well-known path.
 *
 * Skill selection (AgentTrust convention, documented — the A2A protocol
 * leaves skill selection to the agent): the client names the skill in
 * `message.metadata['agenttrust.skillId']` (default `echo`); the input is
 * the message's text parts. The caller asserts its identity in
 * `message.metadata['agenttrust.callerAgentId']` /
 * `['agenttrust.callerWalletId']` — caller-asserted, recorded as such, and
 * after settlement cross-checked against the facilitator's own payment
 * list (`GET /payments`, which carries the attribution recorded at settle
 * time) when the facilitator serves one. When the list is unavailable, or
 * carries no row for this payment under the asserted identity, the record
 * is marked caller-asserted (unverified) — never verified. Payment
 * security does not depend on this check: the chain gate verifies the
 * sender, recipient, amount, and network independently. The facilitator
 * detail endpoint (`GET /payment/:digest`) carries no attribution and is
 * never a source of it.
 *
 * Paid skills (a2a-x402 v0.2 standalone flow, adapted to A2A v1.0 shapes):
 * the server answers with TASK_STATE_INPUT_REQUIRED + payment-required
 * metadata; the client pays through the AgentTrust payment path and
 * resubmits the signed payload; the server verifies (preflight → facilitator
 * verify → facilitator settle, skipped when the chain already holds the
 * settlement) and then INDEPENDENTLY verifies
 * the exact transaction on Concordium Testnet through the injected
 * ChainVerifier (finalized status, sender, recipient, amount, network,
 * sponsor) — only then is the payment recorded as settled and the skill
 * executed. A payment that is not verified and settled is never presented
 * as a success. A settle call that THROWS (ambiguous — the facilitator may
 * have settled after the client stopped waiting) leaves the task
 * INPUT_REQUIRED so the client can resubmit the same payload; a settle
 * FAILURE RESPONSE (definitively refused) fails the task. The same
 * INPUT_REQUIRED outcome applies when the chain evidence is missing,
 * unavailable, or not yet finalized (outcome unknown); when the chain
 * evidence EXISTS but disagrees with the demanded payment, the task FAILS
 * and both the facilitator's claim and the chain's evidence are preserved
 * for reconciliation by digest. Nothing is ever resubmitted automatically.
 *
 * Push notifications are NOT supported (capabilities.pushNotifications:
 * false) — the push-config methods return -32003. The extended card is NOT
 * supported — GetExtendedAgentCard returns -32004. SubscribeToTask sends
 * the current task as a single SSE event and closes (no live push bus);
 * clients poll GetTask for updates.
 *
 * No signing happens in this process: the server never holds a private key.
 * It verifies settlements through the facilitator AND independently against
 * Concordium Testnet through the injected ChainVerifier — the facilitator's
 * word alone never releases a paid skill.
 */

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { buildPaymentRequirements, preflightPaymentPayload, type ConsumerFacilitator } from '../payments/x402.js';
import type { ChainTransferSummary, ChainVerifier } from '../x402/provider.js';
import { a2aPaymentDigest, senderOfEnvelope } from './payment.js';
import { authorizeSigning } from '../pairing/signingBoundary.js';
import type { A2ATaskStore } from './taskStore.js';
import type { A2APaymentStatus } from './taskStore.js';
import { getA2ASkill, isPaidSkill } from './skills.js';
import {
  buildPaymentRequiredMetadata,
  buildReceiptsMetadata,
  parsePaymentRejected,
  parsePaymentSubmitted,
  type X402PaymentReceipt,
} from './x402Extension.js';
import {
  A2A_CALLER_AGENT_ID_KEY,
  A2A_CALLER_WALLET_ID_KEY,
  A2A_ERRORS,
  A2A_SKILL_ID_KEY,
  a2aTimestamp,
  isTerminalTaskState,
  type A2AMessage,
  type AgentCard,
  type Artifact,
  type JsonRpcErrorObject,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type ListTasksResult,
  type Part,
  type SendMessageParams,
  type StreamEvent,
  type Task,
  type TaskState,
} from './types.js';

export interface A2AServerOptions {
  /** Provider agent id, e.g. "1004". */
  agentId: string;
  /** The v1.0 AgentCard this server publishes. */
  agentCard: AgentCard;
  /** Per-agent base path, e.g. "/a2a/agents/1004". */
  basePath: string;
  taskStore: A2ATaskStore;
  /** Facilitator client used to verify + settle payments. Double settlement is prevented locally (see `findConfirmedSettlement`): the facilitator's settle is never assumed idempotent. */
  facilitator: ConsumerFacilitator;
  /** On-chain account receiving paid-skill payments. Null = paid skills disabled. */
  payTo: string | null;
  /** Facilitator sponsor address (extra.feePayer). Null = paid skills disabled. */
  feePayer: string | null;
  /** CAIP-2 network for the payment requirements (Testnet). */
  network: string;
  /**
   * Independent on-chain verifier for paid settlements. OPTIONAL at
   * construction (the server can start and serve free skills + offer
   * payment-required without it), but MANDATORY at paid-execution time:
   * when it is absent, a settled payment is treated as outcome-unknown
   * and the paid skill never executes (fail closed — the task stays
   * INPUT_REQUIRED so the client can resubmit after the server is
   * configured). Production wiring (scripts/a2a-server.mts) always
   * passes the real ConcordiumChainVerifier (Testnet). Tests inject a
   * fixture implementing the same ChainVerifier interface; they never
   * touch a node.
   */
  chainVerifier?: ChainVerifier;
  /** Milliseconds clock. Defaults to Date.now. */
  now?: () => number;
  /** Seconds clock. Defaults to Math.floor(Date.now()/1000). */
  nowSeconds?: () => number;
  /**
   * Bearer token gating the task surfaces (JSON-RPC task methods +
   * the durable-task read API). When set, every task request must
   * carry `Authorization: Bearer <token>` (constant-time comparison);
   * the AgentCard stays public. When unset, no gate is enforced and
   * the loopback bind is the only boundary — the production launcher
   * always sets one (generated per process when not configured).
   * The token authenticates the caller as this server's configured
   * provider (`agentId`) and nothing else: it names no provider of its
   * own, so it never widens the provider scope — a token holder can
   * only ever see this provider's tasks. There is no cross-provider
   * role: a request naming another provider is refused.
   * The token is never logged, in full or in part.
   */
  taskToken?: string;
  /**
   * Scoped-credential verification for caller identity. When wired, a
   * message carrying metadata `agenttrust.credential` ("<id>.<secret>") is
   * verified for THIS provider (audience, action, resource, network, use
   * budget, pairing status) before any task is created or executed, and the
   * claimed caller must equal the credential subject — a caller cannot
   * impersonate another agent. Messages without a credential are refused
   * when this is wired (no implicit trust).
   */
  credentialVerifier?: (token: string, ctx: { audienceAgentId: string; action: string; resource: string; network: string }) => { ok: boolean; subjectAgentId?: string; reason?: string } | null;
  /**
   * Unified policy boundary for paid execution. When wired, a paid skill is
   * only executed after ALLOW for (provider agent, payment.authorize) with
   * the settled amount and payer as the resource evidence; the payment
   * verification path itself is unchanged and still mandatory.
   */
  policy?: {
    decide(req: {
      agentId: string; owner: string; action: 'payment.authorize'; resource: string;
      network: string; amountMicroCcd: string | null; recipient: string | null;
      domainCheck?: () => { ok: true } | { ok: false; reason: string };
    }): { result: 'ALLOW' | 'DENY' | 'REQUIRE_APPROVAL'; reasonCode: string; decisionId: string };
  } | null;
  /** Owner account the A2A provider's policy decisions are scoped to. */
  policyOwner?: string | null;
}

const MAX_JSON_BODY_BYTES = 1024 * 1024;
const DEFAULT_MAX_TIMEOUT_SECONDS = 300;

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function partText(parts: Part[]): string {
  return parts
    .filter((p) => typeof p.text === 'string')
    .map((p) => p.text as string)
    .join('');
}

function validatePart(part: unknown): string | null {
  if (!isRecord(part)) return 'part is not an object';
  const content = ['text', 'raw', 'url', 'data'].filter((k) => part[k] !== undefined);
  if (content.length !== 1) return `part must have exactly one content member (text|raw|url|data), got ${content.length}`;
  if (part['text'] !== undefined && typeof part['text'] !== 'string') return 'part.text must be a string';
  if (part['raw'] !== undefined && typeof part['raw'] !== 'string') return 'part.raw must be a base64 string';
  if (part['url'] !== undefined && typeof part['url'] !== 'string') return 'part.url must be a string';
  return null;
}

function validateMessage(message: unknown): string | null {
  if (!isRecord(message)) return 'message is not an object';
  if (typeof message['messageId'] !== 'string' || message['messageId'].length === 0) return 'message.messageId is missing or empty';
  if (message['role'] !== 'ROLE_USER' && message['role'] !== 'ROLE_AGENT') return 'message.role must be ROLE_USER or ROLE_AGENT';
  const parts = message['parts'];
  if (!Array.isArray(parts) || parts.length === 0) return 'message.parts is missing or empty';
  for (let i = 0; i < parts.length; i++) {
    const problem = validatePart(parts[i]);
    if (problem) return `message.parts[${i}]: ${problem}`;
  }
  return null;
}

function rpcError(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcResponse {
  const error: JsonRpcErrorObject = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id, error };
}

function rpcResult(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function errorInfo(reason: string): { reason: string; domain: string } {
  return { reason, domain: 'a2a-protocol.org' };
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(text);
}

/**
 * Constant-time bearer comparison. The presented value is hashed before
 * comparing, so the comparison leaks neither the token nor its length;
 * a missing or malformed header is simply not a match. The presented
 * token is never logged.
 */
function bearerMatchesToken(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return false;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return false;
  const presented = (match[1] as string).trim();
  if (presented.length === 0) return false;
  const a = createHash('sha256').update(token).digest();
  const b = createHash('sha256').update(presented).digest();
  return timingSafeEqual(a, b);
}

/** Options for the durable-task read handler. */
export interface A2ATasksHandlerOptions {
  /**
   * Provider whose tasks are listed by default when the request carries
   * no per-request provider identity (see `resolveProvider`). A caller
   * that passes no provider filter gets only this provider's rows, never
   * another provider's. An explicit filter for a different provider is
   * always refused — authentication proves the caller holds a credential,
   * it never widens the provider scope.
   */
  providerAgentId?: string;
  /**
   * Resolve the provider scope for one request from its authentication
   * (the pairing-server mount passes the agent bound to the live bearer
   * session). A returned provider id is the only provider whose tasks
   * the request may see. `undefined` means no identity source is
   * configured for this mount, so the static `providerAgentId` applies;
   * it must never stand in for a configured source that failed to
   * resolve a live identity — that case returns `null`. `null` means
   * the request is authenticated but its identity carries no usable
   * provider binding — the request is denied. The standalone
   * server passes none: its bearer token names no provider, so its scope
   * is always the launcher's configured provider.
   */
  resolveProvider?: (req: IncomingMessage) => string | null | undefined;
  /**
   * When set, every read requires `Authorization: Bearer <token>`.
   * Unset = no token gate (the `authorize` predicate, or no gate at all).
   */
  taskToken?: string;
  /**
   * Request predicate used instead of a token gate (the pairing-server
   * mount passes "the request carries a live pairing session"). When
   * set, every read requires it to return true. Ignored when a token
   * is set.
   */
  authorize?: (req: IncomingMessage) => boolean;
}

/**
 * Narrow tasks-only handler for the durable task read API.
 *
 * Mounted into the pairing server (which owns the same state DB file) so
 * a task written by the A2A server is readable from the pairing server
 * and survives a restart of either process. The A2A server's own `handle()`
 * delegates to this same function, so the mounted endpoint and the
 * standalone server can never drift apart. Returns true when the request
 * was a tasks read and was answered; false otherwise (not a tasks route).
 * Read-only: it never creates, updates, or settles a task.
 *
 * Access: a caller sees only the provider bound to its authentication
 * (the bearer session's agent on the pairing mount; the launcher's
 * configured provider on the standalone server). A filter naming any
 * other provider is refused with 403, and a single-task read for
 * another provider's task is answered 404 (existence is not leaked
 * across providers). When a token (or an `authorize` predicate) is
 * configured, every read requires it.
 */
export function createA2ATasksHandler(
  taskStore: A2ATaskStore,
  opts: A2ATasksHandlerOptions = {},
): (req: IncomingMessage, res: ServerResponse) => boolean {
  /** True when this request is authenticated under the configured gate. */
  const isAuthenticated = (req: IncomingMessage): boolean => {
    if (opts.taskToken !== undefined) return bearerMatchesToken(req, opts.taskToken);
    if (opts.authorize !== undefined) return opts.authorize(req);
    return false;
  };
  /** True when any gate is configured at all. */
  const gateConfigured = (): boolean => opts.taskToken !== undefined || opts.authorize !== undefined;
  /**
   * The provider whose tasks this request may see, or null when the
   * request must be denied: an authenticated identity with no usable
   * provider binding, or no provider configured at all.
   */
  const scopeFor = (req: IncomingMessage): string | null => {
    const resolved = opts.resolveProvider?.(req);
    if (resolved === null) return null;
    const scope = resolved ?? opts.providerAgentId;
    return scope === undefined ? null : scope;
  };
  return (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    if (req.method === 'GET' && path === '/api/a2a/tasks') {
      if (gateConfigured() && !isAuthenticated(req)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return true;
      }
      // The scope is the provider bound to this request's
      // authentication, else the statically configured provider. A
      // caller filter may name that same provider only — it can never
      // widen the scope to another provider.
      const scope = scopeFor(req);
      if (scope === null) {
        sendJson(res, 403, { ok: false, error: 'cross_provider_forbidden' });
        return true;
      }
      const requestedProvider = url.searchParams.get('providerAgentId') ?? undefined;
      if (requestedProvider !== undefined && requestedProvider !== scope) {
        sendJson(res, 403, { ok: false, error: 'cross_provider_forbidden' });
        return true;
      }
      const state = url.searchParams.get('state') ?? undefined;
      const paymentStatus = url.searchParams.get('paymentStatus') ?? undefined;
      const limit = Number.parseInt(url.searchParams.get('limit') ?? '50', 10);
      const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10);
      const { records, total } = taskStore.list({
        callerAgentId: url.searchParams.get('callerAgentId') ?? undefined,
        providerAgentId: scope,
        taskState: state as TaskState | undefined,
        paymentStatus: paymentStatus as A2APaymentStatus | undefined,
        limit: Number.isSafeInteger(limit) ? limit : 50,
        offset: Number.isSafeInteger(offset) && offset >= 0 ? offset : 0,
      });
      sendJson(res, 200, {
        ok: true,
        tasks: records.map((r) => ({
          ...r,
          task: taskStore.taskOf(r),
          events: taskStore.events(r.taskId),
        })),
        total,
      });
      return true;
    }
    const taskDetailMatch = path.match(/^\/api\/a2a\/tasks\/([^/]+)$/);
    if (req.method === 'GET' && taskDetailMatch) {
      if (gateConfigured() && !isAuthenticated(req)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return true;
      }
      const record = taskStore.get(decodeURIComponent(taskDetailMatch[1] as string));
      const scope = scopeFor(req);
      if (scope === null || !record || record.providerAgentId !== scope) {
        sendJson(res, 404, { ok: false, error: 'task_not_found' });
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        ...record,
        task: taskStore.taskOf(record),
        events: taskStore.events(record.taskId),
      });
      return true;
    }
    return false;
  };
}

export class A2AServer {
  private readonly agentId: string;
  private readonly agentCard: AgentCard;
  private readonly basePath: string;
  private readonly taskStore: A2ATaskStore;
  private readonly facilitator: ConsumerFacilitator;
  private readonly payTo: string | null;
  private readonly feePayer: string | null;
  private readonly network: string;
  /** Independent chain verifier (null = not configured; paid execution fails closed). */
  private readonly chainVerifier: ChainVerifier | null;
  private readonly now: () => number;
  private readonly nowSeconds: () => number;
  private readonly cardJson: string;
  private readonly cardEtag: string;
  /** Bearer token gating the task surfaces (null = no gate; loopback-only boundary). */
  private readonly taskToken: string | null;
  private readonly credentialVerifier: NonNullable<A2AServerOptions['credentialVerifier']> | null;
  private readonly policy: A2AServerOptions['policy'];
  private readonly policyOwner: string | null;
  /**
   * Per-task promise chains serializing payment submissions for one task
   * inside this process: a second submission waits for the first to
   * finish, then re-reads the record — so exactly one submission
   * proceeds to settle/execute and a later one finds the task terminal
   * (or still awaiting payment, as a sequential retry). Cancellation is
   * deliberately NOT serialized behind this lock: a cancel arriving
   * mid-verification must land at once, and the payment flow observes it
   * through the pre-execution re-read + the conditional completion write.
   * Cross-process serialization relies on the store's conditional update.
   */
  private readonly taskLocks = new Map<string, Promise<void>>();
  /** Shared tasks read handler (also exported for the pairing-server mount). */
  private readonly tasksHandler: (req: IncomingMessage, res: ServerResponse) => boolean;

  constructor(opts: A2AServerOptions) {
    this.agentId = opts.agentId;
    this.agentCard = opts.agentCard;
    this.basePath = opts.basePath.replace(/\/+$/, '');
    this.taskStore = opts.taskStore;
    this.tasksHandler = createA2ATasksHandler(opts.taskStore, {
      // The read scope is exactly this server's configured provider:
      // the bearer token names no provider of its own.
      providerAgentId: opts.agentId,
      ...(opts.taskToken !== undefined ? { taskToken: opts.taskToken } : {}),
    });
    this.facilitator = opts.facilitator;
    this.payTo = opts.payTo;
    this.feePayer = opts.feePayer;
    this.network = opts.network;
    this.chainVerifier = opts.chainVerifier ?? null;
    this.now = opts.now ?? (() => Date.now());
    this.nowSeconds = opts.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.taskToken = opts.taskToken ?? null;
    this.credentialVerifier = opts.credentialVerifier ?? null;
    this.policy = opts.policy ?? null;
    this.policyOwner = opts.policyOwner ?? null;
    this.cardJson = JSON.stringify(this.agentCard);
    this.cardEtag = `"${createHash('sha256').update(this.cardJson).digest('hex').slice(0, 32)}"`;
  }

  /**
   * Run `fn` holding this task's submission lock. Concurrent callers for
   * the same task queue behind the first; callers for other tasks proceed.
   * The lock is released even when `fn` throws.
   */
  private async withTaskLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.taskLocks.get(taskId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = prev.then(() => mine);
    this.taskLocks.set(taskId, chain);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.taskLocks.get(taskId) === chain) this.taskLocks.delete(taskId);
    }
  }

  get card(): AgentCard {
    return this.agentCard;
  }

  /** The task resource URL used as the payment resource binding. */
  private taskResourceUrl(taskId: string): string {
    const jsonRpcUrl = this.agentCard.supportedInterfaces[0]?.url ?? '';
    const base = jsonRpcUrl.replace(/\/jsonrpc$/, '');
    return `${base}/tasks/${taskId}`;
  }

  private newMessage(role: 'ROLE_AGENT', text: string, metadata?: Record<string, unknown>): A2AMessage {
    const message: A2AMessage = {
      messageId: randomUUID(),
      role,
      parts: [{ text }],
    };
    if (metadata !== undefined) message.metadata = metadata;
    return message;
  }

  // ── task execution ────────────────────────────────────────────────────────

  private executeSkill(task: Task, skillId: string, inputText: string): { task: Task; events: StreamEvent[] } {
    const skill = getA2ASkill(skillId);
    if (!skill) throw new Error(`skill not found: ${skillId}`);
    const working: Task = {
      ...task,
      status: { state: 'TASK_STATE_WORKING', timestamp: a2aTimestamp(this.now()) },
    };
    const result = skill.execute(inputText);
    const artifact: Artifact = {
      artifactId: randomUUID(),
      parts: [
        { text: result.text },
        { data: result.data, mediaType: 'application/json' },
      ],
      name: skill.name,
      description: skill.description,
    };
    const completed: Task = {
      ...working,
      status: { state: 'TASK_STATE_COMPLETED', timestamp: a2aTimestamp(this.now()) },
      artifacts: [artifact],
    };
    const events: StreamEvent[] = [
      { task: working },
      { statusUpdate: { taskId: task.id, contextId: task.contextId, status: working.status } },
      { artifactUpdate: { taskId: task.id, contextId: task.contextId, artifact, lastChunk: true } },
      { statusUpdate: { taskId: task.id, contextId: task.contextId, status: completed.status } },
    ];
    return { task: completed, events };
  }

  /**
   * Fail a task, durably. The write is conditional on the task still
   * being in the state the caller saw: a task that left that state
   * concurrently (e.g. canceled while verification was in flight) is
   * never overwritten with FAILED — the stored task is returned as-is.
   */
  private failTask(
    task: Task,
    reason: string,
    detail: string,
    paymentStatus?: A2APaymentStatus,
  ): { task: Task; events: StreamEvent[] } {
    const failed: Task = {
      ...task,
      status: {
        state: 'TASK_STATE_FAILED',
        message: this.newMessage('ROLE_AGENT', `Task failed: ${reason}`),
        timestamp: a2aTimestamp(this.now()),
      },
    };
    const written = this.taskStore.updateIf(
      task.id,
      {
        task: failed,
        taskState: 'TASK_STATE_FAILED',
        ...(paymentStatus ? { paymentStatus } : {}),
        detail,
      },
      { taskState: task.status.state },
    );
    if (written === null) {
      // The task moved under us (canceled, completed, or failed by a
      // concurrent path). Report the stored state, never overwrite it.
      const stored = this.taskStore.get(task.id);
      const storedTask = stored ? this.taskStore.taskOf(stored) : null;
      const current = storedTask ?? task;
      return {
        task: current,
        events: [{ statusUpdate: { taskId: task.id, contextId: task.contextId, status: current.status } }],
      };
    }
    return {
      task: failed,
      events: [{ statusUpdate: { taskId: task.id, contextId: task.contextId, status: failed.status } }],
    };
  }

  // ── paid-task verification ────────────────────────────────────────────────

  /**
   * Independent on-chain verification of a facilitator settlement.
   *
   * The facilitator's settle response is NEVER sufficient on its own: after
   * the facilitator reports success, the exact transaction is read back
   * from Concordium Testnet through the injected ChainVerifier and checked
   * against the payment that was demanded (the stored requirements) and
   * the account that signed the payload (the paying agent wallet).
   *
   * Checks, in order (all must pass for `{ ok: true }`):
   *   - the chain can answer for this hash at all (else 'ambiguous');
   *   - the transaction is finalized (pending → 'ambiguous', rejected → 'mismatch');
   *   - the finalized transaction did not FAIL on chain;
   *   - the on-chain sender is the account that signed the payload;
   *   - the on-chain recipient is the required payTo;
   *   - the on-chain amount (microCCD) is exactly the required amount;
   *   - the chain network matches the required network (when reported);
   *   - the chain sponsor matches the expected fee payer (when reported).
   * The asset is CCD by construction: preflight pins asset 'CCD' and the
   * verifier only reads plain CCD transfers, whose amount is microCCD.
   * The payment binding is the digest: the gate reads the exact tx hash
   * the facilitator settled for this payload's digest, and the verifier
   * itself binds the hash — `readTransfer` returns 'unavailable' when the
   * node's summary hash differs from the queried hash, so a tx hash can
   * never be silently swapped.
   *
   * `kind` decides the task outcome:
   *   - 'ambiguous' — the outcome is UNKNOWN (no verifier configured, the
   *     verifier threw, the node cannot answer, the hash is unknown to
   *     the node, or the tx is not yet finalized). The caller keeps the
   *     task INPUT_REQUIRED with paymentStatus 'submitted' so the client
   *     can resubmit the same payload after the evidence exists; the
   *     facilitator's settle is never assumed idempotent: a resubmission
   *     re-checks the chain for a finalized settlement before settling
   *     again, so resubmission never pays twice. The skill is NOT executed. Nothing is
   *     resubmitted automatically.
   *   - 'mismatch' — the chain evidence EXISTS but disagrees with the
   *     demand. The caller FAILS the task with paymentStatus 'failed';
   *     the facilitator's claim and the chain's evidence are both
   *     preserved in the durable record so the disagreement can be
   *     reconciled by digest. The skill is NOT executed.
   */
  private async verifyChainSettlement(args: {
    txHash: string;
    requirements: PaymentRequirements;
    expectedSender: string | null;
    digest: string;
  }): Promise<
    | { ok: true; chain: ChainTransferSummary }
    | { ok: false; kind: 'ambiguous' | 'mismatch'; reason: string; detail: string; chain?: ChainTransferSummary }
  > {
    const { txHash, requirements, expectedSender, digest } = args;
    const evidence = (chain: ChainTransferSummary | undefined): string =>
      `digest=${digest} tx=${txHash} chain=${chain ? JSON.stringify(chain) : 'none'}`;
    if (!this.chainVerifier) {
      return {
        ok: false,
        kind: 'ambiguous',
        reason: 'chain verification unavailable: no chain verifier configured',
        detail: `chain verification unavailable: no chain verifier configured — a settled payment cannot be confirmed and the paid skill cannot execute until the server is configured with a chain verifier. Resubmit the same signed payload after the server is configured. ${evidence(undefined)}`,
      };
    }
    let chain: ChainTransferSummary;
    try {
      chain = await this.chainVerifier.readTransfer(txHash);
    } catch (e) {
      // The ChainVerifier contract says "never throws", but a throwing
      // verifier must fail closed exactly like an unreachable node.
      return {
        ok: false,
        kind: 'ambiguous',
        reason: 'chain verification unavailable: the verifier threw',
        detail: `chain verification unavailable: the chain verifier threw (${(e as Error).message}) — outcome unknown, resubmission allowed. ${evidence(undefined)}`,
      };
    }
    if (chain.status === 'unavailable') {
      return {
        ok: false,
        kind: 'ambiguous',
        reason: 'chain evidence unavailable',
        detail: `chain evidence unavailable for tx ${txHash}: the node cannot confirm this hash (unreachable, unknown, or malformed) — outcome unknown, resubmission allowed. ${evidence(chain)}`,
      };
    }
    if (chain.status === 'pending') {
      return {
        ok: false,
        kind: 'ambiguous',
        reason: 'transaction not finalized',
        detail: `chain reports tx ${txHash} as pending (received/committed, not finalized) — outcome unknown, resubmit after finalization. ${evidence(chain)}`,
      };
    }
    if (chain.status === 'rejected') {
      return {
        ok: false,
        kind: 'mismatch',
        reason: 'transaction rejected on chain',
        detail: `chain reports tx ${txHash} as rejected — the settlement is definitively not a successful payment. ${evidence(chain)}`,
        chain,
      };
    }
    // status === 'finalized' from here.
    if (chain.failed === true) {
      return {
        ok: false,
        kind: 'mismatch',
        reason: 'transaction finalized but failed',
        detail: `chain reports tx ${txHash} as finalized but FAILED — the settlement transferred nothing. ${evidence(chain)}`,
        chain,
      };
    }
    if (expectedSender === null) {
      return {
        ok: false,
        kind: 'mismatch',
        reason: 'cannot determine the expected sender from the payment payload',
        detail: `the signed payment payload carries no sender account, so the on-chain sender cannot be matched to the paying agent wallet. ${evidence(chain)}`,
        chain,
      };
    }
    if (!chain.sender || chain.sender !== expectedSender) {
      return {
        ok: false,
        kind: 'mismatch',
        reason: 'sender mismatch',
        detail: `chain sender ${chain.sender ?? 'unknown'} != expected paying agent wallet ${expectedSender}. ${evidence(chain)}`,
        chain,
      };
    }
    if (!chain.recipient || chain.recipient !== requirements.payTo) {
      return {
        ok: false,
        kind: 'mismatch',
        reason: 'recipient mismatch',
        detail: `chain recipient ${chain.recipient ?? 'unknown'} != required payTo ${requirements.payTo}. ${evidence(chain)}`,
        chain,
      };
    }
    if (chain.amount === undefined || String(chain.amount) !== String(requirements.amount)) {
      return {
        ok: false,
        kind: 'mismatch',
        reason: 'amount mismatch',
        detail: `chain amount ${chain.amount ?? 'unknown'} != required amount ${requirements.amount} microCCD. ${evidence(chain)}`,
        chain,
      };
    }
    if (chain.network !== undefined && chain.network !== requirements.network) {
      return {
        ok: false,
        kind: 'mismatch',
        reason: 'network mismatch',
        detail: `chain network ${chain.network} != required network ${requirements.network}. ${evidence(chain)}`,
        chain,
      };
    }
    if (chain.sponsor !== undefined && this.feePayer !== null && chain.sponsor !== this.feePayer) {
      return {
        ok: false,
        kind: 'mismatch',
        reason: 'sponsor mismatch',
        detail: `chain sponsor ${chain.sponsor} != expected fee payer ${this.feePayer}. ${evidence(chain)}`,
        chain,
      };
    }
    return { ok: true, chain };
  }

  /**
   * Pre-settle check: does the chain already hold a finalized
   * transaction for this payment? Candidate hashes come from the
   * durable task record (a previous settle attempt stored its hash
   * with this digest) and from the facilitator's payment detail for
   * the digest; every candidate is verified through the same chain
   * gate that confirms a fresh settle, so a hash is only trusted
   * when the chain itself says it is the demanded payment. Returns
   * the confirmed settlement, or `{ settled: false }` when no
   * candidate is chain-confirmed (unknown, pending, or mismatched).
   *
   * This is the local double-settlement protection: a resubmission
   * after an ambiguous settle calls this before settling again, and
   * skips the settle call when the payment already landed. It never
   * relies on the facilitator's settle being idempotent.
   *
   * Reusable step: the next recovery work (a task recorded 'settled'
   * but never completed — skill not executed, receipt not attached)
   * reuses this to re-derive the settlement from the chain instead of
   * settling again: call it with the stored digest/requirements, and
   * complete from the returned evidence when it settles.
   */
  private async findConfirmedSettlement(args: {
    taskId: string;
    digest: string;
    requirements: PaymentRequirements;
    expectedSender: string | null;
  }): Promise<
    | { settled: true; txHash: string; chain: ChainTransferSummary }
    | { settled: false }
  > {
    const record = this.taskStore.get(args.taskId);
    const candidates: string[] = [];
    if (record?.txHash && record.paymentDigest === args.digest) candidates.push(record.txHash);
    if (this.facilitator.getPaymentDetail) {
      try {
        const detail = await this.facilitator.getPaymentDetail(args.digest);
        if (detail.status === 200 && isRecord(detail.body)) {
          const tx = (detail.body as Record<string, unknown>)['transaction'];
          if (typeof tx === 'string' && tx.length > 0 && !candidates.includes(tx)) candidates.push(tx);
        }
      } catch {
        // Detail unavailable: the stored candidate (if any) still stands.
      }
    }
    for (const txHash of candidates) {
      const gate = await this.verifyChainSettlement({
        txHash,
        requirements: args.requirements,
        expectedSender: args.expectedSender,
        digest: args.digest,
      });
      if (gate.ok) return { settled: true, txHash, chain: gate.chain };
    }
    return { settled: false };
  }

  /**
   * Cross-check caller-asserted attribution against the facilitator's
   * own payment list (`GET /payments`), which carries the agent/wallet
   * recorded at settle time. A row matches only when it carries this
   * payment's digest under the asserted agent/wallet with the same
   * settlement transaction hash. A row without a transaction hash
   * cannot prove it is the same settlement and does not match. Any
   * other outcome — no list endpoint, a failed or malformed read, no
   * matching row — leaves the attribution caller-asserted (unverified);
   * the payment itself is unaffected.
   */
  private async checkAttributionAgainstList(
    digest: string,
    txHash: string,
    attribution: { agentId: string; walletId: string },
  ): Promise<'verified' | 'caller-asserted'> {
    const list = this.facilitator.listPayments;
    if (typeof list !== 'function') return 'caller-asserted';
    try {
      const res = await list.call(this.facilitator, 100, { agentId: attribution.agentId, walletId: attribution.walletId });
      if (res.status !== 200 || !isRecord(res.body)) return 'caller-asserted';
      const payments = (res.body as Record<string, unknown>)['payments'];
      if (!Array.isArray(payments)) return 'caller-asserted';
      const match = payments.some(
        (row) =>
          isRecord(row) &&
          row['paymentDigest'] === digest &&
          row['agentId'] === attribution.agentId &&
          row['walletId'] === attribution.walletId &&
          row['transactionHash'] === txHash,
      );
      return match ? 'verified' : 'caller-asserted';
    } catch {
      return 'caller-asserted';
    }
  }

  /**
   * Verify a submitted payment and, on success, execute the skill.
   * Returns the final task + the stream events. A settle THROW is ambiguous:
   * the task stays INPUT_REQUIRED (paymentStatus 'submitted') so the client
   * can resubmit the same payload — it is NOT marked failed on an ambiguous
   * outcome. A definitive refusal (preflight / verify / settle failure
   * response) fails the task. After a successful settle, the payment is
   * INDEPENDENTLY verified on chain (see verifyChainSettlement) before it
   * is recorded as settled or the skill executes: missing / unavailable /
   * not-yet-finalized chain evidence keeps the task INPUT_REQUIRED
   * (outcome unknown), and chain evidence that disagrees with the demand
   * fails the task with both sides' evidence preserved.
   */
  private async verifyPaymentAndExecute(
    task: Task,
    payload: PaymentPayload,
    callerAgentId: string,
    callerWalletId: string | null,
  ): Promise<{ task: Task; events: StreamEvent[]; ambiguous: boolean }> {
    const record = this.taskStore.get(task.id);
    const requirementsJson = record?.requirementsJson ?? null;
    if (!requirementsJson) {
      const failed = this.failTask(task, 'payment verification unavailable', 'no offered requirements stored', 'failed');
      return { ...failed, ambiguous: false };
    }
    let requirements: PaymentRequirements;
    try {
      requirements = JSON.parse(requirementsJson) as PaymentRequirements;
    } catch {
      const failed = this.failTask(task, 'payment verification unavailable', 'stored requirements unparseable', 'failed');
      return { ...failed, ambiguous: false };
    }

    const pre = preflightPaymentPayload(payload, requirements, this.nowSeconds());
    if (!pre.ok) {
      const failed = this.failTask(task, `payment invalid: ${pre.reason}`, `preflight refused: ${pre.reason}`, 'failed');
      return { ...failed, ambiguous: false };
    }

    // PRE-SETTLEMENT policy gate: authorization is decided BEFORE any
    // facilitator verification, signing, or settlement may occur. A DENY
    // here means nothing is verified, signed, settled, or broadcast for
    // this payment. REQUIRE_APPROVAL holds the task in INPUT_REQUIRED
    // (resubmittable) without any settlement. The gate is skipped only when
    // the payment was ALREADY settled on chain in a previous attempt —
    // that settlement is a historical fact; execution is still re-authorized
    // by the post-chain re-evaluation before executeSkill.
    if (record?.paymentStatus !== 'settled') {
      const auth = await authorizeSigning({
        policy: this.policy,
        request: {
          agentId: this.agentId,
          owner: this.policyOwner ?? '',
          action: 'payment.authorize',
          resource: record?.skillId ?? 'paid_task',
          network: requirements.network,
          amountMicroCcd: requirements.amount ?? null,
          recipient: requirements.payTo ?? this.payTo,
        },
      });
      if (!auth.ok) {
        const failed = this.failTask(task, `payment policy denied: ${auth.reason}`, `policy refuse before settlement: ${auth.error}:${auth.reason}`, 'failed');
        return { ...failed, ambiguous: false };
      }
      const decision = auth.decision;
      if (decision.result === 'DENY') {
        const failed = this.failTask(task, `payment policy denied: ${decision.reasonCode}`, `policy deny before settlement: ${decision.reasonCode} (decision ${decision.decisionId})`, 'failed');
        return { ...failed, ambiguous: false };
      }
      if (decision.result === 'REQUIRE_APPROVAL') {
        const waiting: Task = {
          ...task,
          status: {
            state: 'TASK_STATE_INPUT_REQUIRED',
            message: this.newMessage('ROLE_AGENT', `Payment authorization requires approval (${decision.reasonCode}). No settlement has occurred. Resubmit after the required approval is in place.`),
            timestamp: a2aTimestamp(this.now()),
          },
        };
        const written = this.taskStore.updateIf(
          task.id,
          { task: waiting, taskState: 'TASK_STATE_INPUT_REQUIRED', detail: `policy require approval before settlement: ${decision.reasonCode} (decision ${decision.decisionId})` },
          { taskState: 'TASK_STATE_INPUT_REQUIRED' },
        );
        if (written === null) {
          const stored = this.taskStore.get(task.id);
          const storedTask = stored ? this.taskStore.taskOf(stored) : null;
          return { task: storedTask ?? task, events: [{ task: storedTask ?? task }], ambiguous: false };
        }
        return { task: waiting, events: [{ task: waiting }], ambiguous: true };
      }
    }

    let verify: Awaited<ReturnType<ConsumerFacilitator['verify']>>;
    try {
      verify = await this.facilitator.verify(payload, requirements);
    } catch (e) {
      const failed = this.failTask(
        task,
        `payment verification failed: ${(e as Error).message}`,
        `facilitator verify threw: ${(e as Error).message}`,
        'failed',
      );
      return { ...failed, ambiguous: false };
    }
    if (!verify?.isValid) {
      const reason = `payment invalid: ${verify?.invalidReason ?? 'unknown'}${verify?.invalidMessage ? ` — ${verify.invalidMessage}` : ''}`;
      const failed = this.failTask(task, reason, `facilitator verify rejected: ${verify?.invalidReason ?? 'unknown'}`, 'failed');
      return { ...failed, ambiguous: false };
    }

    const digest = a2aPaymentDigest(payload);
    const expectedSender = senderOfEnvelope(payload);
    const attribution =
      callerAgentId !== 'unknown' && callerWalletId
        ? { agentId: callerAgentId, walletId: callerWalletId }
        : undefined;
    // Pre-settle check: a resubmission after an ambiguous settle must
    // not settle twice. When the chain already holds a finalized
    // transaction for this digest, skip the settle call and continue
    // from the existing evidence below (the detail read + chain gate
    // run unchanged).
    const alreadySettled = await this.findConfirmedSettlement({
      taskId: task.id,
      digest,
      requirements,
      expectedSender,
    });
    // Recovery of a settled-but-incomplete task: the durable record
    // already says this payment settled and was chain-verified once.
    // When the chain cannot re-confirm it now, the task stays settled
    // + INPUT_REQUIRED with a clear reason — it is NEVER settled a
    // second time for a payment already recorded settled.
    if (record?.paymentStatus === 'settled' && !alreadySettled.settled) {
      const waiting: Task = {
        ...task,
        status: {
          state: 'TASK_STATE_INPUT_REQUIRED',
          message: this.newMessage(
            'ROLE_AGENT',
            'Payment settled, but the settlement could not be re-confirmed on chain yet. Resubmit the same signed payload to verify again; the payment will not settle a second time.',
          ),
          timestamp: a2aTimestamp(this.now()),
        },
      };
      // Conditional write: a cancel that landed during the chain
      // re-confirmation above must win — never overwrite it with a
      // stale awaiting-payment record.
      const written = this.taskStore.updateIf(
        task.id,
        {
          task: waiting,
          taskState: 'TASK_STATE_INPUT_REQUIRED',
          paymentStatus: 'settled',
          detail: `settlement re-confirmation unavailable for tx=${record?.txHash ?? 'unknown'} (outcome unknown, no second settle attempted)`,
        },
        { taskState: 'TASK_STATE_INPUT_REQUIRED' },
      );
      if (written === null) {
        const stored = this.taskStore.get(task.id);
        const storedTask = stored ? this.taskStore.taskOf(stored) : null;
        const current = storedTask ?? task;
        return { task: current, events: [{ task: current }], ambiguous: false };
      }
      return { task: waiting, events: [{ task: waiting }], ambiguous: true };
    }
    let settle: Awaited<ReturnType<ConsumerFacilitator['settle']>>;
    if (alreadySettled.settled) {
      settle = {
        success: true,
        transaction: alreadySettled.txHash,
        network: requirements.network,
        amount: requirements.amount,
      };
    } else {
      try {
        settle = attribution
          ? await this.facilitator.settle(payload, requirements, { attribution })
          : await this.facilitator.settle(payload, requirements);
      } catch (e) {
        // Ambiguous: the facilitator may have settled after the client stopped
        // waiting. Leave the task INPUT_REQUIRED so the client can resubmit the
        // same payload; the resubmission re-checks the chain for a finalized
        // settlement before settling again, so it never pays twice.
        // Conditional write: a cancel that landed while the settle was
        // in flight must win over this stale awaiting-payment record.
        const written = this.taskStore.updateIf(
          task.id,
          {
            task,
            taskState: 'TASK_STATE_INPUT_REQUIRED',
            paymentStatus: 'submitted',
            paymentDigest: digest,
            detail: `settle threw (ambiguous, resubmission allowed): ${(e as Error).message}`,
          },
          { taskState: 'TASK_STATE_INPUT_REQUIRED' },
        );
        if (written === null) {
          const stored = this.taskStore.get(task.id);
          const storedTask = stored ? this.taskStore.taskOf(stored) : null;
          const current = storedTask ?? task;
          return { task: current, events: [{ task: current }], ambiguous: false };
        }
        const waiting: Task = {
          ...task,
          status: {
            state: 'TASK_STATE_INPUT_REQUIRED',
            message: this.newMessage(
              'ROLE_AGENT',
              'Payment verification is ambiguous — the settlement outcome is unknown. Resubmit the same signed payload to verify again; do not pay twice.',
            ),
            timestamp: a2aTimestamp(this.now()),
          },
        };
        return { task: waiting, events: [{ task: waiting }], ambiguous: true };
      }
    }
    if (!settle?.success) {
      const reason = `settlement failed: ${settle?.errorReason ?? 'unknown'}${settle?.errorMessage ? ` — ${settle.errorMessage}` : ''}`;
      const failed = this.failTask(task, reason, `facilitator settle refused: ${settle?.errorReason ?? 'unknown'}`, 'failed');
      return { ...failed, ambiguous: false };
    }
    if (!settle.transaction) {
      const failed = this.failTask(
        task,
        'settlement reported success but returned no transaction hash',
        'settle success without transaction hash',
        'failed',
      );
      return { ...failed, ambiguous: false };
    }

    // Durable settle-attempt record: the settle was issued and its hash
    // is stored now, before the detail read and the chain gate, so a
    // restart between settle and completion does not lose the knowledge
    // that a settle was attempted — a resubmission re-derives it from
    // the chain instead of settling again.
    // Conditional write: a cancel that landed during the settle call
    // must win — never overwrite it with the stale in-memory task.
    const attemptWritten = this.taskStore.updateIf(
      task.id,
      {
        task,
        taskState: 'TASK_STATE_INPUT_REQUIRED',
        paymentStatus: 'submitted',
        paymentDigest: digest,
        txHash: settle.transaction,
        facilitatorRecordRef: digest,
        detail: `settle issued tx=${settle.transaction} (awaiting chain confirmation)`,
      },
      { taskState: 'TASK_STATE_INPUT_REQUIRED' },
    );
    if (attemptWritten === null) {
      // The task was canceled while the settle was in flight. The
      // settlement evidence is still recorded — payment fields only,
      // so the canceled state and task are never touched. When the
      // chain already confirmed this settlement, the record says
      // settled; a fresh facilitator settle that never reached the
      // chain gate stays submitted with its transaction hash.
      this.taskStore.recordPayment(task.id, {
        paymentStatus: alreadySettled.settled ? 'settled' : 'submitted',
        paymentDigest: digest,
        txHash: settle.transaction,
        facilitatorRecordRef: digest,
        detail:
          alreadySettled.settled
            ? `settled tx=${settle.transaction} (task canceled during verification; skill not executed)`
            : `settle issued tx=${settle.transaction} (task canceled during verification; chain confirmation not recorded)`,
      });
      const stored = this.taskStore.get(task.id);
      const storedTask = stored ? this.taskStore.taskOf(stored) : null;
      const current = storedTask ?? task;
      return { task: current, events: [{ task: current }], ambiguous: false };
    }

    const settledAt = a2aTimestamp(this.now());
    // Resolve the block from the facilitator's stored record when available.
    // The detail endpoint carries no agent/wallet attribution (see
    // verifySettlement.ts): only the block number is read here. Attribution
    // is verified only against the facilitator's payment list below.
    let block: number | null = null;
    try {
      if (this.facilitator.getPaymentDetail) {
        const detail = await this.facilitator.getPaymentDetail(digest);
        if (detail.status === 200 && isRecord(detail.body)) {
          const body = detail.body as Record<string, unknown>;
          if (typeof body['block'] === 'number') block = body['block'];
        }
      }
    } catch {
      // The detail read is best-effort evidence enrichment; the settle
      // response already proves the settlement. Block stays null.
      block = null;
    }

    // Attribution cross-check against the facilitator's own payment
    // list, which DOES carry the attribution recorded at settle time
    // (the detail endpoint does not). A matching row — same digest,
    // same asserted agent/wallet, same settlement transaction hash —
    // verifies the attribution; anything else leaves it
    // caller-asserted (unverified), recorded as such. The check never
    // fails the payment: the chain gate below is the independent
    // settlement proof.
    let attributionStatus: 'verified' | 'caller-asserted' | null = null;
    if (attribution) {
      attributionStatus = await this.checkAttributionAgainstList(digest, settle.transaction, attribution);
    }

    // INDEPENDENT on-chain verification: the facilitator's settle
    // response is never sufficient on its own. The exact transaction is
    // read back from Concordium Testnet and checked against the demanded
    // payment and the account that signed the payload. No payment is
    // recorded as finalized and no paid skill executes until this gate
    // passes.
    const chainGate = await this.verifyChainSettlement({
      txHash: settle.transaction,
      requirements,
      expectedSender,
      digest,
    });
    if (!chainGate.ok) {
      if (chainGate.kind === 'ambiguous') {
        // Outcome unknown: keep the task INPUT_REQUIRED with the
        // facilitator's settle evidence preserved, so the client can
        // resubmit the same payload after the evidence exists. A
        // resubmission re-checks the chain before settling again, so
        // it never pays twice. Never resubmit automatically.
        const waiting: Task = {
          ...task,
          status: {
            state: 'TASK_STATE_INPUT_REQUIRED',
            message: this.newMessage(
              'ROLE_AGENT',
              'Payment verification is ambiguous — the settlement cannot be confirmed on chain yet. Resubmit the same signed payload to verify again; do not pay twice.',
            ),
            timestamp: a2aTimestamp(this.now()),
          },
        };
        // Conditional write: a cancel that landed during the chain gate
        // must win over this stale awaiting-payment record.
        const ambiguousWritten = this.taskStore.updateIf(
          task.id,
          {
            task: waiting,
            taskState: 'TASK_STATE_INPUT_REQUIRED',
            paymentStatus: 'submitted',
            paymentDigest: digest,
            txHash: settle.transaction,
            block,
            facilitatorRecordRef: digest,
            detail: `chain verification ambiguous (outcome_unknown): ${chainGate.detail}`,
          },
          { taskState: 'TASK_STATE_INPUT_REQUIRED' },
        );
        if (ambiguousWritten === null) {
          const stored = this.taskStore.get(task.id);
          const storedTask = stored ? this.taskStore.taskOf(stored) : null;
          const current = storedTask ?? task;
          return { task: current, events: [{ task: current }], ambiguous: false };
        }
        return { task: waiting, events: [{ task: waiting }], ambiguous: true };
      }
      // Definitive disagreement: the chain evidence exists but is not the
      // demanded payment. Fail the task, preserve BOTH the facilitator's
      // claim and the chain's evidence for reconciliation by digest.
      this.taskStore.recordPayment(task.id, {
        paymentStatus: 'failed',
        paymentDigest: digest,
        txHash: settle.transaction,
        block,
        facilitatorRecordRef: digest,
        detail: `chain verification mismatch: ${chainGate.detail}`,
      });
      const failed = this.failTask(
        task,
        `payment does not match the chain evidence: ${chainGate.reason}`,
        `chain verification mismatch: ${chainGate.detail}`,
        'failed',
      );
      return { ...failed, ambiguous: false };
    }
    const chain = chainGate.chain;
    const chainEvidence = `chain verified: finalized sender=${chain.sender} recipient=${chain.recipient} amount=${chain.amount} network=${chain.network ?? requirements.network}${chain.sponsor ? ` sponsor=${chain.sponsor}` : ''}${chain.blockHash ? ` blockHash=${chain.blockHash}` : ''}`;

    const receipt: X402PaymentReceipt = {
      paymentDigest: digest,
      transaction: settle.transaction,
      block,
      amount: requirements.amount,
      asset: requirements.asset,
      payTo: requirements.payTo,
      network: requirements.network,
      settledAt,
      facilitatorRecordRef: digest,
      ...(chain.blockHash ? { chainBlockHash: chain.blockHash } : {}),
    };
    this.taskStore.recordPayment(task.id, {
      paymentStatus: 'settled',
      paymentDigest: digest,
      txHash: settle.transaction,
      block,
      facilitatorRecordRef: digest,
      attributionStatus,
      detail: `settled tx=${settle.transaction}${
        attributionStatus === 'verified'
          ? ' (attribution verified against the facilitator list)'
          : attributionStatus === 'caller-asserted'
            ? ' (attribution caller-asserted, not verified against the facilitator list)'
            : ' (no attribution asserted)'
      } — ${chainEvidence}`,
    });

    // Re-read before executing: a cancel that landed during the
    // verification I/O above must win over completion. The payment
    // stays recorded settled (it did settle); the skill simply does not
    // run for a task that is no longer awaiting it.
    const fresh = this.taskStore.get(task.id);
    if (!fresh || fresh.taskState !== 'TASK_STATE_INPUT_REQUIRED') {
      const stored = fresh ? this.taskStore.taskOf(fresh) : null;
      const current = stored ?? task;
      return { task: current, events: [{ task: current }], ambiguous: false };
    }
    const skillId = fresh.skillId;
    // The skill input is the FIRST user message (the one that created the
    // task) — not the payment-submitted resubmission, whose text is only a
    // payment acknowledgement and must not pollute the input.
    const firstUser = (task.history ?? []).find((m) => m.role === 'ROLE_USER');
    const inputText = firstUser ? partText(firstUser.parts) : '';
    let completed: Task;
    let events: StreamEvent[];
    try {
      // Claim the execution first (compare-and-swap from awaiting payment to
      // WORKING): a cancel or a concurrent writer that landed in the meantime
      // wins, and the skill runs at most once for this task.
      const claimed = this.taskStore.updateIf(
        task.id,
        {
          task: { ...task, status: { state: 'TASK_STATE_WORKING', timestamp: a2aTimestamp(this.now()) } },
          taskState: 'TASK_STATE_WORKING',
          detail: `skill ${skillId} execution claimed after settlement tx=${settle.transaction}`,
        },
        { taskState: 'TASK_STATE_INPUT_REQUIRED', paymentStatus: 'settled' },
      );
      if (claimed === null) {
        const stored = this.taskStore.get(task.id);
        const storedTask = stored ? this.taskStore.taskOf(stored) : null;
        const current = storedTask ?? task;
        return { task: current, events: [{ task: current }], ambiguous: false };
      }
      // Post-settlement policy re-evaluation runs only when the skill
      // exists: a missing skill is not a policy question — executeSkill
      // throws 'skill not found' into the recoverable catch below, which
      // keeps the task INPUT_REQUIRED with the execution-failure message.
      // Deciding policy for a skill that cannot run would mask that
      // recoverable failure with a policy refusal.
      if (getA2ASkill(skillId) !== null) {
        const auth = await authorizeSigning({
          policy: this.policy,
          request: {
            agentId: this.agentId,
            owner: this.policyOwner ?? '',
            action: 'payment.authorize',
            resource: skillId,
            network: this.network,
            amountMicroCcd: settle.amount ?? null,
            recipient: this.payTo,
          },
        });
        if (!auth.ok) {
          const reasonCode = auth.reason;
          const held: Task = {
            ...task,
            status: {
              state: 'TASK_STATE_INPUT_REQUIRED',
              message: this.newMessage('ROLE_AGENT', `Payment settled on chain, but execution policy refused it (${reasonCode}). Settlement evidence is preserved; the payment will not settle a second time.`),
              timestamp: a2aTimestamp(this.now()),
            },
          };
          this.taskStore.updateIf(task.id, { task: held, taskState: 'TASK_STATE_INPUT_REQUIRED', detail: `policy_deny:${reasonCode}` }, { taskState: 'TASK_STATE_WORKING' });
          return { task: held, events: [{ task: held }], ambiguous: false };
        }
        const decision = auth.decision;
        if (decision.result !== 'ALLOW') {
          const reasonCode = decision.reasonCode;
          const resultLower = decision.result.toLowerCase();
          // Post-settlement refusal: keep every settlement receipt
          // (paymentStatus stays settled, tx hash and digest are
          // preserved) and hold the task INPUT_REQUIRED with the
          // refusal recorded. No second settlement is attempted, and
          // no refund is claimed (none exists).
          const held: Task = {
            ...task,
            status: {
              state: 'TASK_STATE_INPUT_REQUIRED',
              message: this.newMessage('ROLE_AGENT', `Payment settled on chain, but execution policy refused it (${reasonCode}). Settlement evidence is preserved; the payment will not settle a second time.`),
              timestamp: a2aTimestamp(this.now()),
            },
          };
          this.taskStore.updateIf(task.id, { task: held, taskState: 'TASK_STATE_INPUT_REQUIRED', detail: `policy_${resultLower}:${reasonCode}` }, { taskState: 'TASK_STATE_WORKING' });
          return { task: held, events: [{ task: held }], ambiguous: false };
        }
      }
      ({ task: completed, events } = this.executeSkill(task, skillId, inputText));
    } catch (e) {
      // The skill threw AFTER the payment settled: the durable record
      // already says settled + INPUT_REQUIRED, which is exactly the
      // recoverable state — a resubmission re-verifies the chain
      // evidence and completes from it without settling again. Leave
      // the task there with a clear reason instead of failing it.
      const waiting: Task = {
        ...task,
        status: {
          state: 'TASK_STATE_INPUT_REQUIRED',
          message: this.newMessage(
            'ROLE_AGENT',
            `Payment settled (tx=${settle.transaction}) but the skill could not run (${(e as Error).message}). Resubmit the same signed payload to recover the task; the payment will not settle a second time.`,
          ),
          timestamp: a2aTimestamp(this.now()),
        },
      };
      // Conditional write: a cancel that landed while the skill ran
      // must win — the recoverable record is only written while the
      // task still awaits payment.
      const waitingWritten = this.taskStore.updateIf(
        task.id,
        {
          task: waiting,
          taskState: 'TASK_STATE_INPUT_REQUIRED',
          paymentStatus: 'settled',
          detail: `skill execution failed after settlement: ${(e as Error).message} — settled+INPUT_REQUIRED, resubmission allowed, no second settle`,
        },
        { taskState: 'TASK_STATE_WORKING' },
      );
      if (waitingWritten === null) {
        const stored = this.taskStore.get(task.id);
        const storedTask = stored ? this.taskStore.taskOf(stored) : null;
        const current = storedTask ?? task;
        return { task: current, events: [{ task: current }], ambiguous: false };
      }
      return { task: waiting, events: [{ task: waiting }], ambiguous: true };
    }
    // The receipts ride on the final task's status message metadata (a2a-x402 §5.2 step 6).
    const withReceipts: Task = {
      ...completed,
      status: {
        ...completed.status,
        message: this.newMessage('ROLE_AGENT', `${getA2ASkill(skillId)?.name ?? skillId} completed — payment settled on Concordium Testnet.`, {
          'x402.payment.status': 'payment-submitted',
          'x402.payment.receipts': [receipt],
        }),
      },
    };
    // Conditional completion: only the writer that still finds the task
    // awaiting payment wins. A cancel that landed between the re-read
    // above and this write loses nothing — the payment stays recorded
    // settled and the task stays canceled.
    const written = this.taskStore.updateIf(
      task.id,
      {
        task: withReceipts,
        taskState: 'TASK_STATE_COMPLETED',
        paymentStatus: 'settled',
        detail: `skill ${skillId} completed after settlement tx=${settle.transaction} (${chainEvidence})`,
      },
      { taskState: 'TASK_STATE_WORKING', paymentStatus: 'settled' },
    );
    if (written === null) {
      const stored = this.taskStore.get(task.id);
      const storedTask = stored ? this.taskStore.taskOf(stored) : null;
      const current = storedTask ?? task;
      return { task: current, events: [{ task: current }], ambiguous: false };
    }
    return { task: withReceipts, events, ambiguous: false };
  }

  /**
   * Handle a payment submission for an existing task, holding that
   * task's submission lock. The record is re-read inside the lock, so
   * a concurrent submission that waited here sees the first one's
   * outcome: a task that completed meanwhile is terminal and the
   * submission is refused; a task still awaiting payment proceeds as a
   * sequential retry. The claim from "awaiting payment" forward is a
   * conditional store update — only the writer whose read is still
   * current wins, which also serializes writers from other processes
   * sharing the state DB.
   */
  private async processPaymentSubmission(
    message: A2AMessage,
    payload: PaymentPayload,
    callerAgentId: string,
    callerWalletId: string | null,
  ): Promise<{ task: Task; events: StreamEvent[] }> {
    const taskId = message.taskId as string;
    const record = this.taskStore.get(taskId);
    if (!record || record.providerAgentId !== this.agentId) {
      throw Object.assign(new Error(`task not found: ${taskId}`), { code: A2A_ERRORS.TASK_NOT_FOUND });
    }
    const task = this.taskStore.taskOf(record);
    if (!task) throw new Error(`stored task ${taskId} is corrupt`);
    if (isTerminalTaskState(task.status.state)) {
      throw Object.assign(new Error(`task ${taskId} is in terminal state ${task.status.state} and cannot accept further messages`), {
        code: A2A_ERRORS.INVALID_PARAMS,
      });
    }
    const withHistory: Task = { ...task, history: [...(task.history ?? []), message] };
    // A payment submission is accepted while the task awaits payment.
    // paymentStatus 'required' = never submitted; 'submitted' = a
    // previous submission ended ambiguously (settle threw, or the
    // chain evidence was missing / not yet finalized) and the client
    // is resubmitting the same payload so the server can verify it
    // again. A resubmission re-checks the chain for a finalized
    // settlement before settling again, so it never pays twice.
    // paymentStatus 'settled' = the payment settled and was
    // chain-verified, but the skill never ran (execution threw, or the
    // process stopped between settlement and completion): the same
    // payload may be resubmitted to recover the task from the chain
    // evidence — never settled a second time. A settled task
    // resubmitted with a DIFFERENT payload is refused: the recorded
    // settlement belongs to the original digest.
    if (
      task.status.state !== 'TASK_STATE_INPUT_REQUIRED' ||
      (record.paymentStatus !== 'required' && record.paymentStatus !== 'submitted' && record.paymentStatus !== 'settled')
    ) {
      throw Object.assign(new Error(`task ${taskId} is not awaiting payment (state ${task.status.state}, payment ${record.paymentStatus})`), {
        code: A2A_ERRORS.INVALID_PARAMS,
      });
    }
    if (record.paymentStatus === 'settled') {
      if (!record.paymentDigest || a2aPaymentDigest(payload) !== record.paymentDigest) {
        throw Object.assign(new Error(`task ${taskId} is already settled for a different payment — resubmit the original signed payload to recover it`), {
          code: A2A_ERRORS.INVALID_PARAMS,
        });
      }
    }
    // Conditional claim: only the writer that still sees the exact
    // payment status it read may move the task forward. A settled task
    // keeps its 'settled' marker through recovery — flipping it to
    // 'submitted' would lose the knowledge that the payment already
    // settled if the process stopped mid-recovery.
    const claimed = this.taskStore.updateIf(
      taskId,
      {
        task: withHistory,
        detail: 'payment payload submitted by the caller',
        paymentStatus: record.paymentStatus === 'required' ? 'submitted' : record.paymentStatus,
      },
      { taskState: 'TASK_STATE_INPUT_REQUIRED', paymentStatus: record.paymentStatus },
    );
    if (claimed === null) {
      const fresh = this.taskStore.get(taskId);
      throw Object.assign(
        new Error(`task ${taskId} is not awaiting payment (state ${fresh?.taskState ?? 'unknown'}, payment ${fresh?.paymentStatus ?? 'unknown'} — a concurrent submission moved it)`),
        { code: A2A_ERRORS.INVALID_PARAMS },
      );
    }
    const verified = await this.verifyPaymentAndExecute(withHistory, payload, callerAgentId, callerWalletId);
    return { task: verified.task, events: verified.events };
  }

  // ── SendMessage ───────────────────────────────────────────────────────────

  private async processSendMessage(
    params: SendMessageParams,
  ): Promise<{ task: Task; events: StreamEvent[] }> {
    const message = params.message;
    const metadata = message.metadata ?? {};
    const skillId = typeof metadata[A2A_SKILL_ID_KEY] === 'string' ? (metadata[A2A_SKILL_ID_KEY] as string) : 'echo';
    const callerAgentId =
      typeof metadata[A2A_CALLER_AGENT_ID_KEY] === 'string' ? (metadata[A2A_CALLER_AGENT_ID_KEY] as string) : 'unknown';
    const callerWalletId =
      typeof metadata[A2A_CALLER_WALLET_ID_KEY] === 'string' ? (metadata[A2A_CALLER_WALLET_ID_KEY] as string) : null;

    // Continuation of an existing task.
    if (typeof message.taskId === 'string' && message.taskId.length > 0) {
      const record = this.taskStore.get(message.taskId);
      if (!record || record.providerAgentId !== this.agentId) throw Object.assign(new Error(`task not found: ${message.taskId}`), { code: A2A_ERRORS.TASK_NOT_FOUND });
      const task = this.taskStore.taskOf(record);
      if (!task) throw new Error(`stored task ${message.taskId} is corrupt`);
      if (isTerminalTaskState(task.status.state)) {
        throw Object.assign(new Error(`task ${message.taskId} is in terminal state ${task.status.state} and cannot accept further messages`), {
          code: A2A_ERRORS.INVALID_PARAMS,
        });
      }
      const history = [...(task.history ?? []), message];
      const withHistory: Task = { ...task, history };

      const rejected = parsePaymentRejected(metadata);
      if (rejected) {
        const failed = this.failTask(
          { ...withHistory, status: task.status },
          `payment rejected by the caller: ${rejected.reason}`,
          `caller rejected the payment: ${rejected.reason}`,
          'failed',
        );
        return failed;
      }

      const submitted = parsePaymentSubmitted(metadata);
      if (submitted) {
        // Payment submissions for one task are serialized: a second
        // submission waits for the first to finish, then re-reads the
        // record inside the lock.
        return this.withTaskLock(message.taskId, () =>
          this.processPaymentSubmission(message, submitted.payload, callerAgentId, callerWalletId),
        );
      }

      // Any other message on an interrupted task: record it, stay interrupted.
      this.taskStore.update(task.id, { task: withHistory, detail: 'message recorded; task still awaiting input' });
      return { task: withHistory, events: [{ task: withHistory }] };
    }

    // New task.
    const skill = getA2ASkill(skillId);
    const taskId = randomUUID();
    const contextId = message.contextId ?? randomUUID();
    const baseTask: Task = {
      id: taskId,
      contextId,
      status: { state: 'TASK_STATE_SUBMITTED', timestamp: a2aTimestamp(this.now()) },
      history: [message],
    };
    // Scoped-credential gate: when wired, caller identity is proven by a
    // credential bound to this provider, and the claimed caller must be the
    // credential subject.
    if (this.credentialVerifier) {
      const token = typeof metadata['agenttrust.credential'] === 'string' ? (metadata['agenttrust.credential'] as string) : '';
      const verdict = token === '' ? null : this.credentialVerifier(token, {
        audienceAgentId: this.agentId, action: 'task.send', resource: `task/${skillId}`, network: this.network,
      });
      if (!verdict || !verdict.ok || verdict.subjectAgentId !== callerAgentId) {
        const denied: Task = {
          ...baseTask,
          status: {
            state: 'TASK_STATE_FAILED',
            message: this.newMessage('ROLE_AGENT', `Caller identity rejected: ${verdict?.reason ?? 'credential_required'}. No task was executed.`),
            timestamp: a2aTimestamp(this.now()),
          },
        };
        this.taskStore.create({ task: denied, callerAgentId, providerAgentId: this.agentId, walletId: callerWalletId, skillId, paymentStatus: 'failed' });
        return { task: denied, events: [{ task: denied }] };
      }
    }
    if (!skill) {
      const rejected: Task = {
        ...baseTask,
        status: {
          state: 'TASK_STATE_REJECTED',
          message: this.newMessage('ROLE_AGENT', `Unknown skill "${skillId}". Available skills: echo (free), reverse_text (paid, 1 µCCD).`),
          timestamp: a2aTimestamp(this.now()),
        },
      };
      this.taskStore.create({
        task: rejected,
        callerAgentId,
        providerAgentId: this.agentId,
        walletId: callerWalletId,
        skillId,
        paymentStatus: 'not_required',
      });
      return { task: rejected, events: [{ task: rejected }] };
    }

    if (!isPaidSkill(skill)) {
      // Free skill: execute immediately. No payment step is ever offered.
      this.taskStore.create({
        task: baseTask,
        callerAgentId,
        providerAgentId: this.agentId,
        walletId: callerWalletId,
        skillId,
        paymentStatus: 'not_required',
      });
      const inputText = partText(message.parts);
      // Claim before executing: only the writer that moves SUBMITTED →
      // WORKING runs the skill (a concurrent cancel wins instead).
      const claimed = this.taskStore.updateIf(
        taskId,
        { task: { ...baseTask, status: { state: 'TASK_STATE_WORKING', timestamp: a2aTimestamp(this.now()) } }, taskState: 'TASK_STATE_WORKING', detail: `skill ${skill.id} execution claimed (free)` },
        { taskState: 'TASK_STATE_SUBMITTED' },
      );
      if (claimed === null) {
        const stored = this.taskStore.get(taskId);
        const current = stored ? (this.taskStore.taskOf(stored) ?? baseTask) : baseTask;
        return { task: current, events: [{ task: current }] };
      }
      const { task: completed, events } = this.executeSkill(baseTask, skill.id, inputText);
      this.taskStore.updateIf(
        taskId,
        { task: completed, taskState: 'TASK_STATE_COMPLETED', detail: `skill ${skill.id} completed (free)` },
        { taskState: 'TASK_STATE_WORKING' },
      );
      return { task: completed, events: [{ task: baseTask }, ...events] };
    }

    // Paid skill: demand payment before executing.
    if (!this.payTo || !this.feePayer) {
      const failed: Task = {
        ...baseTask,
        status: {
          state: 'TASK_STATE_FAILED',
          message: this.newMessage('ROLE_AGENT', `Paid skill "${skill.id}" is unavailable: the provider agent has no funded on-chain account or no facilitator sponsor configured. No payment was requested.`),
          timestamp: a2aTimestamp(this.now()),
        },
      };
      this.taskStore.create({
        task: failed,
        callerAgentId,
        providerAgentId: this.agentId,
        walletId: callerWalletId,
        skillId,
        paymentStatus: 'failed',
      });
      return { task: failed, events: [{ task: failed }] };
    }
    let requirements: PaymentRequirements;
    try {
      requirements = buildPaymentRequirements({
        payTo: this.payTo,
        amountMicroCcd: skill.priceMicroCcd as string,
        resourceUrl: this.taskResourceUrl(taskId),
        network: this.network,
        feePayer: this.feePayer,
        maxTimeoutSeconds: DEFAULT_MAX_TIMEOUT_SECONDS,
      });
    } catch (e) {
      const failed: Task = {
        ...baseTask,
        status: {
          state: 'TASK_STATE_FAILED',
          message: this.newMessage('ROLE_AGENT', `Paid skill "${skill.id}" is unavailable: ${(e as Error).message}. No payment was requested.`),
          timestamp: a2aTimestamp(this.now()),
        },
      };
      this.taskStore.create({
        task: failed,
        callerAgentId,
        providerAgentId: this.agentId,
        walletId: callerWalletId,
        skillId,
        paymentStatus: 'failed',
      });
      return { task: failed, events: [{ task: failed }] };
    }
    const awaiting: Task = {
      ...baseTask,
      status: {
        state: 'TASK_STATE_INPUT_REQUIRED',
        message: this.newMessage(
          'ROLE_AGENT',
          `Payment is required: ${skill.priceMicroCcd} µCCD to ${this.payTo} (x402, exact scheme, Concordium Testnet). Pay with your dedicated agent wallet, then resubmit the signed payment payload with the same task id.`,
          buildPaymentRequiredMetadata(requirements),
        ),
        timestamp: a2aTimestamp(this.now()),
      },
    };
    this.taskStore.create({
      task: awaiting,
      callerAgentId,
      providerAgentId: this.agentId,
      walletId: callerWalletId,
      skillId,
      paymentStatus: 'required',
      requirementsJson: JSON.stringify(requirements),
    });
    return { task: awaiting, events: [{ task: awaiting }] };
  }

  // ── JSON-RPC dispatch ─────────────────────────────────────────────────────

  private async dispatch(req: JsonRpcRequest, rpcCtx: { authenticated: boolean } = { authenticated: false }): Promise<JsonRpcResponse> {
    const id = req.id ?? null;
    try {
      switch (req.method) {
        case 'SendMessage': {
          const problem = validateMessage((req.params as SendMessageParams | undefined)?.message);
          if (problem) return rpcError(id, A2A_ERRORS.INVALID_PARAMS, problem);
          const { task } = await this.processSendMessage(req.params as SendMessageParams);
          return rpcResult(id, { task });
        }
        case 'GetTask': {
          const params = req.params as { id?: unknown } | undefined;
          if (typeof params?.id !== 'string' || params.id.length === 0) {
            return rpcError(id, A2A_ERRORS.INVALID_PARAMS, 'GetTask requires params.id');
          }
          const record = this.taskStore.get(params.id);
          if (!record || record.providerAgentId !== this.agentId) {
            return rpcError(id, A2A_ERRORS.TASK_NOT_FOUND, `task not found: ${params.id}`, errorInfo('TASK_NOT_FOUND'));
          }
          const task = this.taskStore.taskOf(record);
          if (!task) return rpcError(id, A2A_ERRORS.INTERNAL_ERROR, `stored task ${params.id} is corrupt`);
          return rpcResult(id, task);
        }
        case 'ListTasks': {
          const params = (req.params ?? {}) as { contextId?: string; status?: TaskState; pageSize?: number; pageToken?: string; providerAgentId?: string };
          const pageSize = Math.min(Math.max(typeof params.pageSize === 'number' ? params.pageSize : 50, 1), 200);
          const offset = params.pageToken ? Number.parseInt(params.pageToken, 10) : 0;
          const safeOffset = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
          // Provider scoping: a caller sees only this provider's
          // tasks. The bearer token authenticates the caller as this
          // provider — it never widens the scope, so an explicit
          // filter for another provider is refused whether or not the
          // request is authenticated.
          const requestedProvider = typeof params.providerAgentId === 'string' ? params.providerAgentId : undefined;
          if (requestedProvider !== undefined && requestedProvider !== this.agentId) {
            return rpcError(id, A2A_ERRORS.UNAUTHORIZED, 'cross-provider listing is not allowed', errorInfo('UNAUTHORIZED'));
          }
          // The official @a2a-js/sdk serialises an unset status filter as
          // "UNRECOGNIZED" (and the proto zero value is TASK_STATE_UNSPECIFIED).
          // Both mean "no filter" — filtering literally on them would return
          // zero tasks for the SDK's default listTasks({}) call. The cast is
          // needed because 'UNRECOGNIZED' is not a member of TaskState.
          const statusFilter =
            (params.status as string) === 'UNRECOGNIZED' || params.status === 'TASK_STATE_UNSPECIFIED'
              ? undefined
              : params.status;
          const { records, total } = this.taskStore.list({
            contextId: params.contextId,
            providerAgentId: this.agentId,
            taskState: statusFilter,
            limit: pageSize,
            offset: safeOffset,
          });
          const tasks: Task[] = [];
          for (const r of records) {
            const t = this.taskStore.taskOf(r);
            if (t) tasks.push(t);
          }
          const result: ListTasksResult = {
            tasks,
            pageSize,
            totalSize: total,
            ...(safeOffset + pageSize < total ? { nextPageToken: String(safeOffset + pageSize) } : {}),
          };
          return rpcResult(id, result);
        }
        case 'CancelTask': {
          const params = req.params as { id?: unknown } | undefined;
          if (typeof params?.id !== 'string' || params.id.length === 0) {
            return rpcError(id, A2A_ERRORS.INVALID_PARAMS, 'CancelTask requires params.id');
          }
          const record = this.taskStore.get(params.id);
          if (!record || record.providerAgentId !== this.agentId) {
            return rpcError(id, A2A_ERRORS.TASK_NOT_FOUND, `task not found: ${params.id}`, errorInfo('TASK_NOT_FOUND'));
          }
          const task = this.taskStore.taskOf(record);
          if (!task) return rpcError(id, A2A_ERRORS.INTERNAL_ERROR, `stored task ${params.id} is corrupt`);
          if (isTerminalTaskState(task.status.state)) {
            return rpcError(id, A2A_ERRORS.TASK_NOT_CANCELABLE, `task ${params.id} is already ${task.status.state}`, errorInfo('TASK_NOT_CANCELABLE'));
          }
          const canceled: Task = {
            ...task,
            status: {
              state: 'TASK_STATE_CANCELED',
              message: this.newMessage('ROLE_AGENT', 'Task canceled by the client.'),
              timestamp: a2aTimestamp(this.now()),
            },
          };
          // Conditional cancel: only the writer that still finds the
          // task non-terminal wins. A completion that landed between
          // the read above and this write is never overwritten — the
          // cancel loses and the winning state is reported instead.
          const written = this.taskStore.updateIf(
            params.id,
            {
              task: canceled,
              taskState: 'TASK_STATE_CANCELED',
              // A payment that was never submitted dies with the task:
              // 'required' becomes 'failed' so the record never reads as
              // still awaiting payment. A 'submitted' or 'settled' payment
              // is left alone — its outcome lives with the facilitator /
              // chain record, not the cancellation.
              ...(record.paymentStatus === 'required' ? { paymentStatus: 'failed' as const } : {}),
              detail: 'canceled by the client (a settled payment, if any, remains recorded with the facilitator)',
            },
            { taskState: ['TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING', 'TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_AUTH_REQUIRED'] },
          );
          if (written === null) {
            const fresh = this.taskStore.get(params.id);
            const freshTask = fresh ? this.taskStore.taskOf(fresh) : null;
            if (freshTask && freshTask.status.state === 'TASK_STATE_CANCELED') return rpcResult(id, freshTask);
            return rpcError(id, A2A_ERRORS.TASK_NOT_CANCELABLE, `task ${params.id} is already ${fresh?.taskState ?? 'terminal'}`, errorInfo('TASK_NOT_CANCELABLE'));
          }
          return rpcResult(id, canceled);
        }
        case 'GetExtendedAgentCard':
          return rpcError(id, A2A_ERRORS.UNSUPPORTED_OPERATION, 'extended agent card is not configured', errorInfo('EXTENDED_AGENT_CARD_NOT_CONFIGURED'));
        case 'CreateTaskPushNotificationConfig':
        case 'GetTaskPushNotificationConfig':
        case 'ListTaskPushNotificationConfigs':
        case 'DeleteTaskPushNotificationConfig':
          return rpcError(id, A2A_ERRORS.PUSH_NOTIFICATION_NOT_SUPPORTED, 'push notifications are not supported by this agent', errorInfo('PUSH_NOTIFICATION_NOT_SUPPORTED'));
        default:
          return rpcError(id, A2A_ERRORS.METHOD_NOT_FOUND, `method not found: ${req.method}`);
      }
    } catch (e) {
      const code = (e as { code?: unknown })?.code;
      if (typeof code === 'number') {
        return rpcError(id, code, (e as Error).message);
      }
      return rpcError(id, A2A_ERRORS.INTERNAL_ERROR, (e as Error).message ?? 'internal error');
    }
  }

  private async dispatchStreaming(
    req: JsonRpcRequest,
    send: (event: StreamEvent) => void,
  ): Promise<JsonRpcResponse | null> {
    // SendStreamingMessage and SubscribeToTask share the SSE path.
    if (req.method === 'SubscribeToTask') {
      const params = req.params as { id?: unknown } | undefined;
      if (typeof params?.id !== 'string' || params.id.length === 0) {
        return rpcError(req.id ?? null, A2A_ERRORS.INVALID_PARAMS, 'SubscribeToTask requires params.id');
      }
      const record = this.taskStore.get(params.id);
      if (!record || record.providerAgentId !== this.agentId) {
        return rpcError(req.id ?? null, A2A_ERRORS.TASK_NOT_FOUND, `task not found: ${params.id}`, errorInfo('TASK_NOT_FOUND'));
      }
      const task = this.taskStore.taskOf(record);
      if (!task) return rpcError(req.id ?? null, A2A_ERRORS.INTERNAL_ERROR, `stored task ${params.id} is corrupt`);
      if (isTerminalTaskState(task.status.state)) {
        return rpcError(req.id ?? null, A2A_ERRORS.UNSUPPORTED_OPERATION, `task ${params.id} is already ${task.status.state}`, errorInfo('UNSUPPORTED_OPERATION'));
      }
      send({ task });
      return null; // stream closes after the current task (no live push bus)
    }
    if (req.method !== 'SendStreamingMessage') {
      return rpcError(req.id ?? null, A2A_ERRORS.METHOD_NOT_FOUND, `method not found: ${req.method}`);
    }
    const problem = validateMessage((req.params as SendMessageParams | undefined)?.message);
    if (problem) return rpcError(req.id ?? null, A2A_ERRORS.INVALID_PARAMS, problem);
    try {
      const { events } = await this.processSendMessage(req.params as SendMessageParams);
      for (const event of events) send(event);
      return null;
    } catch (e) {
      const code = (e as { code?: unknown })?.code;
      if (typeof code === 'number') return rpcError(req.id ?? null, code, (e as Error).message);
      return rpcError(req.id ?? null, A2A_ERRORS.INTERNAL_ERROR, (e as Error).message ?? 'internal error');
    }
  }

  // ── HTTP layer ────────────────────────────────────────────────────────────

  private async readJsonBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      total += buf.length;
      if (total > MAX_JSON_BODY_BYTES) throw new Error('request body exceeds 1 MiB');
      chunks.push(buf);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (text.trim().length === 0) throw new Error('empty request body');
    return JSON.parse(text);
  }

  private sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    sendJson(res, status, body, headers);
  }

  private sendSseEvent(res: ServerResponse, payload: unknown): void {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  }

  /**
   * True when this request targets this server's surface: the per-agent
   * AgentCard, the per-agent JSON-RPC endpoint, or the durable-task read
   * API. The pairing server mounts this server by delegating exactly
   * these requests to `requestListener`; anything else stays a pairing
   * route (or the pairing server's own 404). The method check is left
   * to `handle` — a wrong-method request on a matched path still gets
   * this server's 404 rather than leaking into pairing routes.
   */
  handlesRequest(req: IncomingMessage): boolean {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    if (path === `${this.basePath}/.well-known/agent-card.json`) return true;
    if (path === `${this.basePath}/jsonrpc`) return true;
    if (path === '/api/a2a/tasks') return true;
    if (/^\/api\/a2a\/tasks\/[^/]+$/.test(path)) return true;
    return false;
  }

  /** node:http request listener. Returns true when the request was handled. */
  readonly requestListener = (req: IncomingMessage, res: ServerResponse): void => {
    void this.handle(req, res).catch((e) => {
      if (!res.headersSent) this.sendJson(res, 500, { ok: false, error: 'internal_error', message: (e as Error).message });
      else {
        try {
          res.end();
        } catch {
          /* already closed */
        }
      }
    });
  };

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;

    // AgentCard discovery (per-agent well-known path; never the root CIS-8004 path).
    if (req.method === 'GET' && path === `${this.basePath}/.well-known/agent-card.json`) {
      res.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'max-age=300',
        etag: this.cardEtag,
        'a2a-version': '1.0',
      });
      res.end(this.cardJson);
      return;
    }

    // AgentTrust durable-task read API (shared with the pairing-server mount).
    if (this.tasksHandler(req, res)) return;

    // JSON-RPC 2.0 (+ SSE streaming).
    if (req.method === 'POST' && path === `${this.basePath}/jsonrpc`) {
      const contentType = String(req.headers['content-type'] ?? '');
      if (!contentType.startsWith('application/json')) {
        this.sendJson(res, 400, rpcError(null, A2A_ERRORS.INVALID_REQUEST, 'Content-Type must be application/json'));
        return;
      }
      const version = req.headers['a2a-version'];
      if (typeof version === 'string' && version !== '1.0') {
        this.sendJson(res, 400, rpcError(null, A2A_ERRORS.INTERNAL_ERROR, `unsupported A2A-Version: ${version}`));
        return;
      }
      let body: unknown;
      try {
        body = await this.readJsonBody(req);
      } catch (e) {
        this.sendJson(res, 400, rpcError(null, A2A_ERRORS.PARSE_ERROR, `invalid JSON: ${(e as Error).message}`));
        return;
      }
      if (!isRecord(body) || body['jsonrpc'] !== '2.0' || typeof body['method'] !== 'string') {
        this.sendJson(res, 400, rpcError(null, A2A_ERRORS.INVALID_REQUEST, 'request must be a JSON-RPC 2.0 object with a method'));
        return;
      }
      const rpcReq = body as unknown as JsonRpcRequest;
      // Task-API gate: when a token is configured, every JSON-RPC call
      // on this endpoint must carry it (constant-time comparison). The
      // AgentCard stays public — it is served by a separate branch
      // above, never here. The presented token is never logged.
      const authenticated = this.taskToken !== null && bearerMatchesToken(req, this.taskToken);
      if (this.taskToken !== null && !authenticated) {
        this.sendJson(res, 401, rpcError(rpcReq.id ?? null, A2A_ERRORS.UNAUTHORIZED, 'task API requires a valid bearer token'));
        return;
      }
      const rpcCtx = { authenticated };
      const isStreaming = rpcReq.method === 'SendStreamingMessage' || rpcReq.method === 'SubscribeToTask';
      if (!isStreaming) {
        const response = await this.dispatch(rpcReq, rpcCtx);
        this.sendJson(res, 200, response);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const send = (event: StreamEvent): void => {
        this.sendSseEvent(res, { jsonrpc: '2.0', id: rpcReq.id ?? null, result: event });
      };
      const error = await this.dispatchStreaming(rpcReq, send);
      if (error) {
        this.sendSseEvent(res, error);
      }
      res.end();
      return;
    }

    this.sendJson(res, 404, { ok: false, error: 'not_found', path });
  }
}

/** Build an A2AServer for one provider agent (convenience constructor). */
export function createA2AServer(opts: A2AServerOptions): A2AServer {
  return new A2AServer(opts);
}
