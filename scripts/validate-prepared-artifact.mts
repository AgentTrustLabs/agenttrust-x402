/**
 * VPS-side validation of a locally prepared step-1 artifact.
 * Read-only: verifies wallet/state/digest bindings. NEVER signs, submits or
 * broadcasts anything.
 *
 *   npx tsx scripts/validate-prepared-artifact.mts \
 *     --artifact <file> --wallet <id> --state-dir <dir> [--recovery-key <64-hex>]
 */
import { WalletStore } from '../src/pairing/walletStore.js';
import { ProvisioningStore, deriveProvisioningState } from '../src/pairing/agentProvisioning.js';
import { TESTNET_GENESIS_HASH } from '../src/pairing/agentCredentialDeployment.js';
import { validatePreparedArtifact } from '../src/pairing/preparedArtifact.js';
import { readFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const value = (f: string): string | undefined => {
  const i = argv.indexOf(f);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  return v && !v.startsWith('--') ? v : undefined;
};
const fail = (m: string): never => { console.error(`validate-prepared-artifact: ${m}`); process.exit(1); };
const required = (f: string): string => value(f) ?? fail(`${f} is required`);
const artifactPath = required('--artifact');
const walletId = required('--wallet');
const stateDir = required('--state-dir');

let raw: unknown;
try { raw = JSON.parse(readFileSync(artifactPath, 'utf8')); }
catch (e) { fail(`cannot read artifact: ${(e as Error)?.message ?? e}`); }

const walletStore = new WalletStore({ path: `${stateDir}/wallets.db` });
const wallet = walletStore.get(walletId);
if (!wallet) fail(`no wallet ${walletId} in ${stateDir}/wallets.db`);
if (wallet.network !== 'ccd:4221332d34e1694168c2a0c0b3fd0f27') fail('wallet is not on Testnet');
if (wallet.status === 'revoked' || wallet.status === 'paused' || wallet.status === 'recovery_required') fail(`wallet status ${wallet.status}`);
const store = new ProvisioningStore({ path: `${stateDir}/provisioning.db` });
try {
  const attempt = store.getActiveAttempt(walletId);
  const provisioning = deriveProvisioningState(wallet, attempt, undefined);
  const knownDigests: string[] = [];
  if (attempt !== null && attempt.buildJson) {
    try {
      const parsed = JSON.parse(attempt.buildJson) as Record<string, unknown>;
      if (typeof parsed['signDigestHex'] === 'string') knownDigests.push(parsed['signDigestHex']);
    } catch { /* malformed stored build refuses below */ }
  }
  const expectedRecovery = typeof value('--recovery-key') === 'string'
    ? (value('--recovery-key') as string)
    : wallet.recoveryPublicKeyHex;
  const result = validatePreparedArtifact(raw, {
    walletId,
    network: wallet.network,
    genesisHash: TESTNET_GENESIS_HASH,
    signingPublicKeyHex: wallet.signingPublicKeyHex,
    agentId: wallet.agentId,
    ownerWalletAddress: wallet.ownerWalletAddress,
    expectedCredentialIndex: wallet.credentialIndex ?? undefined,
    recoveryPublicKeyHex: expectedRecovery,
    accountAddress: wallet.accountAddress,
    provisioningState: provisioning.state,
    knownDigests,
  });
  if (!result.ok) fail(result.reason);
  console.log('artifact VALID against this VPS wallet/state (not signed, not broadcast)');
  console.log(`  wallet: ${walletId} · credential index: ${result.artifact.credentialIndex}`);
  console.log(`  expected account: ${result.artifact.expectedAccountAddress}`);
  console.log(`  sign digest: ${result.artifact.signDigestHex}`);
  console.log('  next operator decision: review, then approve a separate signing/broadcast step.');
} finally {
  store.close();
}

