/**
 * Embedded wallet context tests (`src/pairing/embeddedWalletContext.ts`).
 *
 * Covers the iframe side: origin allow-listing, session binding, nonce
 * replay protection, request expiry, explicit approval (no auto-sign),
 * single-use approval tokens, user rejection, and the digest-signing path
 * through an injected signer port — with the resulting signature verified
 * by the SDK primitive the facilitator's verifier uses.
 *
 * No network, no chain, no broadcast. The signer is an in-test Ed25519
 * keypair; no real keys are used.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/embedded-wallet-context.test.mts
 */

import { eq, ok, notOk } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { Transaction } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import {
  createEmbeddedWalletContext,
  type ContextSignerPort,
} from '../src/pairing/embeddedWalletContext.js';

// DENY-by-default policy double: an unscripted decide() returns DENY
// policy_not_found, never ALLOW. Scripted entries are built from the live
// request so the decision echoes it (agent, action, resource, network).
type PolicyDecisionLike = {
  decisionId: string; result: 'ALLOW' | 'DENY' | 'REQUIRE_APPROVAL';
  policyId: string | null; policyVersion: string | null; agentId: string;
  runtimeId: string | null; action: string; resource: string; network: string;
  amountMicroCcd: string | null; recipient: string | null; reasonCode: string;
  approvalId: string | null; decidedAt: number; digest: string;
};
let policyDecisionSeq = 0;
class PolicyDouble {
  decideCalls: Array<Record<string, unknown>> = [];
  private script: Array<'ALLOW' | { deny: string } | 'THROW' | 'NEVER'> = [];
  private availableFlag = true;
  isAvailable() { return this.availableFlag; }
  setAvailable(v: boolean) { this.availableFlag = v; }
  scriptAllow() { this.script.push('ALLOW'); }
  scriptDeny(reasonCode: string) { this.script.push({ deny: reasonCode }); }
  decide(req: Record<string, unknown>): PolicyDecisionLike {
    this.decideCalls.push(req);
    const next = this.script.shift();
    policyDecisionSeq += 1;
    const base = {
      decisionId: `dec_test_${policyDecisionSeq}`, policyId: null, policyVersion: null,
      agentId: req.agentId as string, runtimeId: (req.runtimeId as string) ?? null,
      action: req.action as string, resource: req.resource as string, network: req.network as string,
      amountMicroCcd: (req.amountMicroCcd as string) ?? null, recipient: (req.recipient as string) ?? null,
      approvalId: null, decidedAt: 1700000000, digest: 'dd'.repeat(32),
    };
    if (next === undefined) return { ...base, result: 'DENY', reasonCode: 'policy_not_found' };
    if (next === 'THROW') throw new Error('policy double threw');
    if (next === 'NEVER') return new Promise<PolicyDecisionLike>(() => {}) as unknown as PolicyDecisionLike;
    if (next === 'ALLOW') return { ...base, result: 'ALLOW', reasonCode: 'allowed' };
    return { ...base, result: 'DENY', reasonCode: next.deny };
  }
}

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const ORIGIN = 'http://127.0.0.1:4518';
const OTHER_ORIGIN = 'https://example.com';
const SESSION = 'session-1';
const SENDER = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const PAY_TO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const APPROVER = {
  walletAddress: OWNER, agentId: '1004',
  network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
  pairingId: SESSION, sessionId: 'session-record-1',
};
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

function makeSignerPort() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyHex = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  let calls = 0;
  const port: ContextSignerPort = {
    signDigest(args) {
      calls++;
      const sig = edSign(null, Buffer.from(args.digest), privateKey).toString('hex');
      return { ok: true, signature: { 0: { 0: sig } }, publicKeyHex };
    },
  };
  return { port, publicKeyHex, calls: () => calls };
}

function makeContext(opts: { now?: () => number; requestTimeoutMs?: number; sessionId?: string } = {}) {
  const signer = makeSignerPort();
  const policy = new PolicyDouble();
  const ctx = createEmbeddedWalletContext({
    allowedOrigins: [ORIGIN],
    sessionId: opts.sessionId ?? SESSION,
    walletId: 'w_test',
    expectedSender: SENDER,
    signer: signer.port,
    now: opts.now ?? (() => NOW_MS),
    requestTimeoutMs: opts.requestTimeoutMs ?? 120_000,
    policy: policy as never,
    agentId: '1004',
    ownerWalletAddress: OWNER,
    network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
  });
  return { ctx, signer, policy };
}

function decide(
  ctx: ReturnType<typeof createEmbeddedWalletContext>,
  handled: { approvalToken: string; requestHash: string; sessionId?: string },
  decision: 'approve' | 'reject',
  approver: typeof APPROVER = APPROVER,
) {
  return ctx.decideApproval({
    approvalToken: handled.approvalToken, requestHash: handled.requestHash,
    decision, approver: { ...approver, pairingId: handled.sessionId ?? approver.pairingId },
  } as never);
}

function request(ctx: ReturnType<typeof createEmbeddedWalletContext>, overrides: Record<string, unknown> = {}) {
  return ctx.handleRequest({
    origin: ORIGIN,
    requestId: 'req-1',
    sessionId: SESSION,
    nonce: 'nonce-1',
    txJson: validTx(),
    ...overrides,
  });
}

test('01. happy path: request mints a token, approval signs, signature verifies', async () => {
  const { ctx, signer, policy } = makeContext();
  policy.scriptAllow();
  const handled = request(ctx);
  eq(handled.ok, true, 'request accepted');
  if (!handled.ok) return;
  eq(handled.approvalRequired, true, 'approval required');
  eq(handled.summary.sender, SENDER, 'summary sender');
  eq(handled.summary.recipient, PAY_TO, 'summary recipient');
  eq(handled.summary.amountMicroCcd, '500', 'summary amount');
  eq(handled.summary.energy, 635, 'summary energy 635');
  ok(typeof handled.approvalToken === 'string' && handled.approvalToken.length > 0, 'token minted');
  // The token is NOT part of any parent-facing message shape: the approval
  // response carries no token field.
  eq(ctx.pendingCount(), 1, 'one pending');
  const decided = await decide(ctx, handled, 'approve');
  eq(decided.ok, true, 'decision accepted');
  if (!decided.ok) return;
  const response = decided.response;
  eq(response.approved, true, 'approved');
  eq(response.energy, 635, 'energy 635');
  ok(/^[0-9a-f]{64}$/.test(response.digest ?? ''), 'digest present');
  const tx = response.signedTransaction as Record<string, unknown>;
  const signable = Transaction.signableFromJSON(tx as never);
  const info = makeFakeAccountInfo({ address: SENDER, verifyKey: signer.publicKeyHex });
  const valid = await Transaction.verifySignature(
    signable,
    (tx['signatures'] as Record<string, unknown>)['sender'],
    {
      accountThreshold: info.accountThreshold,
      accountCredentials: info.accountCredentials,
      accountAddress: info.accountAddress,
    },
  );
  eq(valid, true, 'signature verifies against the signer public key');
  eq(signer.calls(), 1, 'exactly one signing call');
  eq(ctx.pendingCount(), 0, 'pending consumed');
});

test('02. no approval, no signature: an undecided request never signs', async () => {
  const { ctx, signer } = makeContext();
  const handled = request(ctx);
  eq(handled.ok, true, 'request accepted');
  eq(signer.calls(), 0, 'signer never called');
  eq(ctx.pendingCount(), 1, 'still pending');
  const unknown = await ctx.decideApproval({ approvalToken: '00'.repeat(32), requestHash: '00'.repeat(32), decision: 'approve', approver: APPROVER });
  eq(unknown.ok, false, 'unknown token refused');
  eq((unknown as { reason: string }).reason, 'unknown_approval_token', 'reason');
  eq(signer.calls(), 0, 'still never signed');
});

test('03. rejection ends the request with no signature', async () => {
  const { ctx, signer } = makeContext();
  const handled = request(ctx);
  eq(handled.ok, true, 'request accepted');
  if (!handled.ok) return;
  const decided = await decide(ctx, handled, 'reject');
  eq(decided.ok, true, 'decision accepted');
  if (!decided.ok) return;
  eq(decided.response.approved, false, 'not approved');
  eq(decided.response.reason, 'user_rejected', 'reason');
  eq(decided.response.signedTransaction, undefined, 'no signed transaction');
  eq(signer.calls(), 0, 'signer never called');
});

test('04. approval token is single-use', async () => {
  const { ctx } = makeContext();
  const handled = request(ctx);
  eq(handled.ok, true, 'request accepted');
  if (!handled.ok) return;
  const first = await decide(ctx, handled, 'reject');
  eq(first.ok, true, 'first decision accepted');
  const second = await decide(ctx, handled, 'approve');
  eq(second.ok, false, 'second decision refused');
  eq((second as { reason: string }).reason, 'unknown_approval_token', 'reason');
});

test('05. origin outside the allow-list is refused', () => {
  const { ctx, signer } = makeContext();
  const result = request(ctx, { origin: OTHER_ORIGIN });
  eq(result.ok, false, 'refused');
  eq((result as { reason: string }).reason, 'origin_not_allowed', 'reason');
  eq(signer.calls(), 0, 'nothing signed');
});

test('06. a request for another session is refused', () => {
  const { ctx, signer } = makeContext();
  const result = request(ctx, { sessionId: 'session-2' });
  eq(result.ok, false, 'refused');
  eq((result as { reason: string }).reason, 'session_mismatch', 'reason');
  eq(signer.calls(), 0, 'nothing signed');
});

test('07. a replayed nonce is refused', () => {
  const { ctx, signer } = makeContext();
  eq(request(ctx).ok, true, 'first request accepted');
  const replay = request(ctx, { requestId: 'req-2' });
  eq(replay.ok, false, 'replay refused');
  eq((replay as { reason: string }).reason, 'nonce_replayed', 'reason');
  eq(signer.calls(), 0, 'nothing signed');
});

test('08. an invalid transaction is refused before approval', () => {
  const { ctx, signer } = makeContext();
  const expired = validTx();
  (expired.header as Record<string, unknown>)['expiry'] = 1_000_000_000 - 10;
  const result = request(ctx, { txJson: expired });
  eq(result.ok, false, 'refused');
  ok((result as { reason: string }).reason.startsWith('invalid_transaction'), 'reason');
  eq(ctx.pendingCount(), 0, 'nothing pending');
  eq(signer.calls(), 0, 'nothing signed');
});

test('09. an expired request cannot be approved', async () => {
  let nowMs = NOW_MS;
  const { ctx, signer, policy } = makeContext({ now: () => nowMs, requestTimeoutMs: 60_000 });
  policy.scriptAllow();
  const handled = request(ctx);
  eq(handled.ok, true, 'request accepted');
  if (!handled.ok) return;
  nowMs += 61_000;
  const decided = await decide(ctx, handled, 'approve');
  eq(decided.ok, false, 'late decision refused');
  eq((decided as { reason: string }).reason, 'signing_request_expired', 'reason');
  eq(signer.calls(), 0, 'nothing signed');
});

test('10. session isolation: one context cannot decide another context\'s token', async () => {
  const first = makeContext({ sessionId: 'session-1' });
  const second = makeContext({ sessionId: 'session-2' });
  const handled = request(first.ctx);
  eq(handled.ok, true, 'request accepted on the first context');
  if (!handled.ok) return;
  const decided = await decide(second.ctx, handled, 'approve');
  eq(decided.ok, false, 'other context refuses the token');
  eq((decided as { reason: string }).reason, 'unknown_approval_token', 'reason');
  eq(first.signer.calls(), 0, 'nothing signed');
  eq(second.signer.calls(), 0, 'nothing signed');
});

test('11. a signer-port refusal is returned, not a signature', async () => {
  const refusing: ContextSignerPort = {
    signDigest: () => ({ ok: false, reason: 'permission_denied' }),
  };
  const policy = new PolicyDouble();
  policy.scriptAllow();
  const ctx = createEmbeddedWalletContext({
    allowedOrigins: [ORIGIN],
    sessionId: SESSION,
    policy: policy as never,
    agentId: '1004',
    ownerWalletAddress: OWNER,
    network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
    walletId: 'w_test',
    expectedSender: SENDER,
    signer: refusing,
    now: () => NOW_MS,
  });
  const handled = request(ctx);
  eq(handled.ok, true, 'request accepted');
  if (!handled.ok) return;
  const decided = await decide(ctx, handled, 'approve');
  eq(decided.ok, true, 'decision accepted');
  if (!decided.ok) return;
  eq(decided.response.approved, false, 'not approved');
  eq(decided.response.reason, 'permission_denied', 'signer reason surfaced');
  eq(decided.response.signedTransaction, undefined, 'no signed transaction');
});

test('12. the approval response carries no key material', async () => {
  const { ctx, policy } = makeContext();
  policy.scriptAllow();
  const handled = request(ctx);
  eq(handled.ok, true, 'request accepted');
  if (!handled.ok) return;
  const decided = await decide(ctx, handled, 'approve');
  if (!decided.ok) return;
  const raw = JSON.stringify(decided.response);
  notOk(/privateKey|seed|mnemonic|passphrase/i.test(raw), 'no key material in the response');
  ok(!('approvalToken' in decided.response), 'no approval token in the parent-facing response');
});

test('13. policy DENY refuses approval before signing and the token survives', async () => {
  const { ctx, signer, policy } = makeContext();
  const handled = request(ctx);
  ok(handled.ok, 'request minted');
  policy.scriptDeny('policy_not_found');
  const denied = await decide(ctx, handled, 'approve');
  eq(denied.ok, false, 'denied');
  eq((denied as { reason: string }).reason, 'policy_denied', 'policy_denied');
  eq(signer.calls(), 0, 'signer never reached');
  eq(policy.decideCalls.length, 1, 'decide called once');
  // The token stays live: after the policy is fixed, the same token signs.
  policy.scriptAllow();
  const approved = await decide(ctx, handled, 'approve');
  eq(approved.ok, true, 'retry after policy fix signs');
  eq(signer.calls(), 1, 'signer called once');
});

test('14. no policy wired refuses approval with policy_unavailable and never signs', async () => {
  const signer = makeSignerPort();
  const ctx = createEmbeddedWalletContext({
    allowedOrigins: [ORIGIN],
    sessionId: SESSION,
    walletId: 'w_test',
    expectedSender: SENDER,
    signer: signer.port,
    now: () => NOW_MS,
    requestTimeoutMs: 120_000,
    agentId: '1004',
    ownerWalletAddress: OWNER,
    network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
  });
  const handled = request(ctx);
  ok(handled.ok, 'request minted');
  const refused = await decide(ctx, handled, 'approve');
  eq(refused.ok, false, 'refused');
  eq((refused as { reason: string }).reason, 'policy_unavailable', 'policy_unavailable');
  eq(signer.calls(), 0, 'signer never reached');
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
console.log(`\nembedded-wallet-context: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
