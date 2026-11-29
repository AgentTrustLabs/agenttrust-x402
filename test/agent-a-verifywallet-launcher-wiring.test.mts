/**
 * Workstream A — verifyWallet wiring: factory → real launcher → grant path.
 *
 * Pins the production wiring from the Testnet Activation sprint:
 *
 *   `createPersistentStores(dir, { verifyWallet })` passes the hook to the
 *   `PermissionManager` (`src/pairing/persistentStores.ts`), and the real
 *   launcher (`scripts/pairing-server.mts`) wires the production hook
 *   `createWalletVerificationHook(() => walletManager)` — the wallet manager
 *   is the verification source of truth (`listByOwner` + `getPaymentReadiness`
 *   on the real `AgenticWalletManager` over the durable `WalletStore`).
 *
 * What is proven here, and what is NOT:
 * - Section A exercises the grant path through the real pairing HANDLER with
 *   the production factory wiring and a REAL wallet manager (file-backed key
 *   store, real readiness). The hook is the production hook, not a hand-
 *   supplied test double. A unit test that manually supplies a `verifyWallet`
 *   callback would not prove this; the factory option is the only thing
 *   between the hook and the manager here.
 * - Section C starts the REAL launcher as ubuntu (temp port, temp persistent
 *   DBs, ephemeral 0600 secret) and exercises its grant route: startup with
 *   the wiring, ownership-first ordering, and restart persistence. A full
 *   HTTP grant through the launcher cannot complete in this environment
 *   because ownership verification loads the REAL on-chain account info
 *   from the Testnet node and only the real owner key can sign for it —
 *   that step is operator-gated anyway (activation). Section C therefore
 *   proves the launcher wiring is live and correctly ordered, and Section A
 *   proves the hook's grant decisions end to end.
 * - Section B covers the hook's defensive branches the real path cannot
 *   produce (a null manager, a throwing source, an owner-mismatched record).
 *
 * Offline except Section C, which needs the Testnet node reachable (the
 * launcher's own startup `verifyNode()` fails first if it is not) and a
 * `sudo -u ubuntu` that preserves the launcher env (see `--preserve-env`).
 * No transaction, no broadcast, no real owner key, no secret printed.
 */

import { eq, ok } from './helpers.mjs';
import { generateKeyPairSync, randomBytes, sign as edSign } from 'node:crypto';
import { mkdtempSync, rmSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn, execSync, type ChildProcess } from 'node:child_process';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { createPairingHandler } from '../src/pairing/server.js';
import {
  createPersistentStores,
  createWalletVerificationHook,
} from '../src/pairing/persistentStores.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { FileWalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { TESTNET_CAIP2, TESTNET_GENESIS_HASH } from '../src/pairing/agentCredentialDeployment.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CAIP2 = TESTNET_CAIP2;
const GENESIS = TESTNET_GENESIS_HASH;
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const OTHER_OWNER = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
const AGENT_ACCOUNT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const PAY_TO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const RECOVERY_KEY = '22'.repeat(32);
const BOUNDED_LIMITS = { perTxMicroCcd: '1', dailyMicroCcd: '10', periodMicroCcd: '100', periodSeconds: 604800 };
const LAUNCHER_PATH = join(ROOT, 'scripts/pairing-server.mts');

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function tmpDir(prefix = 'agenttrust-a-verifywallet-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}
function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

function makeTestKey(address = OWNER) {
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

// ── HTTP harness (same shape as agent-a-integration.test.mts) ────────────────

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

async function pairViaHttp(
  port: number,
  signer: { sign: (d: ArrayBuffer) => Promise<unknown> },
  owner = OWNER,
  agentId = 'agent-1',
): Promise<ApiResult> {
  const ch = await api(port, 'POST', '/api/challenge', { body: { agentId } });
  eq(ch.status, 200, 'challenge ok');
  const sig = await signMessage(AccountAddress.fromBase58(owner), ch.json.message, signer as never);
  return api(port, 'POST', '/api/pair', {
    body: { agentId, challengeId: ch.json.challengeId, walletAddress: owner, signature: sig },
  });
}

async function grantChallenge(
  port: number,
  signer: { sign: (d: ArrayBuffer) => Promise<unknown> },
  owner = OWNER,
  agentId = 'agent-1',
) {
  const ch = await api(port, 'POST', '/api/permission/challenge', { body: { walletAddress: owner, agentId } });
  eq(ch.status, 200, 'grant challenge issued');
  const sig = await signMessage(AccountAddress.fromBase58(owner), ch.json.message, signer as never);
  return { challengeId: ch.json.challengeId, signature: sig };
}

async function grantBoundedAuto(port: number, owner: string, agentId: string, challengeId: string, signature: unknown, expiresAt?: number) {
  return api(port, 'POST', '/api/permission/grant', {
    body: {
      walletAddress: owner, agentId, challengeId,
      limits: BOUNDED_LIMITS, recipientAllowlist: [PAY_TO],
      policy: 'bounded_auto', expiresAt: expiresAt ?? Math.floor(Date.now() / 1000) + 86400, signature,
    },
  });
}

async function grantManual(port: number, owner: string, agentId: string, challengeId: string, signature: unknown) {
  return api(port, 'POST', '/api/permission/grant', {
    body: {
      walletAddress: owner, agentId, challengeId,
      limits: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
      recipientAllowlist: null, policy: 'manual', signature,
    },
  });
}

// ── Section A setup: production factory wiring + real wallet manager ────────

interface HookedSetup {
  s: ReturnType<typeof createPersistentStores>;
  h: ServerHandle;
  signer: { sign: (d: ArrayBuffer) => Promise<unknown> };
  accountInfo: unknown;
  manager: AgenticWalletManager;
  walletStore: WalletStore;
}

async function openHookedHandler(dir: string): Promise<HookedSetup> {
  const walletStore = new WalletStore({ path: join(dir, 'wallets.db') });
  let manager: AgenticWalletManager | null = null;
  const s = createPersistentStores(dir, { verifyWallet: createWalletVerificationHook(() => manager) });
  manager = new AgenticWalletManager({
    store: walletStore,
    keyStore: new FileWalletKeyStore(join(dir, 'agent-keys')),
    permissions: s.permissions,
    pairingStore: s.store,
  });
  const { signer, accountInfo } = makeTestKey(OWNER);
  const h = await startServer(handlerDeps(s, accountInfo));
  return { s, h, signer, accountInfo, manager, walletStore };
}

async function seedPairingDirect(setup: HookedSetup, agentId = 'agent-1', owner = OWNER) {
  const challenge = setup.s.store.issueChallenge(agentId, CAIP2);
  const signature = await signMessage(
    AccountAddress.fromBase58(owner),
    challenge.message,
    setup.signer as never,
  );
  const r = await setup.s.store.verifyAndPair({
    agentId,
    walletAddress: owner,
    challengeId: challenge.id,
    signature,
    accountInfo: setup.accountInfo as never,
    network: CAIP2,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
  });
  ok(r.ok, `seed pairing ok (${(r as { reason?: string }).reason ?? ''})`);
  return (r as { pairing: { id: string } }).pairing;
}

async function provisionWallet(setup: HookedSetup, agentId = 'agent-1', owner = OWNER): Promise<string> {
  const pairing = await seedPairingDirect(setup, agentId, owner);
  const challenge = createWalletChallenge({ ownerWalletAddress: owner, agentId, network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(owner), challenge.message, setup.signer as never);
  const p = await setup.manager.provision({
    ownerWalletAddress: owner, agentId, network: CAIP2, genesisHash: GENESIS,
    pairingId: pairing.id, challenge, signature, accountInfo: setup.accountInfo as never,
  });
  ok(p.ok, `provision ok (${(p as { reason?: string }).reason ?? ''})`);
  return (p as { wallet: { walletId: string } }).wallet.walletId;
}

/** Advance a provisioned wallet to fully verified + funded (all hook conditions pass). */
function verifyWalletFully(setup: HookedSetup, walletId: string): void {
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

// ── Section A. factory + real manager + real handler ────────────────────────

test('A01. valid wallet: bounded_auto grants through the hooked factory (real manager, real handler)', async () => {
  const dir = tmpDir();
  try {
    const setup = await openHookedHandler(dir);
    try {
      const walletId = await provisionWallet(setup);
      verifyWalletFully(setup, walletId);
      const pair = await pairViaHttp(setup.h.port, setup.signer);
      eq(pair.status, 200, 'paired');
      const { challengeId, signature } = await grantChallenge(setup.h.port, setup.signer);
      const expiresAt = Math.floor(Date.now() / 1000) + 86400;
      const grant = await grantBoundedAuto(setup.h.port, OWNER, 'agent-1', challengeId, signature, expiresAt);
      eq(grant.status, 200, 'bounded_auto grant succeeds');
      eq(grant.json.permission.policy, 'bounded_auto', 'policy is bounded_auto');
      eq(grant.json.permission.expiresAt, expiresAt, 'serialised permission carries expiresAt');
      eq(setup.s.permissions.getPermission(OWNER, 'agent-1', CAIP2)?.policy, 'bounded_auto', 'durable record is bounded_auto');
    } finally {
      await setup.h.close();
      setup.s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('A02. missing wallet: grant refused wallet_not_found and the challenge is not consumed', async () => {
  const dir = tmpDir();
  try {
    const setup = await openHookedHandler(dir);
    try {
      const pair = await pairViaHttp(setup.h.port, setup.signer);
      eq(pair.status, 200, 'paired');
      const { challengeId, signature } = await grantChallenge(setup.h.port, setup.signer);
      const refused = await grantBoundedAuto(setup.h.port, OWNER, 'agent-1', challengeId, signature);
      eq(refused.status, 422, 'grant refused');
      eq(refused.json.error, 'wallet_not_found', 'exact reason');
      eq(setup.s.permissions.getPermission(OWNER, 'agent-1', CAIP2), undefined, 'no permission was created');
      // The refusal burned nothing: provision the wallet, then the SAME
      // challenge grants a bounded_auto policy.
      const walletId = await provisionWallet(setup);
      verifyWalletFully(setup, walletId);
      const grant = await grantBoundedAuto(setup.h.port, OWNER, 'agent-1', challengeId, signature);
      eq(grant.status, 200, 'same challenge grants after provisioning');
      eq(grant.json.permission.policy, 'bounded_auto', 'policy is bounded_auto');
    } finally {
      await setup.h.close();
      setup.s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('A03. wrong owner: grant for an owner with no wallet is refused (wallet_not_found)', async () => {
  const dir = tmpDir();
  try {
    const setup = await openHookedHandler(dir);
    try {
      // A wallet exists for OWNER/agent-1, but the grant is for OTHER_OWNER.
      const walletId = await provisionWallet(setup);
      verifyWalletFully(setup, walletId);
      // The handler's `getAccountInfo` is bound to the OWNER test key, so a
      // grant for OTHER_OWNER would fail ownership before the hook. Run the
      // same stores through a second handler bound to the other key's
      // A wallet exists for OWNER/agent-1, but the grant is for OTHER_OWNER
      // (agent-2 — one agent holds one pairing, so the other owner cannot
      // pair to agent-1 while OWNER holds it; the pairing check itself is
      // the owner binding for the same-agent case).
      const otherKey = makeTestKey(OTHER_OWNER);
      const h2 = await startServer(handlerDeps(setup.s, otherKey.accountInfo));
      try {
        const pair = await pairViaHttp(h2.port, otherKey.signer, OTHER_OWNER, 'agent-2');
        eq(pair.status, 200, 'other owner paired');
        const { challengeId, signature } = await grantChallenge(h2.port, otherKey.signer, OTHER_OWNER, 'agent-2');
        const refused = await grantBoundedAuto(h2.port, OTHER_OWNER, 'agent-2', challengeId, signature);
        eq(refused.status, 422, 'grant refused');
        eq(refused.json.error, 'wallet_not_found', 'no wallet exists for the wrong owner');
        eq(setup.s.permissions.getPermission(OTHER_OWNER, 'agent-2', CAIP2), undefined, 'no permission was created');
      } finally {
        await h2.close();
      }
    } finally {
      await setup.h.close();
      setup.s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('A04. revoked wallet: grant refused wallet_revoked', async () => {
  const dir = tmpDir();
  try {
    const setup = await openHookedHandler(dir);
    try {
      const walletId = await provisionWallet(setup);
      verifyWalletFully(setup, walletId);
      const pair = await pairViaHttp(setup.h.port, setup.signer);
      eq(pair.status, 200, 'paired');
      const revoked = setup.manager.revoke(walletId, { reason: 'test revoke' });
      ok(revoked.ok, 'revoke ok');
      const { challengeId, signature } = await grantChallenge(setup.h.port, setup.signer);
      const refused = await grantBoundedAuto(setup.h.port, OWNER, 'agent-1', challengeId, signature);
      eq(refused.status, 422, 'grant refused');
      eq(refused.json.error, 'wallet_revoked', 'exact reason');
      eq(setup.s.permissions.getPermission(OWNER, 'agent-1', CAIP2), undefined, 'no permission was created');
    } finally {
      await setup.h.close();
      setup.s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('A05. invalid account state: undeployed account refused account_not_deployed', async () => {
  const dir = tmpDir();
  try {
    const setup = await openHookedHandler(dir);
    try {
      const walletId = await provisionWallet(setup);
      // Funded + account address set, recovery verified — but the deployment
      // status stays `not_deployed` (no step-1 record).
      const funded = setup.manager.recordFunding(walletId, 1_000_000n, AGENT_ACCOUNT);
      ok(funded.ok, 'funding recorded');
      const recovery = setup.manager.recordRecoveryStatus(walletId, 'verified');
      ok(recovery.ok, 'recovery verified');
      const pair = await pairViaHttp(setup.h.port, setup.signer);
      eq(pair.status, 200, 'paired');
      const { challengeId, signature } = await grantChallenge(setup.h.port, setup.signer);
      const refused = await grantBoundedAuto(setup.h.port, OWNER, 'agent-1', challengeId, signature);
      eq(refused.status, 422, 'grant refused');
      eq(refused.json.error, 'account_not_deployed', 'exact reason');
      eq(setup.s.permissions.getPermission(OWNER, 'agent-1', CAIP2), undefined, 'no permission was created');
    } finally {
      await setup.h.close();
      setup.s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('A06. missing recovery credential: grant refused recovery_credential_not_verified', async () => {
  const dir = tmpDir();
  try {
    const setup = await openHookedHandler(dir);
    try {
      const walletId = await provisionWallet(setup);
      const funded = setup.manager.recordFunding(walletId, 1_000_000n, AGENT_ACCOUNT);
      ok(funded.ok, 'funding recorded');
      const deployed = setup.manager.recordDeploymentStatus(walletId, 'step1_deployed', {
        credentialIndex: 1, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY, agentCredentialId: 'aa'.repeat(48),
      });
      ok(deployed.ok, 'deployment recorded');
      // Recovery credential deliberately left `not_installed`.
      const pair = await pairViaHttp(setup.h.port, setup.signer);
      eq(pair.status, 200, 'paired');
      const { challengeId, signature } = await grantChallenge(setup.h.port, setup.signer);
      const refused = await grantBoundedAuto(setup.h.port, OWNER, 'agent-1', challengeId, signature);
      eq(refused.status, 422, 'grant refused');
      eq(refused.json.error, 'recovery_credential_not_verified', 'exact reason');
      eq(setup.s.permissions.getPermission(OWNER, 'agent-1', CAIP2), undefined, 'no permission was created');
    } finally {
      await setup.h.close();
      setup.s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('A07. missing signing binding: tampered record key refused signing_binding_mismatch', async () => {
  const dir = tmpDir();
  try {
    const setup = await openHookedHandler(dir);
    try {
      const walletId = await provisionWallet(setup);
      verifyWalletFully(setup, walletId);
      // Tamper the record's signing key (the custody key in the file store
      // is untouched): the binding check must catch the mismatch.
      const rec = setup.walletStore.get(walletId)!;
      setup.walletStore.save(
        { ...rec, signingPublicKeyHex: 'ff'.repeat(32) },
        'test_tamper',
        'binding mismatch fixture',
      );
      const pair = await pairViaHttp(setup.h.port, setup.signer);
      eq(pair.status, 200, 'paired');
      const { challengeId, signature } = await grantChallenge(setup.h.port, setup.signer);
      const refused = await grantBoundedAuto(setup.h.port, OWNER, 'agent-1', challengeId, signature);
      eq(refused.status, 422, 'grant refused');
      eq(refused.json.error, 'signing_binding_mismatch', 'exact reason');
      eq(setup.s.permissions.getPermission(OWNER, 'agent-1', CAIP2), undefined, 'no permission was created');
    } finally {
      await setup.h.close();
      setup.s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('A08. payment readiness failure: unfunded wallet refused wallet_not_funded', async () => {
  const dir = tmpDir();
  try {
    const setup = await openHookedHandler(dir);
    try {
      const walletId = await provisionWallet(setup);
      // Account address set + deployed + recovery verified, but the balance
      // is zero: the only hook-relevant gap is `funded`.
      const funded = setup.manager.recordFunding(walletId, 0n, AGENT_ACCOUNT);
      ok(funded.ok, 'zero balance recorded');
      const deployed = setup.manager.recordDeploymentStatus(walletId, 'step1_deployed', {
        credentialIndex: 1, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY, agentCredentialId: 'aa'.repeat(48),
      });
      ok(deployed.ok, 'deployment recorded');
      const recovery = setup.manager.recordRecoveryStatus(walletId, 'verified');
      ok(recovery.ok, 'recovery verified');
      const pair = await pairViaHttp(setup.h.port, setup.signer);
      eq(pair.status, 200, 'paired');
      const { challengeId, signature } = await grantChallenge(setup.h.port, setup.signer);
      const refused = await grantBoundedAuto(setup.h.port, OWNER, 'agent-1', challengeId, signature);
      eq(refused.status, 422, 'grant refused');
      eq(refused.json.error, 'wallet_not_funded', 'exact reason');
      eq(setup.s.permissions.getPermission(OWNER, 'agent-1', CAIP2), undefined, 'no permission was created');
    } finally {
      await setup.h.close();
      setup.s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('A09. paused wallet: grant refused wallet_suspended', async () => {
  const dir = tmpDir();
  try {
    const setup = await openHookedHandler(dir);
    try {
      const walletId = await provisionWallet(setup);
      verifyWalletFully(setup, walletId);
      const pair = await pairViaHttp(setup.h.port, setup.signer);
      eq(pair.status, 200, 'paired');
      const paused = setup.manager.pause(walletId, { reason: 'test pause' });
      ok(paused.ok, 'pause ok');
      const { challengeId, signature } = await grantChallenge(setup.h.port, setup.signer);
      const refused = await grantBoundedAuto(setup.h.port, OWNER, 'agent-1', challengeId, signature);
      eq(refused.status, 422, 'grant refused');
      eq(refused.json.error, 'wallet_suspended', 'exact reason');
      eq(setup.s.permissions.getPermission(OWNER, 'agent-1', CAIP2), undefined, 'no permission was created');
    } finally {
      await setup.h.close();
      setup.s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('A10. store unavailable: a closed wallet store fails the hook closed (wallet_verification_unavailable)', async () => {
  const dir = tmpDir();
  try {
    const setup = await openHookedHandler(dir);
    try {
      const walletId = await provisionWallet(setup);
      verifyWalletFully(setup, walletId);
      const pair = await pairViaHttp(setup.h.port, setup.signer);
      eq(pair.status, 200, 'paired');
      // The verification source is unreadable: the hook must fail closed,
      // not grant blind.
      setup.walletStore.close();
      const { challengeId, signature } = await grantChallenge(setup.h.port, setup.signer);
      const refused = await grantBoundedAuto(setup.h.port, OWNER, 'agent-1', challengeId, signature);
      eq(refused.status, 422, 'grant refused');
      eq(refused.json.error, 'wallet_verification_unavailable', 'exact reason');
      eq(setup.s.permissions.getPermission(OWNER, 'agent-1', CAIP2), undefined, 'no permission was created');
    } finally {
      await setup.h.close();
      try {
        setup.s.close();
      } catch {
        /* wallet store already closed */
      }
    }
  } finally {
    cleanup(dir);
  }
});

test('A11. factory store unavailable: createPersistentStores throws on a directory path', async () => {
  const dir = tmpDir();
  try {
    const badDir = join(dir, 'not-a-db');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(badDir, { recursive: true });
    const prev = process.env.AGENTTRUST_STATE_DB;
    process.env.AGENTTRUST_STATE_DB = badDir;
    try {
      let threw = false;
      try {
        createPersistentStores(dir);
      } catch (e) {
        threw = true;
        ok(String((e as Error).message).includes('directory'), 'error names the directory problem');
      }
      ok(threw, 'factory throws instead of falling back to memory');
    } finally {
      if (prev === undefined) delete process.env.AGENTTRUST_STATE_DB;
      else process.env.AGENTTRUST_STATE_DB = prev;
    }
  } finally {
    cleanup(dir);
  }
});

test('A12. manual behaviour preserved: verified wallet grants manual; unverified wallet is refused', async () => {
  const dir = tmpDir();
  try {
    const setup = await openHookedHandler(dir);
    try {
      // Verified wallet: manual still grants (the hook is a wallet check,
      // not a policy restriction).
      const walletId = await provisionWallet(setup);
      verifyWalletFully(setup, walletId);
      const pair = await pairViaHttp(setup.h.port, setup.signer);
      eq(pair.status, 200, 'paired');
      const { challengeId, signature } = await grantChallenge(setup.h.port, setup.signer);
      const manual = await grantManual(setup.h.port, OWNER, 'agent-1', challengeId, signature);
      eq(manual.status, 200, 'manual grant succeeds for a verified wallet');
      eq(manual.json.permission.policy, 'manual', 'policy is manual');
      // Unverified wallet (agent-2, no wallet): manual is refused too —
      // the hook applies uniformly, it does not carve out manual grants.
      const pair2 = await pairViaHttp(setup.h.port, setup.signer, OWNER, 'agent-2');
      eq(pair2.status, 200, 'agent-2 paired');
      const ch2 = await grantChallenge(setup.h.port, setup.signer, OWNER, 'agent-2');
      const refused = await grantManual(setup.h.port, OWNER, 'agent-2', ch2.challengeId, ch2.signature);
      eq(refused.status, 422, 'manual grant refused for an unverified wallet');
      eq(refused.json.error, 'wallet_not_found', 'exact reason');
      eq(setup.s.permissions.getPermission(OWNER, 'agent-2', CAIP2), undefined, 'no permission was created');
    } finally {
      await setup.h.close();
      setup.s.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('A13. restart persistence: a granted policy survives reopen and the hook still enforces', async () => {
  const dir = tmpDir();
  try {
    const setup = await openHookedHandler(dir);
    const expiresAt = Math.floor(Date.now() / 1000) + 86400;
    try {
      const walletId = await provisionWallet(setup);
      verifyWalletFully(setup, walletId);
      const pair = await pairViaHttp(setup.h.port, setup.signer);
      eq(pair.status, 200, 'paired');
      const { challengeId, signature } = await grantChallenge(setup.h.port, setup.signer);
      const grant = await grantBoundedAuto(setup.h.port, OWNER, 'agent-1', challengeId, signature, expiresAt);
      eq(grant.status, 200, 'grant succeeds');
    } finally {
      await setup.h.close();
      setup.s.close();
    }
    // Reopen the same durable files with the same production wiring.
    const setup2 = await openHookedHandler(dir);
    try {
      const read = await api(setup2.h.port, 'GET', `/api/permission?wallet=${OWNER}&agent=agent-1`);
      eq(read.status, 200, 'permission read ok after restart');
      eq(read.json.permission.policy, 'bounded_auto', 'policy survived the restart');
      eq(read.json.permission.expiresAt, expiresAt, 'expiry survived the restart');
      // The hook is live again: a grant for an unverified agent is refused.
      const pair2 = await pairViaHttp(setup2.h.port, setup2.signer, OWNER, 'agent-2');
      eq(pair2.status, 200, 'agent-2 paired');
      const ch2 = await grantChallenge(setup2.h.port, setup2.signer, OWNER, 'agent-2');
      const refused = await grantBoundedAuto(setup2.h.port, OWNER, 'agent-2', ch2.challengeId, ch2.signature);
      eq(refused.status, 422, 'grant refused after restart');
      eq(refused.json.error, 'wallet_not_found', 'exact reason');
    } finally {
      await setup2.h.close();
      setup2.s.close();
    }
  } finally {
    cleanup(dir);
  }
});

// ── Section B. hook edge cases (production hook, stub source) ───────────────

function hookResultReason(r: { ok: boolean; reason?: string }): string | undefined {
  return r.ok ? undefined : (r as { reason: string }).reason;
}

test('B01. hook with a null manager fails closed (wallet_verification_unavailable)', () => {
  const hook = createWalletVerificationHook(() => null);
  const r = hook({ walletAddress: OWNER, agentId: 'agent-1', network: CAIP2 });
  eq(r.ok, false, 'refused');
  eq(hookResultReason(r), 'wallet_verification_unavailable', 'exact reason');
});

test('B02. hook with a throwing source fails closed (wallet_verification_unavailable)', () => {
  const hook = createWalletVerificationHook(() => {
    throw new Error('store exploded');
  });
  const r = hook({ walletAddress: OWNER, agentId: 'agent-1', network: CAIP2 });
  eq(r.ok, false, 'refused');
  eq(hookResultReason(r), 'wallet_verification_unavailable', 'exact reason');
  const hook2 = createWalletVerificationHook(() => ({
    listByOwner: () => {
      throw new Error('read failed');
    },
    getPaymentReadiness: () => ({ ready: false, missing: [] }),
  }));
  const r2 = hook2({ walletAddress: OWNER, agentId: 'agent-1', network: CAIP2 });
  eq(r2.ok, false, 'refused on read throw');
  eq(hookResultReason(r2), 'wallet_verification_unavailable', 'exact reason');
});

test('B03. hook defensive branch: a record whose owner differs is refused owner_mismatch', () => {
  const hook = createWalletVerificationHook(() => ({
    listByOwner: () => [
      {
        walletId: 'w_stub',
        agentId: 'agent-1',
        ownerWalletAddress: OTHER_OWNER,
        network: CAIP2,
        status: 'active',
      },
    ],
    getPaymentReadiness: () => ({ ready: true, missing: [] }),
  } as never));
  const r = hook({ walletAddress: OWNER, agentId: 'agent-1', network: CAIP2 });
  eq(r.ok, false, 'refused');
  eq(hookResultReason(r), 'owner_mismatch', 'exact reason');
});

// ── Section C. real launcher subprocess (as ubuntu) ─────────────────────────

const LAUNCHER_ENV_VARS = [
  'AGENTTRUST_STATE_DB',
  'AGENTTRUST_WALLET_DB',
  'AGENTTRUST_PAIRING_PORT',
  'AGENTTRUST_PAIRING_HOST',
  'AGENTTRUST_FACILITATOR_URL',
  'AGENTTRUST_ENV',
  'AGENT_SIGNING_SECRET',
  'AGENTTRUST_X402_MOCK_CHAIN',
  'AGENTTRUST_X402_ALLOW_MOCK',
  'AGENTTRUST_OWNER_PRIMARY_ACCOUNT',
];

function freePort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const srv = createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close(() => resolvePromise(port));
    });
  });
}

interface LauncherHandle {
  child: ChildProcess;
  port: number;
  stdout: string;
  stderr: string;
  dir: string;
}

async function startLauncher(dir: string, port: number, extraEnv: Record<string, string> = {}): Promise<LauncherHandle> {
  // The signing service refuses uid 0, so the launcher runs as ubuntu.
  // `sudo` with env_reset strips inherited env; `--preserve-env` carries
  // the launcher vars through without putting the secret on the command
  // line (never `VAR=value` args for the secret).
  const secret = randomBytes(32).toString('hex');
  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    AGENTTRUST_STATE_DB: join(dir, 'pairing-permissions.db'),
    AGENTTRUST_WALLET_DB: join(dir, 'wallets.db'),
    AGENTTRUST_PAIRING_PORT: String(port),
    AGENTTRUST_PAIRING_HOST: '127.0.0.1',
    AGENTTRUST_FACILITATOR_URL: 'http://127.0.0.1:8788',
    AGENTTRUST_ENV: 'staging',
    AGENT_SIGNING_SECRET: secret,
    AGENTTRUST_X402_MOCK_CHAIN: '1',
    AGENTTRUST_X402_ALLOW_MOCK: '1',
    AGENTTRUST_OWNER_PRIMARY_ACCOUNT: '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf',
    ...extraEnv,
  };
  const handle: LauncherHandle = { child: null as unknown as ChildProcess, port, stdout: '', stderr: '', dir };
  const child = spawn(
    'sudo',
    [
      '-u', 'ubuntu',
      `--preserve-env=${LAUNCHER_ENV_VARS.join(',')}`,
      process.execPath,
      join(ROOT, 'node_modules/tsx/dist/cli.mjs'),
      LAUNCHER_PATH,
    ],
    { cwd: ROOT, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  handle.child = child;
  child.stdout?.on('data', (c) => {
    handle.stdout += c.toString();
  });
  child.stderr?.on('data', (c) => {
    handle.stderr += c.toString();
  });
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`launcher exited early (code ${child.exitCode}): ${handle.stderr.slice(-2000)}`);
    }
    if (
      handle.stdout.includes('AgentTrust pairing server on http') &&
      handle.stdout.includes('verifyWallet wired')
    ) {
      return handle;
    }
    if (Date.now() > deadline) {
      throw new Error(`launcher did not become ready in 30s. stdout: ${handle.stdout.slice(-2000)} stderr: ${handle.stderr.slice(-2000)}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function stopLauncher(handle: LauncherHandle): Promise<void> {
  const { child } = handle;
  if (child.exitCode !== null) return;
  try {
    // SIGTERM to the whole process group: sudo forwards it and the launcher
    // shuts down gracefully (stops the signing-service child).
    process.kill(-child.pid!, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      /* already gone */
    }
  }
  const deadline = Date.now() + 10_000;
  while (child.exitCode === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
  }
  if (child.exitCode === null) {
    try {
      process.kill(-child.pid!, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
    const deadline2 = Date.now() + 5_000;
    while (child.exitCode === null && Date.now() < deadline2) {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  // Belt and braces: kill anything still holding this test's temp dir in its
  // command line (a lingering signing-service child), by captured temp path.
  try {
    const out = execSync('ps -eo pid,args', { encoding: 'utf8' });
    for (const line of out.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(.*)$/);
      if (m && m[2].includes(handle.dir) && Number(m[1]) !== process.pid) {
        try {
          process.kill(Number(m[1]), 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
    }
  } catch {
    /* ps unavailable: the port check below still proves the server is gone */
  }
  // Prove the port is actually free.
  const deadline3 = Date.now() + 5_000;
  for (;;) {
    try {
      await fetch(`http://127.0.0.1:${handle.port}/api/config`, { signal: AbortSignal.timeout(1000) });
    } catch {
      return; // connection refused: the server is gone
    }
    if (Date.now() > deadline3) throw new Error(`port ${handle.port} still serving after launcher stop`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function seedLauncherState(dir: string, agentId = 'agent-1'): Promise<{ pairingId: string }> {
  // Test-side stores on the SAME state DB file the launcher owns (two
  // connections, one file — the T2 shape). No hook: this seeds state, it
  // does not exercise the grant path.
  const s = createPersistentStores(dir);
  try {
    const { signer, accountInfo } = makeTestKey(OWNER);
    const challenge = s.store.issueChallenge(agentId, CAIP2);
    const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, signer as never);
    const r = await s.store.verifyAndPair({
      agentId,
      walletAddress: OWNER,
      challengeId: challenge.id,
      signature,
      accountInfo: accountInfo as never,
      network: CAIP2,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
    });
    ok(r.ok, 'seed pairing ok');
    return { pairingId: (r as { pairing: { id: string } }).pairing.id };
  } finally {
    s.close();
  }
}

test('C01. real launcher starts as ubuntu with the verifyWallet wiring (log lines + /api/config)', async () => {
  const dir = tmpDir();
  chmodSync(dir, 0o777); // ubuntu must be able to create the DB files
  let handle: LauncherHandle | null = null;
  try {
    const port = await freePort();
    handle = await startLauncher(dir, port);
    ok(handle.stdout.includes('permissions: verifyWallet wired to the wallet manager'), 'wiring log line present');
    ok(handle.stdout.includes(`AgentTrust pairing server on http://127.0.0.1:${port}`), 'listening log line present');
    const config = await api(port, 'GET', '/api/config');
    eq(config.status, 200, '/api/config responds');
    eq(config.json.network, CAIP2, 'config reports the Testnet network');
  } finally {
    if (handle) await stopLauncher(handle);
    cleanup(dir);
  }
});

test('C02. grant route is live and ownership-first: a paired agent with a bad signature is refused invalid_signature', async () => {
  const dir = tmpDir();
  chmodSync(dir, 0o777);
  let handle: LauncherHandle | null = null;
  try {
    const port = await freePort();
    handle = await startLauncher(dir, port);
    await seedLauncherState(dir, 'agent-1');
    // A challenge for the paired agent, signed with a test key that is NOT
    // the real owner's on-chain key: the signature is well-formed but must
    // fail ownership against the real account info the launcher loads from
    // the Testnet node. Ownership runs before the hook, so the refusal
    // reason proves the ordering (the hook is not bypassed, it is not
    // reached — and a grant cannot slip past ownership to reach it).
    const { signer } = makeTestKey(OWNER);
    const ch = await api(port, 'POST', '/api/permission/challenge', { body: { walletAddress: OWNER, agentId: 'agent-1' } });
    eq(ch.status, 200, 'grant challenge issued');
    const sig = await signMessage(AccountAddress.fromBase58(OWNER), ch.json.message, signer as never);
    const grant = await api(port, 'POST', '/api/permission/grant', {
      body: {
        walletAddress: OWNER, agentId: 'agent-1', challengeId: ch.json.challengeId,
        limits: BOUNDED_LIMITS, recipientAllowlist: [PAY_TO], policy: 'bounded_auto', signature: sig,
      },
    });
    eq(grant.status, 422, 'grant refused');
    eq(grant.json.error, 'invalid_signature', 'ownership refused before the hook');
    const read = await api(port, 'GET', `/api/permission?wallet=${OWNER}&agent=agent-1`);
    eq(read.status, 200, 'permission read ok');
    eq(read.json.permission, null, 'no permission was created');
  } finally {
    if (handle) await stopLauncher(handle);
    cleanup(dir);
  }
});

test('C03. grant for an unpaired agent is refused agent_not_paired', async () => {
  const dir = tmpDir();
  chmodSync(dir, 0o777);
  let handle: LauncherHandle | null = null;
  try {
    const port = await freePort();
    handle = await startLauncher(dir, port);
    const { signer } = makeTestKey(OWNER);
    const ch = await api(port, 'POST', '/api/permission/challenge', { body: { walletAddress: OWNER, agentId: 'agent-9' } });
    eq(ch.status, 200, 'grant challenge issued');
    const sig = await signMessage(AccountAddress.fromBase58(OWNER), ch.json.message, signer as never);
    const grant = await api(port, 'POST', '/api/permission/grant', {
      body: {
        walletAddress: OWNER, agentId: 'agent-9', challengeId: ch.json.challengeId,
        limits: BOUNDED_LIMITS, recipientAllowlist: [PAY_TO], policy: 'bounded_auto', signature: sig,
      },
    });
    eq(grant.status, 422, 'grant refused');
    eq(grant.json.error, 'agent_not_paired', 'exact reason');
  } finally {
    if (handle) await stopLauncher(handle);
    cleanup(dir);
  }
});

test('C04. launcher fails closed on a bad wallet DB (exit 1, startup-failure line)', async () => {
  const dir = tmpDir();
  chmodSync(dir, 0o777);
  const port = await freePort();
  const secret = randomBytes(32).toString('hex');
  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    AGENTTRUST_STATE_DB: join(dir, 'pairing-permissions.db'),
    AGENTTRUST_WALLET_DB: dir, // a directory, not a file: WalletStore must refuse it
    AGENTTRUST_PAIRING_PORT: String(port),
    AGENTTRUST_PAIRING_HOST: '127.0.0.1',
    AGENTTRUST_FACILITATOR_URL: 'http://127.0.0.1:8788',
    AGENTTRUST_ENV: 'staging',
    AGENT_SIGNING_SECRET: secret,
    AGENTTRUST_X402_MOCK_CHAIN: '1',
    AGENTTRUST_X402_ALLOW_MOCK: '1',
  };
  const child = spawn(
    'sudo',
    ['-u', 'ubuntu', `--preserve-env=${LAUNCHER_ENV_VARS.join(',')}`, process.execPath, join(ROOT, 'node_modules/tsx/dist/cli.mjs'), LAUNCHER_PATH],
    { cwd: ROOT, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (c) => {
    stdout += c.toString();
  });
  child.stderr?.on('data', (c) => {
    stderr += c.toString();
  });
  try {
    const code = await new Promise<number | null>((resolvePromise) => {
      const timer = setTimeout(() => {
        try {
          process.kill(-child.pid!, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            /* gone */
          }
        }
        resolvePromise(null);
      }, 30_000);
      child.on('exit', (c) => {
        clearTimeout(timer);
        resolvePromise(c);
      });
    });
    eq(code, 1, 'launcher exits 1 on a bad wallet DB');
    ok(stderr.includes('pairing server failed to start'), 'startup-failure line in stderr');
    ok(!stdout.includes('AgentTrust pairing server on http'), 'the HTTP server never listened');
  } finally {
    if (child.exitCode === null) {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          /* gone */
        }
      }
    }
    cleanup(dir);
  }
});

test('C05. restart persistence through the real launcher: a seeded permission survives a restart', async () => {
  const dir = tmpDir();
  chmodSync(dir, 0o777);
  let handle: LauncherHandle | null = null;
  try {
    const port1 = await freePort();
    handle = await startLauncher(dir, port1);
    // Seed pairing + a bounded_auto permission through test-side stores on
    // the same state DB (no hook on the seeding side — this is state setup,
    // not a grant-path test).
    const expiresAt = Math.floor(Date.now() / 1000) + 86400;
    {
      const s = createPersistentStores(dir);
      try {
        const { signer, accountInfo } = makeTestKey(OWNER);
        const ch = s.store.issueChallenge('agent-1', CAIP2);
        const sig = await signMessage(AccountAddress.fromBase58(OWNER), ch.message, signer as never);
        const r = await s.store.verifyAndPair({
          agentId: 'agent-1', walletAddress: OWNER, challengeId: ch.id, signature: sig,
          accountInfo: accountInfo as never, network: CAIP2,
          verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
        });
        ok(r.ok, 'seed pairing ok');
        const pairingId = (r as { pairing: { id: string } }).pairing.id;
        const gch = s.permissions.issueChallenge({ walletAddress: OWNER, agentId: 'agent-1', network: CAIP2, action: 'grant' });
        const gsig = await signMessage(AccountAddress.fromBase58(OWNER), gch.message, signer as never);
        const g = await s.permissions.grantPermission({
          walletAddress: OWNER, agentId: 'agent-1', network: CAIP2, pairingId,
          limits: {
            perTxMicroCcd: 1n, dailyMicroCcd: 10n, periodMicroCcd: 100n, periodSeconds: 604800,
          },
          recipientAllowlist: [PAY_TO], policy: 'bounded_auto', expiresAt,
          challenge: gch, signature: gsig, accountInfo: accountInfo as never,
        });
        ok(g.ok, `seed grant ok (${(g as { reason?: string }).reason ?? ''})`);
      } finally {
        s.close();
      }
    }
    const before = await api(port1, 'GET', `/api/permission?wallet=${OWNER}&agent=agent-1`);
    eq(before.status, 200, 'permission readable before restart');
    eq(before.json.permission.policy, 'bounded_auto', 'policy is bounded_auto before restart');
    await stopLauncher(handle);
    handle = null;
    const port2 = await freePort();
    handle = await startLauncher(dir, port2);
    const after = await api(port2, 'GET', `/api/permission?wallet=${OWNER}&agent=agent-1`);
    eq(after.status, 200, 'permission readable after restart');
    eq(after.json.permission.policy, 'bounded_auto', 'policy survived the restart');
    eq(after.json.permission.expiresAt, expiresAt, 'expiry survived the restart');
  } finally {
    if (handle) await stopLauncher(handle);
    cleanup(dir);
  }
});

test('C06. launcher source contains the verifyWallet wiring (loop-closure check)', () => {
  const src = readFileSync(LAUNCHER_PATH, 'utf8');
  ok(src.includes('let walletManager: AgenticWalletManager | null = null;'), 'manager binding declared before the factory call');
  ok(src.includes('verifyWallet: createWalletVerificationHook(() => walletManager)'), 'factory receives the production hook');
  ok(src.includes('walletManager = new AgenticWalletManager({'), 'manager assigned to the same binding');
  ok(src.includes('permissions: verifyWallet wired to the wallet manager'), 'startup wiring log line present');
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
console.log(`\nagent-a-verifywallet-launcher-wiring: ${passed}/${tests.length} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
