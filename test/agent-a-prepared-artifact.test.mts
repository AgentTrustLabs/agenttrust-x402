/**
 * Prepared-artifact handoff validation. Offline, synthetic payloads only:
 * no signing, no broadcast, no chain calls.
 */
import { eq, ok } from './helpers.mjs';
import {
  PREPARED_ARTIFACT_TYPE,
  artifactDigest,
  createPreparedArtifact,
  validatePreparedArtifact,
  type ArtifactValidationContext,
} from '../src/pairing/preparedArtifact.js';

const WALLET = 'w_agent_a_test';
const PUB = 'aa'.repeat(32);
const REC = 'bb'.repeat(32);
const INDEX = 2;
const baseCtx: ArtifactValidationContext = {
  walletId: WALLET,
  network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
  genesisHash: '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796',
  signingPublicKeyHex: PUB,
  agentId: '1004',
  ownerWalletAddress: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
  expectedCredentialIndex: INDEX,
  recoveryPublicKeyHex: REC,
  provisioningState: 'not_started',
  knownDigests: [],
  nowSec: () => 1_000_000_000,
};

function makeArtifact() {
  return createPreparedArtifact({
    walletId: WALLET,
    agentId: '1004',
    ownerWalletAddress: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
    credentialIndex: INDEX,
    usedIdentityNumbers: [0, 1],
    expectedAccountAddress: '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8',
    credentialId: 'cc'.repeat(32),
    recoveryPublicKeyHex: REC,
    signingPublicKeyHex: PUB,
    signDigestHex: 'dd'.repeat(32),
    expiryEpochSeconds: 1_000_003_600,
    deployment: { expiry: { epochSeconds: 1_000_003_600 }, unsignedCdi: { credId: 'cc'.repeat(32), credentialPublicKeys: { keys: { 0: { schemeId: 'Ed25519', verifyKey: PUB } }, threshold: 1 } } },
  });
}

const tests: Array<[string, () => void]> = [];
tests.push(['valid artifact accepted', () => {
  const r = validatePreparedArtifact(makeArtifact(), baseCtx);
  ok(r.ok, JSON.stringify(r));
  eq((r as { artifact: { type: string } }).artifact.type, PREPARED_ARTIFACT_TYPE, 'type');
}]);
tests.push(['wallet id mismatch rejected', () => {
  ok(!validatePreparedArtifact(makeArtifact(), { ...baseCtx, walletId: 'w_other' }).ok, 'refused');
}]);
tests.push(['network/genesis mismatch rejected', () => {
  ok(!validatePreparedArtifact(makeArtifact(), { ...baseCtx, network: 'mainnet' }).ok, 'network');
  ok(!validatePreparedArtifact(makeArtifact(), { ...baseCtx, genesisHash: 'ff'.repeat(32) }).ok, 'genesis');
}]);
tests.push(['credential index mismatch rejected', () => {
  ok(!validatePreparedArtifact(makeArtifact(), { ...baseCtx, expectedCredentialIndex: 3 }).ok, 'refused');
}]);
tests.push(['recovery public key mismatch rejected', () => {
  ok(!validatePreparedArtifact(makeArtifact(), { ...baseCtx, recoveryPublicKeyHex: 'ee'.repeat(32) }).ok, 'refused');
}]);
tests.push(['payload digest mismatch rejected', () => {
  const a = makeArtifact();
  (a as unknown as Record<string, unknown>)['signDigestHex'] = 'ab'.repeat(32);
  ok(!validatePreparedArtifact(a, baseCtx).ok, 'refused');
}]);
tests.push(['artifact with secret field rejected', () => {
  const a = makeArtifact() as unknown as Record<string, unknown>;
  a['prfKey'] = '11'.repeat(32);
  (a['integrity'] as { digest: string }).digest = artifactDigest(a);
  ok(!validatePreparedArtifact(a, baseCtx).ok, 'secret refused');
}]);
tests.push(['expired artifact rejected', () => {
  ok(!validatePreparedArtifact(makeArtifact(), { ...baseCtx, nowSec: () => 2_000_000_000 }).ok, 'expired');
}]);
tests.push(['replay digest rejected', () => {
  const a = makeArtifact();
  const digest = (a.signDigestHex as string);
  ok(!validatePreparedArtifact(a, { ...baseCtx, knownDigests: [digest] }).ok, 'replay refused');
}]);
tests.push(['submitted/unknown state rejected', () => {
  for (const state of ['submitted', 'unknown']) {
    ok(!validatePreparedArtifact(makeArtifact(), { ...baseCtx, provisioningState: state }).ok, `${state} refused`);
  }
}]);
tests.push(['provider recipient / extra role fields rejected', () => {
  const a = makeArtifact() as unknown as Record<string, unknown>;
  a['payTo'] = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
  a.integrity.digest = artifactDigest(a);
  ok(!validatePreparedArtifact(a, baseCtx).ok, 'unexpected field refused');
}]);

let failed = 0;
for (const [name, fn] of tests) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name} — ${(e as Error).message}`); }
}
console.log(`\nagent-a-prepared-artifact: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
