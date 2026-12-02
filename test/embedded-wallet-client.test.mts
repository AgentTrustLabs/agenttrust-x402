/**
 * Parent client tests (`src/pairing/embeddedWalletClient.ts`).
 *
 * Covers signTransaction() via a fake context transport: the happy path,
 * local validation before any post, origin validation, session isolation,
 * nonce replay protection, request timeout, user rejection, and the
 * guarantee that no key material ever appears in a posted message.
 *
 * No network, no chain, no broadcast. No real keys are used.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/embedded-wallet-client.test.mts
 */

import { eq, ok, notOk } from './helpers.mjs';
import {
  createParentClient,
  EMBEDDED_WALLET_REQUEST_TYPE,
  EMBEDDED_WALLET_RESPONSE_TYPE,
} from '../src/pairing/embeddedWalletClient.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const ORIGIN = 'http://127.0.0.1:4518';
const OTHER_ORIGIN = 'https://example.com';
const SESSION = 'session-1';
const SENDER = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const PAY_TO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const NOW_MS = 1_000_000_000_000;

function validTx() {
  return {
    version: 1,
    header: {
      sender: SENDER, nonce: 7, expiry: 1_000_000_000 + 300,
      executionEnergyAmount: 300, numSignatures: 1,
      sponsor: { account: FEE_PAYER, numSignatures: 1 },
    },
    payload: { type: 'transfer', toAddress: PAY_TO, amount: '500' },
    signatures: { sender: {}, sponsor: {} },
  };
}

interface Harness {
  client: ReturnType<typeof createParentClient>;
  posted: Array<{ message: Record<string, unknown>; targetOrigin: string }>;
  /** Answer the most recent posted request with a signed response. */
  answerSigned: (overrides?: Record<string, unknown>) => boolean;
  /** Answer the most recent posted request with a refusal. */
  answerRefused: (reason: string) => boolean;
}

function harness(opts: { requestTimeoutMs?: number } = {}): Harness {
  const posted: Array<{ message: Record<string, unknown>; targetOrigin: string }> = [];
  let clientRef: ReturnType<typeof createParentClient> | null = null;
  const client = createParentClient({
    expectedOrigin: ORIGIN,
    sessionId: SESSION,
    now: () => NOW_MS,
    requestTimeoutMs: opts.requestTimeoutMs ?? 120_000,
    postMessage: (message, targetOrigin) => {
      posted.push({ message: message as unknown as Record<string, unknown>, targetOrigin });
    },
  });
  clientRef = client;
  const lastPosted = () => posted[posted.length - 1]!.message;
  return {
    client,
    posted,
    answerSigned: (overrides = {}) => {
      const req = lastPosted();
      return clientRef!.handleMessage({
        origin: ORIGIN,
        data: {
          type: EMBEDDED_WALLET_RESPONSE_TYPE,
          requestId: req['requestId'],
          sessionId: SESSION,
          nonce: req['nonce'],
          approved: true,
          signedTransaction: { ...validTx(), signatures: { sender: { 0: { 0: 'aa'.repeat(64) } }, sponsor: {} } },
          digest: 'bb'.repeat(32),
          energy: 635,
          ...overrides,
        },
      });
    },
    answerRefused: (reason: string) => {
      const req = lastPosted();
      return clientRef!.handleMessage({
        origin: ORIGIN,
        data: {
          type: EMBEDDED_WALLET_RESPONSE_TYPE,
          requestId: req['requestId'],
          sessionId: SESSION,
          nonce: req['nonce'],
          approved: false,
          reason,
        },
      });
    },
  };
}

test('01. happy path: valid tx is posted and the signed answer resolves', async () => {
  const h = harness();
  const promise = h.client.signTransaction(validTx(), { expectedSender: SENDER });
  eq(h.posted.length, 1, 'one message posted');
  const posted = h.posted[0]!.message;
  eq(posted['type'], EMBEDDED_WALLET_REQUEST_TYPE, 'request type');
  eq(posted['sessionId'], SESSION, 'session bound');
  eq(posted['requireApproval'], true, 'approval required');
  ok(typeof posted['requestId'] === 'string' && (posted['requestId'] as string).length > 0, 'request id present');
  ok(typeof posted['nonce'] === 'string' && (posted['nonce'] as string).length > 0, 'nonce present');
  notOk(posted['nonce'] === posted['requestId'], 'nonce differs from request id');
  eq(h.posted[0]!.targetOrigin, ORIGIN, 'posted to the context origin only');
  // No key material in the posted message.
  const raw = JSON.stringify(posted);
  notOk(/privateKey|seed|mnemonic|passphrase/i.test(raw), 'no key material in the request');
  eq(h.answerSigned(), true, 'response consumed');
  const result = await promise;
  eq(result.ok, true, 'signed');
  if (result.ok) {
    eq(result.energy, 635n, 'energy 635');
    eq(result.digest, 'bb'.repeat(32), 'digest echoed');
  }
  eq(h.client.pendingCount(), 0, 'pending consumed');
});

test('02. invalid transaction is refused before anything is posted', async () => {
  const h = harness();
  const expired = validTx();
  (expired.header as Record<string, unknown>)['expiry'] = 1_000_000_000 - 10;
  const result = await h.client.signTransaction(expired, { expectedSender: SENDER });
  eq(result.ok, false, 'refused');
  ok((result as { reason: string }).reason.startsWith('invalid_transaction'), 'reason');
  eq(h.posted.length, 0, 'nothing posted');
  const wrongSender = validTx();
  const r2 = await h.client.signTransaction(wrongSender, { expectedSender: PAY_TO });
  eq((r2 as { reason: string }).reason.startsWith('invalid_transaction'), true, 'wrong sender refused');
  eq(h.posted.length, 0, 'still nothing posted');
});

test('03. a response from another origin is ignored', async () => {
  const h = harness();
  const promise = h.client.signTransaction(validTx(), { expectedSender: SENDER });
  const req = h.posted[0]!.message;
  const consumed = h.client.handleMessage({
    origin: OTHER_ORIGIN,
    data: {
      type: EMBEDDED_WALLET_RESPONSE_TYPE,
      requestId: req['requestId'], sessionId: SESSION, nonce: req['nonce'],
      approved: true, signedTransaction: {}, digest: 'bb'.repeat(32), energy: 635,
    },
  });
  eq(consumed, false, 'foreign origin ignored');
  eq(h.client.pendingCount(), 1, 'request still pending');
  eq(h.answerSigned(), true, 'real origin answer works');
  eq((await promise).ok, true, 'signed after the real answer');
});

test('04. a response for another session is refused', async () => {
  const h = harness();
  const promise = h.client.signTransaction(validTx(), { expectedSender: SENDER });
  const req = h.posted[0]!.message;
  const consumed = h.client.handleMessage({
    origin: ORIGIN,
    data: {
      type: EMBEDDED_WALLET_RESPONSE_TYPE,
      requestId: req['requestId'], sessionId: 'session-2', nonce: req['nonce'],
      approved: true, signedTransaction: {}, digest: 'bb'.repeat(32), energy: 635,
    },
  });
  eq(consumed, true, 'message consumed as a refusal');
  const result = await promise;
  eq(result.ok, false, 'refused');
  eq((result as { reason: string }).reason, 'session_mismatch', 'reason');
});

test('05. a response with the wrong nonce is refused', async () => {
  const h = harness();
  const promise = h.client.signTransaction(validTx(), { expectedSender: SENDER });
  const req = h.posted[0]!.message;
  h.client.handleMessage({
    origin: ORIGIN,
    data: {
      type: EMBEDDED_WALLET_RESPONSE_TYPE,
      requestId: req['requestId'], sessionId: SESSION, nonce: '00'.repeat(16),
      approved: true, signedTransaction: {}, digest: 'bb'.repeat(32), energy: 635,
    },
  });
  const result = await promise;
  eq((result as { reason: string }).reason, 'nonce_mismatch', 'reason');
});

test('06. a response is single-use: a replayed answer is ignored', async () => {
  const h = harness();
  const promise = h.client.signTransaction(validTx(), { expectedSender: SENDER });
  const req = h.posted[0]!.message;
  const data = {
    type: EMBEDDED_WALLET_RESPONSE_TYPE,
    requestId: req['requestId'], sessionId: SESSION, nonce: req['nonce'],
    approved: true,
    signedTransaction: { ...validTx(), signatures: { sender: { 0: { 0: 'aa'.repeat(64) } }, sponsor: {} } },
    digest: 'bb'.repeat(32), energy: 635,
  };
  eq(h.client.handleMessage({ origin: ORIGIN, data }), true, 'first answer consumed');
  eq(h.client.handleMessage({ origin: ORIGIN, data }), false, 'replay ignored');
  eq((await promise).ok, true, 'first answer won');
});

test('07. an unanswered request expires', async () => {
  const h = harness({ requestTimeoutMs: 30 });
  const result = await h.client.signTransaction(validTx(), { expectedSender: SENDER });
  eq(result.ok, false, 'expired');
  eq((result as { reason: string }).reason, 'signing_request_expired', 'reason');
  eq(h.client.pendingCount(), 0, 'pending cleared');
  // A late answer is ignored.
  const req = h.posted[0]!.message;
  eq(h.client.handleMessage({
    origin: ORIGIN,
    data: {
      type: EMBEDDED_WALLET_RESPONSE_TYPE,
      requestId: req['requestId'], sessionId: SESSION, nonce: req['nonce'],
      approved: true, signedTransaction: {}, digest: 'bb'.repeat(32), energy: 635,
    },
  }), false, 'late answer ignored');
});

test('08. user rejection is a refusal, never a signature', async () => {
  const h = harness();
  const promise = h.client.signTransaction(validTx(), { expectedSender: SENDER });
  eq(h.answerRefused('user_rejected'), true, 'refusal consumed');
  const result = await promise;
  eq(result.ok, false, 'refused');
  eq((result as { reason: string }).reason, 'user_rejected', 'reason');
  eq(h.client.pendingCount(), 0, 'pending cleared');
});

test('09. an approved answer without a signed transaction is refused', async () => {
  const h = harness();
  const promise = h.client.signTransaction(validTx(), { expectedSender: SENDER });
  eq(h.answerSigned({ signedTransaction: undefined }), true, 'malformed answer consumed');
  const result = await promise;
  eq(result.ok, false, 'refused');
  eq((result as { reason: string }).reason, 'malformed_response', 'reason');
});

test('10. dispose expires every pending request', async () => {
  const h = harness();
  const p1 = h.client.signTransaction(validTx(), { expectedSender: SENDER });
  const p2 = h.client.signTransaction(validTx(), { expectedSender: SENDER });
  eq(h.client.pendingCount(), 2, 'two pending');
  h.client.dispose();
  eq((await p1).ok, false, 'first expired');
  eq((await p2).ok, false, 'second expired');
  eq(h.client.pendingCount(), 0, 'none pending');
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name} — ${(e as Error).message}`);
  }
}
console.log(`\nembedded-wallet-client: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
