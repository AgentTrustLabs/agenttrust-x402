/**
 * Agent-wallet signing routes tests (`src/pairing/server.ts`).
 *
 * Exercises the embedded-wallet approval page's HTTP surface over a real
 * loopback socket: `POST /api/agent-wallet/request` (validates and mints
 * a single-use approval token) and `POST /api/agent-wallet/decision`
 * (explicit approval signs through the manager boundary; rejection and
 * token replay are refused). Also proves the approval page itself is
 * served, and that the routes fail closed when no signing context is
 * wired.
 *
 * No network beyond loopback, no chain, no broadcast. Keys are generated
 * in-test.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/embedded-wallet-server.test.mts
 */

import { eq, ok, notOk } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AccountAddress, AccountTransactionV1, signMessage, Transaction } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { deriveCredentialSigningKey } from '../src/pairing/hdDerivation.js';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { VaultKeyStore } from '../src/pairing/embeddedVault.js';
import { deriveCredentialSigningKey } from '../src/pairing/hdDerivation.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { createEmbeddedWalletContext, managerSignerPort } from '../src/pairing/embeddedWalletContext.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const NOW_MS = 1_000_000_000_000;
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AGENT_ACCOUNT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const PAY_TO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const ORIGIN = 'http://127.0.0.1:4518';
const SESSION = 'server-test-session';

// DENY-by-default policy double: an unscripted decide() returns DENY
// policy_not_found, never ALLOW. Scripted ALLOWs echo the live request.
let serverPolicySeq = 0;
class ServerPolicyDouble {
  decideCalls: Array<Record<string, unknown>> = [];
  private script: Array<'ALLOW' | { deny: string }> = [];
  isAvailable() { return true; }
  scriptAllow() { this.script.push('ALLOW'); }
  scriptDeny(reasonCode: string) { this.script.push({ deny: reasonCode }); }
  decide(req: Record<string, unknown>): Record<string, unknown> {
    this.decideCalls.push(req);
    const next = this.script.shift();
    serverPolicySeq += 1;
    const base = {
      decisionId: `dec_test_${serverPolicySeq}`, policyId: null, policyVersion: null,
      agentId: req.agentId as string, runtimeId: (req.runtimeId as string) ?? null,
      action: req.action as string, resource: req.resource as string, network: req.network as string,
      amountMicroCcd: (req.amountMicroCcd as string) ?? null, recipient: (req.recipient as string) ?? null,
      approvalId: null, decidedAt: 1700000000, digest: 'dd'.repeat(32),
    };
    if (next === undefined) return { ...base, result: 'DENY', reasonCode: 'policy_not_found' };
    if (next === 'ALLOW') return { ...base, result: 'ALLOW', reasonCode: 'allowed' };
    return { ...base, result: 'DENY', reasonCode: next.deny };
  }
}

function makeTestKey(address = OWNER) {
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

function validTx() {
  return {
    version: 1,
    header: {
      sender: AGENT_ACCOUNT, nonce: 7, expiry: 1_000_000_000 + 300,
      executionEnergyAmount: 300, numSignatures: 1,
      sponsor: { account: FEE_PAYER, numSignatures: 1 },
    },
    payload: { type: 'transfer', toAddress: PAY_TO, amount: '500' },
    signatures: { sender: {}, sponsor: {} },
  };
}


function digestOfTx(tx: ReturnType<typeof validTx>): Buffer {
  const signable = Transaction.signableFromJSON(tx as never);
  const unsigned = Transaction.preFinalized(signable as never);
  return Buffer.from(AccountTransactionV1.signDigest(unsigned as never));
}

interface ServerHandle {
  port: number;
  close: () => Promise<void>;
}

async function startServer(deps: Parameters<typeof createPairingHandler>[0]): Promise<ServerHandle> {
  const server = createServer(createPairingHandler(deps, {
    staticHandler: (req, res) => {
      if (req.method === 'GET' && req.url === '/agent-wallet.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(readFileSync(new URL('../signing-site/agent-wallet.html', import.meta.url)));
        return true;
      }
      return false;
    },
  }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function api(port: number, path: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? extraHeaders : { 'content-type': 'application/json', ...(extraHeaders ?? {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

function makeVaultSession() {
  const sessions = new SessionManager();
  const { token } = sessions.createSession({ walletAddress: OWNER, agentId: 'agent-1', network: CAIP2, pairingId: SESSION });
  return { sessions, token, vaultAuth: { authorization: `Bearer ${token}` } };
}

async function buildManager() {
  const pairing = new PairingStore({ now: () => NOW_MS });
  const c = pairing.issueChallenge('agent-1', CAIP2);
  const { signer, accountInfo } = makeTestKey(OWNER);
  const sig = await signMessage(AccountAddress.fromBase58(OWNER), c.message, signer as never);
  await pairing.verifyAndPair({
    agentId: 'agent-1', walletAddress: OWNER, challengeId: c.id, signature: sig,
    accountInfo: accountInfo as never, network: CAIP2,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
  });
  const permissions = new PermissionManager({ now: () => NOW_MS });
  const mgr = new AgenticWalletManager({
    store: new WalletStore({ path: ':memory:' }), keyStore: new InMemoryWalletKeyStore(),
    permissions, pairingStore: pairing, now: () => NOW_MS,
  });
  const challenge = createWalletChallenge({ ownerWalletAddress: OWNER, agentId: 'agent-1', network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, signer as never);
  const p = await mgr.provision({
    ownerWalletAddress: OWNER, agentId: 'agent-1', network: CAIP2, genesisHash: GENESIS, pairingId: 'p1',
    challenge, signature, accountInfo: accountInfo as never,
  });
  if (!p.ok) throw new Error(`provision failed: ${(p as { reason?: string }).reason ?? 'unknown'}`);
  const wallet = (p as { wallet: { walletId: string; signingPublicKeyHex: string } }).wallet;
  mgr.recordFunding(wallet.walletId, 1_000_000n, AGENT_ACCOUNT);
  const grantChallenge = permissions.issueChallenge({ walletAddress: OWNER, agentId: 'agent-1', network: CAIP2, action: 'grant' });
  const grantSig = await signMessage(AccountAddress.fromBase58(OWNER), grantChallenge.message, signer as never);
  await permissions.grantPermission({
    walletAddress: OWNER, agentId: 'agent-1', network: CAIP2, pairingId: 'p1',
    limits: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
    recipientAllowlist: null, policy: 'bounded_auto',
    challenge: grantChallenge, signature: grantSig, accountInfo: accountInfo as never,
  });
  return { mgr, wallet, signingPublicKeyHex: wallet.signingPublicKeyHex };
}

async function buildServer() {
  const { mgr, wallet, signingPublicKeyHex } = await buildManager();
  const policy = new ServerPolicyDouble();
  const ctx = createEmbeddedWalletContext({
    allowedOrigins: [ORIGIN],
    sessionId: SESSION,
    walletId: wallet.walletId,
    expectedSender: AGENT_ACCOUNT,
    signer: managerSignerPort(mgr, {
      walletId: wallet.walletId, agentId: 'agent-1', ownerWalletAddress: OWNER, network: CAIP2,
    }),
    now: () => NOW_MS,
    policy: policy as never,
    agentId: 'agent-1',
    ownerWalletAddress: OWNER,
    network: CAIP2,
  });
  const session = new WalletSession();
  const store = new PairingStore({ now: () => NOW_MS });
  const sessions = new SessionManager();
  const owner = sessions.createSession({ walletAddress: OWNER, agentId: 'agent-1', network: CAIP2, pairingId: SESSION });
  const ownerAuth = { authorization: `Bearer ${owner.token}` };
  const h = await startServer({
    store,
    session,
    sessions,
    config: { network: CAIP2, defaultAgentId: '1004' },
    getAccountInfo: async () => null,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    agentWallet: { context: ctx },
  });
  return { h, mgr, wallet, signingPublicKeyHex, policy, ownerAuth };
}

// Test-only seed (BIP39 test-vector bytes) and vault builder: same wallet
// provisioning as buildManager, but the keys live in a VaultKeyStore
// sealed under a test-only passphrase generated here — never a real
// operator passphrase.
const VAULT_SEED_HEX = 'c55257c360c07c72029aebc1b53c05ed0362ada38ead3e3e9efa3708e53495531f09a6987599d18264c1e1c92f2cf141630c7a3c4ab7c81b2f001698e7463b04';

async function buildVaultManager() {
  const root = mkdtempSync(join(tmpdir(), 'vault-signing-test-'));
  const vault = new VaultKeyStore(root);
  const pass = randomBytes(16).toString('hex');
  const k = deriveCredentialSigningKey(Buffer.from(VAULT_SEED_HEX, 'hex'), { credentialIndex: 0, keyIndex: 0 });
  vault.unlock(pass);
  vault.stageNextKey(k.privateKeySeed, k.publicKeyHex, k.path);
  const pairing = new PairingStore({ now: () => NOW_MS });
  const c = pairing.issueChallenge('agent-1', CAIP2);
  const { signer, accountInfo } = makeTestKey(OWNER);
  const sig = await signMessage(AccountAddress.fromBase58(OWNER), c.message, signer as never);
  await pairing.verifyAndPair({
    agentId: 'agent-1', walletAddress: OWNER, challengeId: c.id, signature: sig,
    accountInfo: accountInfo as never, network: CAIP2,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
  });
  const permissions = new PermissionManager({ now: () => NOW_MS });
  const mgr = new AgenticWalletManager({
    store: new WalletStore({ path: ':memory:' }), keyStore: vault,
    permissions, pairingStore: pairing, now: () => NOW_MS,
  });
  const challenge = createWalletChallenge({ ownerWalletAddress: OWNER, agentId: 'agent-1', network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, signer as never);
  const p = await mgr.provision({
    ownerWalletAddress: OWNER, agentId: 'agent-1', network: CAIP2, genesisHash: GENESIS, pairingId: 'p1',
    challenge, signature, accountInfo: accountInfo as never,
  });
  if (!p.ok) throw new Error(`vault provision failed: ${(p as { reason?: string }).reason ?? 'unknown'}`);
  const wallet = (p as { wallet: { walletId: string; signingPublicKeyHex: string } }).wallet;
  mgr.recordFunding(wallet.walletId, 1_000_000n, AGENT_ACCOUNT);
  const grantChallenge = permissions.issueChallenge({ walletAddress: OWNER, agentId: 'agent-1', network: CAIP2, action: 'grant' });
  const grantSig = await signMessage(AccountAddress.fromBase58(OWNER), grantChallenge.message, signer as never);
  await permissions.grantPermission({
    walletAddress: OWNER, agentId: 'agent-1', network: CAIP2, pairingId: 'p1',
    limits: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
    recipientAllowlist: null, policy: 'bounded_auto',
    challenge: grantChallenge, signature: grantSig, accountInfo: accountInfo as never,
  });
  return { mgr, wallet, signingPublicKeyHex: wallet.signingPublicKeyHex, vault, pass, root };
}

async function buildVaultServer(extraDeps: Record<string, unknown> = {}) {
  const { mgr, wallet, signingPublicKeyHex, vault, pass, root } = await buildVaultManager();
  const policy = new ServerPolicyDouble();
  const ctx = createEmbeddedWalletContext({
    allowedOrigins: [ORIGIN],
    sessionId: SESSION,
    walletId: wallet.walletId,
    expectedSender: AGENT_ACCOUNT,
    signer: managerSignerPort(mgr, {
      walletId: wallet.walletId, agentId: 'agent-1', ownerWalletAddress: OWNER, network: CAIP2,
    }),
    now: () => NOW_MS,
    policy: policy as never,
    agentId: 'agent-1',
    ownerWalletAddress: OWNER,
    network: CAIP2,
  });
  const session = new WalletSession();
  const store = new PairingStore({ now: () => NOW_MS });
  const { sessions, vaultAuth, token } = makeVaultSession();
  const h = await startServer({
    store,
    session,
    sessions,
    config: { network: CAIP2, defaultAgentId: '1004' },
    getAccountInfo: async () => null,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    vault,
    walletManager: mgr,
    ...extraDeps,
    agentWallet: { context: ctx },
  });
  return { h, mgr, wallet, signingPublicKeyHex, vault, pass, root, vaultAuth, ownerToken: token, policy };
}

test('01. request → approve → signed transaction, verified against the wallet key', async () => {
  const { h, mgr, wallet, signingPublicKeyHex, policy, ownerAuth } = await buildServer();
  policy.scriptAllow();
  try {
    const req = await api(h.port, '/api/agent-wallet/request', {
      origin: ORIGIN, requestId: 'req-1', sessionId: SESSION, nonce: 'nonce-1', txJson: validTx(),
    });
    eq(req.status, 200, 'request status');
    eq(req.json.ok, true, 'request ok');
    eq(req.json.approvalRequired, true, 'approval required');
    eq(req.json.summary.energy, 635, 'summary energy');
    eq(req.json.summary.feeEstimateMicroCcd, null, 'no fee provider wired -> estimate null, never a hardcoded rate');
    eq(req.json.summary.feeEstimateSource, 'unavailable', 'fee source unavailable');
    ok(typeof req.json.approvalToken === 'string', 'token minted');
    const dec = await api(h.port, '/api/agent-wallet/decision', {
      approvalToken: req.json.approvalToken, requestHash: req.json.requestHash, decision: 'approve',
    }, ownerAuth);
    eq(dec.status, 200, 'decision status');
    eq(dec.json.ok, true, 'decision ok');
    eq(dec.json.response.approved, true, 'approved');
    const tx = dec.json.response.signedTransaction as Record<string, unknown>;
    const signable = Transaction.signableFromJSON(tx as never);
    const info = makeFakeAccountInfo({ address: AGENT_ACCOUNT, verifyKey: signingPublicKeyHex });
    const valid = await Transaction.verifySignature(
      signable,
      (tx['signatures'] as Record<string, unknown>)['sender'],
      {
        accountThreshold: info.accountThreshold,
        accountCredentials: info.accountCredentials,
        accountAddress: info.accountAddress,
      },
    );
    eq(valid, true, 'signed transaction verifies');
    eq(mgr.events(wallet.walletId).filter((e) => e.event === 'wallet_signed').length, 1, 'one signing event');
  } finally {
    await h.close();
  }
});

test('02. rejection signs nothing; the token cannot be reused', async () => {
  const { h, mgr, wallet, ownerAuth } = await buildServer();
  try {
    const req = await api(h.port, '/api/agent-wallet/request', {
      origin: ORIGIN, requestId: 'req-1', sessionId: SESSION, nonce: 'nonce-1', txJson: validTx(),
    });
    eq(req.status, 200, 'request ok');
    const dec = await api(h.port, '/api/agent-wallet/decision', {
      approvalToken: req.json.approvalToken, requestHash: req.json.requestHash, decision: 'reject',
    }, ownerAuth);
    eq(dec.status, 200, 'decision status');
    eq(dec.json.response.approved, false, 'rejected');
    eq(dec.json.response.reason, 'user_rejected', 'reason');
    eq(mgr.events(wallet.walletId).filter((e) => e.event === 'wallet_signed').length, 0, 'nothing signed');
    const replay = await api(h.port, '/api/agent-wallet/decision', {
      approvalToken: req.json.approvalToken, requestHash: req.json.requestHash, decision: 'approve',
    }, ownerAuth);
    eq(replay.status, 422, 'replayed token refused');
    eq(replay.json.error, 'unknown_approval_token', 'reason');
  } finally {
    await h.close();
  }
});

test('03. wrong origin, wrong session, and replayed nonce are refused', async () => {
  const { h } = await buildServer();
  try {
    const badOrigin = await api(h.port, '/api/agent-wallet/request', {
      origin: 'https://example.com', requestId: 'req-1', sessionId: SESSION, nonce: 'nonce-1', txJson: validTx(),
    });
    eq(badOrigin.status, 422, 'bad origin status');
    eq(badOrigin.json.error, 'origin_not_allowed', 'reason');
    const badSession = await api(h.port, '/api/agent-wallet/request', {
      origin: ORIGIN, requestId: 'req-1', sessionId: 'session-2', nonce: 'nonce-1', txJson: validTx(),
    });
    eq(badSession.json.error, 'session_mismatch', 'session reason');
    const first = await api(h.port, '/api/agent-wallet/request', {
      origin: ORIGIN, requestId: 'req-1', sessionId: SESSION, nonce: 'nonce-1', txJson: validTx(),
    });
    eq(first.status, 200, 'first request ok');
    const replay = await api(h.port, '/api/agent-wallet/request', {
      origin: ORIGIN, requestId: 'req-2', sessionId: SESSION, nonce: 'nonce-1', txJson: validTx(),
    });
    eq(replay.status, 422, 'replayed nonce status');
    eq(replay.json.error, 'nonce_replayed', 'replay reason');
  } finally {
    await h.close();
  }
});

test('04. routes fail closed when no signing context is wired', async () => {
  const session = new WalletSession();
  const store = new PairingStore({ now: () => NOW_MS });
  const sessions = new SessionManager();
  const owner = sessions.createSession({ walletAddress: OWNER, agentId: 'agent-1', network: CAIP2, pairingId: SESSION });
  const h = await startServer({
    store,
    session,
    sessions,
    config: { network: CAIP2, defaultAgentId: '1004' },
    getAccountInfo: async () => null,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
  });
  try {
    const req = await api(h.port, '/api/agent-wallet/request', {
      origin: ORIGIN, requestId: 'req-1', sessionId: SESSION, nonce: 'nonce-1', txJson: validTx(),
    });
    eq(req.status, 503, 'request fails closed');
    eq(req.json.error, 'agent_wallet_unavailable', 'reason');
    const dec = await api(h.port, '/api/agent-wallet/decision', {
      approvalToken: '00'.repeat(32), requestHash: '00'.repeat(32), decision: 'approve',
    }, { authorization: `Bearer ${owner.token}` });
    eq(dec.status, 503, 'decision fails closed');
  } finally {
    await h.close();
  }
});

test('05. the approval page is served', async () => {
  const { h } = await buildServer();
  try {
    const res = await fetch(`http://127.0.0.1:${h.port}/agent-wallet.html`);
    eq(res.status, 200, 'page status');
    const text = await res.text();
    ok(text.includes('Agent Wallet Approval'), 'page title');
    ok(text.includes('agent-wallet-context.js'), 'page loads the context script');
    notOk(/privateKey|mnemonic|seed phrase/i.test(text), 'page contains no key material references');
  } finally {
    await h.close();
  }
});

test('06. /api/config carries the owner primary account (null when unconfigured + override)', async () => {
  const { h } = await buildServer();
  try {
    const cfg = await api(h.port, '/api/config');
    eq(cfg.status, 200, 'config status');
    eq(cfg.json.ok, true, 'config ok');
    eq(cfg.json.network, CAIP2, 'network');
    eq(cfg.json.defaultAgentId, '1004', 'default agent id');
    // No static default: an unconfigured owner is null (fail closed),
    // never another account reported as the owner.
    eq(cfg.json.ownerPrimaryAccount, null, 'owner primary account is null when unconfigured');
    // A config override wins over the default.
    const session = new WalletSession();
    const store = new PairingStore({ now: () => NOW_MS });
    const h2 = await startServer({
      store,
      session,
      config: { network: CAIP2, defaultAgentId: '1500', ownerPrimaryAccount: OWNER },
      getAccountInfo: async () => null,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    });
    try {
      const cfg2 = await api(h2.port, '/api/config');
      eq(cfg2.json.defaultAgentId, '1500', 'override default agent id');
      eq(cfg2.json.ownerPrimaryAccount, OWNER, 'override owner primary account');
    } finally {
      await h2.close();
    }
  } finally {
    await h.close();
  }
});

test('07. vault routes: status, unlock, lock — and fail closed without a vault', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vault-server-test-'));
  try {
    const vault = new VaultKeyStore(root);
    const session = new WalletSession();
    const store = new PairingStore({ now: () => NOW_MS });
    const { sessions, vaultAuth } = makeVaultSession();
    const h = await startServer({
      store,
      session,
      sessions,
      config: { network: CAIP2, defaultAgentId: '1004' },
      getAccountInfo: async () => null,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
      vault,
    });
    try {
      const before = await api(h.port, '/api/vault/status');
      eq(before.status, 200, 'status ok');
      eq(before.json.locked, true, 'starts locked');
      const unauth = await api(h.port, '/api/vault/unlock', { passphrase: 'vault-test-passphrase' });
      eq(unauth.status, 401, 'unlock without a session is refused');
      const unauthLock = await api(h.port, '/api/vault/lock', {});
      eq(unauthLock.status, 401, 'lock without a session is refused');
      const empty = await api(h.port, '/api/vault/unlock', { passphrase: '' }, vaultAuth);
      eq(empty.status, 400, 'empty passphrase refused');
      const unlocked = await api(h.port, '/api/vault/unlock', { passphrase: 'vault-test-passphrase' }, vaultAuth);
      eq(unlocked.status, 200, 'unlock ok');
      eq(unlocked.json.locked, false, 'unlocked');
      const after = await api(h.port, '/api/vault/status');
      eq(after.json.locked, false, 'status unlocked');
      const locked = await api(h.port, '/api/vault/lock', {}, vaultAuth);
      eq(locked.status, 200, 'lock ok');
      eq(locked.json.locked, true, 'locked again');
    } finally {
      await h.close();
    }
    // No vault wired: the routes fail closed with vault_unavailable.
    const session2 = new WalletSession();
    const store2 = new PairingStore({ now: () => NOW_MS });
    const h2 = await startServer({
      store: store2,
      session: session2,
      config: { network: CAIP2, defaultAgentId: '1004' },
      getAccountInfo: async () => null,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    });
    try {
      const s = await api(h2.port, '/api/vault/status');
      eq(s.status, 503, 'status fails closed');
      eq(s.json.error, 'vault_unavailable', 'reason');
      const u = await api(h2.port, '/api/vault/unlock', { passphrase: 'x' });
      eq(u.status, 503, 'unlock fails closed');
      const l = await api(h2.port, '/api/vault/lock', {});
      eq(l.status, 503, 'lock fails closed');
    } finally {
      await h2.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('08. vault status answers the lock boolean only', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vault-server-test-'));
  try {
    const vault = new VaultKeyStore(root);
    const session = new WalletSession();
    const store = new PairingStore({ now: () => NOW_MS });
    const h = await startServer({
      store,
      session,
      config: { network: CAIP2, defaultAgentId: '1004' },
      getAccountInfo: async () => null,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
      vault,
    });
    try {
      const s = await api(h.port, '/api/vault/status');
      eq(Object.keys(s.json).sort().join(','), 'locked,ok', 'status carries only ok + locked');
      notOk(JSON.stringify(s.json).includes(root), 'status leaks no vault path');
    } finally {
      await h.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('09. vault unlock validates the passphrase against the sealed files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vault-server-test-'));
  try {
    // Fresh test vault, sealed with a passphrase generated by this test.
    const pass = randomBytes(16).toString('hex');
    const wrong = randomBytes(16).toString('hex');
    const vault = new VaultKeyStore(root);
    const k = deriveCredentialSigningKey(
      Buffer.from('c55257c360c07c72029aebc1b53c05ed0362ada38ead3e3e9efa3708e53495531f09a6987599d18264c1e1c92f2cf141630c7a3c4ab7c81b2f001698e7463b04', 'hex'),
      { credentialIndex: 0, keyIndex: 0 },
    );
    vault.unlock(pass);
    vault.stageNextKey(k.privateKeySeed, k.publicKeyHex, k.path);
    vault.ensure('w_http');
    const vaultFile = join(root, 'w_http.vault.json');
    const before = readFileSync(vaultFile, 'utf8');
    const session = new WalletSession();
    const store = new PairingStore({ now: () => NOW_MS });
    const { sessions, vaultAuth } = makeVaultSession();
    const h = await startServer({
      store,
      session,
      sessions,
      config: { network: CAIP2, defaultAgentId: '1004' },
      getAccountInfo: async () => null,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
      vault,
    });
    try {
      // Starts unlocked (seeded above): a wrong passphrase is refused
      // and the vault stays unlocked with the sealed key intact.
      const denied = await api(h.port, '/api/vault/unlock', { passphrase: wrong }, vaultAuth);
      eq(denied.status, 422, 'wrong passphrase refused while unlocked');
      eq(denied.json.error, 'vault_unlock_failed', 'reason');
      const stillOpen = await api(h.port, '/api/vault/status');
      eq(stillOpen.json.locked, false, 'still unlocked after refused unlock');
      eq(readFileSync(vaultFile, 'utf8'), before, 'vault file bytes unchanged');
      // Locked: a wrong passphrase is refused and the vault stays locked.
      const locked = await api(h.port, '/api/vault/lock', {}, vaultAuth);
      eq(locked.status, 200, 'lock ok');
      eq(locked.json.locked, true, 'locked');
      const deniedLocked = await api(h.port, '/api/vault/unlock', { passphrase: wrong }, vaultAuth);
      eq(deniedLocked.status, 422, 'wrong passphrase refused while locked');
      const stillLocked = await api(h.port, '/api/vault/status');
      eq(stillLocked.json.locked, true, 'stays locked after refused unlock');
      // Repeated wrong attempts do not damage the sealed file.
      const deniedAgain = await api(h.port, '/api/vault/unlock', { passphrase: randomBytes(16).toString('hex') }, vaultAuth);
      eq(deniedAgain.status, 422, 'second wrong passphrase refused');
      eq(readFileSync(vaultFile, 'utf8'), before, 'vault file bytes unchanged after repeated refusals');
      // The right passphrase still opens the vault afterwards.
      const reopened = await api(h.port, '/api/vault/unlock', { passphrase: pass }, vaultAuth);
      eq(reopened.status, 200, 'correct passphrase unlocks');
      eq(reopened.json.locked, false, 'unlocked');
      const after = await api(h.port, '/api/vault/status');
      eq(after.json.locked, false, 'status unlocked');
    } finally {
      await h.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('10. vault-backed signing: unlock signs, lock refuses, unlock restores', async () => {
  const { h, mgr, wallet, signingPublicKeyHex, vault, pass, root, vaultAuth , policy } = await buildVaultServer();
  policy.scriptAllow();
  policy.scriptAllow();
  policy.scriptAllow();
  try {
    const signedBefore = await api(h.port, '/api/vault/status');
    eq(signedBefore.json.locked, false, 'starts unlocked (builder unlocked it to provision)');
    // Signing works while unlocked.
    const req = await api(h.port, '/api/agent-wallet/request', {
      origin: ORIGIN, requestId: 'req-1', sessionId: SESSION, nonce: 'nonce-1', txJson: validTx(),
    });
    eq(req.status, 200, 'request ok');
    const dec = await api(h.port, '/api/agent-wallet/decision', {
      approvalToken: req.json.approvalToken, requestHash: req.json.requestHash, decision: 'approve',
    }, vaultAuth);
    eq(dec.json.response.approved, true, 'approved while unlocked');
    const tx = dec.json.response.signedTransaction as Record<string, unknown>;
    const signable = Transaction.signableFromJSON(tx as never);
    const info = makeFakeAccountInfo({ address: AGENT_ACCOUNT, verifyKey: signingPublicKeyHex });
    eq(await Transaction.verifySignature(signable, (tx['signatures'] as Record<string, unknown>)['sender'], {
      accountThreshold: info.accountThreshold,
      accountCredentials: info.accountCredentials,
      accountAddress: info.accountAddress,
    }), true, 'signed transaction verifies');
    const directTx = validTx();
    const direct = mgr.signDigest({
      walletId: wallet.walletId, agentId: 'agent-1', ownerWalletAddress: OWNER, network: CAIP2,
      digest: digestOfTx(directTx), transaction: directTx, params: { recipient: PAY_TO, amountMicroCcd: '500', context: 'embedded-wallet' },
    });
    eq(direct.ok, true, 'manager signs while unlocked');
    const signedWhileUnlocked = mgr.events(wallet.walletId).filter((e) => e.event === 'wallet_signed').length;
    // Lock: status flips and every signing path refuses.
    const locked = await api(h.port, '/api/vault/lock', {}, vaultAuth);
    eq(locked.status, 200, 'lock ok');
    eq(locked.json.locked, true, 'lock reports locked');
    const statusLocked = await api(h.port, '/api/vault/status');
    eq(statusLocked.json.locked, true, 'status locked');
    const directLockedTx = validTx();
    const directLocked = mgr.signDigest({
      walletId: wallet.walletId, agentId: 'agent-1', ownerWalletAddress: OWNER, network: CAIP2,
      digest: digestOfTx(directLockedTx), transaction: directLockedTx, params: { recipient: PAY_TO, amountMicroCcd: '500', context: 'embedded-wallet' },
    });
    eq(directLocked.ok, false, 'manager refuses while locked');
    eq((directLocked as { reason?: string }).reason, 'vault_locked', 'manager reason');
    const req2 = await api(h.port, '/api/agent-wallet/request', {
      origin: ORIGIN, requestId: 'req-2', sessionId: SESSION, nonce: 'nonce-2', txJson: validTx(),
    });
    eq(req2.status, 200, 'request still mints while locked');
    const dec2 = await api(h.port, '/api/agent-wallet/decision', {
      approvalToken: req2.json.approvalToken, requestHash: req2.json.requestHash, decision: 'approve',
    }, vaultAuth);
    eq(dec2.status, 200, 'decision answers');
    eq(dec2.json.response.approved, false, 'not approved while locked');
    eq(dec2.json.response.reason, 'vault_locked', 'decision reason');
    eq(mgr.events(wallet.walletId).filter((e) => e.event === 'wallet_signed').length, signedWhileUnlocked, 'no new signing event while locked');
    // Unlock restores signing with the same key — no half-open state.
    const unlocked = await api(h.port, '/api/vault/unlock', { passphrase: pass }, vaultAuth);
    eq(unlocked.status, 200, 'unlock ok');
    eq(unlocked.json.locked, false, 'unlock reports unlocked');
    const statusUnlocked = await api(h.port, '/api/vault/status');
    eq(statusUnlocked.json.locked, false, 'status unlocked');
    eq(vault.isUnlocked(), true, 'store unlocked');
    const req3 = await api(h.port, '/api/agent-wallet/request', {
      origin: ORIGIN, requestId: 'req-3', sessionId: SESSION, nonce: 'nonce-3', txJson: validTx(),
    });
    const dec3 = await api(h.port, '/api/agent-wallet/decision', {
      approvalToken: req3.json.approvalToken, requestHash: req3.json.requestHash, decision: 'approve',
    }, vaultAuth);
    eq(dec3.json.response.approved, true, 'approved again after unlock');
  } finally {
    await h.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('11. an approval token minted before the lock cannot sign after it', async () => {
  const { h, mgr, wallet, root, vaultAuth , policy } = await buildVaultServer();
  policy.scriptAllow();
  try {
    const req = await api(h.port, '/api/agent-wallet/request', {
      origin: ORIGIN, requestId: 'req-1', sessionId: SESSION, nonce: 'nonce-1', txJson: validTx(),
    });
    eq(req.status, 200, 'request ok');
    const token = req.json.approvalToken as string;
    const requestHash = req.json.requestHash as string;
    ok(typeof token === 'string' && token.length > 0, 'token minted while unlocked');
    const locked = await api(h.port, '/api/vault/lock', {}, vaultAuth);
    eq(locked.json.locked, true, 'locked');
    const dec = await api(h.port, '/api/agent-wallet/decision', { approvalToken: token, requestHash, decision: 'approve' }, vaultAuth);
    eq(dec.status, 200, 'decision answers');
    eq(dec.json.response.approved, false, 'old token cannot sign after lock');
    eq(dec.json.response.reason, 'vault_locked', 'reason');
    eq(mgr.events(wallet.walletId).filter((e) => e.event === 'wallet_signed').length, 0, 'nothing signed');
    // The token was consumed by the attempt: replay is unknown, not a second signing.
    const replay = await api(h.port, '/api/agent-wallet/decision', { approvalToken: token, requestHash, decision: 'approve' }, vaultAuth);
    eq(replay.status, 422, 'replayed token refused');
    eq(replay.json.error, 'unknown_approval_token', 'reason');
    const status = await api(h.port, '/api/vault/status');
    eq(status.json.locked, true, 'status still locked');
  } finally {
    await h.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('12. wrong passphrase via the API fails without leaking anything', async () => {
  const { h, mgr, wallet, signingPublicKeyHex, pass, root, vaultAuth } = await buildVaultServer();
  try {
    const wrong = randomBytes(16).toString('hex');
    // Wrong passphrase while unlocked: refused, stays unlocked.
    const denied = await api(h.port, '/api/vault/unlock', { passphrase: wrong }, vaultAuth);
    eq(denied.status, 422, 'wrong passphrase refused while unlocked');
    eq(denied.json.error, 'vault_unlock_failed', 'reason');
    const deniedBody = JSON.stringify(denied.json);
    notOk(deniedBody.includes(wrong), 'response never echoes the wrong passphrase');
    notOk(deniedBody.includes(pass), 'response never echoes the right passphrase');
    notOk(deniedBody.includes(signingPublicKeyHex), 'response never carries key material');
    const stillOpen = await api(h.port, '/api/vault/status');
    eq(stillOpen.json.locked, false, 'still unlocked after refused unlock');
    // Wrong passphrase while locked: refused, stays locked.
    await api(h.port, '/api/vault/lock', {}, vaultAuth);
    const deniedLocked = await api(h.port, '/api/vault/unlock', { passphrase: wrong }, vaultAuth);
    eq(deniedLocked.status, 422, 'wrong passphrase refused while locked');
    const stillLocked = await api(h.port, '/api/vault/status');
    eq(stillLocked.json.locked, true, 'stays locked');
    const directLockedTx = validTx();
    const directLocked = mgr.signDigest({
      walletId: wallet.walletId, agentId: 'agent-1', ownerWalletAddress: OWNER, network: CAIP2,
      digest: digestOfTx(directLockedTx), transaction: directLockedTx, params: { recipient: PAY_TO, amountMicroCcd: '500', context: 'embedded-wallet' },
    });
    eq((directLocked as { reason?: string }).reason, 'vault_locked', 'signing still refused');
    // Right passphrase still opens afterwards.
    const unlocked = await api(h.port, '/api/vault/unlock', { passphrase: pass }, vaultAuth);
    eq(unlocked.status, 200, 'right passphrase opens after refusals');
    eq(unlocked.json.locked, false, 'unlocked');
  } finally {
    await h.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('13. approval fee estimate comes from live chain parameters; a failing provider is unavailable, never a guess', async () => {
  const params = { euroPerEnergy: { numerator: '1', denominator: '100000' }, microGTUPerEuro: { numerator: '250000', denominator: '1' } };
  const live = await buildVaultServer({ getChainParameters: async () => params });
  try {
    const req = await api(live.h.port, '/api/agent-wallet/request', { origin: ORIGIN, requestId: 'req-fee', sessionId: SESSION, nonce: 'nonce-fee', txJson: validTx() });
    eq(req.status, 200, 'request ok');
    // energy 635 NRG: 635 * (1/100000 EUR/NRG) * 250000 microCCD/EUR = 1587.5 -> ceil 1588
    eq(req.json.summary.feeEstimateMicroCcd, '1588', 'live-parameter fee estimate');
    eq(req.json.summary.feeEstimateSource, 'live-chain-parameters', 'fee source named');
  } finally {
    await live.h.close();
    rmSync(live.root, { recursive: true, force: true });
  }
  const dead = await buildVaultServer({ getChainParameters: async () => { throw new Error('node down'); } });
  try {
    const req = await api(dead.h.port, '/api/agent-wallet/request', { origin: ORIGIN, requestId: 'req-fee2', sessionId: SESSION, nonce: 'nonce-fee2', txJson: validTx() });
    eq(req.status, 200, 'request still answers when the fee read fails');
    eq(req.json.summary.feeEstimateMicroCcd, null, 'estimate null on node failure');
    eq(req.json.summary.feeEstimateSource, 'unavailable', 'source unavailable on node failure');
  } finally {
    await dead.h.close();
    rmSync(dead.root, { recursive: true, force: true });
  }
});

test('14. vault gate: a session must be live, unrevoked, unexpired, and the configured owner', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ew-owner-gate-'));
  try {
    const vault = new VaultKeyStore(root);
    vault.unlock('owner-gate-passphrase');
    const session = new WalletSession();
    const store = new PairingStore({ now: () => NOW_MS });
    let nowMs = NOW_MS;
    const sessions = new SessionManager({ now: () => nowMs, ttlSeconds: 60 });
    const mint = (walletAddress: string) => sessions.createSession({ walletAddress, agentId: '1004', network: CAIP2, pairingId: 'gate' }).token;
    const ownerToken = mint(OWNER);
    const otherToken = mint('3o2gOtherOperatorAccountThatIsNotTheOwner111111111111111111');
    const h = await startServer({
      store,
      session,
      sessions,
      config: { network: CAIP2, defaultAgentId: '1004', ownerPrimaryAccount: OWNER },
      getAccountInfo: async () => null,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
      vault,
    });
    try {
      const auth = (token: string) => ({ authorization: `Bearer ${token}` });
      eq((await api(h.port, '/api/vault/unlock', { passphrase: 'owner-gate-passphrase' })).status, 401, 'no session is refused');
      eq((await api(h.port, '/api/vault/unlock', { passphrase: 'owner-gate-passphrase' }, { authorization: 'Bearer not-a-token' })).status, 401, 'malformed token is refused');
      eq((await api(h.port, '/api/vault/unlock', { passphrase: 'owner-gate-passphrase' }, auth(otherToken))).status, 403, 'a live session for another account is refused');
      eq((await api(h.port, '/api/vault/unlock', { passphrase: 'owner-gate-passphrase' }, auth(otherToken))).json.error, 'owner_mismatch', 'names the mismatch');
      eq(vault.isUnlocked(), true, 'the refused attempts left the vault as it was (unlocked by the builder)');
      eq((await api(h.port, '/api/vault/lock', {}, auth(otherToken))).status, 403, 'lock is refused for another account too');
      const ok = await api(h.port, '/api/vault/unlock', { passphrase: 'owner-gate-passphrase' }, auth(ownerToken));
      eq(ok.status, 200, 'the configured owner session is accepted');
      eq(ok.json.locked, false, 'unlocked');
      // Revocation: the same token stops working immediately.
      const id = ownerToken.split('.')[0]!;
      sessions.revokeSession(id);
      eq((await api(h.port, '/api/vault/lock', {}, auth(ownerToken))).status, 401, 'a revoked session is refused');
      // Expiry: a fresh owner token dies at its TTL without a restart.
      const fresh = mint(OWNER);
      nowMs += 61_000;
      const expired = await api(h.port, '/api/vault/lock', {}, auth(fresh));
      eq(expired.status, 401, 'an expired session is refused');
      eq(expired.json.error, 'session_expired', 'names expiry');
      // Lock with a live owner session immediately stops signing.
      nowMs = NOW_MS;
      const live = mint(OWNER);
      eq((await api(h.port, '/api/vault/lock', {}, auth(live))).status, 200, 'lock accepted for the owner');
      eq(vault.isUnlocked(), false, 'locked');
      eq((await api(h.port, '/api/vault/status')).json.locked, true, 'status reports locked (signing paths refuse from here; see tests 10-12)');
      eq((await api(h.port, '/api/vault/unlock', { passphrase: 'owner-gate-passphrase' }, auth(live))).status, 200, 'owner can unlock again');
    } finally {
      await h.close();
      vault.lock();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('15. wallet serialisation carries the six-stage lifecycle from record + vault attestation', async () => {
  const { h, wallet, root, ownerToken } = await buildVaultServer();
  const auth = { Authorization: `Bearer ${ownerToken}` };
  try {
    const list = await api(h.port, `/api/wallets?owner=${OWNER}`, undefined, auth);
    eq(list.status, 200, 'list ok');
    const w = (list.json.wallets as Array<Record<string, unknown>>).find((x) => x['walletId'] === wallet.walletId);
    ok(w !== undefined, 'provisioned wallet listed');
    const lc = w!['lifecycle'] as { stages: Array<{ id: string; met: boolean }>; ready: boolean; firstUnmet: string | null };
    ok(lc !== undefined && Array.isArray(lc.stages), 'lifecycle present');
    eq(JSON.stringify(lc.stages.map((s) => s.id)), JSON.stringify(['KEYPAIR_CREATED', 'VAULT_STORED', 'ACCOUNT_PROVISIONED', 'ON_CHAIN', 'FUNDED', 'TRANSACTION_READY']), 'six stages in order');
    const met = Object.fromEntries(lc.stages.map((s) => [s.id, s.met]));
    eq(met['KEYPAIR_CREATED'], true, 'signing key generated');
    eq(met['VAULT_STORED'], true, 'sealed vault file attested by has()');
    eq(met['ACCOUNT_PROVISIONED'], true, 'funding bound an account address');
    eq(met['FUNDED'], true, 'record funding is funded');
    eq(met['ON_CHAIN'], false, 'not deployed yet — never upgraded by the keypair alone');
    eq(met['TRANSACTION_READY'], false, 'not transaction-ready');
    eq(lc.ready, false, 'ready false');
    eq(lc.firstUnmet, 'ON_CHAIN', 'first unmet stage named');
    eq(w!['recoveryCredentialStatus'], 'not_installed', 'recovery status serialised');
    const detail = await api(h.port, `/api/wallet?walletId=${wallet.walletId}`, undefined, auth);
    const dw = detail.json.wallet as { lifecycle?: { ready: boolean } };
    eq(dw.lifecycle?.ready, false, 'detail route carries the same lifecycle');
  } finally {
    await h.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('16. policy DENY refuses the decision before signing and the token survives', async () => {
  const { h, policy, ownerAuth } = await buildServer();
  try {
    const req = await api(h.port, '/api/agent-wallet/request', {
      origin: ORIGIN, requestId: 'req-1', sessionId: SESSION, nonce: 'nonce-1', txJson: validTx(),
    });
    eq(req.status, 200, 'request minted');
    const token = req.json.approvalToken as string;
    const requestHash = req.json.requestHash as string;
    policy.scriptDeny('policy_not_found');
    const denied = await api(h.port, '/api/agent-wallet/decision', { approvalToken: token, requestHash, decision: 'approve' }, ownerAuth);
    eq(denied.status, 403, 'denied: ' + JSON.stringify(denied.json));
    eq(denied.json.error, 'policy_denied', 'policy_denied');
    eq(policy.decideCalls.length, 1, 'decide called once');
    // The token stays live: after the policy is fixed, the same token signs.
    policy.scriptAllow();
    const approved = await api(h.port, '/api/agent-wallet/decision', { approvalToken: token, requestHash, decision: 'approve' }, ownerAuth);
    eq(approved.status, 200, 'retry after policy fix signs: ' + JSON.stringify(approved.json));
  } finally { await h.close(); }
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
console.log(`\nembedded-wallet-server: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
