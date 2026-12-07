/**
 * Owner-scoped wallet/activity read authorization (PR1).
 *
 * Every wallet / balance / activity / approvals read on the pairing server
 * requires a live pairing bearer session and answers only for the owner
 * bound to it. Query hints (owner, wallet, walletId, address, agent) are
 * never authority: another owner's id is refused (403 owner_mismatch on
 * hint routes), and a wallet id belonging to another owner is
 * indistinguishable from one that does not exist (404 wallet_not_found).
 * Two synthetic owners, two agents, real HTTP routes, no production data.
 * Offline: account info is a fixture; nothing is signed or broadcast.
 */

import { eq, ok } from './helpers.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPairingHandler } from '../src/pairing/server.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { WalletStore, type WalletRecord } from '../src/pairing/walletStore.js';
import { ProvisioningStore } from '../src/pairing/agentProvisioning.js';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => { tests.push([name, fn]); };

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
// Two independent synthetic owners (valid Concordium-shaped addresses).
const OWNER_A = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const OWNER_B = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SENDER_A = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const SENDER_B = '2wRX9xQzK3mN7pL5sT8vY1aBcDeFgHijKlMnOpQrStUvWxYz1234';

function walletRecord(walletId: string, owner: string, agentId: string, sender: string): WalletRecord {
  return {
    walletId,
    agentId,
    ownerWalletAddress: owner,
    network: CAIP2,
    genesisHash: GENESIS,
    accountAddress: sender,
    signingPublicKeyHex: 'aa'.repeat(32),
    status: 'active',
    fundingStatus: 'funded',
    balanceMicroCcd: '1000',
    createdAt: 1700000000,
    updatedAt: 1700000000,
    deploymentStatus: 'deployed',
    recoveryCredentialStatus: 'installed',
    credentialIndex: 1,
    threshold: 1,
    pendingSigningPublicKeyHex: null,
    recoveryPublicKeyHex: 'bb'.repeat(32),
    agentCredentialId: null,
    recoveryCredentialId: null,
    recoveryIdentityCredentialIndex: null,
  };
}

interface Stack {
  dir: string;
  port: number;
  tokenA: string;
  tokenB: string;
  close: () => Promise<void>;
}

async function buildStack(): Promise<Stack> {
  const dir = mkdtempSync(join(tmpdir(), 'owner-scoped-'));
  const store = new PairingStore({ backend: undefined } as never);
  const perms = new PermissionManager({});
  const walletStore = new WalletStore({ path: ':memory:' });
  walletStore.save(walletRecord('w_ownerA', OWNER_A, '1004', SENDER_A), 'created', 'test');
  walletStore.save(walletRecord('w_ownerB', OWNER_B, '1500', SENDER_B), 'created', 'test');
  const sessions = new SessionManager();
  const tokenA = sessions.createSession({ walletAddress: OWNER_A, agentId: '1004', network: CAIP2, pairingId: 'pa' }).token;
  const tokenB = sessions.createSession({ walletAddress: OWNER_B, agentId: '1500', network: CAIP2, pairingId: 'pb' }).token;
  const accounts = new Map<string, unknown>([
    [SENDER_A, makeFakeAccountInfo({})],
    [SENDER_B, makeFakeAccountInfo({})],
    [OWNER_A, makeFakeAccountInfo({})],
    [OWNER_B, makeFakeAccountInfo({})],
  ]);
  const provisioning = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
  const walletManager = {
    listByOwner: (o: string) => walletStore.listByOwner(o),
    get: (id: string) => walletStore.get(id),
    events: (id: string, n: number) => walletStore.events(id, n),
  } as never;
  const handler = createPairingHandler({
    store,
    session: new WalletSession(),
    sessions,
    config: { network: CAIP2, defaultAgentId: '1004', genesisHash: GENESIS },
    getAccountInfo: async (a: string) => (accounts.get(a) as never) ?? null,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }) as never,
    permissions: perms,
    walletManager,
    provisioning,
  } as never);
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    dir, port, tokenA, tokenB,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      perms.close();
      provisioning.close();
      walletStore.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function get(s: Stack, path: string, token?: string, raw?: boolean) {
  const res = await fetch(`http://127.0.0.1:${s.port}${path}`, {
    headers: token === undefined ? undefined : raw ? { Authorization: token } : { Authorization: `Bearer ${token}` },
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

test('01. no session and invalid session are 401 on every scoped read', async () => {
  const s = await buildStack();
  try {
    const routes = [
      `/api/wallets?owner=${OWNER_A}`,
      `/api/wallet?walletId=w_ownerA`,
      `/api/wallet/provisioning?walletId=w_ownerA`,
      `/api/wallet/balance?walletId=w_ownerA`,
      `/api/wallet/balance?address=${SENDER_A}`,
      `/api/activity?wallet=${OWNER_A}`,
      `/api/approvals?wallet=${OWNER_A}&agent=1004`,
    ];
    for (const r of routes) {
      const anon = await get(s, r);
      eq(anon.status, 401, `no session 401: ${r}`);
      const bad = await get(s, r, 'not-a-token', true);
      eq(bad.status, 401, `garbage bearer 401: ${r}`);
      const bad2 = await get(s, r, 'deadbeef'.repeat(8) + '.' + 'a'.repeat(43), true);
      eq(bad2.status, 401, `unknown session 401: ${r}`);
    }
  } finally { await s.close(); }
});

test('02. owner A reads own wallet, list, balance, provisioning-shaped reads', async () => {
  const s = await buildStack();
  try {
    const list = await get(s, `/api/wallets?owner=${OWNER_A}`, s.tokenA);
    eq(list.status, 200, 'own list 200');
    eq((list.body.wallets as any[]).length, 1, 'one own wallet');
    eq(list.body.wallets[0].walletId, 'w_ownerA', 'own wallet id');
    const det = await get(s, '/api/wallet?walletId=w_ownerA', s.tokenA);
    eq(det.status, 200, 'own detail 200');
    eq(det.body.wallet.walletId, 'w_ownerA', 'own detail id');
    ok((det.body.events as any[]).length >= 1, 'own events present');
    const bal = await get(s, '/api/wallet/balance?walletId=w_ownerA', s.tokenA);
    eq(bal.status, 200, 'own balance by walletId 200');
    eq(bal.body.walletId, 'w_ownerA', 'balance walletId');
    const balAddr = await get(s, `/api/wallet/balance?address=${SENDER_A}`, s.tokenA);
    eq(balAddr.status, 200, 'own balance by owned sender address 200');
    const prov = await get(s, '/api/wallet/provisioning?walletId=w_ownerA', s.tokenA);
    eq(prov.status, 200, 'own provisioning 200');
    const act = await get(s, `/api/activity?wallet=${OWNER_A}`, s.tokenA);
    eq(act.status, 200, 'own activity 200');
    const app = await get(s, `/api/approvals?wallet=${OWNER_A}&agent=1004`, s.tokenA);
    eq(app.status, 200, 'own approvals 200');
  } finally { await s.close(); }
});

test('03. owner B cannot read owner A wallet list, detail, provisioning or balance', async () => {
  const s = await buildStack();
  try {
    const list = await get(s, `/api/wallets?owner=${OWNER_A}`, s.tokenB);
    eq(list.status, 403, 'foreign owner hint 403');
    eq(list.body.error, 'owner_mismatch', 'owner_mismatch body');
    const det = await get(s, '/api/wallet?walletId=w_ownerA', s.tokenB);
    eq(det.status, 404, 'foreign wallet detail 404');
    eq(det.body.error, 'wallet_not_found', 'wallet_not_found body');
    const prov = await get(s, '/api/wallet/provisioning?walletId=w_ownerA', s.tokenB);
    eq(prov.status, 404, 'foreign provisioning 404');
    const balW = await get(s, '/api/wallet/balance?walletId=w_ownerA', s.tokenB);
    eq(balW.status, 404, 'foreign balance by walletId 404');
    const balA = await get(s, `/api/wallet/balance?address=${SENDER_A}`, s.tokenB);
    eq(balA.status, 404, 'foreign balance by sender address 404');
    const balO = await get(s, `/api/wallet/balance?address=${OWNER_A}`, s.tokenB);
    eq(balO.status, 404, 'foreign balance by owner address 404');
  } finally { await s.close(); }
});

test('04. changing hints cannot bypass: owner param, wallet param, agent param', async () => {
  const s = await buildStack();
  try {
    // B session, A owner hint -> only B data or refusal, never A's.
    const act = await get(s, `/api/activity?wallet=${OWNER_A}`, s.tokenB);
    eq(act.status, 403, 'foreign activity hint 403');
    const app = await get(s, `/api/approvals?wallet=${OWNER_A}&agent=1004`, s.tokenB);
    eq(app.status, 403, 'foreign approvals hint 403');
    // A session with no hints still gets only A's activity.
    const actOwn = await get(s, '/api/activity', s.tokenA);
    eq(actOwn.status, 200, 'hintless activity 200');
    for (const e of actOwn.body.events as any[]) {
      ok(e.walletAddress === OWNER_A, 'activity contains only session owner events');
    }
    // B's own reads still work (legitimate caller unaffected).
    const listB = await get(s, `/api/wallets?owner=${OWNER_B}`, s.tokenB);
    eq(listB.status, 200, 'B own list 200');
    eq(listB.body.wallets[0].walletId, 'w_ownerB', 'B own wallet');
  } finally { await s.close(); }
});

test('05. unknown wallet is indistinguishable from another owner\'s wallet', async () => {
  const s = await buildStack();
  try {
    const ghost = await get(s, '/api/wallet?walletId=w_does_not_exist', s.tokenA);
    const foreign = await get(s, '/api/wallet?walletId=w_ownerB', s.tokenA);
    eq(ghost.status, 404, 'unknown wallet 404');
    eq(foreign.status, 404, 'foreign wallet 404');
    eq(JSON.stringify(ghost.body), JSON.stringify(foreign.body), 'identical bodies: existence not leaked');
    const ghostBal = await get(s, '/api/wallet/balance?walletId=w_does_not_exist', s.tokenA);
    eq(ghostBal.status, 404, 'unknown balance wallet 404');
    eq(ghostBal.body.error, 'wallet_not_found', 'same error code');
  } finally { await s.close(); }
});

test('06. session from another manager is 401 (no default-owner fallback)', async () => {
  const s = await buildStack();
  try {
    const sessions = new SessionManager();
    const token = sessions.createSession({ walletAddress: OWNER_A, agentId: '1004', network: CAIP2, pairingId: 'px' }).token;
    // A session from a DIFFERENT manager is unknown to this server.
    const res = await get(s, `/api/wallets?owner=${OWNER_A}`, token);
    eq(res.status, 401, 'foreign-manager session 401');
  } finally { await s.close(); }
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log('ok   ' + name); }
  catch (e) { failed++; console.error('FAIL ' + name + ': ' + (e instanceof Error ? e.message : String(e))); }
}
console.log(`owner-scoped-reads: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
