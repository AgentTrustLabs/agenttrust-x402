/**
 * A2A protocol tests (`src/a2a/*`): AgentCard v1.0 shape + validation, skill
 * registry (real execution, grapheme-aware reversal), the v1.0 task state
 * machine, a2a-x402 v0.2 metadata round-trips, and the JSON-RPC 2.0 wire
 * surface of a REAL A2AServer over HTTP (dispatch errors, terminal-state
 * rules, streaming, the durable-task read API, and the non-clobbering of
 * the root CIS-8004 well-known path).
 *
 * No payment is settled here: the facilitator stub THROWS on verify/settle,
 * so any settlement attempt fails the test loudly. Free skills complete
 * with a real artifact; paid skills stop at INPUT_REQUIRED.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/a2a-protocol.test.mts
 */

import { createServer } from 'node:http';
import { eq, ok, notOk } from './helpers.mjs';
import { buildAgentTrustAgentCard, validateAgentCard, cardX402Extension, a2aAgentBasePath } from '../src/a2a/agentCard.js';
import { A2A_X402_EXTENSION_URI } from '../src/a2a/x402Extension.js';
import {
  A2A_ERRORS,
  TERMINAL_TASK_STATES,
  isTerminalTaskState,
} from '../src/a2a/types.js';
import { A2A_SKILLS, getA2ASkill, isPaidSkill } from '../src/a2a/skills.js';
import {
  buildPaymentRequiredMetadata,
  buildPaymentSubmittedMetadata,
  buildPaymentRejectedMetadata,
  buildReceiptsMetadata,
  parsePaymentRequired,
  parsePaymentSubmitted,
  parsePaymentRejected,
  parseReceipts,
  X402_PAYMENT_STATUS_KEY,
} from '../src/a2a/x402Extension.js';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import { A2AServer } from '../src/a2a/server.js';
import { createA2AClient } from '../src/a2a/client.js';
import type { PaymentRequirements } from '@x402/core/types';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const PAY_TO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const AGENT_ID = '1004';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

/** Execute a skill by id (throws on unknown id). */
function execSkill(id: string, input: string): { text: string; data: Record<string, unknown> } {
  const skill = getA2ASkill(id);
  if (!skill) throw new Error(`unknown skill: ${id}`);
  return skill.execute(input);
}

// ── AgentCard ───────────────────────────────────────────────────────────────

test('card: v1.0 shape, extension declared required:true, paid skill present when payTo set', () => {
  const card = buildAgentTrustAgentCard({ agentId: AGENT_ID, origin: 'http://127.0.0.1:4020', payTo: PAY_TO });
  eq(validateAgentCard(card).length, 0, `card validates: ${validateAgentCard(card).join('; ')}`);
  ok(!('url' in card), 'card has no top-level url (removed in v1.0)');
  eq(card.supportedInterfaces[0]?.url, 'http://127.0.0.1:4020/a2a/agents/1004/jsonrpc', 'first interface url is the JSON-RPC endpoint');
  eq(card.supportedInterfaces[0]?.protocolBinding, 'JSONRPC', 'first interface binding is JSONRPC');
  const ext = cardX402Extension(card);
  ok(ext.declared, 'a2a-x402 extension declared');
  ok(ext.required, 'a2a-x402 extension required:true');
  eq(ext.uri, A2A_X402_EXTENSION_URI, 'extension URI is the canonical v0.2 URI');
  eq(A2A_X402_EXTENSION_URI, 'https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2', 'extension URI is the v0.2 spec URI');
  const ids = card.skills.map((s) => s.id);
  ok(ids.includes('echo'), 'echo skill advertised');
  ok(ids.includes('reverse_text'), 'reverse_text advertised when payTo is set');
  ok(card.description.includes('paid skills settle via x402'), 'description promises paid settlement only when a paid skill is registered');
  ok(card.capabilities.streaming === true, 'streaming capability declared');
  ok(card.capabilities.pushNotifications === false, 'push notifications declared unsupported');
});

test('card: paid skill NOT advertised without an on-chain payTo account', () => {
  const card = buildAgentTrustAgentCard({ agentId: AGENT_ID, origin: 'http://127.0.0.1:4020', payTo: null });
  const ids = card.skills.map((s) => s.id);
  ok(ids.includes('echo'), 'echo still advertised');
  notOk(ids.includes('reverse_text'), 'reverse_text NOT advertised without payTo');
  notOk(card.description.includes('paid skills settle'), 'description does not promise paid skills when none are registered');
  ok(card.description.includes('no paid skill is registered'), 'description states no paid skill is registered');
  eq(validateAgentCard(card).length, 0, 'card still validates without the paid skill');
});

test('card: validation rejects missing name, empty skills, and a top-level url', () => {
  const card = buildAgentTrustAgentCard({ agentId: AGENT_ID, origin: 'http://127.0.0.1:4020', payTo: PAY_TO });
  const noName = { ...card, name: '' };
  ok(validateAgentCard(noName).some((p) => p.includes('name')), 'missing name rejected');
  const noSkills = { ...card, skills: [] };
  ok(validateAgentCard(noSkills).some((p) => p.includes('skills')), 'empty skills rejected');
  const withUrl = { ...card, url: 'http://127.0.0.1:4020' };
  ok(validateAgentCard(withUrl).some((p) => p.includes('top-level url')), 'top-level url rejected (v1.0 removal)');
  ok(validateAgentCard(null).length > 0, 'null card rejected');
  ok(validateAgentCard('not an object').length > 0, 'non-object card rejected');
});

test('card: per-agent base path is /a2a/agents/<id>', () => {
  eq(a2aAgentBasePath('1004'), '/a2a/agents/1004', 'base path for agent 1004');
  eq(a2aAgentBasePath('agent-1'), '/a2a/agents/agent-1', 'base path for agent-1');
});

// ── skills ──────────────────────────────────────────────────────────────────

test('skills: registry has one free and one paid skill', () => {
  eq(A2A_SKILLS.length, 2, 'two skills registered');
  const echo = getA2ASkill('echo');
  const rev = getA2ASkill('reverse_text');
  ok(echo && !isPaidSkill(echo) && echo.priceMicroCcd === null, 'echo is free (price null)');
  ok(rev && isPaidSkill(rev) && rev.priceMicroCcd === '1', 'reverse_text costs 1 µCCD');
  eq(getA2ASkill('nope'), null, 'unknown skill is null');
});

test('skills: echo returns the input verbatim with real char/word/line stats', () => {
  const out = execSkill('echo', 'hello world\nsecond line');
  eq(out.text, 'hello world\nsecond line', 'echo returns the input verbatim');
  const data = out.data as Record<string, unknown>;
  eq(data['inputChars'], 23, 'echo stats: characters');
  eq(data['inputWords'], 4, 'echo stats: words');
  eq(data['inputLines'], 2, 'echo stats: lines');
});

test('skills: reverse_text reverses by grapheme, not by code unit', () => {
  eq(execSkill('reverse_text', 'abc').text, 'cba', 'ascii reversal');
  // 👨‍👩‍👧 is ONE grapheme (ZWJ sequence); a code-unit reversal would shatter it.
  const family = '👨‍👩‍👧';
  eq(execSkill('reverse_text', `a${family}b`).text, `b${family}a`, 'ZWJ emoji survives reversal as one grapheme');
  // Combining mark: e + U+0301 stays attached to its base letter.
  eq(execSkill('reverse_text', 'éx').text, 'xé', 'combining mark stays attached');
  const data = execSkill('reverse_text', 'abc').data as Record<string, unknown>;
  eq(data['inputChars'], 3, 'reverse stats: input characters');
  eq(data['reversedChars'], 3, 'reverse stats: reversed characters');
});

test('skills: executing an unknown skill id throws', () => {
  let threw = false;
  try {
    execSkill('nope', 'x');
  } catch (e) {
    threw = String((e as Error).message).includes('unknown skill');
  }
  ok(threw, 'executing an unknown skill throws');
});

// ── state machine ───────────────────────────────────────────────────────────

test('state machine: terminal states are exactly COMPLETED/FAILED/CANCELED/REJECTED', () => {
  eq(TERMINAL_TASK_STATES.size, 4, 'four terminal states');
  for (const s of ['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED']) {
    ok(isTerminalTaskState(s), `${s} is terminal`);
  }
  for (const s of ['TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING', 'TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_AUTH_REQUIRED']) {
    notOk(isTerminalTaskState(s), `${s} is not terminal`);
  }
});

// ── x402 metadata round-trips ───────────────────────────────────────────────

const REQUIREMENTS: PaymentRequirements = {
  scheme: 'exact',
  network: CAIP2,
  amount: '1',
  asset: 'ccd:4221332d34e1694168c2a0c0b3fd0f27:CCD',
  payTo: PAY_TO,
  maxTimeoutSeconds: 300,
  extra: { feePayer: FEE_PAYER },
};

test('x402 metadata: payment-required round-trips through status-message metadata', () => {
  const md = buildPaymentRequiredMetadata(REQUIREMENTS);
  eq(md[X402_PAYMENT_STATUS_KEY], 'payment-required', 'status key is payment-required');
  const parsed = parsePaymentRequired(md);
  ok(parsed !== null, 'payment-required parses');
  eq(parsed?.requirements.amount, '1', 'amount survives the round-trip');
  eq(parsed?.requirements.payTo, PAY_TO, 'payTo survives the round-trip');
  eq(parsed?.requirements.network, CAIP2, 'network survives the round-trip');
  eq(parsePaymentRequired({}), null, 'empty metadata is not payment-required');
  eq(parsePaymentRequired({ [X402_PAYMENT_STATUS_KEY]: 'payment-submitted' }), null, 'payment-submitted is not payment-required');
});

test('x402 metadata: submitted / rejected / receipts round-trip', () => {
  const envelope = { x402Version: 2, accepted: REQUIREMENTS, payload: { signedTransaction: 'deadbeef' } };
  const sub = buildPaymentSubmittedMetadata(envelope as never);
  const parsedSub = parsePaymentSubmitted(sub);
  ok(parsedSub !== null, 'payment-submitted parses');
  eq((parsedSub?.payload as Record<string, unknown>)['x402Version'], 2, 'envelope version survives');
  const rej = buildPaymentRejectedMetadata('wallet_not_payment_ready: funded');
  const parsedRej = parsePaymentRejected(rej);
  eq(parsedRej?.reason, 'wallet_not_payment_ready: funded', 'rejection reason survives');
  eq(parsePaymentRejected({}), null, 'empty metadata is not a rejection');
  const receipts = [{ paymentDigest: 'ab'.repeat(32), transaction: 'cd'.repeat(32), block: 51107042, amount: '1', asset: REQUIREMENTS.asset, payTo: PAY_TO, network: CAIP2, settledAt: '2026-11-23T00:00:00.000Z', facilitatorRecordRef: 'ab'.repeat(32) }];
  const recMd = buildReceiptsMetadata(receipts);
  const parsedRec = parseReceipts(recMd);
  eq(parsedRec?.length, 1, 'one receipt round-trips');
  eq(parsedRec?.[0]?.transaction, 'cd'.repeat(32), 'receipt tx hash survives');
  eq(parsedRec?.[0]?.block, 51107042, 'receipt block survives');
  eq(parseReceipts({}), null, 'empty metadata has no receipts');
});

// ── server over real HTTP ───────────────────────────────────────────────────

async function startTestServer(): Promise<{
  url: string;
  baseUrl: string;
  close: () => Promise<void>;
  store: A2ATaskStore;
}> {
  // Bind first (ephemeral port), then build the card with the real origin —
  // the card carries the JSON-RPC URL, so it must know the bound port.
  const httpServer = createServer();
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;
  const card = buildAgentTrustAgentCard({ agentId: AGENT_ID, origin, payTo: PAY_TO });
  const store = new A2ATaskStore({ path: ':memory:' });
  // The facilitator stub THROWS on verify/settle: no settlement is ever
  // attempted in this test file, and an accidental call must fail loudly.
  const facilitator = {
    async verify(): Promise<never> {
      throw new Error('test facilitator: verify must not be called in the protocol test');
    },
    async settle(): Promise<never> {
      throw new Error('test facilitator: settle must not be called in the protocol test');
    },
    async getSupported() {
      return { kinds: [] };
    },
  } as never;
  const server = new A2AServer({
    agentId: AGENT_ID,
    agentCard: card,
    basePath: a2aAgentBasePath(AGENT_ID),
    taskStore: store,
    facilitator,
    payTo: PAY_TO,
    feePayer: FEE_PAYER,
    network: CAIP2,
  });
  httpServer.on('request', server.requestListener);
  return {
    url: origin,
    baseUrl: `${origin}${a2aAgentBasePath(AGENT_ID)}`,
    close: () =>
      new Promise<void>((resolve) => {
        httpServer.close(() => {
          store.close();
          resolve();
        });
      }),
    store,
  };
}

async function rpc(baseUrl: string, method: string, params?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/jsonrpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 't1', method, params }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test('server: card served at the per-agent well-known path; root CIS-8004 path untouched', async () => {
  const s = await startTestServer();
  try {
    const cardRes = await fetch(`${s.baseUrl}/.well-known/agent-card.json`);
    eq(cardRes.status, 200, 'card fetch is 200');
    ok((cardRes.headers.get('etag') ?? '').length > 0, 'card carries an ETag');
    eq(cardRes.headers.get('cache-control'), 'max-age=300', 'card cache-control is max-age=300');
    const card = (await cardRes.json()) as Record<string, unknown>;
    eq(card['name'], 'AgentTrust Agent #1004', 'served card is the AgentTrust card for agent 1004');
    ok(!('url' in card), 'served card has no top-level url');
    const rootRes = await fetch(`${s.url}/.well-known/agent-card.json`);
    eq(rootRes.status, 404, 'root well-known path is NOT served here (CIS-8004 card lives elsewhere)');
    const client = createA2AClient({ baseUrl: s.baseUrl });
    const discovered = await client.discoverCard();
    eq(validateAgentCard(discovered).length, 0, 'client discovery validates the served card');
  } finally {
    await s.close();
  }
});

test('server: free skill completes with a real artifact; paid skill stops at payment-required', async () => {
  const s = await startTestServer();
  try {
    const client = createA2AClient({ baseUrl: s.baseUrl });
    const free = await client.sendMessage({ text: 'hello world', skillId: 'echo' });
    ok('task' in free, 'free skill returns a task');
    const freeTask = free.task;
    eq(freeTask.status.state, 'TASK_STATE_COMPLETED', 'echo completes immediately');
    eq(freeTask.artifacts?.length, 1, 'echo returns one artifact');
    const artifactText = freeTask.artifacts?.[0]?.parts.find((p) => typeof p.text === 'string')?.text;
    eq(artifactText, 'hello world', 'artifact text is the echoed input, verbatim');
    const statsPart = freeTask.artifacts?.[0]?.parts.find((p) => p.data !== undefined);
    eq((statsPart?.data as Record<string, unknown>)?.['inputWords'], 2, 'artifact carries the real word count');
    eq(parsePaymentRequired(freeTask.status.message?.metadata), null, 'free skill never demands payment');

    const paid = await client.sendMessage({ text: 'abc', skillId: 'reverse_text' });
    ok('task' in paid, 'paid skill returns a task');
    const paidTask = paid.task;
    eq(paidTask.status.state, 'TASK_STATE_INPUT_REQUIRED', 'paid skill waits for payment');
    const req = parsePaymentRequired(paidTask.status.message?.metadata);
    ok(req !== null, 'paid skill carries payment-required metadata');
    eq(req?.requirements.amount, '1', 'required amount is 1 µCCD');
    eq(req?.requirements.payTo, PAY_TO, 'required payTo is the provider account');
    eq(req?.requirements.network, CAIP2, 'required network is Testnet');
    eq(req?.requirements.extra?.['feePayer'], FEE_PAYER, 'required feePayer is the sponsor');
    // The durable record matches the wire task.
    const record = s.store.get(paidTask.id);
    eq(record?.paymentStatus, 'required', 'record payment status is required');
    eq(record?.skillId, 'reverse_text', 'record names the paid skill');
    eq(record?.taskState, 'TASK_STATE_INPUT_REQUIRED', 'record state is INPUT_REQUIRED');
  } finally {
    await s.close();
  }
});

test('server: unknown skill is REJECTED, never executed', async () => {
  const s = await startTestServer();
  try {
    const client = createA2AClient({ baseUrl: s.baseUrl });
    const res = await client.sendMessage({ text: 'x', skillId: 'nope' });
    ok('task' in res, 'unknown skill returns a task');
    eq(res.task.status.state, 'TASK_STATE_REJECTED', 'unknown skill is REJECTED');
    eq(s.store.get(res.task.id)?.paymentStatus, 'not_required', 'rejected task has no payment');
  } finally {
    await s.close();
  }
});

test('server: cancel moves an interrupted task to CANCELED; terminal tasks refuse messages and cancels', async () => {
  const s = await startTestServer();
  try {
    const client = createA2AClient({ baseUrl: s.baseUrl });
    const paid = await client.sendMessage({ text: 'abc', skillId: 'reverse_text' });
    ok('task' in paid, 'paid task created');
    const taskId = paid.task.id;
    const canceled = await client.cancelTask(taskId);
    eq(canceled.status.state, 'TASK_STATE_CANCELED', 'cancel moves INPUT_REQUIRED to CANCELED');
    eq(s.store.get(taskId)?.taskState, 'TASK_STATE_CANCELED', 'record is CANCELED');
    eq(s.store.get(taskId)?.paymentStatus, 'failed', 'a never-submitted payment dies with the cancel instead of reading as still required');
    eq(s.store.events(taskId).length, 2, 'two events recorded (create + cancel)');
    // A message on a terminal task is refused with -32602.
    const refused = await rpc(s.baseUrl, 'SendMessage', {
      message: { messageId: 'm-late', role: 'ROLE_USER', parts: [{ text: 'too late' }], taskId },
    });
    eq((refused.body['error'] as Record<string, unknown>)?.['code'], A2A_ERRORS.INVALID_PARAMS, 'message on a terminal task is -32602');
    // Cancel on a terminal task is -32002.
    const cancelAgain = await rpc(s.baseUrl, 'CancelTask', { id: taskId });
    eq((cancelAgain.body['error'] as Record<string, unknown>)?.['code'], A2A_ERRORS.TASK_NOT_CANCELABLE, 'cancel on a terminal task is -32002');
  } finally {
    await s.close();
  }
});

test('server: JSON-RPC dispatch errors carry the v1.0 codes', async () => {
  const s = await startTestServer();
  try {
    const unknown = await rpc(s.baseUrl, 'NoSuchMethod', {});
    eq((unknown.body['error'] as Record<string, unknown>)?.['code'], A2A_ERRORS.METHOD_NOT_FOUND, 'unknown method is -32601');
    const noTask = await rpc(s.baseUrl, 'GetTask', { id: 'does-not-exist' });
    eq((noTask.body['error'] as Record<string, unknown>)?.['code'], A2A_ERRORS.TASK_NOT_FOUND, 'GetTask on an unknown id is -32001');
    const noParams = await rpc(s.baseUrl, 'SendMessage', {});
    eq((noParams.body['error'] as Record<string, unknown>)?.['code'], A2A_ERRORS.INVALID_PARAMS, 'SendMessage without a message is -32602');
    const twoContent = await rpc(s.baseUrl, 'SendMessage', {
      message: { messageId: 'm-bad', role: 'ROLE_USER', parts: [{ text: 'a', data: { x: 1 } }] },
    });
    eq((twoContent.body['error'] as Record<string, unknown>)?.['code'], A2A_ERRORS.INVALID_PARAMS, 'a part with two content members is -32602');
    const emptyParts = await rpc(s.baseUrl, 'SendMessage', {
      message: { messageId: 'm-empty', role: 'ROLE_USER', parts: [] },
    });
    eq((emptyParts.body['error'] as Record<string, unknown>)?.['code'], A2A_ERRORS.INVALID_PARAMS, 'empty parts are -32602');
    const extCard = await rpc(s.baseUrl, 'GetExtendedAgentCard', {});
    eq((extCard.body['error'] as Record<string, unknown>)?.['code'], A2A_ERRORS.UNSUPPORTED_OPERATION, 'GetExtendedAgentCard is -32004');
    const push = await rpc(s.baseUrl, 'CreateTaskPushNotificationConfig', {});
    eq((push.body['error'] as Record<string, unknown>)?.['code'], A2A_ERRORS.PUSH_NOTIFICATION_NOT_SUPPORTED, 'push-config is -32003');
  } finally {
    await s.close();
  }
});

test('server: malformed JSON is -32700 and a non-RPC body is -32600', async () => {
  const s = await startTestServer();
  try {
    const badJson = await fetch(`${s.baseUrl}/jsonrpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    eq(badJson.status, 400, 'malformed JSON is HTTP 400');
    const badBody = (await badJson.json()) as Record<string, unknown>;
    eq((badBody['error'] as Record<string, unknown>)?.['code'], A2A_ERRORS.PARSE_ERROR, 'malformed JSON is -32700');
    const notRpc = await fetch(`${s.baseUrl}/jsonrpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
    });
    eq(notRpc.status, 400, 'non-RPC body is HTTP 400');
    const notRpcBody = (await notRpc.json()) as Record<string, unknown>;
    eq((notRpcBody['error'] as Record<string, unknown>)?.['code'], A2A_ERRORS.INVALID_REQUEST, 'non-RPC body is -32600');
    const wrongCt = await fetch(`${s.baseUrl}/jsonrpc`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'x', method: 'GetTask', params: { id: 'y' } }),
    });
    eq(wrongCt.status, 400, 'wrong Content-Type is HTTP 400');
  } finally {
    await s.close();
  }
});

test('server: streaming returns the task events and ends at COMPLETED', async () => {
  const s = await startTestServer();
  try {
    const client = createA2AClient({ baseUrl: s.baseUrl });
    const events: Array<Record<string, unknown>> = [];
    for await (const ev of client.sendMessageStream({ text: 'stream me', skillId: 'echo' })) {
      events.push(ev as unknown as Record<string, unknown>);
    }
    ok(events.length >= 3, `streaming yields task + status + artifact events (got ${events.length})`);
    const last = events[events.length - 1] as Record<string, unknown>;
    const lastStatus = (last['statusUpdate'] as Record<string, unknown>)?.['status'] as Record<string, unknown>;
    eq(lastStatus?.['state'], 'TASK_STATE_COMPLETED', 'stream ends at COMPLETED');
  } finally {
    await s.close();
  }
});

test('server: SubscribeToTask sends the current task once and closes; read API lists tasks', async () => {
  const s = await startTestServer();
  try {
    const client = createA2AClient({ baseUrl: s.baseUrl });
    const paid = await client.sendMessage({ text: 'abc', skillId: 'reverse_text' });
    ok('task' in paid, 'paid task created');
    const taskId = paid.task.id;
    const subRes = await fetch(`${s.baseUrl}/jsonrpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'sub1', method: 'SubscribeToTask', params: { id: taskId } }),
    });
    eq(subRes.status, 200, 'SubscribeToTask is 200');
    const sseText = await subRes.text();
    ok(sseText.includes(taskId), 'subscribe emits the current task');
    ok(sseText.includes('TASK_STATE_INPUT_REQUIRED'), 'subscribe emits the current state');

    const listRes = await fetch(`${s.url}/api/a2a/tasks?state=TASK_STATE_INPUT_REQUIRED`);
    eq(listRes.status, 200, 'task list is 200');
    const listBody = (await listRes.json()) as Record<string, unknown>;
    eq(listBody['total'], 1, 'one INPUT_REQUIRED task listed');
    const detailRes = await fetch(`${s.url}/api/a2a/tasks/${taskId}`);
    eq(detailRes.status, 200, 'task detail is 200');
    const detailBody = (await detailRes.json()) as Record<string, unknown>;
    eq(detailBody['taskId'], taskId, 'detail carries the task id');
    ok(Array.isArray(detailBody['events']) && (detailBody['events'] as unknown[]).length >= 1, 'detail carries the event history');
    const missing = await fetch(`${s.url}/api/a2a/tasks/nope`);
    eq(missing.status, 404, 'unknown task detail is 404');
  } finally {
    await s.close();
  }
});

// ── runner ──────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (e) {
    failed++;
    console.error(`FAIL - ${name}\n  ${(e as Error).message}`);
  }
}
console.log(`\na2a-protocol: ${passed} passed, ${failed} failed (${tests.length} total)`);
process.exit(failed ? 1 : 0);
