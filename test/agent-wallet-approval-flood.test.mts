/**
 * Approval-mint volume bounds for agent-wallet signing requests.
 *
 * Minting a signing request is unauthenticated (the requester must not be
 * the approver), so the mint path itself carries the volume bounds: a
 * per-context pending cap, a bounded replay-nonce store, expiry pruning
 * that reclaims slots, a bounded in-memory decision trail, and HTTP rate
 * limits keyed on the socket peer plus the server-bound pairing. Capacity
 * exhaustion refuses explicitly and never weakens the decision path:
 * anonymous and self approval stay refused, and a decision whose durable
 * audit write fails never returns a signature.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/agent-wallet-approval-flood.test.mts
 */
import { eq, ok, notOk } from './helpers.mjs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PairingStore } from '../src/pairing/pairing.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { createEmbeddedWalletContext } from '../src/pairing/embeddedWalletContext.js';
import { WindowedRequestLimiter } from '../src/pairing/runtimeAuth.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const NOW_MS = 1_000_000_000_000;
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SPONSOR = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const AGENT_ACCOUNT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const PAY_TO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const ORIGIN = 'http://127.0.0.1:4518';
const PAIRING_ID = 'pairing-volume-1';
const APPROVER = {
  walletAddress: OWNER, agentId: '1004', network: CAIP2,
  pairingId: PAIRING_ID, sessionId: 'session-record-1',
};

function validTx() {
  return {
    version: 1,
    header: {
      sender: AGENT_ACCOUNT, nonce: 7, expiry: 1_000_000_000 + 300,
      executionEnergyAmount: 300, numSignatures: 1,
      sponsor: { account: SPONSOR, numSignatures: 1 },
    },
    payload: { type: 'transfer', toAddress: PAY_TO, amount: '500' },
    signatures: { sender: {}, sponsor: {} },
  };
}

class AllowPolicy {
  seq = 0;
  isAvailable() { return true; }
  decide(req: Record<string, unknown>) {
    this.seq += 1;
    return {
      decisionId: `dec_${this.seq}`, policyId: null, policyVersion: null,
      agentId: req.agentId, runtimeId: null, action: req.action,
      resource: req.resource, network: req.network,
      amountMicroCcd: req.amountMicroCcd ?? null, recipient: req.recipient ?? null,
      approvalId: null, decidedAt: 1_000_000_000, digest: 'dd'.repeat(32),
      result: 'ALLOW', reasonCode: 'allowed',
    };
  }
}

function makeContext(extra: Record<string, unknown> = {}, now: () => number = () => NOW_MS) {
  let signCalls = 0;
  const ctx = createEmbeddedWalletContext({
    allowedOrigins: [ORIGIN],
    sessionId: PAIRING_ID,
    walletId: 'wallet-1',
    expectedSender: AGENT_ACCOUNT,
    signer: {
      signDigest() {
        signCalls += 1;
        return { ok: true as const, signature: { 0: { 0: 'ab'.repeat(64) } }, publicKeyHex: 'cd'.repeat(32) };
      },
    },
    now,
    policy: new AllowPolicy() as never,
    agentId: '1004',
    ownerWalletAddress: OWNER,
    network: CAIP2,
    ...extra,
  } as never);
  let seq = 0;
  const mint = (overrides: Record<string, unknown> = {}) => {
    seq += 1;
    return ctx.handleRequest({
      origin: ORIGIN, requestId: `req-${seq}`, sessionId: PAIRING_ID,
      nonce: `nonce-${seq}`, txJson: validTx(), ...overrides,
    });
  };
  return { ctx, mint, signCalls: () => signCalls };
}

test('01. pending cap refuses explicitly and a decision frees the slot', async () => {
  const { ctx, mint } = makeContext({ maxPendingRequests: 3 });
  const first = mint(); ok(first.ok, 'first mint accepted');
  ok(mint().ok, 'second mint accepted');
  ok(mint().ok, 'third mint accepted');
  const over = mint();
  eq(over.ok, false, 'mint over the pending cap refused');
  eq((over as { reason: string }).reason, 'approval_capacity_exceeded', 'capacity reason is explicit');
  eq(ctx.pendingCount(), 3, 'pending state stays at the cap');
  if (!first.ok) return;
  const rejected = await ctx.decideApproval({
    approvalToken: first.approvalToken, requestHash: first.requestHash,
    decision: 'reject', approver: APPROVER,
  });
  eq(rejected.ok, true, 'rejection consumed');
  eq(ctx.pendingCount(), 2, 'rejected request leaves pending state');
  ok(mint().ok, 'mint succeeds again below the cap');
});

test('02. default pending cap bounds a mint flood', () => {
  const { ctx, mint } = makeContext();
  let accepted = 0;
  let capacityRefusals = 0;
  for (let i = 0; i < 200; i++) {
    const r = mint();
    if (r.ok) accepted += 1;
    else if ((r as { reason: string }).reason === 'approval_capacity_exceeded') capacityRefusals += 1;
  }
  eq(accepted, 16, 'default cap admits sixteen pending requests');
  eq(capacityRefusals, 184, 'every further mint is an explicit capacity refusal');
  eq(ctx.pendingCount(), 16, 'pending state does not grow past the cap');
});

test('03. refused requests do not consume replay nonces or grow state', () => {
  const { ctx, mint } = makeContext();
  const badTx = validTx();
  (badTx.header as Record<string, unknown>)['expiry'] = 1_000_000_000 - 10;
  for (let i = 0; i < 300; i++) {
    const r = mint({ nonce: `bad-nonce-${i}`, txJson: badTx });
    eq(r.ok, false, 'invalid transaction refused');
  }
  eq(ctx.pendingCount(), 0, 'nothing pending after refused flood');
  // A nonce presented only on a refused request minted nothing, so there
  // is nothing to replay: the same nonce on a valid request succeeds,
  // and the nonce store was not filled by the refused flood.
  const retry = mint({ nonce: 'bad-nonce-0' });
  ok(retry.ok, 'valid mint after refused flood succeeds');
  const replay = mint({ nonce: 'bad-nonce-0' });
  eq(replay.ok, false, 'nonce of a minted request still cannot replay');
  eq((replay as { reason: string }).reason, 'nonce_replayed', 'replay reason');
});

test('04. replay-nonce store is capped and expiry reclaims it', async () => {
  let nowMs = NOW_MS;
  const { ctx, mint } = makeContext(
    { maxPendingRequests: 8, maxTrackedNonces: 4, requestTimeoutMs: 60_000 },
    () => nowMs,
  );
  for (let i = 0; i < 4; i++) {
    const r = mint();
    ok(r.ok, 'mint within nonce cap accepted');
    if (!r.ok) return;
    const rejected = await ctx.decideApproval({
      approvalToken: r.approvalToken, requestHash: r.requestHash,
      decision: 'reject', approver: APPROVER,
    });
    eq(rejected.ok, true, 'rejection frees the pending slot');
  }
  eq(ctx.pendingCount(), 0, 'no pending requests remain');
  const over = mint();
  eq(over.ok, false, 'mint over the nonce cap refused even with pending slots free');
  eq((over as { reason: string }).reason, 'approval_capacity_exceeded', 'capacity reason');
  nowMs += 61_000;
  ok(mint().ok, 'mint succeeds after tracked nonces expire');
});

test('05. expiry pruning reclaims pending slots and expired tokens never sign', async () => {
  let nowMs = NOW_MS;
  const { ctx, mint, signCalls } = makeContext(
    { maxPendingRequests: 2, requestTimeoutMs: 60_000 },
    () => nowMs,
  );
  const first = mint(); ok(first.ok, 'first mint accepted');
  ok(mint().ok, 'second mint accepted');
  eq(mint().ok, false, 'third mint refused at cap');
  nowMs += 61_000;
  if (!first.ok) return;
  const late = await ctx.decideApproval({
    approvalToken: first.approvalToken, requestHash: first.requestHash,
    decision: 'approve', approver: APPROVER,
  });
  eq(late.ok, false, 'expired request cannot be approved');
  eq((late as { reason: string }).reason, 'signing_request_expired', 'expiry reason');
  eq(signCalls(), 0, 'expired request never signed');
  eq(ctx.pendingCount(), 0, 'expired requests pruned from pending state');
  ok(mint().ok, 'mint succeeds after expiry pruning');
  eq(ctx.pendingCount(), 1, 'only the fresh request is pending');
});

test('06. in-memory decision trail keeps only the most recent records', async () => {
  const { ctx, mint } = makeContext({ maxAuditRecords: 3 });
  const requestIds: string[] = [];
  for (let i = 0; i < 5; i++) {
    const r = mint();
    ok(r.ok, 'mint accepted');
    if (!r.ok) return;
    requestIds.push(r.requestId);
    const rejected = await ctx.decideApproval({
      approvalToken: r.approvalToken, requestHash: r.requestHash,
      decision: 'reject', approver: APPROVER,
    });
    eq(rejected.ok, true, 'rejection consumed');
  }
  const trail = ctx.auditTrail();
  eq(trail.length, 3, 'trail bounded at the configured size');
  eq(trail.map((r) => r.requestId).join(','), requestIds.slice(2).join(','), 'oldest records dropped first');
});

test('07. windowed limiter state stays bounded under key rotation', () => {
  let nowMs = NOW_MS;
  const limiter = new WindowedRequestLimiter(2, 60_000, () => nowMs, 8);
  for (let i = 0; i < 8; i++) {
    eq(limiter.isLimited(`key-${i}`), false, 'new key admitted below the key cap');
    limiter.record(`key-${i}`);
  }
  eq(limiter.size, 8, 'limiter tracks at most the key cap');
  eq(limiter.isLimited('key-new'), true, 'new key refused while the key store is full of live windows');
  for (let i = 0; i < 1000; i++) {
    limiter.isLimited(`rotated-${i}`);
    limiter.record(`rotated-${i}`);
  }
  ok(limiter.size <= 8, 'key rotation cannot grow limiter state past the cap');
  nowMs += 61_000;
  eq(limiter.isLimited('key-new'), false, 'expired windows are swept and new keys admitted again');
  limiter.record('key-new');
  eq(limiter.isLimited('key-new'), false, 'one request inside the limit');
  limiter.record('key-new');
  eq(limiter.isLimited('key-new'), true, 'limit reached inside the window');
  ok(limiter.retryAfterMs('key-new') > 0, 'retry delay reported while limited');
  nowMs += 61_000;
  eq(limiter.isLimited('key-new'), false, 'window expiry admits again');
  eq(limiter.retryAfterMs('key-new'), 0, 'no retry delay once admitted');
});

async function buildHttp(extraContext: Record<string, unknown> = {}, sessionsOverride?: unknown) {
  const { ctx, signCalls } = makeContext(extraContext);
  const sessions = new SessionManager({ now: () => NOW_MS });
  const owner = sessions.createSession({ walletAddress: OWNER, agentId: '1004', network: CAIP2, pairingId: PAIRING_ID });
  const self = sessions.createSession({ walletAddress: AGENT_ACCOUNT, agentId: '1004', network: CAIP2, pairingId: PAIRING_ID });
  const handler = createPairingHandler({
    store: new PairingStore({ now: () => NOW_MS }),
    session: new WalletSession(),
    sessions: (sessionsOverride ?? sessions) as never,
    config: { network: CAIP2, defaultAgentId: '1004' },
    getAccountInfo: async () => null,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    agentWallet: { context: ctx },
  } as never);
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const api = async (path: string, body: unknown, token?: string) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as any, headers: res.headers };
  };
  let seq = 0;
  const mintHttp = (overrides: Record<string, unknown> = {}) => {
    seq += 1;
    return api('/api/agent-wallet/request', {
      origin: ORIGIN, requestId: `req-${seq}`, sessionId: PAIRING_ID,
      nonce: `nonce-${seq}`, txJson: validTx(), ...overrides,
    });
  };
  return {
    api, mintHttp, ctx, signCalls,
    ownerToken: owner.token, selfToken: self.token,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

test('08. HTTP mint rate limit admits a human pace and refuses the flood', async () => {
  const s = await buildHttp();
  try {
    let first: any = null;
    for (let i = 0; i < 10; i++) {
      const r = await s.mintHttp();
      eq(r.status, 200, 'mint inside the rate limit accepted');
      if (i === 0) first = r.json;
    }
    const over = await s.mintHttp();
    eq(over.status, 429, 'eleventh mint in the window is rate limited');
    eq(over.json.error, 'rate_limited', 'rate limit error is explicit');
    ok(Number(over.json.retryAfterMs) > 0, 'retry delay reported');
    ok(Number(over.headers.get('retry-after')) >= 1, 'Retry-After header present');
    eq(s.ctx.pendingCount(), 10, 'rate-limited mint stored nothing');
    // The decision path is not throttled by the mint limit: an already
    // pending request stays decidable by the owner session.
    const decided = await s.api('/api/agent-wallet/decision', {
      approvalToken: first.approvalToken, requestHash: first.requestHash, decision: 'reject',
    }, s.ownerToken);
    eq(decided.status, 200, 'owner decision still accepted while minting is limited');
    eq(s.signCalls(), 0, 'rejection never signs');
  } finally { await s.close(); }
});

test('09. refused mint attempts count toward the HTTP rate limit', async () => {
  const s = await buildHttp();
  try {
    for (let i = 0; i < 10; i++) {
      const r = await s.mintHttp({ origin: 'https://evil.example' });
      eq(r.status, 422, 'origin outside the allow-list refused');
      eq(r.json.error, 'origin_not_allowed', 'origin reason');
    }
    const over = await s.mintHttp();
    eq(over.status, 429, 'valid mint refused after the attempt budget is spent');
    eq(over.json.error, 'rate_limited', 'rate limit error');
    eq(s.ctx.pendingCount(), 0, 'no refused attempt stored a request');
  } finally { await s.close(); }
});

test('10. HTTP capacity exhaustion is an explicit 429, not a stored request', async () => {
  const s = await buildHttp({ maxPendingRequests: 2 });
  try {
    eq((await s.mintHttp()).status, 200, 'first mint accepted');
    eq((await s.mintHttp()).status, 200, 'second mint accepted');
    const over = await s.mintHttp();
    eq(over.status, 429, 'mint over pending capacity refused with 429');
    eq(over.json.error, 'approval_capacity_exceeded', 'capacity error is explicit');
    notOk('approvalToken' in over.json, 'no token minted over capacity');
    eq(s.ctx.pendingCount(), 2, 'pending state stays at the cap');
  } finally { await s.close(); }
});

test('11. anonymous and self approval stay refused; owner decision succeeds', async () => {
  const s = await buildHttp();
  try {
    const minted = await s.mintHttp();
    eq(minted.status, 200, 'mint accepted');
    const body = {
      approvalToken: minted.json.approvalToken,
      requestHash: minted.json.requestHash,
      decision: 'approve',
    };
    const anon = await s.api('/api/agent-wallet/decision', body);
    eq(anon.status, 401, 'anonymous decision refused');
    const self = await s.api('/api/agent-wallet/decision', body, s.selfToken);
    eq(self.status, 403, 'agent wallet account cannot approve its own request');
    eq(s.signCalls(), 0, 'neither refused decision signed');
    eq(s.ctx.pendingCount(), 1, 'refused decisions do not consume the request');
    const owner = await s.api('/api/agent-wallet/decision', body, s.ownerToken);
    eq(owner.status, 200, 'owner session decision accepted');
    eq(owner.json.response.approved, true, 'owner approval signs');
    eq(s.signCalls(), 1, 'signed exactly once');
  } finally { await s.close(); }
});

test('12. durable audit write failure never returns a signature', async () => {
  const sessions = new SessionManager({ now: () => NOW_MS });
  const owner = sessions.createSession({ walletAddress: OWNER, agentId: '1004', network: CAIP2, pairingId: PAIRING_ID });
  const failingSessions = {
    resolveSession: (token: string) => sessions.resolveSession(token),
    recordEvent: () => { throw new Error('audit store unavailable'); },
  };
  const s = await buildHttp({}, failingSessions);
  try {
    const minted = await s.mintHttp();
    eq(minted.status, 200, 'mint accepted');
    const decided = await s.api('/api/agent-wallet/decision', {
      approvalToken: minted.json.approvalToken,
      requestHash: minted.json.requestHash,
      decision: 'approve',
    }, owner.token);
    eq(decided.status, 500, 'audit failure answers an error, not the decision');
    notOk(JSON.stringify(decided.json).includes('signedTransaction'), 'no signed transaction disclosed');
    notOk(JSON.stringify(decided.json).includes('ab'.repeat(64)), 'no signature disclosed');
    const replay = await s.api('/api/agent-wallet/decision', {
      approvalToken: minted.json.approvalToken,
      requestHash: minted.json.requestHash,
      decision: 'approve',
    }, owner.token);
    eq(replay.status, 422, 'token stays consumed after the audit failure');
    eq(replay.json.error, 'unknown_approval_token', 'single-use preserved');
  } finally { await s.close(); }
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
console.log(`\nagent-wallet-approval-flood: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
