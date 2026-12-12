/**
 * Dual-identity dashboard — registry owner vs provisioning authorizer.
 *
 * The dashboard resolves four roles per agent from verified sources and
 * evaluates three gates, one per identity:
 *   session-active: the live session names the pairing signer only;
 *   owner-authorized: the registry owner's authorization record only;
 *   payment-ready: the provisioning authorizer (delegate) record plus
 *     the delegate-keyed permission.
 * A single presented account never inherits another role's gate, except
 * where two roles name the same account for the token: for 1004 the
 * owner IS the delegate, so one grant authorizes both gates — the
 * signer alone is still never payment-ready, and a grant alone is
 * never session-active.
 *
 * Fixture identities (from the live registry badge check and the
 * launcher's durable state, read 2026-12-02; fixtures only, no chain,
 * no broadcast, no signing):
 *   agent 1004: registry owner = pairing signer = provisioning
 *     authorizer (delegate) = 4dWn…; payment sender = 32Vs….
 *   agent 1500: registry owner = pairing signer = authorizer = 3o2g…;
 *     payment sender = 4jaN….
 * The authorizer is the registry owner for the token, resolved per
 * token — it is a separate role row and gate key, not a separate
 * account.
 * The expired-permission fixture epoch for agent 1500 is 1795678920
 * (2026-11-26 14:42 WIB).
 *
 * Covers: the pure identity module (web/agent-identity.mjs), the
 * wallet state machine's account-switch rule and session-context
 * validation (web/wallet-connect.mjs, fake provider + fake fetch),
 * the prototype page's role/gate renderers (functions extracted
 * verbatim from web/prototype-v5-6.html and run in a capability-free
 * VM session), and parity between the module and the pairing page's
 * embedded copies (functions extracted verbatim from
 * signing-site/pair.html).
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/dual-identity-dashboard.test.mts
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, ok, notOk } from './helpers.mjs';
import { CapabilityFreeSession } from './vm-sandbox.mts';
import {
  resolveAgentIdentities,
  evaluateIdentityGates,
  identityRoleRows,
  classifyAccountSwitch,
} from '../web/agent-identity.mjs';
import { createWalletConnection, WalletErrors } from '../web/wallet-connect.mjs';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const TESTNET_GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER_1004 = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const DELEGATE_1004 = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SENDER_1004 = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const OWNER_1500 = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const SENDER_1500 = '4jaNVVejGDeKv9N5zTks1Xt64o2jbt1ZPBEamNiajuhjT5xXHe';
const UNRELATED = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
const EXPIRED_EPOCH = 1795678920;
const NOW_1004 = 1796000000;

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'web', 'prototype-v5-6.html'), 'utf8');
const pairHtml = readFileSync(join(root, 'signing-site', 'pair.html'), 'utf8');

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// ── Fixture identity sets ───────────────────────────────────────────────

function identities1004() {
  return resolveAgentIdentities({
    tokenId: '1004',
    registryOwner: OWNER_1004,
    pairingSigner: OWNER_1004,
    configuredAuthorizer: DELEGATE_1004,
    paymentSender: SENDER_1004,
  });
}

function identities1500() {
  return resolveAgentIdentities({
    tokenId: '1500',
    registryOwner: OWNER_1500,
    pairingSigner: OWNER_1500,
    configuredAuthorizer: OWNER_1500,
    paymentSender: SENDER_1500,
  });
}

function livePermission1004(over: Record<string, unknown> = {}) {
  // Shape as GET /api/permission returns it: walletAddress present.
  // expiresAt is omitted here on purpose: the helper must not invent
  // one when it is absent (older responses may lack it).
  return {
    enabled: true, paused: false, revoked: false,
    walletAddress: DELEGATE_1004, agentId: '1004', network: CAIP2,
    ...over,
  };
}

function authRecord(account: string, over: Record<string, unknown> = {}) {
  return { authorized: true, state: 'active', expiresAt: null, walletAddress: account, ...over };
}

// ── HTML function extraction (verbatim, sandbox) ─────────────────────────

function extractFrom(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`);
  ok(start >= 0, `function ${name} exists`);
  let depth = 0;
  for (let j = source.indexOf('{', start); j < source.length; j++) {
    if (source[j] === '{') depth++;
    else if (source[j] === '}') {
      depth--;
      if (depth === 0) return source.slice(start, j + 1);
    }
  }
  throw new Error(`unbalanced function ${name}`);
}

const pageSession = new CapabilityFreeSession({
  sources: [
    extractFrom(html, 'escapeHtml'),
    extractFrom(html, 'identityRolesHtml'),
    extractFrom(html, 'identityGatesHtml'),
  ],
  exports: ['identityRolesHtml', 'identityGatesHtml'],
  data: {},
  // escapeHtml is defined in another source string; the sandbox only
  // allowlists names in exports/free, so it goes here.
  free: ['escapeHtml'],
});

const pairSession = new CapabilityFreeSession({
  sources: [
    extractFrom(pairHtml, 'normalizeAccount'),
    extractFrom(pairHtml, 'originalAccount'),
    extractFrom(pairHtml, 'sameAccount'),
    extractFrom(pairHtml, 'resolveAgentIdentities'),
    extractFrom(pairHtml, 'identityRoleRows'),
    extractFrom(pairHtml, 'isExpiredPair'),
    extractFrom(pairHtml, 'evaluateAuthorizationPair'),
    extractFrom(pairHtml, 'evaluateIdentityGates'),
    extractFrom(pairHtml, 'classifyAccountSwitch'),
  ],
  exports: ['resolveAgentIdentities', 'identityRoleRows', 'evaluateIdentityGates', 'classifyAccountSwitch'],
  data: {},
  // Helpers defined in other source strings; allowlisted as free names.
  free: ['normalizeAccount', 'originalAccount', 'sameAccount', 'isExpiredPair', 'evaluateAuthorizationPair'],
});

const pageRolesHtml = (rows: unknown) => pageSession.callSync('identityRolesHtml', [rows]).value as string;
const pageGatesHtml = (gates: unknown) => pageSession.callSync('identityGatesHtml', [gates]).value as string;
const pageGatesHtmlFor = (gates: unknown, identities: unknown) => pageSession.callSync('identityGatesHtml', [gates, identities]).value as string;

// ── A. Identity resolution ──────────────────────────────────────────────

test('01. agent 1004 resolves owner = signer = delegate, sender distinct', () => {
  const id = identities1004();
  eq(id.owner, OWNER_1004.toLowerCase(), 'registry owner is the 1004 owner');
  eq(id.signer, OWNER_1004.toLowerCase(), 'pairing signer is the 1004 owner');
  eq(id.delegate, DELEGATE_1004.toLowerCase(), 'provisioning authorizer is the delegate');
  eq(id.sender, SENDER_1004.toLowerCase(), 'payment sender is the agent wallet');
  ok(id.ownerIsSigner, 'owner is the signer for 1004');
  ok(id.ownerIsDelegate, 'delegate IS the registry owner for 1004');
  ok(id.signerIsDelegate, 'signer IS the delegate for 1004');
  notOk(id.senderIsOwner, 'sender is NOT the owner');
  notOk(id.senderIsSigner, 'sender is NOT the signer');
});

test('02. agent 1500 resolves signer = owner = delegate to one account', () => {
  const id = identities1500();
  eq(id.owner, OWNER_1500.toLowerCase(), 'registry owner is the 1500 owner');
  eq(id.signer, OWNER_1500.toLowerCase(), 'pairing signer is the 1500 owner');
  eq(id.delegate, OWNER_1500.toLowerCase(), 'provisioning authorizer is the same account');
  eq(id.sender, SENDER_1500.toLowerCase(), 'payment sender is the 1500 agent wallet');
  ok(id.ownerIsSigner, 'owner is the signer for 1500');
  ok(id.ownerIsDelegate, 'owner IS the delegate for 1500');
  ok(id.signerIsDelegate, 'signer IS the delegate for 1500');
  notOk(id.senderIsOwner, 'sender is NOT the owner for 1500');
});

test('03. unresolved sources stay unresolved; matching is case-insensitive', () => {
  const id = resolveAgentIdentities({ tokenId: '1004', registryOwner: null, pairingSigner: null, configuredAuthorizer: null, paymentSender: null });
  eq(id.owner, null, 'no owner without a registry source');
  eq(id.signer, null, 'no signer without a session source');
  eq(id.delegate, null, 'no delegate without a config source');
  eq(id.sender, null, 'no sender without a wallet record');
  const mixed = resolveAgentIdentities({
    tokenId: '1004', registryOwner: OWNER_1004.toUpperCase(),
    pairingSigner: OWNER_1004, configuredAuthorizer: DELEGATE_1004, paymentSender: SENDER_1004,
  });
  ok(mixed.ownerIsSigner, 'owner matches signer across case');
});

test('04. role rows label all four identities in fixed order', () => {
  const rows = identityRoleRows(identities1004());
  eq(rows.length, 4, 'four roles');
  eq(rows[0].role, 'Pairing signer', 'first role is the pairing signer');
  eq(rows[1].role, 'Registry owner', 'second role is the registry owner');
  eq(rows[2].role, 'Provisioning authorizer (delegate / operator)', 'third role names the delegate');
  eq(rows[3].role, 'Payment sender (agent wallet)', 'fourth role is the payment sender');
  eq(rows[0].account, OWNER_1004.toLowerCase(), 'signer account shown');
  eq(rows[1].account, OWNER_1004.toLowerCase(), 'owner account shown');
  eq(rows[2].account, DELEGATE_1004.toLowerCase(), 'delegate account shown');
  eq(rows[3].account, SENDER_1004.toLowerCase(), 'sender account shown');
  const unresolved = identityRoleRows(resolveAgentIdentities({}));
  ok(unresolved.every((r) => r.account === null), 'unresolved roles carry null, never an invented address');
});

// ── B. Split gates, agent 1004 ──────────────────────────────────────────

test('05. combined live shape: session active, owner/delegate grant active, payment ready', () => {
  // Owner and delegate are one account for 1004, so the two reads
  // return the same grant: the owner is authorized exactly when the
  // delegate is.
  const gates = evaluateIdentityGates(identities1004(), {
    session: { active: true, walletAddress: OWNER_1004 },
    ownerAuthorization: authRecord(OWNER_1004),
    delegateAuthorization: authRecord(DELEGATE_1004),
    permission: livePermission1004(),
  }, NOW_1004);
  ok(gates.sessionActive, 'session active against the signer');
  ok(gates.ownerAuthorized, 'owner grant is active');
  ok(gates.delegateAuthorized, 'delegate grant is active');
  ok(gates.paymentReady, 'payment ready on the delegate + permission');
  eq(gates.paymentReason, 'ready_expiry_unreported', 'permission expiry is unreported by the server shape, not guessed');
  ok(gates.permissionExpiryUnknown, 'expiry-unknown flag is set');
});

test('06. signer-only: session active, nothing else', () => {
  const gates = evaluateIdentityGates(identities1004(), {
    session: { active: true, walletAddress: OWNER_1004 },
    ownerAuthorization: null,
    delegateAuthorization: null,
    permission: null,
  }, NOW_1004);
  ok(gates.sessionActive, 'session active');
  notOk(gates.ownerAuthorized, 'signer-only is not owner-authorized');
  notOk(gates.delegateAuthorized, 'signer-only is not delegate-authorized');
  notOk(gates.paymentReady, 'signer-only is NEVER payment-ready');
  eq(gates.paymentReason, 'delegate_not_authorized', 'payment reason names the missing delegate grant');
});

test('07. owner grant without permission: owner/delegate authorized, no session, no payment', () => {
  // The owner grant is the delegate grant for 1004 (one account), so
  // the delegate gate is authorized too — but without a permission
  // there is still no payment readiness.
  const gates = evaluateIdentityGates(identities1004(), {
    session: null,
    ownerAuthorization: authRecord(OWNER_1004),
    delegateAuthorization: authRecord(DELEGATE_1004),
    permission: null,
  }, NOW_1004);
  notOk(gates.sessionActive, 'owner-only has no session');
  ok(gates.ownerAuthorized, 'owner grant counts for the owner');
  ok(gates.delegateAuthorized, 'the same grant counts for the delegate');
  notOk(gates.paymentReady, 'a grant alone is NEVER payment-ready without a permission');
});

test('08. delegate grant + permission, no session: payment ready without a session', () => {
  // The delegate grant is the owner grant for 1004 (one account).
  const gates = evaluateIdentityGates(identities1004(), {
    session: null,
    ownerAuthorization: authRecord(OWNER_1004),
    delegateAuthorization: authRecord(DELEGATE_1004),
    permission: livePermission1004(),
  }, NOW_1004);
  notOk(gates.sessionActive, 'a grant is NEVER session-active by itself');
  ok(gates.ownerAuthorized, 'the same grant authorizes the owner');
  ok(gates.delegateAuthorized, 'delegate grant counts for the delegate');
  ok(gates.paymentReady, 'payment-ready is evaluated against the delegate + permission');
});

test('09. a record for another account presented as the owner record authorizes nothing', () => {
  // The operator account (3o2g…, the 1500 owner) holds no 1004 grant:
  // its record must never authorize the 1004 owner.
  const gates = evaluateIdentityGates(identities1004(), {
    session: null,
    ownerAuthorization: authRecord(OWNER_1500),
    delegateAuthorization: authRecord(DELEGATE_1004),
    permission: livePermission1004(),
  }, NOW_1004);
  notOk(gates.ownerAuthorized, 'another account record does not authorize the owner');
  eq(gates.ownerReason, 'record_for_other_account', 'owner reason names the mismatch');
  ok(gates.delegateAuthorized, 'the delegate record still authorizes the delegate');
});

test('10. expired owner grant authorizes nothing; paused/revoked permission is never ready', () => {
  const expiredOwner = evaluateIdentityGates(identities1004(), {
    session: null,
    ownerAuthorization: { authorized: true, state: 'expired', expiresAt: NOW_1004 - 10, walletAddress: OWNER_1004 },
    delegateAuthorization: authRecord(DELEGATE_1004),
    permission: livePermission1004(),
  }, NOW_1004);
  notOk(expiredOwner.ownerAuthorized, 'expired owner grant authorizes nothing');
  ok(expiredOwner.ownerExpired, 'expired flag set');
  for (const [label, perm] of [
    ['paused', livePermission1004({ paused: true })],
    ['revoked', livePermission1004({ revoked: true })],
    ['disabled', livePermission1004({ enabled: false })],
  ] as Array<[string, Record<string, unknown>]>) {
    const g = evaluateIdentityGates(identities1004(), {
      session: { active: true, walletAddress: OWNER_1004 },
      ownerAuthorization: null,
      delegateAuthorization: authRecord(DELEGATE_1004),
      permission: perm,
    }, NOW_1004);
    notOk(g.paymentReady, `payment never ready when permission is ${label}`);
  }
  const wrongAccount = evaluateIdentityGates(identities1004(), {
    session: { active: true, walletAddress: OWNER_1004 },
    ownerAuthorization: null,
    delegateAuthorization: authRecord(DELEGATE_1004),
    permission: livePermission1004({ walletAddress: OWNER_1500 }),
  }, NOW_1004);
  notOk(wrongAccount.paymentReady, 'permission keyed to the operator account is never ready');
  eq(wrongAccount.paymentReason, 'permission_for_other_account', 'reason names the keying');
});

// ── C. Agent 1500 regression control ────────────────────────────────────

test('11. agent 1500 valid permission: session-active and payment-ready on one account', () => {
  const gates = evaluateIdentityGates(identities1500(), {
    session: { active: true, walletAddress: OWNER_1500 },
    ownerAuthorization: authRecord(OWNER_1500),
    delegateAuthorization: authRecord(OWNER_1500),
    permission: { enabled: true, paused: false, revoked: false, walletAddress: OWNER_1500, agentId: '1500', network: CAIP2, expiresAt: EXPIRED_EPOCH + 3600 },
  }, EXPIRED_EPOCH - 60);
  ok(gates.sessionActive, '1500 session active');
  ok(gates.ownerAuthorized, '1500 owner authorized (same account)');
  ok(gates.delegateAuthorized, '1500 delegate authorized (same account)');
  ok(gates.paymentReady, '1500 payment ready while the permission is valid');
  eq(gates.paymentReason, 'ready', 'ready with a reported future expiry');
});

test('12. agent 1500 expired-permission fixture is honestly expired, never ready', () => {
  const expiredPerm = { enabled: true, paused: false, revoked: false, walletAddress: OWNER_1500, agentId: '1500', network: CAIP2, expiresAt: EXPIRED_EPOCH };
  for (const at of [EXPIRED_EPOCH, EXPIRED_EPOCH + 60]) {
    const gates = evaluateIdentityGates(identities1500(), {
      session: { active: true, walletAddress: OWNER_1500 },
      ownerAuthorization: authRecord(OWNER_1500),
      delegateAuthorization: authRecord(OWNER_1500),
      permission: expiredPerm,
    }, at);
    notOk(gates.paymentReady, `1500 never payment-ready at ${at}`);
    ok(gates.permissionExpired, 'expired flag set');
    eq(gates.paymentReason, 'permission_expired', 'reason is expiry');
  }
  const before = evaluateIdentityGates(identities1500(), {
    session: { active: true, walletAddress: OWNER_1500 },
    ownerAuthorization: authRecord(OWNER_1500),
    delegateAuthorization: authRecord(OWNER_1500),
    permission: expiredPerm,
  }, EXPIRED_EPOCH - 1);
  ok(before.paymentReady, 'one second before expiry the permission is still ready');
});

test('13. permission without expiresAt never invents an expiry', () => {
  const gates = evaluateIdentityGates(identities1500(), {
    session: { active: true, walletAddress: OWNER_1500 },
    ownerAuthorization: authRecord(OWNER_1500),
    delegateAuthorization: authRecord(OWNER_1500),
    permission: { enabled: true, paused: false, revoked: false, walletAddress: OWNER_1500, agentId: '1500', network: CAIP2 },
  }, EXPIRED_EPOCH);
  ok(gates.paymentReady, 'ready on the fields the server does report');
  ok(gates.permissionExpiryUnknown, 'expiry flagged unknown instead of guessed');
  eq(gates.paymentReason, 'ready_expiry_unreported', 'reason says expiry is unreported');
});

// ── D. Account-switch rule ──────────────────────────────────────────────

test('14. switching between known 1004 identities keeps the session; unrelated clears it', () => {
  const id = identities1004();
  // Owner, signer, and delegate are one account for 1004, so every
  // known-identity switch is a same-account switch; the distinct-role
  // naming is covered below with a synthetic distinct-roles set.
  eq(classifyAccountSwitch(id, OWNER_1004, DELEGATE_1004).action, 'keep-session', 'signer -> delegate keeps');
  eq(classifyAccountSwitch(id, DELEGATE_1004, OWNER_1004).action, 'keep-session', 'delegate -> signer keeps');
  eq(classifyAccountSwitch(id, OWNER_1004, OWNER_1004).action, 'keep-session', 'same known account keeps');
  eq(classifyAccountSwitch(id, OWNER_1004, UNRELATED).action, 'clear-session', 'signer -> unrelated clears');
  eq(classifyAccountSwitch(id, DELEGATE_1004, UNRELATED).action, 'clear-session', 'delegate -> unrelated clears');
  eq(classifyAccountSwitch(id, OWNER_1004, SENDER_1004).action, 'clear-session', 'switch to the payment sender clears: the sender is not a browser identity');
  eq(classifyAccountSwitch(id, OWNER_1004, '').action, 'clear-session', 'empty account clears');
  const distinct = resolveAgentIdentities({
    tokenId: '1004', registryOwner: OWNER_1004, pairingSigner: OWNER_1004,
    configuredAuthorizer: OWNER_1500, paymentSender: SENDER_1004,
  });
  eq(classifyAccountSwitch(distinct, OWNER_1004, OWNER_1500).role, 'delegate', 'kept switch names the new role');
});

test('15. switching for 1500: same-account keeps, unrelated clears', () => {
  const id = identities1500();
  eq(classifyAccountSwitch(id, OWNER_1500, OWNER_1500).action, 'keep-session', '1500 same account keeps');
  eq(classifyAccountSwitch(id, OWNER_1500, UNRELATED).action, 'clear-session', '1500 unrelated clears');
  eq(classifyAccountSwitch(id, OWNER_1500, SENDER_1500).action, 'clear-session', '1500 sender clears');
  const unresolved = resolveAgentIdentities({});
  eq(classifyAccountSwitch(unresolved, OWNER_1004, DELEGATE_1004).action, 'clear-session', 'unresolved identities fall back to clearing');
});

// ── E. Wallet state machine ─────────────────────────────────────────────

type FakeProvider = {
  emit: (event: string, arg?: unknown) => void;
  on: (event: string, fn: (...args: unknown[]) => void) => void;
  removeListener: (event: string, fn: (...args: unknown[]) => void) => void;
  connect: () => Promise<string>;
  requestAccounts: () => Promise<string[]>;
  getMostRecentlySelectedAccount: () => Promise<string>;
  getSelectedChain: () => Promise<string>;
  signMessage: (account: string, message: string) => Promise<string>;
};

function fakeProvider(selected: string, accounts: string[]): FakeProvider {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  let current = selected;
  return {
    emit: (event: string, arg?: unknown) => {
      for (const fn of listeners.get(event) ?? []) fn(arg);
    },
    on: (event: string, fn: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    removeListener: (event: string, fn: (...args: unknown[]) => void) => {
      listeners.set(event, (listeners.get(event) ?? []).filter((f) => f !== fn));
    },
    connect: async () => current,
    requestAccounts: async () => [...accounts],
    getMostRecentlySelectedAccount: async () => current,
    getSelectedChain: async () => TESTNET_GENESIS,
    signMessage: async () => 'sig',
  };
}

function fakeFetch(sessionWallet: string, revokeLog: string[]) {
  const sessionId = 'a1'.repeat(16);
  return async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const path = String(url).split('?')[0];
    const method = init?.method ?? 'GET';
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (path === '/api/config') {
      return json({ ok: true, network: CAIP2, defaultAgentId: '1004', ownerPrimaryAccount: DELEGATE_1004 });
    }
    if (path === '/api/challenge' && method === 'POST') {
      return json({ ok: true, challengeId: 'c1'.repeat(16), message: 'challenge', network: CAIP2, expiresAt: 1796003600 });
    }
    if (path === '/api/verify' && method === 'POST') return json({ ok: true });
    if (path === '/api/pair' && method === 'POST') {
      return json({ ok: true, pairing: { id: 'p1'.repeat(16) }, session: { id: sessionId, secret: 's1'.repeat(32), expiresAt: 1796003600 } });
    }
    if (path === '/api/session' && method === 'GET') {
      return json({
        authenticated: true,
        session: {
          id: sessionId, walletAddress: sessionWallet, agentId: '1004', network: CAIP2,
          pairingId: 'p1'.repeat(16), status: 'active', createdAt: 1796000000, expiresAt: 1796003600, remainingSeconds: 3600,
        },
      });
    }
    if (path === '/api/session/revoke' && method === 'POST') {
      revokeLog.push('revoke');
      return json({ ok: true, revoked: true });
    }
    return json({ ok: false, error: 'not_found' }, 404);
  };
}

const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));

test('16. wallet: switch signer -> delegate keeps the session; switch to unrelated clears + revokes', async () => {
  const revokeLog: string[] = [];
  const provider = fakeProvider(OWNER_1004, [OWNER_1004, DELEGATE_1004]);
  const conn = createWalletConnection({
    fetchFn: fakeFetch(OWNER_1004, revokeLog) as never,
    detectProvider: async () => provider as never,
  });
  try {
    ok(await conn.connect(), 'connect + pair succeeds');
    eq(conn.getState(), 'session-active', 'session active');
    conn.setAgentIdentities(identities1004());
    provider.emit('accountChanged', DELEGATE_1004);
    await tick();
    eq(conn.getState(), 'session-active', 'switch to the delegate keeps session-active');
    eq(conn.getContext().wallet?.account, DELEGATE_1004, 'selected account is now the delegate');
    ok(conn.getContext().hasCredential, 'credential kept across a known-identity switch');
    eq(revokeLog.length, 0, 'no server revoke for a known-identity switch');
    ok(await conn.refreshSession(), 'session still validates after the switch (signer context, not selection)');
    provider.emit('accountChanged', UNRELATED);
    await tick();
    eq(conn.getState(), 'connected-unverified', 'switch to an unrelated account clears the session');
    notOk(conn.getContext().hasCredential, 'credential cleared');
    eq(conn.getContext().wallet?.account, UNRELATED, 'selected account is the new account');
    eq(revokeLog.length, 1, 'old session revoked server-side');
  } finally {
    conn.dispose();
  }
});

test('17. wallet: without resolved identities any account change clears the session', async () => {
  const revokeLog: string[] = [];
  const provider = fakeProvider(OWNER_1004, [OWNER_1004, DELEGATE_1004]);
  const conn = createWalletConnection({
    fetchFn: fakeFetch(OWNER_1004, revokeLog) as never,
    detectProvider: async () => provider as never,
  });
  try {
    ok(await conn.connect(), 'connect + pair succeeds');
    eq(conn.getState(), 'session-active', 'session active');
    provider.emit('accountChanged', DELEGATE_1004);
    await tick();
    eq(conn.getState(), 'connected-unverified', 'unresolved identities fall back to clearing');
    notOk(conn.getContext().hasCredential, 'credential cleared');
    eq(revokeLog.length, 1, 'old session revoked');
  } finally {
    conn.dispose();
  }
});

test('18. wallet: session validation binds to the signer, and setAgentIdentities is exposed in context', async () => {
  const revokeLog: string[] = [];
  const provider = fakeProvider(OWNER_1004, [OWNER_1004]);
  const conn = createWalletConnection({
    fetchFn: fakeFetch(OWNER_1004, revokeLog) as never,
    detectProvider: async () => provider as never,
  });
  try {
    ok(await conn.connect(), 'connect + pair succeeds');
    eq(conn.getContext().sessionAccount, OWNER_1004, 'sessionAccount records the signer');
    conn.setAgentIdentities(identities1004());
    eq(conn.getContext().identities?.owner, OWNER_1004.toLowerCase(), 'identities visible in context');
    eq(conn.getContext().identities?.delegate, DELEGATE_1004.toLowerCase(), 'delegate visible in context');
    ok(await conn.validateSession(), 'validation passes for the signer');
  } finally {
    conn.dispose();
  }
  void WalletErrors;
});

// ── F. Prototype page renderers ─────────────────────────────────────────

test('19. prototype role renderer labels all four roles; Copy carries the case-original address, display stays lowercase', () => {
  const out = pageRolesHtml(identityRoleRows(identities1004()));
  for (const label of ['Pairing signer', 'Registry owner', 'Provisioning authorizer (delegate / operator)', 'Payment sender (agent wallet)']) {
    ok(out.includes(label), 'role label present: ' + label);
  }
  // Display stays the canonical lowercase truncate, with the full
  // lowercase address on the title.
  ok(out.includes('4dwn8mia…evzg4d'), 'owner address truncates lowercase in the visible code');
  ok(out.includes('title="' + OWNER_1004.toLowerCase() + '"'), 'full lowercase address rides on the title');
  // Copy carries the case-original spelling from the verified source
  // (registry owner from /api/agent, delegate from /api/config,
  // signer from the session, sender from /api/wallets). The previous
  // pin copied the normalized lowercase value; the operator ordered
  // this change, so the pin moves with it.
  ok(out.includes('data-copy="' + OWNER_1004 + '"'), 'copy carries the case-original owner address');
  ok(out.includes('data-copy="' + SENDER_1004 + '"'), 'copy carries the case-original sender address');
  notOk(out.includes('data-copy="' + OWNER_1004.toLowerCase() + '"'), 'copy never carries the lowercased owner address');
  // The canonical value is still lowercase: comparison, signing and
  // gate evaluation keep reading the normalized form.
  const id = identities1004();
  eq(id.owner, OWNER_1004.toLowerCase(), 'canonical owner stays lowercase');
  eq(id.originals.owner, OWNER_1004, 'original owner keeps the source case');
  eq(id.originals.sender, SENDER_1004, 'original sender keeps the source case');
  const unresolved = pageRolesHtml(identityRoleRows(resolveAgentIdentities({})));
  eq((unresolved.match(/not resolved/g) || []).length, 4, 'four unresolved roles read "not resolved"');
});

test('20. prototype gate renderer splits the gates honestly per state', () => {
  const signerOnly = pageGatesHtml(evaluateIdentityGates(identities1004(), {
    session: { active: true, walletAddress: OWNER_1004 },
    ownerAuthorization: null, delegateAuthorization: null, permission: null,
  }, NOW_1004));
  ok(signerOnly.includes('SESSION ACTIVE'), 'signer-only shows session active');
  ok(signerOnly.includes('NOT AUTHORIZED'), 'signer-only shows not authorized');
  ok(signerOnly.includes('NOT PAYMENT READY'), 'signer-only never shows payment ready');
  notOk(signerOnly.includes('>PAYMENT READY<'), 'no payment-ready badge for signer-only');
  const grantNoSession = pageGatesHtml(evaluateIdentityGates(identities1004(), {
    session: null,
    ownerAuthorization: authRecord(OWNER_1004),
    delegateAuthorization: authRecord(DELEGATE_1004),
    permission: livePermission1004(),
  }, NOW_1004));
  ok(grantNoSession.includes('NO SESSION'), 'grant without session shows no session');
  ok(grantNoSession.includes('PAYMENT READY'), 'grant + permission shows payment ready');
  const expired1500 = pageGatesHtml(evaluateIdentityGates(identities1500(), {
    session: { active: true, walletAddress: OWNER_1500 },
    ownerAuthorization: authRecord(OWNER_1500),
    delegateAuthorization: authRecord(OWNER_1500),
    permission: { enabled: true, paused: false, revoked: false, walletAddress: OWNER_1500, agentId: '1500', network: CAIP2, expiresAt: EXPIRED_EPOCH },
  }, EXPIRED_EPOCH));
  ok(expired1500.includes('NOT PAYMENT READY'), 'expired 1500 permission shows not ready');
  ok(expired1500.includes('permission_expired'), 'expired reason shown');
});

test('21. prototype page wires the identity module and keeps the authorize control wording', () => {
  ok(html.includes("from './agent-identity.mjs'"), 'page imports the identity module');
  ok(html.includes('resolvePageIdentities'), 'page resolves identities from verified sources');
  ok(html.includes('setAgentIdentities'), 'page hands identities to the wallet state machine');
  ok(html.includes('id="identity-panel"'), 'identity panel markup present');
  ok(html.includes('id="identity-roles"'), 'roles container present');
  ok(html.includes('id="identity-gates"'), 'gates container present');
  // d1d3 keeps the "Authorize owner" wording: the owner grant flow was
  // proven live and relabeling the control is out of scope here, so the
  // control still names the owner and the no-session badge still reads
  // OWNER AUTHORIZED. The four roles and split gates above carry the
  // delegate distinction instead.
  ok(html.includes('Authorize owner (separate)'), 'authorize button keeps the owner wording');
  ok(html.includes('Revoke owner auth'), 'revoke button keeps the owner wording');
  notOk(html.includes('Authorize delegate (separate)'), 'no authorize control relabeled delegate');
  ok(html.includes('OWNER AUTHORIZED — NO SESSION'), 'no-session badge keeps the owner wording');
  // The renderers take addresses as inputs: no real account is baked in.
  const rolesSrc = extractFrom(html, 'identityRolesHtml');
  const gatesSrc = extractFrom(html, 'identityGatesHtml');
  for (const frag of ['4dWn', '3o2g', '32Vs', '4jaN']) {
    notOk(rolesSrc.includes(frag), 'role renderer carries no literal account: ' + frag);
    notOk(gatesSrc.includes(frag), 'gate renderer carries no literal account: ' + frag);
  }
});

// ── G. Pairing page parity ──────────────────────────────────────────────

test('22. pairing page copies match the module across the fixture matrix', () => {
  const cases: Array<{ id: ReturnType<typeof resolveAgentIdentities>; ev: Record<string, unknown>; now: number }> = [
    { id: identities1004(), ev: { session: { active: true, walletAddress: OWNER_1004 }, ownerAuthorization: { authorized: false, state: 'none', walletAddress: OWNER_1004 }, delegateAuthorization: authRecord(DELEGATE_1004), permission: livePermission1004() }, now: NOW_1004 },
    { id: identities1004(), ev: { session: { active: true, walletAddress: OWNER_1004 }, ownerAuthorization: null, delegateAuthorization: null, permission: null }, now: NOW_1004 },
    { id: identities1004(), ev: { session: null, ownerAuthorization: authRecord(OWNER_1004), delegateAuthorization: null, permission: null }, now: NOW_1004 },
    { id: identities1500(), ev: { session: { active: true, walletAddress: OWNER_1500 }, ownerAuthorization: authRecord(OWNER_1500), delegateAuthorization: authRecord(OWNER_1500), permission: { enabled: true, paused: false, revoked: false, walletAddress: OWNER_1500, agentId: '1500', network: CAIP2, expiresAt: EXPIRED_EPOCH } }, now: EXPIRED_EPOCH },
    { id: identities1500(), ev: { session: { active: true, walletAddress: OWNER_1500 }, ownerAuthorization: authRecord(OWNER_1500), delegateAuthorization: authRecord(OWNER_1500), permission: { enabled: true, paused: false, revoked: false, walletAddress: OWNER_1500, agentId: '1500', network: CAIP2, expiresAt: EXPIRED_EPOCH + 3600 } }, now: EXPIRED_EPOCH - 60 },
    { id: resolveAgentIdentities({}), ev: {}, now: NOW_1004 },
  ];
  for (const [i, c] of cases.entries()) {
    const fromModule = evaluateIdentityGates(c.id, c.ev as never, c.now);
    const fromPair = pairSession.callSync('evaluateIdentityGates', [c.id, c.ev, c.now]).value;
    eq(JSON.stringify(fromPair), JSON.stringify(fromModule), `pair gates match the module (case ${i})`);
    const rowsModule = identityRoleRows(c.id);
    const rowsPair = pairSession.callSync('identityRoleRows', [c.id]).value;
    eq(JSON.stringify(rowsPair), JSON.stringify(rowsModule), `pair role rows match the module (case ${i})`);
  }
  for (const [from, to] of [[OWNER_1004, DELEGATE_1004], [OWNER_1004, UNRELATED], [OWNER_1500, SENDER_1500]] as Array<[string, string]>) {
    const id = from === OWNER_1500 ? identities1500() : identities1004();
    const a = classifyAccountSwitch(id, from, to);
    const b = pairSession.callSync('classifyAccountSwitch', [id, from, to]).value as { action: string; reason: string; role: string | null };
    eq(JSON.stringify(b), JSON.stringify(a), `pair switch matches the module (${from.slice(0, 4)} -> ${to.slice(0, 4)})`);
  }
});

test('23. pairing page shows all four roles and switches accounts by known identity', () => {
  for (const label of ['Pairing signer', 'Registry owner', 'Provisioning authorizer (delegate / operator)', 'Payment sender (agent wallet)']) {
    ok(pairHtml.includes(label), 'pairing page role label present: ' + label);
  }
  for (const id of ['v-signer', 'v-regowner', 'v-delegate', 'v-sender', 'v-gate-session', 'v-gate-owner', 'v-gate-delegate', 'v-gate-payment']) {
    ok(pairHtml.includes(`id="${id}"`), 'pairing page gate/role element present: ' + id);
  }
  ok(pairHtml.includes("provider.on('accountChanged', onPairAccountChanged)"), 'pairing page listens for account changes');
  ok(pairHtml.includes('refreshIdentityPanel'), 'pairing page refreshes the identity panel');
  ok(pairHtml.includes('/.well-known/agent-card.json'), 'registry owner resolves from the served Agent Card');
  ok(pairHtml.includes('resolved per token from the registry record'), 'pairing page states the authorizer is the per-token registry owner');
});


// ── H. Registry owner source: GET /api/agent first, listing fallback ────
//
// The page resolves the registry owner primarily from GET /api/agent
// (registry.ownerAccount, accepted only when body.agentId names the
// token) and falls back to the live registry services listing. The
// listing is unavailable on staging (503), so the primary source is
// what keeps the owner gate authorized for 1004. Fixture data only —
// no chain, no broadcast.

// Stub sources live INSIDE the capability-free session: apiJsonTimeout
// answers /api/agent from __state.agent, fetchRegistryServices from
// __state.services; either may be an { __error: true } entry to throw.
const ownerPreamble = `
async function apiJsonTimeout(path) {
  const entry = __state.agent;
  if (entry !== undefined && entry !== null && entry.__error === true) throw new Error(entry.message || 'api_unreachable');
  if (!entry) throw new Error('api_unreachable');
  return entry;
}
async function fetchRegistryServices() {
  const entry = __state.services;
  if (entry !== undefined && entry !== null && entry.__error === true) throw new Error(entry.message || 'registry_http_503');
  if (!entry) throw new Error('registry_http_503');
  return entry;
}
`;
const ownerSession = new CapabilityFreeSession({
  sources: [ownerPreamble, 'async ' + extractFrom(html, 'fetchRegistryOwner')],
  exports: ['fetchRegistryOwner'],
  data: {},
  free: ['apiJsonTimeout', 'fetchRegistryServices'],
});
const resolveOwner = async (agent: unknown, services: unknown) => {
  ownerSession.setState({ agent, services });
  return (await ownerSession.callAsync('fetchRegistryOwner', ['1004'])).value as string | null;
};
const agentBody = (agentId: string, owner: string | null) => ({
  status: 200, body: { ok: true, agentId, registry: { ownerAccount: owner, status: 'Active' } },
});
const servicesFor = (owner: string) => [{ provider: { tokenId: 1004, ownerAccount: owner } }];
const failEntry = (message: string) => ({ __error: true, message });

test('24. registry owner comes from GET /api/agent when it names the token', async () => {
  eq(await resolveOwner(agentBody('1004', OWNER_1004), failEntry('registry_http_503')), OWNER_1004, 'primary source wins while the listing fails');
  eq(await resolveOwner(agentBody('1004', OWNER_1004), servicesFor(OWNER_1500)), OWNER_1004, 'primary source wins over a listing that names another owner');
});

test('25. /api/agent for another agent never resolves this token; the listing fallback is used', async () => {
  eq(await resolveOwner(agentBody('1500', OWNER_1500), servicesFor(OWNER_1004)), OWNER_1004, 'other-agent response falls back to the listing');
  eq(await resolveOwner(agentBody('1004', null), servicesFor(OWNER_1004)), OWNER_1004, 'empty primary owner falls back to the listing');
  eq(await resolveOwner({ status: 200, body: { ok: false, error: 'discovery_unavailable' } }, servicesFor(OWNER_1004)), OWNER_1004, 'failed primary falls back to the listing');
  eq(await resolveOwner(failEntry('api_unreachable'), servicesFor(OWNER_1004)), OWNER_1004, 'unreachable primary falls back to the listing');
});

test('26. both sources failing leaves the owner unresolved — never guessed', async () => {
  eq(await resolveOwner(failEntry('api_unreachable'), failEntry('registry_http_503')), null, 'both failing resolves nothing');
  eq(await resolveOwner({ status: 200, body: { ok: false, error: 'discovery_unavailable' } }, []), null, 'failed primary plus empty listing resolves nothing');
  eq(await resolveOwner(agentBody('1500', OWNER_1500), []), null, 'other-agent response plus empty listing resolves nothing');
});

test('27. owner resolved from /api/agent authorizes the owner gate for 1004', async () => {
  const owner = await resolveOwner(agentBody('1004', OWNER_1004), failEntry('registry_http_503'));
  const gates = evaluateIdentityGates(resolveAgentIdentities({
    tokenId: '1004', registryOwner: owner, pairingSigner: OWNER_1004,
    configuredAuthorizer: DELEGATE_1004, paymentSender: SENDER_1004,
  }), {
    session: null,
    ownerAuthorization: authRecord(OWNER_1004),
    delegateAuthorization: authRecord(DELEGATE_1004),
    permission: livePermission1004(),
  }, NOW_1004);
  ok(gates.ownerAuthorized, 'owner gate authorized on the /api/agent owner');
  ok(gates.paymentReady, 'payment ready on the delegate + permission');
  const unresolved = evaluateIdentityGates(resolveAgentIdentities({
    tokenId: '1004', registryOwner: null, pairingSigner: OWNER_1004,
    configuredAuthorizer: DELEGATE_1004, paymentSender: SENDER_1004,
  }), {
    session: null,
    ownerAuthorization: authRecord(OWNER_1004),
    delegateAuthorization: authRecord(DELEGATE_1004),
    permission: livePermission1004(),
  }, NOW_1004);
  notOk(unresolved.ownerAuthorized, 'unresolved owner authorizes nothing');
  eq(unresolved.ownerReason, 'identity_unresolved', 'unresolved owner reason is honest');
});

test('28. page wires the new source: resolvePageIdentities reads /api/agent first', () => {
  ok(html.includes("apiJsonTimeout('/api/agent?agentId='"), 'page fetches /api/agent for the explicit token');
  const resolver = extractFrom(html, 'resolvePageIdentities');
  ok(resolver.includes('fetchRegistryOwner(targetAgentId)'), 'page resolution calls the owner helper');
  notOk(resolver.includes('fetchRegistryServices'), 'page resolution no longer reads the listing directly');
  ok(html.includes('primarily\n    //     from GET /api/agent (registry.ownerAccount'), 'comment documents the primary source');
  const helper = extractFrom(html, 'fetchRegistryOwner');
  ok(helper.includes('String(body.agentId) === String(targetAgentId)'), 'helper accepts the response only for this token');
});

test('29. originals are trimmed case-original spellings, null when unresolved; the canonical values never change', () => {
  const id = resolveAgentIdentities({
    tokenId: '1004',
    registryOwner: '  ' + OWNER_1004 + '  ',
    pairingSigner: OWNER_1004,
    configuredAuthorizer: DELEGATE_1004,
    paymentSender: SENDER_1004,
  });
  eq(id.originals.owner, OWNER_1004, 'original owner is trimmed, case kept');
  eq(id.owner, OWNER_1004.toLowerCase(), 'canonical owner is still the lowercase form');
  const empty = resolveAgentIdentities({});
  eq(empty.originals.owner, null, 'unresolved owner has no original');
  eq(empty.originals.sender, null, 'unresolved sender has no original');
  const rows = identityRoleRows(empty);
  ok(rows.every((r) => r.copyAccount === null), 'unresolved rows carry a null copy value');
  const full = identityRoleRows(id);
  eq(full.find((r) => r.key === 'owner')?.copyAccount, OWNER_1004, 'owner row copies the case-original');
  eq(full.find((r) => r.key === 'sender')?.copyAccount, SENDER_1004, 'sender row copies the case-original');
  eq(full.find((r) => r.key === 'owner')?.account, OWNER_1004.toLowerCase(), 'owner row still displays the canonical form');
});

test('29. delegate-equals-owner sentence shows only when the resolved sources name one account', () => {
  const gates1004 = evaluateIdentityGates(identities1004(), {
    session: { active: true, walletAddress: OWNER_1004 },
    ownerAuthorization: authRecord(OWNER_1004),
    delegateAuthorization: authRecord(DELEGATE_1004),
    permission: livePermission1004(),
  }, NOW_1004);
  const same = pageGatesHtmlFor(gates1004, identities1004());
  ok(same.includes('Delegate and registry owner are the same account for Agent #1004.'), '1004 shows the same-account sentence under the delegate row');
  ok(same.indexOf('Delegate and registry owner are the same account') > same.indexOf('DELEGATE AUTHORIZATION:'), 'sentence sits below the delegate row');
  const split = pageGatesHtmlFor(gates1004, { ...identities1004(), ownerIsDelegate: false, tokenId: '1004' });
  notOk(split.includes('Delegate and registry owner are the same account'), 'no sentence when delegate differs from owner');
  const legacy = pageGatesHtml(gates1004);
  notOk(legacy.includes('Delegate and registry owner are the same account'), 'one-arg call stays silent (backward compatible)');
});

// ── runner ──────────────────────────────────────────────────────────────

let failed = 0;
let n = 0;
for (const [name, fn] of tests) {
  n++;
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}\n       ${String((e as Error)?.message ?? e).replace(/\n/g, '\n       ')}`);
  }
}
console.log(`\ndual-identity-dashboard: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
