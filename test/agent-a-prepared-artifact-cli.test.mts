/**
 * VPS-side prepared-artifact validator CLI: synthetic wallet/state fixtures.
 * No signing, no broadcast, no chain calls.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { createCipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, ok } from './helpers.mjs';
import { WalletStore } from '../src/pairing/walletStore.js';
import { artifactDigest, createPreparedArtifact } from '../src/pairing/preparedArtifact.js';

const ROOT = new URL('..', import.meta.url).pathname;
const VALIDATE = new URL('../scripts/validate-prepared-artifact.mts', import.meta.url).pathname;
const PREPARE = new URL('../scripts/prepare-artifact.mts', import.meta.url).pathname;
const WALLET = 'w_artifact_cli';
const PUB = 'aa'.repeat(32), REC = 'bb'.repeat(32);
const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';

const tests: Array<[string, () => void]> = [];

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'artifact-cli-'));
  const store = new WalletStore({ path: join(dir, 'wallets.db') });
  store.save({
    walletId: WALLET, agentId: '1004', ownerWalletAddress: OWNER, network: CAIP2, genesisHash: GENESIS,
    accountAddress: null, signingPublicKeyHex: PUB, status: 'active', fundingStatus: 'unfunded',
    balanceMicroCcd: null, createdAt: 1, updatedAt: 1, deploymentStatus: 'not_deployed',
    recoveryCredentialStatus: 'not_installed', credentialIndex: null, threshold: null,
    pendingSigningPublicKeyHex: null, recoveryPublicKeyHex: REC, agentCredentialId: null,
    recoveryCredentialId: null, recoveryIdentityCredentialIndex: null,
  } as never, 'provision', 'synthetic');
  store.close();
  const artifact = createPreparedArtifact({
    walletId: WALLET, agentId: '1004', ownerWalletAddress: OWNER, credentialIndex: 2,
    usedIdentityNumbers: [0, 1], expectedAccountAddress: '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8',
    credentialId: 'cc'.repeat(32), recoveryPublicKeyHex: REC, signingPublicKeyHex: PUB,
    signDigestHex: 'dd'.repeat(32), expiryEpochSeconds: 4_000_000_000,
    deployment: { expiry: { epochSeconds: 4_000_000_000 }, unsignedCdi: { credId: 'cc'.repeat(32) } },
  });
  const path = join(dir, 'artifact.json');
  writeFileSync(path, JSON.stringify(artifact), { mode: 0o600 }); chmodSync(path, 0o600);
  return { dir, path, artifact };
}

function run(path: string, dir: string) {
  const r = spawnSync(process.execPath, ['--import', 'tsx', VALIDATE, '--artifact', path, '--wallet', WALLET, '--state-dir', dir], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status ?? -1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

tests.push(['valid artifact accepted by VPS validator CLI', () => {
  const f = fixture();
  try { const r = run(f.path, f.dir); eq(r.code, 0, r.out.slice(0, 300)); ok(r.out.includes('artifact VALID'), 'valid message'); }
  finally { rmSync(f.dir, { recursive: true, force: true }); }
}]);

tests.push(['tampered artifact rejected by VPS validator CLI', () => {
  const f = fixture();
  try {
    const a = JSON.parse(JSON.stringify(f.artifact));
    a.walletId = 'w_other';
    writeFileSync(f.path, JSON.stringify(a), { mode: 0o600 }); chmodSync(f.path, 0o600);
    const r = run(f.path, f.dir);
    eq(r.code, 1, 'refused');
    ok(/wallet id/i.test(r.out), 'wallet binding named');
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
}]);

tests.push(['artifact with secret field rejected by VPS validator CLI', () => {
  const f = fixture();
  try {
    const a = JSON.parse(JSON.stringify(f.artifact));
    a.prfKey = '11'.repeat(32);
    a.integrity.digest = artifactDigest(a);
    writeFileSync(f.path, JSON.stringify(a), { mode: 0o600 }); chmodSync(f.path, 0o600);
    const r = run(f.path, f.dir);
    eq(r.code, 1, 'refused');
    ok(/secret/i.test(r.out), 'secret named');
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
}]);

tests.push(['local prepare refuses fake identity and leaks no key material', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prepare-artifact-'));
  try {
    const password = 'synthetic-prepare-password';
    const prf = 'bb'.repeat(32), idcr = 'cc'.repeat(32), rand = 'dd'.repeat(32);
    const backup = { type: 'concordium-mobile-wallet-data', v: 1, identities: [{
      name: 'Owner identity', identityProvider: { ipInfo: { ipIdentity: 1 }, arsInfos: {} },
      identityObject: { idCredPub: 'aa'.repeat(32) }, nextAccountNumber: 2, accounts: [],
      privateIdObjectData: { aci: { prfKey: prf, credentialHolderInformation: { idCredSecret: idcr } }, randomness: rand },
    }] };
    const salt = randomBytes(16), iv = randomBytes(16);
    const key = pbkdf2Sync(password, salt, 1000, 32, 'sha256');
    const cipher = createCipheriv('AES-256-CBC', key, iv);
    const cipherText = Buffer.concat([cipher.update(JSON.stringify(backup), 'utf8'), cipher.final()]).toString('base64');
    const backupPath = join(dir, 'backup.json'), pwPath = join(dir, 'pw.txt'), cryptoPath = join(dir, 'crypto.json'), out = join(dir, 'artifact.json');
    writeFileSync(backupPath, JSON.stringify({ cipherText, metadata: { keyLen: 32, iterations: 1000, salt: salt.toString('base64'), initializationVector: iv.toString('base64'), encryptionMethod: 'AES-256', keyDerivationMethod: 'PBKDF2WithHmacSHA256', hashAlgorithm: 'sha256' } }), { mode: 0o600 });
    writeFileSync(pwPath, `${password}\n`, { mode: 0o600 });
    writeFileSync(cryptoPath, JSON.stringify({ onChainCommitmentKey: 'ee'.repeat(96), bulletproofGenerators: 'ff'.repeat(96), genesisString: GENESIS }), { mode: 0o600 });
    const r = spawnSync(process.execPath, ['--import', 'tsx', PREPARE,
      '--wallet', WALLET, '--agent-id', '1004', '--owner', OWNER,
      '--identity-from-backup', backupPath, '--wallet-identity-name', 'Owner identity',
      '--wallet-backup-password-file', pwPath, '--crypto-params', cryptoPath,
      '--credential-index', '2', '--signing-public-key', PUB, '--recovery-key', REC,
      '--out', out], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
    ok((r.status ?? 1) !== 0, 'fake identity refused by real builder');
    ok(!existsSync(out), 'no artifact written on refusal');
    for (const secret of [password, prf, idcr, rand]) ok(!(`${r.stdout}${r.stderr}`).includes(secret), `secret ${secret.slice(0, 6)} not leaked`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}]);

let failed = 0;
for (const [name, fn] of tests) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name} — ${(e as Error).message}`); }
}
console.log(`\nagent-a-prepared-artifact-cli: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
