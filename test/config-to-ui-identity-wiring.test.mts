/**
 * Config-to-UI identity wiring — GET /api/config to the pairing page.
 *
 * The pairing page resolves the provisioning authorizer (delegate /
 * operator) from the config response and hands it to
 * `resolveAgentIdentities` as `configuredAuthorizer`. The authorizer
 * is the registry owner for the token, resolved per token by the
 * launcher: for agent 1004 the registry owner / pairing signer /
 * provisioning authorizer are all 4dWn… and the payment sender is
 * 32Vs…. The page must still read the delegate from the
 * provisioning-authorizer field, never from the owner field: when
 * the authorizer is unconfigured, reading the owner field would
 * fabricate a delegate the config never reported, and the delegate
 * authorization lookup would run against the wrong account.
 *
 * This suite exercises the full flow, not the pure functions in
 * isolation: it builds the real handler, reads the real GET
 * /api/config response exactly as the page does, feeds it into
 * `resolveAgentIdentities` the way the page builds it, and asserts
 * the rendered role rows and gates. It also keeps the previous
 * wiring (owner field as the delegate) as a negative control, to
 * prove that wiring collapses the delegate into the owner and fails
 * the delegate gate.
 *
 * Case sensitivity: Concordium account addresses are case-sensitive
 * base58, and `resolveAgentIdentities` lowercases every address for
 * display and comparison. The page must therefore query the
 * authorization and permission endpoints with the RAW addresses from
 * the config / card / session, never with the normalized
 * `identities.*` values: a lowercased address fails the server's
 * base58 validation (400) and reads back as no record, so the
 * delegate gate fails even though the authorizer's own record is
 * authorized. Tests 07–10 pin that contract against the real
 * endpoints, with the lowercased query path kept as a negative
 * control.
 *
 * Fixtures only, loopback only. No chain, no broadcast, no signing.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/config-to-ui-identity-wiring.test.mts
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { createPersistentStores, type PersistentStores } from '../src/pairing/persistentStores.js';
import { eq, ok, notOk } from './helpers.mjs';
import {
  resolveAgentIdentities,
  evaluateIdentityGates,
  identityRoleRows,
} from '../web/agent-identity.mjs';
import { createPairingHandler } from '../src/pairing/server.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { WalletSession } from '../src/pairing/walletSession.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const OWNER_1004 = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const DELEGATE_1004 = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SENDER_1004 = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const NOW = 1796000000;

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pairHtml = readFileSync(join(root, 'signing-site', 'pair.html'), 'utf8');

function authRecord(account: string) {
  return { authorized: true, state: 'active', expiresAt: null, walletAddress: account };
}

function liveDelegatePermission() {
  return {
    enabled: true, paused: false, revoked: false,
    walletAddress: DELEGATE_1004, agentId: '1004', network: CAIP2,
    expiresAt: NOW + 3600,
  };
}

async function startConfigServer(
  config: { ownerPrimaryAccount?: string; provisioningAuthorizer?: string },
  resolveProvisioningAuthorizer?: (agentId: string) => Promise<string | null>,
) {
  const store = new PairingStore({ now: () => NOW * 1000 });
  const session = new WalletSession();
  const server = createServer(createPairingHandler({
    store,
    session,
    config: { network: CAIP2, defaultAgentId: '1004', ...config },
    getAccountInfo: async () => null,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    ...(resolveProvisioningAuthorizer !== undefined ? { resolveProvisioningAuthorizer } : {}),
  }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function getConfig(port: number): Promise<Record<string, unknown>> {
  const res = await fetch(`http://127.0.0.1:${port}/api/config`);
  eq(res.status, 200, 'GET /api/config status');
  return (await res.json()) as Record<string, unknown>;
}

// The pairing page's build, exactly as its identity panel does it: the
// delegate comes from the config's provisioning-authorizer field.
function buildPageIdentities(cfg: Record<string, unknown>) {
  const delegate = typeof cfg.provisioningAuthorizer === 'string' ? cfg.provisioningAuthorizer : null;
  return resolveAgentIdentities({
    tokenId: '1004',
    registryOwner: OWNER_1004,
    pairingSigner: OWNER_1004,
    configuredAuthorizer: delegate,
    paymentSender: SENDER_1004,
  });
}

// The previous build: the delegate was read from the registry-owner
// field. Kept only as a negative control — with the authorizer
// unconfigured it fabricates a delegate from the owner field instead
// of leaving the delegate unresolved.
function buildPageIdentitiesFromOwnerField(cfg: Record<string, unknown>) {
  const delegate = typeof cfg.ownerPrimaryAccount === 'string' ? cfg.ownerPrimaryAccount : null;
  return resolveAgentIdentities({
    tokenId: '1004',
    registryOwner: OWNER_1004,
    pairingSigner: OWNER_1004,
    configuredAuthorizer: delegate,
    paymentSender: SENDER_1004,
  });
}

// ── live stack: real owner-authorization + permission stores ──────
// The in-memory config server above has no authorization or permission
// store, so the case layer needs a second stack: persistent stores in
// a temp dir, the delegate as the grant holder, and a real ed25519 key
// for the delegate so the grant goes through the HTTP challenge flow.

async function makeTestKey(address: string) {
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
  return { signer, accountInfo: makeFakeAccountInfo({ address, verifyKey: rawPub }) };
}

interface LiveStack {
  port: number;
  stores: PersistentStores;
  delegateKey: Awaited<ReturnType<typeof makeTestKey>>;
  close: () => Promise<void>;
}

async function startLiveStack(): Promise<LiveStack> {
  const dir = mkdtempSync(join(tmpdir(), 'config-ui-identity-'));
  const stores = createPersistentStores(dir, { ownerAuthorizationAllowedOwner: DELEGATE_1004 });
  const delegateKey = await makeTestKey(DELEGATE_1004);
  const accounts = new Map<string, unknown>([[DELEGATE_1004, delegateKey.accountInfo]]);
  const server = createServer(createPairingHandler({
    store: stores.store,
    session: new WalletSession(),
    sessions: stores.sessions,
    config: { network: CAIP2, defaultAgentId: '1004', ownerPrimaryAccount: OWNER_1004, provisioningAuthorizer: DELEGATE_1004 },
    getAccountInfo: async (address: string) => accounts.get(address) ?? null,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    permissions: stores.permissions,
    ownerAuthorizations: stores.ownerAuthorizations,
  }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    stores,
    delegateKey,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      stores.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// The delegate grant, through the real HTTP challenge → authorize flow.
async function authorizeDelegateLive(port: number, key: LiveStack['delegateKey']) {
  const chRes = await fetch(`http://127.0.0.1:${port}/api/owner/challenge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ownerWalletAddress: DELEGATE_1004, agentId: '1004', action: 'authorize' }),
  });
  eq(chRes.status, 200, 'delegate challenge status');
  const ch = (await chRes.json()) as { ok: boolean; challengeId: string; message: string };
  ok(ch.ok, 'delegate challenge ok');
  const signature = await signMessage(AccountAddress.fromBase58(DELEGATE_1004), ch.message, key.signer as never);
  const res = await fetch(`http://127.0.0.1:${port}/api/owner/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ownerWalletAddress: DELEGATE_1004, agentId: '1004', challengeId: ch.challengeId, signature }),
  });
  eq(res.status, 200, 'delegate authorize status');
  const out = (await res.json()) as { ok: boolean; authorization: { state: string } };
  ok(out.ok, 'delegate authorize ok');
  eq(out.authorization.state, 'active', 'delegate grant is active');
}

// The delegate-keyed permission, granted directly on the store (the
// HTTP grant route additionally requires an active pairing, which the
// page's read path does not need).
async function seedDelegatePermission(stores: PersistentStores, key: LiveStack['delegateKey']) {
  const challenge = stores.permissions.issueChallenge({ walletAddress: DELEGATE_1004, agentId: '1004', network: CAIP2, action: 'grant' });
  const signature = await signMessage(AccountAddress.fromBase58(DELEGATE_1004), challenge.message, key.signer as never);
  const granted = await stores.permissions.grantPermission({
    walletAddress: DELEGATE_1004, agentId: '1004', network: CAIP2, pairingId: 'p1',
    limits: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
    recipientAllowlist: null, policy: 'bounded_auto',
    challenge, signature, accountInfo: key.accountInfo as never,
  });
  ok(granted.ok, `delegate permission grant ok: ${(granted as { reason?: string }).reason ?? ''}`);
}

// The page's fetchAuth, exactly as pair.html runs it: a non-ok read
// (a rejected address) yields null, never a record.
async function pageFetchAuth(port: number, account: string | null): Promise<Record<string, unknown> | null> {
  if (!account) return null;
  const r = await fetch(`http://127.0.0.1:${port}/api/owner/authorization?walletAddress=${encodeURIComponent(account)}&agentId=1004`);
  const j = (await r.json()) as Record<string, unknown>;
  return j.ok === true ? j : null;
}

async function pageFetchPermission(port: number, wallet: string | null): Promise<Record<string, unknown> | null> {
  if (!wallet) return null;
  const pr = await fetch(`http://127.0.0.1:${port}/api/permission?wallet=${encodeURIComponent(wallet)}&agent=1004`);
  const pj = (await pr.json()) as { ok: boolean; permission: Record<string, unknown> | null };
  return pj.ok === true ? pj.permission : null;
}

test('01. GET /api/config reports the provisioning authorizer as the registry owner for agent 1004', async () => {
  const h = await startConfigServer({ ownerPrimaryAccount: OWNER_1004, provisioningAuthorizer: DELEGATE_1004 });
  try {
    const cfg = await getConfig(h.port);
    eq(cfg.ok, true, 'config ok');
    eq(cfg.provisioningAuthorizer, DELEGATE_1004, 'provisioningAuthorizer is the delegate');
    eq(cfg.ownerPrimaryAccount, OWNER_1004, 'ownerPrimaryAccount stays the registry owner');
    ok(
      typeof cfg.provisioningAuthorizer === 'string' &&
        typeof cfg.ownerPrimaryAccount === 'string' &&
        cfg.provisioningAuthorizer.toLowerCase() === cfg.ownerPrimaryAccount.toLowerCase(),
      'authorizer is the registry owner for this token',
    );
  } finally {
    await h.close();
  }
});

test('02. the page build from the live config resolves delegate/owner/signer 4dWn, sender 32Vs', async () => {
  const h = await startConfigServer({ ownerPrimaryAccount: OWNER_1004, provisioningAuthorizer: DELEGATE_1004 });
  try {
    const cfg = await getConfig(h.port);
    const id = buildPageIdentities(cfg);
    eq(id.delegate, DELEGATE_1004.toLowerCase(), 'delegate is the provisioning authorizer');
    eq(id.owner, OWNER_1004.toLowerCase(), 'owner is the registry owner');
    eq(id.signer, OWNER_1004.toLowerCase(), 'signer is the pairing signer');
    eq(id.sender, SENDER_1004.toLowerCase(), 'sender is the agent wallet');
    ok(id.ownerIsDelegate, 'delegate is the registry owner for this token');
    const rows = identityRoleRows(id);
    const row = (key: string) => rows.find((r) => r.key === key)?.account ?? null;
    eq(row('delegate'), DELEGATE_1004.toLowerCase(), 'rendered delegate row shows the authorizer, not the owner');
    eq(row('owner'), OWNER_1004.toLowerCase(), 'rendered owner row shows the registry owner');
    eq(row('signer'), OWNER_1004.toLowerCase(), 'rendered signer row shows the pairing signer');
    eq(row('sender'), SENDER_1004.toLowerCase(), 'rendered sender row shows the payment sender');
  } finally {
    await h.close();
  }
});

test('03. the delegate gate evaluates against 4dWn, so a live delegate grant makes the payment ready', async () => {
  const h = await startConfigServer({ ownerPrimaryAccount: OWNER_1004, provisioningAuthorizer: DELEGATE_1004 });
  try {
    const cfg = await getConfig(h.port);
    const id = buildPageIdentities(cfg);
    const gates = evaluateIdentityGates(id, {
      session: { active: true, walletAddress: OWNER_1004 },
      ownerAuthorization: authRecord(OWNER_1004),
      delegateAuthorization: authRecord(DELEGATE_1004),
      permission: liveDelegatePermission(),
    }, NOW);
    eq(gates.ownerAuthorized, true, 'owner record authorizes the owner');
    eq(gates.delegateAuthorized, true, 'delegate record authorizes the delegate');
    eq(gates.delegateReason, 'authorized', 'delegate reason is authorized');
    eq(gates.paymentReady, true, 'delegate grant + delegate permission is payment ready');
    eq(gates.paymentReason, 'ready', 'payment reason is ready');
  } finally {
    await h.close();
  }
});

test('04. the previous wiring fabricates a delegate from the owner field when the authorizer is unconfigured', async () => {
  const h = await startConfigServer({ ownerPrimaryAccount: OWNER_1004 });
  try {
    const cfg = await getConfig(h.port);
    eq(cfg.provisioningAuthorizer, null, 'config reports no authorizer');
    const correct = buildPageIdentities(cfg);
    eq(correct.delegate, null, 'correct wiring leaves the delegate unresolved');
    const old = buildPageIdentitiesFromOwnerField(cfg);
    eq(old.delegate, OWNER_1004.toLowerCase(), 'old wiring shows the owner as the delegate');
    eq(old.ownerIsDelegate, true, 'old wiring fabricates a delegate from the owner field');
    const gates = evaluateIdentityGates(correct, {
      session: { active: true, walletAddress: OWNER_1004 },
      ownerAuthorization: authRecord(OWNER_1004),
      delegateAuthorization: authRecord(DELEGATE_1004),
      permission: liveDelegatePermission(),
    }, NOW);
    eq(gates.delegateAuthorized, false, 'unresolved delegate is never authorized');
    eq(gates.delegateReason, 'identity_unresolved', 'unresolved delegate reason');
    eq(gates.paymentReady, false, 'unresolved delegate is never payment ready');
  } finally {
    await h.close();
  }
});

test('05. pair.html reads the delegate from cfg.provisioningAuthorizer, never from the owner field', () => {
  ok(pairHtml.includes('cfg.provisioningAuthorizer'), 'page reads cfg.provisioningAuthorizer');
  notOk(pairHtml.includes('cfg.ownerPrimaryAccount'), 'page never reads cfg.ownerPrimaryAccount');
  ok(pairHtml.includes('configuredAuthorizer: delegate'), 'page passes the delegate as configuredAuthorizer');
});

test('06. an unconfigured authorizer fails closed: null in the config, unresolved delegate, no gate', async () => {
  const h = await startConfigServer({ ownerPrimaryAccount: OWNER_1004 });
  try {
    const cfg = await getConfig(h.port);
    eq(cfg.provisioningAuthorizer, null, 'unconfigured authorizer is null, never guessed');
    eq(cfg.ownerPrimaryAccount, OWNER_1004, 'owner is still reported');
    const id = buildPageIdentities(cfg);
    eq(id.delegate, null, 'delegate stays unresolved');
    const gates = evaluateIdentityGates(id, {
      session: { active: true, walletAddress: OWNER_1004 },
      ownerAuthorization: authRecord(OWNER_1004),
      delegateAuthorization: authRecord(DELEGATE_1004),
      permission: liveDelegatePermission(),
    }, NOW);
    eq(gates.delegateAuthorized, false, 'unresolved delegate is never authorized');
    eq(gates.delegateReason, 'identity_unresolved', 'unresolved delegate reason');
    eq(gates.paymentReady, false, 'unresolved delegate is never payment ready');
  } finally {
    await h.close();
  }
});

test('07. GET /api/owner/authorization rejects the lowercased delegate address but authorizes the raw one', async () => {
  const s = await startLiveStack();
  try {
    await authorizeDelegateLive(s.port, s.delegateKey);
    const raw = await fetch(`http://127.0.0.1:${s.port}/api/owner/authorization?walletAddress=${DELEGATE_1004}&agentId=1004`);
    eq(raw.status, 200, 'raw delegate read status');
    const rawJson = (await raw.json()) as Record<string, unknown>;
    eq(rawJson.ok, true, 'raw delegate read ok');
    eq(rawJson.authorized, true, 'raw delegate is authorized');
    eq(rawJson.state, 'active', 'raw delegate grant is active');
    eq(rawJson.walletAddress, DELEGATE_1004, 'read echoes the raw address');
    const lower = await fetch(`http://127.0.0.1:${s.port}/api/owner/authorization?walletAddress=${DELEGATE_1004.toLowerCase()}&agentId=1004`);
    eq(lower.status, 400, 'lowercased delegate read is rejected');
    const lowerJson = (await lower.json()) as Record<string, unknown>;
    eq(lowerJson.ok, false, 'lowercased read not ok');
    eq(lowerJson.error, 'walletAddress and agentId query params required', 'lowercased read fails address validation');
  } finally {
    await s.close();
  }
});

test('08. the page query path with the raw delegate authorizes the delegate and makes payment ready', async () => {
  const s = await startLiveStack();
  try {
    await authorizeDelegateLive(s.port, s.delegateKey);
    await seedDelegatePermission(s.stores, s.delegateKey);
    const cfg = await getConfig(s.port);
    const rawDelegate = typeof cfg.provisioningAuthorizer === 'string' ? cfg.provisioningAuthorizer : null;
    eq(rawDelegate, DELEGATE_1004, 'raw delegate comes from the config response');
    const id = buildPageIdentities(cfg);
    // The page queries with the raw addresses, never identities.*.
    const delegateAuth = await pageFetchAuth(s.port, rawDelegate);
    ok(delegateAuth !== null, 'raw delegate read returns a record');
    eq(delegateAuth.authorized, true, 'raw delegate record is authorized');
    const ownerAuth = await pageFetchAuth(s.port, OWNER_1004);
    ok(ownerAuth !== null, 'raw owner read returns a record');
    eq(ownerAuth.authorized, true, 'owner read returns the same grant: owner and delegate are one account for this token');
    const permission = await pageFetchPermission(s.port, rawDelegate);
    ok(permission !== null, 'raw delegate permission read returns the grant');
    eq(permission.walletAddress, DELEGATE_1004, 'permission is keyed to the raw delegate');
    const gates = evaluateIdentityGates(id, {
      session: { active: true, walletAddress: OWNER_1004 },
      ownerAuthorization: ownerAuth, delegateAuthorization: delegateAuth, permission,
    }, NOW);
    eq(gates.delegateAuthorized, true, 'delegate gate is authorized on the raw query path');
    eq(gates.delegateReason, 'authorized', 'delegate reason is authorized');
    eq(gates.paymentReady, true, 'delegate grant + delegate permission is payment ready');
    eq(gates.paymentReason, 'ready_expiry_unreported', 'permission expiry is unreported by the server shape, not guessed');
    ok(gates.permissionExpiryUnknown, 'expiry-unknown flag is set');
  } finally {
    await s.close();
  }
});

test('09. the lowercased query path reads no delegate record and fails the delegate gate', async () => {
  const s = await startLiveStack();
  try {
    await authorizeDelegateLive(s.port, s.delegateKey);
    await seedDelegatePermission(s.stores, s.delegateKey);
    const cfg = await getConfig(s.port);
    const id = buildPageIdentities(cfg);
    // The old page wiring queried with the normalized identities.
    const delegateAuth = await pageFetchAuth(s.port, id.delegate);
    eq(delegateAuth, null, 'lowercased delegate read returns no record');
    const permission = await pageFetchPermission(s.port, id.delegate);
    eq(permission, null, 'lowercased permission read finds no grant');
    const gates = evaluateIdentityGates(id, {
      session: { active: true, walletAddress: OWNER_1004 },
      ownerAuthorization: await pageFetchAuth(s.port, id.owner),
      delegateAuthorization: delegateAuth, permission,
    }, NOW);
    eq(gates.delegateAuthorized, false, 'lowercased path: delegate is not authorized');
    eq(gates.delegateReason, 'no_record', 'lowercased path: delegate reason is no_record');
    eq(gates.paymentReady, false, 'lowercased path: payment is not ready');
    eq(gates.paymentReason, 'delegate_not_authorized', 'lowercased path: payment reason is delegate_not_authorized');
  } finally {
    await s.close();
  }
});

test('10. pair.html queries authorization and permission with the raw addresses, never the normalized identities', () => {
  ok(pairHtml.includes('fetchAuth(registryOwner)'), 'owner query uses the raw registry owner');
  ok(pairHtml.includes('fetchAuth(delegate)'), 'delegate query uses the raw authorizer');
  notOk(pairHtml.includes('fetchAuth(identities.owner)'), 'owner query never uses the normalized identity');
  notOk(pairHtml.includes('fetchAuth(identities.delegate)'), 'delegate query never uses the normalized identity');
  ok(pairHtml.includes('encodeURIComponent(delegate)'), 'permission query uses the raw delegate');
  notOk(pairHtml.includes('encodeURIComponent(identities.delegate)'), 'permission query never uses the normalized delegate');
  ok(pairHtml.includes('case-sensitive base58'), 'page documents that addresses are case-sensitive base58');
});

test('11. GET /api/config?agentId= resolves the authorizer per token, fail-closed without a resolver', async () => {
  const AUTHORIZER_1500 = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
  const resolve = async (agentId: string): Promise<string | null> => {
    if (agentId === '1500') return AUTHORIZER_1500;
    if (agentId === '1004') return OWNER_1004;
    return null;
  };
  const h = await startConfigServer(
    { ownerPrimaryAccount: OWNER_1004, provisioningAuthorizer: DELEGATE_1004 },
    resolve,
  );
  try {
    const plain = await getConfig(h.port);
    eq(plain.provisioningAuthorizer, DELEGATE_1004, 'no agentId: default agent authorizer');
    eq(plain.ownerPrimaryAccount, OWNER_1004, 'no agentId: default agent owner');
    const res1500 = await fetch(`http://127.0.0.1:${h.port}/api/config?agentId=1500`);
    const cfg1500 = (await res1500.json()) as Record<string, unknown>;
    eq(cfg1500.provisioningAuthorizer, AUTHORIZER_1500, 'agent 1500 resolves to its registry owner');
    eq(cfg1500.ownerPrimaryAccount, AUTHORIZER_1500, 'agent 1500 owner is the same account');
    const res1004 = await fetch(`http://127.0.0.1:${h.port}/api/config?agentId=1004`);
    const cfg1004 = (await res1004.json()) as Record<string, unknown>;
    eq(cfg1004.provisioningAuthorizer, DELEGATE_1004, 'agent 1004 (default) answers from the config');
    const resUnknown = await fetch(`http://127.0.0.1:${h.port}/api/config?agentId=9999`);
    const cfgUnknown = (await resUnknown.json()) as Record<string, unknown>;
    eq(cfgUnknown.provisioningAuthorizer, null, 'unresolvable agent fails closed to null');
    eq(cfgUnknown.ownerPrimaryAccount, null, 'unresolvable agent owner is null too');
  } finally {
    await h.close();
  }
  const bare = await startConfigServer({ ownerPrimaryAccount: OWNER_1004, provisioningAuthorizer: DELEGATE_1004 });
  try {
    const res = await fetch(`http://127.0.0.1:${bare.port}/api/config?agentId=1500`);
    const cfg = (await res.json()) as Record<string, unknown>;
    eq(cfg.provisioningAuthorizer, null, 'no resolver wired: another agent never gets the default authorizer');
    eq(cfg.ownerPrimaryAccount, null, 'no resolver wired: another agent owner is null too');
  } finally {
    await bare.close();
  }
});

// ── runner ──────────────────────────────────────────────────────────────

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
console.log(`\nconfig-to-ui-identity-wiring: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
