/**
 * Agent A provisioning preflight (Workstream D).
 *
 * Dry-run / preparation only. No broadcast, no signing with a real key,
 * no funding, no settlement. Offline except for the deploy-script spawns,
 * which never reach the node (the gates refuse before any node call; the
 * valid-pair case fails on the fake identity before building).
 *
 * Covers the preflight gates for Agent A:
 *   - identity file: permission enforcement (0600 only), missing file,
 *     invalid JSON, and the real WASM builder refusing a fake identity
 *     (identity_invalid) — the builder accepts the ACTUAL IdentityInput
 *     only; no actual IdentityInput exists in this environment, so the
 *     accept path is NOT testable here and is reported as such;
 *   - recovery key: 64-hex format validation (no fabricated key, no
 *     key is generated or recorded by this suite);
 *   - used identity numbers: the durable used-set is empty, so the
 *     allocator returns (0, 1) — the recommended pair (1, 2) requires
 *     the operator's evidence that identity 0 is used, and is
 *     UNVERIFIED without it;
 *   - credential-index separation: index 25 refused before the identity
 *     file is read; account index = max+1 from AccountInfo, never the
 *     identity number;
 *   - preparation state: a refused build records NO attempt and NO
 *     wallet-record change; a prepared attempt's expected address is
 *     never an account; step 2 refuses before step 1 exists.
 *
 * A prepared account is not a confirmed account. A confirmed account is
 * not payment-ready until all readiness checks pass.
 */

import { eq, ok, notOk } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign, createCipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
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
  AGENT_ACCOUNT_CREDENTIAL_INDEX,
  RECOVERY_ACCOUNT_CREDENTIAL_INDEX,
  ProvisioningStore,
  provisioningDbPath,
  allocateAgentIdentityPair,
  asIdentityCredentialNumber,
  deriveProvisioningState,
  nextAccountCredentialIndex,
  type ProvisioningAttempt,
  type ProvisioningWalletView,
} from '../src/pairing/agentProvisioning.js';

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

function writeFakeIdentity(dir: string, mode = 0o600): { identity: string; crypto: string } {
  const identity = join(dir, 'identity.json');
  writeFileSync(identity, '{}');
  chmodSync(identity, mode);
  const crypto = join(dir, 'crypto.json');
  writeFileSync(crypto, '{}');
  return { identity, crypto };
}

/** The store file is created at startup even when nothing is recorded: assert no ATTEMPT exists, not that the file is absent. */
function noAttemptRecorded(dir: string, walletId: string): void {
  const dbPath = provisioningDbPath(dir);
  if (!existsSync(dbPath)) return; // no store file at all → no attempt
  const store = new ProvisioningStore({ path: dbPath });
  try {
    eq(store.getActiveAttempt(walletId), null, 'no active provisioning attempt recorded');
    eq(store.getConfirmedAttempt(walletId), null, 'no confirmed provisioning attempt recorded');
  } finally {
    store.close();
  }
}

// ── A. identity file gates ──────────────────────────────────────────────────

test('01. identity file with mode 0644 is refused (must be 0600), no attempt recorded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-preflight-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const { identity, crypto } = writeFakeIdentity(dir, 0o644);
    const r = runDeploy([
      '--wallet', walletId, '--identity', identity, '--crypto-params', crypto,
      '--credential-index', '0', '--recovery-key', RECOVERY_KEY, '--state-dir', dir, '--step', '1',
    ]);
    notOk(r.code === 0, 'non-zero exit');
    ok((r.stderr + r.stdout).includes('must be 0600'), 'the refusal names the 0600 requirement');
    ok((r.stderr + r.stdout).includes('644'), 'the refusal names the actual mode');
    noAttemptRecorded(dir, walletId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('02. identity file with mode 0600 and fake JSON is refused by the real builder, no attempt recorded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-preflight-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const { identity, crypto } = writeFakeIdentity(dir, 0o600);
    const r = runDeploy([
      '--wallet', walletId, '--identity', identity, '--crypto-params', crypto,
      '--credential-index', '0', '--recovery-key', RECOVERY_KEY, '--state-dir', dir, '--step', '1',
    ]);
    notOk(r.code === 0, 'non-zero exit');
    ok(r.stderr.includes('identity_invalid') || r.stdout.includes('identity_invalid'), 'the real WASM builder rejects the fake identity');
    noAttemptRecorded(dir, walletId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('03. missing identity file is refused (cannot stat), no state change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-preflight-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const r = runDeploy([
      '--wallet', walletId, '--identity', join(dir, 'missing-identity.json'), '--crypto-params', join(dir, 'crypto.json'),
      '--credential-index', '0', '--recovery-key', RECOVERY_KEY, '--state-dir', dir, '--step', '1',
    ]);
    notOk(r.code === 0, 'non-zero exit');
    ok((r.stderr + r.stdout).includes('cannot stat identity'), 'the refusal names the missing identity file');
    noAttemptRecorded(dir, walletId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('04. identity file with invalid JSON is refused (not valid JSON), no state change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-preflight-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const identity = join(dir, 'identity.json');
    writeFileSync(identity, '{not json');
    chmodSync(identity, 0o600);
    const crypto = join(dir, 'crypto.json');
    writeFileSync(crypto, '{}');
    const r = runDeploy([
      '--wallet', walletId, '--identity', identity, '--crypto-params', crypto,
      '--credential-index', '0', '--recovery-key', RECOVERY_KEY, '--state-dir', dir, '--step', '1',
    ]);
    notOk(r.code === 0, 'non-zero exit');
    ok((r.stderr + r.stdout).includes('not valid JSON'), 'the refusal names the invalid JSON');
    noAttemptRecorded(dir, walletId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── B. recovery key gates ───────────────────────────────────────────────────

test('05. --recovery-key that is not 64-hex is refused, no attempt recorded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-preflight-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const { identity, crypto } = writeFakeIdentity(dir);
    const r = runDeploy([
      '--wallet', walletId, '--identity', identity, '--crypto-params', crypto,
      '--credential-index', '0', '--recovery-key', 'zz', '--state-dir', dir, '--step', '1',
    ]);
    notOk(r.code === 0, 'non-zero exit');
    ok((r.stderr + r.stdout).includes('--recovery-key must be a 64-hex public key'), 'the refusal names the recovery-key format');
    noAttemptRecorded(dir, walletId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('06. valid 64-hex recovery key + fake identity reaches the builder gate (key passed format validation)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-preflight-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const { identity, crypto } = writeFakeIdentity(dir);
    const r = runDeploy([
      '--wallet', walletId, '--identity', identity, '--crypto-params', crypto,
      '--credential-index', '0', '--recovery-key', '33'.repeat(32), '--state-dir', dir, '--step', '1',
    ]);
    notOk(r.code === 0, 'non-zero exit');
    ok(r.stderr.includes('identity_invalid') || r.stdout.includes('identity_invalid'), 'the builder gate fired, not the key-format gate');
    notOk((r.stderr + r.stdout).includes('64-hex'), 'no key-format refusal for a valid 64-hex key');
    noAttemptRecorded(dir, walletId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('07. missing --recovery-key is refused (--recovery-key is required)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-preflight-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const { identity, crypto } = writeFakeIdentity(dir);
    const r = runDeploy([
      '--wallet', walletId, '--identity', identity, '--crypto-params', crypto,
      '--credential-index', '0', '--state-dir', dir, '--step', '1',
    ]);
    notOk(r.code === 0, 'non-zero exit');
    ok((r.stderr + r.stdout).includes('--recovery-key is required'), 'the refusal names the missing recovery key');
    noAttemptRecorded(dir, walletId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── C. used identity numbers — evidence, not inference ──────────────────────

test('08. durable used-set in a fresh state dir is empty (no attempt consumes an index)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-preflight-'));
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

test('09. empty used-set allocates pair (0, 1) — pair (1, 2) requires the operator claim that 0 is used', () => {
  const first = allocateAgentIdentityPair([]);
  eq(first.ok, true, 'a pair is available');
  if (first.ok) {
    eq(first.pair.agentIdentityNumber, 0, 'agent 0 — without evidence that 0 is used, (1, 2) is unverified');
    eq(first.pair.recoveryIdentityNumber, 1, 'recovery 1');
  }
});

test('10. used [0] allocates pair (1, 2) — the conditional recommendation', () => {
  const second = allocateAgentIdentityPair([0]);
  eq(second.ok, true, 'a pair is available after 0 is used');
  if (second.ok) {
    eq(second.pair.agentIdentityNumber, 1, 'agent 1');
    eq(second.pair.recoveryIdentityNumber, 2, 'recovery 2');
  }
});

test('11. deploy script without --used-indexes warns and proceeds to the identity gate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-preflight-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const { identity, crypto } = writeFakeIdentity(dir);
    const r = runDeploy([
      '--wallet', walletId, '--identity', identity, '--crypto-params', crypto,
      '--credential-index', '0', '--recovery-key', RECOVERY_KEY, '--state-dir', dir, '--step', '1',
    ]);
    notOk(r.code === 0, 'non-zero exit');
    ok(r.stdout.includes('WARNING: --used-indexes was not supplied'), 'the missing-used-indexes warning is printed');
    ok(r.stderr.includes('identity_invalid') || r.stdout.includes('identity_invalid'), 'the build then proceeds to the identity gate');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('11b. operator workflow: local wallet backup yields identity numbers; password never leaked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-preflight-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const password = 'synthetic-workflow-password';
    const fakeIdentity = {
      identityProvider: { ipInfo: { ipIdentity: 1 }, arsInfos: {} },
      identityObject: { idCredPub: 'aa'.repeat(32) },
      prfKey: 'bb'.repeat(32), idCredSecret: 'cc'.repeat(32), randomness: 'dd'.repeat(32),
    };
    const identity = join(dir, 'identity.json');
    writeFileSync(identity, JSON.stringify(fakeIdentity), { mode: 0o600 });
    chmodSync(identity, 0o600);
    const crypto = join(dir, 'crypto.json');
    writeFileSync(crypto, JSON.stringify({
      onChainCommitmentKey: 'ee'.repeat(192), bulletproofGenerators: 'ff'.repeat(192), genesisString: GENESIS,
    }), { mode: 0o600 });
    chmodSync(crypto, 0o600);
    const backup = {
      type: 'concordium-mobile-wallet-data', v: 1,
      identities: [{ ...fakeIdentity, name: 'Owner identity', nextAccountNumber: 2, accounts: [], privateIdObjectData: {} }],
    };
    const salt = randomBytes(16), iv = randomBytes(16);
    const key = pbkdf2Sync(password, salt, 1000, 32, 'sha256');
    const cipher = createCipheriv('AES-256-CBC', key, iv);
    const cipherText = Buffer.concat([cipher.update(JSON.stringify(backup), 'utf8'), cipher.final()]).toString('base64');
    const backupFile = join(dir, 'backup.json');
    writeFileSync(backupFile, JSON.stringify({
      cipherText,
      metadata: {
        keyLen: 32, iterations: 1000, salt: salt.toString('base64'), initializationVector: iv.toString('base64'),
        encryptionMethod: 'AES-256', keyDerivationMethod: 'PBKDF2WithHmacSHA256', hashAlgorithm: 'sha256',
      },
    }), { mode: 0o600 });
    chmodSync(backupFile, 0o600);
    const passwordFile = join(dir, 'password.txt');
    writeFileSync(passwordFile, `${password}\n`, { mode: 0o600 });
    chmodSync(passwordFile, 0o600);

    const r = runDeploy([
      '--wallet', walletId, '--identity', identity, '--crypto-params', crypto,
      '--credential-index', '2', '--used-indexes-from-backup', backupFile,
      '--wallet-backup-password-file', passwordFile,
      '--recovery-key', RECOVERY_KEY, '--state-dir', dir, '--step', '1',
    ]);
    ok(r.stdout.includes('wallet backup preflight:'), 'preflight summary printed');
    ok(r.stdout.includes('nextAccountNumber: 2'), 'counter printed');
    ok(r.stdout.includes('used identity numbers: 0,1'), 'used IDENTITY numbers printed');
    ok(r.stdout.includes('IDENTITY credential numbers, not ACCOUNT credential indexes'), 'domain distinction printed');
    notOk(r.stdout.includes(password) || r.stderr.includes(password), 'password never printed');
    ok(
      /identity_invalid|deployment_build_failed/.test(`${r.stdout}${r.stderr}`),
      'proceeds to the real builder gate',
    );
    noAttemptRecorded(dir, walletId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('11c. operator workflow: --identity-from-backup keeps IdentityInput in memory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-preflight-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const password = 'synthetic-identity-from-backup';
    const fakeIdentity = {
      identityProvider: { ipInfo: { ipIdentity: 1 }, arsInfos: {} },
      identityObject: { idCredPub: 'aa'.repeat(32) },
    };
    const backup = {
      type: 'concordium-mobile-wallet-data', v: 1,
      identities: [{
        ...fakeIdentity,
        name: 'Owner identity',
        nextAccountNumber: 2,
        accounts: [],
        privateIdObjectData: { aci: { prfKey: 'bb'.repeat(32), credentialHolderInformation: { idCredSecret: 'cc'.repeat(32) } }, randomness: 'dd'.repeat(32) },
      }],
    };
    const salt = randomBytes(16), iv = randomBytes(16);
    const key = pbkdf2Sync(password, salt, 1000, 32, 'sha256');
    const cipher = createCipheriv('AES-256-CBC', key, iv);
    const cipherText = Buffer.concat([cipher.update(JSON.stringify(backup), 'utf8'), cipher.final()]).toString('base64');
    const backupFile = join(dir, 'backup.json');
    writeFileSync(backupFile, JSON.stringify({
      cipherText,
      metadata: { keyLen: 32, iterations: 1000, salt: salt.toString('base64'), initializationVector: iv.toString('base64'), encryptionMethod: 'AES-256', keyDerivationMethod: 'PBKDF2WithHmacSHA256', hashAlgorithm: 'sha256' },
    }), { mode: 0o600 });
    chmodSync(backupFile, 0o600);
    const passwordFile = join(dir, 'password.txt');
    writeFileSync(passwordFile, `${password}\n`, { mode: 0o600 });
    chmodSync(passwordFile, 0o600);
    const crypto = join(dir, 'crypto.json');
    writeFileSync(crypto, JSON.stringify({ onChainCommitmentKey: 'ee'.repeat(192), bulletproofGenerators: 'ff'.repeat(192), genesisString: GENESIS }), { mode: 0o600 });

    const r = runDeploy([
      '--wallet', walletId, '--crypto-params', crypto,
      '--identity-from-backup', backupFile, '--wallet-identity-name', 'Owner identity',
      '--credential-index', '2',
      '--wallet-backup-password-file', passwordFile,
      '--recovery-key', RECOVERY_KEY, '--state-dir', dir, '--step', '1',
    ]);
    ok(r.stdout.includes('(IdentityInput derived in memory)'), 'preflight names the in-memory source');
    ok(!existsSync(join(dir, 'identity.json')), 'no IdentityInput file is written');
    notOk(r.stdout.includes(password) || r.stderr.includes(password), 'password never printed');
    for (const secret of ['bb'.repeat(32), 'cc'.repeat(32), 'dd'.repeat(32)]) {
      notOk(`${r.stdout}${r.stderr}`.includes(secret), `key material ${secret.slice(0, 6)}… never printed`);
    }
    ok(/identity_invalid|deployment_build_failed/.test(`${r.stdout}${r.stderr}`), 'reaches the real builder gate');
    noAttemptRecorded(dir, walletId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('18. local metadata binds wallet id + signing key + allocation to this state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-preflight-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const rec = new WalletStore({ path: join(dir, 'wallets.db') }).get(walletId)!;
    const metaPath = join(dir, 'metadata.json');
    writeFileSync(metaPath, JSON.stringify({
      type: 'agenttrust-local-provisioning-metadata', network: CAIP2, identityName: 'Owner identity',
      nextAccountNumber: 2, usedIdentityNumbers: [0, 1], identityInputShapeValid: true,
      walletId, signingPublicKeyHex: rec.signingPublicKeyHex,
    }), { mode: 0o600 });
    chmodSync(metaPath, 0o600);
    const { identity, crypto } = writeFakeIdentity(dir);
    const rOK = runDeploy([
      '--wallet', walletId, '--identity', identity, '--crypto-params', crypto,
      '--credential-index', '2', '--local-metadata', metaPath,
      '--recovery-key', RECOVERY_KEY, '--state-dir', dir, '--step', '1',
    ]);
    ok(rOK.code !== 0, 'dry run stops at the fake identity gate');
    ok(/identity_invalid|deployment_build_failed/.test(`${rOK.stdout}${rOK.stderr}`), 'binding accepted');

    const wrongWallet = join(dir, 'wrong-wallet.json');
    writeFileSync(wrongWallet, JSON.stringify({
      ...JSON.parse(readFileSync(metaPath, 'utf8')), walletId: 'w_does-not-exist',
    }), { mode: 0o600 });
    const rW = runDeploy([
      '--wallet', walletId, '--identity', identity, '--crypto-params', crypto,
      '--credential-index', '2', '--local-metadata', wrongWallet,
      '--recovery-key', RECOVERY_KEY, '--state-dir', dir, '--step', '1',
    ]);
    ok(rW.code !== 0, 'wrong wallet id refused');
    ok(/does not match --wallet/.test(`${rW.stdout}${rW.stderr}`), 'wallet mismatch named');

    const wrongKey = join(dir, 'wrong-key.json');
    writeFileSync(wrongKey, JSON.stringify({
      ...JSON.parse(readFileSync(metaPath, 'utf8')), signingPublicKeyHex: '00'.repeat(32),
    }), { mode: 0o600 });
    const rK = runDeploy([
      '--wallet', walletId, '--identity', identity, '--crypto-params', crypto,
      '--credential-index', '2', '--local-metadata', wrongKey,
      '--recovery-key', RECOVERY_KEY, '--state-dir', dir, '--step', '1',
    ]);
    ok(rK.code !== 0 && /signing public key does not match/.test(`${rK.stdout}${rK.stderr}`), 'signing key mismatch refused');

    const wrongIndex = runDeploy([
      '--wallet', walletId, '--identity', identity, '--crypto-params', crypto,
      '--credential-index', '3', '--local-metadata', metaPath,
      '--recovery-key', RECOVERY_KEY, '--state-dir', dir, '--step', '1',
    ]);
    ok(wrongIndex.code !== 0 && /expects credential index 2/.test(`${wrongIndex.stdout}${wrongIndex.stderr}`), 'index must match metadata counter');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('19. wrong state directory is refused (no silent alternate state)', async () => {
  const real = mkdtempSync(join(tmpdir(), 'agent-a-preflight-'));
  const other = mkdtempSync(join(tmpdir(), 'agent-a-preflight-'));
  try {
    const walletId = await provisionInStateDir(real);
    const { identity, crypto } = writeFakeIdentity(other);
    const r = runDeploy([
      '--wallet', walletId, '--identity', identity, '--crypto-params', crypto,
      '--credential-index', '2', '--recovery-key', RECOVERY_KEY, '--state-dir', other, '--step', '1',
    ]);
    ok(r.code !== 0, 'refused');
    ok(/no wallet/.test(`${r.stdout}${r.stderr}`), 'missing wallet in the supplied state dir named');
  } finally {
    rmSync(real, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

// ── D. credential-index separation ──────────────────────────────────────────

test('12. --credential-index 25 is refused before the identity file is read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-preflight-'));
  try {
    const walletId = await provisionInStateDir(dir);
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

test('13. next account credential index is max+1 from AccountInfo (gaps not filled, no index 0 refused)', () => {
  const fresh = nextAccountCredentialIndex([0]);
  eq(fresh.ok, true, 'fresh account {0} allocates 1');
  if (fresh.ok) eq(fresh.index, 1, 'recovery account index 1, whatever the identity number is');
  const second = nextAccountCredentialIndex([0, 1]);
  eq(second.ok, true, '{0,1} allocates 2');
  if (second.ok) eq(second.index, 2, 'max+1');
  const gapped = nextAccountCredentialIndex([0, 3]);
  eq(gapped.ok, true, 'gapped {0,3} still allocates max+1');
  if (gapped.ok) eq(gapped.index, 4, 'gaps are not filled for account indexes');
  const noZero = nextAccountCredentialIndex([1]);
  eq(noZero.ok, false, 'no index 0 is an inconsistent account');
  const empty = nextAccountCredentialIndex([]);
  eq(empty.ok, false, 'empty list is refused');
  const over = nextAccountCredentialIndex([0, 255]);
  eq(over.ok, false, 'max+1 above 255 is refused (payload byte limit)');
});

test('14. account index constants: agent 0, recovery 1', () => {
  eq(AGENT_ACCOUNT_CREDENTIAL_INDEX, 0, 'agent account credential index is always 0');
  eq(RECOVERY_ACCOUNT_CREDENTIAL_INDEX, 1, 'recovery account credential index is 1 on a fresh account');
});

// ── E. preparation + dry-run state ──────────────────────────────────────────

test('15. refused build records NO attempt and NO wallet-record change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-preflight-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const { identity, crypto } = writeFakeIdentity(dir);
    const r = runDeploy([
      '--wallet', walletId, '--identity', identity, '--crypto-params', crypto,
      '--credential-index', '0', '--recovery-key', RECOVERY_KEY, '--state-dir', dir, '--step', '1',
    ]);
    notOk(r.code === 0, 'non-zero exit');
    noAttemptRecorded(dir, walletId);
    const store = new WalletStore({ path: join(dir, 'wallets.db') });
    try {
      const w = store.get(walletId);
      ok(w !== null, 'wallet record still exists');
      eq(w!.accountAddress, null, 'no account address recorded');
      eq(w!.deploymentStatus, 'not_deployed', 'deployment status unchanged');
      eq(w!.credentialIndex, null, 'no identity number recorded');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('16. a prepared attempt’s expected address is never an account', () => {
  const attempt: ProvisioningAttempt = {
    attemptId: 'test-attempt',
    walletId: 'w_test',
    agentId: '1004',
    ownerWalletAddress: SENDER,
    network: CAIP2,
    state: 'prepared',
    identityCredentialIndex: asIdentityCredentialNumber(1)!,
    recoveryIdentityCredentialIndex: asIdentityCredentialNumber(2)!,
    expectedAccountAddress: '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8',
    credentialId: 'aa'.repeat(48),
    signDigestHex: 'bb'.repeat(32),
    agentPublicKeyHex: 'cc'.repeat(32),
    recoveryPublicKeyHex: 'dd'.repeat(32),
    txHash: null,
    buildJson: null,
    failureReason: null,
    createdAt: 1,
    updatedAt: 1,
  };
  const wallet: ProvisioningWalletView = { accountAddress: null, deploymentStatus: 'not_deployed' };
  const s = deriveProvisioningState(wallet, attempt);
  eq(s.state, 'prepared', 'prepared, not confirmed');
  eq(s.accountAddress, null, 'expected address is not an account until confirmed');
});

test('17. step-2 dry run with no account refuses (run step 1 first)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-preflight-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const { identity, crypto } = writeFakeIdentity(dir);
    const r = runDeploy([
      '--wallet', walletId, '--identity', identity, '--crypto-params', crypto,
      '--credential-index', '2', '--recovery-key', RECOVERY_KEY, '--state-dir', dir, '--step', '2',
    ]);
    notOk(r.code === 0, 'non-zero exit');
    ok((r.stderr + r.stdout).includes('has no on-chain account yet'), 'step 2 refuses before step 1 exists');
    noAttemptRecorded(dir, walletId);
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
console.log(`\nagent-a-provisioning-preflight: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
