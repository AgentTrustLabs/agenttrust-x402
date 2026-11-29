/**
 * Agent A activation — integration points (Workstream G).
 *
 * Pins the three small integration changes made by the integration
 * workstream, so a future change cannot silently reopen them:
 *
 * D1 — POST /api/permission/grant routes a `bounded_auto` grant through
 *   the strict `grantBoundedAutoPolicy` path, never through the
 *   permissive legacy `grantPermission`. An unbounded autonomous policy
 *   (null caps, empty allowlist, bad limits, past expiry) is refused
 *   with its exact reason, creates no permission, and does not consume
 *   the challenge — while the legacy `manual` path stays permissive.
 * D2 — `serialisePermission` includes `expiresAt`, so the website can
 *   display policy expiry (read back through GET /api/permission).
 * B1 — `AgenticWalletManager.signDigest` re-verifies the public-key
 *   binding on every call: the key store's ACTIVE public key must equal
 *   the wallet record's signing key, or signing is refused with
 *   `signing_binding_mismatch` and no signature is produced. A pending
 *   rotation still signs with the old (active) key; after confirmation
 *   it signs with the new key.
 *
 * HTTP tests use the real pairing handler over loopback with temp
 * SQLite state and fixture keys only. Offline. No node, no transaction,
 * no broadcast, no secret material printed.
 */

import { eq, ok } from './helpers.mjs';
import { generateKeyPairSync, randomBytes, sign as edSign, verify as edVerify, createPublicKey } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { createPersistentStores } from '../src/pairing/persistentStores.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { InMemoryWalletKeyStore, type WalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { PermissionManager, InMemoryPermissionBackend, type AgentPermission } from '../src/pairing/permissions.js';
import { TESTNET_CAIP2, TESTNET_GENESIS_HASH } from '../src/pairing/agentCredentialDeployment.js';

const CAIP2 = TESTNET_CAIP2;
const GENESIS = TESTNET_GENESIS_HASH;
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AGENT_ACCOUNT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const PAY_TO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const RECOVERY_KEY = '22'.repeat(32);
const DIGEST = new Uint8Array(Buffer.from('ab'.repeat(32), 'hex'));

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// ── HTTP harness (same shape as session-api.test.mts) ───────────────────────

function tmpDir(prefix = 'agenttrust-g-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}
function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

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

function makeTestKey() {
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
  return { signer, accountInfo: makeFakeAccountInfo({ address: OWNER, verifyKey: rawPub }), rawPub };
}

function handlerDeps(s: ReturnType<typeof createPersistentStores>, accountInfo: unknown) {
  return {
    store: s.store,
    session: new WalletSession(),
    config: { network: CAIP2, defaultAgentId: '1004' },
    getAccountInfo: async () => accountInfo as never,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
    permissions: s.permissions,
    sessions: s.sessions,
  };
}

async function openHandler(dir: string) {
  const s = createPersistentStores(dir);
  const { signer, accountInfo } = makeTestKey();
  const h = await startServer(handlerDeps(s, accountInfo));
  return { s, h, signer };
}

async function pairViaHttp(
  port: number,
  signer: { sign: (d: ArrayBuffer) => Promise<unknown> },
  agentId = 'agent-1',
): Promise<{ status: number; json: any }> {
  const ch = await api(port, 'POST', '/api/challenge', { body: { agentId } });
  eq(ch.status, 200, 'challenge ok');
  const sig = await signMessage(AccountAddress.fromBase58(OWNER), ch.json.message, signer as never);
  return api(port, 'POST', '/api/pair', { body: { agentId, challengeId: ch.json.challengeId, walletAddress: OWNER, signature: sig } });
}

async function grantChallenge(port: number, signer: { sign: (d: ArrayBuffer) => Promise<unknown> }) {
  const ch = await api(port, 'POST', '/api/permission/challenge', { body: { walletAddress: OWNER, agentId: 'agent-1' } });
  eq(ch.status, 200, 'grant challenge issued');
  const sig = await signMessage(AccountAddress.fromBase58(OWNER), ch.json.message, signer as never);
  return { challengeId: ch.json.challengeId, signature: sig };
}

const BOUNDED_LIMITS = { perTxMicroCcd: '1', dailyMicroCcd: '10', periodMicroCcd: '100', periodSeconds: 604800 };

// ── D1/D2. grant route ──────────────────────────────────────────────────────

test('01. bounded_auto with a finite spec grants via HTTP and the response carries expiresAt', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const { challengeId, signature } = await grantChallenge(h.port, signer);
      const expiresAt = Math.floor(Date.now() / 1000) + 86400;
      const grant = await api(h.port, 'POST', '/api/permission/grant', {
        body: {
          walletAddress: OWNER, agentId: 'agent-1', challengeId,
          limits: BOUNDED_LIMITS, recipientAllowlist: [PAY_TO],
          policy: 'bounded_auto', expiresAt, signature,
        },
      });
      eq(grant.status, 200, 'bounded_auto grant succeeds');
      eq(grant.json.permission.policy, 'bounded_auto', 'policy is bounded_auto');
      eq(grant.json.permission.expiresAt, expiresAt, 'serialised permission carries expiresAt (D2)');
      // D2 round-trip: the read endpoint returns the same expiry.
      const read = await api(h.port, 'GET', `/api/permission?wallet=${OWNER}&agent=agent-1`);
      eq(read.status, 200, 'permission read ok');
      eq(read.json.permission.expiresAt, expiresAt, 'GET /api/permission returns expiresAt');
      eq(s.permissions.getPermission(OWNER, 'agent-1', CAIP2)?.policy, 'bounded_auto', 'durable record is bounded_auto');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('02. bounded_auto with null limits is refused unbounded_policy, creates nothing, and does not burn the challenge', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const { challengeId, signature } = await grantChallenge(h.port, signer);
      const refused = await api(h.port, 'POST', '/api/permission/grant', {
        body: {
          walletAddress: OWNER, agentId: 'agent-1', challengeId,
          limits: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
          recipientAllowlist: [PAY_TO], policy: 'bounded_auto',
          // No signature: validation must refuse before any ownership check.
        },
      });
      eq(refused.status, 422, 'unbounded spec refused');
      eq(refused.json.error, 'unbounded_policy', 'exact reason');
      eq(s.permissions.getPermission(OWNER, 'agent-1', CAIP2), undefined, 'no permission was created');
      // The same challenge still works for a valid spec — it was not consumed.
      const grant = await api(h.port, 'POST', '/api/permission/grant', {
        body: {
          walletAddress: OWNER, agentId: 'agent-1', challengeId,
          limits: BOUNDED_LIMITS, recipientAllowlist: [PAY_TO], policy: 'bounded_auto', signature,
        },
      });
      eq(grant.status, 200, 'same challenge grants a valid spec afterwards');
      eq(grant.json.permission.expiresAt, null, 'no expiry when none given');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('03. bounded_auto with an empty allowlist is refused invalid_recipient_allowlist', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const { challengeId, signature } = await grantChallenge(h.port, signer);
      const refused = await api(h.port, 'POST', '/api/permission/grant', {
        body: {
          walletAddress: OWNER, agentId: 'agent-1', challengeId,
          limits: BOUNDED_LIMITS, recipientAllowlist: [], policy: 'bounded_auto', signature,
        },
      });
      eq(refused.status, 422, 'empty allowlist refused');
      eq(refused.json.error, 'invalid_recipient_allowlist', 'exact reason');
      eq(s.permissions.getPermission(OWNER, 'agent-1', CAIP2), undefined, 'no permission was created');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('04. bounded_auto with a past expiry is refused policy_expired', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const { challengeId, signature } = await grantChallenge(h.port, signer);
      const refused = await api(h.port, 'POST', '/api/permission/grant', {
        body: {
          walletAddress: OWNER, agentId: 'agent-1', challengeId,
          limits: BOUNDED_LIMITS, recipientAllowlist: [PAY_TO], policy: 'bounded_auto',
          expiresAt: Math.floor(Date.now() / 1000) - 3600, signature,
        },
      });
      eq(refused.status, 422, 'past expiry refused');
      eq(refused.json.error, 'policy_expired', 'exact reason');
      eq(s.permissions.getPermission(OWNER, 'agent-1', CAIP2), undefined, 'no permission was created');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('05. bounded_auto with period below daily is refused invalid_limits', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const { challengeId, signature } = await grantChallenge(h.port, signer);
      const refused = await api(h.port, 'POST', '/api/permission/grant', {
        body: {
          walletAddress: OWNER, agentId: 'agent-1', challengeId,
          limits: { perTxMicroCcd: '1', dailyMicroCcd: '10', periodMicroCcd: '5', periodSeconds: 604800 },
          recipientAllowlist: [PAY_TO], policy: 'bounded_auto', signature,
        },
      });
      eq(refused.status, 422, 'period < daily refused');
      eq(refused.json.error, 'invalid_limits', 'exact reason');
      eq(s.permissions.getPermission(OWNER, 'agent-1', CAIP2), undefined, 'no permission was created');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('06. manual with null limits still grants (legacy permissive path preserved)', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const { challengeId, signature } = await grantChallenge(h.port, signer);
      const grant = await api(h.port, 'POST', '/api/permission/grant', {
        body: {
          walletAddress: OWNER, agentId: 'agent-1', challengeId,
          limits: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
          recipientAllowlist: null, policy: 'manual', signature,
        },
      });
      eq(grant.status, 200, 'manual grant succeeds');
      eq(grant.json.permission.policy, 'manual', 'policy is manual');
      eq(grant.json.permission.expiresAt, null, 'manual grant without expiry serialises null');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('07. non-integer expiresAt is a 400, not a grant', async () => {
  const dir = tmpDir();
  try {
    const { s, h, signer } = await openHandler(dir);
    try {
      const pair = await pairViaHttp(h.port, signer);
      eq(pair.status, 200, 'paired');
      const { challengeId, signature } = await grantChallenge(h.port, signer);
      const bad = await api(h.port, 'POST', '/api/permission/grant', {
        body: {
          walletAddress: OWNER, agentId: 'agent-1', challengeId,
          limits: BOUNDED_LIMITS, recipientAllowlist: [PAY_TO], policy: 'bounded_auto',
          expiresAt: 'tomorrow', signature,
        },
      });
      eq(bad.status, 400, 'string expiresAt refused');
      eq(bad.json.error, 'invalid expiresAt', 'exact reason');
      eq(s.permissions.getPermission(OWNER, 'agent-1', CAIP2), undefined, 'no permission was created');
    } finally {
      await h.close();
      s.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── B1. per-call binding in signDigest ───────────────────────────────────────

function permissionRecord(over: Partial<AgentPermission> = {}): AgentPermission {
  return {
    pairingId: 'p1',
    agentId: '1004',
    walletAddress: OWNER,
    network: CAIP2,
    enabled: true,
    paused: false,
    revoked: false,
    limits: { perTxMicroCcd: 1n, dailyMicroCcd: 10n, periodMicroCcd: 100n, periodSeconds: 604800 },
    recipientAllowlist: [PAY_TO],
    policy: 'bounded_auto',
    expiresAt: null,
    createdAt: 1_000_000_000,
    updatedAt: 1_000_000_000,
    dailySpent: new Map(),
    periodStart: Math.floor(1_000_000_000 / 86400) * 86400,
    periodSpent: 0n,
    reservations: new Map(),
    approvals: new Map(),
    ...over,
  };
}

function managerWith(keyStore: WalletKeyStore = new InMemoryWalletKeyStore()) {
  const store = new WalletStore({ path: ':memory:' });
  const backend = new InMemoryPermissionBackend();
  backend.savePermission(permissionRecord());
  const mgr = new AgenticWalletManager({
    store,
    keyStore,
    permissions: new PermissionManager({ backend, now: () => 1_000_000_000_000 }),
    sponsorReadiness: () => 'ready' as const,
    now: () => 1_000_000_000_000,
  });
  return { store, mgr, keyStore };
}

async function provision(mgr: AgenticWalletManager, agent = '1004') {
  const { signer, accountInfo } = makeTestKey();
  const challenge = createWalletChallenge({ ownerWalletAddress: OWNER, agentId: agent, network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, signer as never);
  const r = await mgr.provision({
    ownerWalletAddress: OWNER, agentId: agent, network: CAIP2, genesisHash: GENESIS, pairingId: 'p1',
    challenge, signature, accountInfo: accountInfo as never,
  });
  if (!r.ok) throw new Error(`provision failed: ${(r as { reason: string }).reason}`);
  return r.wallet;
}

async function provisionedWallet(mgr: AgenticWalletManager, agent = '1004') {
  const w = await provision(mgr, agent);
  mgr.recordFunding(w.walletId, 1_000_000n, AGENT_ACCOUNT);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', { credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY });
  mgr.recordRecoveryStatus(w.walletId, 'verified');
  return w;
}

function signArgs(walletId: string) {
  return {
    walletId,
    agentId: '1004',
    ownerWalletAddress: OWNER,
    network: CAIP2,
    digest: DIGEST,
    params: { recipient: PAY_TO, amountMicroCcd: '1', context: 'x402' },
  } as Parameters<AgenticWalletManager['signDigest']>[0];
}

function verifySig(pubHex: string, digest: Uint8Array, sigHex: string): boolean {
  const pubDer = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(pubHex, 'hex')]);
  return edVerify(null, Buffer.from(digest), createPublicKey({ key: pubDer, format: 'der', type: 'spki' }), Buffer.from(sigHex, 'hex'));
}

function walletSignedCount(store: WalletStore, walletId: string): number {
  return store.events(walletId).filter((e) => e.event === 'wallet_signed').length;
}

test('08. signDigest refuses a swapped key with signing_binding_mismatch and produces no signature', async () => {
  const keyStore = new InMemoryWalletKeyStore();
  const { store, mgr } = managerWith(keyStore);
  const w = await provisionedWallet(mgr);
  const good = mgr.signDigest(signArgs(w.walletId));
  eq(good.ok, true, 'bound key signs before the swap');
  const signedBefore = walletSignedCount(store, w.walletId);
  ok(signedBefore >= 1, 'a wallet_signed event exists');
  // Swap the stored key: the record still names the old public key.
  keyStore.remove(w.walletId);
  keyStore.ensure(w.walletId);
  const refused = mgr.signDigest(signArgs(w.walletId));
  eq(refused.ok, false, 'swapped key does not sign');
  eq((refused as { reason: string }).reason, 'signing_binding_mismatch', 'exact reason');
  eq(walletSignedCount(store, w.walletId), signedBefore, 'no wallet_signed event on refusal');
  eq(mgr.getPaymentReadiness(w.walletId).signingBinding, 'mismatch', 'readiness agrees');
});

test('09. a pending rotation still signs with the old (active) key', async () => {
  const { store, mgr } = managerWith(new InMemoryWalletKeyStore());
  const w = await provisionedWallet(mgr);
  const recordKey = store.get(w.walletId)!.signingPublicKeyHex;
  const rotated = mgr.rotate(w.walletId);
  eq(rotated.ok, true, 'rotation begins');
  ok((rotated as { publicKeyHex: string }).publicKeyHex !== recordKey, 'pending key differs from the record key');
  const signed = mgr.signDigest(signArgs(w.walletId));
  eq(signed.ok, true, 'old key keeps signing during a pending rotation');
  if (signed.ok) {
    eq(signed.publicKeyHex.toLowerCase(), recordKey.toLowerCase(), 'returned key is the record (old) key');
    ok(verifySig(recordKey, DIGEST, signed.signature[0][0]), 'signature verifies against the old key');
    ok(!verifySig((rotated as { publicKeyHex: string }).publicKeyHex, DIGEST, signed.signature[0][0]), 'signature does not verify against the pending key');
  }
});

test('10. after rotation confirmation signDigest signs with the new key', async () => {
  const { store, mgr } = managerWith(new InMemoryWalletKeyStore());
  const w = await provisionedWallet(mgr);
  const oldKey = store.get(w.walletId)!.signingPublicKeyHex;
  const rotated = mgr.rotate(w.walletId);
  eq(rotated.ok, true, 'rotation begins');
  const pendingKey = (rotated as { publicKeyHex: string }).publicKeyHex;
  const accountAddress = mgr.getPaymentReadiness(w.walletId).accountAddress!;
  const confirmed = mgr.confirmKeyRotationVerified(w.walletId, {
    accountAddress, credentialIndex: 0, expectedPublicKeyHex: pendingKey, verified: true,
  });
  eq(confirmed.ok, true, 'rotation confirms');
  eq(store.get(w.walletId)!.signingPublicKeyHex.toLowerCase(), pendingKey.toLowerCase(), 'record now names the new key');
  const signed = mgr.signDigest(signArgs(w.walletId));
  eq(signed.ok, true, 'new key signs after confirmation');
  if (signed.ok) {
    eq(signed.publicKeyHex.toLowerCase(), pendingKey.toLowerCase(), 'returned key is the new key');
    ok(verifySig(pendingKey, DIGEST, signed.signature[0][0]), 'signature verifies against the new key');
    ok(!verifySig(oldKey, DIGEST, signed.signature[0][0]), 'signature does not verify against the retired key');
  }
});

// ── runner ──────────────────────────────────────────────────────────────────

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
console.log(`\nagent-a-integration: ${passed}/${tests.length} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
