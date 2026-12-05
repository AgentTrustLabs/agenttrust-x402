/**
 * AgentTrust dashboard — dual-identity resolution and split gates.
 *
 * Pure module: no DOM, no fetch, no I/O. The website (prototype page)
 * and the pairing page both evaluate the same three identities from
 * verified sources, never from an address literal:
 *
 *   - pairing signer: the account the live session / pairing names
 *     (session.walletAddress; the account that signed the pairing
 *     challenge). Session-active is evaluated against this context only.
 *   - registry owner: the on-chain CIS-8004 owner for the token, taken
 *     from the registry (registry services / Agent Card badge owner).
 *     Owner authorization is evaluated against this account, never
 *     against the provisioning authorizer.
 *   - provisioning authorizer (delegate / operator): the registry owner
 *     for the token, resolved per token by the launcher and reported
 *     by GET /api/config (provisioningAuthorizer, per agent). The live
 *     permission gate keys on this account, so that keying stays; the
 *     dashboard still shows it as a separate delegate row because the
 *     permission gate reads the delegate's record, even though for a
 *     token it names the same account as the registry owner.
 *   - payment sender: the agent wallet's own account (agent wallet
 *     record accountAddress). It sends payments; it holds no owner or
 *     authorizer rights, and owner authorization never changes it or
 *     the payTo.
 *
 * A single presented account therefore never inherits another role's
 * gate: signer-only is never payment-ready, delegate-only is never
 * session-active or owner-authorized, and owner-only is never
 * payment-ready by itself.
 */

export function normalizeAccount(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  return v.length > 0 ? v : null;
}

export function sameAccount(a, b) {
  const na = normalizeAccount(a);
  const nb = normalizeAccount(b);
  return na !== null && nb !== null && na === nb;
}

/**
 * The case-original spelling of one account: trimmed, never
 * lowercased, null when the source did not resolve it. Copy only —
 * never a comparison or signing value.
 */
export function originalAccount(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  return v.length > 0 ? v : null;
}

/**
 * Resolve the four roles for one agent from verified sources.
 * Every input is an address taken from its source (registry, session,
 * server config, wallet record) or null when that source did not
 * resolve it. Nothing here names a real account: two roles coincide
 * exactly when the sources name the same account.
 */
export function resolveAgentIdentities(input = {}) {
  const tokenId = typeof input.tokenId === 'string' && input.tokenId.length > 0 ? input.tokenId : null;
  const rawSigner = input.pairingSigner ?? input.signer ?? null;
  const rawOwner = input.registryOwner ?? input.owner ?? null;
  const rawDelegate = input.configuredAuthorizer ?? input.delegate ?? null;
  const rawSender = input.paymentSender ?? input.sender ?? null;
  const signer = normalizeAccount(rawSigner);
  const owner = normalizeAccount(rawOwner);
  const delegate = normalizeAccount(rawDelegate);
  const sender = normalizeAccount(rawSender);
  return {
    tokenId,
    signer,
    owner,
    delegate,
    sender,
    // Case-original spellings of the same four accounts, trimmed but
    // never lowercased, for Copy: the canonical lowercase values
    // above stay the only values used for display, comparison,
    // signing and gate evaluation. Null when the source did not
    // resolve the role.
    originals: {
      signer: originalAccount(rawSigner),
      owner: originalAccount(rawOwner),
      delegate: originalAccount(rawDelegate),
      sender: originalAccount(rawSender),
    },
    ownerIsSigner: owner !== null && signer !== null && owner === signer,
    signerIsDelegate: signer !== null && delegate !== null && signer === delegate,
    ownerIsDelegate: owner !== null && delegate !== null && owner === delegate,
    senderIsOwner: sender !== null && owner !== null && sender === owner,
    senderIsSigner: sender !== null && signer !== null && sender === signer,
  };
}

/**
 * Role-labeled display rows, in fixed order. Accounts that did not
 * resolve render as null so the UI says "not resolved" instead of
 * inventing an address.
 */
export function identityRoleRows(identities) {
  const id = identities ?? {};
  const originals = id.originals ?? {};
  return [
    { key: 'signer', role: 'Pairing signer', account: id.signer ?? null, copyAccount: originals.signer ?? id.signer ?? null },
    { key: 'owner', role: 'Registry owner', account: id.owner ?? null, copyAccount: originals.owner ?? id.owner ?? null },
    { key: 'delegate', role: 'Provisioning authorizer (delegate / operator)', account: id.delegate ?? null, copyAccount: originals.delegate ?? id.delegate ?? null },
    { key: 'sender', role: 'Payment sender (agent wallet)', account: id.sender ?? null, copyAccount: originals.sender ?? id.sender ?? null },
  ];
}

function isExpired(expiresAt, nowSec) {
  return typeof expiresAt === 'number' && Number.isFinite(expiresAt) && nowSec >= expiresAt;
}

/**
 * Evaluate one authorization record against exactly one expected
 * account. `record` is the server's GET /api/owner/authorization
 * body (authorized, state, expiresAt, walletAddress when present).
 * A record for any other account never authorizes the expected one.
 */
function evaluateAuthorization(record, expectedAccount, nowSec) {
  if (expectedAccount === null || expectedAccount === undefined) {
    return { authorized: false, expired: false, reason: 'identity_unresolved' };
  }
  if (record === null || record === undefined || typeof record !== 'object') {
    return { authorized: false, expired: false, reason: 'no_record' };
  }
  if (record.walletAddress !== undefined && record.walletAddress !== null && !sameAccount(record.walletAddress, expectedAccount)) {
    return { authorized: false, expired: false, reason: 'record_for_other_account' };
  }
  if (record.state === 'expired' || isExpired(record.expiresAt, nowSec)) {
    return { authorized: false, expired: true, reason: 'expired' };
  }
  if (record.authorized === true && record.state !== 'none') {
    return { authorized: true, expired: false, reason: 'authorized' };
  }
  return { authorized: false, expired: false, reason: 'not_authorized' };
}

/**
 * Split gates. Each gate reads only its own identity's evidence:
 *
 *   sessionActive: the live session is active and names the pairing
 *     signer. The currently selected browser account is irrelevant —
 *     switching to another known identity keeps the session.
 *   ownerAuthorized: the registry owner's authorization record is
 *     active and unexpired. The delegate's grant never counts here.
 *   delegateAuthorized: the configured authorizer's record is active
 *     and unexpired. This is the live provisioning/permission gate's
 *     key, unchanged.
 *   paymentReady: delegate-authorized AND a live permission keyed to
 *     the delegate that is enabled, not paused, not revoked, and not
 *     expired. Owner authorization alone never makes a payment ready,
 *     and neither does a session on its own.
 *
 * The permission's expiry is evaluated only when the record carries
 * expiresAt; when it is absent (an older response may lack it) that
 * case is reported as permissionExpiryUnknown instead of guessed.
 */
export function evaluateIdentityGates(identities, evidence = {}, nowSec = Math.floor(Date.now() / 1000)) {
  const id = identities ?? {};
  const session = evidence.session ?? null;
  const sessionActive =
    session !== null &&
    session !== undefined &&
    session.active === true &&
    (id.signer === null || id.signer === undefined || sameAccount(session.walletAddress, id.signer));
  const sessionReason =
    session === null || session === undefined
      ? 'no_session'
      : session.active !== true
        ? 'session_not_active'
        : id.signer !== null && id.signer !== undefined && !sameAccount(session.walletAddress, id.signer)
          ? 'session_for_other_signer'
          : id.signer === null || id.signer === undefined
            ? 'session_active_signer_unresolved'
            : 'session_active';

  const ownerEval = evaluateAuthorization(evidence.ownerAuthorization ?? null, id.owner ?? null, nowSec);
  const delegateEval = evaluateAuthorization(evidence.delegateAuthorization ?? null, id.delegate ?? null, nowSec);

  const permission = evidence.permission ?? null;
  let permissionExpired = false;
  let permissionExpiryUnknown = false;
  let paymentReady = false;
  let paymentReason = 'not_ready';
  if (!delegateEval.authorized) {
    paymentReason = 'delegate_not_authorized';
  } else if (permission === null || permission === undefined) {
    paymentReason = 'no_permission';
  } else if (permission.walletAddress !== undefined && permission.walletAddress !== null && !sameAccount(permission.walletAddress, id.delegate)) {
    paymentReason = 'permission_for_other_account';
  } else if (permission.revoked === true) {
    paymentReason = 'permission_revoked';
  } else if (permission.paused === true) {
    paymentReason = 'permission_paused';
  } else if (permission.enabled !== true) {
    paymentReason = 'permission_disabled';
  } else if (isExpired(permission.expiresAt, nowSec)) {
    permissionExpired = true;
    paymentReason = 'permission_expired';
  } else {
    if (permission.expiresAt === undefined || permission.expiresAt === null) permissionExpiryUnknown = true;
    paymentReady = true;
    paymentReason = permissionExpiryUnknown ? 'ready_expiry_unreported' : 'ready';
  }

  return {
    sessionActive,
    sessionReason,
    ownerAuthorized: ownerEval.authorized,
    ownerReason: ownerEval.reason,
    ownerExpired: ownerEval.expired,
    delegateAuthorized: delegateEval.authorized,
    delegateReason: delegateEval.reason,
    delegateExpired: delegateEval.expired,
    paymentReady,
    paymentReason,
    permissionExpired,
    permissionExpiryUnknown,
  };
}

/**
 * Account-switch rule for the wallet `accountChanged` event. A switch
 * to another KNOWN identity (pairing signer, registry owner, or
 * provisioning authorizer) keeps the session: the caller updates the
 * selected account and re-evaluates the gates. A switch to any other
 * account clears the session. The payment sender is not a browser
 * identity and never keeps a session on its own.
 */
export function classifyAccountSwitch(identities, currentAccount, newAccount) {
  const next = normalizeAccount(newAccount);
  if (next === null) return { action: 'clear-session', reason: 'no_account', role: null };
  const id = identities ?? {};
  const known = [
    { key: 'signer', account: id.signer ?? null },
    { key: 'owner', account: id.owner ?? null },
    { key: 'delegate', account: id.delegate ?? null },
  ];
  for (const entry of known) {
    if (entry.account !== null && next === entry.account) {
      return { action: 'keep-session', reason: 'known_identity', role: entry.key };
    }
  }
  return { action: 'clear-session', reason: 'unrelated_account', role: null };
}
