/**
 * Agent A bounded autonomous policy.
 *
 * The prepared autonomous policy for Agent A's first Testnet x402 payment:
 * exactly 1 microCCD per transaction to the verified provider payTo
 * address, on Concordium Testnet, within owner-approved spending caps,
 * with no per-transaction owner approval once active.
 *
 * Mocks only: no browser, no real wallet, no node, no transaction, no
 * broadcast. Ownership is verified through the official SDK using a
 * locally generated test key. The permission manager is exercised
 * directly AND through the real `authorizePayment` gate (with a fake
 * facilitator that counts calls).
 *
 * This suite proves the policy can be EXPRESSED and ENFORCED. It does
 * NOT activate a policy against a real wallet: no payment-ready wallet
 * exists, and activation needs separate operator approval.
 *
 * Policy under test (the prepared Agent A spec):
 *   agent    = agent-1 (Agent A, the caller in the A2A e2e driver)
 *   owner    = 4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d
 *   network  = ccd:4221332d34e1694168c2a0c0b3fd0f27 (Testnet)
 *   payTo    = 4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5 (provider B)
 *   per-tx   = 1 microCCD
 *   daily    = 10 microCCD
 *   period   = 100 microCCD / 7 days
 *   policy   = bounded_auto
 *   expiry   = activation + 24h (set by the operator at activation)
 * The provider is bound by the recipient allowlist: payTo is the
 * protected x402 service's settlement address, so a payment to any other
 * recipient is a payment to a different provider and is refused. The
 * sponsor is bound by the facilitator configuration (designated sponsor
 * 3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK), not by the
 * permission record — the permission bounds agent/network/recipient/
 * amount, the facilitator binds the sponsor.
 */

import { eq, ok, notOk } from './helpers.mjs';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import {
  PermissionManager,
  validateBoundedAutoPolicy,
  type SpendingLimits,
} from '../src/pairing/permissions.js';
import { SqlitePermissionBackend } from '../src/pairing/permissionsSqlite.js';
import { openStateDb } from '../src/pairing/persistentState.js';
import { authorizePayment } from '../src/payments/x402.js';
import type { ConsumerFacilitator } from '../src/payments/x402.js';
import type { VerifyResponse, SettleResponse } from '@x402/core/types';
import type { PaymentRequirements } from '@x402/core/types';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const OTHER_NETWORK = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AGENT_A = 'agent-1';
const AGENT_B = 'agent-2';
const PAY_TO_B = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const OTHER_RECIPIENT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const CLOCK0 = 1_000_000_000_000; // ms
const NOW0 = 1_000_000_000; // seconds

/** The prepared Agent A bounded autonomous policy (NOT activated). */
const AGENT_A_POLICY = {
  perTxMicroCcd: 1n,
  dailyMicroCcd: 10n,
  periodMicroCcd: 100n,
  periodSeconds: 7 * 86400,
  recipientAllowlist: [PAY_TO_B],
};

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// ── fixtures ────────────────────────────────────────────────────────────────

function makeTestKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      const sig = sign(null, Buffer.from(digest), privateKey);
      return { 0: { 0: sig.toString('hex') } };
    },
    getSignatureCount() {
      return 1n;
    },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address: OWNER, verifyKey: rawPub }) };
}

/** Grant the Agent A bounded policy through the strict path. */
async function grantBounded(
  m: PermissionManager,
  opts: {
    agent?: string;
    wallet?: string;
    network?: string;
    perTx?: bigint | null;
    daily?: bigint | null;
    period?: bigint | null;
    periodSeconds?: number | null;
    allowlist?: string[] | null;
    expiresAt?: number | null;
    signer?: ReturnType<typeof makeTestKey>['signer'];
    accountInfo?: ReturnType<typeof makeTestKey>['accountInfo'];
  } = {},
) {
  const key = opts.signer ? { signer: opts.signer, accountInfo: opts.accountInfo } : makeTestKey();
  const wallet = opts.wallet ?? OWNER;
  const agent = opts.agent ?? AGENT_A;
  const network = opts.network ?? CAIP2;
  const challenge = m.issueChallenge({ walletAddress: wallet, agentId: agent, network, action: 'grant' });
  const signature = await signMessage(AccountAddress.fromBase58(wallet), challenge.message, key.signer as never);
  return m.grantBoundedAutoPolicy({
    walletAddress: wallet,
    agentId: agent,
    network,
    pairingId: 'pairing-a',
    // NB: explicit null is meaningful (an unbounded cap to be refused), so
    // these use !== undefined, not ??. Only an omitted option falls back
    // to the Agent A spec.
    perTxMicroCcd: opts.perTx !== undefined ? opts.perTx : AGENT_A_POLICY.perTxMicroCcd,
    dailyMicroCcd: opts.daily !== undefined ? opts.daily : AGENT_A_POLICY.dailyMicroCcd,
    periodMicroCcd: opts.period !== undefined ? opts.period : AGENT_A_POLICY.periodMicroCcd,
    periodSeconds: opts.periodSeconds !== undefined ? opts.periodSeconds : AGENT_A_POLICY.periodSeconds,
    recipientAllowlist: opts.allowlist !== undefined ? opts.allowlist : AGENT_A_POLICY.recipientAllowlist,
    expiresAt: opts.expiresAt !== undefined ? opts.expiresAt : NOW0 + 86400,
    challenge,
    signature,
    accountInfo: key.accountInfo as never,
  });
}

/** Grant through the legacy (permissive) path. */
async function grantLegacy(
  m: PermissionManager,
  opts: {
    agent?: string;
    policy?: 'manual' | 'bounded_auto';
    limits?: SpendingLimits;
    allowlist?: string[] | null;
    expiresAt?: number | null;
    signer?: ReturnType<typeof makeTestKey>['signer'];
    accountInfo?: ReturnType<typeof makeTestKey>['accountInfo'];
  } = {},
) {
  const key = opts.signer ? { signer: opts.signer, accountInfo: opts.accountInfo } : makeTestKey();
  const agent = opts.agent ?? AGENT_A;
  const challenge = m.issueChallenge({ walletAddress: OWNER, agentId: agent, network: CAIP2, action: 'grant' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, key.signer as never);
  return m.grantPermission({
    walletAddress: OWNER,
    agentId: agent,
    network: CAIP2,
    pairingId: 'pairing-a',
    limits: opts.limits ?? { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
    recipientAllowlist: opts.allowlist === undefined ? null : opts.allowlist,
    policy: opts.policy ?? 'bounded_auto',
    expiresAt: opts.expiresAt ?? null,
    challenge,
    signature,
    accountInfo: key.accountInfo as never,
  });
}

/** Approve a pending payment approval, returning the single-use token. */
async function approveToken(
  m: PermissionManager,
  args: { approvalId: string; recipient?: string; amount?: string; context?: string },
) {
  const { signer, accountInfo } = makeTestKey();
  const challenge = m.issueChallenge({ walletAddress: OWNER, agentId: AGENT_A, network: CAIP2, action: 'approve' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, signer as never);
  return m.approveApproval({
    approvalId: args.approvalId,
    walletAddress: OWNER,
    agentId: AGENT_A,
    network: CAIP2,
    recipient: args.recipient ?? PAY_TO_B,
    amountMicroCcd: args.amount ?? '1',
    context: args.context ?? 'ctx-a',
    challenge,
    signature,
    accountInfo: accountInfo as never,
  });
}

interface CallLog { verify: number; settle: number; }

function fakeFacilitator(over: { verify?: Partial<VerifyResponse>; settle?: Partial<SettleResponse> } = {}, log?: CallLog): ConsumerFacilitator {
  const f: ConsumerFacilitator = {
    async getSupported() {
      return { kinds: [{ x402Version: 2, scheme: 'exact', network: CAIP2 }] };
    },
    async verify(_payload, _requirements) {
      if (log) log.verify += 1;
      return { isValid: true, ...over.verify } as VerifyResponse;
    },
    async settle(_payload, _requirements) {
      if (log) log.settle += 1;
      return { success: true, transaction: 'ab'.repeat(32), network: CAIP2, ...over.settle } as SettleResponse;
    },
  };
  return f;
}

function requirements(payTo: string, amount: string): PaymentRequirements {
  return {
    scheme: 'exact',
    network: CAIP2,
    amount,
    asset: 'CCD',
    payTo,
    maxTimeoutSeconds: 60,
    extra: {},
  } as unknown as PaymentRequirements;
}

/** A payload that satisfies preflight's shape checks for the given requirements. */
function payloadFor(reqs: PaymentRequirements) {
  return { x402Version: 2, accepted: reqs, payload: {} };
}

function payArgs(m: PermissionManager, over: { agent?: string; recipient?: string; amount?: string; network?: string } = {}) {
  return {
    walletAddress: OWNER,
    agentId: over.agent ?? AGENT_A,
    network: over.network ?? CAIP2,
    recipient: over.recipient ?? PAY_TO_B,
    amountMicroCcd: over.amount ?? '1',
  };
}

/** Mirror of the implementation's utcDayKey: finalized spending is keyed by UTC day. */
function utcDayKey(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

/** Finalized spending recorded for the UTC day containing `unixSeconds`. */
function spentOnDay(m: PermissionManager, unixSeconds: number): bigint {
  const p = m.getPermission(OWNER, AGENT_A, CAIP2)!;
  return p.dailySpent.get(utcDayKey(unixSeconds)) ?? 0n;
}

// ── A. the bounded Agent A policy ───────────────────────────────────────────

test('A01. strict grant with the Agent A spec succeeds; the stored record matches exactly', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  const g = await grantBounded(m);
  eq(g.ok, true, 'granted');
  const p = m.getPermission(OWNER, AGENT_A, CAIP2)!;
  eq(p.enabled, true, 'enabled');
  eq(p.policy, 'bounded_auto', 'policy');
  eq(p.limits.perTxMicroCcd, 1n, 'per-tx 1');
  eq(p.limits.dailyMicroCcd, 10n, 'daily 10');
  eq(p.limits.periodMicroCcd, 100n, 'period 100');
  eq(p.limits.periodSeconds, 7 * 86400, 'period 7d');
  eq(JSON.stringify(p.recipientAllowlist), JSON.stringify([PAY_TO_B]), 'allowlist is payTo B only');
  eq(p.expiresAt, NOW0 + 86400, 'expires in 24h');
  eq(p.agentId, AGENT_A, 'agent A only');
  eq(p.network, CAIP2, 'testnet only');
});

test('A02. a 1 microCCD payment to payTo B is allowed and reservable', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  await grantBounded(m);
  eq(m.isPaymentAllowed(payArgs(m)).ok, true, 'allowed');
  const r = m.checkAndReserve(payArgs(m));
  eq(r.ok, true, 'reserved');
  ok((r as { reservationId: string }).reservationId, 'reservation id');
});

test('A03. a payment to another recipient (another provider) is refused', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  await grantBounded(m);
  const r = m.checkAndReserve(payArgs(m, { recipient: OTHER_RECIPIENT }));
  eq(r.ok, false, 'refused');
  eq((r as { reason: string }).reason, 'recipient_not_allowed', 'reason');
  const a = m.isPaymentAllowed(payArgs(m, { recipient: OTHER_RECIPIENT }));
  eq((a as { reason: string }).reason, 'recipient_not_allowed', 'gate reason');
});

test('A04. a payment of 2 microCCD is refused and creates no reservation', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  await grantBounded(m);
  const r = m.checkAndReserve(payArgs(m, { amount: '2' }));
  eq(r.ok, false, 'refused');
  eq((r as { reason: string }).reason, 'per_tx_limit_exceeded', 'reason');
  eq(m.getPermission(OWNER, AGENT_A, CAIP2)!.reservations.size, 0, 'no reservation created');
});

test('A05. a payment on the wrong network is refused', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  await grantBounded(m);
  const r = m.checkAndReserve(payArgs(m, { network: OTHER_NETWORK }));
  eq(r.ok, false, 'refused');
  eq((r as { reason: string }).reason, 'no_permission', 'no permission on other network');
});

test('A06. Agent B has no permission under Agent A\'s grant and cannot use its reservations', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  await grantBounded(m);
  const b = m.isPaymentAllowed(payArgs(m, { agent: AGENT_B }));
  eq(b.ok, false, 'B has no permission');
  eq((b as { reason: string }).reason, 'no_permission', 'reason');
  const res = m.checkAndReserve(payArgs(m));
  eq(res.ok, true, 'A reserves');
  const id = (res as { reservationId: string }).reservationId;
  eq(m.finalizeReservation(OWNER, AGENT_B, CAIP2, id), false, 'B cannot finalize A\'s reservation');
  eq(m.releaseReservation(OWNER, AGENT_B, CAIP2, id), false, 'B cannot release A\'s reservation');
  eq(m.getPermission(OWNER, AGENT_A, CAIP2)!.reservations.get(id)?.status, 'pending', 'A\'s reservation untouched');
});

// ── B. no unlimited policy ──────────────────────────────────────────────────

test('B01. all caps null is refused as unbounded', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  const g = await grantBounded(m, { perTx: null, daily: null, period: null, periodSeconds: null });
  eq(g.ok, false, 'refused');
  eq((g as { reason: string }).reason, 'unbounded_policy', 'reason');
  eq(m.getPermission(OWNER, AGENT_A, CAIP2), undefined, 'no row created');
});

test('B02. per-tx cap missing is refused', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  const g = await grantBounded(m, { perTx: null });
  eq((g as { reason: string }).reason, 'unbounded_policy', 'reason');
});

test('B03. daily cap missing is refused', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  const g = await grantBounded(m, { daily: null });
  eq((g as { reason: string }).reason, 'unbounded_policy', 'reason');
});

test('B04. period cap missing is refused', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  const g = await grantBounded(m, { period: null, periodSeconds: null });
  eq((g as { reason: string }).reason, 'unbounded_policy', 'reason');
});

test('B05. a zero per-tx cap is refused', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  const g = await grantBounded(m, { perTx: 0n });
  eq((g as { reason: string }).reason, 'unbounded_policy', 'reason');
});

test('B06. daily cap below the per-tx cap is refused', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  const g = await grantBounded(m, { perTx: 5n, daily: 4n });
  eq((g as { reason: string }).reason, 'invalid_limits', 'reason');
});

test('B07. period cap below the daily cap is refused', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  const g = await grantBounded(m, { daily: 50n, period: 10n });
  eq((g as { reason: string }).reason, 'invalid_limits', 'reason');
});

test('B08. an empty allowlist is refused', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  const g = await grantBounded(m, { allowlist: [] });
  eq((g as { reason: string }).reason, 'invalid_recipient_allowlist', 'reason');
});

test('B09. a malformed allowlist address is refused', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  const g = await grantBounded(m, { allowlist: ['not-an-address'] });
  eq((g as { reason: string }).reason, 'invalid_recipient_allowlist', 'reason');
});

test('B10. an expiry in the past is refused', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  const g = await grantBounded(m, { expiresAt: NOW0 - 1 });
  eq((g as { reason: string }).reason, 'policy_expired', 'reason');
  eq(m.getPermission(OWNER, AGENT_A, CAIP2), undefined, 'no row created');
});

test('B11. the legacy grant path still accepts unbounded limits (strict path is the enforcement point)', async () => {
  // Deliberate boundary, not a gap: the legacy grantPermission is the
  // general-purpose grant used by manual policies, the A2A e2e driver,
  // and existing fixtures. Autonomous activation must go through
  // grantBoundedAutoPolicy (tests B01–B10); the server grant route must
  // be wired to it for autonomous activation (integration point).
  const m = new PermissionManager({ now: () => CLOCK0 });
  const g = await grantLegacy(m, { policy: 'bounded_auto' });
  eq(g.ok, true, 'legacy path unchanged');
});

// ── C. unverified wallet / recipient ────────────────────────────────────────

test('C01. a wallet the verifier rejects cannot be granted', async () => {
  const m = new PermissionManager({
    now: () => CLOCK0,
    verifyWallet: () => ({ ok: false, reason: 'wallet_not_verified' }),
  });
  const g = await grantBounded(m);
  eq(g.ok, false, 'refused');
  eq((g as { reason: string }).reason, 'wallet_not_verified', 'reason');
  eq(m.getPermission(OWNER, AGENT_A, CAIP2), undefined, 'no row created');
});

test('C02. a wallet the verifier accepts is granted', async () => {
  const m = new PermissionManager({
    now: () => CLOCK0,
    verifyWallet: () => ({ ok: true }),
  });
  const g = await grantBounded(m);
  eq(g.ok, true, 'granted');
});

test('C03. the verifier receives the exact (wallet, agent, network) tuple', async () => {
  let seen: { walletAddress: string; agentId: string; network: string } | null = null;
  const m = new PermissionManager({
    now: () => CLOCK0,
    verifyWallet: (args) => {
      seen = args;
      return { ok: true };
    },
  });
  await grantBounded(m);
  eq(seen?.walletAddress, OWNER, 'owner wallet');
  eq(seen?.agentId, AGENT_A, 'agent A');
  eq(seen?.network, CAIP2, 'testnet');
});

test('C04. the wallet hook also applies to the legacy grant path', async () => {
  const m = new PermissionManager({
    now: () => CLOCK0,
    verifyWallet: () => ({ ok: false, reason: 'wallet_not_verified' }),
  });
  const g = await grantLegacy(m);
  eq((g as { reason: string }).reason, 'wallet_not_verified', 'reason');
});

// ── V. the validator, directly ─────────────────────────────────────────────

test('V01. the Agent A spec validates', () => {
  const v = validateBoundedAutoPolicy(
    { ...AGENT_A_POLICY, expiresAt: NOW0 + 86400 },
    NOW0,
  );
  eq(v.ok, true, 'valid');
});

test('V02. the validator refuses a null per-tx cap without touching state', () => {
  const v = validateBoundedAutoPolicy(
    { ...AGENT_A_POLICY, perTxMicroCcd: null },
    NOW0,
  );
  eq((v as { reason: string }).reason, 'unbounded_policy', 'reason');
});

test('V03. the validator refuses a malformed allowlist address', () => {
  const v = validateBoundedAutoPolicy(
    { ...AGENT_A_POLICY, recipientAllowlist: ['zzzz'] },
    NOW0,
  );
  eq((v as { reason: string }).reason, 'invalid_recipient_allowlist', 'reason');
});

// ── D. reservation atomicity / concurrency ──────────────────────────────────

test('D01. daily=1: two sequential reserves, the second is refused', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  await grantBounded(m, { daily: 1n, period: 1n });
  eq(m.checkAndReserve(payArgs(m)).ok, true, 'first reserve ok');
  const second = m.checkAndReserve(payArgs(m));
  eq(second.ok, false, 'second refused');
  eq((second as { reason: string }).reason, 'daily_limit_exceeded', 'reason');
});

test('D02. two managers sharing one SQLite file cannot both reserve the daily limit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-policy-concurrency-'));
  try {
    const dbPath = join(dir, 'state.db');
    const mA = new PermissionManager({ now: () => CLOCK0, backend: new SqlitePermissionBackend(dbPath) });
    const mB = new PermissionManager({ now: () => CLOCK0, backend: new SqlitePermissionBackend(dbPath) });
    try {
      const g = await grantBounded(mA, { daily: 1n, period: 1n });
      eq(g.ok, true, 'grant on A');
      eq(mA.checkAndReserve(payArgs(mA)).ok, true, 'A reserves the daily limit');
      const b = mB.checkAndReserve(payArgs(mB));
      eq(b.ok, false, 'B refused by the same database');
      eq((b as { reason: string }).reason, 'daily_limit_exceeded', 'reason');
      eq(mB.getPermission(OWNER, AGENT_A, CAIP2)!.reservations.size, 1, 'the reservation is visible to B');
    } finally {
      mA.close();
      mB.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D03. two concurrent authorizePayment calls with daily=1: exactly one is granted, settle runs once', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  await grantBounded(m, { daily: 1n, period: 1n });
  const log: CallLog = { verify: 0, settle: 0 };
  const fac = fakeFacilitator({}, log);
  const reqs = requirements(PAY_TO_B, '1');
  const call = () =>
    authorizePayment({
      facilitator: fac,
      paymentPayload: payloadFor(reqs),
      requirements: reqs,
      settle: true,
      permissionCheck: () => m.checkAndReserve(payArgs(m)),
      onSettleSuccess: (id) => m.finalizeReservation(OWNER, AGENT_A, CAIP2, id),
      onSettleFail: (id) => m.releaseReservation(OWNER, AGENT_A, CAIP2, id),
      onAmbiguous: (id) => m.retainReservation(OWNER, AGENT_A, CAIP2, id),
    });
  const [r1, r2] = await Promise.all([call(), call()]);
  const granted = [r1, r2].filter((r) => r.granted);
  eq(granted.length, 1, 'exactly one granted');
  eq(log.settle, 1, 'settle called exactly once');
  eq(spentOnDay(m, NOW0), 1n, 'spending counted once');
});

// ── E. spending limits ──────────────────────────────────────────────────────

test('E01. a payment above the per-tx limit is refused with zero verify and zero settle calls', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  await grantBounded(m);
  const log: CallLog = { verify: 0, settle: 0 };
  const reqs = requirements(PAY_TO_B, '2');
  const r = await authorizePayment({
    facilitator: fakeFacilitator({}, log),
    paymentPayload: payloadFor(reqs),
    requirements: reqs,
    settle: true,
    permissionCheck: (p) => m.checkAndReserve(payArgs(m, { amount: p.amountMicroCcd })),
    onSettleSuccess: (id) => m.finalizeReservation(OWNER, AGENT_A, CAIP2, id),
    onSettleFail: (id) => m.releaseReservation(OWNER, AGENT_A, CAIP2, id),
    onAmbiguous: (id) => m.retainReservation(OWNER, AGENT_A, CAIP2, id),
  });
  eq(r.granted, false, 'refused');
  eq((r as { reason?: string }).reason, 'permission: per_tx_limit_exceeded', 'reason');
  eq(log.verify, 0, 'verify never called');
  eq(log.settle, 0, 'settle never called');
  eq(m.getPermission(OWNER, AGENT_A, CAIP2)!.reservations.size, 0, 'no reservation left behind');
});

test('E02. daily=10: ten reserves ok, the 11th refused, release frees capacity again', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  await grantBounded(m);
  const ids: string[] = [];
  for (let i = 0; i < 10; i++) {
    const r = m.checkAndReserve(payArgs(m));
    eq(r.ok, true, `reserve ${i + 1} ok`);
    ids.push((r as { reservationId: string }).reservationId);
  }
  const extra = m.checkAndReserve(payArgs(m));
  eq(extra.ok, false, '11th refused');
  eq((extra as { reason: string }).reason, 'daily_limit_exceeded', 'reason');
  eq(m.releaseReservation(OWNER, AGENT_A, CAIP2, ids[0]), true, 'release one');
  eq(m.checkAndReserve(payArgs(m)).ok, true, 'reserve ok again after release');
});

test('E03. period=3/7d with daily=2: the period cap binds before the daily cap on day 2', async () => {
  let clock = CLOCK0;
  const m = new PermissionManager({ now: () => clock });
  await grantBounded(m, { daily: 2n, period: 3n, expiresAt: NOW0 + 30 * 86400 });
  eq(m.checkAndReserve(payArgs(m)).ok, true, 'day 1, first');
  eq(m.checkAndReserve(payArgs(m)).ok, true, 'day 1, second');
  const thirdDay1 = m.checkAndReserve(payArgs(m));
  eq((thirdDay1 as { reason: string }).reason, 'daily_limit_exceeded', 'day 1, third hits the daily cap');
  // Next UTC day: the daily budget resets, but the 7-day period still
  // counts the two pending day-1 reservations.
  clock = CLOCK0 + 86400 * 1000;
  eq(m.checkAndReserve(payArgs(m)).ok, true, 'day 2, first (period 3/3)');
  const over = m.checkAndReserve(payArgs(m));
  eq(over.ok, false, 'day 2, second refused');
  eq((over as { reason: string }).reason, 'period_limit_exceeded', 'period cap binds while daily has room');
});

// ── F. failure handling ─────────────────────────────────────────────────────

test('F01. a failed payment releases its reservation and capacity returns', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  await grantBounded(m, { daily: 1n, period: 1n });
  const reqs = requirements(PAY_TO_B, '1');
  const r = await authorizePayment({
    facilitator: fakeFacilitator({ verify: { isValid: false, invalidReason: 'unsettled' } }),
    paymentPayload: payloadFor(reqs),
    requirements: reqs,
    settle: true,
    permissionCheck: () => m.checkAndReserve(payArgs(m)),
    onSettleSuccess: (id) => m.finalizeReservation(OWNER, AGENT_A, CAIP2, id),
    onSettleFail: (id) => m.releaseReservation(OWNER, AGENT_A, CAIP2, id),
    onAmbiguous: (id) => m.retainReservation(OWNER, AGENT_A, CAIP2, id),
  });
  eq(r.granted, false, 'refused');
  const reservations = m.getPermission(OWNER, AGENT_A, CAIP2)!.reservations;
  eq(reservations.size, 1, 'one reservation record');
  eq([...reservations.values()][0].status, 'released', 'reservation released, not counted');
  eq(m.checkAndReserve(payArgs(m)).ok, true, 'capacity freed — a later payment can reserve');
});

test('F02. an ambiguous submission retains its reservation and blocks the next reserve', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  await grantBounded(m, { daily: 1n, period: 1n });
  const reqs = requirements(PAY_TO_B, '1');
  const r = await authorizePayment({
    facilitator: fakeFacilitator({
      settle: { success: false, errorReason: 'timeout' },
    }),
    paymentPayload: payloadFor(reqs),
    requirements: reqs,
    settle: true,
    permissionCheck: () => m.checkAndReserve(payArgs(m)),
    onSettleSuccess: (id) => m.finalizeReservation(OWNER, AGENT_A, CAIP2, id),
    onSettleFail: (id) => m.releaseReservation(OWNER, AGENT_A, CAIP2, id),
    onAmbiguous: (id) => m.retainReservation(OWNER, AGENT_A, CAIP2, id),
  });
  eq(r.granted, false, 'refused');
  eq((r as { reason?: string }).reason, 'settle failed: timeout', 'reason');
  const retained = m.getPermission(OWNER, AGENT_A, CAIP2)!.reservations;
  eq(retained.size, 1, 'one reservation retained');
  eq([...retained.values()][0].status, 'retained', 'marked retained');
  const next = m.checkAndReserve(payArgs(m));
  eq(next.ok, false, 'next reserve refused while ambiguous');
  eq((next as { reason: string }).reason, 'daily_limit_exceeded', 'reason');
});

test('F03. a finalized reservation cannot be released or double-finalized; spending is counted once', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  await grantBounded(m);
  const r = m.checkAndReserve(payArgs(m));
  eq(r.ok, true, 'reserved');
  const id = (r as { reservationId: string }).reservationId;
  eq(m.finalizeReservation(OWNER, AGENT_A, CAIP2, id), true, 'finalize ok');
  eq(m.finalizeReservation(OWNER, AGENT_A, CAIP2, id), false, 'cannot double-finalize');
  eq(m.releaseReservation(OWNER, AGENT_A, CAIP2, id), false, 'cannot release a finalized reservation');
  eq(spentOnDay(m, NOW0), 1n, 'spending counted exactly once');
});

test('F04. releasing an unknown reservation id returns false', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  await grantBounded(m);
  eq(m.releaseReservation(OWNER, AGENT_A, CAIP2, 'does-not-exist'), false, 'no such reservation');
});

// ── G. manual policy can never satisfy autonomous readiness ─────────────────

test('G01. a manual policy requires an approval token for autonomous payment', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  await grantLegacy(m, { policy: 'manual', allowlist: [PAY_TO_B] });
  const r = m.isPaymentAllowed(payArgs(m));
  eq(r.ok, false, 'refused without a token');
  eq((r as { reason: string }).reason, 'approval_required', 'reason');
});

test('G02. a valid single-use token allows exactly one manual payment; replay is refused', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  await grantLegacy(m, { policy: 'manual', allowlist: [PAY_TO_B] });
  const approval = m.requestApproval({
    walletAddress: OWNER,
    agentId: AGENT_A,
    network: CAIP2,
    recipient: PAY_TO_B,
    amountMicroCcd: '1',
    context: 'ctx-a',
    ttlSeconds: 300,
  });
  ok(approval.id, 'approval requested');
  const token = await approveToken(m, { approvalId: approval.id });
  eq(token.ok, true, 'approved');
  const tokenStr = (token as { token: string }).token;
  // The approval is bound to context 'ctx-a' (paramHash); the gate must
  // be given the same context or consumption refuses on mismatch.
  eq(m.isPaymentAllowed({ ...payArgs(m), approvalToken: tokenStr, context: 'ctx-a' }).ok, true, 'first use allowed');
  const replay = m.isPaymentAllowed({ ...payArgs(m), approvalToken: tokenStr, context: 'ctx-a' });
  eq(replay.ok, false, 'replay refused');
  eq((replay as { reason: string }).reason, 'approval_not_approved', 'reason');
});

test('G03. an expired approval token is refused', async () => {
  let clock = CLOCK0;
  const m = new PermissionManager({ now: () => clock });
  await grantLegacy(m, { policy: 'manual', allowlist: [PAY_TO_B] });
  const approval = m.requestApproval({
    walletAddress: OWNER,
    agentId: AGENT_A,
    network: CAIP2,
    recipient: PAY_TO_B,
    amountMicroCcd: '1',
    context: 'ctx-a',
    ttlSeconds: 60,
  });
  const token = await approveToken(m, { approvalId: approval.id });
  const tokenStr = (token as { token: string }).token;
  clock = CLOCK0 + 120 * 1000;
  const r = m.isPaymentAllowed({ ...payArgs(m), approvalToken: tokenStr, context: 'ctx-a' });
  eq(r.ok, false, 'refused');
  eq((r as { reason: string }).reason, 'approval_expired', 'reason');
});

// ── H. expiry / revocation ──────────────────────────────────────────────────

test('H01. a revoked policy blocks both gates', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  await grantBounded(m);
  eq(m.revokePermission(OWNER, AGENT_A, CAIP2), true, 'revoked');
  eq((m.isPaymentAllowed(payArgs(m)) as { reason: string }).reason, 'permission_revoked', 'gate');
  eq((m.checkAndReserve(payArgs(m)) as { reason: string }).reason, 'permission_revoked', 'reserve');
});

test('H02. a paused policy blocks; resuming unblocks', async () => {
  const m = new PermissionManager({ now: () => CLOCK0 });
  await grantBounded(m);
  eq(m.pausePermission(OWNER, AGENT_A, CAIP2), true, 'paused');
  eq((m.isPaymentAllowed(payArgs(m)) as { reason: string }).reason, 'permission_paused', 'gate blocked');
  eq(m.resumePermission(OWNER, AGENT_A, CAIP2), true, 'resumed');
  eq(m.isPaymentAllowed(payArgs(m)).ok, true, 'gate allowed again');
});

test('H03. a policy whose expiry has passed blocks both gates', async () => {
  let clock = CLOCK0;
  const m = new PermissionManager({ now: () => clock });
  await grantBounded(m, { expiresAt: NOW0 + 86400 });
  clock = CLOCK0 + 2 * 86400 * 1000;
  eq((m.isPaymentAllowed(payArgs(m)) as { reason: string }).reason, 'permission_expired', 'gate');
  eq((m.checkAndReserve(payArgs(m)) as { reason: string }).reason, 'permission_expired', 'reserve');
});

test('H04. re-granting with a new expiry re-activates the policy', async () => {
  let clock = CLOCK0;
  const m = new PermissionManager({ now: () => clock });
  await grantBounded(m, { expiresAt: NOW0 + 86400 });
  clock = CLOCK0 + 2 * 86400 * 1000;
  eq((m.isPaymentAllowed(payArgs(m)) as { reason: string }).reason, 'permission_expired', 'expired');
  const g = await grantBounded(m, { expiresAt: NOW0 + 3 * 86400 });
  eq(g.ok, true, 're-granted');
  eq(m.isPaymentAllowed(payArgs(m)).ok, true, 'allowed again');
});

// ── I. durability (SQLite) ──────────────────────────────────────────────────

test('I01. a policy and its pending reservation survive close/reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-policy-durability-'));
  try {
    const dbPath = join(dir, 'state.db');
    const m1 = new PermissionManager({ now: () => CLOCK0, backend: new SqlitePermissionBackend(dbPath) });
    const g = await grantBounded(m1, { daily: 1n, period: 1n });
    eq(g.ok, true, 'granted');
    const r = m1.checkAndReserve(payArgs(m1));
    eq(r.ok, true, 'reserved');
    m1.close();

    const m2 = new PermissionManager({ now: () => CLOCK0, backend: new SqlitePermissionBackend(dbPath) });
    try {
      const p = m2.getPermission(OWNER, AGENT_A, CAIP2)!;
      eq(p.policy, 'bounded_auto', 'policy survived');
      eq(p.limits.perTxMicroCcd, 1n, 'limit survived');
      eq(p.reservations.size, 1, 'reservation survived');
      const next = m2.checkAndReserve(payArgs(m2));
      eq((next as { reason: string }).reason, 'daily_limit_exceeded', 'capacity still reserved after restart');
    } finally {
      m2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('I02. finalized spending survives restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-policy-spending-'));
  try {
    const dbPath = join(dir, 'state.db');
    const m1 = new PermissionManager({ now: () => CLOCK0, backend: new SqlitePermissionBackend(dbPath) });
    await grantBounded(m1, { daily: 2n, period: 2n });
    const r = m1.checkAndReserve(payArgs(m1));
    eq(r.ok, true, 'reserved');
    eq(m1.finalizeReservation(OWNER, AGENT_A, CAIP2, (r as { reservationId: string }).reservationId), true, 'finalized');
    m1.close();

    const m2 = new PermissionManager({ now: () => CLOCK0, backend: new SqlitePermissionBackend(dbPath) });
    try {
      eq(spentOnDay(m2, NOW0), 1n, 'spending survived');
      eq(m2.checkAndReserve(payArgs(m2)).ok, true, 'second unit still available');
      const third = m2.checkAndReserve(payArgs(m2));
      eq((third as { reason: string }).reason, 'daily_limit_exceeded', 'third refused');
    } finally {
      m2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('I03. expires_at is added to a pre-existing v2 database and expiry persists across reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-policy-migration-'));
  try {
    const dbPath = join(dir, 'state.db');
    // A genuine pre-change v2 database: openStateDb applies only v1 + v2.
    const probe0 = openStateDb(dbPath);
    const before = probe0.prepare('PRAGMA table_info(permissions)').all() as Array<{ name: string }>;
    eq(before.some((c) => c.name === 'expires_at'), false, 'no expires_at before the backend opens it');
    probe0.close();

    const m1 = new PermissionManager({ now: () => CLOCK0, backend: new SqlitePermissionBackend(dbPath) });
    const g = await grantBounded(m1, { expiresAt: NOW0 + 86400 });
    eq(g.ok, true, 'granted');
    m1.close();

    const probe1 = openStateDb(dbPath);
    const after = probe1.prepare('PRAGMA table_info(permissions)').all() as Array<{ name: string }>;
    eq(after.some((c) => c.name === 'expires_at'), true, 'expires_at added');
    const row = probe1.prepare('SELECT expires_at FROM permissions WHERE wallet_address=?').get(OWNER) as { expires_at: number };
    eq(row.expires_at, NOW0 + 86400, 'expiry value persisted');
    probe1.close();

    const m2 = new PermissionManager({ now: () => CLOCK0, backend: new SqlitePermissionBackend(dbPath) });
    try {
      eq(m2.getPermission(OWNER, AGENT_A, CAIP2)!.expiresAt, NOW0 + 86400, 'expiry survives reopen');
    } finally {
      m2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── runner ──────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
    console.log('ok  ', name);
  } catch (err) {
    failed++;
    console.log('FAIL', name);
    console.error(err instanceof Error ? err.stack ?? err.message : err);
  }
}
console.log(`\nagent-a-autonomous-policy: ${passed}/${tests.length} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
