/**
 * Wallet API authentication (Workstream B): GET /api/wallets and
 * GET /api/wallet require a valid active owner session (T3 bearer
 * credential) bound to the wallet's owner.
 *
 * Real backend, no backend mocks: the tests run the REAL pairing
 * handler (`createPairingHandler`) over HTTP with a REAL
 * `AgenticWalletManager`, a REAL `FileWalletKeyStore` (temp dir, 0600
 * files), a REAL `ProvisioningStore` (temp SQLite), a REAL
 * `WalletStore` (temp SQLite), and a REAL `SessionManager` (durable
 * SQLite backend via `createPersistentStores`). Owner signatures are
 * real Concordium SDK `signMessage` signatures over fixture keys
 * generated in-process; nothing is broadcast, nothing is funded.
 *
 * Two owners: A (SENDER, agents 1004 + 1005) and B (OTHER, agent
 * 1004). Sessions are created directly through the SessionManager
 * (the pair flow that issues them is covered by session-api /
 * connect-wallet-pairing).
 *
 * Covers:
 *   - missing / malformed / unknown / wrong-secret sessions → 401
 *     (missing_authorization / invalid_authorization / invalid_session);
 *   - expired session → 401 session_expired (clock-controlled manager);
 *   - revoked session → 401 session_revoked, effective immediately
 *     (revoke via POST /api/session/revoke, then reuse the token);
 *   - disconnect revocation (revokeSessionsForWallet) blocks reads;
 *   - wrong owner → 403 owner_mismatch, and no other-owner data leaks
 *     (cross-owner enumeration is refused, not answered);
 *   - authorized owner read (list + detail, provisioning / recovery /
 *     readiness ride the same gate);
 *   - same-owner agent detail: one owner session reads both of its
 *     agents' wallets (owner-scoped binding, by design);
 *   - malformed requests (missing params → 400, unknown wallet → 404);
 *   - public endpoints stay public (GET /api/config,
 *     GET /api/session/health, GET /api/status — no auth);
 *   - no private key material in any wallet response;
 *   - no CORS: responses carry no access-control-allow-* headers, and
 *     an OPTIONS preflight gets no CORS grant;
 *   - no session manager configured → 503 session_unavailable
 *     (fail-closed);
 *   - the website's authenticated fetch (`authenticatedJson` in
 *     web/wallet-connect.mjs) sends the bearer token, throws
 *     session_unavailable with no request when there is no session,
 *     and never exposes the token to the page context.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/wallet-api-auth.test.mts
 */

import { createServer, type AddressInfo } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { eq, ok, notOk } from './helpers.mjs';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { FileWalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { ProvisioningStore } from '../src/pairing/agentProvisioning.js';
import { createPersistentStores } from '../src/pairing/persistentStores.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { RecoveryIncidentStore } from '../src/pairing/recoveryModel.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { createWalletConnection, WalletErrors } from '../web/wallet-connect.mjs';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER_A = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const OWNER_B = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
const NOW_MS = 1_000_000_000_000;

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// ── fixtures: real SDK signatures over in-process keys ────────────────────

function makeTestKey(address: string) {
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

async function seedPairing(store: PairingStore, walletAddress: string, agentId: string) {
  const c = store.issueChallenge(agentId, CAIP2);
  const { signer, accountInfo } = makeTestKey(walletAddress);
  const sig = await signMessage(AccountAddress.fromBase58(walletAddress), c.message, signer as never);
  const r = await store.verifyAndPair({
    agentId, walletAddress, challengeId: c.id, signature: sig, accountInfo: accountInfo as never,
    network: CAIP2, verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
  });
  ok(r.ok, `pairing seeded for ${walletAddress} agent ${agentId}`);
}

async function provision(manager: AgenticWalletManager, owner: string, agent: string) {
  const key = makeTestKey(owner);
  const challenge = createWalletChallenge({ ownerWalletAddress: owner, agentId: agent, network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(owner), challenge.message, key.signer as never);
  const r = await manager.provision({
    ownerWalletAddress: owner, agentId: agent, network: CAIP2, genesisHash: GENESIS, pairingId: 'pairing-1',
    challenge, signature, accountInfo: key.accountInfo as never,
  });
  if (!r.ok) throw new Error(`provision ${owner} agent ${agent} failed: ${(r as { reason?: string }).reason}`);
  return r as { ok: true; wallet: { walletId: string; agentId: string }; created: boolean };
}

// ── rig: real pairing server over HTTP ─────────────────────────────────────

interface Rig {
  dir: string;
  port: number;
  walletA1004: string;
  walletA1005: string;
  walletB1006: string;
  mgr: AgenticWalletManager;
  sessions: SessionManager;
  tokenA: string;
  tokenB: string;
  close: () => Promise<void>;
}

async function openRig(): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), 'wallet-api-auth-'));
  const s = createPersistentStores(dir);
  const walletStore = new WalletStore({ path: join(dir, 'wallets.db') });
  const keyStore = new FileWalletKeyStore(join(dir, 'agent-keys'));
  const provisioningStore = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
  const pairing = new PairingStore({ now: () => NOW_MS });
  await seedPairing(pairing, OWNER_A, '1004');
  await seedPairing(pairing, OWNER_A, '1005');
  await seedPairing(pairing, OWNER_B, '1006');
  const ownerKey = makeTestKey(OWNER_A);
  const mgr = new AgenticWalletManager({
    store: walletStore, keyStore, permissions: s.permissions, pairingStore: pairing,
    provisioningStore, now: () => NOW_MS,
    // Workaround for a sibling-workstream (A) regression in progress:
    // the manager's default incident store reads `store.path`, which
    // WalletStore does not expose, so constructing without an explicit
    // incidentStore throws in `dirname(undefined)` (see the doc's
    // integration points). An in-memory store is correct here: these
    // tests never open a recovery incident. Do NOT copy this into
    // production wiring — the launcher must get a durable store.
    incidentStore: new RecoveryIncidentStore({ memory: true }),
  });
  const a4 = await provision(mgr, OWNER_A, '1004');
  const a5 = await provision(mgr, OWNER_A, '1005');
  const b6 = await provision(mgr, OWNER_B, '1006');
  const http = createServer(
    createPairingHandler({
      store: s.store,
      session: new WalletSession(),
      config: { network: CAIP2, defaultAgentId: '1004', genesisHash: GENESIS },
      getAccountInfo: async () => ownerKey.accountInfo as never,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
      permissions: s.permissions,
      sessions: s.sessions,
      walletManager: mgr,
    }),
  );
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', () => resolve()));
  const port = (http.address() as AddressInfo).port;
  const tokenA = s.sessions.createSession({ walletAddress: OWNER_A, agentId: '1004', network: CAIP2, pairingId: 'pairing-1' }).token;
  const tokenB = s.sessions.createSession({ walletAddress: OWNER_B, agentId: '1006', network: CAIP2, pairingId: 'pairing-1' }).token;
  const close = async () => {
    await new Promise<void>((resolve) => http.close(() => resolve()));
    provisioningStore.close();
    walletStore.close();
    s.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return {
    dir, port,
    walletA1004: a4.wallet.walletId, walletA1005: a5.wallet.walletId, walletB1006: b6.wallet.walletId,
    mgr, sessions: s.sessions, tokenA, tokenB, close,
  };
}

type ApiResult = { status: number; headers: Record<string, string | undefined>; json: any };
async function api(port: number, path: string, opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<ApiResult> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: opts.method ?? 'GET',
    headers: opts.body === undefined ? (opts.headers ?? {}) : { 'content-type': 'application/json', ...(opts.headers ?? {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const headers: Record<string, string | undefined> = {};
  res.headers.forEach((v, k) => { headers[k] = v; });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, headers, json };
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

// The rig is opened once and shared by the API tests (sequential runner).
let rig: Rig | null = null;
async function getRig(): Promise<Rig> {
  if (!rig) rig = await openRig();
  return rig;
}

// ── 1. missing / malformed / unknown sessions ─────────────────────────────

test('01. missing session → 401 missing_authorization on both wallet reads', async () => {
  const r = await getRig();
  const list = await api(r.port, `/api/wallets?owner=${encodeURIComponent(OWNER_A)}`);
  eq(list.status, 401, 'list 401');
  eq(list.json.error, 'missing_authorization', 'list error');
  const detail = await api(r.port, `/api/wallet?walletId=${encodeURIComponent(r.walletA1004)}`);
  eq(detail.status, 401, 'detail 401');
  eq(detail.json.error, 'missing_authorization', 'detail error');
});

test('02. malformed Authorization header → 401 invalid_authorization', async () => {
  const r = await getRig();
  for (const header of ['Bearer', 'Bearer ', 'Basic abcdef', 'Token ' + r.tokenA, 'bearer']) {
    const res = await api(r.port, `/api/wallets?owner=${encodeURIComponent(OWNER_A)}`, { headers: { authorization: header } });
    eq(res.status, 401, `header ${JSON.stringify(header)} → 401`);
    eq(res.json.error, 'invalid_authorization', 'error');
  }
});

test('03. malformed token, unknown id, wrong secret → 401 invalid_session', async () => {
  const r = await getRig();
  const bad = [
    'not-a-token',
    'abc.def.ghi',
    `${'0'.repeat(32)}.${'0'.repeat(64)}`, // well-formed shape, unknown id
    `${r.tokenA.split('.')[0]}.${'0'.repeat(64)}`, // right id, wrong secret
  ];
  for (const token of bad) {
    const res = await api(r.port, `/api/wallets?owner=${encodeURIComponent(OWNER_A)}`, { headers: auth(token) });
    eq(res.status, 401, `token ${token.slice(0, 12)}… → 401`);
    eq(res.json.error, 'invalid_session', 'error');
  }
});

// ── 2. expiry + revocation ─────────────────────────────────────────────────

test('04. expired session → 401 session_expired (clock-controlled manager)', async () => {
  const r = await getRig();
  // A second handler sharing the same wallet manager, but with a
  // SessionManager on a controllable clock: the session is live at
  // creation and expired 61 s later (TTL 60, the minimum).
  let clockMs = Date.now();
  const sessions = new SessionManager({ now: () => clockMs, ttlSeconds: 60 });
  const http = createServer(
    createPairingHandler({
      store: new PairingStore({ now: () => NOW_MS }),
      session: new WalletSession(),
      config: { network: CAIP2, defaultAgentId: '1004', genesisHash: GENESIS },
      getAccountInfo: async () => null,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
      sessions,
      walletManager: r.mgr,
    }),
  );
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', () => resolve()));
  const port = (http.address() as AddressInfo).port;
  try {
    const token = sessions.createSession({ walletAddress: OWNER_A, agentId: '1004', network: CAIP2, pairingId: 'pairing-1' }).token;
    const live = await api(port, `/api/wallets?owner=${encodeURIComponent(OWNER_A)}`, { headers: auth(token) });
    eq(live.status, 200, 'live session reads');
    clockMs += 61_000;
    const expired = await api(port, `/api/wallets?owner=${encodeURIComponent(OWNER_A)}`, { headers: auth(token) });
    eq(expired.status, 401, 'expired 401');
    eq(expired.json.error, 'session_expired', 'error');
  } finally {
    await new Promise<void>((resolve) => http.close(() => resolve()));
    sessions.close();
  }
});

test('05. revoked session → 401 session_revoked, effective immediately', async () => {
  const r = await getRig();
  const token = r.sessions.createSession({ walletAddress: OWNER_A, agentId: '1004', network: CAIP2, pairingId: 'pairing-1' }).token;
  const before = await api(r.port, `/api/wallets?owner=${encodeURIComponent(OWNER_A)}`, { headers: auth(token) });
  eq(before.status, 200, 'reads before revoke');
  // Revoke through the real endpoint: the session named by the presented
  // credential is revoked durably before the response claims it.
  const revoke = await api(r.port, '/api/session/revoke', { method: 'POST', body: {}, headers: auth(token) });
  eq(revoke.status, 200, 'revoke 200');
  eq(revoke.json.revoked, true, 'revoked confirmed');
  const after = await api(r.port, `/api/wallets?owner=${encodeURIComponent(OWNER_A)}`, { headers: auth(token) });
  eq(after.status, 401, 'reads after revoke 401');
  eq(after.json.error, 'session_revoked', 'error');
  const detail = await api(r.port, `/api/wallet?walletId=${encodeURIComponent(r.walletA1004)}`, { headers: auth(token) });
  eq(detail.status, 401, 'detail after revoke 401');
  eq(detail.json.error, 'session_revoked', 'detail error');
});

test('06. disconnect revocation blocks wallet reads (revokeSessionsForWallet)', async () => {
  const r = await getRig();
  const token = r.sessions.createSession({ walletAddress: OWNER_A, agentId: '1004', network: CAIP2, pairingId: 'pairing-1' }).token;
  const before = await api(r.port, `/api/wallets?owner=${encodeURIComponent(OWNER_A)}`, { headers: auth(token) });
  eq(before.status, 200, 'reads before disconnect');
  // This is exactly what the disconnect endpoint does for the wallet:
  // revoke every active session for it.
  const count = r.sessions.revokeSessionsForWallet(OWNER_A);
  ok(count >= 1, 'at least the test session revoked');
  const after = await api(r.port, `/api/wallets?owner=${encodeURIComponent(OWNER_A)}`, { headers: auth(token) });
  eq(after.status, 401, 'reads after disconnect 401');
  eq(after.json.error, 'session_revoked', 'error');
  // Re-issue the rig token: the disconnect revoked every session for
  // owner A, including the shared rig token the later tests use.
  r.tokenA = r.sessions.createSession({ walletAddress: OWNER_A, agentId: '1004', network: CAIP2, pairingId: 'pairing-1' }).token;
});

// ── 3. ownership / cross-owner ─────────────────────────────────────────────

test('07. wrong owner → 403 owner_mismatch, no other-owner data leaks', async () => {
  const r = await getRig();
  const list = await api(r.port, `/api/wallets?owner=${encodeURIComponent(OWNER_B)}`, { headers: auth(r.tokenA) });
  eq(list.status, 403, 'A listing B → 403');
  eq(list.json.error, 'owner_mismatch', 'error');
  notOk(JSON.stringify(list.json).includes(r.walletB1006), 'no B wallet id in the response');
  const detail = await api(r.port, `/api/wallet?walletId=${encodeURIComponent(r.walletB1006)}`, { headers: auth(r.tokenA) });
  eq(detail.status, 403, 'A reading B wallet → 403');
  eq(detail.json.error, 'owner_mismatch', 'detail error');
  notOk(JSON.stringify(detail.json).includes(OWNER_B), 'no B owner address in the response');
});

test('08. cross-owner enumeration is refused, not answered with an empty list', async () => {
  const r = await getRig();
  const list = await api(r.port, `/api/wallets?owner=${encodeURIComponent(OWNER_B)}`, { headers: auth(r.tokenA) });
  eq(list.status, 403, '403, not 200 with []');
  ok(!('wallets' in list.json), 'no wallets field at all');
});

// ── 4. authorized reads ────────────────────────────────────────────────────

test('09. authorized owner read: list returns both agents with provisioning + readiness', async () => {
  const r = await getRig();
  const list = await api(r.port, `/api/wallets?owner=${encodeURIComponent(OWNER_A)}`, { headers: auth(r.tokenA) });
  eq(list.status, 200, 'list 200');
  eq(list.json.ok, true, 'ok');
  eq(list.json.wallets.length, 2, 'two agent wallets');
  const agents = list.json.wallets.map((w: any) => w.agentId).sort();
  eq(JSON.stringify(agents), JSON.stringify(['1004', '1005']), 'agents 1004 + 1005');
  for (const w of list.json.wallets) {
    eq(w.ownerWalletAddress, OWNER_A, 'owner matches');
    ok(w.provisioning && typeof w.provisioning.state === 'string', 'provisioning present');
    ok('paymentReadiness' in w && typeof w.paymentReadiness === 'object', 'readiness present');
    ok(Array.isArray(w.paymentReadinessMissing), 'missing list present');
  }
});

test('10. authorized owner read: detail returns the wallet + audit events', async () => {
  const r = await getRig();
  const detail = await api(r.port, `/api/wallet?walletId=${encodeURIComponent(r.walletA1004)}`, { headers: auth(r.tokenA) });
  eq(detail.status, 200, 'detail 200');
  eq(detail.json.wallet.walletId, r.walletA1004, 'wallet id');
  eq(detail.json.wallet.agentId, '1004', 'agent id');
  eq(detail.json.wallet.ownerWalletAddress, OWNER_A, 'owner');
  ok(Array.isArray(detail.json.events), 'events array');
});

test('11. same-owner agent detail: one owner session reads both agents (owner-scoped)', async () => {
  const r = await getRig();
  // The session is bound to agent 1004, but the owner owns both agent
  // wallets; the binding is the owner address, not the agent id. The
  // A/B isolation lives in keys, signers, accounts, and permissions.
  const detail = await api(r.port, `/api/wallet?walletId=${encodeURIComponent(r.walletA1005)}`, { headers: auth(r.tokenA) });
  eq(detail.status, 200, 'owner reads its agent 1005 wallet');
  eq(detail.json.wallet.agentId, '1005', 'agent 1005');
});

// ── 5. malformed requests ─────────────────────────────────────────────────

test('12. malformed requests: missing params → 400, unknown wallet → 404', async () => {
  const r = await getRig();
  const noOwner = await api(r.port, '/api/wallets', { headers: auth(r.tokenA) });
  eq(noOwner.status, 400, 'no owner → 400');
  const noId = await api(r.port, '/api/wallet', { headers: auth(r.tokenA) });
  eq(noId.status, 400, 'no walletId → 400');
  const unknown = await api(r.port, '/api/wallet?walletId=w_does_not_exist', { headers: auth(r.tokenA) });
  eq(unknown.status, 404, 'unknown wallet → 404');
  eq(unknown.json.error, 'wallet_not_found', 'error');
});

// ── 6. public endpoints + no key material + CORS ─────────────────────────

test('13. public endpoints stay public: config, session health, status need no auth', async () => {
  const r = await getRig();
  const config = await api(r.port, '/api/config');
  eq(config.status, 200, 'config 200');
  eq(config.json.network, CAIP2, 'config network');
  const health = await api(r.port, '/api/session/health');
  eq(health.status, 200, 'session health 200');
  eq(health.json.service, 'agenttrust-session', 'service');
  const status = await api(r.port, '/api/status');
  eq(status.status, 200, 'status 200');
  eq(status.json.ok, true, 'status ok');
});

test('14. no private key material in any wallet response', async () => {
  const r = await getRig();
  const list = await api(r.port, `/api/wallets?owner=${encodeURIComponent(OWNER_A)}`, { headers: auth(r.tokenA) });
  const detail = await api(r.port, `/api/wallet?walletId=${encodeURIComponent(r.walletA1004)}`, { headers: auth(r.tokenA) });
  for (const [name, body] of [['list', list.json], ['detail', detail.json]] as const) {
    const text = JSON.stringify(body);
    for (const needle of ['privatekey', 'private_key', 'secret', 'seed', 'mnemonic', 'password', 'secrethash']) {
      notOk(text.toLowerCase().includes(needle), `${name}: no ${needle}`);
    }
    // Only public key hex fields exist.
    ok('signingPublicKeyHex' in (name === 'list' ? body.wallets[0] : body.wallet), `${name}: public signing key present`);
  }
});

test('15. no CORS: wallet responses carry no access-control headers; OPTIONS gets no grant', async () => {
  const r = await getRig();
  const list = await api(r.port, `/api/wallets?owner=${encodeURIComponent(OWNER_A)}`, { headers: auth(r.tokenA) });
  eq(list.status, 200, 'list 200');
  ok(!('access-control-allow-origin' in list.headers), 'no ACAO on the wallet list');
  const detail = await api(r.port, `/api/wallet?walletId=${encodeURIComponent(r.walletA1004)}`, { headers: auth(r.tokenA) });
  ok(!('access-control-allow-origin' in detail.headers), 'no ACAO on the wallet detail');
  // A cross-origin preflight (OPTIONS + Access-Control-Request-Method)
  // is not a route: 404, and no CORS grant headers on the response,
  // so a browser page on another origin cannot read wallet data.
  const preflight = await api(r.port, '/api/wallets', {
    method: 'OPTIONS',
    headers: {
      origin: 'https://evil.example',
      'access-control-request-method': 'GET',
      'access-control-request-headers': 'authorization',
    },
  });
  eq(preflight.status, 404, 'preflight 404');
  for (const h of Object.keys(preflight.headers)) {
    notOk(h.startsWith('access-control-'), `no CORS header ${h}`);
  }
});

test('16. no session manager configured → 503 session_unavailable (fail-closed)', async () => {
  const r = await getRig();
  // Same wallet manager, but the handler has no sessions dep at all:
  // there is no way to authenticate, so reads must fail, not fall back
  // to unauthenticated reads.
  const http = createServer(
    createPairingHandler({
      store: new PairingStore({ now: () => NOW_MS }),
      session: new WalletSession(),
      config: { network: CAIP2, defaultAgentId: '1004', genesisHash: GENESIS },
      getAccountInfo: async () => null,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
      walletManager: r.mgr,
    }),
  );
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', () => resolve()));
  const port = (http.address() as AddressInfo).port;
  try {
    const list = await api(port, `/api/wallets?owner=${encodeURIComponent(OWNER_A)}`);
    eq(list.status, 503, 'list 503');
    eq(list.json.error, 'session_unavailable', 'error');
    const detail = await api(port, `/api/wallet?walletId=${encodeURIComponent(r.walletA1004)}`);
    eq(detail.status, 503, 'detail 503');
    eq(detail.json.error, 'session_unavailable', 'detail error');
  } finally {
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});

// ── 7. website authenticated fetch ─────────────────────────────────────────

test('17. authenticatedJson sends the bearer token and never exposes it to the page', async () => {
  // Fake provider + fake fetch, same pattern as wallet-connect.test.mts:
  // the pair flow issues a session, then authenticatedJson uses it.
  const requests: Array<{ url: string; init: any }> = [];
  const fetchFn = async (url: string, init: any = {}) => {
    requests.push({ url, init });
    const path = new URL(url, 'http://x').pathname;
    const routes: Record<string, { status: number; body: any }> = {
      '/api/config': { status: 200, body: { ok: true, network: CAIP2, defaultAgentId: '1004', nodeConfigured: true, registryConfigured: true } },
      '/api/challenge': { status: 200, body: { ok: true, challengeId: 'a'.repeat(64), message: 'Sign this challenge', network: CAIP2, expiresAt: 1_700_000_300 } },
      '/api/verify': { status: 200, body: { ok: true, verified: true } },
      '/api/pair': { status: 200, body: { ok: true, pairing: { id: 'pairing-1' }, session: { id: 'sess-1', secret: 'b'.repeat(64), expiresAt: 1_700_003_600 } } },
      '/api/session': {
        status: 200,
        body: {
          ok: true, authenticated: true,
          session: { id: 'sess-1', walletAddress: OWNER_A, agentId: '1004', network: CAIP2, pairingId: 'pairing-1', status: 'active', createdAt: 1_700_000_000, expiresAt: 1_700_003_600, remainingSeconds: 3600 },
        },
      },
      '/api/wallets': { status: 200, body: { ok: true, wallets: [] } },
    };
    const out = routes[path] ?? { status: 404, body: { ok: false, error: 'not found' } };
    return { status: out.status, json: async () => out.body } as any;
  };
  const { signer } = makeTestKey(OWNER_A);
  const provider: any = {
    connect: async () => OWNER_A,
    requestAccounts: async () => [OWNER_A],
    getSelectedChain: async () => GENESIS,
    signMessage: async (accountAddress: string, message: string) =>
      signMessage(AccountAddress.fromBase58(accountAddress), message, signer as never),
    on: () => provider,
    removeListener: () => provider,
  };
  const c = createWalletConnection({ fetchFn, detectProvider: async () => provider });
  // No session yet: throws session_unavailable and makes no request.
  const before = requests.length;
  let threw = '';
  try {
    await c.authenticatedJson('/api/wallets?owner=' + encodeURIComponent(OWNER_A));
  } catch (e) {
    threw = (e as Error).message;
  }
  eq(threw, WalletErrors.SESSION_UNAVAILABLE, 'throws session_unavailable without a session');
  eq(requests.length, before, 'no request made without a session');
  // Full pair flow, then the authenticated fetch sends the bearer token.
  eq(await c.connect(), true, 'pair flow succeeds');
  eq(c.getState(), 'session-active', 'session active');
  const res = await c.authenticatedJson('/api/wallets?owner=' + encodeURIComponent(OWNER_A));
  eq(res.status, 200, 'authenticated read 200');
  const walletReq = requests.find((q) => q.url.includes('/api/wallets'));
  ok(walletReq !== undefined, 'wallet request recorded');
  eq(walletReq!.init.headers.authorization, `Bearer sess-1.${'b'.repeat(64)}`, 'bearer token sent');
  // The token never appears in the page-visible context.
  notOk(JSON.stringify(c.getContext()).includes('b'.repeat(64)), 'secret not in the context');
  notOk(JSON.stringify(c.getContext()).includes(`sess-1.${'b'.repeat(64)}`), 'full token not in the context');
  c.dispose();
});

// ── 8. page wiring (verbatim HTML checks) ──────────────────────────────────

test('18. page sends the session with wallet reads and renders a reconnect state on 401', async () => {
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'prototype-v5-6.html'), 'utf8');
  ok(html.includes('function walletApiJson(path, init, timeoutMs'), 'walletApiJson helper exists');
  ok(html.includes("await walletApiJson('/api/wallets?owner='"), 'list fetch uses the authenticated helper');
  ok(html.includes("await walletApiJson('/api/wallet?walletId='"), 'detail fetch uses the authenticated helper');
  ok(html.includes('function fetchAgentWallet(walletId)'), 'detail fetch keeps its name');
  ok(html.includes('Your owner session expired or was revoked — reconnect your Concordium Wallet'), '401 renders a reconnect state');
  ok(html.includes("if (m === 'session_unavailable')"), 'session_unavailable has a plain-language message');
  // Sol S6 redesign: loadAgentWallets() now renders four-status copy;
  // the no-wallet disconnected state reads as below (the deployed
  // single line '... to see your agent wallets.' no longer exists).
  ok(html.includes('No wallet connected — connect your Concordium Wallet from the header first.'), 'disconnected state unchanged');
});

// ═══ runner ═════════════════════════════════════════════════════════════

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
if (rig) await rig.close();
console.log(`\nwallet-api-auth: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
