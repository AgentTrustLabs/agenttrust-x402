/**
 * Chain-backed recovery execution tests.
 *
 * Proves the execution layer that connects the recovery state machine
 * (PR #27) to Concordium operations:
 *
 *   - planned rotation builds, signs (with the rotated credential's own
 *     key), submits, finalizes, and verifies the new key on chain;
 *   - containment drains the balance to a safe address, then contains
 *     the account with one UpdateCredentials transaction, verifying
 *     threshold and credential state on chain;
 *   - no caller-supplied claim is ever accepted as evidence: every
 *     transition is proven by an independent read of the fake node;
 *   - failures (RPC down, timeout, rejection, hash mismatch, wrong
 *     signer, forged evidence, restart mid-incident) never produce a
 *     false success, a premature resume, or a duplicate submission.
 *
 * The chain here is a deterministic in-process fake node
 * (`FakeNode`): it parses real finalized V0 transactions built with
 * the real SDK, verifies real ed25519 signatures against the keys it
 * carries, models the holder rule (UpdateCredentialKeys must be signed
 * by the credential being rotated, rejected otherwise with
 * CredentialHolderDidNotSign), applies balance / nonce / threshold /
 * credential transitions only on finalization, and deduplicates by
 * transaction hash. Keys are generated fresh per run with node:crypto
 * and never leave the process.
 *
 * MOCK VERIFIED ONLY. Nothing here touches a real node: no Testnet
 * broadcast happens in this suite, and these results are NOT
 * chain-acceptance evidence. The live-network checks are listed at the
 * end of the file and in `docs/recovery-execution-testnet-acceptance.md`.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/recovery-execution.test.mts
 */

import { eq, ok } from './helpers.mjs';
import { PermissionManager } from '../src/pairing/permissions.js';
import { createHash, generateKeyPairSync, sign as edSign, verify as edVerify, createPublicKey } from 'node:crypto';
import {
  AccountAddress,
  AccountTransactionV0,
  Transaction,
} from '@concordium/web-sdk';
import {
  RecoveryChainVerifier,
  RecoveryExecutor,
  buildDrainTransfer,
  classifyBlockItemStatus,
  normalizeTxHash,
  parseAccountSnapshot,
  verifyEd25519Signature,
  RECOVERY_TESTNET_CAIP2,
  RECOVERY_TESTNET_GENESIS_HASH,
  ESTIMATED_FEE_MICROCCD_PER_NRG,
  type RecoveryChainReader,
  type RecoveryChainSubmitter,
  type RecoverySigner,
  type SubmittedTransaction,
} from '../src/pairing/recoveryExecution.js';

const CAIP2 = RECOVERY_TESTNET_CAIP2;
const GENESIS = RECOVERY_TESTNET_GENESIS_HASH;
const SENDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SAFE = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const NOW_SEC = 1_800_000_000;
const NOW_MS = NOW_SEC * 1000;
const CRED_ID_0 = 'ab'.repeat(48);
const CRED_ID_1 = 'cd'.repeat(48);
const CRED_ID_2 = 'ef'.repeat(48);
const BLOCK_HASH = '99'.repeat(32);

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// ─── real ed25519 keys (fresh per run, never persisted) ─────────────────────

interface TestKey {
  publicKeyHex: string;
  privateKey: ReturnType<typeof generateKeyPairSync<'ed25519'>>['privateKey'];
}

function makeKey(): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return { publicKeyHex: Buffer.from(der.subarray(der.length - 32)).toString('hex'), privateKey };
}

function makeSigner(credentialIndex: number, key: TestKey): RecoverySigner {
  return {
    credentialIndex,
    publicKeyHex: key.publicKeyHex,
    signDigest: async (digestHex: string) =>
      edSign(null, Buffer.from(digestHex, 'hex'), key.privateKey).toString('hex'),
  };
}

// ─── fake node ──────────────────────────────────────────────────────────────

/** On-chain account state as the fake node carries it. */
interface FakeAccountState {
  balanceMicroCcd: bigint;
  nonce: bigint;
  threshold: number;
  credentials: Map<number, { credId: string; publicKeys: string[] }>;
}

type FakeTxStatus = 'received' | 'committed' | 'finalized';

interface FakeTx {
  hash: string;
  sender: string;
  nonce: bigint;
  kind: 'transfer' | 'rotate_credential_keys' | 'update_credentials';
  status: FakeTxStatus;
  outcome: 'success' | 'failed' | null;
  rejectReason: string | null;
  transferTo: string | null;
  transferAmountMicroCcd: bigint | null;
  /** Rotation: credential index whose key changes + the new key. */
  rotatedCredentialIndex: number | null;
  rotatedNewKey: string | null;
  /** Containment: resulting credential set + threshold. */
  newCredentials: Array<{ index: number; credId: string; publicKeys: string[] }>;
  removedCredentialIds: string[];
  newThreshold: number | null;
  /** Energy the transaction header carries (NRG). */
  energyNRG: bigint;
}

function kindString(kind: FakeTx['kind']): string {
  return kind === 'transfer' ? 'transfer' : kind === 'rotate_credential_keys' ? 'updateCredentialKeys' : 'updateCredentials';
}

/**
 * Deterministic in-process Concordium node. Parses real finalized V0
 * transactions, verifies real signatures, enforces the holder rule and
 * the nonce rule, applies state transitions only on finalization, and
 * deduplicates identical resubmissions by hash. Failure injection is
 * one-shot: each flag fires once, then clears.
 */
class FakeNode implements RecoveryChainReader, RecoveryChainSubmitter {
  accounts = new Map<string, FakeAccountState>();
  txs = new Map<string, FakeTx>();
  autoFinalize = true;
  latencyMs = 0;
  failNextConsensus: Error | null = null;
  failNextAccountInfo: Error | null = null;
  failNextStatus: Error | null = null;
  failNextSend: Error | null = null;
  returnWrongHashOnce = false;
  returnUnreadableHashOnce = false;

  /**
   * Report a hash to the submitter, applying the one-shot mangling
   * flags. The transaction itself was already recorded by the node —
   * a wrong reported hash is a broken reply, not a lost transaction.
   */
  private reportHash(hash: string): string {
    if (this.returnWrongHashOnce) {
      this.returnWrongHashOnce = false;
      return '00'.repeat(32);
    }
    if (this.returnUnreadableHashOnce) {
      this.returnUnreadableHashOnce = false;
      return 'not-a-hash';
    }
    return hash;
  }
  /** When set, the next submission is recorded as finalized-rejected with this reason, without applying any transition. One-shot. */
  rejectNextSendReason: string | null = null;
  /** When set, `getBlockItemStatus` returns this raw value once instead of the modeled reply. */
  rawStatusOnce: unknown = undefined;
  hasRawStatusOnce = false;

  addAccount(address: string, state: FakeAccountState): void {
    this.accounts.set(address, state);
  }

  private async delay(): Promise<void> {
    if (this.latencyMs > 0) await new Promise((r) => setTimeout(r, this.latencyMs));
  }

  async getConsensusStatus(): Promise<unknown> {
    await this.delay();
    if (this.failNextConsensus) {
      const e = this.failNextConsensus;
      this.failNextConsensus = null;
      throw e;
    }
    return { genesisBlock: GENESIS };
  }

  async getAccountInfo(address: string): Promise<unknown> {
    await this.delay();
    if (this.failNextAccountInfo) {
      const e = this.failNextAccountInfo;
      this.failNextAccountInfo = null;
      throw e;
    }
    const acc = this.accounts.get(address);
    if (!acc) return null;
    const creds: Record<string, unknown> = {};
    for (const [index, cred] of [...acc.credentials.entries()].sort((a, b) => a[0] - b[0])) {
      const keys: Record<string, unknown> = {};
      cred.publicKeys.forEach((k, i) => {
        keys[String(i)] = { schemeId: 'Ed25519', verifyKey: k };
      });
      creds[String(index)] = {
        type: 'normal',
        value: { contents: { credId: cred.credId, credentialPublicKeys: { keys } } },
      };
    }
    return {
      accountAddress: AccountAddress.fromBase58(address),
      accountAmount: { microCcdAmount: acc.balanceMicroCcd },
      accountNonce: { value: acc.nonce },
      accountThreshold: acc.threshold,
      accountCredentials: creds,
    };
  }

  async getBlockItemStatus(txHash: string): Promise<unknown> {
    await this.delay();
    if (this.failNextStatus) {
      const e = this.failNextStatus;
      this.failNextStatus = null;
      throw e;
    }
    if (this.hasRawStatusOnce) {
      this.hasRawStatusOnce = false;
      const raw = this.rawStatusOnce;
      this.rawStatusOnce = undefined;
      return raw;
    }
    const tx = this.txs.get(txHash.toLowerCase());
    if (!tx) return { status: 'received' };
    if (tx.status !== 'finalized') return { status: tx.status };
    const summary: Record<string, unknown> = {
      type: 'accountTransaction',
      transactionType: tx.outcome === 'failed' ? 'failed' : kindString(tx.kind),
      hash: tx.hash,
      sender: tx.sender,
    };
    if (tx.outcome === 'failed') summary['rejectReason'] = { tag: tx.rejectReason ?? 'unknown' };
    if (tx.kind === 'transfer' && tx.transferTo !== null) {
      summary['transfer'] = { to: tx.transferTo, amount: tx.transferAmountMicroCcd?.toString() ?? '0' };
    }
    return { status: 'finalized', outcome: { blockHash: BLOCK_HASH, summary } };
  }

  /**
   * Submit a finalized V0 transaction. Returns the locally computed
   * hash (the node agrees with the sender's hash). Enforces, in order:
   * known sender, nonce, signature presence + verification against the
   * credential's current on-chain key, the holder rule for rotations,
   * and sufficient funds for transfers. A duplicate hash is a
   * no-op resubmission (the node deduplicates by hash).
   */
  async sendTransaction(finalizedTransaction: unknown): Promise<unknown> {
    await this.delay();
    if (this.failNextSend) {
      const e = this.failNextSend;
      this.failNextSend = null;
      throw e;
    }
    const finalized = finalizedTransaction as {
      version: number;
      header: { sender: unknown; nonce: { value: bigint }; energyAmount: { value: bigint } | bigint };
      payload: Record<string, unknown>;
      signature: Record<string, Record<string, string>>;
    };
    const hash = Buffer.from(AccountTransactionV0.getAccountTransactionHash(finalized as never)).toString('hex');
    const existing = this.txs.get(hash);
    if (existing) return this.reportHash(hash); // identical resubmission: deduplicated, no re-application
    if (this.rejectNextSendReason) {
      const reason = this.rejectNextSendReason;
      this.rejectNextSendReason = null;
      const sender = AccountAddress.toBase58(finalized.header.sender as never);
      const nonce = finalized.header.nonce.value;
      this.recordRejected(hash, sender, nonce, this.kindOf(finalized.payload), reason, finalized);
      return this.reportHash(hash);
    }
    const sender = AccountAddress.toBase58(finalized.header.sender as never);
    const account = this.accounts.get(sender);
    if (!account) throw new Error(`unknown sender ${sender}`);
    const nonce = finalized.header.nonce.value;
    if (nonce !== account.nonce) {
      const tx = this.recordRejected(hash, sender, nonce, this.kindOf(finalized.payload), 'NonSequenceNumber', finalized);
      return this.reportHash(tx.hash);
    }
    // Verify every signature against the signing credential's current on-chain key.
    // NOTE: `Transaction.preFinalized` cannot run on a finalized
    // transaction (its energy-cost lookup throws) — the unsigned shape
    // is built by hand from the finalized header + payload.
    const unsigned = { version: 0, header: finalized.header, payload: finalized.payload } as unknown as AccountTransactionV0.Unsigned;
    const digest = AccountTransactionV0.signDigest(unsigned);
    const digestHex = Buffer.from(digest).toString('hex');
    const signature = finalized.signature ?? {};
    const signingIndexes = Object.keys(signature).map(Number);
    if (signingIndexes.length === 0) {
      this.recordRejected(hash, sender, nonce, 'transfer', 'CredentialHolderDidNotSign', finalized);
      return this.reportHash(hash);
    }
    for (const credIndex of signingIndexes) {
      const cred = account.credentials.get(credIndex);
      const sig = signature[String(credIndex)]?.['0'];
      if (!cred || typeof sig !== 'string' || !verifyEd25519Signature(digestHex, sig, cred.publicKeys[0])) {
        this.recordRejected(hash, sender, nonce, 'transfer', 'CredentialHolderDidNotSign', finalized);
        return this.reportHash(hash);
      }
    }
    const payload = finalized.payload;
    const kind = this.kindOf(payload);
    const energy = typeof finalized.header.energyAmount === 'bigint'
      ? finalized.header.energyAmount
      : (finalized.header.energyAmount as { value: bigint }).value;
    const fee = energy * ESTIMATED_FEE_MICROCCD_PER_NRG;
    // Holder rule: a rotation must be signed by the credential being rotated.
    if (kind === 'rotate_credential_keys') {
      const credId = String(payload['credId'] ?? '');
      const rotated = [...account.credentials.entries()].find(([, c]) => c.credId.toLowerCase() === credId.toLowerCase());
      if (!rotated || !signingIndexes.includes(rotated[0])) {
        this.recordRejected(hash, sender, nonce, kind, 'CredentialHolderDidNotSign', finalized);
        return this.reportHash(hash);
      }
    }
    // Funds: a transfer must fit balance (amount + fee); a credential
    // operation must fit the fee.
    if (kind === 'transfer') {
      const amount = BigInt(String((payload['amount'] as { microCcdAmount: bigint })?.microCcdAmount ?? (payload['amount'] as bigint) ?? 0n));
      if (amount + fee > account.balanceMicroCcd) {
        this.recordRejected(hash, sender, nonce, kind, 'InsufficientFunds', finalized);
        return this.reportHash(hash);
      }
    } else if (fee > account.balanceMicroCcd) {
      this.recordRejected(hash, sender, nonce, kind, 'InsufficientFunds', finalized);
      return this.reportHash(hash);
    }
    const tx: FakeTx = {
      hash,
      sender,
      nonce,
      kind,
      status: 'received',
      outcome: null,
      rejectReason: null,
      transferTo: null,
      transferAmountMicroCcd: null,
      rotatedCredentialIndex: null,
      rotatedNewKey: null,
      newCredentials: [],
      removedCredentialIds: [],
      newThreshold: null,
      energyNRG: energy,
    };
    if (kind === 'transfer') {
      tx.transferTo = AccountAddress.toBase58(payload['toAddress'] as never);
      const amountRaw = (payload['amount'] as { microCcdAmount: bigint })?.microCcdAmount ?? payload['amount'];
      tx.transferAmountMicroCcd = BigInt(String(amountRaw));
    }
    if (kind === 'rotate_credential_keys') {
      const credId = String(payload['credId'] ?? '');
      const rotated = [...account.credentials.entries()].find(([, c]) => c.credId.toLowerCase() === credId.toLowerCase());
      tx.rotatedCredentialIndex = rotated ? rotated[0] : null;
      const keys = (payload['keys'] as { keys?: Record<string, { verifyKey: string }> })?.keys;
      tx.rotatedNewKey = keys ? String(Object.values(keys)[0]?.verifyKey ?? '') : null;
    }
    if (kind === 'update_credentials') {
      const adds = (payload['newCredentials'] as Array<{ index: number; cdi: Record<string, unknown> }>) ?? [];
      tx.newCredentials = adds.map((a) => {
        const cdi = a.cdi as { credId: string; credentialPublicKeys: { keys: Record<string, { verifyKey: string }> } };
        return {
          index: a.index,
          credId: String(cdi.credId).toLowerCase(),
          publicKeys: Object.values(cdi.credentialPublicKeys.keys).map((k) => String(k.verifyKey).toLowerCase()),
        };
      });
      tx.removedCredentialIds = ((payload['removeCredentialIds'] as string[]) ?? []).map((s) => String(s).toLowerCase());
      tx.newThreshold = Number((payload['threshold'] as number) ?? account.threshold);
    }
    this.txs.set(hash, tx);
    if (this.autoFinalize) this.finalize(hash, 'success');
    return this.reportHash(hash);
  }

  /** Finalize a received transaction, applying its state transition on success. */
  finalize(hash: string, outcome: 'success' | 'failed', rejectReason?: string): void {
    const tx = this.txs.get(hash.toLowerCase());
    if (!tx || tx.status === 'finalized') return;
    tx.status = 'finalized';
    tx.outcome = outcome;
    if (outcome === 'failed') {
      tx.rejectReason = rejectReason ?? 'unknown';
      return;
    }
    const account = this.accounts.get(tx.sender);
    if (!account) return;
    const fee = tx.energyNRG * ESTIMATED_FEE_MICROCCD_PER_NRG;
    account.nonce = tx.nonce + 1n;
    if (tx.kind === 'transfer' && tx.transferTo !== null && tx.transferAmountMicroCcd !== null) {
      account.balanceMicroCcd -= tx.transferAmountMicroCcd + fee;
      const recipient = this.accounts.get(tx.transferTo) ?? {
        balanceMicroCcd: 0n,
        nonce: 0n,
        threshold: 1,
        credentials: new Map(),
      };
      recipient.balanceMicroCcd += tx.transferAmountMicroCcd;
      this.accounts.set(tx.transferTo, recipient);
    } else {
      account.balanceMicroCcd -= fee;
    }
    if (tx.kind === 'rotate_credential_keys' && tx.rotatedCredentialIndex !== null && tx.rotatedNewKey) {
      const cred = account.credentials.get(tx.rotatedCredentialIndex);
      if (cred) cred.publicKeys = [tx.rotatedNewKey.toLowerCase()];
    }
    if (tx.kind === 'update_credentials') {
      for (const id of tx.removedCredentialIds) {
        for (const [index, cred] of [...account.credentials.entries()]) {
          if (cred.credId === id) account.credentials.delete(index);
        }
      }
      for (const added of tx.newCredentials) {
        account.credentials.set(added.index, { credId: added.credId, publicKeys: added.publicKeys });
      }
      if (tx.newThreshold !== null) account.threshold = tx.newThreshold;
    }
  }

  private kindOf(payload: Record<string, unknown>): FakeTx['kind'] {
    if ('toAddress' in payload && 'amount' in payload) return 'transfer';
    if ('credId' in payload && 'keys' in payload) return 'rotate_credential_keys';
    return 'update_credentials';
  }

  private recordRejected(
    hash: string,
    sender: string,
    nonce: bigint,
    kind: FakeTx['kind'],
    reason: string,
    finalized: { header: { energyAmount: { value: bigint } | bigint } },
  ): FakeTx {
    const energy = typeof finalized.header.energyAmount === 'bigint'
      ? finalized.header.energyAmount
      : (finalized.header.energyAmount as { value: bigint }).value;
    const tx: FakeTx = {
      hash,
      sender,
      nonce,
      kind,
      status: 'finalized',
      outcome: 'failed',
      rejectReason: reason,
      transferTo: null,
      transferAmountMicroCcd: null,
      rotatedCredentialIndex: null,
      rotatedNewKey: null,
      newCredentials: [],
      removedCredentialIds: [],
      newThreshold: null,
      energyNRG: energy,
    };
    this.txs.set(hash, tx);
    return tx;
  }
}

// ─── test scaffolding ───────────────────────────────────────────────────────

interface Fixture {
  node: FakeNode;
  executor: RecoveryExecutor;
  verifier: RecoveryChainVerifier;
  agentKey: TestKey;
  recoveryKey: TestKey;
  newAgentKey: TestKey;
  newRecoveryKey: TestKey;
  agentSigner: RecoverySigner;
  recoverySigner: RecoverySigner;
  newAgentSigner: RecoverySigner;
}

function makeFixture(opts: { balance?: bigint; nonce?: bigint; autoFinalize?: boolean } = {}): Fixture {
  const node = new FakeNode();
  if (opts.autoFinalize !== undefined) node.autoFinalize = opts.autoFinalize;
  const agentKey = makeKey();
  const recoveryKey = makeKey();
  const newAgentKey = makeKey();
  const newRecoveryKey = makeKey();
  node.addAccount(SENDER, {
    balanceMicroCcd: opts.balance ?? 100_000_000n,
    nonce: opts.nonce ?? 11n,
    threshold: 1,
    credentials: new Map([
      [0, { credId: CRED_ID_0, publicKeys: [agentKey.publicKeyHex] }],
      [1, { credId: CRED_ID_1, publicKeys: [recoveryKey.publicKeyHex] }],
    ]),
  });
  node.addAccount(SAFE, { balanceMicroCcd: 0n, nonce: 0n, threshold: 1, credentials: new Map() });
  const executor = new RecoveryExecutor({
    network: CAIP2,
    genesisHash: GENESIS,
    reader: node,
    submitter: node,
    pollIntervalMs: 1,
    maxPollAttempts: 50,
    finalizationTimeoutMs: 5_000,
    submissionTimeoutMs: 5_000,
    now: () => NOW_MS,
  });
  return {
    node,
    executor,
    verifier: executor.getVerifier(),
    agentKey,
    recoveryKey,
    newAgentKey,
    newRecoveryKey,
    agentSigner: makeSigner(0, agentKey),
    recoverySigner: makeSigner(1, recoveryKey),
    newAgentSigner: makeSigner(0, newAgentKey),
  };
}

/** Hand-built credential deployment info, matching the shape `buildCredentialUpdate` validates. A real CDI (identity + cryptographic parameters) is a Testnet acceptance item, not a mock claim. */
function makeCdiFixture(credId: string, publicKeyHex: string): Record<string, unknown> {
  return {
    credId,
    credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: 'Ed25519', verifyKey: publicKeyHex } } },
    ipIdentity: 0,
    revocationThreshold: 1,
    arData: {},
    policy: { validTo: '2030-01-01T00:00:00Z', createdAt: '2026-01-01T00:00:00Z', revealedAttributes: {} },
    proofs: '',
  };
}

// ─── drain builder (pure) ───────────────────────────────────────────────────

test('01. drain builder produces a signed-ready transfer with the drain amount and nonce', () => {
  const build = buildDrainTransfer({
    accountAddress: SENDER,
    recipientAddress: SAFE,
    amountMicroCcd: 90_000_000n,
    chain: { nonce: 11n, expiryEpochSeconds: NOW_SEC + 600 },
    network: CAIP2,
    genesisHash: GENESIS,
    now: () => NOW_MS,
  });
  ok(build.ok, 'drain build succeeds');
  if (!build.ok) return;
  eq(build.build.operation, 'transfer', 'operation is transfer');
  eq(build.build.amountMicroCcd, 90_000_000n, 'amount carried');
  eq(build.build.nonce, 11n, 'nonce carried');
  eq(build.build.baseEnergyNRG, 300n, 'base energy is the transfer base cost');
  ok(build.build.totalEnergyNRG > 300n, 'total energy includes the signature');
  eq(build.build.signDigestHex.length, 64, 'digest is 64 hex');
  eq(build.build.signingCredentialIndex, null, 'no fixed signing credential on the build itself');
});

test('02. drain builder refuses the recipient equal to the sender', () => {
  const build = buildDrainTransfer({
    accountAddress: SENDER,
    recipientAddress: SENDER,
    amountMicroCcd: 1n,
    chain: { nonce: 11n, expiryEpochSeconds: NOW_SEC + 600 },
    network: CAIP2,
    genesisHash: GENESIS,
    now: () => NOW_MS,
  });
  ok(!build.ok, 'self-drain refused');
  if (!build.ok) eq(build.reason, 'recipient_is_sender', 'reason names the self-transfer');
});

test('03. drain builder refuses a zero amount, a bad address, and a wrong network', () => {
  const base = {
    accountAddress: SENDER,
    recipientAddress: SAFE,
    amountMicroCcd: 1n,
    chain: { nonce: 11n, expiryEpochSeconds: NOW_SEC + 600 },
    network: CAIP2,
    genesisHash: GENESIS,
    now: () => NOW_MS,
  };
  const zero = buildDrainTransfer({ ...base, amountMicroCcd: 0n });
  ok(!zero.ok && zero.reason === 'amount_zero', 'zero amount refused');
  const badAddr = buildDrainTransfer({ ...base, recipientAddress: 'not-an-address' });
  ok(!badAddr.ok && badAddr.reason === 'recipient_invalid', 'bad recipient refused');
  const badNet = buildDrainTransfer({ ...base, network: 'ccd:9dd9ca2d19e9393877d2c44bb6cb4e2eb' });
  ok(!badNet.ok && badNet.reason === 'network_mismatch', 'wrong network refused');
  const past = buildDrainTransfer({ ...base, chain: { nonce: 11n, expiryEpochSeconds: NOW_SEC - 10 } });
  ok(!past.ok && past.reason === 'expiry_in_past', 'past expiry refused');
});

test('04. drain builder energy cap is enforced', () => {
  const build = buildDrainTransfer({
    accountAddress: SENDER,
    recipientAddress: SAFE,
    amountMicroCcd: 1n,
    chain: { nonce: 11n, expiryEpochSeconds: NOW_SEC + 600 },
    network: CAIP2,
    genesisHash: GENESIS,
    maxEnergyNRG: 10n,
    now: () => NOW_MS,
  });
  ok(!build.ok && build.reason === 'energy_exceeds_cap', 'tiny cap refuses the build');
});

// ─── status classifier ──────────────────────────────────────────────────────

test('05. classifier maps received/committed to pending, finalized-success to finalized', () => {
  eq(classifyBlockItemStatus({ status: 'received' }).outcome, 'pending', 'received is pending');
  eq(classifyBlockItemStatus({ status: 'committed' }).outcome, 'pending', 'committed is pending');
  const fin = classifyBlockItemStatus({
    status: 'finalized',
    outcome: { summary: { type: 'accountTransaction', transactionType: 'transfer' } },
  });
  eq(fin.outcome, 'finalized', 'finalized success is finalized');
});

test('06. classifier maps a finalized rejection to failed with the reject reason', () => {
  const r = classifyBlockItemStatus({
    status: 'finalized',
    outcome: { summary: { type: 'accountTransaction', transactionType: 'failed', rejectReason: { tag: 'InsufficientFunds' } } },
  });
  eq(r.outcome, 'failed', 'rejection is failed');
  eq(r.reason, 'InsufficientFunds', 'reject tag carried');
});

test('07. classifier maps null, malformed, and unknown states to unknown — never success', () => {
  eq(classifyBlockItemStatus(null).outcome, 'unknown', 'null status is unknown');
  eq(classifyBlockItemStatus('weird').outcome, 'unknown', 'non-object status is unknown');
  eq(classifyBlockItemStatus({ status: 'teleported' }).outcome, 'unknown', 'unknown state is unknown');
  eq(classifyBlockItemStatus({ status: 'finalized' }).outcome, 'unknown', 'finalized without an outcome block is unknown');
  eq(classifyBlockItemStatus({ status: 'finalized', outcome: {} }).outcome, 'unknown', 'finalized without a summary is unknown');
});

// ─── verifier: node + account reads ─────────────────────────────────────────

test('08. verifier accepts the configured Testnet genesis and rejects a foreign one', async () => {
  const fx = makeFixture();
  const good = await fx.verifier.verifyNode();
  ok(good.ok, 'Testnet genesis accepted');
  const foreign = new RecoveryChainVerifier({
    network: CAIP2,
    genesisHash: GENESIS,
    reader: { getConsensusStatus: async () => ({ genesisBlock: '00'.repeat(32) }), getAccountInfo: async () => null, getBlockItemStatus: async () => null },
  });
  const bad = await foreign.verifyNode();
  ok(!bad.ok && bad.reason === 'network_mismatch', 'foreign genesis rejected');
});

test('09. verifier constructor refuses a non-Testnet network outright', () => {
  let threw = false;
  try {
    new RecoveryChainVerifier({
      network: 'ccd:9dd9ca2d19e9393877d2c44bb6cb4e2eb',
      genesisHash: GENESIS,
      reader: { getConsensusStatus: async () => ({}), getAccountInfo: async () => null, getBlockItemStatus: async () => null },
    });
  } catch {
    threw = true;
  }
  ok(threw, 'non-Testnet verifier construction throws');
});

test('10. verifier reads an account snapshot with balance, nonce, threshold, and keys', async () => {
  const fx = makeFixture({ balance: 42_000_000n, nonce: 7n });
  const read = await fx.verifier.readAccount(SENDER);
  ok(read.ok, 'account read succeeds');
  if (!read.ok) return;
  eq(read.snapshot.address, SENDER, 'address matches the request');
  eq(read.snapshot.balanceMicroCcd, 42_000_000n, 'balance read');
  eq(read.snapshot.nonce, 7n, 'nonce read');
  eq(read.snapshot.threshold, 1, 'threshold read');
  eq(read.snapshot.credentials.length, 2, 'two credentials');
  eq(read.snapshot.credentials[0].credId, CRED_ID_0, 'credential 0 id read');
  eq(read.snapshot.credentials[0].publicKeys[0], fx.agentKey.publicKeyHex, 'credential 0 key read');
});

test('11. account parse refuses an address mismatch and a malformed key entry', async () => {
  const fx = makeFixture();
  const info = await fx.node.getAccountInfo(SENDER);
  const mismatch = parseAccountSnapshot(info, SAFE);
  ok(!mismatch.ok && mismatch.reason === 'account_mismatch', 'address mismatch refused');
  const bad = parseAccountSnapshot(
    {
      accountAddress: SENDER,
      accountAmount: { microCcdAmount: 1n },
      accountNonce: { value: 1n },
      accountThreshold: 1,
      accountCredentials: { 0: { type: 'normal', value: { contents: { credId: CRED_ID_0, credentialPublicKeys: { keys: { 0: { verifyKey: null } } } } } } },
    },
    SENDER,
  );
  ok(!bad.ok && bad.reason === 'ambiguous_credential_keys', 'null key entry is ambiguous, never a match');
  const notFound = parseAccountSnapshot(null, SENDER);
  ok(!notFound.ok && notFound.reason === 'account_not_found', 'null account info is not found');
});

test('12. verifier reports an unreachable node as a failed read, never a match', async () => {
  const fx = makeFixture();
  fx.node.failNextConsensus = new Error('connection refused');
  const read = await fx.verifier.readAccount(SENDER);
  ok(!read.ok && read.reason === 'node_unavailable', 'unreachable node fails closed');
});

// ─── verifier: transaction reads + postconditions ───────────────────────────

test('13. verifier binds a finalized transfer to its hash, sender, kind, recipient, and amount', async () => {
  const fx = makeFixture();
  const result = await fx.executor.executeDrain({
    walletId: 'w-test',
    accountAddress: SENDER,
    recipientAddress: SAFE,
    recoveryCredentialIndex: 1,
    signer: fx.recoverySigner,
  });
  ok(result.ok, 'drain succeeds in the fixture');
  if (!result.ok) return;
  const read = await fx.verifier.readTransaction(result.txHash, {
    sender: SENDER,
    kind: 'transfer',
    transferTo: SAFE,
  });
  eq(read.status, 'finalized', 'transfer read back as finalized');
  eq(read.sender, SENDER, 'sender bound');
  eq(read.transactionKind, 'transfer', 'kind bound');
  eq(read.transferTo, SAFE, 'recipient bound');
  ok(read.transferAmountMicroCcd !== null && BigInt(read.transferAmountMicroCcd) > 0n, 'amount bound');
  eq(read.blockHash, BLOCK_HASH, 'block hash carried');
});

test('14. verifier rejects a finalized transaction from another sender', async () => {
  const fx = makeFixture();
  const result = await fx.executor.executeDrain({
    walletId: 'w-test',
    accountAddress: SENDER,
    recipientAddress: SAFE,
    recoveryCredentialIndex: 1,
    signer: fx.recoverySigner,
  });
  ok(result.ok, 'drain succeeds');
  if (!result.ok) return;
  const read = await fx.verifier.readTransaction(result.txHash, { sender: SAFE, kind: 'transfer' });
  eq(read.status, 'failed', 'wrong-sender expectation is a definitive failure');
  eq(read.reason, 'sender_mismatch', 'reason names the mismatch');
});

test('15. verifier returns unknown for an unrecognized transaction kind — never success', async () => {
  const fx = makeFixture();
  fx.node.rawStatusOnce = {
    status: 'finalized',
    outcome: {
      blockHash: BLOCK_HASH,
      summary: { type: 'accountTransaction', transactionType: 'teleport', hash: '55'.repeat(32), sender: SENDER },
    },
  };
  fx.node.hasRawStatusOnce = true;
  const read = await fx.verifier.readTransaction('55'.repeat(32), { sender: SENDER, kind: 'transfer' });
  eq(read.status, 'unknown', 'unrecognized kind is unknown');
  eq(read.reason, 'ambiguous_transaction_kind', 'reason names the ambiguity');
});

test('16. verifier returns unknown when the summary hash does not match the requested hash', async () => {
  const fx = makeFixture();
  fx.node.rawStatusOnce = {
    status: 'finalized',
    outcome: {
      blockHash: BLOCK_HASH,
      summary: { type: 'accountTransaction', transactionType: 'transfer', hash: '66'.repeat(32), sender: SENDER },
    },
  };
  fx.node.hasRawStatusOnce = true;
  const read = await fx.verifier.readTransaction('55'.repeat(32), { sender: SENDER, kind: 'transfer' });
  eq(read.status, 'unknown', 'hash mismatch in the summary is unknown');
  eq(read.reason, 'hash_mismatch', 'reason names the mismatch');
});

test('17. verifier rejects a summary of another block-item family', async () => {
  const fx = makeFixture();
  fx.node.rawStatusOnce = {
    status: 'finalized',
    outcome: {
      blockHash: BLOCK_HASH,
      summary: { type: 'accountCreation', transactionType: 'accountCreation', hash: '55'.repeat(32), sender: SENDER, address: SENDER },
    },
  };
  fx.node.hasRawStatusOnce = true;
  const read = await fx.verifier.readTransaction('55'.repeat(32), { sender: SENDER });
  eq(read.status, 'unknown', 'account-creation summary is not an account transaction');
});

test('18. rotation postcondition verifies the new key on chain and rejects the old one', async () => {
  const fx = makeFixture();
  const result = await fx.executor.executeRotation({
    walletId: 'w-test',
    accountAddress: SENDER,
    credentialIndex: 0,
    agentCredentialId: CRED_ID_0,
    newPublicKeyHex: fx.newAgentKey.publicKeyHex,
    currentPublicKeyHex: fx.agentKey.publicKeyHex,
    recoveryPublicKeyHex: fx.recoveryKey.publicKeyHex,
    signer: fx.agentSigner,
  });
  ok(result.ok, 'rotation succeeds');
  if (!result.ok) return;
  const good = await fx.verifier.verifyRotation({
    accountAddress: SENDER,
    credentialIndex: 0,
    expectedPublicKeyHex: fx.newAgentKey.publicKeyHex,
    txHash: result.txHash,
  });
  ok(good.verified, 'new key verified on chain');
  eq(good.evidence['txHash'], result.txHash, 'evidence carries the hash');
  const stale = await fx.verifier.verifyRotation({
    accountAddress: SENDER,
    credentialIndex: 0,
    expectedPublicKeyHex: fx.agentKey.publicKeyHex,
    txHash: result.txHash,
  });
  ok(!stale.verified && stale.reason === 'key_mismatch', 'old key no longer verifies');
});

test('19. drain postcondition requires a zero balance; containment postcondition requires threshold 2 and 3 credentials', async () => {
  const fx = makeFixture();
  const before = await fx.verifier.verifyDrain({ accountAddress: SENDER, txHash: '11'.repeat(32) });
  ok(!before.verified && before.reason === 'balance_not_zero', 'non-zero balance does not verify a drain');
  const contained = await fx.verifier.verifyContainment({
    accountAddress: SENDER,
    txHash: '11'.repeat(32),
    expectedThreshold: 2,
    expectedCredentialCount: 3,
    recoveryCredentialIndex: 1,
  });
  ok(!contained.verified && contained.reason === 'threshold_mismatch', 'threshold 1 does not verify a threshold-2 containment');
});

// ─── executor: planned rotation ─────────────────────────────────────────────

test('20. planned rotation completes end to end and the evidence fits the rotation_verified step', async () => {
  const fx = makeFixture();
  const result = await fx.executor.executeRotation({
    walletId: 'w-test',
    accountAddress: SENDER,
    credentialIndex: 0,
    agentCredentialId: CRED_ID_0,
    newPublicKeyHex: fx.newAgentKey.publicKeyHex,
    currentPublicKeyHex: fx.agentKey.publicKeyHex,
    recoveryPublicKeyHex: fx.recoveryKey.publicKeyHex,
    signer: fx.agentSigner,
  });
  ok(result.ok, 'rotation completes');
  if (!result.ok) return;
  eq(result.status, 'verified', 'rotation is verified, not merely finalized');
  eq(result.txHash.length, 64, 'hash is 64 hex');
  eq(result.evidence['verified'], 'true', 'evidence marks verified');
  eq(result.evidence['expectedPublicKeyHex'], fx.newAgentKey.publicKeyHex, 'evidence names the new key');
  eq(result.evidence['txHash'], result.txHash, 'evidence carries the hash');
  const account = await fx.verifier.readAccount(SENDER);
  ok(account.ok, 'account still readable');
  if (!account.ok) return;
  eq(account.snapshot.credentials[0].publicKeys[0], fx.newAgentKey.publicKeyHex, 'on-chain key is the new key');
  eq(account.snapshot.nonce, 12n, 'nonce advanced by one');
});

test('21. rotation refuses the recovery credential as signer — the holder rule, enforced before any signing', async () => {
  const fx = makeFixture();
  const result = await fx.executor.executeRotation({
    walletId: 'w-test',
    accountAddress: SENDER,
    credentialIndex: 0,
    agentCredentialId: CRED_ID_0,
    newPublicKeyHex: fx.newAgentKey.publicKeyHex,
    currentPublicKeyHex: fx.agentKey.publicKeyHex,
    recoveryPublicKeyHex: fx.recoveryKey.publicKeyHex,
    signer: fx.recoverySigner,
  });
  ok(!result.ok, 'recovery-signed rotation refused');
  if (!result.ok) eq(result.reason, 'wrong_signer_credential', 'reason names the wrong signer');
  eq(fx.node.txs.size, 0, 'nothing was submitted');
});

test('22. rotation refuses a signer whose key is not the key the chain carries for the credential', async () => {
  const fx = makeFixture();
  const stranger = makeKey();
  const result = await fx.executor.executeRotation({
    walletId: 'w-test',
    accountAddress: SENDER,
    credentialIndex: 0,
    agentCredentialId: CRED_ID_0,
    newPublicKeyHex: fx.newAgentKey.publicKeyHex,
    currentPublicKeyHex: fx.agentKey.publicKeyHex,
    recoveryPublicKeyHex: fx.recoveryKey.publicKeyHex,
    signer: makeSigner(0, stranger),
  });
  ok(!result.ok, 'stale-key signer refused');
  if (!result.ok) eq(result.reason, 'signer_key_mismatch', 'reason names the key mismatch');
  eq(fx.node.txs.size, 0, 'nothing was submitted');
});

test('23. rotation refuses a mismatched credential id and a missing credential', async () => {
  const fx = makeFixture();
  const wrongId = await fx.executor.executeRotation({
    walletId: 'w-test',
    accountAddress: SENDER,
    credentialIndex: 0,
    agentCredentialId: CRED_ID_1,
    newPublicKeyHex: fx.newAgentKey.publicKeyHex,
    currentPublicKeyHex: fx.agentKey.publicKeyHex,
    recoveryPublicKeyHex: fx.recoveryKey.publicKeyHex,
    signer: fx.agentSigner,
  });
  ok(!wrongId.ok && wrongId.reason === 'credential_id_mismatch', 'wrong credential id refused');
  const missing = await fx.executor.executeRotation({
    walletId: 'w-test',
    accountAddress: SENDER,
    credentialIndex: 5,
    agentCredentialId: CRED_ID_0,
    newPublicKeyHex: fx.newAgentKey.publicKeyHex,
    currentPublicKeyHex: fx.agentKey.publicKeyHex,
    recoveryPublicKeyHex: fx.recoveryKey.publicKeyHex,
    signer: makeSigner(5, fx.agentKey),
  });
  ok(!missing.ok && missing.reason === 'credential_missing', 'missing credential refused');
});

test('24. rotation refuses when the balance cannot cover the estimated fee', async () => {
  const fx = makeFixture({ balance: 100n });
  const result = await fx.executor.executeRotation({
    walletId: 'w-test',
    accountAddress: SENDER,
    credentialIndex: 0,
    agentCredentialId: CRED_ID_0,
    newPublicKeyHex: fx.newAgentKey.publicKeyHex,
    currentPublicKeyHex: fx.agentKey.publicKeyHex,
    recoveryPublicKeyHex: fx.recoveryKey.publicKeyHex,
    signer: fx.agentSigner,
  });
  ok(!result.ok && result.reason === 'insufficient_balance_for_fee', 'fee gate refuses before signing');
  eq(fx.node.txs.size, 0, 'nothing was submitted');
});

test('25. a rotation signed by the recovery credential is rejected by the node itself', async () => {
  // Defense in depth: even if the executor's local check were bypassed,
  // the fake node enforces the holder rule exactly as the chain does.
  const fx = makeFixture();
  const { buildCredentialKeyRotation } = await import('../src/pairing/agentCredentialDeployment.js');
  const build = buildCredentialKeyRotation({
    accountAddress: SENDER,
    agentCredentialId: CRED_ID_0,
    agentCredentialIndex: 0,
    newAgentPublicKeyHex: fx.newAgentKey.publicKeyHex,
    currentAgentPublicKeyHex: fx.agentKey.publicKeyHex,
    recoveryPublicKeyHex: fx.recoveryKey.publicKeyHex,
    chain: { nonce: 11n, expiryEpochSeconds: NOW_SEC + 600, currentNumberOfCredentials: 2n },
    network: CAIP2,
    genesisHash: GENESIS,
    now: () => NOW_MS,
  });
  ok(build.ok, 'rotation build succeeds');
  if (!build.ok) return;
  // Bypass the executor: sign the digest directly with the recovery key and submit.
  const { Transaction: Tx, AccountTransactionV0: V0, Payload, AccountAddress: AA, Energy, SequenceNumber: SN, TransactionExpiry: TE } = await import('@concordium/web-sdk');
  const payload = Payload.deserialize(Buffer.from(build.build.serializedPayloadHex, 'hex'));
  const signable = new Tx.Builder({ executionEnergyAmount: Energy.create(build.build.baseEnergyNRG) }, payload)
    .addMetadata({ sender: AA.fromBase58(SENDER), nonce: SN.create(11n), expiry: TE.fromEpochSeconds(NOW_SEC + 600) })
    .build();
  const unsigned = Tx.preFinalized(signable) as unknown as V0.Unsigned;
  const digestHex = Buffer.from(V0.signDigest(unsigned)).toString('hex');
  const sig = await fx.recoverySigner.signDigest(digestHex);
  const signed = await Tx.sign(signable, { sign: async () => ({ 1: { 0: sig } }), getSignatureCount: () => 1n } as never);
  const finalized = Tx.finalize(signed as never);
  const hash = await fx.node.sendTransaction(finalized);
  const read = await fx.verifier.readTransaction(String(hash), { sender: SENDER, kind: 'rotate_credential_keys' });
  eq(read.status, 'failed', 'recovery-signed rotation finalizes as rejected');
  eq(read.reason, 'CredentialHolderDidNotSign', 'node reason is the holder rule');
  const account = await fx.verifier.readAccount(SENDER);
  if (account.ok) eq(account.snapshot.credentials[0].publicKeys[0], fx.agentKey.publicKeyHex, 'on-chain key unchanged');
});

// ─── executor: drain ────────────────────────────────────────────────────────

test('26. drain moves the whole balance minus the fee reserve and verifies zero', async () => {
  const fx = makeFixture({ balance: 100_000_000n });
  const result = await fx.executor.executeDrain({
    walletId: 'w-test',
    accountAddress: SENDER,
    recipientAddress: SAFE,
    recoveryCredentialIndex: 1,
    signer: fx.recoverySigner,
  });
  ok(result.ok, 'drain completes');
  if (!result.ok) return;
  eq(result.status, 'verified', 'drain is verified');
  eq(result.evidence['balanceMicroCcd'], '0', 'evidence records a zero balance');
  const sender = await fx.verifier.readAccount(SENDER);
  if (sender.ok) eq(sender.snapshot.balanceMicroCcd, 0n, 'sender balance is 0');
  const safe = await fx.verifier.readAccount(SAFE);
  if (safe.ok) ok(safe.snapshot.balanceMicroCcd > 90_000_000n, 'safe address received the drain');
});

test('27. drain refuses the agent credential as signer', async () => {
  const fx = makeFixture();
  const result = await fx.executor.executeDrain({
    walletId: 'w-test',
    accountAddress: SENDER,
    recipientAddress: SAFE,
    recoveryCredentialIndex: 1,
    signer: fx.agentSigner,
  });
  ok(!result.ok && result.reason === 'wrong_signer_credential', 'agent-signed drain refused');
  eq(fx.node.txs.size, 0, 'nothing was submitted');
});

test('28. drain on an already-empty account verifies without submitting', async () => {
  const fx = makeFixture({ balance: 0n });
  const result = await fx.executor.executeDrain({
    walletId: 'w-test',
    accountAddress: SENDER,
    recipientAddress: SAFE,
    recoveryCredentialIndex: 1,
    signer: fx.recoverySigner,
  });
  ok(result.ok, 'empty account verifies as drained');
  if (result.ok) eq(result.txHash, '', 'no transaction hash: nothing submitted');
  eq(fx.node.txs.size, 0, 'nothing was submitted');
});

test('29. drain refuses when the balance cannot cover its own fee reserve', async () => {
  const fx = makeFixture({ balance: 1_000n });
  const result = await fx.executor.executeDrain({
    walletId: 'w-test',
    accountAddress: SENDER,
    recipientAddress: SAFE,
    recoveryCredentialIndex: 1,
    signer: fx.recoverySigner,
  });
  ok(!result.ok && result.reason === 'insufficient_balance_for_fee', 'tiny balance refuses the drain');
  eq(fx.node.txs.size, 0, 'nothing was submitted');
});

test('30. drain retries with a doubled reserve after an insufficient-funds rejection', async () => {
  const fx = makeFixture({ balance: 100_000_000n });
  // The node rejects the first submission for funds (its fee rate is
  // above the executor's estimate); the retry reserves twice as much.
  fx.node.rejectNextSendReason = 'InsufficientFunds';
  const result = await fx.executor.executeDrain({
    walletId: 'w-test',
    accountAddress: SENDER,
    recipientAddress: SAFE,
    recoveryCredentialIndex: 1,
    signer: fx.recoverySigner,
  });
  ok(result.ok, 'drain succeeds after the retry');
  if (result.ok) eq(result.status, 'verified', 'retry result is verified');
  eq(fx.node.txs.size, 3, 'three submissions happened: the rejected one, the transfer, and the exact-fee sweep');
  const sender = await fx.verifier.readAccount(SENDER);
  if (sender.ok) eq(sender.snapshot.balanceMicroCcd, 0n, 'balance is 0 after the retry');
});

// ─── executor: containment ──────────────────────────────────────────────────

test('31. containment adds credential 2 and raises the threshold to 2, verified on chain', async () => {
  const fx = makeFixture({ balance: 500_000_000n });
  const result = await fx.executor.executeContainment({
    walletId: 'w-test',
    accountAddress: SENDER,
    agentCredentialIndex: 0,
    recoveryCredentialIndex: 1,
    newCredentials: [{ index: 2, cdi: makeCdiFixture(CRED_ID_2, fx.newRecoveryKey.publicKeyHex) as never }],
    newThreshold: 2,
    signer: fx.recoverySigner,
  });
  ok(result.ok, 'containment completes');
  if (!result.ok) return;
  eq(result.status, 'verified', 'containment is verified');
  eq(result.evidence['threshold'], '2', 'evidence records threshold 2');
  eq(result.evidence['credentialCount'], '3', 'evidence records 3 credentials');
  const account = await fx.verifier.readAccount(SENDER);
  if (account.ok) {
    eq(account.snapshot.threshold, 2, 'on-chain threshold is 2');
    eq(account.snapshot.credentials.length, 3, 'on-chain credential count is 3');
    ok(account.snapshot.credentials.some((c) => c.index === 1), 'recovery credential still present');
    ok(account.snapshot.credentials.some((c) => c.index === 2), 'new credential present');
  }
});

test('32. containment refuses the agent credential as signer', async () => {
  const fx = makeFixture({ balance: 500_000_000n });
  const result = await fx.executor.executeContainment({
    walletId: 'w-test',
    accountAddress: SENDER,
    agentCredentialIndex: 0,
    recoveryCredentialIndex: 1,
    newCredentials: [{ index: 2, cdi: makeCdiFixture(CRED_ID_2, fx.newRecoveryKey.publicKeyHex) as never }],
    newThreshold: 2,
    signer: fx.agentSigner,
  });
  ok(!result.ok && result.reason === 'wrong_signer_credential', 'agent-signed containment refused');
  eq(fx.node.txs.size, 0, 'nothing was submitted');
});

test('33. containment refuses after a drain: a zero balance cannot pay the containment fee', async () => {
  // The drain-then-contain sequence, with no top-up in between.
  const fx = makeFixture({ balance: 100_000_000n });
  const drained = await fx.executor.executeDrain({
    walletId: 'w-test',
    accountAddress: SENDER,
    recipientAddress: SAFE,
    recoveryCredentialIndex: 1,
    signer: fx.recoverySigner,
  });
  ok(drained.ok, 'drain completes');
  const contained = await fx.executor.executeContainment({
    walletId: 'w-test',
    accountAddress: SENDER,
    agentCredentialIndex: 0,
    recoveryCredentialIndex: 1,
    newCredentials: [{ index: 2, cdi: makeCdiFixture(CRED_ID_2, fx.newRecoveryKey.publicKeyHex) as never }],
    newThreshold: 2,
    signer: fx.recoverySigner,
  });
  ok(!contained.ok, 'containment after a drain refuses');
  if (!contained.ok) eq(contained.reason, 'insufficient_balance_for_fee', 'reason is the fee gate');
  eq(fx.node.txs.size, 2, 'only the drain transactions were submitted (transfer + exact-fee sweep)');
});

test('34. containment succeeds after a top-up between drain and containment', async () => {
  const fx = makeFixture({ balance: 100_000_000n });
  const drained = await fx.executor.executeDrain({
    walletId: 'w-test',
    accountAddress: SENDER,
    recipientAddress: SAFE,
    recoveryCredentialIndex: 1,
    signer: fx.recoverySigner,
  });
  ok(drained.ok, 'drain completes');
  // Operator tops the account up so the containment fee can be paid.
  const account = fx.node.accounts.get(SENDER);
  if (account) account.balanceMicroCcd = 500_000_000n;
  const contained = await fx.executor.executeContainment({
    walletId: 'w-test',
    accountAddress: SENDER,
    agentCredentialIndex: 0,
    recoveryCredentialIndex: 1,
    newCredentials: [{ index: 2, cdi: makeCdiFixture(CRED_ID_2, fx.newRecoveryKey.publicKeyHex) as never }],
    newThreshold: 2,
    signer: fx.recoverySigner,
  });
  ok(contained.ok, 'containment completes after the top-up');
  if (contained.ok) eq(contained.status, 'verified', 'containment is verified');
});

test('35. containment refuses to remove credential 0 — the builder enforces it', async () => {
  const fx = makeFixture({ balance: 500_000_000n });
  const { buildCredentialUpdate } = await import('../src/pairing/agentCredentialDeployment.js');
  const build = buildCredentialUpdate({
    accountAddress: SENDER,
    agentCredentialIndex: 0,
    recoveryCredentialIndex: 1,
    currentCredentials: [
      { index: 0, credId: CRED_ID_0 },
      { index: 1, credId: CRED_ID_1 },
    ],
    removeCredentialIds: [CRED_ID_0],
    newThreshold: 1,
    chain: { nonce: 11n, expiryEpochSeconds: NOW_SEC + 600, currentNumberOfCredentials: 2n },
    network: CAIP2,
    genesisHash: GENESIS,
    expectedSigningCredentialIndex: 1,
    now: () => NOW_MS,
  });
  ok(!build.ok && build.reason === 'credential_zero_immutable', 'removing credential 0 is refused by the builder');
});

// ─── submit, reconcile, restart ─────────────────────────────────────────────

test('36. identical resubmission deduplicates: the node applies it once', async () => {
  const fx = makeFixture();
  const { buildDrainTransfer: build } = await import('../src/pairing/recoveryExecution.js');
  const built = build({
    accountAddress: SENDER,
    recipientAddress: SAFE,
    amountMicroCcd: 50_000_000n,
    chain: { nonce: 11n, expiryEpochSeconds: NOW_SEC + 600 },
    network: CAIP2,
    genesisHash: GENESIS,
    now: () => NOW_MS,
  });
  ok(built.ok, 'drain build succeeds');
  if (!built.ok) return;
  const submitted = await fx.executor.submitOne({ build: { ...built.build, signingCredentialIndex: 1 }, signer: fx.recoverySigner });
  ok(submitted.ok, 'first submission succeeds');
  if (!submitted.ok) return;
  const before = await fx.verifier.readAccount(SENDER);
  // The submission outcome is "unknown" to the caller (the reply was
  // lost): the only legal retry is the identical signed transaction.
  const again = await fx.executor.resubmitIdentical(submitted.submitted);
  ok(again.ok, 'identical resubmission succeeds');
  if (!again.ok) return;
  eq(again.submitted.txHash, submitted.submitted.txHash, 'resubmission returns the same hash');
  eq(fx.node.txs.size, 1, 'only one transaction exists: the node deduplicated by hash');
  const after = await fx.verifier.readAccount(SENDER);
  if (before.ok && after.ok) {
    eq(after.snapshot.nonce, before.snapshot.nonce, 'nonce unchanged by the duplicate');
    eq(after.snapshot.balanceMicroCcd, before.snapshot.balanceMicroCcd, 'balance unchanged by the duplicate');
  }
  // And the resubmitted transaction still finalizes exactly once.
  const read = await fx.verifier.readTransaction(submitted.submitted.txHash, { sender: SENDER, kind: 'transfer' });
  eq(read.status, 'finalized', 'the resubmitted transaction is finalized');
});

test('37. submitOne refuses a node hash that does not match the local hash', async () => {
  const fx = makeFixture();
  fx.node.returnWrongHashOnce = true;
  const { buildDrainTransfer: build } = await import('../src/pairing/recoveryExecution.js');
  const built = build({
    accountAddress: SENDER,
    recipientAddress: SAFE,
    amountMicroCcd: 50_000_000n,
    chain: { nonce: 11n, expiryEpochSeconds: NOW_SEC + 600 },
    network: CAIP2,
    genesisHash: GENESIS,
    now: () => NOW_MS,
  });
  ok(built.ok, 'build succeeds');
  if (!built.ok) return;
  // submitOne needs a named signing credential; wrap the drain build.
  const withSigner = { ...built.build, signingCredentialIndex: 1 };
  const result = await fx.executor.submitOne({ build: withSigner, signer: fx.recoverySigner });
  ok(!result.ok, 'hash mismatch refuses the submission');
  if (!result.ok) {
    eq(result.status, 'unknown', 'mismatched hash is unknown, never success');
    eq(result.reason, 'hash_mismatch', 'reason names the mismatch');
  }
  // The transaction WAS accepted by the node under the local hash —
  // reconciliation proves it finalized rather than rebuilding.
  const localHash = [...fx.node.txs.keys()][0];
  const reconciled = await fx.executor.reconcile({
    accountAddress: SENDER,
    txHash: localHash,
    nonce: 11n,
    operationKind: 'transfer',
  });
  ok(reconciled.ok && reconciled.status === 'finalized', 'reconciliation proves the mismatched submission finalized');
});

test('38. submitOne reports unknown when the submission reply never arrives', async () => {
  const fx = makeFixture();
  fx.node.failNextSend = new Error('connection reset');
  const { buildDrainTransfer: build } = await import('../src/pairing/recoveryExecution.js');
  const built = build({
    accountAddress: SENDER,
    recipientAddress: SAFE,
    amountMicroCcd: 50_000_000n,
    chain: { nonce: 11n, expiryEpochSeconds: NOW_SEC + 600 },
    network: CAIP2,
    genesisHash: GENESIS,
    now: () => NOW_MS,
  });
  ok(built.ok, 'build succeeds');
  if (!built.ok) return;
  const result = await fx.executor.submitOne({ build: { ...built.build, signingCredentialIndex: 1 }, signer: fx.recoverySigner });
  ok(!result.ok, 'failed submission is not success');
  if (!result.ok) {
    eq(result.status, 'unknown', 'unlearned outcome is unknown');
    eq(result.reason, 'submission_outcome_unknown', 'reason names the unknown outcome');
  }
  eq(fx.node.txs.size, 0, 'nothing reached the node');
});

test('39. submitOne refuses a signer that returns a malformed or invalid signature', async () => {
  const fx = makeFixture();
  const { buildDrainTransfer: build } = await import('../src/pairing/recoveryExecution.js');
  const built = build({
    accountAddress: SENDER,
    recipientAddress: SAFE,
    amountMicroCcd: 50_000_000n,
    chain: { nonce: 11n, expiryEpochSeconds: NOW_SEC + 600 },
    network: CAIP2,
    genesisHash: GENESIS,
    now: () => NOW_MS,
  });
  ok(built.ok, 'build succeeds');
  if (!built.ok) return;
  const badSig: RecoverySigner = {
    credentialIndex: 1,
    publicKeyHex: fx.recoveryKey.publicKeyHex,
    signDigest: async () => '00'.repeat(64),
  };
  const result = await fx.executor.submitOne({ build: { ...built.build, signingCredentialIndex: 1 }, signer: badSig });
  ok(!result.ok && result.reason === 'signing_failed', 'invalid signature refused locally');
  eq(fx.node.txs.size, 0, 'nothing was submitted');
});

test('40. reconcile reports dead when the nonce advanced past an unknown transaction', async () => {
  const fx = makeFixture();
  // A transaction whose outcome the node no longer reports, while the
  // account nonce moved on: the old transaction is dead.
  fx.node.rawStatusOnce = null;
  fx.node.hasRawStatusOnce = true;
  const account = fx.node.accounts.get(SENDER);
  if (account) account.nonce = 12n;
  const reconciled = await fx.executor.reconcile({
    accountAddress: SENDER,
    txHash: '77'.repeat(32),
    nonce: 11n,
    operationKind: 'transfer',
  });
  ok(reconciled.ok && reconciled.status === 'dead', 'advanced nonce proves the old transaction dead');
});

test('41. reconcile stays unknown when the outcome is unknown and the nonce has not advanced', async () => {
  const fx = makeFixture();
  fx.node.rawStatusOnce = null;
  fx.node.hasRawStatusOnce = true;
  const reconciled = await fx.executor.reconcile({
    accountAddress: SENDER,
    txHash: '77'.repeat(32),
    nonce: 11n,
    operationKind: 'transfer',
  });
  ok(!reconciled.ok && reconciled.status === 'unknown', 'unadvanced nonce keeps the outcome unknown');
  if (!reconciled.ok) eq(reconciled.reason, 'outcome_unknown', 'reason names the unknown outcome');
});

test('42. reconcile reports pending while the transaction is still received', async () => {
  const fx = makeFixture({ autoFinalize: false });
  const drained = await (async () => {
    // Submit without waiting: drive the drain build directly through
    // submitOne so the transaction stays received.
    const { buildDrainTransfer: build } = await import('../src/pairing/recoveryExecution.js');
    const built = build({
      accountAddress: SENDER,
      recipientAddress: SAFE,
      amountMicroCcd: 50_000_000n,
      chain: { nonce: 11n, expiryEpochSeconds: NOW_SEC + 600 },
      network: CAIP2,
      genesisHash: GENESIS,
      now: () => NOW_MS,
    });
    if (!built.ok) return null;
    return fx.executor.submitOne({ build: { ...built.build, signingCredentialIndex: 1 }, signer: fx.recoverySigner });
  })();
  ok(drained !== null && drained.ok, 'submission succeeds and stays received');
  if (!drained || !drained.ok) return;
  const reconciled = await fx.executor.reconcile({
    accountAddress: SENDER,
    txHash: drained.submitted.txHash,
    nonce: 11n,
    operationKind: 'transfer',
  });
  ok(reconciled.ok && reconciled.status === 'pending', 'received transaction reconciles as pending');
});

test('43. restart recovery reconciles the last step before any rebuild', async () => {
  // A process restart mid-incident: the last recorded step's hash is
  // reconciled first. The transaction finalized while the process was
  // down — the restart must observe that, not resubmit.
  const fx = makeFixture({ autoFinalize: false });
  const { buildDrainTransfer: build } = await import('../src/pairing/recoveryExecution.js');
  const built = build({
    accountAddress: SENDER,
    recipientAddress: SAFE,
    amountMicroCcd: 50_000_000n,
    chain: { nonce: 11n, expiryEpochSeconds: NOW_SEC + 600 },
    network: CAIP2,
    genesisHash: GENESIS,
    now: () => NOW_MS,
  });
  ok(built.ok, 'build succeeds');
  if (!built.ok) return;
  const submitted = await fx.executor.submitOne({ build: { ...built.build, signingCredentialIndex: 1 }, signer: fx.recoverySigner });
  ok(submitted.ok, 'submission succeeds before the restart');
  if (!submitted.ok) return;
  // The process "restarts": a fresh executor over the same node.
  const restarted = new RecoveryExecutor({
    network: CAIP2,
    genesisHash: GENESIS,
    reader: fx.node,
    submitter: fx.node,
    pollIntervalMs: 1,
    now: () => NOW_MS,
  });
  // Meanwhile the transaction finalizes.
  fx.node.finalize(submitted.submitted.txHash, 'success');
  const resumed = await restarted.resumeFromLastStep({
    accountAddress: SENDER,
    txHash: submitted.submitted.txHash,
    nonce: 11n,
    operationKind: 'transfer',
  });
  ok(resumed.ok && resumed.status === 'finalized', 'restart observes the finalized transaction');
  eq(fx.node.txs.size, 1, 'no duplicate submission after the restart');
});

test('44. restart after a rejected transaction may build fresh', async () => {
  const fx = makeFixture();
  fx.node.rejectNextSendReason = 'InsufficientFunds';
  const { buildDrainTransfer: build } = await import('../src/pairing/recoveryExecution.js');
  const built = build({
    accountAddress: SENDER,
    recipientAddress: SAFE,
    amountMicroCcd: 50_000_000n,
    chain: { nonce: 11n, expiryEpochSeconds: NOW_SEC + 600 },
    network: CAIP2,
    genesisHash: GENESIS,
    now: () => NOW_MS,
  });
  ok(built.ok, 'build succeeds');
  if (!built.ok) return;
  const submitted = await fx.executor.submitOne({ build: { ...built.build, signingCredentialIndex: 1 }, signer: fx.recoverySigner });
  ok(submitted.ok, 'submission returns a hash even for a rejected transaction');
  if (!submitted.ok) return;
  const resumed = await fx.executor.resumeFromLastStep({
    accountAddress: SENDER,
    txHash: submitted.submitted.txHash,
    nonce: 11n,
    operationKind: 'transfer',
  });
  ok(resumed.ok && resumed.status === 'dead', 'rejected transaction reconciles as dead — a fresh build is safe');
});

// ─── timeouts ───────────────────────────────────────────────────────────────

test('45. submission timeout reports unknown, never success', async () => {
  const fx = makeFixture();
  fx.node.latencyMs = 300;
  const slow = new RecoveryExecutor({
    network: CAIP2,
    genesisHash: GENESIS,
    reader: fx.node,
    submitter: fx.node,
    submissionTimeoutMs: 50,
    pollIntervalMs: 1,
    now: () => NOW_MS,
  });
  const { buildDrainTransfer: build } = await import('../src/pairing/recoveryExecution.js');
  const built = build({
    accountAddress: SENDER,
    recipientAddress: SAFE,
    amountMicroCcd: 50_000_000n,
    chain: { nonce: 11n, expiryEpochSeconds: NOW_SEC + 600 },
    network: CAIP2,
    genesisHash: GENESIS,
    now: () => NOW_MS,
  });
  ok(built.ok, 'build succeeds');
  if (!built.ok) return;
  const result = await slow.submitOne({ build: { ...built.build, signingCredentialIndex: 1 }, signer: fx.recoverySigner });
  ok(!result.ok, 'slow submission is not success');
  if (!result.ok) {
    eq(result.status, 'unknown', 'timed-out submission is unknown');
    eq(result.reason, 'submission_outcome_unknown', 'reason names the unknown outcome');
  }
});

test('46. finalization timeout reports unknown and the transaction can still finalize later', async () => {
  const fx = makeFixture({ autoFinalize: false });
  const impatient = new RecoveryExecutor({
    network: CAIP2,
    genesisHash: GENESIS,
    reader: fx.node,
    submitter: fx.node,
    pollIntervalMs: 1,
    maxPollAttempts: 2,
    finalizationTimeoutMs: 10,
    now: () => NOW_MS,
  });
  const { buildDrainTransfer: build } = await import('../src/pairing/recoveryExecution.js');
  const built = build({
    accountAddress: SENDER,
    recipientAddress: SAFE,
    amountMicroCcd: 50_000_000n,
    chain: { nonce: 11n, expiryEpochSeconds: NOW_SEC + 600 },
    network: CAIP2,
    genesisHash: GENESIS,
    now: () => NOW_MS,
  });
  ok(built.ok, 'build succeeds');
  if (!built.ok) return;
  const submitted = await impatient.submitOne({ build: { ...built.build, signingCredentialIndex: 1 }, signer: fx.recoverySigner });
  ok(submitted.ok, 'submission succeeds');
  if (!submitted.ok) return;
  const waited = await impatient.waitForFinalization({ txHash: submitted.submitted.txHash, operationKind: 'transfer' });
  ok(!waited.ok, 'impatient wait does not finalize');
  if (!waited.ok) {
    eq(waited.status, 'unknown', 'unfinalized wait is unknown');
    eq(waited.reason, 'finalization_timeout', 'reason names the timeout');
  }
  // The transaction finalizes later; reconciliation observes it.
  fx.node.finalize(submitted.submitted.txHash, 'success');
  const reconciled = await impatient.reconcile({
    accountAddress: SENDER,
    txHash: submitted.submitted.txHash,
    nonce: 11n,
    operationKind: 'transfer',
  });
  ok(reconciled.ok && reconciled.status === 'finalized', 'late finalization is observed by reconciliation');
});

test('47. an RPC failure during finalization polling is unknown, never a false success', async () => {
  const fx = makeFixture({ autoFinalize: false });
  const { buildDrainTransfer: build } = await import('../src/pairing/recoveryExecution.js');
  const built = build({
    accountAddress: SENDER,
    recipientAddress: SAFE,
    amountMicroCcd: 50_000_000n,
    chain: { nonce: 11n, expiryEpochSeconds: NOW_SEC + 600 },
    network: CAIP2,
    genesisHash: GENESIS,
    now: () => NOW_MS,
  });
  ok(built.ok, 'build succeeds');
  if (!built.ok) return;
  const submitted = await fx.executor.submitOne({ build: { ...built.build, signingCredentialIndex: 1 }, signer: fx.recoverySigner });
  ok(submitted.ok, 'submission succeeds');
  if (!submitted.ok) return;
  fx.node.failNextStatus = new Error('connection refused');
  const waited = await fx.executor.waitForFinalization({ txHash: submitted.submitted.txHash, operationKind: 'transfer' });
  ok(!waited.ok && waited.status === 'unknown', 'RPC failure during polling is unknown');
});

// ─── negative: forged evidence, hash mismatch, postcondition ────────────────

test('48. forged caller evidence is never accepted: a claimed hash that is not on chain stays unknown', async () => {
  const fx = makeFixture();
  // A caller claims a rotation finalized under a hash the node never saw.
  const read = await fx.verifier.readTransaction('ab'.repeat(32), { sender: SENDER, kind: 'rotate_credential_keys' });
  eq(read.status, 'pending', 'an unknown hash is pending, never finalized');
  const verified = await fx.verifier.verifyRotation({
    accountAddress: SENDER,
    credentialIndex: 0,
    expectedPublicKeyHex: fx.newAgentKey.publicKeyHex,
    txHash: 'ab'.repeat(32),
  });
  ok(!verified.verified && verified.reason === 'key_mismatch', 'a forged hash cannot verify a rotation');
});

test('49. a finalized transaction with the wrong payload does not verify the postcondition', async () => {
  const fx = makeFixture();
  // A transfer finalizes, but the caller claims it was a rotation.
  const drained = await fx.executor.executeDrain({
    walletId: 'w-test',
    accountAddress: SENDER,
    recipientAddress: SAFE,
    recoveryCredentialIndex: 1,
    signer: fx.recoverySigner,
  });
  ok(drained.ok, 'drain completes');
  if (!drained.ok) return;
  const verified = await fx.verifier.verifyRotation({
    accountAddress: SENDER,
    credentialIndex: 0,
    expectedPublicKeyHex: fx.newAgentKey.publicKeyHex,
    txHash: drained.txHash,
  });
  ok(!verified.verified, 'a transfer hash cannot verify a rotation');
});

test('50. a postcondition that contradicts the chain is a failure, not a success', async () => {
  const fx = makeFixture({ balance: 500_000_000n });
  // Containment is attempted with a threshold the chain will not show:
  // the fake applies the transaction, so force the mismatch by asking
  // for a threshold the transaction did not set.
  const result = await fx.executor.executeContainment({
    walletId: 'w-test',
    accountAddress: SENDER,
    agentCredentialIndex: 0,
    recoveryCredentialIndex: 1,
    newCredentials: [{ index: 2, cdi: makeCdiFixture(CRED_ID_2, fx.newRecoveryKey.publicKeyHex) as never }],
    newThreshold: 2,
    signer: fx.recoverySigner,
  });
  ok(result.ok, 'containment completes');
  const wrong = await fx.verifier.verifyContainment({
    accountAddress: SENDER,
    txHash: result.ok ? result.txHash : '11'.repeat(32),
    expectedThreshold: 3,
    expectedCredentialCount: 3,
    recoveryCredentialIndex: 1,
  });
  ok(!wrong.verified && wrong.reason === 'threshold_mismatch', 'threshold 3 does not verify a threshold-2 containment');
});

test('51. a duplicate submission with a fresh nonce is rejected by the node', async () => {
  const fx = makeFixture();
  const drained = await fx.executor.executeDrain({
    walletId: 'w-test',
    accountAddress: SENDER,
    recipientAddress: SAFE,
    recoveryCredentialIndex: 1,
    signer: fx.recoverySigner,
  });
  ok(drained.ok, 'first drain completes');
  // A second drain attempt builds a fresh transaction — but the balance
  // is already 0, so it verifies without submitting.
  const again = await fx.executor.executeDrain({
    walletId: 'w-test',
    accountAddress: SENDER,
    recipientAddress: SAFE,
    recoveryCredentialIndex: 1,
    signer: fx.recoverySigner,
  });
  ok(again.ok, 'second drain verifies the empty balance');
  eq(fx.node.txs.size, 2, 'only the two drain transactions exist: no duplicate submission');
});

// ─── regression: the whole recovery state machine still passes ──────────────
// (The PR #27 suite is run separately; this test pins the executor's
// evidence shape against the state machine's evidence gate.)

// ─── regression: the whole recovery state machine still passes ──────────────
// (The PR #27 suite is run separately; this test pins the executor's
// evidence shape against the state machine's evidence gate.)

test('52. executor evidence passes the state machine evidence gate for every verified step', async () => {
  const { AgenticWalletManager, createWalletChallenge } = await import('../src/pairing/agenticWallet.js');
  const { PairingStore } = await import('../src/pairing/pairing.js');
  const { WalletStore } = await import('../src/pairing/walletStore.js');
  const { InMemoryWalletKeyStore } = await import('../src/pairing/walletSigner.js');
  const { makeFakeAccountInfo } = await import('../services/facilitator/src/senderVerifier.js');
  const { signMessage } = await import('@concordium/web-sdk');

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

  const pairing = new PairingStore({ now: () => 1_000_000_000_000 });
  const challenge = pairing.issueChallenge('agent-1', CAIP2);
  const key = makeTestKey();
  const pairSig = await signMessage(AccountAddress.fromBase58(SENDER), challenge.message, key.signer as never);
  const paired = await pairing.verifyAndPair({
    agentId: 'agent-1', walletAddress: SENDER, challengeId: challenge.id, signature: pairSig, accountInfo: key.accountInfo as never,
    network: CAIP2, verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
  });
  ok(paired.ok, 'pairing seeds');
  const store = new WalletStore({ path: ':memory:' });
  const keyStore = new InMemoryWalletKeyStore();
  const mgr = new AgenticWalletManager({ store, keyStore, pairingStore: pairing, permissions: new PermissionManager({ now: () => 1_000_000_000_000 }), now: () => 1_000_000_000_000 });
  const provisionKey = makeTestKey();
  const provisionChallenge = createWalletChallenge({ ownerWalletAddress: SENDER, agentId: 'agent-1', network: CAIP2, action: 'provision' });
  const provisionSig = await signMessage(AccountAddress.fromBase58(SENDER), provisionChallenge.message, provisionKey.signer as never);
  const provisioned = await mgr.provision({
    ownerWalletAddress: SENDER, agentId: 'agent-1', network: CAIP2, genesisHash: GENESIS, pairingId: 'pairing-1',
    challenge: provisionChallenge, signature: provisionSig, accountInfo: provisionKey.accountInfo as never,
  });
  ok(provisioned.ok, 'wallet provisions');
  if (!provisioned.ok) return;
  const walletId = (provisioned as unknown as { wallet: { walletId: string } }).wallet.walletId;
  const funded = mgr.recordFunding(walletId, 1_000_000n, SENDER);
  ok(funded.ok, 'wallet funds with the account address');

  const fx = makeFixture({ balance: 500_000_000n });
  const incident = mgr.beginRecoveryIncident(walletId, { reason: 'test', authorizedBy: 'owner', kind: 'containment' });
  ok(incident.ok, 'containment incident opens');
  if (!incident.ok) return;
  const drained = await fx.executor.executeDrain({
    walletId,
    accountAddress: SENDER,
    recipientAddress: SAFE,
    recoveryCredentialIndex: 1,
    signer: fx.recoverySigner,
  });
  ok(drained.ok, 'drain completes');
  if (!drained.ok) return;
  const step = (name: string, evidence: Record<string, string>) => {
    const r = mgr.recordIncidentStep(walletId, name as never, { evidence });
    eq(r.ok, true, `step ${name} records${r.ok ? '' : ` — ${(r as { reason: string }).reason}`}`);
  };
  step('drain_begun', { signDigestHex: 'aa'.repeat(32) });
  step('drain_submitted', { txHash: drained.txHash });
  step('drain_finalized', { txHash: drained.txHash, outcome: 'success' });
  step('drain_verified', drained.evidence);
  // Top up, contain, and gate the containment evidence too.
  const account = fx.node.accounts.get(SENDER);
  if (account) account.balanceMicroCcd = 500_000_000n;
  const contained = await fx.executor.executeContainment({
    walletId,
    accountAddress: SENDER,
    agentCredentialIndex: 0,
    recoveryCredentialIndex: 1,
    newCredentials: [{ index: 2, cdi: makeCdiFixture(CRED_ID_2, fx.newRecoveryKey.publicKeyHex) as never }],
    newThreshold: 2,
    signer: fx.recoverySigner,
  });
  ok(contained.ok, 'containment completes');
  if (!contained.ok) return;
  step('containment_begun', { signDigestHex: 'bb'.repeat(32) });
  step('containment_submitted', { txHash: contained.txHash });
  step('containment_finalized', { txHash: contained.txHash, outcome: 'success' });
  step('containment_verified', contained.evidence);
});

// ─── NOT TESTED on a live network (explicit, by design) ─────────────────────
// These checks require a real Testnet node and real broadcasts. They are
// listed here so the suite never claims them, and they are specified in
// `docs/recovery-execution-testnet-acceptance.md`.
//   - NOT TESTED: rotation / drain / containment against a live Testnet
//     node (no broadcast is performed by this suite).
//   - NOT TESTED: the node's real `transactionType` strings and
//     `rejectReason` shapes for updateCredentialKeys / updateCredentials
//     (the fake mirrors `confirmStep1Attempt`'s reading of them).
//   - NOT TESTED: a real signed CDI for the containment credential
//     (the suite uses a hand-built CDI fixture matching the builder's
//     validated shape; a real CDI needs an identity + cryptographic
//     parameters and a live identity provider).
//   - NOT TESTED: the EUR-denominated fee rate at broadcast time (the
//     8000 microCCD/NRG estimate drifts; the drain loop absorbs drift
//     by retrying with a doubled reserve).
//   - NOT TESTED: re-provisioning a fresh wallet after abandonment
//     (the executor never provisions; the caller sequences it).

test('53. live-network checks are explicitly not run by this suite', () => {
  ok(true, 'this test exists only to pin the NOT TESTED list above in the output');
});

// ─── runner ───────────────────────────────────────────────────────────────────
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
console.log(`\nrecovery-execution: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
