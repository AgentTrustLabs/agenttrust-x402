/**
 * Client-side payment-demand validation (`src/a2a/client.ts`).
 *
 * The provider's payment demand is checked against terms the client
 * already knows — the skill price from the local catalog, the provider
 * recipient learned at discovery, the Testnet network, and the CCD asset —
 * BEFORE the client signs or pays. A demand that disagrees on any of
 * these is refused with a payment-rejected message and the executor is
 * never called.
 *
 * Pure-function cases cover `validatePaymentRequirement` directly; the
 * client cases drive `sendTaskWithPayment` against a stubbed transport
 * and a recording executor, so a refusal is proven by the executor never
 * being invoked.
 *
 * No chain, no signing, no facilitator: the transport and the executor
 * are both stubs.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/a2a-client-payment-validation.test.mts
 */

import { randomUUID } from 'node:crypto';
import { eq, ok, notOk } from './helpers.mjs';
import { createA2AClient, sendTaskWithPayment, validatePaymentRequirement } from '../src/a2a/client.js';
import type { A2APaymentExecutor, A2APaymentResult } from '../src/a2a/payment.js';
import {
  buildPaymentRequiredMetadata,
  buildReceiptsMetadata,
  parsePaymentRejected,
  parsePaymentSubmitted,
} from '../src/a2a/x402Extension.js';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const MAINNET_CAIP2 = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
// PAY_TO is the agreed provider recipient (the same account as the
// owner for agent 1004). AGENT_ACCOUNT is a stub-world sender: a
// well-formed address literal used only inside these stubs.
const AGENT_ACCOUNT = '4Ju56oebykdFXWwxmQfzUeEdHu9hJdYb4NJUX6tRRQCPybaitZ';
const PAY_TO = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const OTHER_PAY_TO = '4MyVHYbRkAU6fqQsoSDzni6mrVz1KEvhDJoMVmDmrCgPBD8b7S';
const BASE_URL = 'http://127.0.0.1:9/a2a/agents/1004';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function requirement(overrides: Partial<PaymentRequirements> = {}): PaymentRequirements {
  return {
    scheme: 'exact',
    network: CAIP2,
    asset: 'CCD',
    amount: '1',
    payTo: PAY_TO,
    maxTimeoutSeconds: 300,
    extra: {},
    ...overrides,
  } as PaymentRequirements;
}

const EXPECTED = { amountMicroCcd: '1', payTo: PAY_TO, network: CAIP2, asset: 'CCD' };

// ── pure validation ─────────────────────────────────────────────────────────

test('validation: a demand matching the known terms passes', () => {
  eq(validatePaymentRequirement(requirement(), EXPECTED).ok, true, 'matching demand passes');
});

test('validation: wrong amount is refused with the disagreement named', () => {
  const res = validatePaymentRequirement(requirement({ amount: '2' }), EXPECTED);
  notOk(res.ok, 'wrong amount is refused');
  ok((res as { reason: string }).reason.includes('amount mismatch'), 'reason names the amount mismatch');
  ok((res as { reason: string }).reason.includes('2'), 'reason names the demanded amount');
});

test('validation: wrong payTo is refused with the disagreement named', () => {
  const res = validatePaymentRequirement(requirement({ payTo: OTHER_PAY_TO }), EXPECTED);
  notOk(res.ok, 'wrong payTo is refused');
  ok((res as { reason: string }).reason.includes('payTo mismatch'), 'reason names the payTo mismatch');
  ok((res as { reason: string }).reason.includes(OTHER_PAY_TO), 'reason names the demanded recipient');
});

test('validation: wrong network is refused', () => {
  const res = validatePaymentRequirement(requirement({ network: MAINNET_CAIP2 as never }), EXPECTED);
  notOk(res.ok, 'wrong network is refused');
  ok((res as { reason: string }).reason.includes('network mismatch'), 'reason names the network mismatch');
});

test('validation: wrong asset is refused', () => {
  const res = validatePaymentRequirement(requirement({ asset: 'USDC' }), EXPECTED);
  notOk(res.ok, 'wrong asset is refused');
  ok((res as { reason: string }).reason.includes('asset mismatch'), 'reason names the asset mismatch');
});

test('validation: wrong scheme is refused', () => {
  const res = validatePaymentRequirement(requirement({ scheme: 'upto' as never }), EXPECTED);
  notOk(res.ok, 'wrong scheme is refused');
  ok((res as { reason: string }).reason.includes('scheme mismatch'), 'reason names the scheme mismatch');
});

// ── client flow (stub transport + recording executor) ───────────────────────

/** Executor stub that records every pay() call and always settles. */
class RecordingExecutor implements A2APaymentExecutor {
  readonly payCalls: PaymentRequirements[] = [];
  async pay(args: { requirement: PaymentRequirements; resourceUrl: string; requestId: string; agent: { agentId: string; ownerWalletAddress: string; network: string } }): Promise<A2APaymentResult> {
    this.payCalls.push(args.requirement);
    return {
      ok: true,
      payload: { x402Version: 2, accepted: args.requirement, payload: { signedTransaction: { header: { sender: AGENT_ACCOUNT } } } } as unknown as PaymentPayload,
      walletId: 'w-test',
      sender: AGENT_ACCOUNT,
    };
  }
}

interface StubWorld {
  client: ReturnType<typeof createA2AClient>;
  executor: RecordingExecutor;
}

/**
 * Stub transport: the first SendMessage answers with a payment-required
 * task carrying `demand`; a payment-rejected reply answers FAILED; a
 * payment-submitted reply answers COMPLETED with a receipt.
 */
function buildStubWorld(demand: PaymentRequirements): StubWorld {
  const executor = new RecordingExecutor();
  const taskId = randomUUID();
  const contextId = randomUUID();
  const baseTask = {
    id: taskId,
    contextId,
    status: { state: 'TASK_STATE_INPUT_REQUIRED', timestamp: new Date().toISOString() },
    history: [],
  };
  const fetchFn = (async (url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String((init?.body as string) ?? '{}')) as Record<string, unknown>;
    const params = body['params'] as Record<string, unknown>;
    const message = params['message'] as Record<string, unknown>;
    const metadata = (message['metadata'] ?? {}) as Record<string, unknown>;
    let task: Record<string, unknown>;
    if (parsePaymentRejected(metadata)) {
      task = {
        ...baseTask,
        status: {
          state: 'TASK_STATE_FAILED',
          message: { messageId: randomUUID(), role: 'ROLE_AGENT', parts: [{ text: `Task failed: payment rejected by the caller: ${parsePaymentRejected(metadata)?.reason ?? ''}` }] },
          timestamp: new Date().toISOString(),
        },
      };
    } else if (parsePaymentSubmitted(metadata)) {
      task = {
        ...baseTask,
        status: {
          state: 'TASK_STATE_COMPLETED',
          message: {
            messageId: randomUUID(),
            role: 'ROLE_AGENT',
            parts: [{ text: 'Reverse text completed — payment settled on Concordium Testnet.' }],
            metadata: buildReceiptsMetadata([
              {
                paymentDigest: 'dd'.repeat(32),
                transaction: 'ee'.repeat(32),
                block: 51107042,
                amount: '1',
                asset: 'CCD',
                payTo: PAY_TO,
                network: CAIP2,
                settledAt: new Date().toISOString(),
                facilitatorRecordRef: 'dd'.repeat(32),
              },
            ]),
          },
          timestamp: new Date().toISOString(),
        },
        artifacts: [{ artifactId: randomUUID(), parts: [{ text: 'cba' }], name: 'Reverse text' }],
      };
    } else {
      task = {
        ...baseTask,
        status: {
          state: 'TASK_STATE_INPUT_REQUIRED',
          message: {
            messageId: randomUUID(),
            role: 'ROLE_AGENT',
            parts: [{ text: 'Payment is required.' }],
            metadata: buildPaymentRequiredMetadata(demand),
          },
          timestamp: new Date().toISOString(),
        },
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ jsonrpc: '2.0', id: body['id'] ?? null, result: { task } }),
    };
  }) as unknown as typeof fetch;
  return { client: createA2AClient({ baseUrl: BASE_URL, fetchFn }), executor };
}

async function runPaid(w: StubWorld, opts: { skillId?: string; expectedPayTo?: string } = {}) {
  return sendTaskWithPayment(w.client, {
    text: 'abc',
    skillId: opts.skillId ?? 'reverse_text',
    agent: { agentId: 'agent-1', ownerWalletAddress: OWNER, network: CAIP2 },
    walletId: 'w-test',
    payment: w.executor,
    ...(opts.expectedPayTo !== undefined ? { expectedPayTo: opts.expectedPayTo } : {}),
  });
}

test('client: demand with the wrong amount is refused and the executor is never called', async () => {
  const w = buildStubWorld(requirement({ amount: '500' }));
  const result = await runPaid(w, { expectedPayTo: PAY_TO });
  notOk(result.paid, 'wrong-amount demand is not paid');
  eq(result.task.status.state, 'TASK_STATE_FAILED', 'wrong-amount demand fails the task');
  eq(w.executor.payCalls.length, 0, 'executor pay() was never called');
  eq(result.requirement?.amount, '500', 'the refused demand is reported');
  const text = String(result.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '');
  ok(text.includes('amount mismatch'), `failure names the amount mismatch (got: ${text})`);
});

test('client: demand with the wrong payTo is refused and the executor is never called', async () => {
  const w = buildStubWorld(requirement({ payTo: OTHER_PAY_TO }));
  const result = await runPaid(w, { expectedPayTo: PAY_TO });
  notOk(result.paid, 'wrong-payTo demand is not paid');
  eq(result.task.status.state, 'TASK_STATE_FAILED', 'wrong-payTo demand fails the task');
  eq(w.executor.payCalls.length, 0, 'executor pay() was never called');
  const text = String(result.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '');
  ok(text.includes('payTo mismatch'), `failure names the payTo mismatch (got: ${text})`);
});

test('client: demand on the wrong network is refused and the executor is never called', async () => {
  const w = buildStubWorld(requirement({ network: MAINNET_CAIP2 as never }));
  const result = await runPaid(w, { expectedPayTo: PAY_TO });
  notOk(result.paid, 'wrong-network demand is not paid');
  eq(w.executor.payCalls.length, 0, 'executor pay() was never called');
});

test('client: demand for the wrong asset is refused and the executor is never called', async () => {
  const w = buildStubWorld(requirement({ asset: 'USDC' }));
  const result = await runPaid(w, { expectedPayTo: PAY_TO });
  notOk(result.paid, 'wrong-asset demand is not paid');
  eq(w.executor.payCalls.length, 0, 'executor pay() was never called');
});

test('client: payment is refused when no expected recipient was supplied at discovery', async () => {
  const w = buildStubWorld(requirement());
  const result = await runPaid(w);
  notOk(result.paid, 'demand with no discovered recipient is not paid');
  eq(w.executor.payCalls.length, 0, 'executor pay() was never called');
  const text = String(result.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '');
  ok(text.includes('no expected provider recipient'), `failure names the missing discovery (got: ${text})`);
});

test('client: a payment demand for a free skill is refused', async () => {
  const w = buildStubWorld(requirement());
  const result = await runPaid(w, { skillId: 'echo', expectedPayTo: PAY_TO });
  notOk(result.paid, 'free-skill demand is not paid');
  eq(w.executor.payCalls.length, 0, 'executor pay() was never called');
});

test('client: a payment demand for an unknown skill is refused', async () => {
  const w = buildStubWorld(requirement());
  const result = await runPaid(w, { skillId: 'no-such-skill', expectedPayTo: PAY_TO });
  notOk(result.paid, 'unknown-skill demand is not paid');
  eq(w.executor.payCalls.length, 0, 'executor pay() was never called');
});

test('client: a demand matching the skill price, discovered recipient, Testnet, and CCD pays normally', async () => {
  const w = buildStubWorld(requirement());
  const result = await runPaid(w, { expectedPayTo: PAY_TO });
  ok(result.paid, 'matching demand reports paid:true');
  eq(result.task.status.state, 'TASK_STATE_COMPLETED', 'matching demand completes');
  eq(w.executor.payCalls.length, 1, 'executor pay() was called exactly once');
  eq(w.executor.payCalls[0]?.payTo, PAY_TO, 'executor was paid the discovered recipient');
  eq(w.executor.payCalls[0]?.amount, '1', 'executor was paid the skill price');
  eq(result.receipts.length, 1, 'one receipt returned');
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
console.log(`\na2a-client-payment-validation: ${passed} passed, ${failed} failed (${tests.length} total)`);
process.exit(failed ? 1 : 0);
