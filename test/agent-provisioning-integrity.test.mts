/**
 * Agent provisioning integrity tests (Workstream C).
 *
 * Covers:
 *   - the repair module (`src/pairing/provisioningRepair.ts`): parsing
 *     AccountInfo (regId for the initial credential, credId for a normal
 *     one), the address self-check, key-match lookup at whatever account
 *     index, and fail-closed parsing of ambiguous shapes;
 *   - the read-only reconciliation (`reconcileWalletFromChain`): recovering
 *     the agent + recovery credential ids from the chain, cross-checking
 *     them against the confirmed attempt and the wallet record, and
 *     refusing any repair when the evidence disagrees;
 *   - the deploy script's index gates (subprocess): index-25 refusal,
 *     pair collisions via --used-indexes and via the durable provisioning
 *     attempts, and the step-2 pair-mismatch refusal;
 *   - the wallet record's identity-pair allocation metadata
 *     (`recordIdentityPair`): durable across restarts, immutable once
 *     recorded, refused for revoked wallets and out-of-range numbers;
 *   - restart recovery: a submitted attempt survives a store close/reopen
 *     and the reconciliation repairs from it.
 *
 * Offline except for the deploy-script spawns, which never reach the node
 * (the index gates refuse before any node call; the valid-pair case fails
 * on the fake identity before building). No broadcast, no signing with a
 * real key, no funding, no settlement. No false confirmed/payment-ready
 * state is asserted anywhere.
 */

import { eq, ok, notOk } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress, TransactionExpiry, getAccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { createWalletKeyStore, agentKeyStoreDir } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { createPersistentStores } from '../src/pairing/persistentStores.js';
import {
  TESTNET_CAIP2,
  TESTNET_GENESIS_HASH,
  type AgentCredentialDeploymentInput,
} from '../src/pairing/agentCredentialDeployment.js';
import {
  ProvisioningStore,
  provisioningDbPath,
  prepareStep1Attempt,
  submitStep1Attempt,
  type PrepareStep1Args,
} from '../src/pairing/agentProvisioning.js';
import {
  parseAccountCredentials,
  readAccountCredentials,
  findCredentialByPublicKey,
  agentCredentialOf,
  nextAccountIndexFor,
  reconcileWalletFromChain,
} from '../src/pairing/provisioningRepair.js';

const CAIP2 = TESTNET_CAIP2;
const GENESIS = TESTNET_GENESIS_HASH;
const SENDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AGENT_KEY = '11'.repeat(32);
const RECOVERY_KEY = '22'.repeat(32);
const OTHER_KEY = '33'.repeat(32);
const CRED_ID = 'aa'.repeat(48);
const RECOVERY_CRED_ID = 'bb'.repeat(48);
const NON_CANONICAL_CRED_ID = 'cc'.repeat(48);
const EXPECTED_ADDRESS = AccountAddress.toBase58(getAccountAddress(CRED_ID));
const TX_HASH = 'aa'.repeat(32);
const NOW = 1_782_720_000; // fixed epoch seconds

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// ── fixtures ────────────────────────────────────────────────────────────────

/** One AccountInfo credential entry in the SDK shape (with the 96-hex id the repair parser requires). */
function credEntry(verifyKeyHex: string, credIdHex: string, type: 'initial' | 'normal' = 'normal') {
  return {
    v: 0,
    value: {
      type,
      contents: {
        ...(type === 'normal' ? { credId: credIdHex } : { regId: credIdHex }),
        credentialPublicKeys: { keys: { 0: { verifyKey: verifyKeyHex, schemeId: 'Ed25519' } }, threshold: 1 },
      },
    },
  };
}

function stubInfo(address: string, threshold: number, creds: Record<number, unknown>): unknown {
  return { accountAddress: address, accountThreshold: threshold, accountCredentials: creds };
}

/** A fresh account: agent credential (index 0, regId) + recovery credential (index 1, credId). */
function freshAccountInfo() {
  return stubInfo(EXPECTED_ADDRESS, 1, {
    0: credEntry(AGENT_KEY, CRED_ID, 'initial'),
    1: credEntry(RECOVERY_KEY, RECOVERY_CRED_ID, 'normal'),
  });
}

/** An account whose recovery credential sits at a non-canonical index 3 (the pre-fix build's gap). */
function gappedAccountInfo() {
  return stubInfo(EXPECTED_ADDRESS, 1, {
    0: credEntry(AGENT_KEY, CRED_ID, 'initial'),
    3: credEntry(RECOVERY_KEY, NON_CANONICAL_CRED_ID, 'normal'),
  });
}

function fakeClient(info: unknown, throws = false) {
  return {
    getAccountInfo: async (_address: string) => {
      if (throws) throw new Error('node unreachable');
      return info;
    },
  };
}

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

function readWallet(stateDir: string, walletId: string) {
  const store = new WalletStore({ path: join(stateDir, 'wallets.db') });
  try {
    return store.get(walletId);
  } finally {
    store.close();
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

function deployArgs(dir: string, walletId: string, over: Record<string, string> = {}): string[] {
  const identityFile = join(dir, 'identity.json');
  writeFileSync(identityFile, '{}');
  chmodSync(identityFile, 0o600);
  const cryptoFile = join(dir, 'crypto.json');
  writeFileSync(cryptoFile, '{}');
  return [
    '--wallet', walletId, '--identity', identityFile, '--crypto-params', cryptoFile,
    '--credential-index', over['credential-index'] ?? '0',
    '--recovery-key', RECOVERY_KEY, '--state-dir', dir, '--step', over.step ?? '1',
    ...(over['used-indexes'] !== undefined ? ['--used-indexes', over['used-indexes']] : []),
  ];
}

/** Minimal step-1 build fixtures (canned CDI, real SDK digest/address) for store-level restart tests. */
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
let walletSeq = 0;
function cannedPayload(expiryEpochSeconds: number) {
  return {
    unsignedCdi: CANNED_CDI,
    randomness: 'aa'.repeat(32),
    expiry: TransactionExpiry.fromEpochSeconds(expiryEpochSeconds),
  };
}
function restartPrepareArgs(over: { walletId?: string; credentialIndex?: number } = {}): PrepareStep1Args {
  const walletId = over.walletId ?? `w_restart_${++walletSeq}`;
  return {
    walletId,
    agentId: `agent_${walletId}`,
    ownerWalletAddress: SENDER,
    network: TESTNET_CAIP2,
    buildInput: {
      identity: fakeIdentity,
      cryptographicParameters: fakeCryptoParams,
      agentPublicKeyHex: AGENT_KEY,
      recoveryPublicKeyHex: RECOVERY_KEY,
      credentialIndex: over.credentialIndex ?? 0,
      expiryEpochSeconds: NOW + 3600,
      network: TESTNET_CAIP2,
      genesisHash: TESTNET_GENESIS_HASH,
      maxEnergyNRG: 1000n,
      now: () => NOW * 1000,
    } as AgentCredentialDeploymentInput,
    buildDeps: { createPayload: () => cannedPayload(NOW + 3600) },
    now: () => NOW * 1000,
  };
}

// ── A. repair module — parsing ──────────────────────────────────────────────

test('01. parse: regId at index 0 + credId at index 1, both ids read, types correct', () => {
  const r = parseAccountCredentials(EXPECTED_ADDRESS, freshAccountInfo());
  eq(r.ok, true, 'parses');
  if (!r.ok) throw new Error('parse failed');
  eq(r.account.accountAddress, EXPECTED_ADDRESS, 'address');
  eq(r.account.accountThreshold, 1, 'threshold');
  eq(JSON.stringify(r.account.indexes), JSON.stringify([0, 1]), 'indexes');
  const agent = agentCredentialOf(r.account);
  ok(agent !== null, 'agent credential found');
  eq(agent!.index, 0, 'agent credential is index 0');
  eq(agent!.credId, CRED_ID, 'agent credential id is the regId');
  eq(agent!.credentialType, 'initial', 'agent credential is the initial credential');
  eq(agent!.publicKeys[0], AGENT_KEY.toLowerCase(), 'agent key read');
  const recovery = findCredentialByPublicKey(r.account, RECOVERY_KEY);
  ok(recovery !== null, 'recovery credential found by key');
  eq(recovery!.index, 1, 'recovery credential is index 1');
  eq(recovery!.credId, RECOVERY_CRED_ID, 'recovery credential id is the credId');
  eq(recovery!.credentialType, 'normal', 'recovery credential is a normal credential');
  const next = nextAccountIndexFor(r.account);
  eq(next.ok, true, 'next index allocates');
  if (next.ok) eq(next.index, 2, 'fresh account with {0,1} → next index 2');
});

test('02. parse: a credential without a 96-hex id is credential_id_missing (never invented)', () => {
  const noId = stubInfo(EXPECTED_ADDRESS, 1, {
    0: { v: 0, value: { type: 'initial', contents: { credentialPublicKeys: { keys: { 0: { verifyKey: AGENT_KEY, schemeId: 'Ed25519' } }, threshold: 1 } } } },
  });
  const r = parseAccountCredentials(EXPECTED_ADDRESS, noId);
  eq(r.ok, false, 'refused');
  eq((r as { reason: string }).reason, 'credential_id_missing', 'reason');
  const shortId = stubInfo(EXPECTED_ADDRESS, 1, {
    0: credEntry(AGENT_KEY, 'aa'.repeat(16), 'initial'),
  });
  const r2 = parseAccountCredentials(EXPECTED_ADDRESS, shortId);
  eq(r2.ok, false, 'short id refused');
  eq((r2 as { reason: string }).reason, 'credential_id_missing', 'reason');
});

test('03. parse: ambiguous shapes fail closed', () => {
  const cases: Array<[unknown, string]> = [
    [null, 'account_not_found'],
    ['not an object', 'account_not_found'],
    [stubInfo('3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB', 1, { 0: credEntry(AGENT_KEY, CRED_ID, 'initial') }), 'ambiguous_account_info'],
    [stubInfo(EXPECTED_ADDRESS, 1, { 1: credEntry(RECOVERY_KEY, RECOVERY_CRED_ID, 'normal') }), 'ambiguous_account_info'],
    [stubInfo(EXPECTED_ADDRESS, 0, { 0: credEntry(AGENT_KEY, CRED_ID, 'initial') }), 'ambiguous_account_info'],
    [stubInfo(EXPECTED_ADDRESS, 1, { 0: credEntry(AGENT_KEY, CRED_ID, 'initial'), 256: credEntry(RECOVERY_KEY, RECOVERY_CRED_ID, 'normal') }), 'ambiguous_account_info'],
    [stubInfo(EXPECTED_ADDRESS, 1, { 0: { v: 0, value: { type: 'normal', contents: { credId: CRED_ID, credentialPublicKeys: { keys: { 0: null } } } } } }), 'ambiguous_credential_keys'],
    [stubInfo(EXPECTED_ADDRESS, 1, { 0: { v: 0, value: { type: 'weird', contents: { credId: CRED_ID } } } }), 'ambiguous_account_info'],
  ];
  for (const [info, reason] of cases) {
    const r = parseAccountCredentials(EXPECTED_ADDRESS, info);
    eq(r.ok, false, `refused: ${reason}`);
    eq((r as { reason: string }).reason, reason, 'reason');
  }
});

test('04. findCredentialByPublicKey: finds the key at whatever index it occupies; null when absent', () => {
  const parsed = parseAccountCredentials(EXPECTED_ADDRESS, gappedAccountInfo());
  if (!parsed.ok) throw new Error('parse failed');
  const found = findCredentialByPublicKey(parsed.account, RECOVERY_KEY);
  ok(found !== null, 'found at the non-canonical index');
  eq(found!.index, 3, 'index 3, not assumed to be 1');
  eq(found!.credId, NON_CANONICAL_CRED_ID, 'id of the credential at index 3');
  eq(findCredentialByPublicKey(parsed.account, RECOVERY_KEY.toUpperCase())?.index, 3, 'case-insensitive match');
  eq(findCredentialByPublicKey(parsed.account, OTHER_KEY), null, 'absent key → null, never invented');
  eq(findCredentialByPublicKey(parsed.account, AGENT_KEY)?.index, 0, 'agent key found at index 0');
});

test('05. readAccountCredentials: a throwing client is account_info_unavailable, never a missing account', async () => {
  const r = await readAccountCredentials(fakeClient(null, true), EXPECTED_ADDRESS);
  eq(r.ok, false, 'refused');
  eq((r as { reason: string }).reason, 'account_info_unavailable', 'reason');
  const missing = await readAccountCredentials(fakeClient(null), EXPECTED_ADDRESS);
  eq(missing.ok, false, 'non-object → not found');
  eq((missing as { reason: string }).reason, 'account_not_found', 'reason');
});

// ── B. read-only reconciliation ─────────────────────────────────────────────

test('06. reconcile: recovers both ids from the chain with the address self-check, no inconsistencies', async () => {
  const r = await reconcileWalletFromChain({
    accountAddress: EXPECTED_ADDRESS,
    expectedRecoveryPublicKeyHex: RECOVERY_KEY,
    client: fakeClient(freshAccountInfo()),
  });
  eq(r.accountExists, true, 'account exists');
  eq(r.agentCredentialId, CRED_ID, 'agent id recovered from the regId at index 0');
  eq(r.recoveryCredentialId, RECOVERY_CRED_ID, 'recovery id recovered by key match at index 1');
  eq(r.recoveryAccountIndex, 1, 'recovery account index reported');
  eq(JSON.stringify(r.credentialIndexes), JSON.stringify([0, 1]), 'indexes observed');
  eq(r.agentAddressMatches, true, 'sha256(agent credId) derives the account address');
  eq(r.inconsistencies.length, 0, 'no inconsistencies');
  eq(r.repairs.length, 2, 'both ids are repairs');
  ok(r.repairs.every((rep) => rep.source === 'chain'), 'both repairs come from the chain, never from a guess');
});

test('07. reconcile: recovery key at a non-canonical index is recovered with its real index', async () => {
  const r = await reconcileWalletFromChain({
    accountAddress: EXPECTED_ADDRESS,
    expectedRecoveryPublicKeyHex: RECOVERY_KEY,
    client: fakeClient(gappedAccountInfo()),
  });
  eq(r.accountExists, true, 'account exists');
  eq(r.agentCredentialId, CRED_ID, 'agent id recovered');
  eq(r.recoveryCredentialId, NON_CANONICAL_CRED_ID, 'recovery id recovered at the non-canonical index');
  eq(r.recoveryAccountIndex, 3, 'index 3 reported, never assumed to be 1');
  eq(r.inconsistencies.length, 0, 'no inconsistencies');
});

test('08. reconcile: account not on chain → no ids, no inconsistencies (missing evidence, not invented)', async () => {
  const r = await reconcileWalletFromChain({
    accountAddress: EXPECTED_ADDRESS,
    expectedRecoveryPublicKeyHex: RECOVERY_KEY,
    client: fakeClient(null),
  });
  eq(r.accountExists, false, 'account does not exist');
  eq(r.agentCredentialId, null, 'no agent id invented');
  eq(r.recoveryCredentialId, null, 'no recovery id invented');
  eq(r.inconsistencies.length, 0, 'a missing account is not an inconsistency');
  eq(r.repairs.length, 0, 'no repairs without evidence');
});

test('09. reconcile: recovery key not on chain → agent id still recovered, recovery null, no inconsistency', async () => {
  const onlyAgent = stubInfo(EXPECTED_ADDRESS, 1, { 0: credEntry(AGENT_KEY, CRED_ID, 'initial') });
  const r = await reconcileWalletFromChain({
    accountAddress: EXPECTED_ADDRESS,
    expectedRecoveryPublicKeyHex: RECOVERY_KEY,
    client: fakeClient(onlyAgent),
  });
  eq(r.accountExists, true, 'account exists');
  eq(r.agentCredentialId, CRED_ID, 'agent id recovered');
  eq(r.recoveryCredentialId, null, 'recovery credential is simply not installed');
  eq(r.recoveryAccountIndex, null, 'no recovery index');
  eq(r.inconsistencies.length, 0, 'no inconsistencies');
  eq(r.repairs.length, 1, 'only the agent repair');
  eq(r.repairs[0]?.field, 'agentCredentialId', 'the repair is the agent id');
});

test('10. reconcile: confirmed attempt id ≠ chain id → inconsistent, NO repair', async () => {
  const store = new ProvisioningStore({ path: ':memory:' });
  try {
    const prepared = prepareStep1Attempt(store, restartPrepareArgs());
    if (!prepared.ok) throw new Error('prepare failed');
    const attempt = { ...prepared.attempt, credentialId: 'dd'.repeat(48) };
    const r = await reconcileWalletFromChain({
      accountAddress: EXPECTED_ADDRESS,
      expectedRecoveryPublicKeyHex: RECOVERY_KEY,
      confirmedAttempt: attempt,
      client: fakeClient(freshAccountInfo()),
    });
    ok(r.inconsistencies.length > 0, 'inconsistent');
    ok(r.inconsistencies[0]!.includes('confirmed provisioning attempt'), 'names the attempt/chain disagreement');
    eq(r.repairs.length, 0, 'no repair when the attempt and the chain disagree');
  } finally {
    store.close();
  }
});

test('11. reconcile: recorded ids ≠ chain ids → inconsistent, NO repair (never overwrite either side)', async () => {
  const wrongAgent = await reconcileWalletFromChain({
    accountAddress: EXPECTED_ADDRESS,
    expectedRecoveryPublicKeyHex: RECOVERY_KEY,
    recordedAgentCredentialId: 'dd'.repeat(48),
    client: fakeClient(freshAccountInfo()),
  });
  ok(wrongAgent.inconsistencies.length > 0, 'inconsistent');
  ok(wrongAgent.inconsistencies[0]!.includes('wallet record'), 'names the record/chain disagreement');
  eq(wrongAgent.repairs.length, 0, 'no repair');
  const wrongRecovery = await reconcileWalletFromChain({
    accountAddress: EXPECTED_ADDRESS,
    expectedRecoveryPublicKeyHex: RECOVERY_KEY,
    recordedRecoveryCredentialId: 'dd'.repeat(48),
    client: fakeClient(freshAccountInfo()),
  });
  ok(wrongRecovery.inconsistencies.length > 0, 'inconsistent');
  eq(wrongRecovery.repairs.length, 0, 'no repair');
  // A stale recorded recovery id with the key not on chain is refused too.
  const onlyAgent = stubInfo(EXPECTED_ADDRESS, 1, { 0: credEntry(AGENT_KEY, CRED_ID, 'initial') });
  const stale = await reconcileWalletFromChain({
    accountAddress: EXPECTED_ADDRESS,
    expectedRecoveryPublicKeyHex: RECOVERY_KEY,
    recordedRecoveryCredentialId: RECOVERY_CRED_ID,
    client: fakeClient(onlyAgent),
  });
  ok(stale.inconsistencies.length > 0, 'stale id refused');
  eq(stale.repairs.length, 0, 'no repair');
});

test('12. reconcile: index-0 id that does not derive the account address → inconsistent, NO repair', async () => {
  const wrongRegId = stubInfo(EXPECTED_ADDRESS, 1, {
    0: credEntry(AGENT_KEY, 'dd'.repeat(48), 'initial'),
    1: credEntry(RECOVERY_KEY, RECOVERY_CRED_ID, 'normal'),
  });
  const r = await reconcileWalletFromChain({
    accountAddress: EXPECTED_ADDRESS,
    expectedRecoveryPublicKeyHex: RECOVERY_KEY,
    client: fakeClient(wrongRegId),
  });
  eq(r.agentAddressMatches, false, 'self-check fails');
  ok(r.inconsistencies.length > 0, 'inconsistent');
  ok(r.inconsistencies[0]!.includes('does not derive the account address'), 'names the self-check failure');
  eq(r.repairs.length, 0, 'no repair');
});

test('13. reconcile: node unreachable → inconsistency, no ids, no repairs', async () => {
  const r = await reconcileWalletFromChain({
    accountAddress: EXPECTED_ADDRESS,
    expectedRecoveryPublicKeyHex: RECOVERY_KEY,
    client: fakeClient(null, true),
  });
  eq(r.accountExists, false, 'account not read');
  eq(r.agentCredentialId, null, 'no id without evidence');
  ok(r.inconsistencies.length > 0, 'inconsistent (chain read failed)');
  eq(r.repairs.length, 0, 'no repair');
});

// ── C. deploy script index gates (subprocess) ───────────────────────────────

test('14. deploy script: --credential-index 25 is refused before any node call or state change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't-int-idx25-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const r = runDeploy(deployArgs(dir, walletId, { 'credential-index': '25' }));
    eq(r.code, 1, 'exit 1');
    ok(r.stderr.includes('25'), 'names index 25');
    ok(r.stderr.includes('never become payment-ready'), 'names the payment-ready consequence');
    ok(r.stderr.includes('13'), 'names the 13-agent capacity');
    // Nothing was recorded: no provisioning attempt, no deployment status.
    const store = new ProvisioningStore({ path: provisioningDbPath(dir) });
    try {
      eq(store.listAttempts(walletId).length, 0, 'no provisioning attempt recorded');
    } finally {
      store.close();
    }
    const w = readWallet(dir, walletId)!;
    eq(w.deploymentStatus, 'not_deployed', 'no deployment recorded');
    eq(w.accountAddress, null, 'no address recorded');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('15. deploy script: --used-indexes with the recovery number used refuses the pair', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't-int-used-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const r = runDeploy(deployArgs(dir, walletId, { 'credential-index': '0', 'used-indexes': '1' }));
    eq(r.code, 1, 'exit 1');
    ok(r.stderr.includes('identity_number_pair_unavailable'), 'names the pair exhaustion reason');
    ok(r.stderr.includes('recovery identity number 1'), 'names the used recovery number');
    const store = new ProvisioningStore({ path: provisioningDbPath(dir) });
    try {
      eq(store.listAttempts(walletId).length, 0, 'no provisioning attempt recorded');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('16. deploy script: --used-indexes with the agent number used refuses (credential_index_already_used)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't-int-used-agent-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const r = runDeploy(deployArgs(dir, walletId, { 'credential-index': '0', 'used-indexes': '0' }));
    eq(r.code, 1, 'exit 1');
    ok(r.stderr.includes('credential_index_already_used'), 'names the already-used reason');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('17. deploy script: a durable attempt from ANOTHER wallet reserves the pair', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't-int-durable-'));
  try {
    const walletId = await provisionInStateDir(dir);
    // Seed a prepared attempt for a DIFFERENT wallet on the same owner
    // (identity numbers 0 and 1 reserved) — as another wallet's
    // provisioning would have recorded it.
    const seed = new ProvisioningStore({ path: provisioningDbPath(dir) });
    seed.close();
    const db = new DatabaseSync(provisioningDbPath(dir));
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
        'other-wallet-attempt', 'w_other', 'agent_w_other', SENDER, TESTNET_CAIP2, 'prepared',
        0, 1, EXPECTED_ADDRESS, CRED_ID, 'aa'.repeat(32),
        AGENT_KEY, RECOVERY_KEY, null, null, null, NOW, NOW,
      );
    } finally {
      db.close();
    }
    // The operator's claim says (0,1) is free (only 2,3 used), but the
    // durable attempts say otherwise — the durable check must refuse.
    const r = runDeploy(deployArgs(dir, walletId, { 'credential-index': '0', 'used-indexes': '2,3' }));
    eq(r.code, 1, 'exit 1');
    ok(r.stderr.includes('already reserved by another wallet'), 'names the durable reservation');
    ok(r.stderr.includes('identity credential number 0'), 'names the colliding number');
    const store = new ProvisioningStore({ path: provisioningDbPath(dir) });
    try {
      eq(store.listAttempts(walletId).length, 0, 'no attempt recorded for this wallet');
      eq(store.getAttempt('other-wallet-attempt')?.state, 'prepared', 'the other wallet’s attempt is untouched');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('18. deploy script: a valid pair passes the gate and fails on the fake identity (not on the index)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't-int-valid-pair-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const r = runDeploy(deployArgs(dir, walletId, { 'credential-index': '0' }));
    eq(r.code, 1, 'exit 1 (fake identity, not the index gate)');
    ok(r.stderr.includes('identity_invalid'), 'fails on the fake identity — the index gate passed');
    ok(r.stdout.includes('--used-indexes was not supplied'), 'warns that the recovery slot was not verified against the chain');
    notOk(r.stderr.includes('identity credential number 25'), 'not the index-25 refusal');
    notOk(r.stderr.includes('identity_number_pair_unavailable'), 'not a pair refusal');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('19. deploy script: step 2 with a mismatched recovery identity number refuses (durable pair)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't-int-step2-pair-'));
  try {
    const walletId = await provisionInStateDir(dir);
    // Record an account (as step 1 would) and reserve the pair (0,1)
    // on the wallet record.
    const store = new WalletStore({ path: join(dir, 'wallets.db') });
    const mgr = new AgenticWalletManager({ store, keyStore: createWalletKeyStore(agentKeyStoreDir(dir)) });
    mgr.recordFunding(walletId, 0n, SENDER);
    const pair = store.recordIdentityPair(walletId, 1);
    eq(pair.ok, true, 'pair recorded');
    store.close();
    const r = runDeploy(deployArgs(dir, walletId, { step: '2', 'credential-index': '3' }));
    eq(r.code, 1, 'exit 1');
    ok(r.stderr.includes('does not match the wallet'), 'names the pair mismatch');
    ok(r.stderr.includes('reserved recovery identity number 1'), 'names the reserved recovery number');
    const w = readWallet(dir, walletId)!;
    eq(w.deploymentStatus, 'not_deployed', 'no deployment recorded');
    eq(w.recoveryCredentialStatus, 'not_installed', 'no recovery recorded');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── D. wallet-record pair metadata ──────────────────────────────────────────

test('20. recordIdentityPair: durable across restarts, idempotent, immutable once recorded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't-int-pair-meta-'));
  try {
    const walletId = await provisionInStateDir(dir);
    const store = new WalletStore({ path: join(dir, 'wallets.db') });
    const first = store.recordIdentityPair(walletId, 1);
    eq(first.ok, true, 'pair recorded');
    const same = store.recordIdentityPair(walletId, 1);
    eq(same.ok, true, 'recording the same pair again is idempotent');
    const different = store.recordIdentityPair(walletId, 3);
    eq(different.ok, false, 'a different pair is refused');
    eq(different.reason, 'identity_pair_mismatch', 'reason');
    store.close();
    // Survives a store close/reopen.
    const reopened = new WalletStore({ path: join(dir, 'wallets.db') });
    try {
      eq(reopened.get(walletId)?.recoveryIdentityCredentialIndex, 1, 'pair survives a restart');
      eq(reopened.recordIdentityPair(walletId, 3).ok, false, 'still immutable after a restart');
      // Out of range and missing wallet are refused.
      eq(reopened.recordIdentityPair(walletId, 26).ok, false, '26 out of range');
      eq(reopened.recordIdentityPair(walletId, -1).ok, false, '-1 out of range');
      eq(reopened.recordIdentityPair('no-such-wallet', 1).ok, false, 'missing wallet refused');
      // Consistency against the deployed agent number: credentialIndex
      // 2 means the recovery number must be 3.
      const w = reopened.get(walletId)!;
      reopened.save({ ...w, credentialIndex: 2 }, 'test_set_index', 'test');
      const inconsistent = reopened.recordIdentityPair(walletId, 5);
      eq(inconsistent.ok, false, 'recovery 5 contradicts agent number 2');
      eq(inconsistent.reason, 'credential_index_invalid', 'reason');
      // A revoked wallet refuses any pair recording.
      const revoked = reopened.get(walletId)!;
      reopened.save({ ...revoked, status: 'revoked' }, 'test_revoke', 'test');
      const onRevoked = reopened.recordIdentityPair(walletId, 3);
      eq(onRevoked.ok, false, 'revoked wallet refused');
      eq(onRevoked.reason, 'wallet_revoked', 'reason');
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── E. restart recovery ─────────────────────────────────────────────────────

test('21. restart: a submitted attempt survives close/reopen and the reconciliation repairs from it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't-int-restart-'));
  try {
    const path = provisioningDbPath(dir);
    const store1 = new ProvisioningStore({ path });
    let attemptId: string;
    try {
      const prepared = prepareStep1Attempt(store1, restartPrepareArgs());
      if (!prepared.ok) throw new Error('prepare failed');
      attemptId = prepared.attempt.attemptId;
      const submitted = submitStep1Attempt(store1, attemptId, TX_HASH);
      if (!submitted.ok) throw new Error('submit failed');
    } finally {
      store1.close();
    }
    // Simulate a process restart: reopen, resolve the submitted attempt
    // against the chain, and repair the identifiers from it.
    const store2 = new ProvisioningStore({ path });
    try {
      const resumed = store2.getAttempt(attemptId);
      eq(resumed?.state, 'submitted', 'submitted attempt survives a restart');
      eq(resumed?.txHash, TX_HASH, 'hash survives');
      eq(resumed?.identityCredentialIndex, 0, 'agent identity number survives');
      eq(resumed?.recoveryIdentityCredentialIndex, 1, 'reserved recovery number survives');
      const r = await reconcileWalletFromChain({
        accountAddress: EXPECTED_ADDRESS,
        expectedRecoveryPublicKeyHex: RECOVERY_KEY,
        confirmedAttempt: resumed,
        client: fakeClient(freshAccountInfo()),
      });
      eq(r.accountExists, true, 'account exists');
      eq(r.agentCredentialId, CRED_ID, 'agent id recovered after the restart');
      eq(r.recoveryCredentialId, RECOVERY_CRED_ID, 'recovery id recovered after the restart');
      eq(r.inconsistencies.length, 0, 'no inconsistencies — the attempt and the chain agree');
      eq(r.repairs.length, 2, 'both ids are repairs');
    } finally {
      store2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('22. restart: an interrupted (prepared, never submitted) attempt is never treated as confirmed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't-int-interrupted-'));
  try {
    const path = provisioningDbPath(dir);
    const store1 = new ProvisioningStore({ path });
    let attemptId: string;
    try {
      const prepared = prepareStep1Attempt(store1, restartPrepareArgs());
      if (!prepared.ok) throw new Error('prepare failed');
      attemptId = prepared.attempt.attemptId;
      // Crash here: prepared, never submitted, no tx hash, no account.
    } finally {
      store1.close();
    }
    const store2 = new ProvisioningStore({ path });
    try {
      const resumed = store2.getAttempt(attemptId);
      eq(resumed?.state, 'prepared', 'prepared attempt survives a restart');
      eq(resumed?.txHash, null, 'no tx hash — nothing was submitted');
      eq(resumed?.expectedAccountAddress, EXPECTED_ADDRESS, 'expected address survives (an EXPECTED address, not an account)');
      // The reconciliation finds no account on chain: nothing to repair,
      // and crucially no false confirmed state.
      const r = await reconcileWalletFromChain({
        accountAddress: EXPECTED_ADDRESS,
        expectedRecoveryPublicKeyHex: RECOVERY_KEY,
        confirmedAttempt: null,
        client: fakeClient(null),
      });
      eq(r.accountExists, false, 'no account on chain');
      eq(r.agentCredentialId, null, 'no id invented for an interrupted provisioning');
      eq(r.repairs.length, 0, 'no repairs');
    } finally {
      store2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('23. recordDeploymentStatus refuses a credentialIndex that contradicts the recorded identity pair', async () => {
  // The record's `credentialIndex` is the AGENT identity number and
  // `recoveryIdentityCredentialIndex` is agent + 1; the pair is
  // immutable once recorded. A deployment record that overwrote the
  // agent number would silently corrupt the pair (the step-2 bug that
  // made an agent at identity 24 look like identity 25).
  const dirA = mkdtempSync(join(tmpdir(), 't-int-deploy-guard-a-'));
  try {
    const walletId = await provisionInStateDir(dirA);
    const store = new WalletStore({ path: join(dirA, 'wallets.db') });
    const mgr = new AgenticWalletManager({ store, keyStore: createWalletKeyStore(agentKeyStoreDir(dirA)) });
    try {
      const pair = store.recordIdentityPair(walletId, 6);
      eq(pair.ok, true, 'recovery number 6 recorded (pair 5, 6)');
      const first = mgr.recordDeploymentStatus(walletId, 'step1_deployed', { credentialIndex: 5, threshold: 1 });
      eq(first.ok, true, 'first write at identity 5 accepted');
      eq(mgr.get(walletId)!.credentialIndex, 5, 'identity 5 recorded');
      // A different agent number contradicts the recorded pair.
      const contradict = mgr.recordDeploymentStatus(walletId, 'step2_deployed', { credentialIndex: 7, threshold: 1 });
      eq(contradict.ok, false, 'contradicting identity number refused');
      eq((contradict as { reason: string }).reason, 'identity_pair_mismatch', 'identity_pair_mismatch');
      eq(mgr.get(walletId)!.credentialIndex, 5, 'record unchanged by the refused write');
      // Re-recording the same number is idempotent, not a contradiction.
      const same = mgr.recordDeploymentStatus(walletId, 'step2_deployed', { credentialIndex: 5, threshold: 1 });
      eq(same.ok, true, 'same identity number re-recorded (idempotent)');
      eq(mgr.get(walletId)!.credentialIndex, 5, 'identity 5 still recorded');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dirA, { recursive: true, force: true });
  }

  // A wallet whose recovery number is recorded but whose agent number
  // is not yet deployed: only the number that completes the pair (5)
  // is accepted; any other number contradicts the recorded recovery.
  const dirB = mkdtempSync(join(tmpdir(), 't-int-deploy-guard-b-'));
  try {
    const walletId = await provisionInStateDir(dirB);
    const store = new WalletStore({ path: join(dirB, 'wallets.db') });
    const mgr = new AgenticWalletManager({ store, keyStore: createWalletKeyStore(agentKeyStoreDir(dirB)) });
    try {
      const pair = store.recordIdentityPair(walletId, 6);
      eq(pair.ok, true, 'recovery number 6 recorded');
      const wrong = mgr.recordDeploymentStatus(walletId, 'step1_deployed', { credentialIndex: 7, threshold: 1 });
      eq(wrong.ok, false, '7 contradicts recorded recovery 6 (7 + 1 = 8)');
      eq((wrong as { reason: string }).reason, 'identity_pair_mismatch', 'identity_pair_mismatch');
      eq(mgr.get(walletId)!.credentialIndex, null, 'nothing recorded by the refused write');
      const right = mgr.recordDeploymentStatus(walletId, 'step1_deployed', { credentialIndex: 5, threshold: 1 });
      eq(right.ok, true, '5 completes the recorded pair (5 + 1 = 6)');
      eq(mgr.get(walletId)!.credentialIndex, 5, 'identity 5 recorded');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dirB, { recursive: true, force: true });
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
console.log(`\nagent-provisioning-integrity: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
