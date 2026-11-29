/**
 * AgentTrust website — Concordium account-ownership verification (Path S).
 *
 * Pure module (no DOM, no global fetch): the caller injects fetch and the
 * wallet provider. Shared by the website and the regression suite.
 *
 * Flow: POST /identity/challenge {account, agentTokenId, role} → the
 * Browser Wallet signs the returned challenge text with `signMessage` →
 * POST /identity/verify-signature {challengeId, account, signature} →
 * GET /identity/status shows the result.
 *
 * What this proves: the human holds the private key of the named account.
 * What it does NOT prove: any identity attribute, KYC status, or "verified
 * human". Signature proof is NOT identity verification (Concordium docs).
 * What it grants: nothing — VERIFIED changes no permission, grant,
 * operator, transaction authorization, or payment recipient.
 *
 * Session independence: challenges bind to (account, agentTokenId, role,
 * network), NOT to a website session. The website↔pairing-server session
 * contract is broken at main (audit §1 condition 3 / Phase A item A2,
 * still open) and Path S is deliberately designed not to depend on it.
 * Only sign on wallet.sabokun.my.id, and only the exact challenge text
 * the backend issued for the account + agent + role shown.
 */

export const IDENTITY_NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';

export const IDENTITY_STATUSES = Object.freeze([
  'UNVERIFIED',
  'PENDING',
  'VERIFIED',
  'REJECTED',
  'EXPIRED',
]);

/**
 * Proven owner-role tables for the wallet page (agents 1004 and 1500).
 * Source of truth: COMPATIBILITY-AUDIT.md §2, verified against the live
 * Agent Registry badge-check; mirrored in the facilitator's
 * services/facilitator/src/identity/roleBinding.ts. R-M06: this mirror now
 * agrees with the backend table — agent 1500's token-owner AND operator
 * are the SAME account (3o2g…), so both roles are listed for it and
 * `identityRolesForAccount` returns both. The old x402 payment recipient
 * (3dX7…) and the sponsor (3whd…) are NEVER bindable — the backend
 * rejects them with `unbindable_account`, and this helper returns null
 * for them too, so the UI never offers them as a role.
 */
export const IDENTITY_ROLE_TABLE_1004 = Object.freeze({
  '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d': 'token-owner',
  '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf': 'operator',
});

export const IDENTITY_ROLE_TABLE_1500 = Object.freeze({
  // R-M06: 3o2g… holds BOTH roles for 1500 (same account is token-owner
  // and operator). A single account→role map cannot hold both, so the
  // table keeps the primary binding here and `identityRolesForAccount`
  // below lists both.
  '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf': 'token-owner',
});

/** Accounts holding both roles for one agent (R-M06). Kept as data, not
 * inferred: the backend role table binds 3o2g… to token-owner AND
 * operator for agent 1500, and to operator only for agent 1004. */
export const IDENTITY_DUAL_ROLES = Object.freeze({
  1500: Object.freeze({
    '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf': Object.freeze(['token-owner', 'operator']),
  }),
});

/**
 * Every role the connected account holds for an agent, or [] when it holds
 * none. R-M06: an account can hold BOTH roles — 3o2g… is token-owner AND
 * operator for agent 1500 — so callers that offer or display roles must
 * use this, not the single-role helper. Returns [] (never throws) for
 * unknown agents, unknown accounts, and unbindable accounts (payTo,
 * sponsor). Order is deterministic: token-owner first.
 */
export function identityRolesForAccount(agentTokenId, account) {
  const agent = Number(agentTokenId);
  if (typeof account !== 'string') return [];
  const dual = agent === 1500 ? IDENTITY_DUAL_ROLES[1500]?.[account] : undefined;
  if (dual) return [...dual];
  if (agent === 1004) {
    const role = IDENTITY_ROLE_TABLE_1004[account] ?? null;
    return role ? [role] : [];
  }
  if (agent === 1500) {
    const role = IDENTITY_ROLE_TABLE_1500[account] ?? null;
    return role ? [role] : [];
  }
  return [];
}

/**
 * Primary role the connected account holds for an agent, or null when the
 * account holds no verifiable role for that agent. Deterministic rule:
 * token-owner when the account is the token-owner for that agent, else
 * operator when it is the operator. Agent 1500's token-owner and operator
 * are the same account, so it maps to token-owner. Prefer
 * `identityRolesForAccount` when the UI offers or displays roles — this
 * helper exists for call sites that need exactly one role (e.g. the
 * single-role challenge request). Returns null (never throws) for unknown
 * agents, unknown accounts, and unbindable accounts (payTo, sponsor).
 */
export function identityRoleForAccount(agentTokenId, account) {
  const roles = identityRolesForAccount(agentTokenId, account);
  return roles.length ? roles[0] : null;
}

/**
 * User-facing explanation for an identity failure reason code, plus the
 * standing limit of what a signature proof is. Never includes a secret,
 * a signature, or personal data.
 */
export function explainIdentityFailure(reasonCode) {
  switch (reasonCode) {
    case 'unbindable_account':
      return 'This account cannot be verified as an owner: it is a payment recipient or sponsor, not a token owner or operator.';
    case 'role_account_mismatch':
      return 'This account does not hold that role for this agent. Check the agent and role, then try the account that holds it.';
    case 'unknown_agent':
      return 'Unknown agent. Only agents 1004 and 1500 can be verified.';
    case 'invalid_role':
      return 'Unknown role. Use "token-owner" or "operator".';
    case 'invalid_account':
      return 'That is not a valid Concordium account address.';
    case 'challenge_expired':
      return 'The challenge expired. Request a new one and sign it promptly (challenges live 90 seconds).';
    case 'verification_expired':
      return 'The verification expired. Verify again to renew it.';
    case 'challenge_used':
    case 'unknown_challenge':
      return 'This challenge was already used or is unknown. Request a new one.';
    case 'account_mismatch':
      return 'The challenge was issued for a different account. Sign with the account shown in the challenge.';
    case 'invalid_signature':
      return 'The signature does not match this account. Sign the exact challenge text shown, with the account shown.';
    case 'account_not_found':
      return 'The account was not found on Concordium Testnet.';
    case 'account_info_unavailable':
      return 'The facilitator could not reach the Testnet node. Try again later — nothing was verified.';
    case 'rate_limited':
      return 'Too many challenges requested. Wait a minute and try again.';
    case 'unsupported_network':
      return 'Only Concordium Testnet is supported.';
    default:
      return 'Verification failed. Request a new challenge and try again.';
  }
}

export const IDENTITY_LIMITS =
  'Verification proves control of the account only. It does not grant spending permission, change the operator, authorize transactions, or change the payment recipient. It is not Concordium ID / KYC verification. Challenge issuance is unauthenticated by design: anyone may request a challenge for any account, and requesting one proves nothing.';

/**
 * Minimal fetch helper: POST/GET JSON with a bounded timeout. Throws
 * Error('api_unreachable') / Error('request_timeout') like api-routing.
 */
async function identityJson(fetchImpl, base, path, init, timeoutMs = 10000) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await doFetch((base ?? '') + path, { ...(init || {}), signal: ctrl.signal });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { status: res.status, body };
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('request_timeout');
    throw new Error('api_unreachable');
  } finally {
    clearTimeout(timer);
  }
}

/** POST /identity/challenge — returns { status, body } (body has challengeId/challenge/expiresAt on 200). */
export async function requestIdentityChallenge(fetchImpl, base, { account, agentTokenId, role }) {
  return identityJson(fetchImpl, base, '/identity/challenge', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account, agentTokenId, role }),
  });
}

/** POST /identity/verify-signature — returns { status, body } (body has status VERIFIED/REJECTED). */
export async function submitIdentitySignature(fetchImpl, base, { challengeId, account, signature }) {
  return identityJson(fetchImpl, base, '/identity/verify-signature', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ challengeId, account, signature }),
  });
}

/** GET /identity/status — returns { status, body } (body has status + verifiedAt/verificationExpiresAt when VERIFIED). */
export async function fetchIdentityStatus(fetchImpl, base, { account, agentTokenId, role }) {
  const qs = new URLSearchParams({ account, agentTokenId: String(agentTokenId) });
  if (role) qs.set('role', role);
  return identityJson(fetchImpl, base, `/identity/status?${qs.toString()}`, { method: 'GET' });
}

/**
 * Full Path S flow for a connected wallet provider:
 * challenge → provider.signMessage(account, challenge) → verify → status.
 *
 * `provider` is the Concordium Browser Wallet provider (its own
 * `signMessage` method — the same call the pairing flow uses). Returns
 * `{ ok, status, verifiedAt?, verificationExpiresAt?, reasonCode?,
 * explanation }`. Never throws for an expected failure (bad challenge,
 * rejected signature, failed verification); only transport errors throw.
 */
export async function verifyOwnerIdentity({
  fetchImpl,
  base = '',
  provider,
  account,
  agentTokenId,
  role,
}) {
  if (!provider || typeof provider.signMessage !== 'function') {
    return {
      ok: false,
      status: 'REJECTED',
      reasonCode: 'invalid_request',
      explanation: 'No wallet provider with signMessage is available.',
    };
  }
  let challengeRes;
  try {
    challengeRes = await requestIdentityChallenge(fetchImpl, base, { account, agentTokenId, role });
  } catch (err) {
    return {
      ok: false,
      status: 'REJECTED',
      reasonCode: 'api_unreachable',
      explanation: err instanceof Error ? err.message : 'api_unreachable',
    };
  }
  if (challengeRes.status !== 200 || !challengeRes.body || typeof challengeRes.body.challenge !== 'string') {
    const reasonCode = challengeRes.body?.reasonCode ?? 'invalid_request';
    return {
      ok: false,
      status: 'REJECTED',
      reasonCode,
      explanation: explainIdentityFailure(reasonCode),
    };
  }
  const { challengeId, challenge } = challengeRes.body;
  let signature;
  try {
    signature = await provider.signMessage(account, challenge);
  } catch {
    return {
      ok: false,
      status: 'REJECTED',
      reasonCode: 'invalid_signature',
      explanation: 'The signature was rejected in the wallet. Nothing was verified.',
    };
  }
  let verifyRes;
  try {
    verifyRes = await submitIdentitySignature(fetchImpl, base, { challengeId, account, signature });
  } catch (err) {
    return {
      ok: false,
      status: 'REJECTED',
      reasonCode: 'api_unreachable',
      explanation: err instanceof Error ? err.message : 'api_unreachable',
    };
  }
  if (verifyRes.status === 200 && verifyRes.body?.status === 'VERIFIED') {
    return {
      ok: true,
      status: 'VERIFIED',
      verifiedAt: verifyRes.body.verifiedAt ?? null,
      verificationExpiresAt: verifyRes.body.verificationExpiresAt ?? null,
      explanation: IDENTITY_LIMITS,
    };
  }
  const reasonCode = verifyRes.body?.reasonCode ?? 'invalid_signature';
  return {
    ok: false,
    status: 'REJECTED',
    reasonCode,
    explanation: explainIdentityFailure(reasonCode),
  };
}
