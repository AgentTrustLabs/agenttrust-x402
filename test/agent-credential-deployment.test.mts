import { readFileSync } from 'node:fs';
/**
 * Credential deployment builder tests.
 *
 * Proves the step-1 (agent credential 0) and step-2 (owner recovery
 * credential 1) builders fail closed on every invalid input, and that a
 * valid input builds a deployment (unsigned CDI + sign digest + expected
 * account address) WITHOUT broadcasting anything. The real SDK digest and
 * address functions are used wherever they are pure serialization; the
 * WASM payload builders are injected with a canned structurally valid CDI
 * because a real identity object is not available in this environment (see
 * the note on `assembleSignedRecoveryCredential` below).
 *
 * Offline. No node, no transaction, no broadcast. Nothing here submits,
 * funds, or signs with a real key.
 */

import { eq, ok, notOk } from './helpers.mjs';
import { TransactionExpiry, getCredentialDeploymentSignDigest, getAccountAddress, AccountAddress } from '@concordium/web-sdk';
import {
  TESTNET_CAIP2,
  TESTNET_GENESIS_HASH,
  MAX_CREDENTIAL_INDEX,
  buildAgentCredentialDeployment,
  buildRecoveryCredentialDeployment,
  assembleSignedRecoveryCredential,
  agentCredentialDeploymentCommand,
  estimateDeploymentFeeMicroCcd,
  type AgentCredentialDeploymentInput,
  type AgentCredentialDeploymentBuild,
  type RecoveryCredentialInput,
} from '../src/pairing/agentCredentialDeployment.js';

const NOW = 1_782_720_000; // fixed epoch seconds
const AGENT_KEY = '11'.repeat(32);
const RECOVERY_KEY = '22'.repeat(32);
const OTHER_KEY = '33'.repeat(32);
const SENDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const CRED_ID = 'aa'.repeat(48);

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

/** Structurally valid (but cryptographically fake) identity input. */
const fakeIdentity = {
  identityProvider: { ipInfo: { ipIdentity: 0, ipDescription: 'test', ipVerifyKey: 'aa'.repeat(32) }, arsInfos: {} },
  identityObject: {},
  prfKey: '44'.repeat(32),
  idCredSecret: '55'.repeat(32),
  randomness: '66'.repeat(16),
};

const fakeCryptoParams = {
  onChainCommitmentKey: 'aa'.repeat(48),
  bulletproofGenerators: 'bb'.repeat(10),
  genesisString: TESTNET_GENESIS_HASH,
};

const chainParameters = {
  euroPerEnergy: { numerator: '1', denominator: '10000' },
  microGTUPerEuro: { numerator: '1000000', denominator: '1' },
};

/**
 * Canned unsigned CDI with exactly the shape the pure-serialization SDK
 * functions need (see `serializeCredentialDeploymentValues` /
 * `serializeIdOwnershipProofs` in the web-sdk). It is NOT a WASM-valid CDI:
 * `buildSignedCredentialForExistingAccount` rejects it in the WASM layer,
 * which is why the assemble-success path cannot be exercised offline (see
 * test 15).
 */
const CANNED_CDI = {
  credentialPublicKeys: { keys: { 0: { schemeId: 'Ed25519', verifyKey: AGENT_KEY } }, threshold: 1 },
  credId: CRED_ID,
  ipIdentity: 0,
  revocationThreshold: 1,
  arData: {},
  policy: { validTo: '203001', createdAt: '202501', revealedAttributes: {} },
  proofs: {
    sig: 'bb'.repeat(64),
    commitments: 'cc'.repeat(64),
    challenge: 'dd'.repeat(32),
    proofIdCredPub: {},
    proofIpSig: 'ee'.repeat(64),
    proofRegId: 'ff'.repeat(64),
    credCounterLessThanMaxAccounts: 'ab'.repeat(32),
  },
};

function step1Input(over: Partial<AgentCredentialDeploymentInput> = {}): AgentCredentialDeploymentInput {
  return {
    identity: fakeIdentity,
    cryptographicParameters: fakeCryptoParams,
    agentPublicKeyHex: AGENT_KEY,
    recoveryPublicKeyHex: RECOVERY_KEY,
    credentialIndex: 0,
    expiryEpochSeconds: NOW + 3600,
    network: TESTNET_CAIP2,
    genesisHash: TESTNET_GENESIS_HASH,
    maxEnergyNRG: 1000n,
    now: () => NOW * 1000,
    ...over,
  };
}

function cannedPayload(expiryEpochSeconds: number) {
  return {
    unsignedCdi: CANNED_CDI,
    randomness: 'aa'.repeat(32),
    expiry: TransactionExpiry.fromEpochSeconds(expiryEpochSeconds),
  };
}

function step2Input(over: Partial<RecoveryCredentialInput> = {}): RecoveryCredentialInput {
  return {
    identity: fakeIdentity,
    cryptographicParameters: fakeCryptoParams,
    recoveryPublicKeyHex: RECOVERY_KEY,
    credentialIndex: 1,
    agentCredentialIndex: 0,
    accountAddress: SENDER,
    network: TESTNET_CAIP2,
    genesisHash: TESTNET_GENESIS_HASH,
    now: () => NOW * 1000,
    ...over,
  };
}

// ── 1. step-1 validation: fail closed ───────────────────────────────────────

test('01. bad identity input fails closed (identity_invalid)', () => {
  for (const bad of [null, {}, { identityProvider: {} }, { ...fakeIdentity, prfKey: 'zz' }, { ...fakeIdentity, identityProvider: { ipInfo: {}, arsInfos: {} } }]) {
    const r = buildAgentCredentialDeployment(step1Input({ identity: bad }));
    eq(r.ok, false, 'fails');
    eq((r as { reason: string }).reason, 'identity_invalid', 'reason');
  }
});

test('02. bad cryptographic parameters / genesis mismatch fail closed', () => {
  const r1 = buildAgentCredentialDeployment(step1Input({ cryptographicParameters: { onChainCommitmentKey: '', bulletproofGenerators: 'x', genesisString: TESTNET_GENESIS_HASH } }));
  eq((r1 as { reason: string }).reason, 'crypto_params_invalid', 'empty commitment key');
  const r2 = buildAgentCredentialDeployment(step1Input({ cryptographicParameters: { ...fakeCryptoParams, genesisString: '00'.repeat(32) } }));
  eq((r2 as { reason: string }).reason, 'genesis_mismatch', 'wrong genesis in params');
  const r3 = buildAgentCredentialDeployment(step1Input({ genesisHash: '00'.repeat(32) }));
  eq((r3 as { reason: string }).reason, 'genesis_mismatch', 'wrong genesis in input');
  const r4 = buildAgentCredentialDeployment(step1Input({ network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acbf' }));
  eq((r4 as { reason: string }).reason, 'network_mismatch', 'mainnet rejected');
});

test('03. bad keys fail closed; recovery key must differ from the agent key', () => {
  eq((buildAgentCredentialDeployment(step1Input({ agentPublicKeyHex: 'zz' })) as { reason: string }).reason, 'agent_key_invalid', 'bad agent key');
  eq((buildAgentCredentialDeployment(step1Input({ recoveryPublicKeyHex: 'zz' })) as { reason: string }).reason, 'recovery_key_invalid', 'bad recovery key');
  eq((buildAgentCredentialDeployment(step1Input({ recoveryPublicKeyHex: AGENT_KEY })) as { reason: string }).reason, 'recovery_key_equals_agent_key', 'recovery == agent');
  eq((buildAgentCredentialDeployment(step1Input({ recoveryPublicKeyHex: AGENT_KEY.toUpperCase() })) as { reason: string }).reason, 'recovery_key_equals_agent_key', 'case-insensitive equality');
});

test('03b. official Testnet cryptographic params string is accepted', () => {
  const r = buildAgentCredentialDeployment(step1Input({ cryptographicParameters: { ...fakeCryptoParams, genesisString: 'Concordium Testnet Version 5' } }), {
    createPayload: () => cannedPayload(NOW + 3600),
  });
  eq(r.ok, true, 'official crypto params accepted on Testnet');
  const bad = buildAgentCredentialDeployment(step1Input({ cryptographicParameters: { ...fakeCryptoParams, genesisString: 'Concordium Mainnet' } }), {
    createPayload: () => cannedPayload(NOW + 3600),
  });
  eq((bad as { reason: string }).reason, 'genesis_mismatch', 'Mainnet rejected');
});

test('04. credential index out of range / already used fails closed', () => {
  eq((buildAgentCredentialDeployment(step1Input({ credentialIndex: -1 })) as { reason: string }).reason, 'credential_index_out_of_range', 'negative');
  eq((buildAgentCredentialDeployment(step1Input({ credentialIndex: MAX_CREDENTIAL_INDEX + 1 })) as { reason: string }).reason, 'credential_index_out_of_range', 'above 25');
  eq((buildAgentCredentialDeployment(step1Input({ credentialIndex: 1.5 })) as { reason: string }).reason, 'credential_index_invalid', 'non-integer');
  eq((buildAgentCredentialDeployment(step1Input({ credentialIndex: 2, usedCredentialIndexes: [0, 1, 2] })) as { reason: string }).reason, 'credential_index_already_used', 'already used');
  const okIndex = buildAgentCredentialDeployment(step1Input({ credentialIndex: 25, usedCredentialIndexes: [0, 1, 2] }), {
    createPayload: () => cannedPayload(NOW + 3600),
  });
  eq(okIndex.ok, true, 'index 25 (max) is accepted');
});

test('05. expiry validation fails closed; legacy step-1 energy inputs are ignored', () => {
  eq((buildAgentCredentialDeployment(step1Input({ expiryEpochSeconds: NOW + 10 })) as { reason: string }).reason, 'expiry_in_past', 'less than 60 s lead');
  eq((buildAgentCredentialDeployment(step1Input({ expiryEpochSeconds: NOW + 86_401 })) as { reason: string }).reason, 'expiry_too_far', 'more than 24 h');
  eq((buildAgentCredentialDeployment(step1Input({ expiryEpochSeconds: NOW + 60 })) as { reason: string }).reason, 'expiry_in_past', 'exactly 60 s is not enough');
  const r = buildAgentCredentialDeployment(step1Input({ maxEnergyNRG: 0n, maxFeeMicroCcd: 0n }), { createPayload: () => cannedPayload(NOW + 3600) });
  eq(r.ok, true, 'legacy 0 energy/fee inputs do not create a step-1 fee');
});

test('06. ordinary fee estimator remains available and separate from step 1', () => {
  const fee = estimateDeploymentFeeMicroCcd(1000n, chainParameters);
  eq(fee.ok, true, 'ordinary fee estimate works');
  eq((fee as { fee: bigint }).fee, 100_000n, '1000 NRG * 1/10000 EUR/NRG * 1,000,000 microCCD/EUR');
  eq((estimateDeploymentFeeMicroCcd(1n, {}) as { reason: string }).reason, 'chain_params_invalid', 'bad chain params');
  const r = buildAgentCredentialDeployment(step1Input({ chainParameters, maxFeeMicroCcd: 1_000n }), {
    createPayload: () => cannedPayload(NOW + 3600),
  });
  eq(r.ok, true, 'step 1 ignores ordinary fee caps');
  const b = (r as { ok: true; build: AgentCredentialDeploymentBuild }).build;
  eq(b.transactionFeeMicroCcd, 0n, 'step-1 fee stays zero');
});

test('06b. step-1 reports protocol block energy and zero fee, never 1,000,000 NRG', () => {
  const r = buildAgentCredentialDeployment(step1Input({ chainParameters, maxEnergyNRG: 1_000_000n }), {
    createPayload: () => cannedPayload(NOW + 3600),
  });
  eq(r.ok, true, 'builds');
  const b = (r as { ok: true; build: AgentCredentialDeploymentBuild }).build;
  eq(b.blockEnergyNRG, 54_100n, 'Normal credential, one key');
  eq(b.transactionFeeMicroCcd, 0n, 'credential deployment transaction fee is exactly 0');
  eq(b.maxEnergyNRG, null, 'no ordinary-transaction energy cap for step 1');
  eq(b.estimatedFeeMicroCcd, null, 'no ordinary fee estimate for step 1');
  const json = JSON.stringify(b, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  notOk(json.includes('1000000'), '1,000,000 NRG is not presented as deployment energy');
  notOk(/sponsor|facilitator/i.test(json), 'step-1 build carries no sponsor/facilitator field');
});

test('06c. ordinary transaction fee estimator rounds up like the SDK', () => {
  const fee = estimateDeploymentFeeMicroCcd(1n, { euroPerEnergy: { numerator: 1n, denominator: 3n }, microGTUPerEuro: { numerator: 1n, denominator: 2n } });
  eq(fee.ok, true, 'estimates');
  eq((fee as { fee: bigint }).fee, 1n, 'ceil(1/6) = 1 microCCD');
});

// ── 2. step 1: valid input builds (injected payload, real digest/address) ──

test('06d. CLI step-1 labels block energy and zero fee, not a huge estimate', () => {
  const script = readFileSync(new URL('../scripts/deploy-agent-credential.mts', import.meta.url), 'utf8');
  ok(script.includes('block energy accounting:'), 'block-energy label present');
  ok(script.includes('transaction fee:       0 microCCD'), 'zero-fee label present');
  notOk(script.includes('energy figure:'), 'old misleading label removed');
  notOk(script.includes('estimated fee:'), 'old fee estimate label removed');
});

test('07. valid input builds a deployment with the REAL SDK digest and address (not broadcast)', () => {
  const r = buildAgentCredentialDeployment(step1Input(), {
    createPayload: () => cannedPayload(NOW + 3600),
  });
  eq(r.ok, true, 'builds');
  const b = (r as { ok: true; build: AgentCredentialDeploymentBuild }).build;
  eq(b.credentialIndex, 0, 'index');
  eq(b.credentialId, CRED_ID, 'credential id is the canned CDI credId');
  ok(/^[0-9a-f]{64}$/.test(b.signDigestHex), 'digest is 64 hex');
  // Independent recomputation with the real SDK function.
  const expected = Buffer.from(getCredentialDeploymentSignDigest({ expiry: TransactionExpiry.fromEpochSeconds(NOW + 3600), unsignedCdi: CANNED_CDI } as never)).toString('hex');
  eq(b.signDigestHex, expected, 'digest equals the real SDK digest of the unsigned CDI');
  const expectedAddr = AccountAddress.toBase58(getAccountAddress(CRED_ID));
  eq(b.expectedAccountAddress, expectedAddr, 'address equals the real SDK derivation');
  ok(b.expectedAccountAddress.length > 30, 'base58 address');
  ok(b.deploymentJsonBytes > 0, 'size recorded');
  eq(b.blockEnergyNRG, 54_100n, 'protocol block energy recorded');
  eq(b.transactionFeeMicroCcd, 0n, 'step-1 fee is zero');
  eq(b.maxEnergyNRG, null, 'no step-1 energy header/cap');
  eq(b.estimatedFeeMicroCcd, null, 'no ordinary fee estimate for step 1');
  // Nothing in the build is a broadcast artifact.
  const json = JSON.stringify(b, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  notOk(/txHash|transactionHash|submitted|broadcast/i.test(json), 'no tx hash / broadcast marker');
  notOk(/signature/i.test(json), 'no signature in the unsigned build');
});

test('08. the REAL SDK payload builder fails closed on the fake identity (no throw, no broadcast)', () => {
  const r = buildAgentCredentialDeployment(step1Input());
  eq(r.ok, false, 'real WASM builder refuses the fake identity');
  eq((r as { reason: string }).reason, 'deployment_build_failed', 'reason');
  ok(typeof (r as { detail?: string }).detail === 'string', 'detail names the SDK failure');
});

// ── 3. step 2: recovery credential ──────────────────────────────────────────

test('09. recovery builder validation fails closed', () => {
  eq((buildRecoveryCredentialDeployment(step2Input({ credentialIndex: 0 })) as { reason: string }).reason, 'recovery_index_invalid', 'index must be agentIndex+1');
  eq((buildRecoveryCredentialDeployment(step2Input({ credentialIndex: 2, agentCredentialIndex: 0 })) as { reason: string }).reason, 'recovery_index_invalid', 'skipping an index');
  eq((buildRecoveryCredentialDeployment(step2Input({ recoveryPublicKeyHex: 'zz' })) as { reason: string }).reason, 'recovery_key_invalid', 'bad recovery key');
  eq((buildRecoveryCredentialDeployment(step2Input({ accountAddress: 'not-an-address' })) as { reason: string }).reason, 'account_address_invalid', 'bad account address');
  eq((buildRecoveryCredentialDeployment(step2Input({ credentialIndex: 26, agentCredentialIndex: 25 })) as { reason: string }).reason, 'credential_index_out_of_range', 'index 26 out of range');
  eq((buildRecoveryCredentialDeployment(step2Input({ network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acbf' })) as { reason: string }).reason, 'network_mismatch', 'mainnet rejected');
});

test('10. recovery builder builds with an injected payload + the REAL SDK digest', () => {
  const r = buildRecoveryCredentialDeployment(step2Input(), {
    createRecoveryPayload: () => ({ unsignedCdi: CANNED_CDI, randomness: 'bb'.repeat(32) }),
  });
  eq(r.ok, true, 'builds');
  const b = (r as { ok: true; build: { credentialIndex: number; accountAddress: string; signDigestHex: string; unsignedCdi: unknown } }).build;
  eq(b.credentialIndex, 1, 'recovery credential index 1');
  eq(b.accountAddress, SENDER, 'account address carried');
  ok(/^[0-9a-f]{64}$/.test(b.signDigestHex), 'digest is 64 hex');
  eq(b.unsignedCdi, CANNED_CDI, 'unsigned CDI passed through');
});

test('11. recovery builder with the REAL SDK fails closed on the fake identity', () => {
  const r = buildRecoveryCredentialDeployment(step2Input());
  eq(r.ok, false, 'real WASM builder refuses');
  eq((r as { reason: string }).reason, 'deployment_build_failed', 'reason');
});

// ── 4. assemble + command ───────────────────────────────────────────────────

test('12. assembleSignedRecoveryCredential rejects a malformed signature before touching the WASM', () => {
  for (const bad of ['zz', 'ff'.repeat(32), 'ff'.repeat(63), '']) {
    let threw = false;
    try {
      assembleSignedRecoveryCredential(CANNED_CDI as never, bad);
    } catch (e) {
      threw = true;
      ok(/128 hex/.test((e as Error).message), 'reason names the 128-hex requirement');
    }
    ok(threw, `throws for ${bad.length}-char signature`);
  }
});

test('13. assembleSignedRecoveryCredential throws cleanly (not a crash) on a WASM-invalid CDI', () => {
  // The canned CDI is structurally valid for the pure-serialization SDK
  // functions but the WASM `getDeploymentInfo` validates the credential
  // structure beyond the TS type, so it rejects the canned CDI. The throw
  // is a catchable Error the caller maps to a terminal failure — never a
  // retry, never a partial broadcast.
  let threw = false;
  try {
    assembleSignedRecoveryCredential(CANNED_CDI as never, 'ff'.repeat(64));
  } catch (e) {
    threw = true;
    ok(e instanceof Error, 'an Error');
  }
  ok(threw, 'throws on the WASM-invalid CDI');
});

test('14. deployment command names the exact future command (script does not exist yet)', () => {
  const cmd = agentCredentialDeploymentCommand({
    walletId: 'w_' + '11'.repeat(12),
    identityFile: '/home/owner/agent-identity.json',
    cryptoParamsFile: '/home/owner/crypto-params.json',
    credentialIndex: 0,
    stateDir: '/home/ubuntu/agenttrust-e2e-staging/state',
  });
  ok(cmd.includes('scripts/deploy-agent-credential.mts'), 'names the script');
  ok(cmd.includes('--wallet w_' + '11'.repeat(12)), 'wallet flag');
  ok(cmd.includes('--identity /home/owner/agent-identity.json'), 'identity flag');
  ok(cmd.includes('--crypto-params /home/owner/crypto-params.json'), 'crypto-params flag');
  ok(cmd.includes('--credential-index 0'), 'index flag');
  ok(cmd.includes('--state-dir /home/ubuntu/agenttrust-e2e-staging/state'), 'state-dir flag');
  ok(cmd.startsWith('node node_modules/tsx/dist/cli.mjs'), 'tsx invocation');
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
console.log(`\nagent-credential-deployment: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
