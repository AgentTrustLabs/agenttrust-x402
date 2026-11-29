/**
 * Permission grant pairing decoupling.
 *
 * The grant endpoint used to require the pairing wallet to equal the grant
 * walletAddress. That conflated the provider wallet (which paired agent 1004)
 * with the owner wallet (which grants the permission). This file pins the
 * decoupling: the agent must be paired (state 'paired'), but the pairing's
 * wallet need not equal the owner's wallet. Ownership is verified by the
 * challenge signature (verifyOwnership) and by the verifyWallet hook
 * (owner wallet record + readiness), not by the pairing's wallet.
 *
 * Identities (Testnet):
 * - OWNER    = 3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf
 * - PROVIDER = 4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d
 * - AGENT_ACCOUNT = 32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E (Agent A sender)
 * - agentId  = '1004'
 *
 * Mocks only: no browser, no real wallet, no node, no transaction. Ownership
 * is verified through the official SDK using locally generated test keys.
 */

import { eq, ok } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { createPairingHandler } from '../src/pairing/server.js';
import {
  createPersistentStores,
  createWalletVerificationHook,
} from '../src/pairing/persistentStores.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { FileWalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { TESTNET_CAIP2, TESTNET_GENESIS_HASH } from '../src/pairing/agentCredentialDeployment.js';
import { WalletSession } from '../src/pairing/walletSession.js';

const CAIP2 = TESTNET_CAIP2;
const GENESIS = TESTNET_GENESIS_HASH;
const OWNER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const PROVIDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const OTHER_OWNER = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
const AGENT_ACCOUNT = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const AGENT_ID = '1004';
const RECOVERY_KEY = '22'.repeat(32);
// Target policy: per-tx 1, daily 10, period 100 per 7 days, expiry +24h.
const BOUNDED_LIMITS = { perTxMicroCcd: '1', dailyMicroCcd: '10', periodMicroCcd: '100', periodSeconds: 604800 };

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

/** Deep equality for object/array results (`eq` in helpers.mjs is strict `!==`). */
function deepEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${label}\n  expected: ${e}\n  actual  : ${a}`);
}

function tmpDir(prefix = 'agenttrust-grant-decoupling-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}
function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

function makeTestKey(address: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      const sig = edSign(null, Buffer.from(digest), privateKey);
      return { 0: { 0: sig.toString('hex') } };
    },
    getSignatureCount() {
      return 1n;
    },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address, verifyKey: rawPub }), rawPub };
}

// ── HTTP harness ─────────────────────────────────────────────────────────────

interface ServerHandle {
  port: number;
  close: () => Promise<void>;
}

async function startServer(deps: Parameters<typeof createPairingHandler>[0]): Promise<ServerHandle> {
  const server = createServer(createPairingHandler(deps));
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise()));
  const port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

interface ApiResult {
  status: number;
  json: any;
}

async function api(
  port: number,
  method: string,
  path: string,
  opts: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<ApiResult> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(opts.headers ?? {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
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

// ── Setup: production factory wiring + real wallet manager ───────────────────

interface DecoupledSetup {
  s: ReturnType<typeof createPersistentStores>;
  h: ServerHandle;
  manager: AgenticWalletManager;
  walletStore: WalletStore;
  keys: Record<string, ReturnType<typeof makeTestKey>>;
}

async function openDecoupledHandler(dir: string): Promise<DecoupledSetup> {
  const walletStore = new WalletStore({ path: join(dir, 'wallets.db') });
  let manager: AgenticWalletManager | null = null;
  const s = createPersistentStores(dir, { verifyWallet: createWalletVerificationHook(() => manager) });
  manager = new AgenticWalletManager({
    store: walletStore,
    keyStore: new FileWalletKeyStore(join(dir, 'agent-keys')),
    permissions: s.permissions,
    pairingStore: s.store,
  });
  const keys: Record<string, ReturnType<typeof makeTestKey>> = {
    [OWNER]: makeTestKey(OWNER),
    [PROVIDER]: makeTestKey(PROVIDER),
    [OTHER_OWNER]: makeTestKey(OTHER_OWNER),
  };
  // Address-aware account info: the handler loads the account for the wallet
  // the grant names, so each test key must resolve to its own account.
  const getAccountInfo = async (address: string) => {
    const k = keys[address];
    return (k ? k.accountInfo : null) as never;
  };
  const h = await startServer({
    store: s.store,
    session: new WalletSession(),
    config: { network: CAIP2, defaultAgentId: AGENT_ID },
    getAccountInfo,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
    permissions: s.permissions,
    sessions: s.sessions,
  });
  return { s, h, manager, walletStore, keys };
}

/** Seed a pairing directly (bypassing HTTP) for (agentId, owner) with that owner's key. */
async function seedPairingDirect(
  setup: DecoupledSetup,
  agentId: string,
  owner: string,
): Promise<string> {
  const k = setup.keys[owner]!;
  const challenge = setup.s.store.issueChallenge(agentId, CAIP2);
  const signature = await signMessage(AccountAddress.fromBase58(owner), challenge.message, k.signer as never);
  const r = await setup.s.store.verifyAndPair({
    agentId,
    walletAddress: owner,
    challengeId: challenge.id,
    signature,
    accountInfo: k.accountInfo as never,
    network: CAIP2,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
  });
  ok(r.ok, `seed pairing ok (${(r as { reason?: string }).reason ?? ''})`);
  return (r as { pairing: { id: string } }).pairing.id;
}

/**
 * Provision the wallet record for (owner, agentId) using the owner-authorized
 * path (ownerAuthorized: true) — the pairing that authorizes provisioning is
 * the provider's pairing, so the legacy pairing-wallet check is replaced by
 * the independently verified owner authorization, exactly as in production.
 */
async function provisionWalletForOwner(
  setup: DecoupledSetup,
  agentId: string,
  owner: string,
  pairingId: string,
): Promise<string> {
  const k = setup.keys[owner]!;
  const challenge = createWalletChallenge({ ownerWalletAddress: owner, agentId, network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(owner), challenge.message, k.signer as never);
  const p = await setup.manager.provision({
    ownerWalletAddress: owner, agentId, network: CAIP2, genesisHash: GENESIS,
    pairingId, challenge, signature, accountInfo: k.accountInfo as never,
    ownerAuthorized: true,
  });
  ok(p.ok, `provision ok (${(p as { reason?: string }).reason ?? ''})`);
  return (p as { wallet: { walletId: string } }).wallet.walletId;
}

/** Advance a provisioned wallet to fully verified + funded (all hook conditions pass). */
function verifyWalletFully(setup: DecoupledSetup, walletId: string): void {
  const funded = setup.manager.recordFunding(walletId, 1_000_000n, AGENT_ACCOUNT);
  ok(funded.ok, 'funding recorded');
  const deployed = setup.manager.recordDeploymentStatus(walletId, 'step1_deployed', {
    credentialIndex: 1, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY, agentCredentialId: 'aa'.repeat(48),
  });
  ok(deployed.ok, `deployment recorded (${deployed.reason ?? ''})`);
  const recovery = setup.manager.recordRecoveryStatus(walletId, 'verified');
  ok(recovery.ok, `recovery verified (${recovery.reason ?? ''})`);
  const readiness = setup.manager.getPaymentReadiness(walletId);
  eq(
    readiness.missing.filter((c) => c !== 'policy' && c !== 'sponsor').join(','),
    '',
    'fully verified wallet has no hook-relevant readiness gap',
  );
}

async function grantChallenge(
  port: number,
  signer: { sign: (d: ArrayBuffer) => Promise<unknown> },
  owner: string,
  agentId: string,
) {
  const ch = await api(port, 'POST', '/api/permission/challenge', { body: { walletAddress: owner, agentId } });
  eq(ch.status, 200, 'grant challenge issued');
  const sig = await signMessage(AccountAddress.fromBase58(owner), ch.json.message, signer as never);
  return { challengeId: ch.json.challengeId, signature: sig };
}

async function grantBoundedAuto(
  port: number,
  owner: string,
  agentId: string,
  challengeId: string,
  signature: unknown,
  recipientAllowlist: string[],
  expiresAt?: number,
) {
  return api(port, 'POST', '/api/permission/grant', {
    body: {
      walletAddress: owner, agentId, challengeId,
      limits: BOUNDED_LIMITS, recipientAllowlist,
      policy: 'bounded_auto', expiresAt: expiresAt ?? Math.floor(Date.now() / 1000) + 86400, signature,
    },
  });
}

// ── D01. Positive: owner grants while the pairing is the provider's ──────────

test('D01. owner grant succeeds when the pairing wallet is the provider (not the owner)', async () => {
  const dir = tmpDir();
  try {
    const setup = await openDecoupledHandler(dir);
    try {
      // Production state: agent 1004 paired with the provider wallet.
      const pairingId = await seedPairingDirect(setup, AGENT_ID, PROVIDER);
      // Agent A's wallet record belongs to the owner.
      const walletId = await provisionWalletForOwner(setup, AGENT_ID, OWNER, pairingId);
      verifyWalletFully(setup, walletId);
      // Owner signs the grant challenge with the owner's key.
      const { challengeId, signature } = await grantChallenge(setup.h.port, setup.keys[OWNER]!.signer, OWNER, AGENT_ID);
      const expiresAt = Math.floor(Date.now() / 1000) + 86400;
      const grant = await grantBoundedAuto(setup.h.port, OWNER, AGENT_ID, challengeId, signature, [PROVIDER], expiresAt);
      eq(grant.status, 200, 'owner grant succeeds despite provider pairing');
      eq(grant.json.permission.policy, 'bounded_auto', 'policy is bounded_auto');
      deepEq(grant.json.permission.recipientAllowlist, [PROVIDER], 'allowlist is the provider only');
      eq(grant.json.permission.expiresAt, expiresAt, 'expiry is +24h');
      // Permission is keyed by the owner, not by the provider.
      const byOwner = setup.s.permissions.getPermission(OWNER, AGENT_ID, CAIP2);
      ok(byOwner !== undefined, 'permission exists under the owner');
      eq(byOwner!.policy, 'bounded_auto', 'stored policy is bounded_auto');
      eq(setup.s.permissions.getPermission(PROVIDER, AGENT_ID, CAIP2), undefined, 'no permission under the provider');
      // The stored permission binds the provider pairing for audit.
      eq(byOwner!.pairingId, pairingId, 'pairingId recorded for audit');
    } finally {
      await setup.h.close();
      setup.s.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── D02. Negative: no pairing for the requested agent ────────────────────────

test('D02. grant for an agent with no pairing is refused (agent_not_paired)', async () => {
  const dir = tmpDir();
  try {
    const setup = await openDecoupledHandler(dir);
    try {
      const { challengeId, signature } = await grantChallenge(setup.h.port, setup.keys[OWNER]!.signer, OWNER, '9999');
      const grant = await grantBoundedAuto(setup.h.port, OWNER, '9999', challengeId, signature, [PROVIDER]);
      eq(grant.status, 422, 'grant refused without a pairing');
      eq(grant.json.error, 'agent_not_paired', 'reason is agent_not_paired');
      eq(setup.s.permissions.getPermission(OWNER, '9999', CAIP2), undefined, 'no permission was created');
    } finally {
      await setup.h.close();
      setup.s.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── D03. Negative: a pairing from another agent does not count ───────────────

test('D03. a pairing for another agent does not satisfy the grant (agent_not_paired)', async () => {
  const dir = tmpDir();
  try {
    const setup = await openDecoupledHandler(dir);
    try {
      // Only agent 2000 is paired; the grant names agent 1004.
      await seedPairingDirect(setup, '2000', PROVIDER);
      const { challengeId, signature } = await grantChallenge(setup.h.port, setup.keys[OWNER]!.signer, OWNER, AGENT_ID);
      const grant = await grantBoundedAuto(setup.h.port, OWNER, AGENT_ID, challengeId, signature, [PROVIDER]);
      eq(grant.status, 422, 'grant refused');
      eq(grant.json.error, 'agent_not_paired', 'reason is agent_not_paired');
    } finally {
      await setup.h.close();
      setup.s.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── D04. Negative: a revoked pairing does not count ───────────────────────────

test('D04. grant with a revoked pairing is refused (agent_not_paired)', async () => {
  const dir = tmpDir();
  try {
    const setup = await openDecoupledHandler(dir);
    try {
      const pairingId = await seedPairingDirect(setup, AGENT_ID, PROVIDER);
      const walletId = await provisionWalletForOwner(setup, AGENT_ID, OWNER, pairingId);
      verifyWalletFully(setup, walletId);
      ok(setup.s.store.revoke(pairingId), 'pairing revoked');
      const { challengeId, signature } = await grantChallenge(setup.h.port, setup.keys[OWNER]!.signer, OWNER, AGENT_ID);
      const grant = await grantBoundedAuto(setup.h.port, OWNER, AGENT_ID, challengeId, signature, [PROVIDER]);
      eq(grant.status, 422, 'grant refused after revocation');
      eq(grant.json.error, 'agent_not_paired', 'reason is agent_not_paired');
    } finally {
      await setup.h.close();
      setup.s.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── D05. Negative: an invalid owner signature is refused ─────────────────────

test('D05. grant signed with the wrong key is refused (invalid_signature)', async () => {
  const dir = tmpDir();
  try {
    const setup = await openDecoupledHandler(dir);
    try {
      const pairingId = await seedPairingDirect(setup, AGENT_ID, PROVIDER);
      const walletId = await provisionWalletForOwner(setup, AGENT_ID, OWNER, pairingId);
      verifyWalletFully(setup, walletId);
      // The challenge names the owner, but it is signed with the provider's key.
      const ch = await api(setup.h.port, 'POST', '/api/permission/challenge', { body: { walletAddress: OWNER, agentId: AGENT_ID } });
      eq(ch.status, 200, 'grant challenge issued');
      const wrongSig = await signMessage(AccountAddress.fromBase58(OWNER), ch.json.message, setup.keys[PROVIDER]!.signer as never);
      const grant = await grantBoundedAuto(setup.h.port, OWNER, AGENT_ID, ch.json.challengeId, wrongSig, [PROVIDER]);
      eq(grant.status, 422, 'grant refused');
      eq(grant.json.error, 'invalid_signature', 'reason is invalid_signature');
      eq(setup.s.permissions.getPermission(OWNER, AGENT_ID, CAIP2), undefined, 'no permission was created');
    } finally {
      await setup.h.close();
      setup.s.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── D06. Negative: another owner without a wallet record is refused ──────────

test('D06. grant by another owner without a wallet record is refused (wallet_not_found)', async () => {
  const dir = tmpDir();
  try {
    const setup = await openDecoupledHandler(dir);
    try {
      const pairingId = await seedPairingDirect(setup, AGENT_ID, PROVIDER);
      const walletId = await provisionWalletForOwner(setup, AGENT_ID, OWNER, pairingId);
      verifyWalletFully(setup, walletId);
      // OTHER_OWNER signs correctly for their own account, but they own no
      // wallet record for agent 1004, so verifyWallet must refuse them.
      const { challengeId, signature } = await grantChallenge(setup.h.port, setup.keys[OTHER_OWNER]!.signer, OTHER_OWNER, AGENT_ID);
      const grant = await grantBoundedAuto(setup.h.port, OTHER_OWNER, AGENT_ID, challengeId, signature, [PROVIDER]);
      eq(grant.status, 422, 'grant refused');
      eq(grant.json.error, 'wallet_not_found', 'reason is wallet_not_found');
      eq(setup.s.permissions.getPermission(OTHER_OWNER, AGENT_ID, CAIP2), undefined, 'no permission was created');
    } finally {
      await setup.h.close();
      setup.s.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── runner ──────────────────────────────────────────────────────────────────

const savedStateDb = process.env.AGENTTRUST_STATE_DB;
delete process.env.AGENTTRUST_STATE_DB;

let passed = 0;
let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
    console.log('ok  ', name);
  } catch (err) {
    failed++;
    console.log('FAIL', name);
    console.error(err instanceof Error ? err.stack ?? err.message : err);
  }
}
if (savedStateDb === undefined) delete process.env.AGENTTRUST_STATE_DB;
else process.env.AGENTTRUST_STATE_DB = savedStateDb;
console.log(`\npermission-grant-pairing-decoupling: ${passed}/${tests.length} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
