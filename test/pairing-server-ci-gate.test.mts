/**
 * CI gate (Phase 4): the worktree pairing server ALONE serves every route
 * the frontend calls. One in-process server over loopback, TEST keys only
 * (fresh Ed25519 keys; no live wallet, no live grant, no payment).
 *
 * Coverage:
 *  - GET /api/config returns provider/owner fields (D1 port).
 *  - D2 constants: OWNER_PRIMARY_WALLET is 3o2g..., the retired 3dX7...
 *    payTo is never an owner and is rejected as a provider recipient.
 *  - GET /api/session, /api/wallets, /api/wallet 401 without a session.
 *  - connect -> verify -> pair returns a T3 session; the session then
 *    resolves identity and lists the owner's agent wallets.
 *  - Owner-authorization routes: challenge -> authorize -> read -> revoke,
 *    with a 422 owner_account_mismatch for a non-owner wallet (D2 grantor
 *    check, SOURCE-OF-TRUTH §D).
 *  - GET /api/discovery returns enrichment from the worktree route (G1):
 *    with a store wired every agent gets a resolved verdict (authorized /
 *    not_authorized) and authorizationEnriched is true; with no store wired
 *    every agent is 'unknown' and authorizationEnriched is false — never a
 *    hardcoded claim.
 *  - No route the frontend calls 404s.
 *  - GET /api/status keeps the legacy snapshot public and marked
 *    deprecated, and reports the validated T3 session with a bearer (R-L01).
 *  - D2 launcher legs (real launcher spawn): missing
 *    AGENTTRUST_OWNER_PRIMARY_ACCOUNT refuses startup; an unbindable
 *    account (3dX7...) refuses startup on the role-table assertion; a
 *    bindable account passes the D2 gate (failure, if any, is later).
 */
import { createServer, type AddressInfo } from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, sign as edSign, randomBytes } from 'node:crypto';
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
import { RecoveryIncidentStore } from '../src/pairing/recoveryModel.js';
import { OwnerAuthorizationStore } from '../src/pairing/ownerAuthorization.js';
import { createPairingHandler, type PairingServerDeps } from '../src/pairing/server.js';
import { OWNER_PRIMARY_WALLET, RETIRED_HISTORICAL_PAY_TO, PROVIDER_PAY_TO, isOwnerPrimary, providerPayToProblem } from '../src/core/walletRoles.js';
import { buildMockFetch, OWNER_3O2G, OWNER_4DWN } from './fixtures/wallet-discovery-fixtures.mjs';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
// Rig owner: a TEST fixture address (fresh Ed25519 key below, never a live
// key). Same convention as wallet-api-auth's OWNER_A.
const OWNER = OWNER_4DWN;
const PAY_TO_TEST = '4MyVHYbRkAU6fqQsoSDzni6mrVz1KEvhDJoMVmDmrCgPBD8b7S';
const REAL_OWNER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const NOW_MS = 1_000_000_000_000;
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const LAUNCHER = join(REPO_ROOT, 'scripts/pairing-server.mts');
const TSX = join(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs');

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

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

type TestKey = ReturnType<typeof makeTestKey>;

async function sign(owner: string, message: string, key: TestKey) {
  return signMessage(AccountAddress.fromBase58(owner), message, key.signer as never);
}

interface Rig {
  dir: string;
  port: number;
  ownerAuth: OwnerAuthorizationStore;
  ownerKey: TestKey;
  bearer: string;
  baseDeps: PairingServerDeps;
  close: () => Promise<void>;
}

async function seedPairing(store: PairingStore, walletAddress: string, agentId: string) {
  const c = store.issueChallenge(agentId, CAIP2);
  const { signer, accountInfo } = makeTestKey(walletAddress);
  const sig = await signMessage(AccountAddress.fromBase58(walletAddress), c.message, signer as never);
  const r = await store.verifyAndPair({
    agentId, walletAddress, challengeId: c.id, signature: sig, accountInfo: accountInfo as never,
    network: CAIP2, verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
  });
  if (!r.ok) throw new Error(`seed pairing ${walletAddress} agent ${agentId} failed: ${(r as { reason?: string }).reason}`);
}

async function openRig(): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), 'pairing-ci-gate-'));
  const s = createPersistentStores(dir);
  const walletStore = new WalletStore({ path: join(dir, 'wallets.db') });
  const keyStore = new FileWalletKeyStore(join(dir, 'agent-keys'));
  const provisioningStore = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
  const pairing = new PairingStore({ now: () => NOW_MS });
  const ownerKey = makeTestKey(OWNER);
  // The launcher wires exactly this store (createPersistentStores'
  // ownerAuthorizations, no store-level allowedOwner — the ROUTE enforces
  // the owner via config.ownerPrimaryAccount).
  const ownerAuth = s.ownerAuthorizations;
  await seedPairing(pairing, OWNER, '1004');
  const mgr = new AgenticWalletManager({
    store: walletStore, keyStore, permissions: s.permissions, pairingStore: pairing,
    provisioningStore, now: () => NOW_MS,
    incidentStore: new RecoveryIncidentStore({ memory: true }),
  });
  // Provision one agent wallet for the rig owner so /api/wallets has a row.
  const challenge = createWalletChallenge({ ownerWalletAddress: OWNER, agentId: '1004', network: CAIP2, action: 'provision' });
  const sig = await sign(OWNER, challenge.message, ownerKey);
  const prov = await mgr.provision({
    ownerWalletAddress: OWNER, agentId: '1004', network: CAIP2, genesisHash: GENESIS, pairingId: 'pairing-ci-gate',
    challenge, signature: sig, accountInfo: ownerKey.accountInfo as never,
  });
  if (!prov.ok) throw new Error(`rig provision failed: ${(prov as { reason?: string }).reason}`);
  const baseDeps: PairingServerDeps = {
    store: s.store,
    session: new WalletSession(),
    config: { network: CAIP2, defaultAgentId: '1004', genesisHash: GENESIS, providerAccount: PAY_TO_TEST, ownerPrimaryAccount: OWNER },
    getAccountInfo: async () => ownerKey.accountInfo as never,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
    permissions: s.permissions,
    sessions: s.sessions,
    walletManager: mgr,
    ownerAuthorizations: ownerAuth,
    discoveryFetch: buildMockFetch('live') as never,
  };
  const http = createServer(createPairingHandler(baseDeps));
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', () => resolve()));
  const port = (http.address() as AddressInfo).port;
  const bearer = s.sessions.createSession({ walletAddress: OWNER, agentId: '1004', network: CAIP2, pairingId: 'pairing-ci-gate' }).token;
  const close = async () => {
    await new Promise<void>((resolve) => http.close(() => resolve()));
    provisioningStore.close();
    s.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, port, ownerAuth, ownerKey, bearer, baseDeps, close };
}

async function startServer(deps: PairingServerDeps): Promise<{ port: number; close: () => Promise<void> }> {
  const http = createServer(createPairingHandler(deps));
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', () => resolve()));
  const port = (http.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((resolve) => http.close(() => resolve())) };
}

async function api(port: number, path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(headers ?? {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json };
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

let rig: Rig | null = null;

test('CI-01. /api/config returns provider/owner fields', async () => {
  rig = await openRig();
  const cfg = await api(rig.port, '/api/config');
  eq(cfg.status, 200, 'config 200');
  eq(cfg.json.ok, true, 'config ok');
  eq(cfg.json.network, CAIP2, 'network');
  eq(cfg.json.defaultAgentId, '1004', 'default agent');
  eq(cfg.json.providerAccount, PAY_TO_TEST, 'provider account');
  eq(cfg.json.ownerPrimaryAccount, OWNER, 'owner primary account');
});

test('CI-02. D2 constants: owner is 3o2g..., retired payTo is never an owner', () => {
  eq(OWNER_PRIMARY_WALLET, REAL_OWNER, 'OWNER_PRIMARY_WALLET is the real owner');
  eq(RETIRED_HISTORICAL_PAY_TO, '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB', 'retired payTo literal');
  notOk(isOwnerPrimary(RETIRED_HISTORICAL_PAY_TO), 'retired payTo is not the owner');
  ok(isOwnerPrimary(REAL_OWNER), 'real owner is the owner');
  ok(providerPayToProblem(RETIRED_HISTORICAL_PAY_TO) !== null, 'retired payTo rejected as provider recipient');
  eq(providerPayToProblem(PROVIDER_PAY_TO), null, 'provider payTo accepted');
});

test('CI-03. session and wallet reads 401 without a session', async () => {
  const s = await api(rig!.port, '/api/session');
  eq(s.status, 401, 'session 401');
  const w = await api(rig!.port, `/api/wallets?owner=${OWNER}`);
  eq(w.status, 401, 'wallets 401');
  eq(w.json.error, 'missing_authorization', 'wallets 401 reason');
  const d = await api(rig!.port, '/api/wallet?walletId=nope');
  eq(d.status, 401, 'wallet detail 401');
});

test('CI-04. connect -> verify -> pair returns a T3 session that lists wallets', async () => {
  const key = rig!.ownerKey;
  const ch = await api(rig!.port, '/api/challenge', { agentId: '1004' });
  eq(ch.status, 200, 'challenge 200');
  eq(ch.json.ok, true, 'challenge ok');
  const sig = await sign(OWNER, ch.json.message, key);
  const ver = await api(rig!.port, '/api/verify', { challengeId: ch.json.challengeId, walletAddress: OWNER, signature: sig });
  eq(ver.status, 200, 'verify 200');
  eq(ver.json.ok, true, 'verified');
  const sig2 = await sign(OWNER, ch.json.message, key);
  const pair = await api(rig!.port, '/api/pair', { agentId: '1004', challengeId: ch.json.challengeId, walletAddress: OWNER, signature: sig2 });
  eq(pair.status, 200, 'pair 200');
  eq(pair.json.ok, true, 'paired');
  ok(pair.json.session?.id && pair.json.session?.secret, 'pair returns a session');
  // The bearer token is the combined `id.secret` form (the pair response
  // carries the two parts separately; the secret alone is not a token).
  const pairToken = `${pair.json.session.id}.${pair.json.session.secret}`;
  const sess = await api(rig!.port, '/api/session', undefined, bearer(pairToken));
  eq(sess.status, 200, 'session resolves');
  eq(sess.json.session.walletAddress, OWNER, 'session identity is the owner');
  const wallets = await api(rig!.port, `/api/wallets?owner=${OWNER}`, undefined, bearer(pairToken));
  eq(wallets.status, 200, 'wallets 200 with session');
  eq(wallets.json.ok, true, 'wallets ok');
  ok(Array.isArray(wallets.json.wallets) && wallets.json.wallets.length >= 1, 'owner wallet listed');
});

test('CI-05. owner challenge -> authorize -> read -> revoke, non-owner 422', async () => {
  const key = rig!.ownerKey;
  const before = await api(rig!.port, `/api/owner/authorization?walletAddress=${OWNER}&agentId=1004`);
  eq(before.status, 200, 'auth read 200');
  eq(before.json.authorized, false, 'not authorized before');
  const wrong = await api(rig!.port, '/api/owner/challenge', { ownerWalletAddress: PAY_TO_TEST, agentId: '1004' });
  eq(wrong.status, 422, 'non-owner challenge 422');
  eq(wrong.json.error, 'owner_account_mismatch', 'grantor check names the mismatch');
  const ch = await api(rig!.port, '/api/owner/challenge', { ownerWalletAddress: OWNER, agentId: '1004' });
  eq(ch.status, 200, 'owner challenge 200');
  eq(ch.json.ok, true, 'owner challenge ok');
  const sig = await sign(OWNER, ch.json.message, key);
  const auth = await api(rig!.port, '/api/owner/authorize', { ownerWalletAddress: OWNER, agentId: '1004', challengeId: ch.json.challengeId, signature: sig });
  eq(auth.status, 200, 'authorize 200');
  eq(auth.json.authorized, true, 'authorized');
  const after = await api(rig!.port, `/api/owner/authorization?walletAddress=${OWNER}&agentId=1004`);
  eq(after.json.authorized, true, 'authorized after');
  const ch2 = await api(rig!.port, '/api/owner/challenge', { ownerWalletAddress: OWNER, agentId: '1004', action: 'revoke' });
  eq(ch2.status, 200, 'revoke challenge 200');
  const sig2 = await sign(OWNER, ch2.json.message, key);
  const rev = await api(rig!.port, '/api/owner/revoke', { ownerWalletAddress: OWNER, agentId: '1004', challengeId: ch2.json.challengeId, signature: sig2 });
  eq(rev.status, 200, 'revoke 200');
  eq(rev.json.revoked, true, 'revoked');
  const gone = await api(rig!.port, `/api/owner/authorization?walletAddress=${OWNER}&agentId=1004`);
  eq(gone.json.authorized, false, 'not authorized after revoke');
});

test('CI-06. discovery enrichment comes from the worktree route (G1)', async () => {
  const noOwner = await api(rig!.port, '/api/discovery');
  eq(noOwner.status, 400, 'discovery needs an owner');
  // Store wired: every agent gets a RESOLVED verdict, so enrichment is true.
  const d1 = await api(rig!.port, `/api/discovery?owner=${OWNER_3O2G}&network=testnet`);
  eq(d1.status, 200, 'discovery 200');
  eq(d1.json.ok, true, 'discovery ok');
  ok(Array.isArray(d1.json.agents) && d1.json.agents.length === 1, 'one agent for 3o2g');
  eq(d1.json.agents[0].tokenId, 1500, 'agent 1500');
  eq(d1.json.authorizationEnriched, true, 'enriched: checker resolves every agent');
  eq(d1.json.agents[0].relationship.authorization, 'not_authorized', 'no record yet -> not_authorized');
  // The rig owner authorized for 1004 flips that agent to authorized.
  rig!.ownerAuth.consumeChallenge('ci-gate-seed');
  const seeded = rig!.ownerAuth.authorize({ walletAddress: OWNER, agentId: '1004', network: CAIP2, challengeId: 'ci-gate-seed' });
  eq(seeded.ok, true, 'seeded authorization');
  const d2 = await api(rig!.port, `/api/discovery?owner=${OWNER}&network=testnet`);
  eq(d2.status, 200, 'discovery 200 after authorize');
  eq(d2.json.authorizationEnriched, true, 'enriched after authorize');
  eq(d2.json.agents[0].tokenId, 1004, 'agent 1004');
  eq(d2.json.agents[0].relationship.authorization, 'authorized', 'agent authorized');
  // No store wired: nothing resolves, enrichment is honestly false.
  const bare = await startServer({ ...rig!.baseDeps, ownerAuthorizations: undefined });
  try {
    const d3 = await api(bare.port, `/api/discovery?owner=${OWNER_3O2G}&network=testnet`);
    eq(d3.status, 200, 'bare discovery 200');
    eq(d3.json.authorizationEnriched, false, 'not enriched without a store');
    eq(d3.json.agents[0].relationship.authorization, 'unknown', 'authorization unknown without a store');
  } finally {
    await bare.close();
  }
});

test('CI-07. no route the frontend calls 404s', async () => {
  const routes: Array<[string, number]> = [
    ['/api/config', 200],
    ['/api/status', 200],
    ['/api/session/health', 200],
    [`/api/discovery?owner=${OWNER_3O2G}&network=testnet`, 200],
    [`/api/owner/authorization?walletAddress=${OWNER}&agentId=1004`, 200],
  ];
  for (const [path, want] of routes) {
    const r = await api(rig!.port, path);
    eq(r.status, want, `${path} -> ${want}`);
    notOk(r.status === 404, `${path} is not a 404`);
  }
});

test('CI-08. /api/status keeps the legacy snapshot public and deprecated, bearer reports the T3 session (R-L01)', async () => {
  const pub = await api(rig!.port, '/api/status');
  eq(pub.status, 200, 'status public');
  ok(typeof pub.json.deprecated === 'string' && pub.json.deprecated.length > 0, 'status marked deprecated');
  eq(pub.json.t3Session, null, 'no T3 session without a bearer');
  const authed = await api(rig!.port, '/api/status', undefined, bearer(rig!.bearer));
  eq(authed.status, 200, 'status with bearer 200');
  eq(authed.json.t3Session?.state, 'active', 'T3 session active');
  eq(authed.json.t3Session?.walletAddress, OWNER, 'T3 session wallet');
});

function spawnLauncher(env: Record<string, string | undefined>): { child: ChildProcess; stdout: () => string; stderr: () => string } {
  const child = spawn(process.execPath, [TSX, LAUNCHER], { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout?.on('data', (d) => { out += String(d); });
  child.stderr?.on('data', (d) => { err += String(d); });
  return { child, stdout: () => out, stderr: () => err };
}

async function waitForExit(child: ChildProcess, ms: number): Promise<number | null> {
  if (child.exitCode !== null) return child.exitCode;
  return new Promise((resolve) => {
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already dead */ } resolve(null); }, ms);
    child.on('exit', (c) => { clearTimeout(t); resolve(c); });
  });
}

function launcherEnv(overrides: Record<string, string | undefined>): Record<string, string | undefined> {
  const dir = mkdtempSync(join(tmpdir(), 'ci-gate-launcher-'));
  const port = 46300 + Math.floor(Math.random() * 500);
  return {
    ...process.env,
    AGENTTRUST_STATE_DB: join(dir, 'pairing-permissions.db'),
    AGENTTRUST_WALLET_DB: join(dir, 'wallets.db'),
    AGENTTRUST_PAIRING_PORT: String(port),
    AGENTTRUST_FACILITATOR_URL: 'http://127.0.0.1:9',
    AGENTTRUST_X402_MOCK_CHAIN: '1',
    AGENTTRUST_X402_ALLOW_MOCK: '1',
    AGENT_SIGNING_SECRET: randomBytes(32).toString('hex'),
    ...overrides,
  };
}

test('CI-09. D2 launcher: missing owner env refuses startup', async () => {
  const env = launcherEnv({});
  delete env['AGENTTRUST_OWNER_PRIMARY_ACCOUNT'];
  const { child, stderr } = spawnLauncher(env);
  try {
    const code = await waitForExit(child, 30_000);
    eq(code, 1, 'exits 1');
    ok(stderr().includes('AGENTTRUST_OWNER_PRIMARY_ACCOUNT is not set'), 'names the missing variable');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
});

test('CI-10. D2 launcher: unbindable owner (retired payTo) refuses startup', async () => {
  const { child, stderr } = spawnLauncher(launcherEnv({ AGENTTRUST_OWNER_PRIMARY_ACCOUNT: RETIRED_HISTORICAL_PAY_TO }));
  try {
    const code = await waitForExit(child, 30_000);
    eq(code, 1, 'exits 1');
    ok(stderr().includes('is not bindable in the identity role table'), 'bindability assertion fires');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
});

test('CI-11. D2 launcher: bindable owner passes the D2 gate', async () => {
  // AGENTTRUST_SIGNING_ALLOWED_UID=0 forces a LATER failure (uid gate) so
  // the test proves D2 passed without waiting for a full startup.
  const { child, stderr } = spawnLauncher(launcherEnv({ AGENTTRUST_OWNER_PRIMARY_ACCOUNT: REAL_OWNER, AGENTTRUST_SIGNING_ALLOWED_UID: '0' }));
  try {
    const code = await waitForExit(child, 30_000);
    eq(code, 1, 'exits 1 at the later uid gate');
    ok(stderr().includes('allowedUid'), 'failure is the uid gate, not D2');
    notOk(stderr().includes('AGENTTRUST_OWNER_PRIMARY_ACCOUNT is not set'), 'no D2 missing-var error');
    notOk(stderr().includes('is not bindable in the identity role table'), 'no D2 bindability error');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
});

// ── runner ────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
const failures: string[] = [];
for (const [name, fn] of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed += 1;
    failures.push(name);
    console.log(`  FAIL ${name}\n       ${String((e as Error)?.message ?? e).replace(/\n/g, '\n       ')}`);
  }
}
if (rig) await rig.close();
console.log(`\npairing-server-ci-gate: ${passed}/${passed + failed} passed, ${failed} failed`);
if (failed > 0) console.log(`failed: ${failures.join(', ')}`);
process.exit(failed ? 1 : 0);
