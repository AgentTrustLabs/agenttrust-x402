/**
 * Persistent permission state (T2).
 *
 * Grants, spending accounting, reservations, and approval tokens survive
 * closing and reopening the SQLite database. Tests use isolated temporary
 * databases only — never a production database, never the agent-wallet
 * store (`wallets.db`).
 *
 * Mocks only: no browser, no real wallet, no node, no transaction.
 * Ownership is verified through the official SDK using a locally generated
 * test key.
 */

import { eq, ok, throws } from './helpers.mjs';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PermissionManager, type SpendingLimits } from '../src/pairing/permissions.js';
import { SqlitePermissionBackend } from '../src/pairing/permissionsSqlite.js';
import { openStateDb, STATE_SCHEMA_VERSION } from '../src/pairing/persistentState.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const OTHER_NETWORK = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const SENDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const RECIPIENT = '4MyVHYbRkAU6fqQsoSDzni6mrVz1KEvhDJoMVmDmrCgPBD8b7S';
const OTHER_RECIPIENT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const BASE_CLOCK = 1_000_000_000_000;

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
  return { signer, accountInfo: makeFakeAccountInfo({ address: SENDER, verifyKey: rawPub }) };
}

const NO_LIMITS: SpendingLimits = {
  perTxMicroCcd: null,
  dailyMicroCcd: null,
  periodMicroCcd: null,
  periodSeconds: null,
};

const DAILY_1000: SpendingLimits = {
  perTxMicroCcd: null,
  dailyMicroCcd: 1000n,
  periodMicroCcd: null,
  periodSeconds: null,
};

function tmpDb(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'agenttrust-t2-perm-'));
  return { dir, path: join(dir, 'state.db') };
}

function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/** A manager backed by the SQLite file at `dbPath`, on a mutable clock. */
function openManager(dbPath: string, clock: { now: number }): PermissionManager {
  return new PermissionManager({ now: () => clock.now, backend: new SqlitePermissionBackend(dbPath) });
}

/** Grant a permission with a freshly signed owner challenge. */
async function grant(
  manager: PermissionManager,
  opts: {
    wallet?: string;
    agent?: string;
    network?: string;
    limits?: SpendingLimits;
    allowlist?: string[] | null;
    policy?: 'manual' | 'bounded_auto';
    signer?: ReturnType<typeof makeTestKey>['signer'];
    accountInfo?: ReturnType<typeof makeTestKey>['accountInfo'];
  } = {},
) {
  const { signer, accountInfo } = opts.signer
    ? { signer: opts.signer, accountInfo: opts.accountInfo }
    : makeTestKey();
  const wallet = opts.wallet ?? SENDER;
  const agent = opts.agent ?? 'agent-1';
  const network = opts.network ?? CAIP2;
  const challenge = manager.issueChallenge({ walletAddress: wallet, agentId: agent, network, action: 'grant' });
  const signature = await signMessage(AccountAddress.fromBase58(wallet), challenge.message, signer as never);
  const result = await manager.grantPermission({
    walletAddress: wallet,
    agentId: agent,
    network,
    pairingId: 'pairing-1',
    limits: opts.limits ?? NO_LIMITS,
    recipientAllowlist: opts.allowlist === undefined ? null : opts.allowlist,
    policy: opts.policy ?? 'bounded_auto',
    challenge,
    signature,
    accountInfo: accountInfo as never,
  });
  return { result, challenge };
}

/** Approve a pending payment approval, returning the single-use token. */
async function approve(
  manager: PermissionManager,
  args: { approvalId: string; wallet?: string; agent?: string; network?: string; recipient?: string; amount?: string; context?: string },
) {
  const wallet = args.wallet ?? SENDER;
  const agent = args.agent ?? 'agent-1';
  const network = args.network ?? CAIP2;
  const recipient = args.recipient ?? RECIPIENT;
  const amount = args.amount ?? '1000';
  const context = args.context ?? 'ctx-1';
  const key = makeTestKey();
  const challenge = manager.issueChallenge({ walletAddress: wallet, agentId: agent, network, action: 'approve' });
  const signature = await signMessage(AccountAddress.fromBase58(wallet), challenge.message, key.signer as never);
  return manager.approveApproval({
    approvalId: args.approvalId,
    walletAddress: wallet,
    agentId: agent,
    network,
    recipient,
    amountMicroCcd: amount,
    context,
    challenge,
    signature,
    accountInfo: key.accountInfo as never,
  });
}

function reserve(manager: PermissionManager, amount: string) {
  return manager.checkAndReserve({
    walletAddress: SENDER,
    agentId: 'agent-1',
    network: CAIP2,
    recipient: RECIPIENT,
    amountMicroCcd: amount,
  });
}

function totalSpent(manager: PermissionManager): bigint {
  const p = manager.getPermission(SENDER, 'agent-1', CAIP2)!;
  return [...p.dailySpent.values()].reduce((a, b) => a + b, 0n);
}

// ── 1. grants ────────────────────────────────────────────────────────────────

test('01. permission grant survives restart', async () => {
  const { dir, path } = tmpDb();
  try {
    const clock = { now: BASE_CLOCK };
    const m1 = openManager(path, clock);
    const { result } = await grant(m1, {
      limits: { perTxMicroCcd: 500n, dailyMicroCcd: 1000n, periodMicroCcd: 5000n, periodSeconds: 7 * 86400 },
      allowlist: [RECIPIENT],
      policy: 'manual',
    });
    eq(result.ok, true, 'grant ok');
    m1.close();

    const m2 = openManager(path, clock);
    const p = m2.getPermission(SENDER, 'agent-1', CAIP2);
    ok(p !== undefined, 'grant found after restart');
    eq(p!.enabled, true, 'enabled');
    eq(p!.paused, false, 'not paused');
    eq(p!.revoked, false, 'not revoked');
    eq(p!.pairingId, 'pairing-1', 'pairingId');
    eq(p!.policy, 'manual', 'policy');
    eq(p!.limits.perTxMicroCcd, 500n, 'perTx');
    eq(p!.limits.dailyMicroCcd, 1000n, 'daily');
    eq(p!.limits.periodMicroCcd, 5000n, 'period');
    eq(p!.limits.periodSeconds, 7 * 86400, 'periodSeconds');
    eq(JSON.stringify(p!.recipientAllowlist), JSON.stringify([RECIPIENT]), 'allowlist');
    m2.close();
  } finally {
    cleanup(dir);
  }
});

test('02. re-grant after restart preserves spending accounting', async () => {
  const { dir, path } = tmpDb();
  try {
    const clock = { now: BASE_CLOCK };
    const m1 = openManager(path, clock);
    await grant(m1, { limits: DAILY_1000 });
    const r = reserve(m1, '600');
    eq(r.ok, true, 'reserved');
    eq(m1.finalizeReservation(SENDER, 'agent-1', CAIP2, (r as { reservationId: string }).reservationId), true, 'finalized');
    eq(totalSpent(m1), 600n, 'spent before restart');
    m1.close();

    const m2 = openManager(path, clock);
    // Re-grant with a higher daily limit: the 600 already spent must survive.
    const { result } = await grant(m2, { limits: { perTxMicroCcd: null, dailyMicroCcd: 2000n, periodMicroCcd: null, periodSeconds: null } });
    eq(result.ok, true, 're-grant ok');
    eq(totalSpent(m2), 600n, 'spending preserved across re-grant + restart');
    eq(m2.getPermission(SENDER, 'agent-1', CAIP2)!.limits.dailyMicroCcd, 2000n, 'new limit applied');
    // 600 spent + 1500 > 2000 is denied; 1400 fits exactly.
    eq(reserve(m2, '1500').ok, false, 'old spending still counts against the new limit');
    eq(reserve(m2, '1400').ok, true, 'remaining capacity usable');
    m2.close();
  } finally {
    cleanup(dir);
  }
});

test('03. spending totals survive restart', async () => {
  const { dir, path } = tmpDb();
  try {
    const clock = { now: BASE_CLOCK };
    const m1 = openManager(path, clock);
    await grant(m1, { limits: DAILY_1000 });
    const r = reserve(m1, '600');
    eq(m1.finalizeReservation(SENDER, 'agent-1', CAIP2, (r as { reservationId: string }).reservationId), true, 'finalized');
    m1.close();

    const m2 = openManager(path, clock);
    eq(totalSpent(m2), 600n, 'spent survives restart');
    eq(reserve(m2, '500').ok, false, '600 + 500 exceeds the daily 1000 cap');
    eq((reserve(m2, '500') as { reason: string }).reason, 'daily_limit_exceeded', 'reason');
    eq(reserve(m2, '400').ok, true, '600 + 400 fits');
    m2.close();
  } finally {
    cleanup(dir);
  }
});

// ── 2. reservation lifecycle ─────────────────────────────────────────────────

test('04. a finalized reservation stays finalized after restart', async () => {
  const { dir, path } = tmpDb();
  try {
    const clock = { now: BASE_CLOCK };
    const m1 = openManager(path, clock);
    await grant(m1, { limits: DAILY_1000 });
    const r = reserve(m1, '600');
    const id = (r as { reservationId: string }).reservationId;
    m1.close();

    const m2 = openManager(path, clock);
    eq(m2.finalizeReservation(SENDER, 'agent-1', CAIP2, id), true, 'finalize after restart');
    eq(totalSpent(m2), 600n, 'spend recorded');
    // A second finalize must not double-count.
    eq(m2.finalizeReservation(SENDER, 'agent-1', CAIP2, id), false, 'second finalize refused');
    eq(totalSpent(m2), 600n, 'no double-count');
    m2.close();

    const m3 = openManager(path, clock);
    const p = m3.getPermission(SENDER, 'agent-1', CAIP2)!;
    eq(p.reservations.get(id)?.status, 'finalized', 'status persisted');
    eq(totalSpent(m3), 600n, 'spend still recorded after a second restart');
    m3.close();
  } finally {
    cleanup(dir);
  }
});

test('05. a released reservation stays released after restart', async () => {
  const { dir, path } = tmpDb();
  try {
    const clock = { now: BASE_CLOCK };
    const m1 = openManager(path, clock);
    await grant(m1, { limits: DAILY_1000 });
    const r = reserve(m1, '600');
    const id = (r as { reservationId: string }).reservationId;
    m1.close();

    const m2 = openManager(path, clock);
    eq(m2.releaseReservation(SENDER, 'agent-1', CAIP2, id), true, 'release after restart');
    eq(reserve(m2, '600').ok, true, 'capacity freed by the release');
    m2.close();

    const m3 = openManager(path, clock);
    const p = m3.getPermission(SENDER, 'agent-1', CAIP2)!;
    eq(p.reservations.get(id)?.status, 'released', 'status persisted');
    eq(totalSpent(m3), 0n, 'a released reservation never becomes spending');
    m3.close();
  } finally {
    cleanup(dir);
  }
});

test('06. an ambiguous (retained) reservation stays retained after restart', async () => {
  const { dir, path } = tmpDb();
  try {
    const clock = { now: BASE_CLOCK };
    const m1 = openManager(path, clock);
    await grant(m1, { limits: DAILY_1000 });
    const r = reserve(m1, '600');
    const id = (r as { reservationId: string }).reservationId;
    eq(m1.retainReservation(SENDER, 'agent-1', CAIP2, id), true, 'retained');
    m1.close();

    const m2 = openManager(path, clock);
    const p = m2.getPermission(SENDER, 'agent-1', CAIP2)!;
    eq(p.reservations.get(id)?.status, 'retained', 'status persisted');
    // A retained reservation still occupies capacity (ambiguous outcome).
    eq(reserve(m2, '500').ok, false, 'retained capacity still counts');
    // It can still be finalized once the outcome is known.
    eq(m2.finalizeReservation(SENDER, 'agent-1', CAIP2, id), true, 'retained can finalize');
    eq(totalSpent(m2), 600n, 'spend recorded');
    m2.close();

    const m3 = openManager(path, clock);
    eq(m3.getPermission(SENDER, 'agent-1', CAIP2)!.reservations.get(id)?.status, 'finalized', 'finalized after second restart');
    m3.close();
  } finally {
    cleanup(dir);
  }
});

// ── 3. approvals ─────────────────────────────────────────────────────────────

test('07. a consumed approval cannot be reused after restart', async () => {
  const { dir, path } = tmpDb();
  try {
    const clock = { now: BASE_CLOCK };
    const m1 = openManager(path, clock);
    await grant(m1, { policy: 'manual' });
    const approval = m1.requestApproval({ walletAddress: SENDER, agentId: 'agent-1', network: CAIP2, recipient: RECIPIENT, amountMicroCcd: '1000', context: 'ctx-1' });
    const approved = await approve(m1, { approvalId: approval.id });
    eq(approved.ok, true, 'approved');
    const token = (approved as { token: string }).token;
    const params = { walletAddress: SENDER, agentId: 'agent-1', network: CAIP2, recipient: RECIPIENT, amountMicroCcd: '1000', context: 'ctx-1' };
    eq(m1.consumeApproval(token, params).ok, true, 'consumed once');
    m1.close();

    const m2 = openManager(path, clock);
    const again = m2.consumeApproval(token, params);
    eq(again.ok, false, 'replay refused after restart');
    eq((again as { reason: string }).reason, 'approval_not_approved', 'reason');
    eq(m2.getApproval(approval.id)?.status, 'consumed', 'status persisted');
    m2.close();
  } finally {
    cleanup(dir);
  }
});

test('08. an expired approval stays unusable after restart', async () => {
  const { dir, path } = tmpDb();
  try {
    const clock = { now: BASE_CLOCK };
    const m1 = openManager(path, clock);
    await grant(m1, { policy: 'manual' });
    const approval = m1.requestApproval({ walletAddress: SENDER, agentId: 'agent-1', network: CAIP2, recipient: RECIPIENT, amountMicroCcd: '1000', context: 'ctx-1', ttlSeconds: 60 });
    // Advance the clock past the 60s TTL, then restart.
    clock.now += 61_000;
    m1.close();

    const m2 = openManager(path, clock);
    const approved = await approve(m2, { approvalId: approval.id });
    eq(approved.ok, false, 'expired approval cannot be approved after restart');
    eq((approved as { reason: string }).reason, 'approval_expired', 'reason');
    eq(m2.getApproval(approval.id)?.status, 'expired', 'status marked expired');
    m2.close();
  } finally {
    cleanup(dir);
  }
});

// ── 4. concurrency ───────────────────────────────────────────────────────────

test('09. two concurrent reservations cannot exceed the limit (two connections, one file)', async () => {
  const { dir, path } = tmpDb();
  try {
    const clock = { now: BASE_CLOCK };
    const m1 = openManager(path, clock);
    const m2 = openManager(path, clock);
    await grant(m1, { limits: DAILY_1000 });
    // m2 reads the same file: the grant is visible to the second connection.
    ok(m2.getPermission(SENDER, 'agent-1', CAIP2) !== undefined, 'grant visible to second connection');
    const [a, b] = await Promise.all([
      Promise.resolve().then(() => reserve(m1, '600')),
      Promise.resolve().then(() => reserve(m2, '600')),
    ]);
    eq([a.ok, b.ok].filter(Boolean).length, 1, 'exactly one reservation granted');
    const loser = a.ok ? b : a;
    eq((loser as { reason: string }).reason, 'daily_limit_exceeded', 'loser reason');
    m1.close();
    m2.close();

    const m3 = openManager(path, clock);
    const p = m3.getPermission(SENDER, 'agent-1', CAIP2)!;
    const pending = [...p.reservations.values()].filter((r) => r.status === 'pending');
    eq(pending.length, 1, 'exactly one pending reservation after restart');
    eq(pending[0]!.amount, 600n, 'amount');
    eq(reserve(m3, '500').ok, false, '600 reserved + 500 still exceeds the cap');
    m3.close();
  } finally {
    cleanup(dir);
  }
});

test('10. two concurrent consumes of one approval leave exactly one winner', async () => {
  const { dir, path } = tmpDb();
  try {
    const clock = { now: BASE_CLOCK };
    const m1 = openManager(path, clock);
    const m2 = openManager(path, clock);
    await grant(m1, { policy: 'manual' });
    const approval = m1.requestApproval({ walletAddress: SENDER, agentId: 'agent-1', network: CAIP2, recipient: RECIPIENT, amountMicroCcd: '1000', context: 'ctx-1' });
    const approved = await approve(m1, { approvalId: approval.id });
    eq(approved.ok, true, 'approved');
    const token = (approved as { token: string }).token;
    const params = { walletAddress: SENDER, agentId: 'agent-1', network: CAIP2, recipient: RECIPIENT, amountMicroCcd: '1000', context: 'ctx-1' };
    const [a, b] = await Promise.all([
      Promise.resolve().then(() => m1.consumeApproval(token, params)),
      Promise.resolve().then(() => m2.consumeApproval(token, params)),
    ]);
    eq([a.ok, b.ok].filter(Boolean).length, 1, 'exactly one consume wins');
    m1.close();
    m2.close();

    const m3 = openManager(path, clock);
    eq(m3.getApproval(approval.id)?.status, 'consumed', 'consumed after restart');
    eq(m3.consumeApproval(token, params).ok, false, 'a third consume also fails');
    m3.close();
  } finally {
    cleanup(dir);
  }
});

// ── 5. fail-closed + lifecycle ───────────────────────────────────────────────

test('11. fail-closed network and identity checks still pass after restart', async () => {
  const { dir, path } = tmpDb();
  try {
    const clock = { now: BASE_CLOCK };
    const m1 = openManager(path, clock);
    const { result, challenge } = await grant(m1, { limits: DAILY_1000 });
    eq(result.ok, true, 'grant ok');
    m1.close();

    const m2 = openManager(path, clock);
    // Wrong network is rejected.
    const wrongNet = m2.checkAndReserve({ walletAddress: SENDER, agentId: 'agent-1', network: OTHER_NETWORK, recipient: RECIPIENT, amountMicroCcd: '100' });
    eq(wrongNet.ok, false, 'wrong network rejected');
    eq((wrongNet as { reason: string }).reason, 'no_permission', 'reason (no grant on that network)');
    // The grant's own limits still bind after restart.
    eq(reserve(m2, '1500').ok, false, 'daily limit still enforced');
    // A replayed (already consumed) grant challenge is rejected.
    const key = makeTestKey();
    const signature = await signMessage(AccountAddress.fromBase58(SENDER), challenge.message, key.signer as never);
    const replay = await m2.grantPermission({
      walletAddress: SENDER,
      agentId: 'agent-1',
      network: CAIP2,
      pairingId: 'pairing-1',
      limits: DAILY_1000,
      recipientAllowlist: null,
      policy: 'bounded_auto',
      challenge,
      signature,
      accountInfo: key.accountInfo as never,
    });
    eq(replay.ok, false, 'replayed challenge rejected');
    eq((replay as { reason: string }).reason, 'challenge_used', 'reason');
    // Store-unavailable fails closed.
    m2.setAvailable(false);
    eq(reserve(m2, '100').ok, false, 'unavailable fails closed');
    eq((reserve(m2, '100') as { reason: string }).reason, 'permission_store_unavailable', 'reason');
    m2.setAvailable(true);
    eq(reserve(m2, '100').ok, true, 'available again after re-enable');
    m2.close();
  } finally {
    cleanup(dir);
  }
});

test('12. revocation survives restart', async () => {
  const { dir, path } = tmpDb();
  try {
    const clock = { now: BASE_CLOCK };
    const m1 = openManager(path, clock);
    await grant(m1, { limits: DAILY_1000 });
    eq(m1.revokePermission(SENDER, 'agent-1', CAIP2), true, 'revoked');
    m1.close();

    const m2 = openManager(path, clock);
    const p = m2.getPermission(SENDER, 'agent-1', CAIP2)!;
    eq(p.revoked, true, 'revoked persists');
    eq(p.enabled, false, 'disabled persists');
    eq(m2.isPaymentAllowed({ walletAddress: SENDER, agentId: 'agent-1', network: CAIP2, recipient: RECIPIENT, amountMicroCcd: '100' }).ok, false, 'payment blocked');
    eq(reserve(m2, '100').ok, false, 'reserve blocked');
    m2.close();
  } finally {
    cleanup(dir);
  }
});

test('13. pause and resume survive restart', async () => {
  const { dir, path } = tmpDb();
  try {
    const clock = { now: BASE_CLOCK };
    const m1 = openManager(path, clock);
    await grant(m1, { limits: DAILY_1000 });
    eq(m1.pausePermission(SENDER, 'agent-1', CAIP2), true, 'paused');
    m1.close();

    const m2 = openManager(path, clock);
    eq(m2.getPermission(SENDER, 'agent-1', CAIP2)!.paused, true, 'paused persists');
    eq(reserve(m2, '100').ok, false, 'reserve blocked while paused');
    eq(m2.resumePermission(SENDER, 'agent-1', CAIP2), true, 'resumed');
    m2.close();

    const m3 = openManager(path, clock);
    eq(m3.getPermission(SENDER, 'agent-1', CAIP2)!.paused, false, 'resumed persists');
    eq(reserve(m3, '100').ok, true, 'reserve works after resume');
    m3.close();
  } finally {
    cleanup(dir);
  }
});

test('14. wallet unlink invalidates permissions after restart', async () => {
  const { dir, path } = tmpDb();
  try {
    const clock = { now: BASE_CLOCK };
    const m1 = openManager(path, clock);
    await grant(m1, { agent: 'agent-1', limits: DAILY_1000 });
    await grant(m1, { agent: 'agent-2', limits: DAILY_1000 });
    eq(m1.invalidateWallet(SENDER), 2, 'two permissions invalidated');
    m1.close();

    const m2 = openManager(path, clock);
    for (const agent of ['agent-1', 'agent-2']) {
      const p = m2.getPermission(SENDER, agent, CAIP2)!;
      eq(p.revoked, true, `${agent} revoked persists`);
      eq(m2.isPaymentAllowed({ walletAddress: SENDER, agentId: agent, network: CAIP2, recipient: RECIPIENT, amountMicroCcd: '100' }).ok, false, `${agent} blocked`);
    }
    m2.close();
  } finally {
    cleanup(dir);
  }
});

test('15. bigint precision survives restart (no float, no JS number)', async () => {
  const { dir, path } = tmpDb();
  try {
    const clock = { now: BASE_CLOCK };
    const huge = 123456789012345678901234567890n;
    const m1 = openManager(path, clock);
    await grant(m1, {
      limits: { perTxMicroCcd: huge, dailyMicroCcd: 999999999999999999999999999999n, periodMicroCcd: null, periodSeconds: null },
    });
    m1.close();

    const m2 = openManager(path, clock);
    const p = m2.getPermission(SENDER, 'agent-1', CAIP2)!;
    eq(p.limits.perTxMicroCcd, huge, 'per-tx limit exact');
    eq(p.limits.dailyMicroCcd, 999999999999999999999999999999n, 'daily limit exact');
    // Spending the huge amount is recorded exactly too.
    const r = reserve(m2, huge.toString());
    eq(r.ok, true, 'huge reservation fits the huge cap');
    eq(m2.finalizeReservation(SENDER, 'agent-1', CAIP2, (r as { reservationId: string }).reservationId), true, 'finalized');
    m2.close();

    const m3 = openManager(path, clock);
    eq(totalSpent(m3), huge, 'huge spend exact after a second restart');
    m3.close();
  } finally {
    cleanup(dir);
  }
});

test('16. activity log survives restart', async () => {
  const { dir, path } = tmpDb();
  try {
    const clock = { now: BASE_CLOCK };
    const m1 = openManager(path, clock);
    await grant(m1, { limits: DAILY_1000 });
    eq(reserve(m1, '600').ok, true, 'reserved');
    m1.close();

    const m2 = openManager(path, clock);
    const kinds = m2.activity(100).map((e) => e.kind);
    ok(kinds.includes('permission_granted'), 'grant event persisted');
    ok(kinds.includes('payment_reserved'), 'reserve event persisted');
    m2.close();
  } finally {
    cleanup(dir);
  }
});

test('17. migration is idempotent, versioned, and refuses a newer schema', () => {
  const { dir, path } = tmpDb();
  try {
    for (let i = 0; i < 3; i += 1) {
      const db = openStateDb(path);
      db.close();
    }
    const probe = new DatabaseSync(path);
    try {
      const v = probe.prepare('PRAGMA user_version').get() as { user_version: number };
      eq(v.user_version, STATE_SCHEMA_VERSION, 'schema version after three opens');
      const walletTables = probe.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agent_wallets'").all();
      eq(walletTables.length, 0, 'no WalletStore tables in the state DB');
      const names = (probe.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
      for (const t of ['pairings', 'pairing_events', 'permissions', 'daily_spent', 'reservations', 'approvals', 'permission_activity']) {
        ok(names.includes(t), `table ${t} exists`);
      }
    } finally {
      probe.close();
    }
    // A database whose schema is newer than this code supports is refused.
    const future = new DatabaseSync(path);
    future.exec('PRAGMA user_version = 99');
    future.close();
    throws(() => openStateDb(path), 'newer than supported', 'newer schema refused');
    const probe2 = new DatabaseSync(path);
    try {
      const v2 = probe2.prepare('PRAGMA user_version').get() as { user_version: number };
      eq(v2.user_version, 99, 'refused open left the file untouched');
    } finally {
      probe2.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── runner ───────────────────────────────────────────────────────────────────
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
console.log(`\npermission-persistence: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
