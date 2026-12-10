/**
 * Signing boundary — the single enforcement point for policy-authorized
 * signing. Every signing path calls `authorizeSigning` (or `signWithPolicy`,
 * which calls it internally) before a signer is touched. A missing,
 * throwing, timing-out, or malformed policy decision refuses; only an
 * ALLOW decision (or REQUIRE_APPROVAL with a consumed single-use token)
 * proceeds to the signer.
 *
 * The boundary never throws for a policy refusal (throw is reserved for
 * programmer error in the boundary's own inputs, which the startup check
 * already excludes). Callers branch on `ok: false` and answer with the
 * given status/error/reason/decisionId.
 */
import type { PolicyDecision, PolicyEvaluationRequest, PolicyAction } from './policyEngine.js';

export const POLICY_DECISION_TIMEOUT_MS = 5_000;

/** Structural shape of a policy engine (the real PolicyEngine or a test double). */
export interface PolicyEngineLike {
  decide(req: PolicyEvaluationRequest): PolicyDecision | Promise<PolicyDecision>;
  isAvailable?: () => boolean;
}

export type SigningAction = 'wallet.sign' | 'payment.authorize';

export interface SigningDecisionRequest {
  agentId: string;
  runtimeId?: string | null;
  owner: string;
  action: PolicyAction;
  resource: string;
  network: string;
  amountMicroCcd?: string | null;
  recipient?: string | null;
  capabilities?: string[];
  domainCheck?: () => { ok: true } | { ok: false; reason: string };
}

export type SigningAuthorization =
  | { ok: true; decision: PolicyDecision }
  | { ok: false; status: 403 | 409 | 503; error: string; reason: string; decisionId: string | null };

export interface PermissionsLike {
  assessSpend(args: {
    walletAddress: string;
    agentId: string;
    network: string;
    recipient: string;
    amountMicroCcd: string;
  }): { ok: boolean; reason: string };
  consumeApproval(
    token: string,
    params: { walletAddress: string; agentId: string; network: string; recipient: string; amountMicroCcd: string; context: string },
  ): { ok: boolean; reason: string };
}

export interface SigningDeps {
  signing?: unknown;
  policy?: unknown;
  permissions?: unknown;
}

/**
 * Structural validity of a policy engine: a non-null object with a
 * `decide` function, whose `isAvailable()` (when present) returns true.
 */
export function isValidPolicyEngine(candidate: unknown): candidate is PolicyEngineLike {
  if (!candidate || typeof candidate !== 'object') return false;
  const c = candidate as PolicyEngineLike;
  if (typeof c.decide !== 'function') return false;
  if (c.isAvailable !== undefined) {
    if (typeof c.isAvailable !== 'function') return false;
    try {
      if (!c.isAvailable()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Startup gate: refuses (throws) a signing configuration without a valid
 * policy engine or permission store. Fires only when `deps.signing` is
 * present — a handler built without a signer is unaffected. No probe
 * `decide()` call is made at startup.
 */
export function assertSigningDeps(deps: SigningDeps): void {
  if (!deps.signing) return;
  const signing = deps.signing as { signDigest?: unknown };
  if (typeof signing.signDigest !== 'function') {
    throw new Error('refusing to start: signing dep has no signDigest function');
  }
  if (!isValidPolicyEngine(deps.policy)) {
    throw new Error(
      'refusing to start: signing is wired without a valid policy engine (policy.decide missing or engine unavailable) — POST /api/runtime/sign would fail open',
    );
  }
  const p = deps.permissions as PermissionsLike | undefined;
  if (
    !p ||
    typeof p.assessSpend !== 'function' ||
    typeof p.consumeApproval !== 'function'
  ) {
    throw new Error(
      'refusing to start: signing is wired without a permission store (permissions.assessSpend/consumeApproval missing) — spending gates would fail open (R-04)',
    );
  }
}

function isValidDecision(raw: unknown, req: SigningDecisionRequest): raw is PolicyDecision {
  if (!raw || typeof raw !== 'object') return false;
  const d = raw as Partial<PolicyDecision>;
  if (d.result !== 'ALLOW' && d.result !== 'DENY' && d.result !== 'REQUIRE_APPROVAL') return false;
  if (typeof d.decisionId !== 'string' || d.decisionId.length === 0) return false;
  if (typeof d.reasonCode !== 'string' || d.reasonCode.length === 0) return false;
  if (d.agentId !== req.agentId) return false;
  if (d.action !== req.action) return false;
  if (d.resource !== req.resource) return false;
  if (d.network !== req.network) return false;
  return true;
}

function buildRequest(request: SigningDecisionRequest): PolicyEvaluationRequest {
  return {
    agentId: request.agentId,
    ...(request.runtimeId !== undefined ? { runtimeId: request.runtimeId } : {}),
    owner: request.owner,
    action: request.action,
    resource: request.resource,
    network: request.network,
    ...(request.amountMicroCcd !== undefined ? { amountMicroCcd: request.amountMicroCcd } : {}),
    ...(request.recipient !== undefined ? { recipient: request.recipient } : {}),
    ...(request.capabilities !== undefined ? { capabilities: request.capabilities } : {}),
    ...(request.domainCheck !== undefined ? { domainCheck: request.domainCheck } : {}),
  };
}

function mapDecision(raw: unknown, request: SigningDecisionRequest): SigningAuthorization {
  if (!isValidDecision(raw, request)) {
    const received = raw && typeof raw === 'object' ? String((raw as { result?: unknown }).result ?? 'non-object') : 'non-object';
    console.log(
      `signing boundary: invalid policy decision result=${received.slice(0, 64)} agentId=${request.agentId} action=${request.action} resource=${request.resource}`,
    );
    return { ok: false, status: 503, error: 'policy_unavailable', reason: 'invalid_decision', decisionId: null };
  }
  if (raw.result === 'DENY') {
    if (raw.reasonCode === 'policy_unavailable') {
      return { ok: false, status: 503, error: 'policy_unavailable', reason: 'policy_unavailable', decisionId: raw.decisionId };
    }
    return { ok: false, status: 403, error: 'policy_denied', reason: raw.reasonCode, decisionId: raw.decisionId };
  }
  return { ok: true, decision: raw };
}

/**
 * Synchronous decision point for callers that cannot await (the workflow
 * engine's advance() is synchronous and its routes use the return value
 * immediately). The real PolicyEngine.decide is synchronous; an engine
 * whose decide returns a promise cannot be evaluated synchronously and
 * is refused (fail closed).
 */
export function authorizeSigningSync(input: {
  policy: unknown;
  request: SigningDecisionRequest;
}): SigningAuthorization {
  const { policy, request } = input;
  if (!isValidPolicyEngine(policy)) {
    return { ok: false, status: 503, error: 'policy_unavailable', reason: 'policy_engine_missing', decisionId: null };
  }
  const req = buildRequest(request);
  let raw: unknown;
  try {
    raw = (policy as PolicyEngineLike).decide(req);
  } catch (e) {
    console.log(
      `signing boundary: policy decide threw errorName=${(e as Error)?.name ?? 'Error'} agentId=${request.agentId} action=${request.action} resource=${request.resource}`,
    );
    return { ok: false, status: 503, error: 'policy_unavailable', reason: 'policy_decision_error', decisionId: null };
  }
  if (raw !== null && typeof raw === 'object' && typeof (raw as { then?: unknown }).then === 'function') {
    return { ok: false, status: 503, error: 'policy_unavailable', reason: 'policy_decision_async', decisionId: null };
  }
  return mapDecision(raw, request);
}

/**
 * The single policy decision point. Calls `policy.decide` once, validates
 * the returned decision, and maps it to allow/refuse. Never throws for a
 * policy refusal. A late ALLOW resolving after a timeout is discarded —
 * the function has already returned and no code path re-enters signing.
 */
export async function authorizeSigning(input: {
  policy: unknown;
  permissions?: unknown;
  request: SigningDecisionRequest;
  timeoutMs?: number;
  now?: () => number;
}): Promise<SigningAuthorization> {
  const { policy, request } = input;
  const timeoutMs = input.timeoutMs ?? POLICY_DECISION_TIMEOUT_MS;
  if (!isValidPolicyEngine(policy)) {
    return { ok: false, status: 503, error: 'policy_unavailable', reason: 'policy_engine_missing', decisionId: null };
  }
  const req = buildRequest(request);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raw = await Promise.race([
      Promise.resolve().then(() => (policy as PolicyEngineLike).decide(req)),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('__policy_decision_timeout__')), timeoutMs);
      }),
    ]);
    return mapDecision(raw, request);
  } catch (e) {
    if ((e as Error)?.message === '__policy_decision_timeout__') {
      console.log(
        `signing boundary: policy decide timed out timeoutMs=${timeoutMs} agentId=${request.agentId} action=${request.action} resource=${request.resource}`,
      );
      return { ok: false, status: 503, error: 'policy_unavailable', reason: 'policy_decision_timeout', decisionId: null };
    }
    console.log(
      `signing boundary: policy decide threw errorName=${(e as Error)?.name ?? 'Error'} agentId=${request.agentId} action=${request.action} resource=${request.resource}`,
    );
    return { ok: false, status: 503, error: 'policy_unavailable', reason: 'policy_decision_error', decisionId: null };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface SignDigestArgs {
  walletId: string;
  agentId: string;
  ownerWalletAddress: string;
  network: string;
  digest: Uint8Array;
  reservationId?: string;
  params: { recipient?: string; amountMicroCcd?: string; context?: string };
}

/**
 * The ONLY function that may call `signing.signDigest` from the HTTP layer.
 * Gates on `authorizeSigning`, consumes a single-use approval token for
 * REQUIRE_APPROVAL decisions, then calls the signer exactly once with the
 * caller-supplied sign arguments.
 */
export async function signWithPolicy(input: {
  policy: unknown;
  permissions: unknown;
  signing: { signDigest(args: SignDigestArgs): { ok: boolean; [k: string]: unknown } };
  request: SigningDecisionRequest;
  signArgs: SignDigestArgs;
  approvalToken?: string;
  approvalContext?: string;
}): Promise<
  | { ok: true; status: 200; result: { ok: boolean; [k: string]: unknown }; decision: PolicyDecision }
  | { ok: false; status: 403 | 409 | 422 | 503; error: string; reason: string; decisionId: string | null }
> {
  const auth = await authorizeSigning({ policy: input.policy, request: input.request });
  if (!auth.ok) return auth;
  if (auth.decision.result === 'REQUIRE_APPROVAL') {
    if (!input.approvalToken) {
      return { ok: false, status: 409, error: 'approval_required', reason: auth.decision.reasonCode, decisionId: auth.decision.decisionId };
    }
    const permissions = input.permissions as PermissionsLike | undefined;
    const consumed = permissions?.consumeApproval(input.approvalToken, {
      walletAddress: input.request.owner,
      agentId: input.request.agentId,
      network: input.request.network,
      recipient: input.request.recipient ?? '',
      amountMicroCcd: input.request.amountMicroCcd ?? '0',
      context: input.approvalContext ?? '',
    });
    if (!consumed?.ok) {
      return { ok: false, status: 403, error: 'approval_invalid', reason: consumed?.reason ?? 'approval_unavailable', decisionId: auth.decision.decisionId };
    }
  }
  const result = input.signing.signDigest(input.signArgs);
  return { ok: true, status: 200, result, decision: auth.decision };
}
