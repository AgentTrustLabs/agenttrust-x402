/**
 * Agent provisioning pipeline tests.
 *
 * Proves the step-1 provisioning state machine is explicit, idempotent,
 * and never claims an account exists without chain evidence. The states
 * are: not_started → prepared → submitted → confirmed (terminal),
 * with `failed` and `unknown` as the failure/ambiguous states, and
 * `payment_ready` as a DERIVED state that requires an explicit
 * readiness result from the caller (Workstream D) — never computed
 * from a local build alone.
 *
 * Offline. No node, no transaction, no broadcast. The chain is a fake
 * client injected into `confirmStep1Attempt`; the builder runs with a
 * canned unsigned CDI and the real SDK digest/address functions.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { eq, ok, notOk, throws } from './helpers.mjs';
import { TransactionExpiry, AccountAddress, getAccountAddress } from '@concordium/web-sdk';
import {
  TESTNET_CAIP2,
  TESTNET_GENESIS_HASH,
  MAX_CREDENTIAL_INDEX,
  type AgentCredentialDeploymentInput,
} from '../src/pairing/agentCredentialDeployment.js';
import {
  ProvisioningStore,
  provisioningDbPath,
  nextIdentityCredentialIndex,
  expectedRecoveryIdentityIndex,
  allocateAgentIdentityPair,
  validateIdentityNumberPair,
  isIdentityNumberPairAvailable,
  nextAccountCredentialIndex,
  AGENT_ACCOUNT_CREDENTIAL_INDEX,
  RECOVERY_ACCOUNT_CREDENTIAL_INDEX,
  MAX_IDENTITY_CREDENTIAL_NUMBER,
  MAX_FULLY_PROVISIONED_AGENTS_PER_IDENTITY,
  asIdentityCredentialNumber,
  allowedTransition,
  serializeStep1Build,
  deserializeStep1Build,
  isPreparedBuildUsable,
  prepareStep1Attempt,
  submitStep1Attempt,
  confirmStep1Attempt,
  deriveProvisioningState,
  type ProvisioningAttempt,
  type ProvisioningState,
  type Step1ChainClient,
  type PrepareStep1Args,
} from '../src/pairing/agentProvisioning.js';

const NOW = 1_782_720_000; // fixed epoch seconds
const AGENT_KEY = '11'.repeat(32);
const RECOVERY_KEY = '22'.repeat(32);
const OTHER_KEY = '33'.repeat(32);
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const CRED_ID = 'aa'.repeat(48);
const EXPECTED_ADDRESS = AccountAddress.toBase58(getAccountAddress(CRED_ID));
const TX_HASH = 'aa'.repeat(32);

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

let walletSeq = 0;
function prepareArgs(over: {
  walletId?: string;
  agentId?: string;
  ownerWalletAddress?: string;
  network?: string;
  buildInputOver?: Partial<AgentCredentialDeploymentInput>;
  nowSec?: number;
} = {}): PrepareStep1Args {
  const nowSec = over.nowSec ?? NOW;
  const buildInput = step1Input({
    expiryEpochSeconds: nowSec + 3600,
    now: () => nowSec * 1000,
    ...(over.buildInputOver ?? {}),
  });
  const walletId = over.walletId ?? `w_test_${++walletSeq}`;
  return {
    walletId,
    agentId: over.agentId ?? `agent_${walletId}`,
    ownerWalletAddress: over.ownerWalletAddress ?? OWNER,
    network: over.network ?? TESTNET_CAIP2,
    buildInput,
    buildDeps: { createPayload: () => cannedPayload(buildInput.expiryEpochSeconds) },
    now: () => nowSec * 1000,
  };
}

function memStore(): ProvisioningStore {
  return new ProvisioningStore({ path: ':memory:' });
}

/** Prepare + submit an attempt, returning the submitted attempt. */
function submittedAttempt(store: ProvisioningStore, args: PrepareStep1Args): ProvisioningAttempt {
  const prepared = prepareStep1Attempt(store, args);
  if (!prepared.ok) throw new Error(`prepare failed in fixture: ${prepared.reason} ${prepared.detail ?? ''}`);
  const submitted = submitStep1Attempt(store, prepared.attempt.attemptId, TX_HASH);
  if (!submitted.ok) throw new Error(`submit failed in fixture: ${submitted.reason} ${submitted.detail ?? ''}`);
  return submitted.attempt;
}

function fakeClient(over: { status?: unknown; statusThrows?: boolean; accountInfo?: unknown; accountInfoThrows?: boolean }): Step1ChainClient {
  return {
    getBlockItemStatus: async (_txHash: string) => {
      if (over.statusThrows) throw new Error('node unreachable');
      return over.status;
    },
    getAccountInfo: async (_address: string) => {
      if (over.accountInfoThrows) throw new Error('node unreachable');
      return over.accountInfo;
    },
  };
}

const finalizedAccountCreation = (address: string) => ({
  status: 'finalized',
  outcome: {
    blockHash: 'bb'.repeat(32),
    summary: { type: 'accountCreation', address, regId: '0,0' },
  },
});

// ── 1. identity credential index allocation ─────────────────────────────────

test('01. next identity credential index: smallest unused, gaps filled', () => {
  eq(nextIdentityCredentialIndex([]).ok, true, 'empty list');
  eq((nextIdentityCredentialIndex([]) as { ok: true; index: number }).index, 0, 'first agent is index 0');
  eq((nextIdentityCredentialIndex([0]) as { ok: true; index: number }).index, 1, 'after 0 comes 1');
  eq((nextIdentityCredentialIndex([0, 1, 2]) as { ok: true; index: number }).index, 3, 'sequential');
  eq((nextIdentityCredentialIndex([0, 2]) as { ok: true; index: number }).index, 1, 'gap is filled');
  eq((nextIdentityCredentialIndex([0, 1, 3]) as { ok: true; index: number }).index, 2, 'gap at 2 is filled');
});

test('02. next identity credential index: identity exhausted at 26, malformed lists refused', () => {
  const all = Array.from({ length: MAX_CREDENTIAL_INDEX + 1 }, (_, i) => i);
  const exhausted = nextIdentityCredentialIndex(all);
  eq(exhausted.ok, false, 'all 26 used');
  eq((exhausted as { reason: string }).reason, 'credential_index_out_of_range', 'reason');
  for (const bad of [null, undefined, '0', [0, 26], [0, -1], [0, 1.5], [0, '1']]) {
    const r = nextIdentityCredentialIndex(bad);
    eq(r.ok, false, `rejected: ${JSON.stringify(bad)}`);
    eq((r as { reason: string }).reason, 'credential_index_invalid', 'reason');
  }
});

test('03. expected recovery identity index: agent + 1; index 25 has no recovery credential', () => {
  eq(expectedRecoveryIdentityIndex(0), 1, 'agent 0 → recovery 1');
  eq(expectedRecoveryIdentityIndex(24), 25, 'agent 24 → recovery 25');
  eq(expectedRecoveryIdentityIndex(25), null, 'agent 25 → NO recovery credential (26 out of range)');
  eq(expectedRecoveryIdentityIndex(-1), null, 'invalid');
  eq(expectedRecoveryIdentityIndex(26), null, 'invalid');
});

// ── 2. state machine ────────────────────────────────────────────────────────

test('04. allowed transitions: the documented state machine, nothing else', () => {
  const allowed: Array<[ProvisioningState, ProvisioningState]> = [
    ['not_started', 'prepared'],
    ['prepared', 'submitted'], ['prepared', 'failed'], ['prepared', 'unknown'],
    ['submitted', 'confirmed'], ['submitted', 'failed'],
    ['unknown', 'submitted'], ['unknown', 'confirmed'], ['unknown', 'failed'],
  ];
  for (const [from, to] of allowed) ok(allowedTransition(from, to), `${from} -> ${to} allowed`);
  const forbidden: Array<[ProvisioningState, ProvisioningState]> = [
    ['not_started', 'submitted'], ['not_started', 'confirmed'], ['not_started', 'failed'], ['not_started', 'unknown'],
    ['prepared', 'confirmed'], ['prepared', 'prepared'],
    ['submitted', 'prepared'], ['submitted', 'submitted'], ['submitted', 'unknown'],
    ['confirmed', 'prepared'], ['confirmed', 'submitted'], ['confirmed', 'failed'], ['confirmed', 'unknown'],
    ['failed', 'prepared'], ['failed', 'submitted'], ['failed', 'confirmed'], ['failed', 'unknown'],
    ['unknown', 'prepared'],
  ];
  for (const [from, to] of forbidden) notOk(allowedTransition(from, to), `${from} -> ${to} forbidden`);
});

test('05. store transitions enforce the machine and record events', () => {
  const store = memStore();
  try {
    const prepared = prepareStep1Attempt(store, prepareArgs());
    if (!prepared.ok) throw new Error('prepare failed');
    const attemptId = prepared.attempt.attemptId;
    throws(() => store.transition(attemptId, 'confirmed'), 'invalid provisioning transition', 'prepared -> confirmed refused');
    throws(() => store.transition('no-such-attempt', 'submitted'), 'attempt not found', 'missing attempt refused');
    const submitted = store.transition(attemptId, 'submitted', { txHash: TX_HASH, detail: 'test' });
    eq(submitted.state, 'submitted', 'prepared -> submitted');
    eq(submitted.txHash, TX_HASH, 'hash recorded');
    throws(() => store.transition(attemptId, 'prepared'), 'invalid provisioning transition', 'submitted -> prepared refused');
    const events = store.events(attemptId);
    ok(events.length >= 2, 'at least the prepared + submitted events');
    ok(events.some((e) => e.event === 'prepared'), 'prepared event');
    ok(events.some((e) => e.event === 'state:submitted'), 'submitted event');
  } finally {
    store.close();
  }
});

test('06. store: one active attempt per wallet (partial unique index), confirmed is not active', () => {
  const store = memStore();
  try {
    const args = prepareArgs();
    const first = prepareStep1Attempt(store, args);
    if (!first.ok) throw new Error('prepare failed');
    const active = store.getActiveAttempt(args.walletId);
    ok(active !== null && active.attemptId === first.attempt.attemptId, 'active attempt returned');
    eq(store.getConfirmedAttempt(args.walletId), null, 'no confirmed attempt yet');
    // A second prepared attempt for the same wallet is refused by the index.
    const build = deserializeStep1Build(first.attempt.buildJson);
    if (build === null) throw new Error('stored build unreadable');
    throws(
      () =>
        store.createPreparedAttempt({
          walletId: args.walletId,
          agentId: args.agentId,
          ownerWalletAddress: OWNER,
          network: TESTNET_CAIP2,
          identityCredentialIndex: asIdentityCredentialNumber(0)!,
          agentPublicKeyHex: AGENT_KEY,
          recoveryPublicKeyHex: RECOVERY_KEY,
          build,
          nowSec: NOW,
        }),
      'UNIQUE',
      'second active attempt rejected by the partial unique index',
    );
    eq(store.listAttempts(args.walletId).length, 1, 'still exactly one attempt');
  } finally {
    store.close();
  }
});

// ── 3. build serialization ──────────────────────────────────────────────────

test('07. prepared build serializes and deserializes exactly (bigints as strings)', () => {
  const store = memStore();
  try {
    const prepared = prepareStep1Attempt(store, prepareArgs());
    if (!prepared.ok) throw new Error('prepare failed');
    const attempt = prepared.attempt;
    const build = deserializeStep1Build(attempt.buildJson);
    ok(build !== null, 'deserializes');
    if (build === null) throw new Error('stored build unreadable');
    eq(build.credentialIndex, 0, 'index');
    eq(build.expiryEpochSeconds, NOW + 3600, 'expiry');
    eq(build.signDigestHex, attempt.signDigestHex, 'digest');
    eq(build.expectedAccountAddress, EXPECTED_ADDRESS, 'expected address');
    eq(build.credentialId, CRED_ID, 'credential id');
    eq(build.blockEnergyNRG, 54_100n, 'protocol block energy round-trips');
    eq(build.transactionFeeMicroCcd, 0n, 'zero step-1 fee round-trips');
    eq(build.maxEnergyNRG, null, 'no step-1 energy header round-trips');
    eq(build.estimatedFeeMicroCcd, null, 'no ordinary fee estimate round-trips');
    ok(isPreparedBuildUsable(build, NOW), 'usable now');
    notOk(isPreparedBuildUsable(build, NOW + 3600), 'not usable at expiry');
    notOk(isPreparedBuildUsable(build, NOW + 3540), 'not usable within the 60 s lead');
    const json = serializeStep1Build(build);
    const again = deserializeStep1Build(json);
    eq(again?.signDigestHex, build.signDigestHex, 'second round-trip stable');
  } finally {
    store.close();
  }
});

test('08. malformed stored builds deserialize to null (fail-closed, never a throw)', () => {
  for (const bad of [null, '', 'not json', '{}', '{"credentialIndex":"0"}', '{"credentialIndex":0,"expiryEpochSeconds":1,"unsignedCdi":{},"signDigestHex":"zz","expectedAccountAddress":"x","credentialId":"y","deploymentJsonBytes":1,"maxEnergyNRG":"1","estimatedFeeMicroCcd":null}']) {
    eq(deserializeStep1Build(bad), null, `null for ${String(bad).slice(0, 40)}`);
  }
});

// ── 4. prepare: idempotency and reuse ───────────────────────────────────────

test('09. prepare records a prepared attempt with the real SDK-derived expected address', () => {
  const store = memStore();
  try {
    const prepared = prepareStep1Attempt(store, prepareArgs());
    eq(prepared.ok, true, 'prepares');
    if (!prepared.ok) throw new Error('prepare failed');
    eq(prepared.reused, false, 'not reused');
    eq(prepared.attempt.state, 'prepared', 'state prepared');
    eq(prepared.attempt.identityCredentialIndex, 0, 'identity index 0');
    eq(prepared.attempt.expectedAccountAddress, EXPECTED_ADDRESS, 'expected address is the real SDK derivation');
    eq(prepared.attempt.txHash, null, 'no tx hash before submission');
    eq(store.getActiveAttempt(prepared.attempt.walletId)?.attemptId, prepared.attempt.attemptId, 'active');
  } finally {
    store.close();
  }
});

test('10. prepare twice with the same invocation reuses the exact attempt (no duplicate)', () => {
  const store = memStore();
  try {
    const args = prepareArgs();
    const first = prepareStep1Attempt(store, args);
    if (!first.ok) throw new Error('first prepare failed');
    const second = prepareStep1Attempt(store, args);
    eq(second.ok, true, 'second prepare ok');
    if (!second.ok) throw new Error('second prepare failed');
    eq(second.reused, true, 'reused');
    eq(second.attempt.attemptId, first.attempt.attemptId, 'same attempt id');
    eq(store.listAttempts(args.walletId).length, 1, 'still exactly one attempt');
  } finally {
    store.close();
  }
});

test('11. prepare with a different agent key supersedes the old attempt and prepares fresh', () => {
  const store = memStore();
  try {
    const args = prepareArgs();
    const first = prepareStep1Attempt(store, args);
    if (!first.ok) throw new Error('first prepare failed');
    const second = prepareStep1Attempt(store, prepareArgs({ walletId: args.walletId, buildInputOver: { agentPublicKeyHex: OTHER_KEY } }));
    eq(second.ok, true, 'second prepare ok');
    if (!second.ok) throw new Error('second prepare failed');
    eq(second.reused, false, 'not reused');
    ok(second.attempt.attemptId !== first.attempt.attemptId, 'new attempt id');
    const old = store.getAttempt(first.attempt.attemptId);
    eq(old?.state, 'failed', 'old attempt failed');
    eq(old?.failureReason, 'prepared_superseded', 'superseded reason');
    eq(store.listAttempts(args.walletId).length, 2, 'history kept, both attempts recorded');
  } finally {
    store.close();
  }
});

test('12. prepare with a different recovery key supersedes the old attempt', () => {
  const store = memStore();
  try {
    const args = prepareArgs();
    const first = prepareStep1Attempt(store, args);
    if (!first.ok) throw new Error('first prepare failed');
    const second = prepareStep1Attempt(store, prepareArgs({ walletId: args.walletId, buildInputOver: { recoveryPublicKeyHex: OTHER_KEY } }));
    if (!second.ok) throw new Error('second prepare failed');
    eq(second.reused, false, 'not reused');
    eq(store.getAttempt(first.attempt.attemptId)?.failureReason, 'prepared_superseded', 'old attempt superseded');
  } finally {
    store.close();
  }
});

test('13. prepare after the build expired supersedes the old attempt and prepares fresh', () => {
  const store = memStore();
  try {
    const args = prepareArgs({ nowSec: NOW });
    const first = prepareStep1Attempt(store, args);
    if (!first.ok) throw new Error('first prepare failed');
    // Two hours later: the old build (expiry NOW+3600) is unusable.
    const second = prepareStep1Attempt(store, prepareArgs({ walletId: args.walletId, nowSec: NOW + 7200 }));
    eq(second.ok, true, 'second prepare ok');
    if (!second.ok) throw new Error('second prepare failed');
    eq(second.reused, false, 'expired build is not reused');
    eq(store.getAttempt(first.attempt.attemptId)?.failureReason, 'prepared_superseded', 'old attempt superseded');
  } finally {
    store.close();
  }
});

test('14. prepare with an invalid build input records NOTHING', () => {
  const store = memStore();
  try {
    const args = prepareArgs({ buildInputOver: { agentPublicKeyHex: 'zz' } });
    const r = prepareStep1Attempt(store, args);
    eq(r.ok, false, 'refused');
    eq((r as { reason: string }).reason, 'agent_key_invalid', 'builder reason surfaced');
    eq(store.getActiveAttempt(args.walletId), null, 'no attempt recorded');
    eq(store.listAttempts(args.walletId).length, 0, 'no history');
  } finally {
    store.close();
  }
});

test('15. prepare refuses while a submission is in flight (never duplicate a broadcast)', () => {
  const store = memStore();
  try {
    const args = prepareArgs();
    submittedAttempt(store, args);
    const r = prepareStep1Attempt(store, args);
    eq(r.ok, false, 'refused');
    eq((r as { reason: string }).reason, 'active_submission_exists', 'reason');
    eq(store.listAttempts(args.walletId).length, 1, 'no new attempt');
  } finally {
    store.close();
  }
});

test('16. prepare refuses while an unknown attempt needs operator resolution', () => {
  const store = memStore();
  try {
    const args = prepareArgs();
    const prepared = prepareStep1Attempt(store, args);
    if (!prepared.ok) throw new Error('prepare failed');
    store.transition(prepared.attempt.attemptId, 'unknown', { reason: 'ambiguous_confirmation', detail: 'submit threw, hash unknown' });
    const r = prepareStep1Attempt(store, args);
    eq(r.ok, false, 'refused');
    eq((r as { reason: string }).reason, 'active_unknown_attempt_exists', 'reason');
  } finally {
    store.close();
  }
});

test('17. prepare refuses when a confirmed attempt already exists (no second account)', () => {
  const store = memStore();
  try {
    const args = prepareArgs();
    const attempt = submittedAttempt(store, args);
    store.transition(attempt.attemptId, 'confirmed', { detail: 'test' });
    const r = prepareStep1Attempt(store, args);
    eq(r.ok, false, 'refused');
    eq((r as { reason: string }).reason, 'already_confirmed', 'reason');
    eq(store.listAttempts(args.walletId).length, 1, 'no new attempt');
  } finally {
    store.close();
  }
});

// ── 5. submit ───────────────────────────────────────────────────────────────

test('18. submit records the hash immediately; a second submit is refused', () => {
  const store = memStore();
  try {
    const args = prepareArgs();
    const prepared = prepareStep1Attempt(store, args);
    if (!prepared.ok) throw new Error('prepare failed');
    const submitted = submitStep1Attempt(store, prepared.attempt.attemptId, TX_HASH);
    eq(submitted.ok, true, 'submit ok');
    if (!submitted.ok) throw new Error('submit failed');
    eq(submitted.attempt.state, 'submitted', 'state submitted');
    eq(submitted.attempt.txHash, TX_HASH, 'hash recorded');
    const again = submitStep1Attempt(store, prepared.attempt.attemptId, 'ff'.repeat(32));
    eq(again.ok, false, 'second submit refused');
    eq((again as { reason: string }).reason, 'invalid_transition', 'reason');
    eq(store.getAttempt(prepared.attempt.attemptId)?.txHash, TX_HASH, 'original hash kept');
    const missing = submitStep1Attempt(store, 'no-such-attempt', TX_HASH);
    eq(missing.ok, false, 'missing attempt refused');
    eq((missing as { reason: string }).reason, 'attempt_not_found', 'reason');
  } finally {
    store.close();
  }
});

// ── 6. confirmation ────────────────────────────────────────────────────────

test('19. confirm: finalized account creation + account on chain → confirmed', async () => {
  const store = memStore();
  try {
    const attempt = submittedAttempt(store, prepareArgs());
    const outcome = await confirmStep1Attempt(
      fakeClient({ status: finalizedAccountCreation(EXPECTED_ADDRESS), accountInfo: { accountAddress: EXPECTED_ADDRESS } }),
      attempt,
    );
    eq(outcome.outcome, 'confirmed', 'confirmed');
    eq(outcome.finalizedAddress, EXPECTED_ADDRESS, 'finalized address');
    ok(outcome.blockHash !== null, 'block hash reported');
  } finally {
    store.close();
  }
});

test('20. confirm: received / committed / unknown tx → pending (never confirmed, never failed)', async () => {
  const store = memStore();
  try {
    const attempt = submittedAttempt(store, prepareArgs());
    for (const status of [{ status: 'received' }, { status: 'committed' }, undefined]) {
      const outcome = await confirmStep1Attempt(fakeClient({ status, accountInfo: null }), attempt);
      eq(outcome.outcome, 'pending', `pending for ${JSON.stringify(status)}`);
    }
  } finally {
    store.close();
  }
});

test('21. confirm: node unreachable on the status read → unknown (never auto-retry, never claim)', async () => {
  const store = memStore();
  try {
    const attempt = submittedAttempt(store, prepareArgs());
    const outcome = await confirmStep1Attempt(fakeClient({ statusThrows: true }), attempt);
    eq(outcome.outcome, 'unknown', 'unknown');
    eq(outcome.reason, 'confirmation_unavailable', 'reason');
    eq(store.getAttempt(attempt.attemptId)?.state, 'submitted', 'attempt stays submitted (no state mutation by the check)');
  } finally {
    store.close();
  }
});

test('22. confirm: finalized as rejected → failed with the reject reason', async () => {
  const store = memStore();
  try {
    const attempt = submittedAttempt(store, prepareArgs());
    const outcome = await confirmStep1Attempt(
      fakeClient({
        status: {
          status: 'finalized',
          outcome: {
            blockHash: 'bb'.repeat(32),
            summary: { type: 'accountTransaction', transactionType: 'failed', rejectReason: { type: 'serializationFailure' } },
          },
        },
      }),
      attempt,
    );
    eq(outcome.outcome, 'failed', 'failed');
    eq(outcome.reason, 'deployment_rejected_on_chain', 'reason');
    ok(outcome.detail.includes('serializationFailure'), 'reject reason in the detail');
  } finally {
    store.close();
  }
});

test('23. confirm: finalized but the account is not on chain → failed', async () => {
  const store = memStore();
  try {
    const attempt = submittedAttempt(store, prepareArgs());
    const outcome = await confirmStep1Attempt(
      fakeClient({ status: finalizedAccountCreation(EXPECTED_ADDRESS), accountInfo: null }),
      attempt,
    );
    eq(outcome.outcome, 'failed', 'failed');
    eq(outcome.reason, 'account_not_found_after_finalization', 'reason');
  } finally {
    store.close();
  }
});

test('24. confirm: finalized but the account check throws → unknown (a transient node error is not a missing account)', async () => {
  const store = memStore();
  try {
    const attempt = submittedAttempt(store, prepareArgs());
    const outcome = await confirmStep1Attempt(
      fakeClient({ status: finalizedAccountCreation(EXPECTED_ADDRESS), accountInfoThrows: true }),
      attempt,
    );
    eq(outcome.outcome, 'unknown', 'unknown');
    eq(outcome.reason, 'account_info_unavailable', 'reason');
  } finally {
    store.close();
  }
});

test('25. confirm: finalized account creation for a DIFFERENT address → failed', async () => {
  const store = memStore();
  try {
    const attempt = submittedAttempt(store, prepareArgs());
    const otherAddress = AccountAddress.toBase58(getAccountAddress('bb'.repeat(48)));
    const outcome = await confirmStep1Attempt(
      fakeClient({ status: finalizedAccountCreation(otherAddress), accountInfo: { accountAddress: otherAddress } }),
      attempt,
    );
    eq(outcome.outcome, 'failed', 'failed');
    eq(outcome.reason, 'account_not_found_after_finalization', 'reason');
  } finally {
    store.close();
  }
});

test('26. confirm: uninterpretable or non-creation finalized summary → unknown (never a false failure)', async () => {
  const store = memStore();
  try {
    const attempt = submittedAttempt(store, prepareArgs());
    const nullSummary = await confirmStep1Attempt(
      fakeClient({ status: { status: 'finalized', outcome: { blockHash: 'bb'.repeat(32), summary: null } } }),
      attempt,
    );
    eq(nullSummary.outcome, 'unknown', 'null summary is unknown');
    const transfer = await confirmStep1Attempt(
      fakeClient({
        status: {
          status: 'finalized',
          outcome: { blockHash: 'bb'.repeat(32), summary: { type: 'accountTransaction', transactionType: 'success' } },
        },
      }),
      attempt,
    );
    eq(transfer.outcome, 'unknown', 'a non-creation summary is unresolved, never a definitive failure');
    eq(transfer.reason, 'ambiguous_confirmation', 'reason');
  } finally {
    store.close();
  }
});

test('27. confirm: an attempt with no tx hash is unknown, never confirmed', async () => {
  const store = memStore();
  try {
    const prepared = prepareStep1Attempt(store, prepareArgs());
    if (!prepared.ok) throw new Error('prepare failed');
    const outcome = await confirmStep1Attempt(fakeClient({ status: finalizedAccountCreation(EXPECTED_ADDRESS), accountInfo: { accountAddress: EXPECTED_ADDRESS } }), prepared.attempt);
    eq(outcome.outcome, 'unknown', 'unknown without a hash');
  } finally {
    store.close();
  }
});

// ── 7. derived effective state ──────────────────────────────────────────────

test('28. derive: address is null until confirmed — prepared, submitted, failed, unknown never yield an address', () => {
  const store = memStore();
  try {
    const args = prepareArgs();
    eq(deriveProvisioningState(null, null).state, 'not_started', 'nothing → not_started');
    eq(deriveProvisioningState(null, null).accountAddress, null, 'no address');
    const prepared = prepareStep1Attempt(store, args);
    if (!prepared.ok) throw new Error('prepare failed');
    const preparedState = deriveProvisioningState(null, prepared.attempt);
    eq(preparedState.state, 'prepared', 'prepared');
    eq(preparedState.accountAddress, null, 'a prepared build has an EXPECTED address, not an account');
    const submitted = submitStep1Attempt(store, prepared.attempt.attemptId, TX_HASH);
    if (!submitted.ok) throw new Error('submit failed');
    const submittedState = deriveProvisioningState(null, submitted.attempt);
    eq(submittedState.state, 'submitted', 'submitted');
    eq(submittedState.accountAddress, null, 'a submitted tx has no account yet');
    const failed = store.transition(prepared.attempt.attemptId, 'failed', { reason: 'deployment_rejected_on_chain' });
    const failedState = deriveProvisioningState(null, failed);
    eq(failedState.state, 'failed', 'failed');
    eq(failedState.accountAddress, null, 'failed has no address');
  } finally {
    store.close();
  }
});

test('29. derive: a confirmed attempt yields the address; an unknown attempt never does', () => {
  const store = memStore();
  try {
    const args = prepareArgs();
    const attempt = submittedAttempt(store, args);
    const confirmed = store.transition(attempt.attemptId, 'confirmed', { detail: 'test' });
    const confirmedState = deriveProvisioningState(null, confirmed);
    eq(confirmedState.state, 'confirmed', 'confirmed');
    eq(confirmedState.accountAddress, EXPECTED_ADDRESS, 'address from the confirmed attempt');
    const args2 = prepareArgs();
    const prepared2 = prepareStep1Attempt(store, args2);
    if (!prepared2.ok) throw new Error('prepare failed');
    const unknown = store.transition(prepared2.attempt.attemptId, 'unknown', { reason: 'ambiguous_confirmation' });
    const unknownState = deriveProvisioningState(null, unknown);
    eq(unknownState.state, 'unknown', 'unknown');
    eq(unknownState.accountAddress, null, 'unknown has no address');
  } finally {
    store.close();
  }
});

test('30. derive: wallet record confirmed → confirmed; payment_ready ONLY with an explicit readiness result', () => {
  const wallet = { accountAddress: EXPECTED_ADDRESS, deploymentStatus: 'step1_deployed' };
  eq(deriveProvisioningState(wallet, null).state, 'confirmed', 'wallet confirmed');
  eq(deriveProvisioningState(wallet, null).accountAddress, EXPECTED_ADDRESS, 'address');
  eq(deriveProvisioningState(wallet, null, { ready: false }).state, 'confirmed', 'readiness false → still confirmed, not payment_ready');
  eq(deriveProvisioningState(wallet, null, { ready: true }).state, 'payment_ready', 'readiness true → payment_ready');
  eq(deriveProvisioningState(wallet, null, { ready: true }).accountAddress, EXPECTED_ADDRESS, 'payment_ready carries the address');
  // A confirmed account with a step-2 deployment status is still confirmed.
  eq(deriveProvisioningState({ accountAddress: EXPECTED_ADDRESS, deploymentStatus: 'step2_deployed' }, null, { ready: true }).state, 'payment_ready', 'step2_deployed + ready');
  // A wallet record with an address but no deployment status is NOT confirmed.
  eq(deriveProvisioningState({ accountAddress: EXPECTED_ADDRESS, deploymentStatus: 'not_deployed' }, null).state, 'not_started', 'address without a deployed status is not an account');
  eq(deriveProvisioningState({ accountAddress: EXPECTED_ADDRESS, deploymentStatus: 'not_deployed' }, null).accountAddress, null, 'no address without confirmation');
});

// ── 8. persistence ──────────────────────────────────────────────────────────

test('31. provisioning attempts survive a store close/reopen (crash resume)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-provisioning-test-'));
  try {
    const path = provisioningDbPath(dir);
    const store1 = new ProvisioningStore({ path });
    let attemptId: string;
    try {
      const prepared = prepareStep1Attempt(store1, prepareArgs());
      if (!prepared.ok) throw new Error('prepare failed');
      attemptId = prepared.attempt.attemptId;
      const submitted = submitStep1Attempt(store1, attemptId, TX_HASH);
      if (!submitted.ok) throw new Error('submit failed');
    } finally {
      store1.close();
    }
    const store2 = new ProvisioningStore({ path });
    try {
      const resumed = store2.getAttempt(attemptId);
      eq(resumed?.state, 'submitted', 'submitted attempt survives a restart');
      eq(resumed?.txHash, TX_HASH, 'hash survives');
      eq(resumed?.expectedAccountAddress, EXPECTED_ADDRESS, 'expected address survives');
      ok(deserializeStep1Build(resumed?.buildJson ?? null) !== null, 'stored build survives');
    } finally {
      store2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 9. identity-number pair allocation and account-index allocation ──────
// The two index domains (see src/pairing/agentProvisioning.ts): the IDENTITY
// credential number (0..25, per identity) and the ACCOUNT credential index
// (per account, 0 = agent credential, 1 = recovery on a fresh account).
// Allocation reserves the agent + recovery numbers TOGETHER; the account
// index is derived from the on-chain AccountInfo, never from the identity
// number.

test('32. pair allocation: smallest free pair, gaps filled, non-even-aligned pairs allowed', () => {
  const pair = (r: ReturnType<typeof allocateAgentIdentityPair>) => {
    if (!r.ok) throw new Error(`allocation failed: ${(r as { reason: string }).reason}`);
    return r.pair;
  };
  eq(pair(allocateAgentIdentityPair([])).agentIdentityNumber, 0, 'first pair is (0,1)');
  eq(pair(allocateAgentIdentityPair([])).recoveryIdentityNumber, 1, 'first pair recovery is 1');
  eq(pair(allocateAgentIdentityPair([0, 1])).agentIdentityNumber, 2, 'after (0,1) comes (2,3)');
  eq(pair(allocateAgentIdentityPair([0, 1])).recoveryIdentityNumber, 3, 'after (0,1) recovery is 3');
  // A gap: 0 used, 1 free, 2 used → the smallest pair with BOTH free is (3,4).
  eq(pair(allocateAgentIdentityPair([0, 2])).agentIdentityNumber, 3, 'gap: (3,4) is the smallest free pair');
  eq(pair(allocateAgentIdentityPair([0, 2])).recoveryIdentityNumber, 4, 'gap: recovery 4');
  // Pairs need not be even-aligned: with only 1 used, the pair is (2,3).
  eq(pair(allocateAgentIdentityPair([1])).agentIdentityNumber, 2, 'non-even-aligned pair (2,3)');
  eq(pair(allocateAgentIdentityPair([1])).recoveryIdentityNumber, 3, 'non-even-aligned recovery 3');
  // The last pair is (24,25).
  const used24 = Array.from({ length: 24 }, (_, i) => i);
  eq(pair(allocateAgentIdentityPair(used24)).agentIdentityNumber, 24, 'last pair is (24,25)');
  eq(pair(allocateAgentIdentityPair(used24)).recoveryIdentityNumber, 25, 'last pair recovery is 25');
  // Malformed used lists are refused, never silently allocated.
  for (const bad of [null, undefined, '0', [0, 26], [0, -1], [0, 1.5], [0, '1']]) {
    const r = allocateAgentIdentityPair(bad);
    eq(r.ok, false, `rejected: ${JSON.stringify(bad)}`);
    eq((r as { reason: string }).reason, 'credential_index_invalid', 'reason');
  }
});

test('33. pair allocation: 13-agent capacity — the 14th pair does not exist', () => {
  eq(MAX_IDENTITY_CREDENTIAL_NUMBER, 25, 'identity numbers are 0..25');
  eq(MAX_FULLY_PROVISIONED_AGENTS_PER_IDENTITY, 13, '13 fully-provisioned agents per identity (26 / 2)');
  const used: number[] = [];
  for (let i = 0; i < MAX_FULLY_PROVISIONED_AGENTS_PER_IDENTITY; i++) {
    const r = allocateAgentIdentityPair(used);
    eq(r.ok, true, `pair ${i + 1} of 13 allocates`);
    if (!r.ok) throw new Error('allocation failed');
    eq(r.pair.agentIdentityNumber, 2 * i, `pair ${i + 1} agent number`);
    eq(r.pair.recoveryIdentityNumber, 2 * i + 1, `pair ${i + 1} recovery number`);
    used.push(r.pair.agentIdentityNumber, r.pair.recoveryIdentityNumber);
  }
  eq(used.length, 26, '13 pairs consume all 26 identity numbers');
  const exhausted = allocateAgentIdentityPair(used);
  eq(exhausted.ok, false, 'no 14th pair');
  eq((exhausted as { reason: string }).reason, 'identity_number_pair_unavailable', 'reason names the pair exhaustion');
  ok((exhausted as { detail: string }).detail.includes('13'), 'detail names the 13-agent capacity');
  // One number free is not a pair: 25 alone (agent 24's recovery) cannot
  // provision an agent, and 24 alone cannot either (its recovery 25 is
  // free, so (24,25) IS a pair — the boundary is exactly 25).
  const only25Free = Array.from({ length: 25 }, (_, i) => i);
  const last = allocateAgentIdentityPair(only25Free);
  eq(last.ok, false, 'only 25 free is not a pair (no agent number has both N and N+1 free)');
});

test('34. validateIdentityNumberPair: agent 25 refused, recovery must be agent+1, either number used refused', () => {
  const okPair = validateIdentityNumberPair(0, 1, []);
  eq(okPair.ok, true, 'valid pair (0,1)');
  eq(validateIdentityNumberPair(24, 25, []).ok, true, 'valid pair (24,25)');
  const agent25 = validateIdentityNumberPair(25, 26, []);
  eq(agent25.ok, false, 'agent 25 refused (recovery 26 out of range)');
  eq((agent25 as { reason: string }).reason, 'credential_index_invalid', 'reason');
  const wrongRecovery = validateIdentityNumberPair(0, 2, []);
  eq(wrongRecovery.ok, false, 'recovery must be agent + 1');
  eq((wrongRecovery as { reason: string }).reason, 'credential_index_invalid', 'reason');
  const agentUsed = validateIdentityNumberPair(0, 1, [0]);
  eq(agentUsed.ok, false, 'agent number used refused');
  eq((agentUsed as { reason: string }).reason, 'credential_index_already_used', 'reason');
  const recoveryUsed = validateIdentityNumberPair(0, 1, [1]);
  eq(recoveryUsed.ok, false, 'recovery number used refused — the account could never get a recovery credential');
  eq((recoveryUsed as { reason: string }).reason, 'identity_number_pair_unavailable', 'reason');
  for (const bad of [[0, 1, null], [0, 1, [0, 26]], ['0', 1, []], [0, 1.5, []]]) {
    const r = validateIdentityNumberPair(bad[0], bad[1], bad[2]);
    eq(r.ok, false, `rejected: ${JSON.stringify(bad)}`);
    eq((r as { reason: string }).reason, 'credential_index_invalid', 'reason');
  }
});

test('35. isIdentityNumberPairAvailable: both numbers free, agent ≤ 24', () => {
  ok(isIdentityNumberPairAvailable([], 0), 'empty, agent 0');
  ok(isIdentityNumberPairAvailable([], 24), 'empty, agent 24');
  notOk(isIdentityNumberPairAvailable([], 25), 'agent 25 has no recovery number');
  notOk(isIdentityNumberPairAvailable([0], 0), 'agent number used');
  notOk(isIdentityNumberPairAvailable([1], 0), 'recovery number used');
  notOk(isIdentityNumberPairAvailable([24], 24), 'agent 24 used');
  notOk(isIdentityNumberPairAvailable([25], 24), 'recovery 25 used');
  notOk(isIdentityNumberPairAvailable(null, 0), 'malformed used list');
  notOk(isIdentityNumberPairAvailable([], -1), 'negative agent number');
  notOk(isIdentityNumberPairAvailable([], 26), 'agent number above 25');
});

test('36. nextAccountCredentialIndex: max+1, gaps NOT filled, fresh account → 1', () => {
  eq(AGENT_ACCOUNT_CREDENTIAL_INDEX, 0, 'agent credential is always account index 0');
  eq(RECOVERY_ACCOUNT_CREDENTIAL_INDEX, 1, 'recovery credential is account index 1 on a fresh account');
  const next = (r: ReturnType<typeof nextAccountCredentialIndex>) => {
    if (!r.ok) throw new Error(`allocation failed: ${(r as { reason: string }).reason}`);
    return r.index;
  };
  eq(next(nextAccountCredentialIndex([0])), 1, 'fresh account {0} → 1, whatever the identity number is');
  eq(next(nextAccountCredentialIndex([0, 1])), 2, '{0,1} → 2');
  eq(next(nextAccountCredentialIndex([0, 2])), 3, 'gaps are NOT filled: {0,2} → 3');
  eq(next(nextAccountCredentialIndex([0, 1, 2, 3])), 4, 'sequential');
  // Fail-closed on malformed or inconsistent account info.
  for (const bad of [null, undefined, '0', [], [1], [0, 256], [0, -1], [0, 1.5], [0, '1']]) {
    const r = nextAccountCredentialIndex(bad);
    eq(r.ok, false, `rejected: ${JSON.stringify(bad)}`);
    eq((r as { reason: string }).reason, 'account_index_invalid', 'reason');
  }
  const overflow = nextAccountCredentialIndex([0, 255]);
  eq(overflow.ok, false, 'max+1 above 255 refused (payload index is a byte)');
  eq((overflow as { reason: string }).reason, 'account_index_out_of_range', 'reason');
});

test('37. prepare records the reserved pair on the attempt (durable, auditable)', () => {
  const store = memStore();
  try {
    const first = prepareStep1Attempt(store, prepareArgs());
    if (!first.ok) throw new Error('prepare failed');
    eq(first.attempt.identityCredentialIndex, 0, 'agent identity number 0');
    eq(first.attempt.recoveryIdentityCredentialIndex, 1, 'recovery identity number 1 reserved with the attempt');
    const events = store.events(first.attempt.attemptId);
    ok(events.some((e) => e.detail.includes('recovery identity index 1')), 'prepared event names the reserved recovery number');
    const derived = deriveProvisioningState(null, first.attempt);
    ok(derived.detail.includes('reserved recovery identity number 1'), 'derived detail names the reserved recovery number');
    // A second wallet at identity number 24 reserves (24,25).
    const last = prepareStep1Attempt(store, prepareArgs({ buildInputOver: { credentialIndex: 24 } }));
    if (!last.ok) throw new Error('prepare at 24 failed');
    eq(last.attempt.identityCredentialIndex, 24, 'agent identity number 24');
    eq(last.attempt.recoveryIdentityCredentialIndex, 25, 'recovery identity number 25');
  } finally {
    store.close();
  }
});

test('38. prepare at identity number 25 records NO recovery number (never payment-ready)', () => {
  const store = memStore();
  try {
    const prepared = prepareStep1Attempt(store, prepareArgs({ buildInputOver: { credentialIndex: 25 } }));
    eq(prepared.ok, true, 'the store records the attempt (the deploy script refuses 25 — the store does not invent a recovery number)');
    if (!prepared.ok) throw new Error('prepare failed');
    eq(prepared.attempt.identityCredentialIndex, 25, 'agent identity number 25');
    eq(prepared.attempt.recoveryIdentityCredentialIndex, null, 'no recovery number exists for agent 25');
    const derived = deriveProvisioningState(null, prepared.attempt);
    ok(derived.detail.includes('none — identity number 25 has no recovery number'), 'derived detail says so explicitly');
    // No pair can be allocated from a used set containing 25 alone as
    // the last free number — the allocation functions agree.
    notOk(isIdentityNumberPairAvailable([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24], 25), '25 is not an agent number');
  } finally {
    store.close();
  }
});

test('39. usedIdentityNumbers: consuming states reserve, other failures free, own wallet excluded, legacy rows derive the recovery number', () => {
  const store = memStore();
  try {
    // Wallet A: prepared (0,1) — reserved.
    const a = prepareStep1Attempt(store, prepareArgs({ buildInputOver: { credentialIndex: 0 } }));
    if (!a.ok) throw new Error('prepare A failed');
    // Wallet B: prepared (2,3) — reserved.
    const b = prepareStep1Attempt(store, prepareArgs({ buildInputOver: { credentialIndex: 2 } }));
    if (!b.ok) throw new Error('prepare B failed');
    // Wallet C: submitted (4,5) — may have landed.
    const c = submittedAttempt(store, prepareArgs({ buildInputOver: { credentialIndex: 4 } }));
    // Wallet D: unknown (6,7) — may have landed.
    const d = prepareStep1Attempt(store, prepareArgs({ buildInputOver: { credentialIndex: 6 } }));
    if (!d.ok) throw new Error('prepare D failed');
    store.transition(d.attempt.attemptId, 'unknown', { reason: 'ambiguous_confirmation' });
    // Wallet E: submitted then failed with submission_failed (8,9) — the
    // tx may have reached the node despite the error, so it stays used.
    const e = submittedAttempt(store, prepareArgs({ buildInputOver: { credentialIndex: 8 } }));
    store.transition(e.attemptId, 'failed', { reason: 'submission_failed' });
    // Wallet F: prepared then failed with prepared_superseded (10,11) —
    // never consumed, free again.
    const f = prepareStep1Attempt(store, prepareArgs({ buildInputOver: { credentialIndex: 10 } }));
    if (!f.ok) throw new Error('prepare F failed');
    store.transition(f.attempt.attemptId, 'failed', { reason: 'prepared_superseded' });
    // Wallet G: confirmed (12,13) — landed.
    const g = submittedAttempt(store, prepareArgs({ buildInputOver: { credentialIndex: 12 } }));
    store.transition(g.attemptId, 'confirmed', { detail: 'test' });
    const used = store.usedIdentityNumbers(OWNER, TESTNET_CAIP2);
    eq(JSON.stringify(used), JSON.stringify([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13]), 'consuming states reserve; superseded frees');
    // Excluding wallet A frees its pair for A's own state machine.
    const withoutA = store.usedIdentityNumbers(OWNER, TESTNET_CAIP2, { excludeWalletId: a.attempt.walletId });
    eq(JSON.stringify(withoutA), JSON.stringify([2, 3, 4, 5, 6, 7, 8, 9, 12, 13]), 'own wallet excluded');
    // A different owner has nothing reserved.
    eq(store.usedIdentityNumbers('4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5', TESTNET_CAIP2).length, 0, 'different owner: nothing used');
    eq(store.usedIdentityNumbers(OWNER, 'ccd:9dd9ca2d19e9393877d2c44bb204e857e94e994bdbd5d7c9b3a0353b3282010b').length, 0, 'different network: nothing used');
  } finally {
    store.close();
  }
});

test('40. usedIdentityNumbers: legacy rows (recovery number NULL) derive the recovery number as agent + 1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-provisioning-legacy-test-'));
  try {
    const path = provisioningDbPath(dir);
    // Create the schema, then insert a legacy row directly (before the
    // recovery column existed, rows carried no recovery number).
    const seed = new ProvisioningStore({ path });
    seed.close();
    const db = new DatabaseSync(path);
    try {
      db.prepare(
        `INSERT INTO provisioning_attempts
           (attempt_id, wallet_id, agent_id, owner_wallet_address, network, state,
            identity_credential_index, recovery_identity_credential_index,
            expected_account_address, credential_id, sign_digest_hex,
            agent_public_key_hex, recovery_public_key_hex,
            tx_hash, build_json, failure_reason, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        'legacy-attempt-1', 'w_legacy', 'agent_w_legacy', OWNER, TESTNET_CAIP2, 'confirmed',
        4, null,
        EXPECTED_ADDRESS, CRED_ID, 'aa'.repeat(32),
        AGENT_KEY, RECOVERY_KEY,
        TX_HASH, null, null, NOW, NOW,
      );
    } finally {
      db.close();
    }
    const store = new ProvisioningStore({ path });
    try {
      const legacy = store.getAttempt('legacy-attempt-1');
      eq(legacy?.state, 'confirmed', 'legacy row reads');
      eq(legacy?.identityCredentialIndex, 4, 'legacy agent number 4');
      eq(legacy?.recoveryIdentityCredentialIndex, null, 'legacy row carries NO recovery number (never invented in the row)');
      const used = store.usedIdentityNumbers(OWNER, TESTNET_CAIP2);
      eq(JSON.stringify(used), JSON.stringify([4, 5]), 'legacy row reserves 4 AND the derived recovery number 5');
    } finally {
      store.close();
    }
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
console.log(`\nagent-provisioning: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
