/**
 * AgentTrust A2A client (v1.0, JSON-RPC 2.0 binding, no SDK).
 *
 * Discovers a provider agent (fetches + validates its AgentCard), sends
 * tasks (SendMessage), monitors status (GetTask / streaming), and receives
 * results (Artifacts). For paid skills it runs the a2a-x402 v0.2 standalone
 * flow: on a payment-required response it pays through the injected
 * `A2APaymentExecutor` (the existing AgentTrust payment path — the calling
 * agent's dedicated wallet, readiness gate + spending policy enforced) and
 * resubmits the signed payload with the same task id.
 *
 * The client sends `A2A-Version: 1.0` and `A2A-Extensions:
 * <a2a-x402 URI>` on every JSON-RPC call (the extension is activated for
 * paid skills). It verifies the provider's card (required fields + the
 * skill it intends to call + the x402 extension declaration for paid
 * skills) before sending a task — a card that fails validation is refused,
 * never trusted.
 *
 * No payment is ever fabricated here: if the payment executor refuses, the
 * client sends the a2a-x402 payment-rejected message and returns the
 * failed task. If the server's verification is ambiguous (the task stays
 * INPUT_REQUIRED after resubmission), the client returns that task as-is
 * and lets the caller decide — it never claims the payment settled.
 */

import { randomUUID } from 'node:crypto';
import type { AgentCard, JsonRpcResponse, ListTasksResult, SendMessageResult, StreamEvent, Task } from './types.js';
import { A2A_VERSION } from './types.js';
import { validateAgentCard } from './agentCard.js';
import {
  A2A_X402_EXTENSION_URI,
  buildPaymentRejectedMetadata,
  buildPaymentSubmittedMetadata,
  parsePaymentRequired,
  parseReceipts,
  type X402PaymentReceipt,
} from './x402Extension.js';
import type { A2APaymentExecutor, A2AAgentIdentity } from './payment.js';
import { A2A_CALLER_AGENT_ID_KEY, A2A_CALLER_WALLET_ID_KEY, A2A_SKILL_ID_KEY } from './types.js';
import type { PaymentRequirements } from '@x402/core/types';

export interface A2AClientOptions {
  /** Per-agent base URL, e.g. "http://127.0.0.1:4020/a2a/agents/1004" (no trailing slash). */
  baseUrl: string;
  /** Pre-fetched card (skips the discovery fetch). */
  card?: AgentCard;
  /** Fetch implementation (defaults to the global fetch). Injected for tests. */
  fetchFn?: typeof fetch;
  /** Per-request timeout (ms). Default 30_000. */
  timeoutMs?: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export class A2AClient {
  readonly baseUrl: string;
  readonly card: AgentCard | null;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: A2AClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.card = opts.card ?? null;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
  }

  /** Fetch + validate the provider's AgentCard. Throws on any problem. */
  async discoverCard(): Promise<AgentCard> {
    const url = `${this.baseUrl}/.well-known/agent-card.json`;
    const res = await this.fetchWithTimeout(url, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`agent card fetch failed: HTTP ${res.status} at ${url}`);
    const card: unknown = await res.json();
    const problems = validateAgentCard(card);
    if (problems.length > 0) {
      throw new Error(`agent card invalid: ${problems.join('; ')}`);
    }
    return card as AgentCard;
  }

  /** The JSON-RPC endpoint, from the card when known, else the base convention. */
  jsonRpcUrl(): string {
    const fromCard = this.card?.supportedInterfaces?.[0]?.url;
    return typeof fromCard === 'string' && fromCard.length > 0 ? fromCard : `${this.baseUrl}/jsonrpc`;
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.timeoutMs);
    try {
      return await this.fetchFn(url, { ...init, signal: ac.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private async rpc(method: string, params: unknown): Promise<unknown> {
    const body: Record<string, unknown> = {
      jsonrpc: '2.0',
      id: randomUUID(),
      method,
      params,
    };
    const res = await this.fetchWithTimeout(this.jsonRpcUrl(), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'a2a-version': A2A_VERSION,
        'a2a-extensions': A2A_X402_EXTENSION_URI,
        accept: 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`A2A ${method} HTTP ${res.status}`);
    const parsed: unknown = await res.json();
    if (!isRecord(parsed) || parsed['jsonrpc'] !== '2.0') throw new Error(`A2A ${method}: malformed JSON-RPC response`);
    const response = parsed as unknown as JsonRpcResponse;
    if (response.error) {
      const err = new Error(`A2A ${method} failed: ${response.error.message} (code ${response.error.code})`) as Error & {
        code?: number;
        data?: unknown;
      };
      err.code = response.error.code;
      err.data = response.error.data;
      throw err;
    }
    return response.result;
  }

  /** Send a message; returns the task (or a bare message) the server produced. */
  async sendMessage(params: {
    text: string;
    skillId?: string;
    taskId?: string;
    contextId?: string;
    callerAgentId?: string;
    callerWalletId?: string;
    metadata?: Record<string, unknown>;
  }): Promise<SendMessageResult> {
    const metadata: Record<string, unknown> = { ...(params.metadata ?? {}) };
    if (params.skillId !== undefined) metadata[A2A_SKILL_ID_KEY] = params.skillId;
    if (params.callerAgentId !== undefined) metadata[A2A_CALLER_AGENT_ID_KEY] = params.callerAgentId;
    if (params.callerWalletId !== undefined) metadata[A2A_CALLER_WALLET_ID_KEY] = params.callerWalletId;
    const message: Record<string, unknown> = {
      messageId: randomUUID(),
      role: 'ROLE_USER',
      parts: [{ text: params.text }],
      metadata,
    };
    if (params.taskId !== undefined) message['taskId'] = params.taskId;
    if (params.contextId !== undefined) message['contextId'] = params.contextId;
    const result = (await this.rpc('SendMessage', { message })) as SendMessageResult;
    if (!isRecord(result) || (!('task' in result) && !('message' in result))) {
      throw new Error('SendMessage returned neither a task nor a message');
    }
    return result;
  }

  /** Send a message over SSE; yields each StreamEvent, then completes. */
  async *sendMessageStream(params: {
    text: string;
    skillId?: string;
    taskId?: string;
    contextId?: string;
    callerAgentId?: string;
    callerWalletId?: string;
    metadata?: Record<string, unknown>;
  }): AsyncGenerator<StreamEvent, void, void> {
    const metadata: Record<string, unknown> = { ...(params.metadata ?? {}) };
    if (params.skillId !== undefined) metadata[A2A_SKILL_ID_KEY] = params.skillId;
    if (params.callerAgentId !== undefined) metadata[A2A_CALLER_AGENT_ID_KEY] = params.callerAgentId;
    if (params.callerWalletId !== undefined) metadata[A2A_CALLER_WALLET_ID_KEY] = params.callerWalletId;
    const message: Record<string, unknown> = {
      messageId: randomUUID(),
      role: 'ROLE_USER',
      parts: [{ text: params.text }],
      metadata,
    };
    if (params.taskId !== undefined) message['taskId'] = params.taskId;
    if (params.contextId !== undefined) message['contextId'] = params.contextId;
    const body: Record<string, unknown> = {
      jsonrpc: '2.0',
      id: randomUUID(),
      method: 'SendStreamingMessage',
      params: { message },
    };
    const res = await this.fetchWithTimeout(this.jsonRpcUrl(), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'a2a-version': A2A_VERSION,
        'a2a-extensions': A2A_X402_EXTENSION_URI,
        accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`A2A SendStreamingMessage HTTP ${res.status}`);
    if (!res.body) throw new Error('A2A SendStreamingMessage: no response body');
    // Incremental SSE parsing: yield each event as it arrives instead of
    // buffering the whole stream (the stream closes at a terminal state).
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    const emitLines = function* (chunk: string): Generator<string> {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        yield line;
      }
    };
    const handleLine = function* (line: string): Generator<StreamEvent> {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) return;
      const payload: unknown = JSON.parse(trimmed.slice('data:'.length).trim());
      if (!isRecord(payload)) return;
      if (payload['error']) {
        const err = payload['error'] as Record<string, unknown>;
        throw new Error(`A2A SendStreamingMessage failed: ${String(err['message'] ?? 'unknown')} (code ${String(err['code'] ?? '?')})`);
      }
      const result = payload['result'];
      if (isRecord(result)) yield result as unknown as StreamEvent;
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (value) {
        const chunk = decoder.decode(value, { stream: true });
        for (const line of emitLines(chunk)) yield* handleLine(line);
      }
      if (done) break;
    }
    const tail = decoder.decode();
    if (tail) {
      for (const line of emitLines(tail)) yield* handleLine(line);
    }
    if (buffer.trim().length > 0) yield* handleLine(buffer);
  }

  async getTask(id: string): Promise<Task> {
    const result = (await this.rpc('GetTask', { id })) as Task;
    if (!isRecord(result) || typeof result['id'] !== 'string') throw new Error('GetTask returned no task');
    return result;
  }

  async listTasks(params: { contextId?: string; status?: string; pageSize?: number; pageToken?: string } = {}): Promise<ListTasksResult> {
    const result = (await this.rpc('ListTasks', params)) as ListTasksResult;
    if (!isRecord(result) || !Array.isArray(result['tasks'])) throw new Error('ListTasks returned no task list');
    return result;
  }

  async cancelTask(id: string): Promise<Task> {
    const result = (await this.rpc('CancelTask', { id })) as Task;
    if (!isRecord(result) || typeof result['id'] !== 'string') throw new Error('CancelTask returned no task');
    return result;
  }
}

/** Create a client for a provider base URL (card fetched lazily by discoverCard). */
export function createA2AClient(opts: A2AClientOptions): A2AClient {
  return new A2AClient(opts);
}

export interface PaidTaskResult {
  /** The final task (COMPLETED, FAILED, or INPUT_REQUIRED when ambiguous). */
  task: Task;
  /** True when the task completed after a settled payment. */
  paid: boolean;
  /** Settlement receipts from the final task's status message metadata, if any. */
  receipts: X402PaymentReceipt[];
  /** The payment requirement the provider demanded, if any. */
  requirement: PaymentRequirements | null;
}

/**
 * Send a task that may be paid: send → if the server demands payment, pay
 * through the injected executor (the calling agent's dedicated wallet) and
 * resubmit the signed payload with the same task id → return the final task.
 *
 * Refusals are honest: if the payment executor refuses (readiness, policy,
 * caps), the client sends the a2a-x402 payment-rejected message and returns
 * the failed task. If the server's verification is ambiguous (the task
 * stays INPUT_REQUIRED after resubmission), the task is returned as-is —
 * the payment is NOT claimed as settled.
 */
export async function sendTaskWithPayment(
  client: A2AClient,
  opts: {
    text: string;
    skillId: string;
    agent: A2AAgentIdentity;
    walletId?: string;
    payment: A2APaymentExecutor;
  },
): Promise<PaidTaskResult> {
  const first = await client.sendMessage({
    text: opts.text,
    skillId: opts.skillId,
    callerAgentId: opts.agent.agentId,
    callerWalletId: opts.walletId,
  });
  if (!('task' in first)) {
    // The server answered with a bare message, not a task — there is no
    // task to pay for. Fail loudly instead of inventing one.
    throw new Error('paid-task flow: server returned a message, not a task');
  }
  const task = first.task;
  const required = parsePaymentRequired(task.status.message?.metadata);
  if (task.status.state !== 'TASK_STATE_INPUT_REQUIRED' || !required) {
    return { task, paid: false, receipts: [], requirement: null };
  }
  const requirement = required.requirements;
  const resourceUrl = `${client.baseUrl}/tasks/${task.id}`;
  const paid = await opts.payment.pay({
    requirement,
    resourceUrl,
    requestId: randomUUID(),
    agent: opts.agent,
  });
  if (!paid.ok) {
    // Honest rejection: tell the provider the payment was refused, with the reason.
    const rejected = await client.sendMessage({
      text: 'Payment rejected.',
      skillId: opts.skillId,
      taskId: task.id,
      callerAgentId: opts.agent.agentId,
      callerWalletId: opts.walletId,
      metadata: buildPaymentRejectedMetadata(paid.reason),
    });
    const finalTask = 'task' in rejected ? rejected.task : task;
    return { task: finalTask, paid: false, receipts: [], requirement };
  }
  const submitted = await client.sendMessage({
    text: 'Payment submitted.',
    skillId: opts.skillId,
    taskId: task.id,
    callerAgentId: opts.agent.agentId,
    callerWalletId: opts.walletId,
    metadata: buildPaymentSubmittedMetadata(paid.payload),
  });
  if (!('task' in submitted)) {
    // The server answered the payment submission with a bare message.
    // The payment was settled by the executor, but there is no task to
    // confirm it against — fail loudly instead of claiming success.
    throw new Error('paid-task flow: server returned a message, not a task, after payment submission');
  }
  const finalTask = submitted.task;
  const receipts = parseReceipts(finalTask.status.message?.metadata) ?? [];
  const settled = finalTask.status.state === 'TASK_STATE_COMPLETED' && receipts.length > 0;
  return { task: finalTask, paid: settled, receipts, requirement };
}
