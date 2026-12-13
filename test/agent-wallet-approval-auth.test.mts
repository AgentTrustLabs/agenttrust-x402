/**
 * Authenticated approval for agent-wallet signing requests.
 *
 * A signing request may be minted by an unauthenticated requester, but the
 * decision that signs must come from a live owner session bound to the
 * same agent, network, and pairing. Knowledge of the pairing id, the
 * approval token, the request hash, or a claimed origin is not approval
 * authority.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/agent-wallet-approval-auth.test.mts
 */
import { eq, ok, notOk } from './helpers.mjs';
import { createServer } from 'node:http';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import type { AddressInfo } from 'node:net';
import { PairingStore } from '../src/pairing/pairing.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { createEmbeddedWalletContext } from '../src/pairing/embeddedWalletContext.js';

const tests: Array<[string, () => Promise<void>]> = [];
const test = (name: string, fn: () => Promise<void>) => tests.push([name, fn]);

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const NOW_MS = 1_000_000_000_000;
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const OTHER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const AGENT_ACCOUNT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const PAY_TO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const ORIGIN = 'http://127.0.0.1:4518';
const CANONICAL_ORIGIN = 'https://api.sabokun.my.id';
const WALLET_ORIGIN = 'https://wallet.sabokun.my.id';
const PAIRING_ID = 'pairing-approval-1';

function validTx() {
  return {
    version: 1,
    header: {
      sender: AGENT_ACCOUNT, nonce: 7, expiry: 1_000_000_000 + 300,
      executionEnergyAmount: 300, numSignatures: 1,
      sponsor: { account: OTHER, numSignatures: 1 },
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

async function build() {
  let clockMs = NOW_MS;
  const sessions = new SessionManager({ now: () => clockMs });
  const owner = sessions.createSession({ walletAddress: OWNER, agentId: '1004', network: CAIP2, pairingId: PAIRING_ID });
  const other = sessions.createSession({ walletAddress: OTHER, agentId: '1500', network: CAIP2, pairingId: 'pairing-other' });
  let signCalls = 0;
  const ctx = createEmbeddedWalletContext({
    allowedOrigins: [ORIGIN, CANONICAL_ORIGIN, WALLET_ORIGIN],
    sessionId: PAIRING_ID,
    walletId: 'wallet-1',
    expectedSender: AGENT_ACCOUNT,
    signer: {
      signDigest() {
        signCalls += 1;
        return { ok: true as const, signature: { 0: { 0: 'ab'.repeat(64) } }, publicKeyHex: 'cd'.repeat(32) };
      },
    },
    now: () => NOW_MS,
    policy: new AllowPolicy() as never,
    agentId: '1004',
    ownerWalletAddress: OWNER,
    network: CAIP2,
  });
  let skillCalls = 0;
  let accessCalls = 0;
  let checkoutCalls = 0;
  const checkoutView = {
    checkoutId: 'checkout-1', status: 'prepared', agentId: '1004',
    ownerWalletAddress: OWNER, walletId: 'wallet-1', network: CAIP2,
    resourceUrl: 'https://example.com/paid', requirements: {}, txJson: validTx(),
    digest: 'ee'.repeat(32), energy: '635', nonce: 7, expiry: 1_000_000_300,
    sender: AGENT_ACCOUNT, sponsor: OTHER, amountMicroCcd: '500', payTo: PAY_TO,
    createdAt: NOW_MS, expiresAt: NOW_MS + 120_000,
  };
  const store = new PairingStore({ now: () => NOW_MS });
  const challenge = store.issueChallenge('1004', CAIP2);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      return { 0: { 0: edSign(null, Buffer.from(digest), privateKey).toString('hex') } };
    },
    getSignatureCount() { return 1n; },
  };
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, signer as never);
  await store.verifyAndPair({
    agentId: '1004', walletAddress: OWNER, challengeId: challenge.id, signature,
    accountInfo: makeFakeAccountInfo({ address: OWNER, verifyKey: rawPub }) as never,
    network: CAIP2,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
  });
  const handler = createPairingHandler({
    store,
    session: new WalletSession(),
    sessions,
    config: { network: CAIP2, defaultAgentId: '1004' },
    getAccountInfo: async () => null,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    agentWallet: { context: ctx },
    skills: {
      manifest: () => ({ name: 'agenttrust.wallet', version: '1', skills: [] }),
      invoke: async () => { skillCalls += 1; return { ok: true, skill: 'wallet_get_status', data: {} }; },
    } as never,
    x402: {
      provider: { challenge: () => ({}) },
      client: { requestAccess: async () => { accessCalls += 1; return { status: 200, reason: 'paid' }; } },
    } as never,
    checkout: {
      prepare: async () => ({ ok: false, reason: 'unused' }),
      confirm: async () => { checkoutCalls += 1; return { ok: true, status: 'finalized', checkout: checkoutView, receipt: {} }; },
      cancel: () => { checkoutCalls += 1; return { ok: true, status: 'rejected', reason: 'cancelled', checkout: checkoutView }; },
      get: (id: string) => (id === 'checkout-1' ? checkoutView : null),
      reconcileCheckout: async () => ({ ok: false, reason: 'unused' }),
      cancelPreparedForAgent: () => 0,
      reservationIdForDigest: () => undefined,
    } as never,
  });
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const api = async (path: string, body?: unknown, token?: string) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as any };
  };
  let seq = 0;
  const mint = async (txJson: unknown = validTx()) => {
    seq += 1;
    const r = await api('/api/agent-wallet/request', {
      origin: ORIGIN, requestId: `req-${seq}`, sessionId: PAIRING_ID,
      nonce: `nonce-${seq}`, txJson,
    });
    eq(r.status, 200, 'request minted');
    ok(/^[0-9a-f]{64}$/.test(r.json.requestHash ?? ''), 'canonical request hash returned');
    return r.json;
  };
  return {
    api, mint, sessions, ctx,
    ownerToken: owner.token, otherToken: other.token,
    signCalls: () => signCalls,
    skillCalls: () => skillCalls,
    accessCalls: () => accessCalls,
    checkoutCalls: () => checkoutCalls,
    setClock: (ms: number) => { clockMs = ms; },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

test('01. anonymous and requester-only knowledge cannot approve; owner session can', async () => {
  const s = await build();
  try {
    const req = await s.mint();
    const anon = await s.api('/api/agent-wallet/decision', {
      approvalToken: req.approvalToken, requestHash: req.requestHash,
      decision: 'approve', origin: ORIGIN, sessionId: PAIRING_ID,
      approverWalletAddress: OWNER,
    });
    eq(anon.status, 401, 'anonymous decision refused');
    eq(s.signCalls(), 0, 'anonymous decision did not sign');
    const forged = await s.api('/api/agent-wallet/decision', {
      approvalToken: req.approvalToken, requestHash: req.requestHash, decision: 'approve',
    }, `${'11'.repeat(16)}.${'22'.repeat(32)}`);
    eq(forged.status, 401, 'forged session refused');
    eq(s.signCalls(), 0, 'forged session did not sign');
    const other = await s.api('/api/agent-wallet/decision', {
      approvalToken: req.approvalToken, requestHash: req.requestHash, decision: 'approve',
    }, s.otherToken);
    eq(other.status, 403, 'session for another agent and pairing refused');
    eq(s.signCalls(), 0, 'other session did not sign');
    const legit = await s.api('/api/agent-wallet/decision', {
      approvalToken: req.approvalToken, requestHash: req.requestHash,
      decision: 'approve', origin: ORIGIN,
      approverWalletAddress: OTHER,
    }, s.ownerToken);
    eq(legit.status, 200, 'owner decision accepted');
    eq(legit.json.response.approved, true, 'approved');
    eq(legit.json.approval.approverWalletAddress, OWNER, 'approver comes from the verified session, not the body');
    eq(legit.json.approval.requestHash, req.requestHash, 'approval bound to request hash');
    eq(s.signCalls(), 1, 'signed once');
    const audit = s.sessions.events().filter((e) => e.action === 'agent_wallet_decision');
    eq(audit.length, 1, 'one decision audit event');
    eq(audit[0]?.walletAddress, OWNER, 'audit records verified approver');
    ok(audit[0]?.detail.includes(req.requestHash), 'audit records request hash');
    notOk(JSON.stringify(audit).includes(req.approvalToken), 'audit carries no approval token');
    notOk(JSON.stringify(audit).includes(s.ownerToken), 'audit carries no session credential');
    eq(s.ctx.auditTrail().length, 1, 'context audit trail recorded');
    eq(s.ctx.auditTrail()[0]?.approverWalletAddress, OWNER, 'context audit approver');
  } finally { await s.close(); }
});

test('02. forged pairing id and forged origin are refused', async () => {
  const s = await build();
  try {
    const badPairing = await s.api('/api/agent-wallet/request', {
      origin: ORIGIN, requestId: 'req-x', sessionId: 'pairing-forged',
      nonce: 'nonce-x', txJson: validTx(),
    });
    eq(badPairing.status, 422, 'forged pairing id refused');
    eq(badPairing.json.error, 'session_mismatch', 'forged pairing reason');
    const badOrigin = await s.api('/api/agent-wallet/request', {
      origin: 'https://evil.example', requestId: 'req-y', sessionId: PAIRING_ID,
      nonce: 'nonce-y', txJson: validTx(),
    });
    eq(badOrigin.status, 422, 'origin outside allow-list refused');
    eq(badOrigin.json.error, 'origin_not_allowed', 'origin reason');
    const req = await s.mint();
    const mismatch = await s.api('/api/agent-wallet/decision', {
      approvalToken: req.approvalToken, requestHash: req.requestHash,
      decision: 'approve', origin: 'https://evil.example',
    }, s.ownerToken);
    eq(mismatch.status, 403, 'decision origin mismatch refused');
    eq(s.signCalls(), 0, 'origin mismatch did not sign');
  } finally { await s.close(); }
});

test('03. expired and revoked sessions cannot approve', async () => {
  const s = await build();
  try {
    const req = await s.mint();
    s.setClock(NOW_MS + 3_601_000);
    const expired = await s.api('/api/agent-wallet/decision', {
      approvalToken: req.approvalToken, requestHash: req.requestHash, decision: 'approve',
    }, s.ownerToken);
    eq(expired.status, 401, 'expired session refused');
    eq(expired.json.error, 'session_expired', 'expired reason');
    eq(s.signCalls(), 0, 'expired session did not sign');
    s.setClock(NOW_MS);
    const fresh = s.sessions.createSession({
      walletAddress: OWNER, agentId: '1004', network: CAIP2, pairingId: PAIRING_ID,
    });
    s.sessions.revokeSession(fresh.session.id);
    const revoked = await s.api('/api/agent-wallet/decision', {
      approvalToken: req.approvalToken, requestHash: req.requestHash, decision: 'approve',
    }, fresh.token);
    eq(revoked.status, 401, 'revoked session refused');
    eq(revoked.json.error, 'session_revoked', 'revoked reason');
    eq(s.signCalls(), 0, 'revoked session did not sign');
  } finally { await s.close(); }
});

test('04. request hash mismatch and token replay are refused', async () => {
  const s = await build();
  try {
    const req = await s.mint();
    const mismatch = await s.api('/api/agent-wallet/decision', {
      approvalToken: req.approvalToken, requestHash: '00'.repeat(32), decision: 'approve',
    }, s.ownerToken);
    eq(mismatch.status, 422, 'hash mismatch refused');
    eq(mismatch.json.error, 'request_hash_mismatch', 'hash mismatch reason');
    eq(s.signCalls(), 0, 'hash mismatch did not sign');
    const legit = await s.api('/api/agent-wallet/decision', {
      approvalToken: req.approvalToken, requestHash: req.requestHash, decision: 'approve',
    }, s.ownerToken);
    eq(legit.status, 200, 'matching hash approves after mismatch attempt');
    const replay = await s.api('/api/agent-wallet/decision', {
      approvalToken: req.approvalToken, requestHash: req.requestHash, decision: 'approve',
    }, s.ownerToken);
    eq(replay.status, 422, 'replay refused');
    eq(s.signCalls(), 1, 'replay did not sign again');
  } finally { await s.close(); }
});

test('05. concurrent decisions sign at most once and the request is immutable', async () => {
  const s = await build();
  try {
    const tx = validTx();
    const req = await s.mint(tx);
    (tx.payload as Record<string, unknown>)['toAddress'] = OTHER;
    (tx.payload as Record<string, unknown>)['amount'] = '999999';
    const body = { approvalToken: req.approvalToken, requestHash: req.requestHash, decision: 'approve' };
    const [a, b] = await Promise.all([
      s.api('/api/agent-wallet/decision', body, s.ownerToken),
      s.api('/api/agent-wallet/decision', body, s.ownerToken),
    ]);
    eq([a.status, b.status].filter((x) => x === 200).length, 1, 'exactly one concurrent decision succeeds');
    eq(s.signCalls(), 1, 'exactly one signature');
    const winner = a.status === 200 ? a : b;
    eq(winner.json.response.signedTransaction.payload.toAddress, PAY_TO, 'signed recipient is the minted request');
    eq(winner.json.response.signedTransaction.payload.amount, '500', 'signed amount is the minted request');
  } finally { await s.close(); }
});

test('06. skills, x402 access, and checkout capability routes require the bound session', async () => {
  const s = await build();
  try {
    const skillBody = { agentId: '1004', ownerWalletAddress: OWNER, network: CAIP2, skill: 'wallet_get_status', args: {} };
    eq((await s.api('/api/skills/invoke', skillBody)).status, 401, 'anonymous skill invoke refused');
    eq((await s.api('/api/skills/invoke', skillBody, s.otherToken)).status, 403, 'foreign session skill invoke refused');
    eq(s.skillCalls(), 0, 'skill not invoked without bound session');
    eq((await s.api('/api/skills/invoke', skillBody, s.ownerToken)).status, 200, 'bound session skill invoke accepted');
    eq(s.skillCalls(), 1, 'skill invoked once');

    const accessBody = { agentId: '1004', ownerWalletAddress: OWNER, network: CAIP2 };
    eq((await s.api('/api/x402/access', accessBody)).status, 401, 'anonymous x402 access refused');
    eq(s.accessCalls(), 0, 'access not run anonymously');
    const boundAccess = await s.api('/api/x402/access', accessBody, s.ownerToken);
    eq(boundAccess.status, 200, 'bound session access accepted');
    eq(s.accessCalls(), 1, 'access run once by bound session');

    eq((await s.api('/api/x402/checkout?checkoutId=checkout-1')).status, 401, 'anonymous checkout read refused');
    eq((await s.api('/api/x402/checkout?checkoutId=checkout-1', undefined, s.otherToken)).status, 403, 'foreign checkout read refused');
    eq((await s.api('/api/x402/checkout?checkoutId=checkout-1', undefined, s.ownerToken)).status, 200, 'bound checkout read accepted');
    eq((await s.api('/api/x402/cancel', { checkoutId: 'checkout-1' })).status, 401, 'anonymous checkout cancel refused');
    eq((await s.api('/api/x402/confirm', { checkoutId: 'checkout-1', signedTransaction: validTx() })).status, 401, 'anonymous checkout confirm refused');
    eq(s.checkoutCalls(), 0, 'checkout not mutated anonymously');
    eq((await s.api('/api/x402/cancel', { checkoutId: 'checkout-1' }, s.ownerToken)).status, 200, 'bound checkout cancel accepted');
    eq(s.checkoutCalls(), 1, 'checkout mutated once by bound session');
  } finally { await s.close(); }
});


test('07. configured canonical and wallet origins mint requests; unrelated origin stays refused', async () => {
  const s = await build();
  try {
    for (const [index, origin] of [CANONICAL_ORIGIN, WALLET_ORIGIN].entries()) {
      const accepted = await s.api('/api/agent-wallet/request', {
        origin, requestId: `req-origin-${index}`, sessionId: PAIRING_ID,
        nonce: `nonce-origin-${index}`, txJson: validTx(),
      });
      eq(accepted.status, 200, `${origin} accepted when configured`);
      ok(/^[0-9a-f]{64}$/.test(accepted.json.requestHash ?? ''), 'request hash returned');
    }
    const refused = await s.api('/api/agent-wallet/request', {
      origin: 'https://evil.example', requestId: 'req-origin-x', sessionId: PAIRING_ID,
      nonce: 'nonce-origin-x', txJson: validTx(),
    });
    eq(refused.status, 422, 'unrelated origin refused');
    eq(refused.json.error, 'origin_not_allowed', 'unrelated origin reason');
    eq(s.signCalls(), 0, 'origin checks never sign');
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
console.log(`\nagent-wallet-approval-auth: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
