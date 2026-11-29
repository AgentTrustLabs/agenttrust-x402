/**
 * A2A SDK compatibility evidence (`src/a2a/*` vs the official SDK).
 *
 * This test uses the REAL `@a2a-js/sdk` 1.3.0 client — vendored WITHOUT npm
 * (tarball fetched by plain HTTP from the npm registry, SHA-512 verified
 * against the registry integrity value, extracted to
 * `~/workspace/a2a-sdk-compat/a2a-js-sdk-1.3.0/`, NOT installed in this
 * repo: `package.json` / `package-lock.json` untouched, no postinstall run)
 * — against OUR real A2A server over HTTP, and proves the wire-protocol
 * implementation built in the Integration Closure Sprint is interoperable
 * with the official SDK: the SDK client fetches and validates our Agent
 * Card, sends a free `echo` task, reads the completed task and its real
 * artifact, lists tasks, streams events, sees the paid skill stop at
 * INPUT_REQUIRED with the a2a-x402 payment-required metadata, cancels that
 * task, and surfaces our JSON-RPC error codes as the SDK's typed errors.
 *
 * No payment is settled here: the facilitator stub THROWS on verify/settle,
 * so any settlement attempt fails the test loudly. Free skills complete
 * with a real artifact; the paid skill stops at INPUT_REQUIRED.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/a2a-sdk-compat.test.mts
 */

import { createServer } from 'node:http';
import { eq, ok, notOk } from './helpers.mjs';
import { buildAgentTrustAgentCard, a2aAgentBasePath } from '../src/a2a/agentCard.js';
import { A2A_X402_EXTENSION_URI } from '../src/a2a/x402Extension.js';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import { A2AServer } from '../src/a2a/server.js';
import { ClientFactory } from '../../a2a-sdk-compat/a2a-js-sdk-1.3.0/dist/client/index.js';
import { TaskState, Role } from '../../a2a-sdk-compat/a2a-js-sdk-1.3.0/dist/index.js';
import type { Client } from '../../a2a-sdk-compat/a2a-js-sdk-1.3.0/dist/client/index.js';
import type { Task } from '../../a2a-sdk-compat/a2a-js-sdk-1.3.0/dist/index.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const PAY_TO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const AGENT_ID = '1004';
const ECHO_INPUT = 'hello sdk compat';
const STREAM_INPUT = 'stream me please';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// ── world: our REAL A2A server + the REAL SDK client ────────────────────────

interface World {
  url: string;
  baseUrl: string;
  client: Client;
  close: () => Promise<void>;
}

async function buildWorld(): Promise<World> {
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
      throw new Error('test facilitator: verify must not be called in the SDK compat test');
    },
    async settle(): Promise<never> {
      throw new Error('test facilitator: settle must not be called in the SDK compat test');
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
  const baseUrl = `${origin}${a2aAgentBasePath(AGENT_ID)}`;
  // The REAL official SDK client, created from our card URL. createFromUrl
  // fetches <baseUrl>/.well-known/agent-card.json and validates the card
  // itself. ClientFactory is a class; createFromUrl is an instance method.
  // NOTE: the SDK resolves the card path RELATIVELY (new URL(path, baseUrl)
  // with path '.well-known/agent-card.json'), so the agent base URL needs
  // its trailing slash — without it the last path segment ('1004') would be
  // replaced and the card fetch would 404 at /a2a/agents/.well-known/...
  const client = await new ClientFactory().createFromUrl(`${baseUrl}/`);
  return {
    url: origin,
    baseUrl,
    client,
    close: () =>
      new Promise<void>((resolve) => {
        httpServer.close(() => {
          store.close();
          resolve();
        });
      }),
  };
}

const world = await buildWorld();

// A user message in the SDK's protobuf shape: Part is a oneof under the
// `content` group; Role is the numeric enum (ROLE_USER = 1).
function userMessage(messageId: string, text: string, skillId?: string) {
  const message: Record<string, unknown> = {
    messageId,
    contextId: '',
    taskId: '',
    role: Role.ROLE_USER,
    parts: [{ content: { $case: 'text' as const, value: text } }],
  };
  if (skillId !== undefined) message['metadata'] = { 'agenttrust.skillId': skillId };
  return { message };
}

function asTask(result: unknown): Task {
  ok(result !== null && typeof result === 'object', 'SDK returned a result object');
  ok('id' in (result as Record<string, unknown>), 'SDK result is a Task (has id), not a Message');
  return result as Task;
}

function textPart(task: Task, index: number): string {
  const part = task.artifacts?.[index]?.parts?.[index === 0 ? 0 : 1];
  ok(part !== undefined, `artifact has a part at index ${index}`);
  const content = (part as { content?: { $case: string; value: unknown } }).content;
  return content?.$case === 'text' ? (content.value as string) : '';
}

// Shared state across the tests in this file (they run in order).
let echoTaskId = '';
let paidTaskId = '';

// ── 1. card fetch + validation ──────────────────────────────────────────────

test('sdk: createFromUrl fetches and validates our AgentCard', async () => {
  eq(world.client.protocolVersion, '1.0', 'SDK client negotiated protocol version 1.0');
  const card = await world.client.getAgentCard();
  eq(card.name, 'AgentTrust Agent #1004', 'card name is AgentTrust Agent #1004');
  // Top-level protocolVersion was REMOVED in v1.0 (audit report §43: now
  // per-AgentInterface only). The SDK's protobuf AgentCard still carries
  // the field, so the SDK-parsed card has it undefined — correct.
  ok(card.protocolVersion === undefined, 'card has no top-level protocolVersion (removed in v1.0; version lives per-interface)');
  eq(card.version, '1.0.0', 'card version is 1.0.0');
  ok(card.supportedInterfaces.length >= 1, 'card has at least one interface');
  const iface = card.supportedInterfaces[0];
  eq(iface?.protocolBinding, 'JSONRPC', 'first interface binding is JSONRPC');
  eq(iface?.protocolVersion, '1.0', 'first interface protocol version is 1.0');
  eq(iface?.url, `${world.baseUrl}/jsonrpc`, 'first interface url IS the JSON-RPC endpoint');
  const ids = card.skills.map((s) => s.id);
  ok(ids.includes('echo'), 'SDK sees the echo skill');
  ok(ids.includes('reverse_text'), 'SDK sees the reverse_text skill (payTo set)');
  ok(card.capabilities?.streaming === true, 'SDK sees streaming capability');
  ok(card.capabilities?.pushNotifications === false, 'SDK sees push notifications unsupported');
  ok(card.capabilities?.extendedAgentCard === false, 'SDK sees extended card unsupported');
  const ext = card.capabilities?.extensions.find((e) => e.uri === A2A_X402_EXTENSION_URI);
  ok(ext !== undefined, 'SDK sees the a2a-x402 v0.2 extension declared');
  ok(ext?.required === true, 'a2a-x402 extension is required:true');
  ok(!card.url, 'card has no top-level url (v1.0 removal, SDK-parsed)');
});

// ── 2. free task through the SDK ────────────────────────────────────────────

test('sdk: sendMessage free echo completes with a real artifact', async () => {
  const result = await world.client.sendMessage(userMessage('sdk-compat-echo-1', ECHO_INPUT) as never);
  const task = asTask(result);
  echoTaskId = task.id;
  ok(echoTaskId.length > 0, 'SDK returned a task id');
  eq(task.status?.state, TaskState.TASK_STATE_COMPLETED, 'SDK-parsed state is TASK_STATE_COMPLETED');
  ok(task.status?.timestamp !== undefined && task.status.timestamp.length > 0, 'SDK-parsed status has an ISO timestamp');
  ok(Array.isArray(task.artifacts) && task.artifacts.length === 1, 'SDK-parsed task has exactly one artifact');
  const artifact = task.artifacts[0];
  eq(artifact?.name, 'Echo', 'artifact name is the echo skill name');
  ok(Array.isArray(artifact?.parts) && artifact.parts.length === 2, 'artifact has a text part and a data part');
  const textContent = (artifact.parts[0] as { content?: { $case: string; value: unknown } }).content;
  eq(textContent?.$case, 'text', 'artifact part 0 is a text part');
  eq(textContent?.value, ECHO_INPUT, 'artifact text equals the echo input verbatim');
  const dataContent = (artifact.parts[1] as { content?: { $case: string; value: unknown } }).content;
  eq(dataContent?.$case, 'data', 'artifact part 1 is a data part');
  const stats = dataContent?.value as Record<string, unknown>;
  eq(stats['inputChars'], ECHO_INPUT.length, 'artifact data: inputChars');
  eq(stats['inputWords'], 3, 'artifact data: inputWords');
  eq(stats['inputLines'], 1, 'artifact data: inputLines');
  ok(textPart(task, 0) === ECHO_INPUT, 'textPart helper agrees with the SDK-parsed artifact');
});

test('sdk: getTask returns the same completed task', async () => {
  ok(echoTaskId.length > 0, 'echo task id recorded by the previous test');
  const task = await world.client.getTask({ id: echoTaskId });
  eq(task.id, echoTaskId, 'getTask returns the same task id');
  eq(task.status?.state, TaskState.TASK_STATE_COMPLETED, 'getTask state is TASK_STATE_COMPLETED');
  eq(textPart(task, 0), ECHO_INPUT, 'getTask artifact text equals the echo input');
});

test('sdk: listTasks with an explicit COMPLETED status lists the task', async () => {
  const page = await world.client.listTasks({ status: TaskState.TASK_STATE_COMPLETED });
  ok(Array.isArray(page.tasks), 'listTasks returns a tasks array');
  ok(page.tasks.some((t) => t.id === echoTaskId), 'listTasks contains the echo task');
  ok(page.totalSize >= 1, 'listTasks totalSize >= 1');
  ok(page.pageSize >= 1, 'listTasks pageSize >= 1');
});

// KNOWN GAP (see report): the SDK's default listTasks({}) serializes the
// unset status filter as {"status":"UNRECOGNIZED"} (ListTasksRequest.toJSON
// on a plain object), and our server filters literally on that value, so
// the SDK's default call returns an empty list. A raw ListTasks {} returns
// the task, and ListTasks {status:'TASK_STATE_COMPLETED'} returns it too —
// only the UNRECOGNIZED filter empties the list. This test asserts the
// correct behaviour and FAILS until the server ignores an UNRECOGNIZED /
// TASK_STATE_UNSPECIFIED status filter.
test('sdk: listTasks with the SDK default (no filter) lists the task', async () => {
  const page = await world.client.listTasks({});
  ok(Array.isArray(page.tasks), 'listTasks returns a tasks array');
  ok(page.tasks.some((t) => t.id === echoTaskId), 'listTasks contains the echo task (SDK default serializes status:UNRECOGNIZED; server filters on it literally)');
  ok(page.totalSize >= 1, 'listTasks totalSize >= 1');
});

// ── 3. streaming through the SDK ────────────────────────────────────────────

test('sdk: sendMessageStream yields task + status + artifact events ending COMPLETED', async () => {
  const events: Array<{ $case: string; value: unknown }> = [];
  for await (const event of world.client.sendMessageStream(userMessage('sdk-compat-stream-1', STREAM_INPUT) as never)) {
    const payload = (event as { payload?: { $case: string; value: unknown } }).payload;
    ok(payload !== undefined && typeof payload.$case === 'string', 'stream event has a payload oneof');
    events.push(payload as { $case: string; value: unknown });
  }
  ok(events.length >= 2, `stream yielded ${events.length} events`);
  const cases = events.map((e) => e.$case);
  ok(cases.includes('task'), 'stream includes a task event');
  ok(cases.includes('statusUpdate'), 'stream includes a statusUpdate event');
  ok(cases.includes('artifactUpdate'), 'stream includes an artifactUpdate event');
  const last = events[events.length - 1];
  ok(last !== undefined, 'stream has a last event');
  if (last.$case === 'statusUpdate') {
    const status = (last.value as { status?: { state?: number } }).status;
    eq(status?.state, TaskState.TASK_STATE_COMPLETED, 'last stream event is the COMPLETED status update');
  } else if (last.$case === 'task') {
    const task = last.value as Task;
    eq(task.status?.state, TaskState.TASK_STATE_COMPLETED, 'last stream event is the COMPLETED task');
  } else {
    throw new Error(`unexpected last stream event case: ${last.$case}`);
  }
  const taskEvent = events.find((e) => e.$case === 'task');
  const streamedTask = taskEvent?.value as Task | undefined;
  ok(streamedTask !== undefined && streamedTask.id.length > 0, 'stream task event carries a task id');
  if (streamedTask?.status?.state === TaskState.TASK_STATE_COMPLETED) {
    eq(textPart(streamedTask, 0), STREAM_INPUT, 'streamed completed task artifact text equals the input');
  }
});

// ── 4. paid skill stops at INPUT_REQUIRED (no settlement) ───────────────────

test('sdk: paid skill stops at INPUT_REQUIRED with x402 payment-required metadata', async () => {
  const result = await world.client.sendMessage(userMessage('sdk-compat-paid-1', 'hello', 'reverse_text') as never);
  const task = asTask(result);
  paidTaskId = task.id;
  eq(task.status?.state, TaskState.TASK_STATE_INPUT_REQUIRED, 'SDK-parsed state is TASK_STATE_INPUT_REQUIRED');
  const metadata = task.status?.message?.metadata as Record<string, unknown> | undefined;
  ok(metadata !== undefined, 'INPUT_REQUIRED status message carries metadata');
  eq(metadata?.['x402.payment.status'], 'payment-required', 'metadata signals payment-required');
  const required = metadata?.['x402.payment.required'] as Record<string, unknown> | undefined;
  ok(required !== undefined, 'metadata carries x402.payment.required');
  eq(required?.['x402Version'], 2, 'payment-required x402Version is 2');
  const accepts = required?.['accepts'] as Array<Record<string, unknown>> | undefined;
  ok(Array.isArray(accepts) && accepts.length >= 1, 'payment-required lists accepted payment kinds');
  const first = accepts?.[0];
  eq(first?.['amount'], '1', 'payment-required amount is 1 µCCD');
  eq(first?.['asset'], 'CCD', 'payment-required asset is CCD');
  eq(first?.['network'], CAIP2, 'payment-required network is the Testnet CAIP-2 id');
});

// ── 5. cancellation through the SDK ─────────────────────────────────────────

test('sdk: cancelTask cancels the INPUT_REQUIRED task', async () => {
  ok(paidTaskId.length > 0, 'paid task id recorded by the previous test');
  const cancelled = await world.client.cancelTask({ id: paidTaskId });
  eq(cancelled.id, paidTaskId, 'cancelTask returns the same task id');
  eq(cancelled.status?.state, TaskState.TASK_STATE_CANCELED, 'cancelTask state is TASK_STATE_CANCELED');
  const again = await world.client.getTask({ id: paidTaskId });
  eq(again.status?.state, TaskState.TASK_STATE_CANCELED, 'getTask confirms the task stays CANCELED');
});

// ── 6. error mapping through the SDK ────────────────────────────────────────

test('sdk: getTask on a missing id throws TaskNotFound (-32001)', async () => {
  let caught: unknown;
  try {
    await world.client.getTask({ id: 'no-such-task-id' });
  } catch (e) {
    caught = e;
  }
  ok(caught !== undefined, 'getTask on a missing id throws');
  const err = caught as { name?: string; envelopeCode?: number; message?: string };
  eq(err.name, 'TaskNotFoundError', 'SDK error name is TaskNotFoundError');
  eq(err.envelopeCode, -32001, 'SDK error envelope code is -32001 (TASK_NOT_FOUND)');
});

test('sdk: getExtendedAgentCard is refused with UnsupportedOperation (-32004)', async () => {
  let caught: unknown;
  try {
    // Client has no getExtendedAgentCard method (it only calls it when the
    // card declares extendedAgentCard); the transport does.
    await world.client.transport.getExtendedAgentCard({});
  } catch (e) {
    caught = e;
  }
  ok(caught !== undefined, 'getExtendedAgentCard throws');
  const err = caught as { name?: string; envelopeCode?: number; message?: string };
  eq(err.name, 'UnsupportedOperationError', 'SDK error name is UnsupportedOperationError');
  eq(err.envelopeCode, -32004, 'SDK error envelope code is -32004 (UNSUPPORTED_OPERATION)');
});

test('sdk: malformed message is refused with RequestMalformed (-32602)', async () => {
  let caught: unknown;
  try {
    await world.client.sendMessage({
      message: {
        messageId: 'sdk-compat-bad-1',
        contextId: '',
        taskId: '',
        role: Role.ROLE_USER,
        parts: [],
      },
    } as never);
  } catch (e) {
    caught = e;
  }
  ok(caught !== undefined, 'sendMessage with empty parts throws');
  const err = caught as { name?: string; envelopeCode?: number; message?: string };
  eq(err.name, 'RequestMalformedError', 'SDK error name is RequestMalformedError');
  eq(err.envelopeCode, -32602, 'SDK error envelope code is -32602 (INVALID_PARAMS)');
});

test('sdk: createTaskPushNotificationConfig is refused client-side (card declares pushNotifications:false)', async () => {
  let caught: unknown;
  try {
    await world.client.createTaskPushNotificationConfig({
      taskId: echoTaskId,
      pushNotificationConfig: { url: 'https://example.invalid/push', token: 'x' },
    } as never);
  } catch (e) {
    caught = e;
  }
  ok(caught !== undefined, 'createTaskPushNotificationConfig throws');
  const err = caught as { name?: string; envelopeCode?: number; transport?: string; message?: string };
  eq(err.name, 'PushNotificationNotSupportedError', 'SDK error name is PushNotificationNotSupportedError');
  // The SDK refuses BEFORE any HTTP: Client.createTaskPushNotificationConfig
  // checks agentCard.capabilities.pushNotifications and throws its own
  // PushNotificationNotSupportedError. Our card declares pushNotifications
  // false, so the refusal is client-side and carries no envelopeCode /
  // transport — the SDK honours our card's capability declaration. (The
  // server also refuses the wire method with -32003; see the raw probe.)
  eq(err.envelopeCode, undefined, 'no envelopeCode: refusal is client-side, not a wire error');
  eq(err.transport, undefined, 'no transport: refusal is client-side, not a wire error');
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
console.log(`\na2a-sdk-compat: ${passed} passed, ${failed} failed (${tests.length} total)`);
await world.close();
process.exit(failed ? 1 : 0);
