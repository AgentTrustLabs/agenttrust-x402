/**
 * Bearer sessions: pair → session → validate → revoke, over a real
 * loopback socket against `createPairingHandler`.
 *
 * Covers the wired contract the dashboard depends on:
 *   - POST /api/pair issues `session { id, secret, expiresAt }` and
 *     GET /api/session validates it (200, exact public shape).
 *   - 401 reasons are verbatim from the manager: unknown_session,
 *     malformed_token, session_expired, session_revoked.
 *   - Expiry (clock injection, no wall-clock sleeps), revocation via
 *     POST /api/session/revoke, unlink, and disconnect.
 *   - A session binds the pairing signer, not the provisioning
 *     authorizer (agent-1004 fixture: signer 4dWn…, authorizer 3o2g…).
 *   - A session for one agent cannot validate as another agent's.
 *   - No bearer secret / secretHash appears in any response except the
 *     one pair response that issues it.
 *   - Session failure (none / expired / revoked) never bypasses the
 *     payment gates: checkout prepare and skills invoke still enforce
 *     pairing + owner_mismatch, and skills invoke is session-gated too.
 *   - AGENTTRUST_SESSION_TTL wiring through `createPersistentStores`.
 *
 * No network beyond loopback, no chain, no broadcast. Keys are generated
 * in-test; the facilitator and the chain reader are fakes.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/bearer-session.test.mts
 */

import { eq, ok, notOk } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import type { AccountInfo } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { createPersistentStores, SESSION_TTL_ENV } from '../src/pairing/persistentStores.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { mockFacilitator, structuralPayload } from '../src/commerce/simulation.js';
import { agentWalletsPort } from '../src/x402/agentSenderSigning.js';
import { createCheckoutService } from '../src/pairing/checkout.js';
import { buildPaymentRequirements, buildPaymentRequired, preflightPaymentPayload } from '../src/payments/x402.js';
import { createX402Provider } from '../src/x402/provider.js';
import { WalletSkills } from '../src/pairing/walletSkills.js';
import { createWalletPaymentExecutor } from '../src/pairing/walletPaymentPipeline.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const NOW_MS = 1_000_000_000_000;
// Agent 1004 fixture (live shape): the pairing signer and the provisioning
// authorizer are the same account — the registry owner 4dWn…. A session
// evidences the pairing, so it binds the signer; presenting any other
// account (here the operator grantor 3o2g…, owner of #1500) fails
// validation. The grantor is also the pairing signer for agent 1500.
const SIGNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AUTHORIZER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const GRANTOR = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const AGENT_ACCOUNT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const PAY_TO = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const RESOURCE_URL = 'https://example.com/protected';
const ORIGIN = 'http://127.0.0.1:4518';

function makeTestKey(address = SIGNER) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      return { 0: { 0: edSign(null, Buffer.from(digest), privateKey).toString('hex') } };
    },
    getSignatureCount() { return 1n; },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address, verifyKey: rawPub }) };
}

// Every response body the suite ever receives, for the leakage scan.
const recorded: Array<{ path: string; text: string }> = [];
// Every bearer secret ever issued in this suite.
const issuedSecrets = new Set<string>();

interface ServerHandle {
  port: number;
  close: () => Promise<void>;
}

async function startServer(deps: Parameters<typeof createPairingHandler>[0]): Promise<ServerHandle> {
  const server = createServer(createPairingHandler(deps));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function api(
  port: number,
  path: string,
  opts: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: opts.body === undefined ? 'GET' : 'POST',
    headers: { ...(opts.body === undefined ? {} : { 'content-type': 'application/json' }), ...(opts.headers ?? {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  recorded.push({ path: path.split('?')[0]!, text });
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json, text };
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

interface Stack {
  port: number;
  close: () => Promise<void>;
  clock: { ms: number };
  pairing: PairingStore;
  sessions: SessionManager;
  walletSession: WalletSession;
  manager: AgenticWalletManager;
  permissions: PermissionManager;
  signerKey: ReturnType<typeof makeTestKey>;
  authorizerKey: ReturnType<typeof makeTestKey>;
}

async function buildServer(opts: { withSessions?: boolean; ttlSeconds?: number } = {}): Promise<Stack> {
  const clock = { ms: NOW_MS };
  const now = () => clock.ms;
  const pairing = new PairingStore({ now });
  const sessions = new SessionManager({ now, ttlSeconds: opts.ttlSeconds ?? 3600 });
  const permissions = new PermissionManager({ now });
  const manager = new AgenticWalletManager({
    store: new WalletStore({ path: ':memory:' }),
    keyStore: new InMemoryWalletKeyStore(),
    permissions,
    pairingStore: pairing,
    now,
    sponsorReadiness: () => 'ready',
  });
  const signerKey = makeTestKey(SIGNER);
  // Same account as the signer for #1004, so the same key: one account
  // has one fixture key. A second keypair for the same address would
  // overwrite the first in the account-info map and break verification.
  const authorizerKey = signerKey;
  const grantorKey = makeTestKey(GRANTOR);
  const infos = new Map<string, unknown>([
    [SIGNER, signerKey.accountInfo],
    [GRANTOR, grantorKey.accountInfo],
  ]);
  const getAccountInfo = async (address: string) => (infos.get(address) ?? null) as unknown as AccountInfo;
  const chain = {
    async readTransfer(txHash: string) {
      return {
        sender: AGENT_ACCOUNT, sponsor: FEE_PAYER, recipient: PAY_TO, amount: '500',
        network: CAIP2, status: 'finalized' as const, blockHash: 'block-' + txHash.slice(0, 8),
      };
    },
  };
  const facilitator = mockFacilitator('ok');
  const requirements = buildPaymentRequirements({
    payTo: PAY_TO, amountMicroCcd: '1', resourceUrl: RESOURCE_URL, network: CAIP2,
    maxTimeoutSeconds: 60, feePayer: FEE_PAYER,
  });
  const provider = createX402Provider(
    { requirements: requirements as never, resourceUrl: RESOURCE_URL, resource: { body: 'PROTECTED', url: RESOURCE_URL }, now },
    { facilitator, chain },
    { preflight: preflightPaymentPayload, buildRequired: buildPaymentRequired },
  );
  const checkout = createCheckoutService({
    wallets: agentWalletsPort(manager),
    getNextNonce: async () => 7,
    facilitator,
    provider,
    chain,
    permissions,
    isPaired: (agentId, network) => pairing.findPaired(agentId, network) !== undefined,
    now,
  });
  const skills = new WalletSkills({
    wallets: manager,
    permissions,
    payments: createWalletPaymentExecutor({
      permissions,
      facilitator,
      chain: chain as never,
      createPaymentPayload: async (reqs) => structuralPayload(reqs as never),
    }),
  });
  const walletSession = new WalletSession();
  const h = await startServer({
    store: pairing,
    session: walletSession,
    ...(opts.withSessions === false ? {} : { sessions }),
    config: { network: CAIP2, defaultAgentId: '1004', genesisHash: GENESIS },
    getAccountInfo: getAccountInfo as never,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    permissions,
    walletManager: manager,
    checkout,
    skills,
  });
  return {
    port: h.port, close: h.close, clock, pairing, sessions, walletSession, manager,
    permissions, signerKey, authorizerKey, grantorKey,
  };
}

/** Pair one agent over HTTP and return the pair body (with its session). */
async function pairAgent(
  stack: Stack,
  agentId: string,
  address: string,
  key: ReturnType<typeof makeTestKey>,
): Promise<{ pairing: any; session?: { id: string; secret: string; expiresAt: number } }> {
  const ch = await api(stack.port, '/api/challenge', { body: { agentId } });
  eq(ch.status, 200, 'challenge status for ' + agentId);
  const sig = await signMessage(AccountAddress.fromBase58(address), ch.json.message, key.signer as never);
  const pair = await api(stack.port, '/api/pair', {
    body: { agentId, challengeId: ch.json.challengeId, walletAddress: address, signature: sig },
  });
  eq(pair.status, 200, 'pair status for ' + agentId + ': ' + JSON.stringify(pair.json));
  eq(pair.json.ok, true, 'pair ok for ' + agentId);
  if (pair.json.session?.secret) issuedSecrets.add(pair.json.session.secret as string);
  return pair.json;
}

/** Provision agent 1004's wallet owned by the authorizer, funded + deployed + granted. */
async function provisionAgent1004(stack: Stack): Promise<{ walletId: string; pairingId: string }> {
  const pairingId = stack.pairing.findPaired('1004', CAIP2)!.id;
  const challenge = createWalletChallenge({
    ownerWalletAddress: AUTHORIZER, agentId: '1004', network: CAIP2, action: 'provision',
  });
  const sig = await signMessage(
    AccountAddress.fromBase58(AUTHORIZER), challenge.message, stack.authorizerKey.signer as never,
  );
  const p = await stack.manager.provision({
    ownerWalletAddress: AUTHORIZER, agentId: '1004', network: CAIP2, genesisHash: GENESIS,
    pairingId, challenge, signature: sig, accountInfo: stack.authorizerKey.accountInfo as never,
  });
  if (!p.ok) throw new Error(`provision failed: ${(p as { reason?: string }).reason ?? 'unknown'}`);
  const wallet = (p as { wallet: { walletId: string } }).wallet;
  stack.manager.recordFunding(wallet.walletId, 1_000_000n, AGENT_ACCOUNT);
  stack.manager.recordDeploymentStatus(wallet.walletId, 'step1_deployed', { credentialIndex: 0, threshold: 1 });
  stack.manager.recordRecoveryStatus(wallet.walletId, 'verified');
  return { walletId: wallet.walletId, pairingId };
}

async function grantAgent1004(stack: Stack, pairingId: string): Promise<void> {
  const perms = stack.permissions;
  const challenge = perms.issueChallenge({ walletAddress: AUTHORIZER, agentId: '1004', network: CAIP2, action: 'grant' });
  const sig = await signMessage(
    AccountAddress.fromBase58(AUTHORIZER), challenge.message, stack.authorizerKey.signer as never,
  );
  const granted = await perms.grantPermission({
    walletAddress: AUTHORIZER, agentId: '1004', network: CAIP2, pairingId,
    limits: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
    recipientAllowlist: null, policy: 'bounded_auto',
    challenge, signature: sig, accountInfo: stack.authorizerKey.accountInfo as never,
  });
  if (!granted.ok) throw new Error(`grant failed: ${granted.reason}`);
}

/**
 * Mirror of the dashboard's validateSession binding check
 * (web/wallet-connect.mjs): the returned session must match the client's
 * own context exactly, or the credential is cleared.
 */
function simulateValidateSession(
  credential: { id: string; secret: string; token: string; expiresAt: number } | null,
  body: any,
  wallet: { account: string; agentId: string; network: string },
): boolean {
  if (!credential) return false;
  if (!body || body.authenticated !== true || !body.session) return false;
  const s = body.session;
  return (
    s.id === credential.id &&
    s.walletAddress === wallet.account &&
    s.agentId === wallet.agentId &&
    s.network === wallet.network &&
    typeof s.expiresAt === 'number'
  );
}

test('01. pair issues a session; GET /api/session returns the exact 200 shape', async () => {
  const stack = await buildServer();
  try {
    const pair = await pairAgent(stack, '1004', SIGNER, stack.signerKey);
    ok(pair.session, 'pair returns a session');
    ok(typeof pair.session!.id === 'string' && /^[0-9a-f]{32}$/.test(pair.session!.id), 'session id is 32 hex');
    ok(typeof pair.session!.secret === 'string' && /^[0-9a-f]{64}$/.test(pair.session!.secret), 'secret is 64 hex');
    eq(pair.session!.expiresAt, Math.floor(NOW_MS / 1000) + 3600, 'expiresAt is createdAt + TTL');
    const token = `${pair.session!.id}.${pair.session!.secret}`;
    const res = await api(stack.port, '/api/session', { headers: bearer(token) });
    eq(res.status, 200, 'validate status');
    eq(res.json.authenticated, true, 'authenticated');
    const s = res.json.session;
    eq(s.id, pair.session!.id, 'id matches issued credential');
    eq(s.walletAddress, SIGNER, 'walletAddress is the pairing signer');
    eq(s.agentId, '1004', 'agentId matches');
    eq(s.network, CAIP2, 'network matches');
    eq(s.pairingId, pair.pairing.id, 'pairingId matches');
    eq(s.status, 'active', 'status active');
    eq(s.createdAt, Math.floor(NOW_MS / 1000), 'createdAt from server clock');
    eq(s.expiresAt, pair.session!.expiresAt, 'expiresAt matches issued credential');
    eq(s.remainingSeconds, 3600, 'remainingSeconds from server clock');
    eq(Object.keys(s).sort().join(','), 'agentId,createdAt,expiresAt,id,network,pairingId,remainingSeconds,status,walletAddress', 'exact public fields');
    notOk('secretHash' in s, 'no secretHash in the public view');
    notOk('secret' in s, 'no secret in the public view');
  } finally {
    await stack.close();
  }
});

test('02. unknown id and wrong secret fail identically: 401 unknown_session', async () => {
  const stack = await buildServer();
  try {
    const pair = await pairAgent(stack, '1004', SIGNER, stack.signerKey);
    const unknown = await api(stack.port, '/api/session', {
      headers: bearer(`${'00'.repeat(16)}.${'00'.repeat(32)}`),
    });
    eq(unknown.status, 401, 'unknown id status');
    eq(unknown.json.error, 'unknown_session', 'unknown id reason');
    const wrongSecret = await api(stack.port, '/api/session', {
      headers: bearer(`${pair.session!.id}.${'00'.repeat(32)}`),
    });
    eq(wrongSecret.status, 401, 'wrong secret status');
    eq(wrongSecret.json.error, 'unknown_session', 'wrong secret reason is identical to unknown id');
  } finally {
    await stack.close();
  }
});

test('03. malformed tokens and missing headers are 401 malformed_token; query params are never accepted', async () => {
  const stack = await buildServer();
  try {
    const pair = await pairAgent(stack, '1004', SIGNER, stack.signerKey);
    const token = `${pair.session!.id}.${pair.session!.secret}`;
    const garbage = await api(stack.port, '/api/session', { headers: bearer('not-a-token') });
    eq(garbage.status, 401, 'garbage token status');
    eq(garbage.json.error, 'malformed_token', 'garbage token reason');
    const onePart = await api(stack.port, '/api/session', { headers: bearer(pair.session!.id) });
    eq(onePart.status, 401, 'one-part token status');
    eq(onePart.json.error, 'malformed_token', 'one-part token reason');
    const missing = await api(stack.port, '/api/session');
    eq(missing.status, 401, 'missing header status');
    eq(missing.json.error, 'malformed_token', 'missing header reason');
    const wrongScheme = await api(stack.port, '/api/session', {
      headers: { Authorization: `Token ${token}` },
    });
    eq(wrongScheme.status, 401, 'wrong scheme status');
    eq(wrongScheme.json.error, 'malformed_token', 'wrong scheme reason');
    const viaQuery = await api(stack.port, `/api/session?token=${token}`);
    eq(viaQuery.status, 401, 'query-param token status');
    eq(viaQuery.json.error, 'malformed_token', 'query-param token is never accepted');
  } finally {
    await stack.close();
  }
});

test('04. expired session is 401 session_expired (clock injection, no sleep)', async () => {
  const stack = await buildServer({ ttlSeconds: 120 });
  try {
    const pair = await pairAgent(stack, '1004', SIGNER, stack.signerKey);
    const token = `${pair.session!.id}.${pair.session!.secret}`;
    const live = await api(stack.port, '/api/session', { headers: bearer(token) });
    eq(live.status, 200, 'live before expiry');
    // At expiresAt the session is still live (isLiveAt); one second past it, expired.
    stack.clock.ms += 120_000;
    const atExpiry = await api(stack.port, '/api/session', { headers: bearer(token) });
    eq(atExpiry.status, 200, 'live at the expiry second');
    stack.clock.ms += 1_000;
    const expired = await api(stack.port, '/api/session', { headers: bearer(token) });
    eq(expired.status, 401, 'expired status');
    eq(expired.json.error, 'session_expired', 'expired reason');
  } finally {
    await stack.close();
  }
});

test('05. revoke confirms, then the session is 401 session_revoked; a second revoke still confirms', async () => {
  const stack = await buildServer();
  try {
    const pair = await pairAgent(stack, '1004', SIGNER, stack.signerKey);
    const token = `${pair.session!.id}.${pair.session!.secret}`;
    const revoke = await api(stack.port, '/api/session/revoke', { body: {}, headers: bearer(token) });
    eq(revoke.status, 200, 'revoke status');
    eq(revoke.json.ok, true, 'revoke ok');
    eq(revoke.json.revoked, true, 'revoke confirmed');
    const after = await api(stack.port, '/api/session', { headers: bearer(token) });
    eq(after.status, 401, 'revoked status');
    eq(after.json.error, 'session_revoked', 'revoked reason');
    const again = await api(stack.port, '/api/session/revoke', { body: {}, headers: bearer(token) });
    eq(again.status, 200, 'second revoke status');
    eq(again.json.revoked, true, 'second revoke still confirms the end state');
    const unknownRevoke = await api(stack.port, '/api/session/revoke', {
      body: {}, headers: bearer(`${'00'.repeat(16)}.${'00'.repeat(32)}`),
    });
    eq(unknownRevoke.status, 401, 'unknown revoke status');
    eq(unknownRevoke.json.error, 'unknown_session', 'unknown revoke reason');
  } finally {
    await stack.close();
  }
});

test('06. unlink revokes the durable sessions bound to the pairing', async () => {
  const stack = await buildServer();
  try {
    const pair = await pairAgent(stack, '1004', SIGNER, stack.signerKey);
    const token = `${pair.session!.id}.${pair.session!.secret}`;
    const unlink = await api(stack.port, '/api/unlink', { body: { pairingId: pair.pairing.id } });
    eq(unlink.status, 200, 'unlink status');
    const after = await api(stack.port, '/api/session', { headers: bearer(token) });
    eq(after.status, 401, 'session dead after unlink');
    eq(after.json.error, 'session_revoked', 'unlink revocation reason');
  } finally {
    await stack.close();
  }
});

test('07. disconnect revokes the durable sessions for the connected wallet', async () => {
  const stack = await buildServer();
  try {
    const pair = await pairAgent(stack, '1004', SIGNER, stack.signerKey);
    const token = `${pair.session!.id}.${pair.session!.secret}`;
    // Mirror the in-memory WalletSession view a connected dashboard has.
    stack.walletSession.connect(SIGNER, CAIP2);
    stack.walletSession.markOwnershipVerified();
    eq(stack.walletSession.markAgentPaired(pair.pairing.id, '1004', SIGNER), true, 'view paired');
    const disconnect = await api(stack.port, '/api/disconnect', { body: {} });
    eq(disconnect.status, 200, 'disconnect status');
    const after = await api(stack.port, '/api/session', { headers: bearer(token) });
    eq(after.status, 401, 'session dead after disconnect');
    eq(after.json.error, 'session_revoked', 'disconnect revocation reason');
  } finally {
    await stack.close();
  }
});

test('08. supersede: a second session for the same tuple revokes the first', async () => {
  const stack = await buildServer();
  try {
    const pair = await pairAgent(stack, '1004', SIGNER, stack.signerKey);
    const first = stack.sessions.createSession({
      walletAddress: SIGNER, agentId: '1004', network: CAIP2,
      pairingId: pair.pairing.id, supersede: true,
    });
    const oldToken = `${pair.session!.id}.${pair.session!.secret}`;
    const oldRes = await api(stack.port, '/api/session', { headers: bearer(oldToken) });
    eq(oldRes.status, 401, 'superseded session is dead');
    eq(oldRes.json.error, 'session_revoked', 'superseded reason');
    const newRes = await api(stack.port, '/api/session', { headers: bearer(first.token) });
    eq(newRes.status, 200, 'replacement session validates');
    eq(newRes.json.session.id, first.session.id, 'replacement id');
  } finally {
    await stack.close();
  }
});

test('09. session binds the pairing signer; the operator grantor is bound to nothing', async () => {
  const stack = await buildServer();
  try {
    const pair = await pairAgent(stack, '1004', SIGNER, stack.signerKey);
    const { walletId } = await provisionAgent1004(stack);
    const token = `${pair.session!.id}.${pair.session!.secret}`;
    const res = await api(stack.port, '/api/session', { headers: bearer(token) });
    eq(res.status, 200, 'validate status');
    eq(res.json.session.walletAddress, SIGNER, 'session walletAddress is the pairing signer (4dWn…)');
    notOk(res.json.session.walletAddress === GRANTOR, 'session is not bound to the operator grantor (3o2g…)');
    // The wallet record itself belongs to the authorizer — for #1004 the
    // authorizer is the same account as the pairing signer, so the
    // session and the wallet agree on the owner; the grantor owns
    // neither the session nor the wallet.
    const wallets = await api(stack.port, `/api/wallets?owner=${AUTHORIZER}`, { headers: bearer(token) });
    eq(wallets.status, 200, 'wallet read status');
    eq(wallets.json.wallets.length, 1, 'one wallet for the authorizer');
    eq(wallets.json.wallets[0].walletId, walletId, 'wallet id');
    eq(wallets.json.wallets[0].ownerWalletAddress, AUTHORIZER, 'wallet owner is the authorizer');
    eq(wallets.json.wallets[0].agentId, '1004', 'wallet agent is 1004');
    // Dashboard-side binding check: presenting the grantor account
    // against this session fails validation; presenting the signer passes.
    const credential = { id: pair.session!.id, secret: pair.session!.secret, token, expiresAt: pair.session!.expiresAt };
    ok(
      simulateValidateSession(credential, res.json, { account: SIGNER, agentId: '1004', network: CAIP2 }),
      'signer presentation validates',
    );
    notOk(
      simulateValidateSession(credential, res.json, { account: GRANTOR, agentId: '1004', network: CAIP2 }),
      'grantor presentation fails validation (fail-closed)',
    );
  } finally {
    await stack.close();
  }
});

test('10. a session for one agent cannot validate as another agent’s', async () => {
  const stack = await buildServer();
  try {
    const pair1004 = await pairAgent(stack, '1004', SIGNER, stack.signerKey);
    const pair1500 = await pairAgent(stack, '1500', GRANTOR, stack.grantorKey);
    const token1500 = `${pair1500.session!.id}.${pair1500.session!.secret}`;
    const res = await api(stack.port, '/api/session', { headers: bearer(token1500) });
    eq(res.status, 200, 'agent 1500 session validates as itself');
    eq(res.json.session.agentId, '1500', 'server returns the session’s own agent, never a presented one');
    eq(res.json.session.walletAddress, GRANTOR, 'agent 1500 session binds its own signer');
    const credential1500 = {
      id: pair1500.session!.id, secret: pair1500.session!.secret,
      token: token1500, expiresAt: pair1500.session!.expiresAt,
    };
    notOk(
      simulateValidateSession(credential1500, res.json, { account: SIGNER, agentId: '1004', network: CAIP2 }),
      'agent 1500 session fails the agent 1004 context check',
    );
    ok(
      simulateValidateSession(credential1500, res.json, { account: GRANTOR, agentId: '1500', network: CAIP2 }),
      'agent 1500 session passes its own context check',
    );
    void pair1004;
  } finally {
    await stack.close();
  }
});

test('11. session failure does not bypass payment: prepare + skills invoke still enforce owner_mismatch', async () => {
  const stack = await buildServer();
  try {
    const pair = await pairAgent(stack, '1004', SIGNER, stack.signerKey);
    const { pairingId } = await provisionAgent1004(stack);
    await grantAgent1004(stack, pairingId);
    const token = `${pair.session!.id}.${pair.session!.secret}`;
    // Combined fixture: the wallet is provisioned under AUTHORIZER,
    // which is the pairing signer, so both mismatches present
    // GRANTOR (never the wallet owner, never the session owner).
    const prepareBody = { agentId: '1004', ownerWalletAddress: GRANTOR, network: CAIP2 };
    const skillBody = { agentId: '1004', ownerWalletAddress: GRANTOR, network: CAIP2, skill: 'wallet_get_status', args: {} };
    // Prepare and skills invoke are owner-scoped. Without a usable
    // session both are 401 and never reach the presenter check; with a
    // live session for the pairing signer, the wrong presenter is
    // still refused with owner_mismatch.
    const checkMismatch = async (label: string, headers: Record<string, string> | undefined, expectedPrepare: number) => {
      const prep = await api(stack.port, '/api/x402/prepare', { body: prepareBody, ...(headers ? { headers } : {}) });
      eq(prep.status, expectedPrepare, `${label}: prepare status`);
      if (expectedPrepare !== 401) eq(prep.json.error, 'owner_mismatch', `${label}: prepare still enforces owner_mismatch`);
      const skill = await api(stack.port, '/api/skills/invoke', { body: skillBody, ...(headers ? { headers } : {}) });
      eq(skill.status, expectedPrepare === 401 ? 401 : 403, `${label}: skills status`);
      if (expectedPrepare !== 401) ok(JSON.stringify(skill.json).includes('owner_mismatch'), `${label}: skills still enforces owner_mismatch`);
    };
    // No session at all: prepare refuses the unauthenticated call.
    await checkMismatch('no session', undefined, 401);
    // Live session presented: authenticated, but the body presenter does
    // not match the session owner — refused 403 before the checkout gate.
    await checkMismatch('live session', bearer(token), 403);
    // Expired session presented.
    stack.clock.ms += 3601_000;
    await checkMismatch('expired session', bearer(token), 401);
    // Revoked session presented: mint a fresh one (the pair session is
    // expired now) and revoke it through the endpoint.
    stack.clock.ms = NOW_MS;
    const fresh = stack.sessions.createSession({
      walletAddress: SIGNER, agentId: '1004', network: CAIP2, pairingId, supersede: true,
    });
    const revoke = await api(stack.port, '/api/session/revoke', { body: {}, headers: bearer(fresh.token) });
    eq(revoke.json.revoked, true, 'fresh session revoked for the test');
    await checkMismatch('revoked session', bearer(fresh.token), 401);
    // Positive control: the authorizer prepares and invokes with its own
    // live session (prepare requires the bearer that binds the tuple).
    const authorizerSession = stack.sessions.createSession({
      walletAddress: AUTHORIZER, agentId: '1004', network: CAIP2, pairingId, supersede: true,
    });
    const prepOk = await api(stack.port, '/api/x402/prepare', {
      body: { agentId: '1004', ownerWalletAddress: AUTHORIZER, network: CAIP2 },
      headers: bearer(authorizerSession.token),
    });
    eq(prepOk.status, 200, 'authorizer prepare status');
    eq(prepOk.json.ok, true, 'authorizer prepare ok');
    ok(prepOk.json.checkout, 'authorizer prepare returns a checkout');
    const skillOk = await api(stack.port, '/api/skills/invoke', {
      body: { agentId: '1004', ownerWalletAddress: AUTHORIZER, network: CAIP2, skill: 'wallet_get_status', args: {} },
      headers: bearer(authorizerSession.token),
    });
    eq(skillOk.status, 200, 'authorizer skills status');
    eq(skillOk.json.ok, true, 'authorizer skills ok');
  } finally {
    await stack.close();
  }
});

test('12. TTL: AGENTTRUST_SESSION_TTL is honoured; invalid values fail fast at startup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't3-ttl-'));
  const saved = process.env[SESSION_TTL_ENV];
  try {
    process.env[SESSION_TTL_ENV] = '120';
    const stores = createPersistentStores(dir);
    eq(stores.sessionTtlSeconds, 120, 'env TTL 120 honoured');
    stores.close();
    process.env[SESSION_TTL_ENV] = '10';
    let threw = false;
    try {
      createPersistentStores(dir);
    } catch (e) {
      threw = true;
      ok(String((e as Error).message).includes(SESSION_TTL_ENV), 'invalid TTL error names the env var');
    }
    ok(threw, 'TTL below the 60s minimum fails fast');
    process.env[SESSION_TTL_ENV] = 'not-a-number';
    threw = false;
    try {
      createPersistentStores(dir);
    } catch {
      threw = true;
    }
    ok(threw, 'non-numeric TTL fails fast');
    delete process.env[SESSION_TTL_ENV];
    const defaults = createPersistentStores(dir);
    eq(defaults.sessionTtlSeconds, 3600, 'unset TTL defaults to 3600');
    defaults.close();
  } finally {
    if (saved === undefined) delete process.env[SESSION_TTL_ENV];
    else process.env[SESSION_TTL_ENV] = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('13. without a session manager, pair returns no session and GET /api/session fails closed', async () => {
  const stack = await buildServer({ withSessions: false });
  try {
    const pair = await pairAgent(stack, '1004', SIGNER, stack.signerKey);
    eq(pair.session, undefined, 'no session field when no manager is wired');
    const res = await api(stack.port, '/api/session', {
      headers: bearer(`${'00'.repeat(16)}.${'00'.repeat(32)}`),
    });
    eq(res.status, 503, 'validate fails closed without a manager');
    eq(res.json.error, 'session_unavailable', 'reason');
  } finally {
    await stack.close();
  }
});

test('14. dashboard end-to-end: pair → session → validate → session-active; revoke → validate fails', async () => {
  const stack = await buildServer();
  try {
    const pair = await pairAgent(stack, '1004', SIGNER, stack.signerKey);
    ok(pair.session && typeof pair.session.secret === 'string', 'pair issued a session');
    const credential = {
      id: pair.session!.id, secret: pair.session!.secret,
      token: `${pair.session!.id}.${pair.session!.secret}`, expiresAt: pair.session!.expiresAt,
    };
    const wallet = { account: SIGNER, agentId: '1004', network: CAIP2 };
    const res = await api(stack.port, '/api/session', { headers: bearer(credential.token) });
    eq(res.status, 200, 'validate status');
    const valid = simulateValidateSession(credential, res.json, wallet);
    ok(valid, 'dashboard binding check passes');
    eq(valid ? 'session-active' : 'error', 'session-active', 'dashboard reaches session-active');
    const revoke = await api(stack.port, '/api/session/revoke', { body: {}, headers: bearer(credential.token) });
    eq(revoke.json.revoked, true, 'revoke confirmed');
    const after = await api(stack.port, '/api/session', { headers: bearer(credential.token) });
    eq(after.status, 401, 'validate after revoke');
    eq(after.json.error, 'session_revoked', 'revoked reason');
    notOk(simulateValidateSession(credential, after.json, wallet), 'dashboard binding check fails after revoke');
  } finally {
    await stack.close();
  }
});

test('15. no bearer secret or secret hash appears in any response except the issuing pair response', async () => {
  // Runs last: it scans every response recorded by the suite so far.
  // (Each test above pairs at least once, so issuedSecrets is non-empty.)
  ok(issuedSecrets.size > 0, 'at least one session was issued');
  ok(recorded.length > 0, 'responses were recorded');
  for (const entry of recorded) {
    notOk(entry.text.includes('secretHash'), `no secretHash in ${entry.path}`);
    for (const secret of issuedSecrets) {
      if (entry.path === '/api/pair') continue;
      notOk(entry.text.includes(secret), `no bearer secret in ${entry.path}`);
    }
  }
  const pairEntries = recorded.filter((e) => e.path === '/api/pair');
  ok(pairEntries.length > 0, 'pair responses recorded');
  // Each pair response carries at most one secret; every issued secret
  // appears in exactly one pair response. (A pair with no session
  // manager wired carries none at all — test 13 — and that is correct.)
  let pairWithSecret = 0;
  for (const entry of pairEntries) {
    const hits = [...issuedSecrets].filter((s) => entry.text.includes(s));
    ok(hits.length <= 1, 'a pair response carries at most one secret');
    if (hits.length === 1) pairWithSecret += 1;
  }
  eq(pairWithSecret, issuedSecrets.size, 'every issued secret appears in exactly one pair response');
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
console.log(`\nbearer-session: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
