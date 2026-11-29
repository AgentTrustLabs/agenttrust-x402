/**
 * Owner authorization is separate from provider pairing.
 * Real HTTP handler + real SQLite stores + real SDK signatures over fixture keys.
 * No broadcast, no funding, no transaction, no mutation of staging/VPS state.
 */
import { createServer, type AddressInfo } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { eq, ok, notOk } from './helpers.mjs';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { FileWalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager } from '../src/pairing/agenticWallet.js';
import { ProvisioningStore } from '../src/pairing/agentProvisioning.js';
import { createPersistentStores } from '../src/pairing/persistentStores.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { RecoveryIncidentStore } from '../src/pairing/recoveryModel.js';
import { createPairingHandler } from '../src/pairing/server.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const PROVIDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SPONSOR = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const RECOVERY = '22'.repeat(32);

const tests: Array<[string, () => Promise<void>]> = [];
const test = (n: string, f: () => Promise<void>) => tests.push([n, f]);

interface Key { signer: { sign(d: ArrayBuffer): Promise<{ 0: { 0: string } }>; getSignatureCount(): bigint }; info: ReturnType<typeof makeFakeAccountInfo> }
function keyFor(address: string): Key {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  return {
    signer: {
      async sign(d: ArrayBuffer) { return { 0: { 0: edSign(null, Buffer.from(d), privateKey).toString('hex') } }; },
      getSignatureCount() { return 1n; },
    },
    info: makeFakeAccountInfo({ address, verifyKey: rawPub }),
  };
}
async function sign(address: string, key: Key, message: string) {
  return signMessage(AccountAddress.fromBase58(address), message, key.signer as never);
}

interface Rig {
  port: number;
  keys: Map<string, Key>;
  pairing: PairingStore;
  mgr: AgenticWalletManager;
  keyStore: FileWalletKeyStore;
  close: () => Promise<void>;
}
async function openRig(): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), 'owner-auth-'));
  const s = createPersistentStores(dir);
  const walletStore = new WalletStore({ path: join(dir, 'wallets.db') });
  const keyStore = new FileWalletKeyStore(join(dir, 'agent-keys'));
  const provisioningStore = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
  const pairing = new PairingStore({ now: () => 1_000_000_000_000 });
  const keys = new Map<string, Key>([[OWNER, keyFor(OWNER)], [PROVIDER, keyFor(PROVIDER)], [SPONSOR, keyFor(SPONSOR)]]);
  const pc = pairing.issueChallenge('1004', CAIP2);
  const psig = await sign(PROVIDER, keys.get(PROVIDER)!, pc.message);
  const paired = await pairing.verifyAndPair({
    agentId: '1004', walletAddress: PROVIDER, challengeId: pc.id, signature: psig,
    accountInfo: keys.get(PROVIDER)!.info as never, network: CAIP2,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
  });
  ok(paired.ok, 'provider pairing seeded');
  const mgr = new AgenticWalletManager({
    store: walletStore, keyStore, permissions: s.permissions, pairingStore: pairing,
    provisioningStore, now: () => 1_000_000_000_000,
    incidentStore: new RecoveryIncidentStore({ memory: true }),
  });
  const http = createServer(createPairingHandler({
    store: pairing, session: new WalletSession(),
    config: { network: CAIP2, defaultAgentId: '1004', genesisHash: GENESIS, providerAccount: PROVIDER, ownerPrimaryAccount: OWNER },
    getAccountInfo: async (a) => keys.get(a)?.info ?? null,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
    permissions: s.permissions, sessions: s.sessions, walletManager: mgr,
    ownerAuthorizations: s.ownerAuthorizations,
  }));
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
  const port = (http.address() as AddressInfo).port;
  return { port, keys, pairing, mgr, keyStore, close: async () => {
    await new Promise<void>((r) => http.close(() => r()));
    provisioningStore.close(); walletStore.close(); s.close(); rmSync(dir, { recursive: true, force: true });
  } };
}

async function api(port: number, path: string, body?: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text(); let json: any;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json };
}

async function ownerChallenge(r: Rig, owner = OWNER, agentId = '1004', action?: string) {
  const ch = await api(r.port, '/api/owner/challenge', { ownerWalletAddress: owner, agentId, ...(action ? { action } : {}) });
  ok(ch.status === 200, JSON.stringify(ch.json));
  return ch.json;
}
async function authorize(r: Rig, owner = OWNER, action?: string) {
  const ch = await ownerChallenge(r, owner, '1004', action);
  const sig = await sign(owner, r.keys.get(owner)!, ch.message);
  return api(r.port, '/api/owner/authorize', { ownerWalletAddress: owner, agentId: '1004', challengeId: ch.challengeId, signature: sig });
}
async function provision(r: Rig, owner = OWNER, challengeId?: string, signature?: unknown) {
  if (challengeId === undefined) {
    const ch = await api(r.port, '/api/wallet/challenge', { ownerWalletAddress: owner, agentId: '1004' });
    ok(ch.status === 200, JSON.stringify(ch.json));
    const sig = await sign(owner, r.keys.get(owner)!, ch.json.message);
    return api(r.port, '/api/wallet/provision', { ownerWalletAddress: owner, agentId: '1004', challengeId: ch.json.challengeId, signature: sig });
  }
  return api(r.port, '/api/wallet/provision', { ownerWalletAddress: owner, agentId: '1004', challengeId, signature });
}

test('01. provider pairing active; owner unauthorized initially; config distinguishes roles', async () => {
  const r = await openRig();
  try {
    eq(r.pairing.listPairings('1004').filter((p) => p.state === 'paired' && p.walletAddress === PROVIDER).length, 1, 'provider paired');
    const st = await api(r.port, `/api/owner/authorization?walletAddress=${encodeURIComponent(OWNER)}&agentId=1004`);
    eq(st.status, 200, 'status ok'); eq(st.json.authorized, false, 'owner not authorized');
    const cfg = await api(r.port, '/api/config');
    eq(cfg.json.providerAccount, PROVIDER, 'provider advertised'); eq(cfg.json.ownerPrimaryAccount, OWNER, 'owner advertised');
  } finally { await r.close(); }
});

test('02. owner authorization succeeds; provider pairing stays active; idempotent retry', async () => {
  const r = await openRig();
  try {
    const res = await authorize(r);
    eq(res.status, 200, JSON.stringify(res.json)); eq(res.json.authorized, true, 'authorized');
    const retry = await authorize(r);
    eq(retry.status, 200, 'retry ok');
    eq(r.pairing.listPairings('1004').filter((p) => p.state === 'paired' && p.walletAddress === PROVIDER).length, 1, 'provider pairing preserved');
  } finally { await r.close(); }
});

test('03. provider and sponsor cannot authorize as owner', async () => {
  const r = await openRig();
  try {
    for (const wrong of [PROVIDER, SPONSOR]) {
      const ch = await api(r.port, '/api/owner/challenge', { ownerWalletAddress: wrong, agentId: '1004' });
      ok(ch.status !== 200, `${wrong.slice(0, 8)} refused at challenge`);
      eq(ch.json.error, 'owner_account_mismatch', 'reason');
      const st = await api(r.port, `/api/owner/authorization?walletAddress=${encodeURIComponent(wrong)}&agentId=1004`);
      eq(st.json.authorized, false, 'not authorized');
    }
  } finally { await r.close(); }
});

test('04. wrong agent / replay / wrong signer refused', async () => {
  const r = await openRig();
  try {
    const ch = await ownerChallenge(r, OWNER, '1005');
    const sig = await sign(OWNER, r.keys.get(OWNER)!, ch.message);
    const wrongAgent = await api(r.port, '/api/owner/authorize', { ownerWalletAddress: OWNER, agentId: '1004', challengeId: ch.challengeId, signature: sig });
    eq(wrongAgent.status, 422, 'wrong agent refused');
    const ch2 = await ownerChallenge(r);
    const sig2 = await sign(OWNER, r.keys.get(OWNER)!, ch2.message);
    const okRes = await api(r.port, '/api/owner/authorize', { ownerWalletAddress: OWNER, agentId: '1004', challengeId: ch2.challengeId, signature: sig2 });
    eq(okRes.status, 200, 'first accepted');
    const replay = await api(r.port, '/api/owner/authorize', { ownerWalletAddress: OWNER, agentId: '1004', challengeId: ch2.challengeId, signature: sig2 });
    eq(replay.status, 422, 'replay refused'); eq(replay.json.error, 'challenge_used', 'reason');
    const ch3 = await ownerChallenge(r);
    const otherSig = await sign(OWNER, r.keys.get(PROVIDER)!, ch3.message);
    const badSig = await api(r.port, '/api/owner/authorize', { ownerWalletAddress: OWNER, agentId: '1004', challengeId: ch3.challengeId, signature: otherSig });
    eq(badSig.status, 422, 'wrong signer refused');
  } finally { await r.close(); }
});

test('05. provisioning blocked before owner authorization; works after; one wallet on retry', async () => {
  const r = await openRig();
  try {
    const blocked = await provision(r);
    eq(blocked.status, 403, 'blocked'); eq(blocked.json.error, 'owner_not_authorized', 'reason');
    const auth = await authorize(r); eq(auth.status, 200, 'authorized');
    const first = await provision(r);
    eq(first.status, 200, JSON.stringify(first.json)); eq(first.json.created, true, 'created');
    const walletId = String(first.json.wallet.walletId);
    eq(String(first.json.wallet.ownerWalletAddress), OWNER, 'owner bound');
    eq(String(first.json.wallet.network), CAIP2, 'Testnet');
    ok(r.keyStore.has(walletId), 'dedicated key stored');
    const rec = r.mgr.get(walletId)!;
    notOk([OWNER, PROVIDER, SPONSOR, RECOVERY].includes(String(rec.signingPublicKeyHex).toLowerCase()), 'dedicated sender key');
    const second = await provision(r);
    eq(second.status, 200, 'retry ok'); eq(second.json.created, false, 'no duplicate'); eq(String(second.json.wallet.walletId), walletId, 'same wallet id');
  } finally { await r.close(); }
});

test('06. owner revoke leaves provider pairing and agent wallet intact', async () => {
  const r = await openRig();
  try {
    eq((await authorize(r)).status, 200, 'authorized');
    const first = await provision(r); eq(first.status, 200, 'wallet created');
    const walletId = String(first.json.wallet.walletId);
    const ch = await ownerChallenge(r, OWNER, '1004', 'revoke');
    eq(ch.action, 'owner_revoke', 'revoke action');
    const sig = await sign(OWNER, r.keys.get(OWNER)!, ch.message);
    const rev = await api(r.port, '/api/owner/revoke', { ownerWalletAddress: OWNER, agentId: '1004', challengeId: ch.challengeId, signature: sig });
    eq(rev.status, 200, 'revoked'); eq(rev.json.revoked, true, 'changed');
    const st = await api(r.port, `/api/owner/authorization?walletAddress=${encodeURIComponent(OWNER)}&agentId=1004`);
    eq(st.json.authorized, false, 'owner authorization gone');
    eq(r.pairing.listPairings('1004').filter((p) => p.state === 'paired' && p.walletAddress === PROVIDER).length, 1, 'provider pairing intact');
    ok(r.keyStore.has(walletId), 'Agent A key intact');
    ok(r.mgr.get(walletId) !== undefined, 'Agent A record intact');
  } finally { await r.close(); }
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name} — ${(e as Error).message}`); }
}
console.log(`\nagent-a-owner-authorization: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
