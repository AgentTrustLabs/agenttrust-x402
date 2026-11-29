/**
 * Agent wallet recovery readiness tests (workstream B).
 *
 * Covers:
 *   - additive schema migration (a DB created without the deployment /
 *     recovery columns migrates; existing rows get safe defaults),
 *   - durable record + read-back of deployment / recovery status (+ audit
 *     events), including the `failed` state and re-provision reset,
 *   - `getPaymentReadiness()` matrix (each missing prerequisite → ready
 *     false + the correct `missing` entry; all met → ready true; recovery
 *     `installed` but not `verified` → NOT ready),
 *   - `verifyRecoveryCredential()` against stub AccountInfo (verified case
 *     + every failure mode, including ambiguous SDK shapes),
 *   - the deploy script: --help, dry-run records nothing, step-1
 *     re-run with a recorded account fails closed without re-deploying,
 *   - the wallet API serialization: the new fields + computed
 *     paymentReady / paymentReadinessMissing, and the fail-closed
 *     response when the signing boundary is down.
 *
 * Offline except for the deploy-script spawns, which never reach the
 * node (dry-run builds locally; the already-deployed guard is pointed
 * at an unreachable node on purpose). No broadcast, no signing with a
 * real key, no funding, no settlement.
 */

import { eq, ok, notOk } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { InMemoryWalletKeyStore, createWalletKeyStore, agentKeyStoreDir, type WalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { PermissionManager, InMemoryPermissionBackend } from '../src/pairing/permissions.js';
import { createPersistentStores } from '../src/pairing/persistentStores.js';
import { verifyRecoveryCredential } from '../src/pairing/agentCredentialDeployment.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { RecoveryIncidentStore } from '../src/pairing/recoveryModel.js';
import { WalletSession } from '../src/pairing/walletSession.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const SENDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const OTHER_ACCOUNT = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
const AGENT_KEY = '11'.repeat(32);
const RECOVERY_KEY = '22'.repeat(32);
const OTHER_KEY = '33'.repeat(32);

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// ── fixtures ────────────────────────────────────────────────────────────────

function makeTestKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      return { 0: { 0: edSign(null, Buffer.from(digest), privateKey).toString('hex') } };
    },
    getSignatureCount() { return 1n; },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address: SENDER, verifyKey: rawPub }) };
}

/** Sponsor provider for the fixture: the facilitator is "ready". */
const SPONSOR_READY = () => 'ready' as const;

/**
 * A real `PermissionManager` holding one pre-granted `bounded_auto`
 * permission for the fixture tuple (SENDER, '1004', CAIP2) with no
 * limits. Written directly to the in-memory backend (the grant flow
 * itself is covered by the permissions tests); the record is exactly
 * what `grantPermission` would produce. The 10-condition readiness
 * model needs both providers wired for a wallet to be payment-ready,
 * so the fixture wires them by default — tests that need a missing
 * sponsor / policy pass their own provider instead.
 */
function grantedPermissions(agent = '1004'): PermissionManager {
  const backend = new InMemoryPermissionBackend();
  backend.savePermission({
    pairingId: 'p1',
    agentId: agent,
    walletAddress: SENDER,
    network: CAIP2,
    enabled: true,
    paused: false,
    revoked: false,
    limits: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
    recipientAllowlist: null,
    policy: 'bounded_auto',
    createdAt: 1_000_000_000,
    updatedAt: 1_000_000_000,
    dailySpent: new Map(),
    periodStart: Math.floor(1_000_000_000 / 86400) * 86400,
    periodSpent: 0n,
    reservations: new Map(),
    approvals: new Map(),
  });
  return new PermissionManager({ backend, now: () => 1_000_000_000_000 });
}

/** Manager over an in-memory store. No pairing store: provisioning skips the pairing check. */
function managerWith(
  keyStore: WalletKeyStore = new InMemoryWalletKeyStore(),
  opts: {
    permissions?: PermissionManager;
    sponsorReadiness?: () => 'ready' | 'unavailable' | 'unknown';
  } = {},
) {
  const store = new WalletStore({ path: ':memory:' });
  const permissions = opts.permissions ?? grantedPermissions();
  const mgr = new AgenticWalletManager({
    store, keyStore, permissions,
    sponsorReadiness: opts.sponsorReadiness ?? SPONSOR_READY,
    now: () => 1_000_000_000_000,
    // Workaround for a sibling-workstream (A) regression in progress:
    // the manager's default incident store reads `store.path`, which
    // WalletStore does not expose, so constructing without an explicit
    // incidentStore throws in `dirname(undefined)`.
    incidentStore: new RecoveryIncidentStore({ memory: true }),
  });
  return { store, mgr, permissions };
}

async function provision(mgr: AgenticWalletManager, agent = '1004') {
  const { signer, accountInfo } = makeTestKey();
  const challenge = createWalletChallenge({ ownerWalletAddress: SENDER, agentId: agent, network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(SENDER), challenge.message, signer as never);
  const r = await mgr.provision({
    ownerWalletAddress: SENDER, agentId: agent, network: CAIP2, genesisHash: GENESIS, pairingId: 'p1',
    challenge, signature, accountInfo: accountInfo as never,
  });
  if (!r.ok) throw new Error(`provision failed: ${(r as { reason: string }).reason}`);
  return r.wallet;
}

/** Key store whose has() throws — simulates a down / refusing signing service. */
class ThrowingHasKeyStore implements WalletKeyStore {
  constructor(
    private readonly inner: InMemoryWalletKeyStore,
    private readonly error: Error,
  ) {}
  ensure(walletId: string) { return this.inner.ensure(walletId); }
  load(walletId: string) { return this.inner.load(walletId); }
  has(_walletId: string): boolean { throw this.error; }
  remove(walletId: string) { this.inner.remove(walletId); }
  rotate(walletId: string) { return this.inner.rotate(walletId); }
  confirmRotation(walletId: string) { return this.inner.confirmRotation(walletId); }
  cancelRotation(walletId: string) { return this.inner.cancelRotation(walletId); }
  suspend(walletId: string, reason?: string) { return this.inner.suspend(walletId, reason); }
  resume(walletId: string) { return this.inner.resume(walletId); }
  revokeKey(walletId: string, reason?: string) { return this.inner.revokeKey(walletId, reason); }
  keyState(walletId: string) { return this.inner.keyState(walletId); }
  recordOnChainRevocation(walletId: string, status: 'pending' | 'confirmed', evidence?: string) { return this.inner.recordOnChainRevocation(walletId, status, evidence); }
  events(walletId: string, limit?: number) { return this.inner.events(walletId, limit); }
}

/** Stub AccountInfo in the web-sdk v12 shape (see grpcAccountInfoProvider.ts). */
function credEntry(verifyKeyHex: string | null, opts: { omitKeys?: boolean; keys?: Record<number, string | null> } = {}) {
  if (opts.omitKeys) return { v: 0, value: { type: 'normal', contents: {} } };
  const keys = opts.keys ?? { 0: verifyKeyHex };
  const mapped: Record<number, unknown> = {};
  for (const [i, k] of Object.entries(keys)) {
    mapped[Number(i)] = k === null ? null : { verifyKey: k, schemeId: 'Ed25519' };
  }
  return { v: 0, value: { type: 'normal', contents: { credentialPublicKeys: { keys: mapped, threshold: 1 } } } };
}

function stubInfo(address: string, threshold: number, creds: Record<number, unknown>): unknown {
  return { accountAddress: address, accountThreshold: threshold, accountCredentials: creds };
}

function verifyArgs(overrides: Record<string, unknown> = {}) {
  return {
    accountAddress: SENDER,
    expectedRecoveryPublicKeyHex: RECOVERY_KEY,
    agentCredentialIndex: 0,
    client: { getAccountInfo: async (_address: string) => stubInfo(SENDER, 1, { 0: credEntry(AGENT_KEY), 1: credEntry(RECOVERY_KEY) }) },
    ...overrides,
  } as Parameters<typeof verifyRecoveryCredential>[0];
}

// ── A. schema migration ─────────────────────────────────────────────────────

const LEGACY_SCHEMA = `
CREATE TABLE agent_wallets (
  wallet_id            TEXT PRIMARY KEY,
  agent_id             TEXT NOT NULL,
  owner_wallet_address TEXT NOT NULL,
  network              TEXT NOT NULL,
  genesis_hash         TEXT NOT NULL,
  account_address      TEXT,
  signing_public_key   TEXT NOT NULL,
  status               TEXT NOT NULL,
  funding_status       TEXT NOT NULL,
  balance_micro_ccd    TEXT,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);`;

test('01. legacy DB without the new columns migrates; existing row keeps its values and gets safe defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 't-rec-mig-'));
  try {
    const dbPath = join(dir, 'wallets.db');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(LEGACY_SCHEMA);
    legacy.prepare(
      `INSERT INTO agent_wallets (wallet_id, agent_id, owner_wallet_address, network, genesis_hash, account_address, signing_public_key, status, funding_status, balance_micro_ccd, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run('w_legacy', '1004', SENDER, CAIP2, GENESIS, SENDER, AGENT_KEY, 'active', 'funded', '1000', 1000, 1000);
    legacy.close();
    const store = new WalletStore({ path: dbPath });
    try {
      const w = store.get('w_legacy');
      ok(w !== null, 'legacy row still readable');
      eq(w!.accountAddress, SENDER, 'account address preserved');
      eq(w!.status, 'active', 'status preserved');
      eq(w!.balanceMicroCcd, '1000', 'balance preserved');
      eq(w!.deploymentStatus, 'not_deployed', 'deployment defaults to not_deployed');
      eq(w!.recoveryCredentialStatus, 'not_installed', 'recovery defaults to not_installed');
      eq(w!.credentialIndex, null, 'credential index defaults to null');
      eq(w!.threshold, null, 'threshold defaults to null');
      eq(w!.recoveryPublicKeyHex, null, 'recovery key defaults to null');
      // The columns exist on disk now.
      const pragma = new DatabaseSync(dbPath, { readOnly: true });
      const names = (pragma.prepare('PRAGMA table_info(agent_wallets)').all() as Array<Record<string, unknown>>).map((c) => String(c['name']));
      pragma.close();
      for (const c of ['deployment_status', 'recovery_credential_status', 'credential_index', 'threshold', 'recovery_public_key']) {
        ok(names.includes(c), `column ${c} exists after migration`);
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('02. migration is idempotent: a second open keeps recorded values', () => {
  const dir = mkdtempSync(join(tmpdir(), 't-rec-mig2-'));
  try {
    const dbPath = join(dir, 'wallets.db');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(LEGACY_SCHEMA);
    legacy.prepare(
      `INSERT INTO agent_wallets (wallet_id, agent_id, owner_wallet_address, network, genesis_hash, account_address, signing_public_key, status, funding_status, balance_micro_ccd, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run('w_legacy2', '1004', SENDER, CAIP2, GENESIS, null, AGENT_KEY, 'awaiting_funding', 'unknown', null, 1000, 1000);
    legacy.close();
    const s1 = new WalletStore({ path: dbPath });
    s1.close();
    const s2 = new WalletStore({ path: dbPath });
    try {
      const w = s2.get('w_legacy2');
      eq(w!.deploymentStatus, 'not_deployed', 'still not_deployed after the second open');
      eq(w!.recoveryCredentialStatus, 'not_installed', 'still not_installed after the second open');
    } finally {
      s2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── B. record + read back ───────────────────────────────────────────────────

test('03. recordDeploymentStatus persists step1_deployed + index + threshold + recovery key (lowercased) and emits an event', async () => {
  const { store, mgr } = managerWith();
  const w = await provision(mgr);
  const r = mgr.recordDeploymentStatus(w.walletId, 'step1_deployed', {
    credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY.toUpperCase(),
  });
  eq(r.ok, true, 'recorded');
  const back = mgr.get(w.walletId)!;
  eq(back.deploymentStatus, 'step1_deployed', 'deployment status');
  eq(back.credentialIndex, 0, 'credential index');
  eq(back.threshold, 1, 'threshold');
  eq(back.recoveryPublicKeyHex, RECOVERY_KEY, 'recovery key stored lowercased');
  const events = store.events(w.walletId);
  ok(events.some((e) => e.event === 'wallet_deployment_status' && e.detail.includes('status=step1_deployed')), 'deployment event in the audit trail');
});

test('04. recordRecoveryStatus persists installed then verified; verified requires an account', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  const noAccount = mgr.recordRecoveryStatus(w.walletId, 'verified');
  eq(noAccount.ok, false, 'verified without an account is refused');
  eq((noAccount as { reason: string }).reason, 'no_account', 'reason');
  mgr.recordFunding(w.walletId, 0n, SENDER);
  eq(mgr.recordRecoveryStatus(w.walletId, 'installed').ok, true, 'installed recorded');
  eq(mgr.get(w.walletId)!.recoveryCredentialStatus, 'installed', 'installed read back');
  eq(mgr.recordRecoveryStatus(w.walletId, 'verified').ok, true, 'verified recorded once an account exists');
  eq(mgr.get(w.walletId)!.recoveryCredentialStatus, 'verified', 'verified read back');
});

test('05. recordDeploymentStatus failed with a reason persists and is not terminal', async () => {
  const { store, mgr } = managerWith();
  const w = await provision(mgr);
  eq(mgr.recordDeploymentStatus(w.walletId, 'failed', { reason: 'submission_failed' }).ok, true, 'failed recorded');
  eq(mgr.get(w.walletId)!.deploymentStatus, 'failed', 'failed read back');
  const events = store.events(w.walletId);
  ok(events.some((e) => e.event === 'wallet_deployment_status' && e.detail.includes('reason=submission_failed')), 'failure reason in the audit trail');
  // A later success overwrites it: 'failed' is not terminal.
  eq(mgr.recordDeploymentStatus(w.walletId, 'step1_deployed', { credentialIndex: 0, threshold: 1 }).ok, true, 'retry after failure');
  eq(mgr.get(w.walletId)!.deploymentStatus, 'step1_deployed', 'retry overwrites failed');
});

test('06. recordDeploymentStatus refuses an unknown wallet, a bad index, and a bad recovery key', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  eq(mgr.recordDeploymentStatus('w_nope', 'step1_deployed').ok, false, 'unknown wallet');
  eq((mgr.recordDeploymentStatus(w.walletId, 'step1_deployed', { credentialIndex: 26 }) as { reason: string }).reason, 'credential_index_invalid', 'index 26 refused');
  eq((mgr.recordDeploymentStatus(w.walletId, 'step1_deployed', { recoveryPublicKeyHex: 'zz' }) as { reason: string }).reason, 'recovery_key_invalid', 'bad recovery key refused');
  eq(mgr.recordRecoveryStatus('w_nope', 'installed').ok, false, 'unknown wallet for recovery status');
});

test('07. re-provision resets deployment + recovery state (the old account is retired with the old key)', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', { credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY });
  mgr.recordRecoveryStatus(w.walletId, 'verified');
  mgr.revoke(w.walletId);
  const again = await provision(mgr);
  eq(again.walletId, w.walletId, 'same wallet id is reused');
  eq(again.deploymentStatus, 'not_deployed', 'deployment reset');
  eq(again.recoveryCredentialStatus, 'not_installed', 'recovery reset');
  eq(again.credentialIndex, null, 'credential index reset');
  eq(again.threshold, null, 'threshold reset');
  eq(again.recoveryPublicKeyHex, null, 'recovery key reset');
  eq(again.accountAddress, null, 'account reset');
});

// ── C. getPaymentReadiness matrix ───────────────────────────────────────────

test('08. fresh provisioned wallet: ready false; missing account, agent_credential, recovery_credential, signing_binding, funded; key stored, boundary unknown (not bound yet)', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready');
  eq(r.missing.join(','), 'account,agent_credential,recovery_credential,signing_binding,funded', 'missing in order');
  eq(r.accountAddress, null, 'no account');
  eq(r.agentCredential, 'not_deployed', 'agent credential');
  eq(r.recoveryCredential, 'not_installed', 'recovery credential');
  eq(r.signingKey, 'stored', 'key stored at provision');
  eq(r.signingBinding, 'mismatch', 'no account to bind the key to yet');
  eq(r.signingBoundary, 'unknown', 'umbrella: key present but not bound');
  eq(r.funded, false, 'not funded');
});

test('09. account recorded but unfunded: missing agent_credential, recovery_credential, funded', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 0n, SENDER);
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready');
  eq(r.missing.join(','), 'agent_credential,recovery_credential,funded', 'missing');
  eq(r.accountAddress, SENDER, 'account present');
});

test('10. deployed + funded, recovery not installed: only recovery_credential is missing', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step1_deployed', { credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY });
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready');
  eq(r.missing.join(','), 'recovery_credential', 'only recovery missing');
  eq(r.agentCredential, 'deployed', 'agent credential deployed');
});

test('11. recovery installed but not verified: ready false; recoveryCredential is installed_unverified', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', { credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY });
  mgr.recordRecoveryStatus(w.walletId, 'installed');
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'installed is NOT enough');
  eq(r.recoveryCredential, 'installed_unverified', 'installed_unverified');
  eq(r.missing.join(','), 'recovery_credential', 'recovery still missing');
});

test('12. recovery pending: installed_unverified, not ready', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step1_deployed', { credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY });
  mgr.recordRecoveryStatus(w.walletId, 'pending');
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'pending is NOT enough');
  eq(r.recoveryCredential, 'installed_unverified', 'pending maps to installed_unverified');
});

test('13. all prerequisites met: ready true, missing empty', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', { credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY });
  mgr.recordRecoveryStatus(w.walletId, 'verified');
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, true, 'ready');
  eq(r.missing.length, 0, 'nothing missing');
  eq(r.agentCredential, 'deployed', 'agent credential');
  eq(r.recoveryCredential, 'verified', 'recovery credential');
  eq(r.signingBoundary, 'ok', 'boundary');
  eq(r.funded, true, 'funded');
});

test('14. deployment failed: agentCredential is unknown; not ready', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'failed', { reason: 'submission_failed' });
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready');
  eq(r.agentCredential, 'unknown', 'failed maps to unknown');
  ok(r.missing.includes('agent_credential'), 'agent_credential missing');
});

test('15. signing boundary unavailable (has throws signing_service_unavailable): boundary unavailable, missing includes signing_key', async () => {
  const inner = new InMemoryWalletKeyStore();
  const { mgr } = managerWith(new ThrowingHasKeyStore(inner, new Error('signing_service_unavailable: connect ENOENT /tmp/nonexistent.sock')));
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', { credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY });
  mgr.recordRecoveryStatus(w.walletId, 'verified');
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready when the boundary is down');
  eq(r.signingBoundary, 'unavailable', 'boundary unavailable');
  eq(r.signingKey, 'unavailable', 'key probe unavailable');
  eq(r.signingBinding, 'verified', 'custody state still readable, key matches');
  eq(r.missing.join(','), 'signing_key', 'only the key probe is missing');
});

test('16. signing boundary throws an unexpected error: boundary unknown, missing includes signing_key', async () => {
  const inner = new InMemoryWalletKeyStore();
  const { mgr } = managerWith(new ThrowingHasKeyStore(inner, new Error('boom: disk exploded')));
  const w = await provision(mgr);
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.signingBoundary, 'unknown', 'boundary unknown');
  eq(r.signingKey, 'unknown', 'key probe unknown');
  ok(r.missing.includes('signing_key'), 'signing_key missing');
  eq(r.ready, false, 'not ready');
});

test('17. missing wallet record: ready false; missing contains account; fields report the unmet state', () => {
  const { mgr } = managerWith();
  const r = mgr.getPaymentReadiness('w_nope');
  eq(r.ready, false, 'not ready');
  ok(r.missing.includes('account'), 'account missing');
  eq(r.accountAddress, null, 'no account');
  eq(r.agentCredential, 'not_deployed', 'agent credential');
  eq(r.recoveryCredential, 'not_installed', 'recovery credential');
  eq(r.funded, false, 'not funded');
});

test('18. revoked wallet: ready false; missing policy + suspension (revoke also revokes the permission)', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', { credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY });
  mgr.recordRecoveryStatus(w.walletId, 'verified');
  eq(mgr.getPaymentReadiness(w.walletId).ready, true, 'ready before revoke');
  mgr.revoke(w.walletId);
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready after revoke');
  eq(r.suspension, 'revoked', 'suspension is revoked');
  eq(r.policy, 'denied', 'permission revoked with the wallet');
  eq(r.signingKey, 'stored', 'revoked key is kept for audit');
  eq(r.signingBinding, 'verified', 'key still matches the record');
  eq(r.missing.join(','), 'policy,suspension', 'policy + suspension missing after revoke');
});

test('19. paused wallet: ready false; missing policy + suspension (pause also pauses the permission)', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', { credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY });
  mgr.recordRecoveryStatus(w.walletId, 'verified');
  mgr.pause(w.walletId);
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready while paused');
  eq(r.suspension, 'suspended', 'suspension is suspended');
  eq(r.policy, 'denied', 'permission paused with the wallet');
  eq(r.missing.join(','), 'policy,suspension', 'policy + suspension missing while paused');
});

// ── D. verifyRecoveryCredential ─────────────────────────────────────────────

test('20. verified: 2 credentials, threshold 1, recovery key at index 1 matches', async () => {
  const r = await verifyRecoveryCredential(verifyArgs());
  eq(r.verified, true, 'verified');
  eq(r.evidence.credentialCount, 2, 'credential count');
  eq(r.evidence.threshold, 1, 'threshold');
  eq(r.evidence.credentialIndexes.join(','), '0,1', 'indexes');
  eq(r.evidence.recoveryIndex, 1, 'recovery index');
  eq(r.evidence.recoveryPublicKeyHex, RECOVERY_KEY, 'recovery key');
  eq(r.evidence.matchesExpected, true, 'matches');
});

test('21. wrong recovery key: recovery_key_mismatch', async () => {
  const r = await verifyRecoveryCredential(verifyArgs({
    client: { getAccountInfo: async () => stubInfo(SENDER, 1, { 0: credEntry(AGENT_KEY), 1: credEntry(OTHER_KEY) }) },
  }));
  eq(r.verified, false, 'not verified');
  eq((r as { reason: string }).reason, 'recovery_key_mismatch', 'reason');
  eq(r.evidence.matchesExpected, false, 'no match');
  eq(r.evidence.recoveryPublicKeyHex, OTHER_KEY, 'evidence carries the key that IS on chain');
});

test('22. threshold 2: threshold_mismatch', async () => {
  const r = await verifyRecoveryCredential(verifyArgs({
    client: { getAccountInfo: async () => stubInfo(SENDER, 2, { 0: credEntry(AGENT_KEY), 1: credEntry(RECOVERY_KEY) }) },
  }));
  eq(r.verified, false, 'not verified');
  eq((r as { reason: string }).reason, 'threshold_mismatch', 'reason');
  eq(r.evidence.threshold, 2, 'evidence threshold');
});

test('23. only 1 credential: insufficient_credentials', async () => {
  const r = await verifyRecoveryCredential(verifyArgs({
    client: { getAccountInfo: async () => stubInfo(SENDER, 1, { 0: credEntry(AGENT_KEY) }) },
  }));
  eq(r.verified, false, 'not verified');
  eq((r as { reason: string }).reason, 'insufficient_credentials', 'reason');
  eq(r.evidence.credentialCount, 1, 'count');
});

test('24. recovery credential missing (indexes 0 and 2): recovery_credential_missing', async () => {
  const r = await verifyRecoveryCredential(verifyArgs({
    client: { getAccountInfo: async () => stubInfo(SENDER, 1, { 0: credEntry(AGENT_KEY), 2: credEntry(RECOVERY_KEY) }) },
  }));
  eq(r.verified, false, 'not verified');
  eq((r as { reason: string }).reason, 'recovery_credential_missing', 'reason');
  eq(r.evidence.recoveryIndex, 1, 'recovery index 1 is the expected one');
});

test('25. account not found (client returns null): account_not_found', async () => {
  const r = await verifyRecoveryCredential(verifyArgs({
    client: { getAccountInfo: async () => null },
  }));
  eq(r.verified, false, 'not verified');
  eq((r as { reason: string }).reason, 'account_not_found', 'reason');
  eq(r.evidence.credentialCount, 0, 'no credentials observed');
});

test('26. client throws: account_info_unavailable', async () => {
  const r = await verifyRecoveryCredential(verifyArgs({
    client: { getAccountInfo: async () => { throw new Error('ECONNREFUSED'); } },
  }));
  eq(r.verified, false, 'not verified');
  eq((r as { reason: string }).reason, 'account_info_unavailable', 'reason');
});

test('27. ambiguous: accountCredentials missing → ambiguous_account_info', async () => {
  const r = await verifyRecoveryCredential(verifyArgs({
    client: { getAccountInfo: async () => ({ accountAddress: SENDER, accountThreshold: 1 }) },
  }));
  eq(r.verified, false, 'not verified');
  eq((r as { reason: string }).reason, 'ambiguous_account_info', 'reason');
});

test('28. ambiguous: recovery credential without credentialPublicKeys → ambiguous_credential_keys', async () => {
  const r = await verifyRecoveryCredential(verifyArgs({
    client: { getAccountInfo: async () => stubInfo(SENDER, 1, { 0: credEntry(AGENT_KEY), 1: credEntry(RECOVERY_KEY, { omitKeys: true }) }) },
  }));
  eq(r.verified, false, 'not verified');
  eq((r as { reason: string }).reason, 'ambiguous_credential_keys', 'reason');
});

test('29. ambiguous: null key entry (SDK could not interpret it) → ambiguous_credential_keys', async () => {
  const r = await verifyRecoveryCredential(verifyArgs({
    client: { getAccountInfo: async () => stubInfo(SENDER, 1, { 0: credEntry(AGENT_KEY), 1: credEntry(null, { keys: { 0: null } }) }) },
  }));
  eq(r.verified, false, 'not verified');
  eq((r as { reason: string }).reason, 'ambiguous_credential_keys', 'reason');
});

test('30. account address mismatch: account_mismatch', async () => {
  const r = await verifyRecoveryCredential(verifyArgs({
    client: { getAccountInfo: async () => stubInfo(OTHER_ACCOUNT, 1, { 0: credEntry(AGENT_KEY), 1: credEntry(RECOVERY_KEY) }) },
  }));
  eq(r.verified, false, 'not verified');
  eq((r as { reason: string }).reason, 'account_mismatch', 'reason');
});

test('31. invalid input (bad expected key, bad agent index): invalid_input', async () => {
  const badKey = await verifyRecoveryCredential(verifyArgs({ expectedRecoveryPublicKeyHex: 'zz' }));
  eq(badKey.verified, false, 'bad key refused');
  eq((badKey as { reason: string }).reason, 'invalid_input', 'reason');
  const badIndex = await verifyRecoveryCredential(verifyArgs({ agentCredentialIndex: 26 }));
  eq(badIndex.verified, false, 'bad index refused');
  eq((badIndex as { reason: string }).reason, 'invalid_input', 'reason');
  eq(badIndex.evidence.recoveryIndex, null, 'no recovery index for an invalid agent index');
});

test('32. case-insensitive match: uppercase expected key still verifies', async () => {
  const r = await verifyRecoveryCredential(verifyArgs({ expectedRecoveryPublicKeyHex: RECOVERY_KEY.toUpperCase() }));
  eq(r.verified, true, 'verified');
});

test('33. multi-key recovery credential: a match on any key verifies', async () => {
  const r = await verifyRecoveryCredential(verifyArgs({
    client: {
      getAccountInfo: async () => stubInfo(SENDER, 1, {
        0: credEntry(AGENT_KEY),
        1: credEntry(null, { keys: { 0: OTHER_KEY, 1: RECOVERY_KEY } }),
      }),
    },
  }));
  eq(r.verified, true, 'verified');
  eq(r.evidence.recoveryPublicKeyHex, RECOVERY_KEY, 'evidence carries the matching key');
});

// ── E. deploy script ────────────────────────────────────────────────────────

function runDeploy(args: string[]): { code: number; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/deploy-agent-credential.mts', ...args], {
    encoding: 'utf8',
    cwd: process.cwd(),
    timeout: 60_000,
  });
  return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

async function provisionInStateDir(stateDir: string): Promise<string> {
  const { store: pairingStore, permissions, close: closeState } = createPersistentStores(stateDir);
  const walletStore = new WalletStore({ path: join(stateDir, 'wallets.db') });
  const keyStore = createWalletKeyStore(agentKeyStoreDir(stateDir));
  const manager = new AgenticWalletManager({ store: walletStore, keyStore, permissions, pairingStore });
  try {
    const c = pairingStore.issueChallenge('1004', CAIP2);
    const { signer, accountInfo } = makeTestKey();
    const sig = await signMessage(AccountAddress.fromBase58(SENDER), c.message, signer as never);
    const paired = await pairingStore.verifyAndPair({
      agentId: '1004', walletAddress: SENDER, challengeId: c.id, signature: sig, accountInfo: accountInfo as never,
      network: CAIP2, verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    });
    if (!paired.ok) throw new Error('pairing failed');
    const challenge = createWalletChallenge({ ownerWalletAddress: SENDER, agentId: '1004', network: CAIP2, action: 'provision' });
    const sig2 = await signMessage(AccountAddress.fromBase58(SENDER), challenge.message, signer as never);
    const r = await manager.provision({
      ownerWalletAddress: SENDER, agentId: '1004', network: CAIP2, genesisHash: GENESIS, pairingId: paired.pairingId,
      challenge, signature: sig2, accountInfo: accountInfo as never,
    });
    if (!r.ok) throw new Error(`provision failed: ${(r as { reason: string }).reason}`);
    return r.wallet.walletId;
  } finally {
    closeState();
    walletStore.close();
  }
}

function readWallet(stateDir: string, walletId: string) {
  const store = new WalletStore({ path: join(stateDir, 'wallets.db') });
  try {
    return store.get(walletId);
  } finally {
    store.close();
  }
}

test('34. --help exits 0 and prints the retry procedure', () => {
  const r = runDeploy(['--help']);
  eq(r.code, 0, 'exit 0');
  ok(r.stdout.includes('Retry / partial deployment'), 'retry procedure in the help text');
  ok(r.stdout.includes('--confirm-tx'), 'confirm-tx documented');
});

test('35. dry-run step 1 with a fake identity records nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't-rec-dry1-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const identityFile = join(dir, 'identity.json');
    writeFileSync(identityFile, '{}');
    chmodSync(identityFile, 0o600);
    const cryptoFile = join(dir, 'crypto.json');
    writeFileSync(cryptoFile, '{}');
    const r = runDeploy([
      '--wallet', walletId, '--identity', identityFile, '--crypto-params', cryptoFile,
      '--credential-index', '0', '--recovery-key', RECOVERY_KEY, '--state-dir', dir, '--step', '1',
    ]);
    eq(r.code, 1, 'dry run with a fake identity fails');
    ok(r.stderr.includes('identity_invalid'), 'fails on the fake identity');
    const w = readWallet(dir, walletId)!;
    eq(w.deploymentStatus, 'not_deployed', 'deployment status untouched by the dry run');
    eq(w.recoveryCredentialStatus, 'not_installed', 'recovery status untouched by the dry run');
    eq(w.credentialIndex, null, 'no index recorded');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('36. dry-run step 2 with no account records nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't-rec-dry2-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const identityFile = join(dir, 'identity.json');
    writeFileSync(identityFile, '{}');
    chmodSync(identityFile, 0o600);
    const cryptoFile = join(dir, 'crypto.json');
    writeFileSync(cryptoFile, '{}');
    const r = runDeploy([
      '--wallet', walletId, '--identity', identityFile, '--crypto-params', cryptoFile,
      '--credential-index', '1', '--recovery-key', RECOVERY_KEY, '--state-dir', dir, '--step', '2',
    ]);
    eq(r.code, 1, 'step 2 without an account fails');
    ok(r.stderr.includes('has no on-chain account yet'), 'fails on the missing account');
    const w = readWallet(dir, walletId)!;
    eq(w.deploymentStatus, 'not_deployed', 'deployment status untouched');
    eq(w.recoveryCredentialStatus, 'not_installed', 'recovery status untouched');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('37. step 1 re-run with a recorded account and an unreachable node fails closed without re-deploying', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't-rec-retry1-'));
  try {
    const walletId = await provisionInStateDir(dir);
    // Record an account address (as step 1 would after finalization).
    const store = new WalletStore({ path: join(dir, 'wallets.db') });
    const mgr = new AgenticWalletManager({ store, keyStore: createWalletKeyStore(agentKeyStoreDir(dir)) });
    mgr.recordFunding(walletId, 0n, SENDER);
    store.close();
    const identityFile = join(dir, 'identity.json');
    writeFileSync(identityFile, '{}');
    chmodSync(identityFile, 0o600);
    const cryptoFile = join(dir, 'crypto.json');
    writeFileSync(cryptoFile, '{}');
    // The node is deliberately unreachable: the chain check must fail
    // closed, never assume the account exists and never re-deploy.
    const r = runDeploy([
      '--wallet', walletId, '--identity', identityFile, '--crypto-params', cryptoFile,
      '--credential-index', '0', '--recovery-key', RECOVERY_KEY, '--state-dir', dir, '--step', '1',
      '--node-host', '127.0.0.1', '--node-port', '1',
    ]);
    eq(r.code, 1, 'fails closed');
    ok(r.stderr.includes(SENDER), 'names the recorded account');
    ok(r.stderr.includes('refusing to re-deploy'), 'refuses to re-deploy');
    const w = readWallet(dir, walletId)!;
    eq(w.deploymentStatus, 'not_deployed', 'no deployment recorded');
    eq(w.accountAddress, SENDER, 'recorded address untouched');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── F. server serialization ─────────────────────────────────────────────────

async function serveWith(manager: AgenticWalletManager) {
  const pairing = new PairingStore({ now: () => 1_000_000_000_000 });
  // The wallet reads now require a valid active owner session
  // (Workstream B): a real SessionManager is wired in and a session
  // for the fixture owner is issued for the tests below.
  const sessions = new SessionManager();
  const token = sessions.createSession({ walletAddress: SENDER, agentId: '1004', network: CAIP2, pairingId: 'p1' }).token;
  const handler = createPairingHandler({
    store: pairing,
    session: new WalletSession(),
    getAccountInfo: async () => null,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    sessions,
    walletManager: manager,
    config: { network: CAIP2, defaultAgentId: '1004', genesisHash: GENESIS },
  });
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    token,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); sessions.close(); }),
  };
}

test('38. GET /api/wallets serializes the new fields + computed readiness', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step1_deployed', { credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY });
  const { port, token, close } = await serveWith(mgr);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/wallets?owner=${SENDER}`, { headers: { authorization: `Bearer ${token}` } });
    eq(res.status, 200, 'status');
    const body = (await res.json()) as { wallets: Array<Record<string, unknown>> };
    eq(body.wallets.length, 1, 'one wallet');
    const out = body.wallets[0]!;
    eq(out['deploymentStatus'], 'step1_deployed', 'deployment status');
    eq(out['recoveryCredentialStatus'], 'not_installed', 'recovery status');
    eq(out['credentialIndex'], 0, 'credential index');
    eq(out['threshold'], 1, 'threshold');
    eq(out['recoveryPublicKeyHex'], RECOVERY_KEY, 'recovery public key');
    eq(out['paymentReady'], false, 'not ready (recovery missing)');
    eq((out['paymentReadinessMissing'] as string[]).join(','), 'recovery_credential', 'missing');
  } finally {
    await close();
  }
});

test('39. GET /api/wallet reports paymentReady true when all prerequisites are met', async () => {
  const { mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', { credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY });
  mgr.recordRecoveryStatus(w.walletId, 'verified');
  const { port, token, close } = await serveWith(mgr);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/wallet?walletId=${w.walletId}`, { headers: { authorization: `Bearer ${token}` } });
    eq(res.status, 200, 'status');
    const body = (await res.json()) as { wallet: Record<string, unknown> };
    eq(body.wallet['paymentReady'], true, 'payment ready');
    eq((body.wallet['paymentReadinessMissing'] as string[]).length, 0, 'nothing missing');
    eq(body.wallet['recoveryCredentialStatus'], 'verified', 'recovery verified');
  } finally {
    await close();
  }
});

test('40. signing boundary down: GET /api/wallets still answers 200 with paymentReady false and signing_key missing', async () => {
  const inner = new InMemoryWalletKeyStore();
  const { store, mgr, permissions } = managerWith(inner);
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1000n, SENDER);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', { credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY });
  mgr.recordRecoveryStatus(w.walletId, 'verified');
  // Swap the manager's key store for one whose has() throws (the signing
  // service is down). The record still says verified + funded. The
  // sponsor + policy providers stay wired, so only the key probe is missing.
  const downMgr = new AgenticWalletManager({
    store,
    keyStore: new ThrowingHasKeyStore(inner, new Error('signing_service_unavailable: connect ENOENT')),
    permissions,
    sponsorReadiness: SPONSOR_READY,
    // Same sibling-A workaround as managerWith above.
    incidentStore: new RecoveryIncidentStore({ memory: true }),
  });
  const { port, token, close } = await serveWith(downMgr);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/wallets?owner=${SENDER}`, { headers: { authorization: `Bearer ${token}` } });
    eq(res.status, 200, 'still 200 when the signing boundary is down');
    const body = (await res.json()) as { wallets: Array<Record<string, unknown>> };
    const out = body.wallets[0]!;
    eq(out['paymentReady'], false, 'not ready');
    eq((out['paymentReadinessMissing'] as string[]).join(','), 'signing_key', 'only the key probe is missing');
  } finally {
    await close();
  }
});

test('41. getPaymentReadiness throwing: GET /api/wallets still answers 200, fail-closed', async () => {
  const { store, mgr } = managerWith();
  const w = await provision(mgr);
  mgr.recordFunding(w.walletId, 1000n, SENDER);
  const { port, token, close } = await serveWith(mgr);
  try {
    // Break store.get AFTER the list is read: the route's listByOwner
    // still works, but getPaymentReadiness throws inside serialiseWallet.
    const origGet = store.get.bind(store);
    (store as unknown as { get: (id: string) => unknown }).get = () => {
      throw new Error('storage exploded');
    };
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/wallets?owner=${SENDER}`, { headers: { authorization: `Bearer ${token}` } });
      eq(res.status, 200, 'still 200 when readiness throws');
      const body = (await res.json()) as { wallets: Array<Record<string, unknown>> };
      const out = body.wallets[0]!;
      eq(out['paymentReady'], false, 'fail-closed false');
      ok((out['paymentReadinessMissing'] as string[]).includes('signing_key'), 'signing_key missing in the fallback');
      ok((out['paymentReadinessMissing'] as string[]).includes('signing_binding'), 'signing_binding missing in the fallback');
      ok((out['paymentReadinessMissing'] as string[]).includes('sponsor'), 'sponsor unverifiable in the fallback');
      ok((out['paymentReadinessMissing'] as string[]).includes('policy'), 'policy unverifiable in the fallback');
      ok((out['paymentReadinessMissing'] as string[]).includes('recovery_credential'), 'recovery still reported missing');
    } finally {
      (store as unknown as { get: (id: string) => unknown }).get = origGet as (id: string) => unknown;
    }
  } finally {
    await close();
  }
});

// ── runner ───────────────────────────────────────────────────────────────────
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
console.log(`\nagent-wallet-recovery-readiness: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
