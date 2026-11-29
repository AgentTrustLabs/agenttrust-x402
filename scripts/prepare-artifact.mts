/**
 * LOCAL operator step: build an UNSIGNED Agent A step-1 credential deployment
 * from an encrypted wallet backup, then write a non-secret prepared artifact.
 * No private key, no signature, no submission. Never run on the VPS.
 *
 *   npx tsx scripts/prepare-artifact.mts \
 *     --wallet <id> --agent-id 1004 --owner <account> \
 *     --identity-from-backup <backup.json> --wallet-identity-name <name> \
 *     --wallet-backup-password-file <0600 file> \
 *     --crypto-params <file> --credential-index <N> \
 *     --signing-public-key <64-hex-from-VPS> --recovery-key <64-hex> \
 *     --out <artifact.json>
 */
import { writeFileSync, statSync } from 'node:fs';
import { decryptMobileWalletExport } from '@concordium/web-sdk/nodejs';
import {
  backupFileProblem,
  identityInputFromBackupIdentity,
  readPasswordFile,
  selectBackupIdentity,
  usedIdentityNumbersFromBackupIdentity,
} from '../src/pairing/usedIdentityNumbers.js';
import {
  TESTNET_CAIP2,
  TESTNET_GENESIS_HASH,
  buildAgentCredentialDeployment,
} from '../src/pairing/agentCredentialDeployment.js';
import { createPreparedArtifact } from '../src/pairing/preparedArtifact.js';

const argv = process.argv.slice(2);
const value = (f: string): string | undefined => {
  const i = argv.indexOf(f);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  return v && !v.startsWith('--') ? v : undefined;
};
const fail = (m: string): never => { console.error(`prepare-artifact: ${m}`); process.exit(1); };
const required = (f: string): string => value(f) ?? fail(`${f} is required`);

const walletId = required('--wallet');
const agentId = required('--agent-id');
const owner = required('--owner');
const backupPath = required('--identity-from-backup');
const passwordPath = required('--wallet-backup-password-file');
const cryptoPath = required('--crypto-params');
const outPath = required('--out');
const signingPublicKeyHex = required('--signing-public-key');
const recoveryKey = required('--recovery-key');
const credentialIndex = Number(required('--credential-index'));
const identityName = value('--wallet-identity-name');
if (!Number.isInteger(credentialIndex)) fail('--credential-index must be an integer');
if (!/^[0-9a-fA-F]{64}$/.test(signingPublicKeyHex)) fail('--signing-public-key must be 64-hex');
if (!/^[0-9a-fA-F]{64}$/.test(recoveryKey)) fail('--recovery-key must be 64-hex');
if (signingPublicKeyHex.toLowerCase() === recoveryKey.toLowerCase()) fail('recovery key equals agent key');

for (const [label, p] of [['backup', backupPath], ['crypto params', cryptoPath]] as const) {
  const problem = backupFileProblem(p);
  if (problem !== null) fail(`${label}: ${problem}`);
}
const pw = readPasswordFile(passwordPath);
if (!pw.ok) fail(pw.reason);
let decrypted: unknown;
try { decrypted = decryptMobileWalletExport(JSON.parse((await import('node:fs')).readFileSync(backupPath, 'utf8')), pw.password); }
catch (e) { fail(`cannot decrypt backup locally: ${(e as Error)?.message ?? e}`); }
const selected = selectBackupIdentity(decrypted, identityName);
if (!selected.ok) fail(selected.reason);
const identityResult = identityInputFromBackupIdentity(selected.identity);
if (!identityResult.ok) fail(identityResult.reason);
const usedResult = usedIdentityNumbersFromBackupIdentity(selected.identity);
if (!usedResult.ok) fail(usedResult.reason);
if (usedResult.used.includes(credentialIndex)) fail(`identity credential number ${credentialIndex} is already used`);
const cryptoParams = JSON.parse((await import('node:fs')).readFileSync(cryptoPath, 'utf8'));
const expiryLead = Number(value('--expiry-seconds') ?? 3600);
if (!Number.isInteger(expiryLead) || expiryLead < 60 || expiryLead > 86_400) fail('--expiry-seconds must be 60..86400');
const expiryEpochSeconds = Math.floor(Date.now() / 1000) + expiryLead;

const built = buildAgentCredentialDeployment({
  identity: identityResult.identityInput,
  cryptographicParameters: cryptoParams,
  agentPublicKeyHex: signingPublicKeyHex,
  recoveryPublicKeyHex: recoveryKey,
  credentialIndex,
  usedCredentialIndexes: usedResult.used,
  expiryEpochSeconds,
  network: TESTNET_CAIP2,
  genesisHash: TESTNET_GENESIS_HASH,
});
if (!built.ok) fail(`builder refused: ${built.reason}${built.detail ? ` — ${built.detail}` : ''}`);
// `built.randomness` is privacy-sensitive: deliberately NOT included.
const artifact = createPreparedArtifact({
  walletId,
  agentId,
  ownerWalletAddress: owner,
  credentialIndex,
  usedIdentityNumbers: usedResult.used,
  expectedAccountAddress: built.build.expectedAccountAddress,
  credentialId: built.build.credentialId,
  recoveryPublicKeyHex: recoveryKey,
  signingPublicKeyHex,
  signDigestHex: built.build.signDigestHex,
  expiryEpochSeconds: built.build.expiryEpochSeconds,
  deployment: built.build.deployment,
});
writeFileSync(outPath, JSON.stringify(artifact, null, 2), { mode: 0o600 });
if ((statSync(outPath).mode & 0o777) !== 0o600) fail('artifact file is not 0600');
console.log('prepared artifact written (no signature, no broadcast)');
console.log(`  wallet: ${walletId} · identity credential number: ${credentialIndex}`);
console.log(`  expected account: ${artifact.expectedAccountAddress}`);
console.log(`  sign digest: ${artifact.signDigestHex}`);
console.log(`  integrity sha256: ${artifact.integrity.digest}`);
console.log(`  output: ${outPath} (0600)`);
