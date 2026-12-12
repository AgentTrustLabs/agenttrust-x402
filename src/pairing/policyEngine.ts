/**
 * Unified policy engine.
 *
 * ONE decision boundary for every sensitive action. The engine does not
 * replace the existing enforcement mechanisms (permission manager, skills
 * registry, runtime registry, wallet binding): it evaluates a versioned
 * policy document and, for decisions that reach a domain, delegates to that
 * domain's authoritative check. A domain check that refuses always wins.
 *
 * Fail-closed rules (no fallback ALLOW exists anywhere in this file):
 *   - no policy for (agent, action, resource)        → DENY  policy_not_found
 *   - policy service not available                  → DENY  policy_unavailable
 *   - invalid/tampered policy (integrity mismatch)   → DENY  policy_invalid
 *   - policy revoked/expired/disabled                → DENY  policy_revoked/expired/disabled
 *   - agent/owner/network scope mismatch             → DENY  scope_mismatch/wrong_network
 *   - required permission or capability missing     → DENY  permission_missing/capability_missing
 *   - domain check refuses                          → DENY  domain:&lt;reason&gt;
 *   - policy requires approval (unverified)          → REQUIRE_APPROVAL
 *   - decision cannot be recorded                    → DENY  audit_unavailable
 *   - evaluation throws                              → DENY  evaluation_error
 *
 * Policies are immutable per (policyId, version): a change writes a new
 * version. Instances pin the version they were authorized under, so a
 * revocation takes effect for NEW decisions, and running work is re-evaluated
 * at each sensitive step (never silently allowed to continue on a stale
 * version).
 */
import { createHash } from 'node:crypto';

export const POLICY_SCHEMA = 'agenttrust.policy/1';
export const MAX_POLICY_VERSIONS = 200;

export type PolicyAction =
  | 'runtime.task.execute'
  | 'skill.invoke'
  | 'workflow.step.execute'
  | 'workflow.delegate'
  | 'a2a.task.accept'
  | 'wallet.sign'
  | 'payment.authorize'
  | 'payment.settle';

/**
 * Action vocabulary. 'payment.settle' is deliberately NOT an enforcement
 * entry point: settlement itself is proven only by facilitator settlement
 * plus independent chain verification. Enforcement lives at
 * 'payment.authorize' (evaluated BEFORE settlement) and at the
 * post-verification re-evaluation of execution permission. Evaluating
 * 'payment.settle' as if it could authorize funds movement would create a
 * second, weaker decision path next to the mandatory verification gates.
 */
export const POLICY_ACTIONS: readonly PolicyAction[] = [
  'runtime.task.execute', 'skill.invoke', 'workflow.step.execute', 'workflow.delegate',
  'a2a.task.accept', 'wallet.sign', 'payment.authorize', 'payment.settle',
];

export type PolicyStatus = 'draft' | 'active' | 'disabled' | 'revoked';
export type PolicyEffect = 'allow' | 'approval_required';

export interface SpendingConstraint {
  perTxMicroCcd: string | null;
  dailyMicroCcd: string | null;
  periodMicroCcd: string | null;
  periodSeconds: number | null;
}

export interface PolicyDocument {
  schema: typeof POLICY_SCHEMA;
  policyId: string;
  version: string;
  owner: string;
  agentId: string;
  action: PolicyAction;
  resource: string;
  requiredCapabilities: string[];
  requiredPermissions: string[];
  network: string;
  spending: SpendingConstraint | null;
  approval: 'never' | 'above_limit' | 'always';
  validFrom: number | null;
  validUntil: number | null;
  status: PolicyStatus;
  effect: PolicyEffect;
  createdAt: number;
  updatedAt: number;
  audit: { createdBy: string; reason: string };
}

export type DecisionResult = 'ALLOW' | 'DENY' | 'REQUIRE_APPROVAL';

export interface PolicyDecision {
  decisionId: string;
  result: DecisionResult;
  policyId: string | null;
  policyVersion: string | null;
  agentId: string;
  runtimeId: string | null;
  action: PolicyAction;
  resource: string;
  network: string;
  amountMicroCcd: string | null;
  recipient: string | null;
  reasonCode: string;
  approvalId: string | null;
  decidedAt: number;
  /** sha256 over the canonical decision fields (traceable, not chain-verifiable). */
  digest: string;
}

export interface PolicyEvaluationRequest {
  agentId: string;
  runtimeId?: string | null;
  owner: string;
  action: PolicyAction;
  resource: string;
  network: string;
  amountMicroCcd?: string | null;
  recipient?: string | null;
  capabilities?: string[];
  /** Permissions the caller has established for this request. */
  permissions?: string[];
  /** Domain hook: the authoritative check for this action. Returns ok or a reason. */
  domainCheck?: () => { ok: true } | { ok: false; reason: string };
  /** Approval reference resolved by the caller's approval service, if any. */
  approvalId?: string | null;
  /**
   * Server-side check that `approvalId` names a real, approved record for
   * this request. The reference alone never allows: without this check
   * returning true, an approval-required policy stays REQUIRE_APPROVAL.
   */
  verifyApproval?: (approvalId: string) => boolean;
}

const POLICY_ID = /^[a-z][a-z0-9_.-]{2,63}$/;
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{40,60}$/;
const NETWORK = /^[a-z0-9-]+:[a-z0-9-]+$/i;
const VERSION = /^\d+\.\d+\.\d+$/;
const MICRO = /^\d+$/;

const DOC_KEYS = new Set([
  'schema', 'policyId', 'version', 'owner', 'agentId', 'action', 'resource',
  'requiredCapabilities', 'requiredPermissions', 'network', 'spending',
  'approval', 'validFrom', 'validUntil', 'status', 'effect', 'createdAt',
  'updatedAt', 'audit',
]);
const SPENDING_KEYS = new Set(['perTxMicroCcd', 'dailyMicroCcd', 'periodMicroCcd', 'periodSeconds']);

export type PolicyValidation = { ok: true; policy: PolicyDocument; integrityHash: string } | { ok: false; reason: string; errors: string[] };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function canonical(v: unknown): string {
  const sort = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(sort);
    if (isPlainObject(x)) {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(x).sort()) out[k] = sort(x[k]);
      return out;
    }
    return x;
  };
  return JSON.stringify(sort(v));
}

export function policyIntegrityHash(policy: PolicyDocument): string {
  return createHash('sha256').update(canonical(policy)).digest('hex');
}

export function decisionDigest(d: Omit<PolicyDecision, 'digest'>): string {
  return createHash('sha256').update(canonical(d)).digest('hex');
}

/** Strict validation: unknown critical fields, malformed values, bad amounts all rejected. */
export function validatePolicy(raw: unknown): PolicyValidation {
  const errors: string[] = [];
  if (!isPlainObject(raw)) return { ok: false, reason: 'invalid_policy', errors: ['policy is not an object'] };
  for (const key of Object.keys(raw)) if (!DOC_KEYS.has(key)) errors.push(`unknown field: ${key}`);
  const p = raw;
  if (p['schema'] !== POLICY_SCHEMA) errors.push(`schema must be ${POLICY_SCHEMA}`);
  const policyId = p['policyId'];
  if (typeof policyId !== 'string' || !POLICY_ID.test(policyId)) errors.push('policyId is invalid');
  const version = p['version'];
  if (typeof version !== 'string' || !VERSION.test(version)) errors.push('version must be semver');
  const owner = p['owner'];
  if (typeof owner !== 'string' || !ADDRESS.test(owner)) errors.push('owner must be a Concordium account address');
  const agentId = p['agentId'];
  if (typeof agentId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(agentId)) errors.push('agentId must be an agent identifier');
  const action = p['action'];
  if (typeof action !== 'string' || !POLICY_ACTIONS.includes(action as PolicyAction)) errors.push(`unsupported action: ${String(action)}`);
  const resource = p['resource'];
  if (typeof resource !== 'string' || resource === '' || resource.length > 256) errors.push('resource is required (max 256)');
  const network = p['network'];
  if (typeof network !== 'string' || !NETWORK.test(network)) errors.push('network must be a CAIP-2 style id');
  const caps = p['requiredCapabilities'] ?? [];
  if (!Array.isArray(caps) || caps.some((c) => typeof c !== 'string' || !/^[a-z][a-z0-9_.-]{1,63}$/.test(c))) errors.push('requiredCapabilities must be string[]');
  const perms = p['requiredPermissions'] ?? [];
  if (!Array.isArray(perms) || perms.some((c) => typeof c !== 'string' || !/^[a-z][a-z0-9_.-]{1,63}$/.test(c))) errors.push('requiredPermissions must be string[]');
  const approval = p['approval'] ?? 'never';
  if (!['never', 'above_limit', 'always'].includes(approval as string)) errors.push('approval must be never|above_limit|always');
  const status = p['status'] ?? 'draft';
  if (!['draft', 'active', 'disabled', 'revoked'].includes(status as string)) errors.push('status is invalid');
  const effect = p['effect'] ?? 'allow';
  if (!['allow', 'approval_required'].includes(effect as string)) errors.push('effect must be allow|approval_required');
  for (const [label, v] of [['validFrom', p['validFrom']], ['validUntil', p['validUntil']]] as const) {
    if (v !== null && v !== undefined && (!Number.isSafeInteger(v) || (v as number) < 0)) errors.push(`${label} must be unix seconds or null`);
  }
  const spending = (p['spending'] ?? null) as Record<string, unknown> | null;
  if (spending !== null) {
    if (!isPlainObject(spending)) errors.push('spending must be an object or null');
    else {
      for (const key of Object.keys(spending)) if (!SPENDING_KEYS.has(key)) errors.push(`unknown spending field: ${key}`);
      for (const key of ['perTxMicroCcd', 'dailyMicroCcd', 'periodMicroCcd'] as const) {
        const v = spending[key];
        if (v !== null && v !== undefined && (typeof v !== 'string' || !MICRO.test(v))) errors.push(`spending.${key} must be a decimal microCCD string or null`);
      }
      const ps = spending['periodSeconds'];
      if (ps !== null && ps !== undefined && (!Number.isSafeInteger(ps) || (ps as number) < 60)) errors.push('spending.periodSeconds must be >= 60 or null');
      if ((spending['periodMicroCcd'] ?? null) !== null && (ps ?? null) === null) errors.push('spending.periodSeconds required with a period limit');
    }
  }
  if (errors.length > 0) return { ok: false, reason: 'invalid_policy', errors };
  const now = Number.isSafeInteger(p['createdAt']) ? (p['createdAt'] as number) : Math.floor(Date.now() / 1000);
  const audit = isPlainObject(p['audit']) ? p['audit'] : {};
  const policy: PolicyDocument = {
    schema: POLICY_SCHEMA,
    policyId: policyId as string,
    version: version as string,
    owner: owner as string,
    agentId: agentId as string,
    action: action as PolicyAction,
    resource: resource as string,
    requiredCapabilities: (caps as string[]).slice(),
    requiredPermissions: (perms as string[]).slice(),
    network: network as string,
    spending: spending === null ? null : {
      perTxMicroCcd: (spending['perTxMicroCcd'] as string | null | undefined) ?? null,
      dailyMicroCcd: (spending['dailyMicroCcd'] as string | null | undefined) ?? null,
      periodMicroCcd: (spending['periodMicroCcd'] as string | null | undefined) ?? null,
      periodSeconds: (spending['periodSeconds'] as number | null | undefined) ?? null,
    },
    approval: (approval as PolicyDocument['approval']),
    validFrom: (p['validFrom'] as number | null | undefined) ?? null,
    validUntil: (p['validUntil'] as number | null | undefined) ?? null,
    status: status as PolicyStatus,
    effect: effect as PolicyEffect,
    createdAt: now,
    updatedAt: Number.isSafeInteger(p['updatedAt']) ? (p['updatedAt'] as number) : now,
    audit: {
      createdBy: typeof audit['createdBy'] === 'string' ? audit['createdBy'] : '',
      reason: typeof audit['reason'] === 'string' ? audit['reason'] : '',
    },
  };
  return { ok: true, policy, integrityHash: policyIntegrityHash(policy) };
}

export interface PolicyStoreRow {
  policyId: string;
  version: string;
  owner: string;
  agentId: string;
  action: string;
  policyJson: string;
  integrityHash: string;
  status: PolicyStatus;
  createdAt: number;
}

export interface PolicyBackend {
  close?(): void;
  putPolicy(row: PolicyStoreRow): void;
  getPolicy(policyId: string, version: string): PolicyStoreRow | null;
  /** Highest version first, per agent + action. */
  findPolicy(owner: string, agentId: string, action: string, resource: string): PolicyStoreRow[];
  listPolicies(owner: string): PolicyStoreRow[];
  putDecision(d: PolicyDecision, owner: string): void;
  listDecisions(owner: string, limit: number): PolicyDecision[];
  /** Decisions for one owner at or after `sinceSeconds`, newest first. */
  listDecisionsSince?(owner: string, sinceSeconds: number): PolicyDecision[];
}

export class InMemoryPolicyBackend implements PolicyBackend {
  private readonly policies = new Map<string, PolicyStoreRow>();
  private readonly decisions: Array<{ owner: string; d: PolicyDecision }> = [];
  putPolicy(row: PolicyStoreRow): void { this.policies.set(`${row.policyId}@${row.version}`, { ...row }); }
  getPolicy(policyId: string, version: string): PolicyStoreRow | null { return this.policies.get(`${policyId}@${version}`) ?? null; }
  findPolicy(owner: string, agentId: string, action: string, resource: string): PolicyStoreRow[] {
    return [...this.policies.values()]
      .filter((r) => r.owner === owner && r.agentId === agentId && r.action === action && JSON.parse(r.policyJson).resource === resource)
      .sort((a, b) => compareVersions(b.version, a.version));
  }
  listPolicies(owner: string): PolicyStoreRow[] { return [...this.policies.values()].filter((r) => r.owner === owner); }
  putDecision(d: PolicyDecision, owner: string): void {
    this.decisions.push({ owner, d });
  }
  listDecisions(owner: string, limit: number): PolicyDecision[] {
    return this.decisions.filter((x) => x.owner === owner).slice(-limit).reverse().map((x) => x.d);
  }
  listDecisionsSince(owner: string, sinceSeconds: number): PolicyDecision[] {
    return this.decisions
      .filter((x) => x.owner === owner && x.d.decidedAt >= sinceSeconds)
      .reverse()
      .map((x) => x.d);
  }
}

/** Semantic version compare (numeric segments). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export interface PolicyEngineOptions {
  backend: PolicyBackend;
  now?: () => number;
}

export type DecisionListener = (d: PolicyDecision, owner: string) => void;

/**
 * The single authoritative policy decision service.
 */
export class PolicyEngine {
  private readonly now: () => number;
  private available = true;
  private readonly listeners: DecisionListener[] = [];

  constructor(private readonly opts: PolicyEngineOptions) {
    this.now = opts.now ?? (() => Date.now());
  }

  onDecision(listener: DecisionListener): void { this.listeners.push(listener); }

  /** Availability switch used by tests and the launcher's store health check. */
  setAvailable(v: boolean): void { this.available = v; }

  isAvailable(): boolean { return this.available; }

  close(): void { this.opts.backend.close?.(); }

  private nowSeconds(): number { return Math.floor(this.now() / 1000); }

  /** Create a new immutable policy version. Same (id, version) with different content conflicts. */
  define(raw: unknown, opts: { owner: string; requireApprovalAuthorityCheck?: () => boolean } = { owner: '' }): PolicyValidation & { conflict?: boolean } {
    const v = validatePolicy(raw);
    if (!v.ok) return v;
    if (v.policy.owner !== opts.owner) return { ok: false, reason: 'owner_mismatch', errors: ['policy owner must match the authenticated owner'] };
    const existing = this.opts.backend.getPolicy(v.policy.policyId, v.policy.version);
    if (existing) {
      if (existing.integrityHash !== v.integrityHash) {
        return { ok: false, reason: 'conflict', errors: [`policy ${v.policy.policyId}@${v.policy.version} already exists with different content`], conflict: true };
      }
      return { ...v, ok: true };
    }
    // A version may never be reused for a different document, and an
    // older version never supersedes a newer one.
    const latest = this.opts.backend.findPolicy(v.policy.owner, v.policy.agentId, v.policy.action, v.policy.resource)[0];
    if (latest && compareVersions(v.policy.version, latest.version) <= 0) {
      return { ok: false, reason: 'conflict', errors: [`policy version ${v.policy.version} is not newer than the stored ${latest.version}`], conflict: true };
    }
    this.opts.backend.putPolicy({
      policyId: v.policy.policyId, version: v.policy.version, owner: v.policy.owner,
      agentId: v.policy.agentId, action: v.policy.action,
      policyJson: JSON.stringify(v.policy), integrityHash: v.integrityHash,
      status: v.policy.status, createdAt: v.policy.createdAt,
    });
    return v;
  }

  /** Load a stored policy, verifying integrity (a tampered row is never served). */
  load(policyId: string, version: string): { ok: true; policy: PolicyDocument; integrityHash: string } | { ok: false; reason: string } {
    const row = this.opts.backend.getPolicy(policyId, version);
    if (!row) return { ok: false, reason: 'policy_not_found' };
    let parsed: unknown;
    try { parsed = JSON.parse(row.policyJson); } catch { return { ok: false, reason: 'policy_invalid' }; }
    const v = validatePolicy(parsed);
    if (!v.ok || v.integrityHash !== row.integrityHash) return { ok: false, reason: 'policy_invalid' };
    return { ok: true, policy: v.policy, integrityHash: v.integrityHash };
  }

  list(owner: string): PolicyDocument[] {
    return this.opts.backend.listPolicies(owner).flatMap((row) => {
      const loaded = this.load(row.policyId, row.version);
      return loaded.ok ? [loaded.policy] : [];
    });
  }

  decisions(owner: string, limit = 100): PolicyDecision[] {
    return this.opts.backend.listDecisions(owner, limit);
  }

  /**
   * The ONE decision entry point. Every path returns a decision (never throws
   * to the caller); an internal error is reported as DENY evaluation_error.
   */
  decide(req: PolicyEvaluationRequest): PolicyDecision {
    const base: Omit<PolicyDecision, 'result' | 'reasonCode' | 'policyId' | 'policyVersion' | 'approvalId' | 'digest'> = {
      decisionId: 'dec_' + createHash('sha256').update(`${this.now()}:${Math.random()}:${req.agentId}:${req.action}:${req.resource}`).digest('hex').slice(0, 24),
      agentId: req.agentId,
      runtimeId: req.runtimeId ?? null,
      action: req.action,
      resource: req.resource,
      network: req.network,
      amountMicroCcd: req.amountMicroCcd ?? null,
      recipient: req.recipient ?? null,
      decidedAt: this.nowSeconds(),
    };
    const finish = (result: DecisionResult, reasonCode: string, policy?: PolicyDocument | null, approvalId?: string | null): PolicyDecision => {
      const d: PolicyDecision = {
        ...base, result, reasonCode,
        policyId: policy?.policyId ?? null,
        policyVersion: policy?.version ?? null,
        approvalId: approvalId ?? null,
        digest: '',
      };
      d.digest = decisionDigest(d);
      try {
        this.opts.backend.putDecision(d, req.owner);
      } catch {
        // A decision that permits or advances a sensitive action must be
        // recorded before it takes effect. When the record cannot be
        // written the decision is refused instead of proceeding silently.
        // A DENY is already fail-closed and keeps its original reason.
        if (d.result !== 'DENY') {
          d.result = 'DENY';
          d.reasonCode = 'audit_unavailable';
          d.digest = decisionDigest(d);
          try { this.opts.backend.putDecision(d, req.owner); } catch { /* refusal stands either way */ }
        }
      }
      for (const listener of this.listeners) {
        try { listener(d, req.owner); } catch { /* listener must not break enforcement */ }
      }
      return d;
    };
    try {
      if (!this.available) return finish('DENY', 'policy_unavailable');
      if (typeof req.agentId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(req.agentId)) return finish('DENY', 'agent_identity_invalid');
      if (typeof req.owner !== 'string' || !ADDRESS.test(req.owner)) return finish('DENY', 'owner_identity_invalid');
      if (!POLICY_ACTIONS.includes(req.action)) return finish('DENY', 'unsupported_action');
      const rows = this.opts.backend.findPolicy(req.owner, req.agentId, req.action, req.resource);
      if (rows.length === 0) return finish('DENY', 'policy_not_found');
      const latest = rows[0]!;
      const loaded = this.load(latest.policyId, latest.version);
      if (!loaded.ok) return finish('DENY', loaded.reason);
      const policy = loaded.policy;
      const now = this.nowSeconds();
      if (policy.status === 'revoked') return finish('DENY', 'policy_revoked', policy);
      if (policy.status === 'disabled') return finish('DENY', 'policy_disabled', policy);
      if (policy.status !== 'active') return finish('DENY', 'policy_not_active', policy);
      if (policy.validFrom !== null && now < policy.validFrom) return finish('DENY', 'policy_not_yet_valid', policy);
      if (policy.validUntil !== null && now > policy.validUntil) return finish('DENY', 'policy_expired', policy);
      if (policy.owner !== req.owner) return finish('DENY', 'scope_mismatch', policy);
      if (policy.agentId !== req.agentId) return finish('DENY', 'scope_mismatch', policy);
      if (policy.network !== req.network) return finish('DENY', 'wrong_network', policy);
      if (policy.action !== req.action || policy.resource !== req.resource) return finish('DENY', 'scope_mismatch', policy);
      // A policy that needs limits but got no amount cannot be evaluated
      // safely. Callers omit the field entirely (undefined) as often as
      // they pass null, so both are refused.
      if (policy.spending !== null && req.amountMicroCcd == null) return finish('DENY', 'amount_required', policy);
      // Spending limits. A limit breach is recorded here and decided
      // after the capability, permission, and domain checks below, so a
      // verified approval can lift a limit but can never skip those.
      let limitReason: string | null = null;
      if (req.amountMicroCcd != null) {
        const amountStr = req.amountMicroCcd;
        if (typeof amountStr !== 'string' || !MICRO.test(amountStr)) return finish('DENY', 'invalid_amount', policy);
        const amount = BigInt(amountStr);
        const spending = policy.spending;
        if (spending?.perTxMicroCcd != null && amount > BigInt(spending.perTxMicroCcd)) {
          limitReason = 'per_tx_limit_exceeded';
        }
        // Cumulative limits count earlier ALLOW decisions for the same
        // (agent, action, resource, network) inside the window: the UTC
        // calendar day for the daily limit, the aligned period window
        // for the period limit. Counting allowed decisions is
        // conservative — a decision whose action later fails still
        // counts — which errs toward refusing, never toward overspend.
        const cumulative = (sinceSeconds: number): bigint => {
          const rows = this.opts.backend.listDecisionsSince
            ? this.opts.backend.listDecisionsSince(req.owner, sinceSeconds)
            : this.opts.backend.listDecisions(req.owner, 100_000).filter((d) => d.decidedAt >= sinceSeconds);
          let total = 0n;
          for (const d of rows) {
            if (d.result !== 'ALLOW') continue;
            if (d.agentId !== req.agentId || d.action !== req.action || d.resource !== req.resource || d.network !== req.network) continue;
            if (d.amountMicroCcd === null || !MICRO.test(d.amountMicroCcd)) continue;
            total += BigInt(d.amountMicroCcd);
          }
          return total;
        };
        if (limitReason === null && spending?.dailyMicroCcd != null) {
          const dayStart = Math.floor(now / 86_400) * 86_400;
          if (cumulative(dayStart) + amount > BigInt(spending.dailyMicroCcd)) limitReason = 'daily_limit_exceeded';
        }
        if (limitReason === null && spending?.periodMicroCcd != null && spending.periodSeconds !== null) {
          const periodStart = Math.floor(now / spending.periodSeconds) * spending.periodSeconds;
          if (cumulative(periodStart) + amount > BigInt(spending.periodMicroCcd)) limitReason = 'period_limit_exceeded';
        }
      }
      // Capabilities: requested action must be within what the policy allows.
      const provided = req.capabilities ?? [];
      for (const cap of policy.requiredCapabilities) {
        if (!provided.includes(cap)) return finish('DENY', 'capability_missing', policy);
      }
      const presented = req.permissions ?? [];
      for (const perm of policy.requiredPermissions) {
        if (!presented.includes(perm)) return finish('DENY', 'permission_missing', policy);
      }
      // Domain hook (authoritative existing enforcement): a refusal wins.
      if (req.domainCheck) {
        const domain = req.domainCheck();
        if (!domain.ok) return finish('DENY', 'domain:' + domain.reason, policy);
      }
      // Approval: only a server-side verified approval record allows.
      // The mere presence of a reference proves nothing, and a check
      // that fails or throws leaves the decision at REQUIRE_APPROVAL.
      const approvalVerified = (): boolean => {
        if (!req.approvalId || !req.verifyApproval) return false;
        try { return req.verifyApproval(req.approvalId) === true; } catch { return false; }
      };
      if (limitReason !== null) {
        if (policy.approval === 'never') return finish('DENY', limitReason, policy);
        return approvalVerified()
          ? finish('ALLOW', 'approval_verified', policy, req.approvalId ?? null)
          : finish('REQUIRE_APPROVAL', limitReason, policy, req.approvalId ?? null);
      }
      if (policy.approval === 'always' || policy.effect === 'approval_required') {
        return approvalVerified()
          ? finish('ALLOW', 'approval_verified', policy, req.approvalId ?? null)
          : finish('REQUIRE_APPROVAL', 'approval_required', policy, req.approvalId ?? null);
      }
      return finish('ALLOW', 'allowed', policy);
    } catch (e) {
      return finish('DENY', 'evaluation_error');
    }
  }
}
