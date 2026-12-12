/**
 * Agent wallet permissions & spending controls.
 *
 * Builds on the wallet connection and ownership verification layer and adds:
 *   - per-agent, per-wallet permissions (disabled by default)
 *   - spending limits (per-tx, daily, period) in integer microCCD
 *   - recipient allowlist + network binding
 *   - approval policy (manual / bounded_auto)
 *   - emergency controls (pause / revoke / unlink invalidation)
 *   - owner authorization via signed short-lived single-use challenges
 *   - reservation accounting for concurrent + ambiguous payments
 *   - manual approval flow bound to exact payment parameters
 *
 * Money is always integer microCCD (BigInt). No floating point anywhere.
 * State lives behind the injected `PermissionBackend` (in-memory by default,
 * SQLite via `SqlitePermissionBackend`). The public interface is unchanged:
 * every existing caller and test constructs the manager the same way.
 * Challenges are held in memory (see below): they are 300-second single-use
 * nonces, and a restart invalidates them fail-closed.
 */

import { randomBytes, createHash } from 'node:crypto';
import { AccountAddress, type AccountInfo } from '@concordium/web-sdk';
import { verifyOwnership, type OwnershipVerification } from './pairing.js';
import { isOperatorGrantor, isSponsor } from '../core/walletRoles.js';
import {
  exceedsSinglePaymentCeiling,
  resolveMaxSinglePaymentMicroCcd,
} from '../payments/paymentLimits.js';

/**
 * Reservation time-to-live, in seconds. A reservation holds capacity
 * for at most this long: 15 minutes covers the longest legitimate
 * in-flight reservation (a transaction expiry is at most 600 seconds)
 * with margin, and bounds any leak from a payment that never resolves
 * to 15 minutes instead of a day or a period.
 */
export const RESERVATION_TTL_SECONDS = 900;

/** Expiry instant (unix seconds) for a reservation created at `createdAt`. */
export function reservationExpiresAt(createdAt: number): number {
  return createdAt + RESERVATION_TTL_SECONDS;
}

// ─── types ──────────────────────────────────────────────────────────────────

export type ApprovalPolicy = 'manual' | 'bounded_auto';

export interface SpendingLimits {
  /** Max microCCD per single transaction. null = no per-tx cap (still gated by grant). */
  perTxMicroCcd: bigint | null;
  /** Max cumulative microCCD per UTC day. null = no daily cap. */
  dailyMicroCcd: bigint | null;
  /** Max cumulative microCCD per period. null = no period cap. */
  periodMicroCcd: bigint | null;
  /** Period length in seconds (e.g. 7*86400 weekly). null when periodMicroCcd is null. */
  periodSeconds: number | null;
}

export interface AgentPermission {
  pairingId: string;
  agentId: string;
  walletAddress: string;
  network: string;
  /** Payment permission is disabled until explicitly granted. */
  enabled: boolean;
  paused: boolean;
  revoked: boolean;
  limits: SpendingLimits;
  /** null = any recipient allowed. */
  recipientAllowlist: string[] | null;
  policy: ApprovalPolicy;
  /** Unix seconds after which this grant authorizes nothing. null = no expiry. */
  expiresAt: number | null;
  createdAt: number;
  updatedAt: number;
  // spending accounting (integer microCCD)
  dailySpent: Map<string, bigint>; // UTC day key -> amount
  periodStart: number; // unix seconds, aligned to period boundary
  periodSpent: bigint;
  reservations: Map<string, { amount: bigint; createdAt: number; expiresAt: number; status: 'pending' | 'finalized' | 'released' | 'retained' }>;
  // approvals
  approvals: Map<string, PaymentApproval>;
}

/** Append-only, secret-free activity record (permission changes + payment events). */
export interface ActivityEvent {
  at: number;
  kind:
    | 'permission_granted'
    | 'permission_revoked'
    | 'permission_paused'
    | 'permission_resumed'
    | 'permission_expiry_set'
    | 'wallet_invalidated'
    | 'approval_requested'
    | 'approval_approved'
    | 'approval_rejected'
    | 'payment_reserved'
    | 'payment_released'
    | 'payment_retained'
    | 'payment_finalized'
    | 'payment_reconciled'
    | 'reservation_expired'
    | 'payment_denied';
  walletAddress: string;
  agentId: string;
  network: string;
  /** Public identifiers and amounts only — never keys, signatures, or tokens. */
  detail: string;
}

export interface PaymentApproval {
  id: string;
  walletAddress: string;
  agentId: string;
  network: string;
  recipient: string;
  amountMicroCcd: string;
  context: string;
  createdAt: number;
  expiresAt: number;
  status: 'pending' | 'approved' | 'rejected' | 'consumed' | 'expired';
  token: string | null;
  /** The exact parameter hash the approval is bound to. */
  paramHash: string;
}

export interface Challenge {
  id: string;
  message: string;
  network: string;
  expiresAt: number;
  createdAt: number;
  used: boolean;
}

export type PermissionResult =
  | { ok: true }
  | { ok: false; reason: string };

export type ReserveResult =
  | { ok: true; reservationId: string }
  | { ok: false; reason: string };

// ─── helpers ────────────────────────────────────────────────────────────────

function microCcd(value: string | bigint): bigint {
  return typeof value === 'bigint' ? value : BigInt(value);
}

function utcDayKey(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function periodStart(unixSeconds: number, periodSeconds: number): number {
  return Math.floor(unixSeconds / periodSeconds) * periodSeconds;
}

function paramHash(params: { walletAddress: string; agentId: string; network: string; recipient: string; amountMicroCcd: string; context: string }): string {
  return createHash('sha256')
    .update(`${params.walletAddress}|${params.agentId}|${params.network}|${params.recipient}|${params.amountMicroCcd}|${params.context}`)
    .digest('hex');
}

function randomHex(n: number): string {
  return Buffer.from(randomBytes(n)).toString('hex');
}

function isValidAccountAddress(address: string): boolean {
  try {
    AccountAddress.fromBase58(address);
    return true;
  } catch {
    return false;
  }
}

/**
 * A bounded autonomous policy spec: every bound must be finite. The
 * nullable fields exist so validation can refuse them (rather than the
 * type system); a spec that passes validation has a finite per-tx cap, a
 * finite daily cap, a finite period cap, a non-empty recipient allowlist
 * of valid Concordium account addresses, and (when given) a future expiry.
 */
export interface BoundedAutoPolicySpec {
  perTxMicroCcd: bigint | null;
  dailyMicroCcd: bigint | null;
  periodMicroCcd: bigint | null;
  periodSeconds: number | null;
  recipientAllowlist: string[] | null;
  expiresAt?: number | null;
}

/**
 * Validate a bounded autonomous policy spec. Pure function: no state
 * change. Order is fixed (limits → allowlist → expiry) so the reason is
 * deterministic when several things are wrong.
 *
 * Besides finiteness and ordering, the per-transaction cap may not
 * exceed the single-payment ceiling: a grant cannot authorize one
 * payment larger than the ceiling. `ceiling` overrides the
 * operator-configured value (tests pass it explicitly); otherwise the
 * configured ceiling is resolved on every call. A malformed ceiling
 * configuration refuses the grant.
 */
export function validateBoundedAutoPolicy(
  spec: BoundedAutoPolicySpec,
  nowSeconds: number,
  ceiling?: bigint,
): { ok: true } | { ok: false; reason: string } {
  if (spec.perTxMicroCcd === null || spec.perTxMicroCcd <= 0n) return { ok: false, reason: 'unbounded_policy' };
  let effectiveCeiling: bigint;
  try {
    effectiveCeiling = ceiling ?? resolveMaxSinglePaymentMicroCcd();
  } catch {
    return { ok: false, reason: 'amount_ceiling_misconfigured' };
  }
  if (spec.perTxMicroCcd > effectiveCeiling) return { ok: false, reason: 'per_tx_above_ceiling' };
  if (spec.dailyMicroCcd === null || spec.dailyMicroCcd <= 0n) return { ok: false, reason: 'unbounded_policy' };
  if (spec.dailyMicroCcd < spec.perTxMicroCcd) return { ok: false, reason: 'invalid_limits' };
  if (spec.periodMicroCcd === null || spec.periodMicroCcd <= 0n) return { ok: false, reason: 'unbounded_policy' };
  if (spec.periodMicroCcd < spec.dailyMicroCcd) return { ok: false, reason: 'invalid_limits' };
  if (spec.periodSeconds === null || !Number.isSafeInteger(spec.periodSeconds) || spec.periodSeconds <= 0) {
    return { ok: false, reason: 'invalid_limits' };
  }
  if (!spec.recipientAllowlist || spec.recipientAllowlist.length === 0) {
    return { ok: false, reason: 'invalid_recipient_allowlist' };
  }
  for (const a of spec.recipientAllowlist) {
    if (typeof a !== 'string' || !isValidAccountAddress(a)) return { ok: false, reason: 'invalid_recipient_allowlist' };
    // A known wallet is not a verified provider recipient. The operator
    // grantor account and the sponsor are never valid payment recipients:
    // the grantor is the human operator's account, not a provider. The
    // token owner (4dWn… for #1004) IS the verified provider recipient,
    // so it is not rejected here.
    if (isOperatorGrantor(a)) return { ok: false, reason: 'recipient_is_operator_grantor' };
    if (isSponsor(a)) return { ok: false, reason: 'recipient_is_sponsor' };
  }
  if (spec.expiresAt != null && spec.expiresAt <= nowSeconds) return { ok: false, reason: 'policy_expired' };
  return { ok: true };
}

// ─── permission challenge ───────────────────────────────────────────────────

export interface ChallengeOptions {
  walletAddress: string;
  agentId: string;
  network: string;
  action: string;
  ttlSeconds?: number;
  now?: () => number;
  random?: (n: number) => Uint8Array;
}

export function createPermissionChallenge(opts: ChallengeOptions): Challenge {
  const now = opts.now ?? (() => Date.now());
  const ttl = opts.ttlSeconds ?? 300;
  const rnd = opts.random ?? ((n) => Uint8Array.from(randomBytes(n)));
  const nonce = Buffer.from(rnd(16)).toString('hex');
  const nowSec = Math.floor(now() / 1000);
  const expiresAt = nowSec + ttl;
  const id = createHash('sha256').update(`${opts.walletAddress}:${opts.agentId}:${opts.network}:${opts.action}:${nonce}:${expiresAt}`).digest('hex');
  const message = `AgentTrust permission\nwallet=${opts.walletAddress}\nagent=${opts.agentId}\nnetwork=${opts.network}\naction=${opts.action}\nnonce=${nonce}\nexpires=${expiresAt}`;
  return { id, message, network: opts.network, expiresAt, createdAt: nowSec, used: false };
}

export function challengeStatus(c: Challenge, network: string, nowSeconds: number): { ok: true } | { ok: false; reason: 'wrong_network' | 'challenge_expired' | 'challenge_used' } {
  if (c.network !== network) return { ok: false, reason: 'wrong_network' };
  if (c.used) return { ok: false, reason: 'challenge_used' };
  if (nowSeconds > c.expiresAt) return { ok: false, reason: 'challenge_expired' };
  return { ok: true };
}

// ─── permission manager ─────────────────────────────────────────────────────

/**
 * Durable permission state, behind a narrow interface so the manager logic
 * never knows whether state lives in memory or in SQLite.
 *
 * The backend holds permission grants, daily/period spending, reservations,
 * approvals, and the activity log. Challenges are NOT part of the backend:
 * they are 300-second single-use nonces held in memory by the manager.
 *
 * Multi-step mutations run inside `transact`, so a read-check-write
 * (notably `checkAndReserve`) is atomic. `transitionApproval` is the
 * single-use proof for approval tokens: it moves a status only when the
 * row is still in the expected status and unexpired, and the affected-row
 * count says whether this caller won the race.
 */
export interface PermissionBackend {
  getPermission(walletAddress: string, agentId: string, network: string): AgentPermission | undefined;
  listPermissions(walletAddress?: string): AgentPermission[];
  /** Full upsert of a permission and its children (upsert-only, no deletes). */
  savePermission(p: AgentPermission): void;
  /** Run `fn` in one writer transaction; nested calls join the outer one. */
  transact<T>(fn: () => T): T;
  getApproval(id: string): PaymentApproval | undefined;
  findApprovalByToken(token: string): PaymentApproval | undefined;
  listApprovals(walletAddress: string, agentId: string, network: string): PaymentApproval[];
  saveApproval(a: PaymentApproval): void;
  /**
   * Atomically move an approval from `expectedStatus` to `toStatus` (and
   * set its token), only if it has not expired by `now`. True only when
   * exactly one row moved.
   */
  transitionApproval(
    id: string,
    expectedStatus: PaymentApproval['status'],
    toStatus: PaymentApproval['status'],
    token: string | null,
    now: number,
  ): boolean;
  logActivity(e: ActivityEvent): void;
  activity(limit: number): ActivityEvent[];
  close(): void;
}

/** In-memory backend: the pre-T2 behaviour, preserved exactly. */
export class InMemoryPermissionBackend implements PermissionBackend {
  private readonly permissions = new Map<string, AgentPermission>(); // key = wallet|agent|network
  private readonly approvalsGlobal = new Map<string, PaymentApproval>();
  private readonly activityLog: ActivityEvent[] = [];

  private key(walletAddress: string, agentId: string, network: string): string {
    return `${walletAddress}|${agentId}|${network}`;
  }

  getPermission(walletAddress: string, agentId: string, network: string): AgentPermission | undefined {
    return this.permissions.get(this.key(walletAddress, agentId, network));
  }

  listPermissions(walletAddress?: string): AgentPermission[] {
    return [...this.permissions.values()].filter((p) => (walletAddress === undefined ? true : p.walletAddress === walletAddress));
  }

  savePermission(p: AgentPermission): void {
    this.permissions.set(this.key(p.walletAddress, p.agentId, p.network), p);
  }

  transact<T>(fn: () => T): T {
    return fn();
  }

  getApproval(id: string): PaymentApproval | undefined {
    return this.approvalsGlobal.get(id);
  }

  findApprovalByToken(token: string): PaymentApproval | undefined {
    for (const a of this.approvalsGlobal.values()) {
      if (a.token === token) return a;
    }
    return undefined;
  }

  listApprovals(walletAddress: string, agentId: string, network: string): PaymentApproval[] {
    return [...this.approvalsGlobal.values()].filter(
      (a) => a.walletAddress === walletAddress && a.agentId === agentId && a.network === network,
    );
  }

  saveApproval(a: PaymentApproval): void {
    this.approvalsGlobal.set(a.id, a);
    // Keep the permission's own approvals map in sync (same object), so a
    // later grant/revoke that iterates it sees this approval too.
    const p = this.permissions.get(this.key(a.walletAddress, a.agentId, a.network));
    if (p) p.approvals.set(a.id, a);
  }

  transitionApproval(
    id: string,
    expectedStatus: PaymentApproval['status'],
    toStatus: PaymentApproval['status'],
    token: string | null,
    now: number,
  ): boolean {
    const a = this.approvalsGlobal.get(id);
    if (!a || a.status !== expectedStatus || now > a.expiresAt) return false;
    a.status = toStatus;
    a.token = token;
    return true;
  }

  logActivity(e: ActivityEvent): void {
    this.activityLog.push(e);
  }

  activity(limit = 100): ActivityEvent[] {
    return this.activityLog.slice(-limit);
  }

  close(): void {
    // nothing to release
  }
}

export interface PermissionManagerOptions {
  now?: () => number;
  random?: (n: number) => Uint8Array;
  /** Durable state backend. Defaults to in-memory; pass a `SqlitePermissionBackend` for persistence. */
  backend?: PermissionBackend;
  /**
   * Optional wallet-verification hook, consulted by `grantPermission`
   * after ownership is verified and before the grant is written. The
   * caller (launcher) wires it to the wallet store so a policy can only
   * be activated against a verified agent wallet (on-chain account,
   * verified recovery credential). No hook = no wallet check (the
   * readiness gate remains the backstop: a policy alone never makes an
   * unverified wallet payment-ready).
   */
  verifyWallet?: (args: { walletAddress: string; agentId: string; network: string }) => { ok: true } | { ok: false; reason: string };
}

export class PermissionManager {
  private readonly now: () => number;
  private readonly random: (n: number) => Uint8Array;
  private readonly backend: PermissionBackend;
  private readonly verifyWallet: PermissionManagerOptions['verifyWallet'];
  private readonly challenges = new Map<string, Challenge>();
  private nonceCounter = 0;
  private available = true;

  constructor(opts: PermissionManagerOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.random = opts.random ?? ((n) => Uint8Array.from(randomBytes(n)));
    this.backend = opts.backend ?? new InMemoryPermissionBackend();
    this.verifyWallet = opts.verifyWallet;
    // Startup recovery: reservations left expired by a previous process
    // (or a restart) are reclaimed on open, so capacity is not held by
    // a record no live process will ever finalize or release. Guarded:
    // a store that cannot be read here stays readable by the periodic
    // sweeper instead of failing construction.
    try {
      this.reclaimExpiredReservations();
    } catch {
      // Reclaim is retried by the periodic sweeper; construction must not fail on it.
    }
  }

  /**
   * Reclaim expired reservations durably: every 'pending' or 'retained'
   * reservation past its expiry becomes 'released' and stops counting
   * against capacity. Returns the number reclaimed. The expiry is
   * stored with the record, so this survives a process restart — the
   * same pass runs on store open (constructor) and periodically via
   * `startExpiredReservationSweeper`.
   */
  reclaimExpiredReservations(nowSeconds?: number): number {
    if (!this.available) return 0;
    const now = nowSeconds ?? this.nowSec();
    let reclaimed = 0;
    return this.backend.transact(() => {
      for (const p of this.backend.listPermissions()) {
        let changed = false;
        for (const [id, r] of p.reservations) {
          if (r.status !== 'pending' && r.status !== 'retained') continue;
          const expiresAt = r.expiresAt ?? reservationExpiresAt(r.createdAt);
          if (expiresAt > now) continue;
          r.status = 'released';
          changed = true;
          reclaimed++;
          this.log('reservation_expired', p.walletAddress, p.agentId, p.network, `amount=${r.amount} reservation=${id}`);
        }
        if (changed) this.backend.savePermission(p);
      }
      return reclaimed;
    });
  }

  /**
   * Start a periodic pass reclaiming expired reservations (default
   * every 60 seconds). Returns a stop function. The interval is
   * unref'd and never throws: a failed pass is retried on the next
   * tick. Callers that own the process (launchers) start this once;
   * short-lived managers (tests, one-shot CLIs) do not need it — the
   * constructor pass and the lazy expiry in the counting functions
   * already bound the leak.
   */
  startExpiredReservationSweeper(intervalMs = 60_000): () => void {
    const timer = setInterval(() => {
      try {
        this.reclaimExpiredReservations();
      } catch {
        // Retried on the next tick; a failed sweep must never crash the process.
      }
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    return () => clearInterval(timer);
  }

  /** Release the backend (closes the SQLite connection when durable). */
  close(): void {
    this.backend.close();
  }

  /** Mark the store unavailable (fail-closed). */
  setAvailable(v: boolean): void {
    this.available = v;
  }
  isAvailable(): boolean {
    return this.available;
  }

  private log(kind: ActivityEvent['kind'], walletAddress: string, agentId: string, network: string, detail: string): void {
    this.backend.logActivity({ at: this.nowSec(), kind, walletAddress, agentId, network, detail });
  }

  /** Append-only activity log. Secret-free by construction. */
  activity(limit = 100): ActivityEvent[] {
    return this.backend.activity(limit);
  }

  private nowSec(): number {
    return Math.floor(this.now() / 1000);
  }

  /** Unix seconds on the manager's clock (public; injectable in tests). */
  nowSecondsPublic(): number {
    return this.nowSec();
  }

  /** Approvals for one (wallet, agent) pair, newest last. */
  listApprovals(walletAddress: string, agentId: string, network: string): PaymentApproval[] {
    return this.backend.listApprovals(walletAddress, agentId, network);
  }

  // ── challenges ──────────────────────────────────────────────────────────

  issueChallenge(opts: ChallengeOptions): Challenge {
    const c = createPermissionChallenge({ ...opts, now: this.now, random: this.random });
    this.challenges.set(c.id, c);
    return c;
  }

  getChallenge(id: string): Challenge | undefined {
    return this.challenges.get(id);
  }

  consumeChallenge(id: string): boolean {
    const c = this.challenges.get(id);
    if (!c || c.used) return false;
    c.used = true;
    return true;
  }

  // ── grant / revoke / pause ──────────────────────────────────────────────

  /**
   * Grant or update a permission. Requires a verified owner: the caller must have
   * already verified ownership (pass the result). Returns the permission record.
   */
  grantPermission(args: {
    walletAddress: string;
    agentId: string;
    network: string;
    pairingId: string;
    limits: SpendingLimits;
    recipientAllowlist: string[] | null;
    policy: ApprovalPolicy;
    /** Unix seconds after which this grant authorizes nothing. null/omitted = no expiry. */
    expiresAt?: number | null;
    challenge: Challenge;
    signature: unknown;
    accountInfo: Pick<AccountInfo, 'accountThreshold' | 'accountCredentials' | 'accountAddress'> | null;
  }): Promise<PermissionResult & { permission?: AgentPermission }> {
    if (!this.available) return Promise.resolve({ ok: false, reason: 'permission_store_unavailable' });

    // verify ownership first
    const status = challengeStatus(args.challenge, args.network, this.nowSec());
    if (!status.ok) return Promise.resolve({ ok: false, reason: status.reason });
    // A grant with an already-past expiry authorizes nothing.
    if (args.expiresAt != null && args.expiresAt <= this.nowSec()) {
      return Promise.resolve({ ok: false, reason: 'policy_expired' });
    }
    // ownership verification is async
    return (async () => {
      const ownership: OwnershipVerification = await verifyOwnership({
        walletAddress: args.walletAddress,
        challenge: args.challenge,
        signature: args.signature,
        accountInfo: args.accountInfo,
        network: args.network,
        nowSeconds: this.nowSec(),
      });
      if (!ownership.ok) return { ok: false, reason: ownership.reason ?? 'invalid_signature' };
      // Wallet verification (when the launcher wired a hook): a policy
      // must not be activated against an unverified wallet. Runs after
      // ownership so only the verified owner learns the outcome, and
      // before the challenge is consumed so a refusal burns nothing.
      if (this.verifyWallet) {
        const w = this.verifyWallet({ walletAddress: args.walletAddress, agentId: args.agentId, network: args.network });
        if (!w.ok) return { ok: false, reason: w.reason };
      }
      if (!this.consumeChallenge(args.challenge.id)) return { ok: false, reason: 'challenge_used' };

      const now = this.nowSec();
      // The load + grant + log run in one transaction, so a concurrent grant
      // cannot interleave between reading the existing accounting and
      // writing the new grant. Re-granting preserves the existing spending
      // accounting (daily/period spent, reservations, approvals); only the
      // grant fields (limits, allowlist, policy, flags, expiry) are replaced.
      const perm = this.backend.transact(() => {
        const existing = this.backend.getPermission(args.walletAddress, args.agentId, args.network);
        const p: AgentPermission = {
          pairingId: args.pairingId,
          agentId: args.agentId,
          walletAddress: args.walletAddress,
          network: args.network,
          enabled: true,
          paused: false,
          revoked: false,
          limits: args.limits,
          recipientAllowlist: args.recipientAllowlist,
          policy: args.policy,
          expiresAt: args.expiresAt ?? null,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
          dailySpent: existing?.dailySpent ?? new Map(),
          periodStart: existing?.periodStart ?? periodStart(now, args.limits.periodSeconds ?? 86400),
          periodSpent: existing?.periodSpent ?? 0n,
          reservations: existing?.reservations ?? new Map(),
          approvals: existing?.approvals ?? new Map(),
        };
        this.backend.savePermission(p);
        this.log('permission_granted', args.walletAddress, args.agentId, args.network, `policy=${args.policy} perTx=${args.limits.perTxMicroCcd ?? 'none'} daily=${args.limits.dailyMicroCcd ?? 'none'} period=${args.limits.periodMicroCcd ?? 'none'}/${args.limits.periodSeconds ?? 'none'}s allowlist=${args.recipientAllowlist ? args.recipientAllowlist.length : 'any'}`);
        return p;
      });
      return { ok: true, permission: perm };
    })();
  }

  // ── bounded autonomous policy ──────────────────────────────────────────

  /**
   * The strict creation path for autonomous (`bounded_auto`) activation.
   * A bounded autonomous policy must carry a finite per-transaction cap, a
   * finite daily cap, a finite period cap, a non-empty recipient allowlist
   * of valid Concordium account addresses, and (when given) a future
   * expiry. Anything less is an unbounded policy and is refused here —
   * the legacy `grantPermission` stays permissive for manual policies and
   * test fixtures, so it must never be used to activate autonomous
   * payments. The spec is validated before any challenge is consumed, so
   * a refused spec leaves no state behind.
   */
  grantBoundedAutoPolicy(args: {
    walletAddress: string;
    agentId: string;
    network: string;
    pairingId: string;
    perTxMicroCcd: bigint | null;
    dailyMicroCcd: bigint | null;
    periodMicroCcd: bigint | null;
    periodSeconds: number | null;
    recipientAllowlist: string[] | null;
    expiresAt?: number | null;
    challenge: Challenge;
    signature: unknown;
    accountInfo: Pick<AccountInfo, 'accountThreshold' | 'accountCredentials' | 'accountAddress'> | null;
  }): Promise<PermissionResult & { permission?: AgentPermission }> {
    const spec = validateBoundedAutoPolicy(
      {
        perTxMicroCcd: args.perTxMicroCcd,
        dailyMicroCcd: args.dailyMicroCcd,
        periodMicroCcd: args.periodMicroCcd,
        periodSeconds: args.periodSeconds,
        recipientAllowlist: args.recipientAllowlist,
        expiresAt: args.expiresAt ?? null,
      },
      this.nowSec(),
    );
    if (!spec.ok) return Promise.resolve(spec);
    return this.grantPermission({
      walletAddress: args.walletAddress,
      agentId: args.agentId,
      network: args.network,
      pairingId: args.pairingId,
      limits: {
        perTxMicroCcd: args.perTxMicroCcd,
        dailyMicroCcd: args.dailyMicroCcd,
        periodMicroCcd: args.periodMicroCcd,
        periodSeconds: args.periodSeconds,
      },
      recipientAllowlist: args.recipientAllowlist,
      policy: 'bounded_auto',
      expiresAt: args.expiresAt ?? null,
      challenge: args.challenge,
      signature: args.signature,
      accountInfo: args.accountInfo,
    });
  }

  revokePermission(walletAddress: string, agentId: string, network: string): boolean {
    return this.backend.transact(() => {
      const p = this.backend.getPermission(walletAddress, agentId, network);
      if (!p) return false;
      p.revoked = true;
      p.enabled = false;
      p.paused = false;
      p.updatedAt = this.nowSec();
      // invalidate outstanding approvals
      for (const a of p.approvals.values()) {
        if (a.status === 'pending' || a.status === 'approved') a.status = 'expired';
      }
      this.backend.savePermission(p);
      this.log('permission_revoked', p.walletAddress, p.agentId, p.network, 'explicit revocation');
      return true;
    });
  }

  pausePermission(walletAddress: string, agentId: string, network: string): boolean {
    return this.backend.transact(() => {
      const p = this.backend.getPermission(walletAddress, agentId, network);
      if (!p || p.revoked) return false;
      p.paused = true;
      p.updatedAt = this.nowSec();
      this.backend.savePermission(p);
      this.log('permission_paused', p.walletAddress, p.agentId, p.network, 'paused');
      return true;
    });
  }

  resumePermission(walletAddress: string, agentId: string, network: string): boolean {
    return this.backend.transact(() => {
      const p = this.backend.getPermission(walletAddress, agentId, network);
      if (!p || p.revoked) return false;
      p.paused = false;
      p.updatedAt = this.nowSec();
      this.backend.savePermission(p);
      this.log('permission_resumed', p.walletAddress, p.agentId, p.network, 'resumed');
      return true;
    });
  }

  /** Unlinking a wallet invalidates all its agent permissions. */
  invalidateWallet(walletAddress: string): number {
    return this.backend.transact(() => {
      let count = 0;
      for (const p of this.backend.listPermissions(walletAddress)) {
        p.revoked = true;
        p.enabled = false;
        p.paused = false;
        p.updatedAt = this.nowSec();
        for (const a of p.approvals.values()) {
          if (a.status === 'pending' || a.status === 'approved') a.status = 'expired';
        }
        this.backend.savePermission(p);
        this.log('wallet_invalidated', p.walletAddress, p.agentId, p.network, 'wallet unlinked');
        count++;
      }
      return count;
    });
  }

  getPermission(walletAddress: string, agentId: string, network: string): AgentPermission | undefined {
    return this.backend.getPermission(walletAddress, agentId, network);
  }

  listPermissions(walletAddress?: string): AgentPermission[] {
    return this.backend.listPermissions(walletAddress);
  }

  // ── spending check + reservation ────────────────────────────────────────

  /**
   * Synchronous check + reserve. Must be called before any await in the payment
   * path so concurrent requests cannot interleave between check and reserve.
   * The whole read-check-write runs in one transaction, so two concurrent
   * reservations cannot together exceed a limit.
   */
  checkAndReserve(args: {
    walletAddress: string;
    agentId: string;
    network: string;
    recipient: string;
    amountMicroCcd: string;
  }): ReserveResult {
    if (!this.available) return { ok: false, reason: 'permission_store_unavailable' };
    return this.backend.transact(() => {
      const p = this.backend.getPermission(args.walletAddress, args.agentId, args.network);
      if (!p) return { ok: false, reason: 'no_permission' };
      if (p.revoked) return { ok: false, reason: 'permission_revoked' };
      if (!p.enabled) return { ok: false, reason: 'permission_disabled' };
      if (p.paused) return { ok: false, reason: 'permission_paused' };
      if (p.expiresAt != null && this.nowSec() > p.expiresAt) return { ok: false, reason: 'permission_expired' };
      if (p.network !== args.network) return { ok: false, reason: 'wrong_network' };

      let amount: bigint;
      try {
        amount = microCcd(args.amountMicroCcd);
      } catch {
        return { ok: false, reason: 'invalid_amount' };
      }
      if (amount <= 0n) return { ok: false, reason: 'invalid_amount' };

      // recipient allowlist
      if (p.recipientAllowlist && p.recipientAllowlist.length > 0) {
        if (!p.recipientAllowlist.includes(args.recipient)) return { ok: false, reason: 'recipient_not_allowed' };
      }

      // per-tx limit
      if (p.limits.perTxMicroCcd !== null && amount > p.limits.perTxMicroCcd) {
        return { ok: false, reason: 'per_tx_limit_exceeded' };
      }

      const now = this.nowSec();

      // daily limit (UTC day)
      if (p.limits.dailyMicroCcd !== null) {
        const dayKey = utcDayKey(now);
        const spent = p.dailySpent.get(dayKey) ?? 0n;
        const reserved = this.reservedInDay(p, dayKey, undefined, now);
        if (spent + reserved + amount > p.limits.dailyMicroCcd) {
          return { ok: false, reason: 'daily_limit_exceeded' };
        }
      }

      // period limit
      let rolledOver = false;
      if (p.limits.periodMicroCcd !== null && p.limits.periodSeconds !== null) {
        const ps = periodStart(now, p.limits.periodSeconds);
        // reset if new period
        if (ps !== p.periodStart) {
          p.periodStart = ps;
          p.periodSpent = 0n;
          rolledOver = true;
        }
        const reserved = this.reservedInPeriod(p, p.periodStart, p.limits.periodSeconds, undefined, now);
        if (p.periodSpent + reserved + amount > p.limits.periodMicroCcd) {
          // The rollover is a state change: persist it even on denial, so the
          // stored period matches what a reader sees after this call.
          if (rolledOver) this.backend.savePermission(p);
          return { ok: false, reason: 'period_limit_exceeded' };
        }
      }

      // approval policy
      if (p.policy === 'manual') {
        // requires a pre-consumed approval token; checked by caller via consumeApproval.
        // Here we only record the reservation; approval gating is enforced in authorizePayment.
      }

      // reserve (with a durable expiry: createdAt + TTL, stored with
      // the record so it survives a restart and bounds the leak)
      const reservationId = randomHex(16);
      p.reservations.set(reservationId, { amount, createdAt: now, expiresAt: reservationExpiresAt(now), status: 'pending' });
      this.backend.savePermission(p);
      this.log('payment_reserved', args.walletAddress, args.agentId, args.network, `amount=${args.amountMicroCcd} reservation=${reservationId}`);
      return { ok: true, reservationId };
    });
  }

  /**
   * In-flight capacity held by 'pending' and 'retained' reservations.
   * Expired reservations never count (lazy expiry, evaluated from the
   * stored expiry): a reservation past its TTL frees its capacity
   * immediately, even before the sweeper reclaims the record durably.
   * Records predating the expiry column fall back to createdAt + TTL.
   */
  private reservedInDay(p: AgentPermission, dayKey: string, excludeReservationId?: string, nowSeconds?: number): bigint {
    const now = nowSeconds ?? this.nowSec();
    let total = 0n;
    for (const [id, r] of p.reservations) {
      if (excludeReservationId !== undefined && id === excludeReservationId) continue;
      // Only in-flight capacity counts here; finalized amounts live in dailySpent.
      if (r.status !== 'pending' && r.status !== 'retained') continue;
      if ((r.expiresAt ?? reservationExpiresAt(r.createdAt)) <= now) continue;
      if (utcDayKey(r.createdAt) === dayKey) total += r.amount;
    }
    return total;
  }

  private reservedInPeriod(p: AgentPermission, periodStartSec: number, periodSeconds: number, excludeReservationId?: string, nowSeconds?: number): bigint {
    const now = nowSeconds ?? this.nowSec();
    let total = 0n;
    for (const [id, r] of p.reservations) {
      if (excludeReservationId !== undefined && id === excludeReservationId) continue;
      if (r.status !== 'pending' && r.status !== 'retained') continue;
      if ((r.expiresAt ?? reservationExpiresAt(r.createdAt)) <= now) continue;
      if (r.createdAt >= periodStartSec && r.createdAt < periodStartSec + periodSeconds) total += r.amount;
    }
    return total;
  }

  /**
   * Read-only spending assessment: the SAME checks as checkAndReserve,
   * without reserving or mutating anything (a period rollover is computed
   * virtually, never persisted here). The policy engine uses this to
   * decide; checkAndReserve remains the only allocating operation, so two
   * assessments can promise the same capacity but only reservations spend it.
   */
  assessSpend(args: {
    walletAddress: string;
    agentId: string;
    network: string;
    recipient: string;
    amountMicroCcd: string;
  }): { ok: boolean; reason: string } {
    if (!this.available) return { ok: false, reason: 'permission_store_unavailable' };
    const p = this.backend.getPermission(args.walletAddress, args.agentId, args.network);
    if (!p) return { ok: false, reason: 'no_permission' };
    if (p.revoked) return { ok: false, reason: 'permission_revoked' };
    if (!p.enabled) return { ok: false, reason: 'permission_disabled' };
    if (p.paused) return { ok: false, reason: 'permission_paused' };
    if (p.expiresAt != null && this.nowSec() > p.expiresAt) return { ok: false, reason: 'permission_expired' };
    if (p.network !== args.network) return { ok: false, reason: 'wrong_network' };
    let amount: bigint;
    try {
      amount = microCcd(args.amountMicroCcd);
    } catch {
      return { ok: false, reason: 'invalid_amount' };
    }
    if (amount <= 0n) return { ok: false, reason: 'invalid_amount' };
    if (p.recipientAllowlist && p.recipientAllowlist.length > 0) {
      if (!p.recipientAllowlist.includes(args.recipient)) return { ok: false, reason: 'recipient_not_allowed' };
    }
    if (p.limits.perTxMicroCcd !== null && amount > p.limits.perTxMicroCcd) {
      return { ok: false, reason: 'per_tx_limit_exceeded' };
    }
    const now = this.nowSec();
    if (p.limits.dailyMicroCcd !== null) {
      const dayKey = utcDayKey(now);
      const spent = p.dailySpent.get(dayKey) ?? 0n;
      const reserved = this.reservedInDay(p, dayKey, undefined, now);
      if (spent + reserved + amount > p.limits.dailyMicroCcd) {
        return { ok: false, reason: 'daily_limit_exceeded' };
      }
    }
    if (p.limits.periodMicroCcd !== null && p.limits.periodSeconds !== null) {
      const ps = periodStart(now, p.limits.periodSeconds);
      const effectiveStart = ps !== p.periodStart ? ps : p.periodStart;
      const effectiveSpent = ps !== p.periodStart ? 0n : p.periodSpent;
      const reserved = this.reservedInPeriod(p, effectiveStart, p.limits.periodSeconds, undefined, now);
      if (effectiveSpent + reserved + amount > p.limits.periodMicroCcd) {
        return { ok: false, reason: 'period_limit_exceeded' };
      }
    }
    return { ok: true, reason: 'within_limits' };
  }

  finalizeReservation(walletAddress: string, agentId: string, network: string, reservationId: string): boolean {
    if (!this.available) return false;
    return this.backend.transact(() => {
      const p = this.backend.getPermission(walletAddress, agentId, network);
      if (!p) return false;
      const r = p.reservations.get(reservationId);
      if (!r || r.status === 'released') return false;
      // Already finalized: never double-count spending. (Pre-T2 code added the
      // amount again here; a second finalize is a caller error, not a second
      // payment.)
      if (r.status === 'finalized') return false;
      // An expired reservation still finalizes: the spend is real (the
      // chain read confirmed it), so refusing would lose the spend
      // record. Expiry bounds how long a reservation *holds* capacity,
      // not whether a confirmed payment is recorded.
      // record spending
      // Spend is recorded on the finalization day, so a reservation created late on
      // one UTC day and finalized the next consumes the next day's budget.
      const finalDay = utcDayKey(this.nowSec());
      p.dailySpent.set(finalDay, (p.dailySpent.get(finalDay) ?? 0n) + r.amount);
      // period
      const ps = periodStart(this.nowSec(), p.limits.periodSeconds ?? 86400);
      if (ps !== p.periodStart) { p.periodStart = ps; p.periodSpent = 0n; }
      p.periodSpent += r.amount;
      r.status = 'finalized';
      this.backend.savePermission(p);
      this.log('payment_finalized', walletAddress, agentId, network, `amount=${r.amount}`);
      return true;
    });
  }

  releaseReservation(walletAddress: string, agentId: string, network: string, reservationId: string): boolean {
    if (!this.available) return false;
    return this.backend.transact(() => {
      const p = this.backend.getPermission(walletAddress, agentId, network);
      if (!p) return false;
      const r = p.reservations.get(reservationId);
      if (!r) return false;
      if (r.status === 'finalized') return false; // never release finalized
      r.status = 'released';
      this.backend.savePermission(p);
      this.log('payment_released', walletAddress, agentId, network, `amount=${r.amount}`);
      return true;
    });
  }

  retainReservation(walletAddress: string, agentId: string, network: string, reservationId: string): boolean {
    if (!this.available) return false;
    return this.backend.transact(() => {
      const p = this.backend.getPermission(walletAddress, agentId, network);
      if (!p) return false;
      const r = p.reservations.get(reservationId);
      if (!r) return false;
      if (r.status === 'finalized' || r.status === 'released') return false;
      r.status = 'retained';
      this.backend.savePermission(p);
      this.log('payment_retained', walletAddress, agentId, network, `amount=${r.amount}`);
      return true;
    });
  }

  /**
   * Record a payment that already settled on-chain (finalized, verified
   * independently) but never passed through a reservation — e.g. a payment
   * made by a path that did not call `checkAndReserve`.
   *
   * Thin orchestration over the existing accounting, not a second quota
   * system: it reserves through `checkAndReserve` (limits enforced) and
   * immediately finalizes that reservation, so the spend is recorded
   * exactly once. Idempotent: the payment digest is bound into a
   * `payment_reconciled` activity event, and a second call with the same
   * digest returns `already_reconciled` without touching the counters.
   *
   * The caller MUST have verified the payment independently (chain +
   * facilitator record) before calling this. It never broadcasts.
   */
  reconcileSettledPayment(args: {
    walletAddress: string;
    agentId: string;
    network: string;
    recipient: string;
    amountMicroCcd: string;
    paymentDigest: string;
    txHash: string;
  }): { ok: true; reservationId: string; dailySpent: string; periodSpent: string } | { ok: false; reason: string } {
    if (!this.available) return { ok: false, reason: 'permission_store_unavailable' };
    const marker = `digest=${args.paymentDigest}`;
    const already = this.backend.activity(1000).some(
      (e) => e.kind === 'payment_reconciled' && e.detail.includes(marker),
    );
    if (already) return { ok: false, reason: 'already_reconciled' };
    const reserved = this.checkAndReserve({
      walletAddress: args.walletAddress,
      agentId: args.agentId,
      network: args.network,
      recipient: args.recipient,
      amountMicroCcd: args.amountMicroCcd,
    });
    if (!reserved.ok) return { ok: false, reason: reserved.reason };
    const finalized = this.finalizeReservation(
      args.walletAddress,
      args.agentId,
      args.network,
      reserved.reservationId,
    );
    if (!finalized) return { ok: false, reason: 'finalize_failed' };
    this.log(
      'payment_reconciled',
      args.walletAddress,
      args.agentId,
      args.network,
      `digest=${args.paymentDigest} tx=${args.txHash} amount=${args.amountMicroCcd} reservation=${reserved.reservationId}`,
    );
    const perm = this.backend.getPermission(args.walletAddress, args.agentId, args.network);
    const dayKey = utcDayKey(this.nowSec());
    return {
      ok: true,
      reservationId: reserved.reservationId,
      dailySpent: (perm?.dailySpent.get(dayKey) ?? 0n).toString(),
      periodSpent: (perm?.periodSpent ?? 0n).toString(),
    };
  }

  // ── approval flow ───────────────────────────────────────────────────────

  requestApproval(args: {
    walletAddress: string;
    agentId: string;
    network: string;
    recipient: string;
    amountMicroCcd: string;
    context: string;
    ttlSeconds?: number;
  }): PaymentApproval {
    const now = this.nowSec();
    const ttl = args.ttlSeconds ?? 300;
    const id = randomHex(16);
    const ph = paramHash({ walletAddress: args.walletAddress, agentId: args.agentId, network: args.network, recipient: args.recipient, amountMicroCcd: args.amountMicroCcd, context: args.context });
    const approval: PaymentApproval = {
      id,
      walletAddress: args.walletAddress,
      agentId: args.agentId,
      network: args.network,
      recipient: args.recipient,
      amountMicroCcd: args.amountMicroCcd,
      context: args.context,
      createdAt: now,
      expiresAt: now + ttl,
      status: 'pending',
      token: null,
      paramHash: ph,
    };
    // Stored in the approvals table for lookup even when no permission row
    // exists yet; the permission's own approvals map is assembled from the
    // same table on load, so both views always agree.
    this.backend.transact(() => {
      this.backend.saveApproval(approval);
      this.log('approval_requested', args.walletAddress, args.agentId, args.network, `amount=${args.amountMicroCcd} recipient=${args.recipient}`);
    });
    return approval;
  }

  getApproval(id: string): PaymentApproval | undefined {
    return this.backend.getApproval(id);
  }

  approveApproval(args: {
    approvalId: string;
    walletAddress: string;
    agentId: string;
    network: string;
    recipient: string;
    amountMicroCcd: string;
    context: string;
    challenge: Challenge;
    signature: unknown;
    accountInfo: Pick<AccountInfo, 'accountThreshold' | 'accountCredentials' | 'accountAddress'> | null;
  }): Promise<PermissionResult & { token?: string }> {
    if (!this.available) return Promise.resolve({ ok: false, reason: 'permission_store_unavailable' });
    const approval = this.backend.getApproval(args.approvalId);
    if (!approval) return Promise.resolve({ ok: false, reason: 'unknown_approval' });
    if (approval.walletAddress !== args.walletAddress || approval.agentId !== args.agentId || approval.network !== args.network) {
      return Promise.resolve({ ok: false, reason: 'approval_mismatch' });
    }
    // param binding
    const ph = paramHash({ walletAddress: args.walletAddress, agentId: args.agentId, network: args.network, recipient: args.recipient, amountMicroCcd: args.amountMicroCcd, context: args.context });
    if (ph !== approval.paramHash) return Promise.resolve({ ok: false, reason: 'approval_param_mismatch' });
    if (approval.recipient !== args.recipient || approval.amountMicroCcd !== args.amountMicroCcd || approval.context !== args.context) {
      return Promise.resolve({ ok: false, reason: 'approval_param_mismatch' });
    }

    const now = this.nowSec();
    if (now > approval.expiresAt) {
      approval.status = 'expired';
      this.backend.saveApproval(approval);
      return Promise.resolve({ ok: false, reason: 'approval_expired' });
    }
    if (approval.status !== 'pending') {
      return Promise.resolve({ ok: false, reason: 'approval_not_pending' });
    }

    const status = challengeStatus(args.challenge, args.network, now);
    if (!status.ok) return Promise.resolve({ ok: false, reason: status.reason });

    return (async () => {
      const ownership: OwnershipVerification = await verifyOwnership({
        walletAddress: args.walletAddress,
        challenge: args.challenge,
        signature: args.signature,
        accountInfo: args.accountInfo,
        network: args.network,
        nowSeconds: now,
      });
      if (!ownership.ok) return { ok: false, reason: ownership.reason ?? 'invalid_signature' };
      if (!this.consumeChallenge(args.challenge.id)) return { ok: false, reason: 'challenge_used' };

      // The status move is atomic: if another caller approved, rejected, or
      // consumed this approval while the signature was verified, the
      // transition fails here instead of issuing a second token. The clock
      // is re-read at transition time, so an approval that expired during
      // verification is rejected, not approved.
      const token = randomHex(32);
      const moved = this.backend.transact(() => {
        const ok = this.backend.transitionApproval(args.approvalId, 'pending', 'approved', token, this.nowSec());
        if (ok) this.log('approval_approved', args.walletAddress, args.agentId, args.network, `amount=${args.amountMicroCcd} recipient=${args.recipient}`);
        return ok;
      });
      if (!moved) {
        const current = this.backend.getApproval(args.approvalId);
        if (current && this.nowSec() > current.expiresAt) return { ok: false, reason: 'approval_expired' };
        return { ok: false, reason: 'approval_not_pending' };
      }
      return { ok: true, token };
    })();
  }

  rejectApproval(args: { approvalId: string; walletAddress: string; agentId: string; network: string; challenge: Challenge; signature: unknown; accountInfo: Pick<AccountInfo, 'accountThreshold' | 'accountCredentials' | 'accountAddress'> | null }): Promise<PermissionResult> {
    if (!this.available) return Promise.resolve({ ok: false, reason: 'permission_store_unavailable' });
    const approval = this.backend.getApproval(args.approvalId);
    if (!approval) return Promise.resolve({ ok: false, reason: 'unknown_approval' });
    if (approval.walletAddress !== args.walletAddress || approval.agentId !== args.agentId || approval.network !== args.network) {
      return Promise.resolve({ ok: false, reason: 'approval_mismatch' });
    }
    const now = this.nowSec();
    if (now > approval.expiresAt) {
      approval.status = 'expired';
      this.backend.saveApproval(approval);
      return Promise.resolve({ ok: false, reason: 'approval_expired' });
    }
    const status = challengeStatus(args.challenge, args.network, now);
    if (!status.ok) return Promise.resolve({ ok: false, reason: status.reason });

    return (async () => {
      const ownership: OwnershipVerification = await verifyOwnership({
        walletAddress: args.walletAddress,
        challenge: args.challenge,
        signature: args.signature,
        accountInfo: args.accountInfo,
        network: args.network,
        nowSeconds: now,
      });
      if (!ownership.ok) return { ok: false, reason: ownership.reason ?? 'invalid_signature' };
      if (!this.consumeChallenge(args.challenge.id)) return { ok: false, reason: 'challenge_used' };
      // A rejection cancels a live approval, whether still pending or
      // already approved (its token dies with it). A consumed approval is
      // terminal and cannot be un-consumed by a late rejection.
      const moved = this.backend.transact(() => {
        const ok =
          this.backend.transitionApproval(args.approvalId, 'pending', 'rejected', null, this.nowSec()) ||
          this.backend.transitionApproval(args.approvalId, 'approved', 'rejected', null, this.nowSec());
        if (ok) this.log('approval_rejected', args.walletAddress, args.agentId, args.network, `amount=${approval.amountMicroCcd} recipient=${approval.recipient}`);
        return ok;
      });
      if (!moved) {
        const current = this.backend.getApproval(args.approvalId);
        if (current && this.nowSec() > current.expiresAt) return { ok: false, reason: 'approval_expired' };
        return { ok: false, reason: 'approval_not_pending' };
      }
      return { ok: true };
    })();
  }

  /**
   * Consume a single-use approval token bound to exact payment params.
   * Returns ok only if the token matches and hasn't been consumed/expired.
   */
  consumeApproval(token: string, params: { walletAddress: string; agentId: string; network: string; recipient: string; amountMicroCcd: string; context: string }): PermissionResult {
    if (!this.available) return { ok: false, reason: 'permission_store_unavailable' };
    // find approval by token
    const found = this.backend.findApprovalByToken(token);
    if (!found) return { ok: false, reason: 'unknown_approval_token' };
    if (found.status !== 'approved') return { ok: false, reason: 'approval_not_approved' };
    const now = this.nowSec();
    if (now > found.expiresAt) {
      found.status = 'expired';
      this.backend.saveApproval(found);
      return { ok: false, reason: 'approval_expired' };
    }
    const ph = paramHash({ walletAddress: params.walletAddress, agentId: params.agentId, network: params.network, recipient: params.recipient, amountMicroCcd: params.amountMicroCcd, context: params.context });
    if (ph !== found.paramHash) return { ok: false, reason: 'approval_param_mismatch' };
    if (found.walletAddress !== params.walletAddress || found.agentId !== params.agentId || found.network !== params.network) {
      return { ok: false, reason: 'approval_mismatch' };
    }
    if (found.recipient !== params.recipient || found.amountMicroCcd !== params.amountMicroCcd || found.context !== params.context) {
      return { ok: false, reason: 'approval_param_mismatch' };
    }
    // Single-use: the status moves to consumed atomically, and the token is
    // kept so a replay is detectable (it finds a 'consumed' approval, not an
    // unknown token). A concurrent consume loses the race here, not after.
    const moved = this.backend.transitionApproval(found.id, 'approved', 'consumed', found.token, now);
    if (!moved) {
      const current = this.backend.getApproval(found.id);
      if (current && this.nowSec() > current.expiresAt) return { ok: false, reason: 'approval_expired' };
      return { ok: false, reason: 'approval_not_approved' };
    }
    return { ok: true };
  }

  // ── permission check for a payment (used by payment path) ────────────────

  /**
   * Full permission check for a prospective payment. Does NOT reserve capacity;
   * the caller (payment path) must call checkAndReserve separately to reserve.
   * This is the "is this allowed at all" gate.
   */
  isPaymentAllowed(args: {
    walletAddress: string;
    agentId: string;
    network: string;
    recipient: string;
    amountMicroCcd: string;
    approvalToken?: string | null;
    context?: string;
    /**
     * Reservation already made for this very payment (by the caller's
     * checkAndReserve). Its amount is excluded from the reserved totals, so
     * a re-check at signing time does not count this payment's own capacity
     * twice. Only the signing boundary passes it.
     */
    excludeReservationId?: string;
  }): PermissionResult {
    if (!this.available) return { ok: false, reason: 'permission_store_unavailable' };
    const p = this.backend.getPermission(args.walletAddress, args.agentId, args.network);
    if (!p) return { ok: false, reason: 'no_permission' };
    if (p.revoked) return { ok: false, reason: 'permission_revoked' };
    if (!p.enabled) return { ok: false, reason: 'permission_disabled' };
    if (p.paused) return { ok: false, reason: 'permission_paused' };
    if (p.expiresAt != null && this.nowSec() > p.expiresAt) return { ok: false, reason: 'permission_expired' };
    if (p.network !== args.network) return { ok: false, reason: 'wrong_network' };

    // recipient allowlist
    if (p.recipientAllowlist && p.recipientAllowlist.length > 0) {
      if (!p.recipientAllowlist.includes(args.recipient)) return { ok: false, reason: 'recipient_not_allowed' };
    }

    // amount numeric
    let amount: bigint;
    try { amount = microCcd(args.amountMicroCcd); } catch { return { ok: false, reason: 'invalid_amount' }; }
    if (amount <= 0n) return { ok: false, reason: 'invalid_amount' };

    // per-tx
    if (p.limits.perTxMicroCcd !== null && amount > p.limits.perTxMicroCcd) {
      return { ok: false, reason: 'per_tx_limit_exceeded' };
    }

    // daily (check only, no reserve here)
    if (p.limits.dailyMicroCcd !== null) {
      const now = this.nowSec();
      const dayKey = utcDayKey(now);
      const spent = p.dailySpent.get(dayKey) ?? 0n;
      const reserved = this.reservedInDay(p, dayKey, args.excludeReservationId, now);
      if (spent + reserved + amount > p.limits.dailyMicroCcd) {
        return { ok: false, reason: 'daily_limit_exceeded' };
      }
    }

    // period
    if (p.limits.periodMicroCcd !== null && p.limits.periodSeconds !== null) {
      const now = this.nowSec();
      const ps = periodStart(now, p.limits.periodSeconds);
      const periodSpent = (ps !== p.periodStart) ? 0n : p.periodSpent;
      const reserved = this.reservedInPeriod(p, ps, p.limits.periodSeconds, args.excludeReservationId, now);
      if (periodSpent + reserved + amount > p.limits.periodMicroCcd) {
        return { ok: false, reason: 'period_limit_exceeded' };
      }
    }

    // approval policy
    if (p.policy === 'manual') {
      if (!args.approvalToken) return { ok: false, reason: 'approval_required' };
      const r = this.consumeApproval(args.approvalToken, {
        walletAddress: args.walletAddress,
        agentId: args.agentId,
        network: args.network,
        recipient: args.recipient,
        amountMicroCcd: args.amountMicroCcd,
        context: args.context ?? '',
      });
      if (!r.ok) return { ok: false, reason: r.reason ?? 'approval_invalid' };
    }

    return { ok: true };
  }

  /** Log a denial (called by the server on rejection). */
  logDenial(walletAddress: string, agentId: string, network: string, reason: string): void {
    this.log('payment_denied', walletAddress, agentId, network, reason);
  }
}
