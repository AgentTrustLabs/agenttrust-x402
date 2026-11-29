/**
 * Agent A provisioning activation readiness (Workstream A).
 *
 * Dry-run / preparation only. No broadcast, no signing with a real key,
 * no funding, no settlement. Offline except for the deploy-script spawns,
 * which never reach the node (the gates refuse before any node call; the
 * valid-pair case fails on the fake identity before building).
 *
 * Covers the exact prerequisites for Agent A:
 *   - a provisioned wallet record exists with accountAddress null and
 *     status awaiting_funding (no account is confirmed by preparation);
 *   - payment readiness for a fresh wallet is missing exactly
 *     [account, agent_credential, recovery_credential, signing_binding,
 *     funded, sponsor, policy] with recoveryGuarantee 'none' (the
 *     race-based best-effort limitation is preserved, never 'guaranteed');
 *   - the pair allocation that WOULD be used (smallest free pair from the
 *     durable used-set; index 25 refused; 13-pair capacity);
 *   - the deploy script's dry-run gates: --help exits 0, a missing wallet
 *     fails closed, a fake identity is refused by the real WASM builder
 *     (identity_invalid) with no attempt recorded, and --credential-index
 *     25 is refused before the identity file is read.
 *
 * A prepared account is not a confirmed account. A confirmed account is
 * not payment-ready until all readiness checks pass.
 */

import { eq, ok, notOk } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { createWalletKeyStore, agentKeyStoreDir } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { createPersistentStores } from '../src/pairing/persistentStores.js';
import { TESTNET_CAIP2, TESTNET_GENESIS_HASH } from '../src/pairing/agentCredentialDeployment.js';
import {
  ProvisioningStore,
  provisioningDbPath,
  allocateAgentIdentityPair,
  validateIdentityNumberPair,
  isIdentityNumberPairAvailable,
  deriveProvisioningState,
  MAX_FULLY_PROVISIONED_AGENTS_PER_IDENTITY,
} from '../src/pairing/agentProvisioning.js';
import { recoveryGuaranteeFor } from '../src/pairing/recoveryModel.js';

const CAIP2 = TESTNET_CAIP2;
const GENESIS = TESTNET_GENESIS_HASH;
const SENDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const RECOVERY_KEY = '22'.repeat(32);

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

function runDeploy(args: string[]): { code: number; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/deploy-agent-credential.mts', ...args], {
    encoding: 'utf8',
    cwd: process.cwd(),
    timeout: 60_000,
  });
  return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function writeFakeIdentity(dir: string): { identity: string; crypto: string } {
  const identity = join(dir, 'identity.json');
  writeFileSync(identity, '{}');
  chmodSync(identity, 0o600);
  const crypto = join(dir, 'crypto.json');
  writeFileSync(crypto, '{}');
  return { identity, crypto };
}

// ── A. the wallet record prerequisite ───────────────────────────────────────

test('01. fixture Agent A wallet provisions with accountAddress null, status awaiting_funding', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-readiness-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const store = new WalletStore({ path: join(dir, 'wallets.db') });
    try {
      const w = store.get(walletId);
      ok(w !== null, 'wallet record exists');
      eq(w!.accountAddress, null, 'no account address — preparation is not confirmation');
      eq(w!.status, 'awaiting_funding', 'status awaiting_funding');
      eq(w!.network, CAIP2, 'Testnet');
      eq(w!.agentId, '1004', 'agent 1004');
      eq(w!.ownerWalletAddress, SENDER, 'owner is the sender wallet');
      ok(w!.signingPublicKeyHex.length === 64, 'agent public key recorded (64 hex)');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('02. readiness for a fresh wallet: exactly the 7 missing conditions, guarantee none', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-readiness-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const { store: pairingStore, permissions, close: closeState } = createPersistentStores(dir);
    const walletStore = new WalletStore({ path: join(dir, 'wallets.db') });
    const keyStore = createWalletKeyStore(agentKeyStoreDir(dir));
    const manager = new AgenticWalletManager({ store: walletStore, keyStore, permissions, pairingStore });
    try {
      const readiness = manager.getPaymentReadiness(walletId);
      eq(readiness.ready, false, 'not ready');
      eq(readiness.missing.join(','), ['account', 'agent_credential', 'recovery_credential', 'signing_binding', 'funded', 'sponsor', 'policy'].join(','), 'exact missing list (signing_key stored, suspension clear, network testnet)');
      eq(readiness.recoveryGuarantee, 'none', 'guarantee none — never guaranteed');
      eq(readiness.signingKey, 'stored', 'signing key stored');
      eq(readiness.signingBinding, 'mismatch', 'binding mismatch until an account exists');
    } finally {
      closeState();
      walletStore.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('03. derived provisioning state for a fresh wallet: not_started, address null', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-readiness-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const { store: pairingStore, permissions, close: closeState } = createPersistentStores(dir);
    const walletStore = new WalletStore({ path: join(dir, 'wallets.db') });
    const keyStore = createWalletKeyStore(agentKeyStoreDir(dir));
    const manager = new AgenticWalletManager({ store: walletStore, keyStore, permissions, pairingStore });
    try {
      const w = manager.get(walletId)!;
      const state = manager.getProvisioningState(walletId);
      eq(state.state, 'not_started', 'not_started');
      eq(state.accountAddress, null, 'no address until confirmed');
      ok(w.credentialIndex === null, 'no identity number recorded yet');
      ok(w.recoveryCredentialId === null, 'no recovery credential id yet');
    } finally {
      closeState();
      walletStore.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── B. the pair allocation that WOULD be used ───────────────────────────────

test('04. capacity constant is 13 fully-provisioned agents per identity', () => {
  eq(MAX_FULLY_PROVISIONED_AGENTS_PER_IDENTITY, 13, '13, not 26');
});

test('05. empty used-set allocates pair (0, 1); used [0] allocates (1, 2)', () => {
  const first = allocateAgentIdentityPair([]);
  eq(first.ok, true, 'a pair is available');
  if (first.ok) {
    eq(first.pair.agentIdentityNumber, 0, 'agent 0');
    eq(first.pair.recoveryIdentityNumber, 1, 'recovery 1');
  }
  const second = allocateAgentIdentityPair([0]);
  eq(second.ok, true, 'a pair is available after 0 is used');
  if (second.ok) {
    eq(second.pair.agentIdentityNumber, 1, 'agent 1');
    eq(second.pair.recoveryIdentityNumber, 2, 'recovery 2');
  }
});

test('06. all 25 numbers used: no pair remains (13-pair capacity exhausted)', () => {
  const used = Array.from({ length: 25 }, (_, i) => i);
  const r = allocateAgentIdentityPair(used);
  eq(r.ok, false, 'no pair remains');
  if (!r.ok) eq(r.reason, 'identity_number_pair_unavailable', 'reason');
});

test('07. pair validation: 25 refused, used agent refused, free pair accepted', () => {
  const outOfRange = validateIdentityNumberPair(25, 26, []);
  eq(outOfRange.ok, false, '25 has no recovery number');
  if (!outOfRange.ok) eq(outOfRange.reason, 'credential_index_invalid', 'reason');
  const used = validateIdentityNumberPair(0, 1, [0]);
  eq(used.ok, false, 'agent 0 already used');
  if (!used.ok) eq(used.reason, 'credential_index_already_used', 'reason');
  const free = validateIdentityNumberPair(1, 2, [0]);
  eq(free.ok, true, 'pair (1, 2) is allocatable when only 0 is used');
  ok(isIdentityNumberPairAvailable([0], 1), 'predicate agrees');
  notOk(isIdentityNumberPairAvailable([0], 0), 'pair (0, 1) is not available when 0 is used');
});

test('08. durable used-set in a fresh state dir is empty (no attempt consumes an index)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-readiness-'));
  try {
    await provisionInStateDir(dir);
    const store = new ProvisioningStore({ path: provisioningDbPath(dir) });
    try {
      const used = store.usedIdentityNumbers(SENDER, CAIP2);
      eq(used.join(','), '', 'no index is consumed before a prepared attempt exists');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── C. the recovery limitation is preserved in readiness ────────────────────

test('09. recoveryGuaranteeFor never returns guaranteed (best effort or none only)', () => {
  eq(recoveryGuaranteeFor({ recoveryCredential: 'not_installed', accountThreshold: 1 }), 'none', 'not installed → none');
  eq(recoveryGuaranteeFor({ recoveryCredential: 'verified', accountThreshold: 1 }), 'race_based_best_effort', 'verified at threshold 1 → race-based best effort, never guaranteed');
  eq(recoveryGuaranteeFor({ recoveryCredential: 'verified', accountThreshold: 2 }), 'none', 'threshold 2 → none (autonomy dead, not a recovery guarantee)');
});

// ── D. the deploy script's dry-run gates (subprocess, no broadcast) ─────────

test('10. deploy script --help exits 0 and documents the dry-run', () => {
  const r = runDeploy(['--help']);
  eq(r.code, 0, '--help exits 0');
  ok(r.stdout.includes('DRY RUN'), 'documents the dry run');
  ok(r.stdout.includes('--credential-index'), 'documents the identity credential number');
});

test('11. dry-run with no wallet record fails closed and changes no state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-readiness-'));
  try {
    const { identity, crypto } = writeFakeIdentity(dir);
    const r = runDeploy([
      '--wallet', 'agent-a', '--identity', identity, '--crypto-params', crypto,
      '--credential-index', '0', '--recovery-key', RECOVERY_KEY, '--state-dir', dir, '--step', '1',
    ]);
    notOk(r.code === 0, 'non-zero exit');
    ok(r.stderr.includes('no wallet agent-a') || r.stdout.includes('no wallet agent-a'), 'refuses a missing wallet record');
    notOk(existsSync(provisioningDbPath(dir)), 'no provisioning attempt recorded');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('12. dry-run with a fixture wallet and a fake identity is refused by the real builder, no attempt recorded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-readiness-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const { identity, crypto } = writeFakeIdentity(dir);
    const r = runDeploy([
      '--wallet', walletId, '--identity', identity, '--crypto-params', crypto,
      '--credential-index', '0', '--recovery-key', RECOVERY_KEY, '--state-dir', dir, '--step', '1',
    ]);
    notOk(r.code === 0, 'non-zero exit');
    ok(r.stderr.includes('identity_invalid') || r.stdout.includes('identity_invalid'), 'the real WASM builder rejects the fake identity');
    const store = new ProvisioningStore({ path: provisioningDbPath(dir) });
    try {
      eq(store.getActiveAttempt(walletId), null, 'a refused build records no attempt');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('13. --credential-index 25 is refused before the identity file is read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-readiness-'));
  try {
    const walletId = await provisionInStateDir(dir);
    // No identity file at all: the refusal must happen before the file is read.
    const r = runDeploy([
      '--wallet', walletId, '--identity', join(dir, 'missing-identity.json'), '--crypto-params', join(dir, 'missing-crypto.json'),
      '--credential-index', '25', '--recovery-key', RECOVERY_KEY, '--state-dir', dir, '--step', '1',
    ]);
    notOk(r.code === 0, 'non-zero exit');
    ok((r.stderr + r.stdout).includes('25'), 'the refusal names index 25');
    notOk((r.stderr + r.stdout).includes('cannot stat identity'), 'refused before the identity file is read');
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
console.log(`\nagent-a-provisioning-readiness: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
