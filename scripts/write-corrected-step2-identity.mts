/**
 * Write a corrected Agent A identity file for Step-2 (credNumber 2).
 *
 * Reads the Agent A seed phrase from the protected 0600 file, derives the
 * credNumber-2 attributeRandomness for every chosen attribute, and writes
 * a corrected identity file (0600) where `attributeRandomness` is the
 * credNumber-2 randomness instead of the stored credNumber-1 randomness.
 * All other identity fields (prfKey, idCredSecret, blinding randomness,
 * identityObject, identityProvider) are copied unchanged — they are
 * per-identity, not per-credential.
 *
 * The corrected identity file is what the deploy script reads, so the
 * Step-2 CDI it builds carries the correct credNumber-2 proof. The
 * credId is unchanged (a051a232...) because the credId does not depend
 * on attributeRandomness.
 *
 * No signing, no transaction, no broadcast. Seed phrase never logged.
 */
import { readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { ConcordiumHdWallet } from '@concordium/web-sdk';
import { buildRecoveryCredentialDeployment } from '../src/pairing/agentCredentialDeployment.js';

const IDENTITY_PATH = '/home/ubuntu/.config/agenttrust/agent-a-identity-v3.json';
const CRYPTO_PARAMS_PATH = '/home/ubuntu/.config/agenttrust/testnet-crypto-params.json';
const SEED_FILE = '/home/ubuntu/.config/agenttrust/agent-a-seed-phrase.txt';
const OUTPUT_PATH = '/home/ubuntu/.config/agenttrust/agent-a-identity-v3-cred2.json';
const AGENT_ACCOUNT = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const RECOVERY_KEY = 'b3183b12078c0e51d5adbfb0b103d4c4d4a329645e57655d1880032f3b0cddfa';
const IP_IDENTITY = 0;
const IDENTITY_INDEX = 0;
const CRED_NUMBER = 2;
const EXPECTED_CREDID = 'a051a232c5273ff458e6a5f4eb44dac605f39eb5004d17ad849e31ac3f819c2e84d31e4856d472427fcf114f15b365e3';

function fail(msg: string): never {
  console.error(`BLOCKED: ${msg}`);
  process.exit(1);
}

const identity = JSON.parse(readFileSync(IDENTITY_PATH, 'utf8'));
const cryptoParams = JSON.parse(readFileSync(CRYPTO_PARAMS_PATH, 'utf8'));
let seedPhrase = readFileSync(SEED_FILE, 'utf8').trim();
if (seedPhrase.split(/\s+/).length < 12) fail('seed_phrase_missing_or_too_short');

let wallet: ConcordiumHdWallet;
try {
  wallet = ConcordiumHdWallet.fromSeedPhrase(seedPhrase, 'Testnet');
} catch {
  fail('seed_phrase_invalid');
}
// Clear the phrase reference as soon as the wallet is derived.
seedPhrase = '';

// Verify the seed belongs to Agent A (fail closed on any mismatch).
const derivedPrf = wallet.getPrfKey(IP_IDENTITY, IDENTITY_INDEX).toString('hex');
const derivedIdCred = wallet.getIdCredSec(IP_IDENTITY, IDENTITY_INDEX).toString('hex');
const derivedBlinding = wallet.getSignatureBlindingRandomness(IP_IDENTITY, IDENTITY_INDEX).toString('hex');
const secretsMatch =
  derivedPrf.toLowerCase() === String(identity.prfKey).toLowerCase() &&
  derivedIdCred.toLowerCase() === String(identity.idCredSecret).toLowerCase() &&
  derivedBlinding.toLowerCase() === String(identity.randomness).toLowerCase();
if (!secretsMatch) fail('seed_phrase_does_not_match_agent_a_identity');

// Derive credNumber-2 attributeRandomness for every chosen attribute.
const chosen = (identity.identityObject as { attributeList?: { chosenAttributes?: Record<string, unknown> } }).attributeList?.chosenAttributes ?? {};
const cred2: Record<string, string> = {};
for (const attr of Object.keys(chosen)) {
  cred2[attr] = wallet.getAttributeCommitmentRandomness(IP_IDENTITY, IDENTITY_INDEX, CRED_NUMBER, attr as never).toString('hex');
}
const stored = identity.attributeRandomness as Record<string, string>;
const allDiffer = Object.keys(chosen).every(
  (k) => cred2[k].toLowerCase() !== String(stored[k]).toLowerCase(),
);
if (!allDiffer) fail('cred2_randomness_matches_cred1_for_some_attribute');

// Write the corrected identity file (0600), then verify it builds the
// corrected CDI (credId a051a232..., proof differs from the old CDI).
const corrected = { ...identity, attributeRandomness: cred2 };
writeFileSync(OUTPUT_PATH, JSON.stringify(corrected, null, 2));
chmodSync(OUTPUT_PATH, 0o600);

const built = buildRecoveryCredentialDeployment({
  identity: corrected as never,
  cryptographicParameters: cryptoParams,
  recoveryPublicKeyHex: RECOVERY_KEY,
  credentialIndex: CRED_NUMBER,
  agentCredentialIndex: 1,
  usedCredentialIndexes: undefined,
  accountAddress: AGENT_ACCOUNT,
  network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
  genesisHash: '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796',
});
if (!built.ok) {
  const failure = built as { reason: string; detail?: string };
  fail(`corrected_identity_cdi_build_failed: ${failure.reason}${failure.detail ? ` — ${failure.detail}` : ''}`);
}
const cdi = built.build.unsignedCdi as unknown as { credId?: string };
if (String(cdi.credId ?? '').toLowerCase() !== EXPECTED_CREDID.toLowerCase()) {
  fail('corrected_identity_credid_mismatch');
}
console.log('PASS: corrected identity file written and verified.');
console.log(`path: ${OUTPUT_PATH} (0600)`);
console.log(`credId: ${String(cdi.credId).slice(0, 16)}... (matches a051a232...)`);
console.log(`attributes: ${Object.keys(cred2).length} (all credNumber-2 randomness)`);
console.log('Use it with: --identity ' + OUTPUT_PATH);
