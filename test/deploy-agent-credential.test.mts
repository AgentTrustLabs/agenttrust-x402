/**
 * deploy-agent-credential.mts — CLI gates (dry-run default, no broadcast).
 *
 * Rules pinned here:
 *   - dry-run is the default: without --live nothing is submitted;
 *   - the identity file must be mode 0600 and its contents are never
 *     printed;
 *   - only Testnet is accepted; a bad network, a missing wallet, or a
 *     used identity number refuses before any build;
 *   - step 2 without a confirmed step-1 attempt refuses;
 *   - a fabricated (proof-invalid) identity fails the build CLOSED:
 *     no attempt is recorded and the wallet record is untouched.
 *
 * The live submit path (real build + typed YES + vault unlock) needs
 * operator IdentityInput, which does not exist in this repo — it is
 * NOT tested here and must not be faked into passing.
 *
 * Fixture data only — no chain, no broadcast, no signing, no vault.
 * The spawned script opens a gRPC client object but never connects
 * (all paths under test exit before any node call).
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/deploy-agent-credential.test.mts
 */

import { eq, ok } from './helpers.mjs';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WalletStore, type WalletRecord } from '../src/pairing/walletStore.js';
import { ProvisioningStore } from '../src/pairing/agentProvisioning.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name, fn) => tests.push([name, fn]);

const REPO_ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SENDER = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const AGENT_KEY = 'aa'.repeat(32);
const RECOVERY_KEY = 'bb'.repeat(32);
const WALLET_ID = 'w_' + 'a1'.repeat(12);
const NOW_SEC = 1_790_000_000;

function run(args: string[]) {
  const r = spawnSync('node', ['node_modules/tsx/dist/cli.mjs', 'scripts/deploy-agent-credential.mts', ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
}

function walletRecord(): WalletRecord {
  return {
    walletId: WALLET_ID,
    agentId: '1004',
    ownerWalletAddress: OWNER,
    network: CAIP2,
    genesisHash: GENESIS,
    accountAddress: null,
    signingPublicKeyHex: AGENT_KEY,
    status: 'active',
    fundingStatus: 'unfunded',
    balanceMicroCcd: null,
    createdAt: NOW_SEC,
    updatedAt: NOW_SEC,
    deploymentStatus: 'not_deployed',
    recoveryCredentialStatus: 'not_installed',
    credentialIndex: null,
    threshold: null,
    pendingSigningPublicKeyHex: null,
    recoveryPublicKeyHex: RECOVERY_KEY,
    agentCredentialId: null,
    recoveryCredentialId: null,
    recoveryIdentityCredentialIndex: null,
  };
}

/** Shape-valid (proof-invalid) identity + crypto params; never a real identity. */
function fixtureFiles(dir: string, mode: number): { identity: string; cryptoParams: string } {
  const identity = join(dir, 'identity.json');
  const cryptoParams = join(dir, 'crypto-params.json');
  writeFileSync(identity, JSON.stringify({
    identityProvider: { ipInfo: { ipIdentity: 0 }, arsInfos: {} },
    identityObject: {},
    prfKey: '11'.repeat(32),
    idCredSecret: '22'.repeat(32),
    randomness: '33'.repeat(32),
  }));
  writeFileSync(cryptoParams, JSON.stringify({
    onChainCommitmentKey: 'aa',
    bulletproofGenerators: 'bb',
    genesisString: 'Concordium Testnet Version 5',
  }));
  chmodSync(identity, mode);
  chmodSync(cryptoParams, 0o644);
  return { identity, cryptoParams };
}

function baseArgs(dir: string, files: { identity: string; cryptoParams: string }): string[] {
  return [
    '--wallet', WALLET_ID,
    '--agent-id', '1004',
    '--owner', OWNER,
    '--identity', files.identity,
    '--crypto-params', files.cryptoParams,
    '--credential-index', '3',
    '--recovery-key', RECOVERY_KEY,
    '--state-dir', dir,
    '--wallet-db', join(dir, 'wallets.db'),
  ];
}

function seedWallet(dir: string): void {
  const store = new WalletStore({ path: join(dir, 'wallets.db') });
  store.save(walletRecord(), 'created', 'test');
  store.close();
}

test('01. --help prints usage and exits 0', () => {
  const r = run(['--help']);
  eq(r.status, 0, 'help exits 0');
  ok(r.out.includes('DRY-RUN IS THE DEFAULT'), 'usage names dry-run default');
  ok(r.out.includes('--live'), 'usage names --live');
});

test('02. missing required flags refuse with exit 2', () => {
  const r = run(['--wallet', WALLET_ID]);
  eq(r.status, 2, 'missing flags exit 2');
  ok(r.out.includes('missing required flag'), 'names the missing flag');
});

test('03. identity file that is not mode 0600 refuses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-cli-'));
  try {
    const files = fixtureFiles(dir, 0o644);
    seedWallet(dir);
    const r = run(baseArgs(dir, files));
    eq(r.status, 2, 'non-0600 identity exits 2');
    ok(r.out.includes('mode 0600'), 'names the mode requirement');
    ok(!r.out.includes('11'.repeat(32)), 'identity contents are never printed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('04. malformed identity JSON refuses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-cli-'));
  try {
    const identity = join(dir, 'identity.json');
    writeFileSync(identity, '{not json');
    chmodSync(identity, 0o600);
    const cryptoParams = join(dir, 'crypto-params.json');
    writeFileSync(cryptoParams, '{}');
    seedWallet(dir);
    const r = run(baseArgs(dir, { identity, cryptoParams }));
    eq(r.status, 2, 'malformed identity exits 2');
    ok(r.out.includes('not valid JSON'), 'names the problem');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('05. only Testnet is accepted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-cli-'));
  try {
    const files = fixtureFiles(dir, 0o600);
    seedWallet(dir);
    const r = run([...baseArgs(dir, files), '--network', 'ccd:9dd9ca4d19e2266b3d488669d407423c5bff5b4c6a37f4b6d5b3a3b3a3b3a3b3a3']);
    eq(r.status, 2, 'non-testnet exits 2');
    ok(r.out.includes('only Testnet'), 'names the refusal');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('06. unknown wallet refuses before any build', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-cli-'));
  try {
    const files = fixtureFiles(dir, 0o600);
    seedWallet(dir);
    const r = run(baseArgs(dir, files).map((a) => (a === WALLET_ID ? 'w_missing' : a)));
    eq(r.status, 2, 'unknown wallet exits 2');
    ok(r.out.includes('wallet not found'), 'names the refusal');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('07. dry-run with a proof-invalid identity fails CLOSED: no attempt, record untouched', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-cli-'));
  try {
    const files = fixtureFiles(dir, 0o600);
    seedWallet(dir);
    const r = run(baseArgs(dir, files));
    eq(r.status, 1, 'fabricated identity build fails with exit 1');
    ok(r.out.includes('build refused'), 'names the build refusal');
    ok(!r.out.includes('11'.repeat(32)), 'identity contents are never printed');
    ok(!r.out.includes('submitted'), 'nothing submitted');
    const prov = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
    eq(prov.listAttempts(WALLET_ID).length, 0, 'no attempt recorded');
    prov.close();
    const store = new WalletStore({ path: join(dir, 'wallets.db') });
    eq(store.get(WALLET_ID)!.deploymentStatus, 'not_deployed', 'wallet record untouched');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('08. --live with a proof-invalid identity fails at the build, before any gate or submit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-cli-'));
  try {
    const files = fixtureFiles(dir, 0o600);
    seedWallet(dir);
    const r = run([...baseArgs(dir, files), '--live']);
    eq(r.status, 1, 'live with bad identity exits 1 at the build');
    ok(r.out.includes('prepare refused') || r.out.includes('build refused'), 'fails at prepare/build, not the gate');
    ok(!r.out.includes('Type YES'), 'never reaches the confirmation prompt');
    const prov = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
    eq(prov.listAttempts(WALLET_ID).length, 0, 'no attempt recorded');
    prov.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('09. step 2 without a confirmed step-1 attempt refuses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-cli-'));
  try {
    const files = fixtureFiles(dir, 0o600);
    seedWallet(dir);
    const r = run([...baseArgs(dir, files), '--step', '2']);
    eq(r.status, 2, 'step 2 without confirmation exits 2');
    ok(r.out.includes('no confirmed step-1 attempt'), 'names the refusal');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('10. used identity number refuses before any build', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-cli-'));
  try {
    const files = fixtureFiles(dir, 0o600);
    seedWallet(dir);
    // Another wallet on the same owner already reserved index 3.
    const prov = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
    prov.createPreparedAttempt({
      walletId: 'w_' + 'b2'.repeat(12),
      agentId: '1004',
      ownerWalletAddress: OWNER,
      network: CAIP2,
      identityCredentialIndex: 3 as never,
      agentPublicKeyHex: 'cc'.repeat(32),
      recoveryPublicKeyHex: 'dd'.repeat(32),
      build: {
        credentialIndex: 3,
        expiryEpochSeconds: NOW_SEC + 3600,
        deployment: { expiry: {}, unsignedCdi: {} },
        signDigestHex: 'cd'.repeat(32),
        expectedAccountAddress: SENDER,
        credentialId: 'ab'.repeat(48),
        deploymentJsonBytes: 123,
        blockEnergyNRG: 54100n,
        transactionFeeMicroCcd: 0n,
        maxEnergyNRG: null,
        estimatedFeeMicroCcd: null,
        randomness: {},
      } as never,
      nowSec: NOW_SEC,
    });
    prov.close();
    const r = run(baseArgs(dir, files));
    eq(r.status, 2, 'collision exits 2');
    ok(r.out.includes('already used'), 'names the collision');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
console.log(`\ndeploy-agent-credential: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
