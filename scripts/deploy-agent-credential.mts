/**
 * Deploy an on-chain credential for a provisioned agent wallet (Testnet).
 *
 * Turns a locally provisioned agent wallet (an Ed25519 signing identity,
 * `accountAddress: null`) into a real Concordium Testnet account, in two
 * steps (see `src/pairing/agentCredentialDeployment.ts`):
 *
 *   Step 1 — credential deployment: deploy credential 0 (the agent key,
 *     threshold 1) on the owner's identity at the next unused credential
 *     index. Creates the account. The agent key signs the deployment digest.
 *   Step 2 — recovery credential: deploy credential 1 (the owner-held
 *     recovery key) onto the new account via an update-credentials
 *     transaction, signed by the account (the agent key, threshold 1).
 *     The CREDENTIAL hash (`proof_acc_sk`) is signed by the RECOVERY
 *     key — the node verifies it against the new credential's public
 *     keys, so an agent-key signature is rejected as InvalidCredentials.
 *     The account must be FUNDED before step 2 (the transaction costs
 *     energy, paid by the account itself).
 *
 * DEFAULT IS DRY RUN. Without `--broadcast` the script only builds and
 * validates the deployment, prints the exact transaction values, prints
 * the exact command that would broadcast it, and exits 0. No signature
 * is created, nothing is submitted, no wallet-record state changes.
 * It DOES record a `prepared` provisioning attempt in
 * `<stateDir>/provisioning.db` (the build, the expected address, the
 * credential id) so a later run reuses the exact same build instead of
 * preparing a second one — see the provisioning state machine in
 * `src/pairing/agentProvisioning.ts`. A dry run never broadcasts.
 *
 * PROVISIONING STATE MACHINE (step 1, per wallet, in provisioning.db):
 *   not_started → prepared → submitted → confirmed (terminal)
 *                  │           │──→ failed (rejected on chain / not found)
 *                  ├─→ failed  (superseded / build refused)
 *                  └─→ unknown (submission outcome could not be determined)
 *   `payment_ready` is NOT a provisioning state: it is the readiness
 *   model's determination (account + verified recovery + signing
 *   boundary + funding), reported only when the caller supplies it.
 * The wallet record is the source of truth for the account address; the
 * provisioning attempt is the source of truth for what was built,
 * submitted, and confirmed. The address is written to the wallet record
 * ONLY after authoritative confirmation (finalized tx + the account
 * existing on chain at the expected address). A `prepared` build carries
 * an EXPECTED address, not an account; a `submitted` attempt carries a
 * tx hash whose outcome is unknown, not an account.
 *
 * `--broadcast` submits the transaction — and only after the operator
 * types the expected account address exactly at the interactive prompt
 * (stdin must be a TTY; piped approval is refused). One invocation,
 * one broadcast, one explicit confirmation. After submission the script
 * polls for finalization and only then records the address on the wallet
 * record (step 1) via `recordFunding(walletId, 0n, address)`.
 *
 * Inputs (all operator-supplied, never from chat):
 *   --wallet <walletId>            agent wallet to deploy for
 *   --identity <file>              owner's IdentityInput JSON (0o600 file)
 *   --crypto-params <file>         chain global cryptographic parameters
 *   --credential-index <n>         IDENTITY credential number (0..25):
 *                                  step 1 = the agent number (the recovery
 *                                  number is agent + 1, reserved together);
 *                                  step 2 = the recovery number (the agent
 *                                  number is CLI - 1). Index 25 is REFUSED
 *                                  for step 1 (no recovery number exists).
 *                                  The ACCOUNT credential index (0 = agent,
 *                                  1 = recovery on a fresh account) is a
 *                                  different number, derived from the
 *                                  on-chain AccountInfo, never from this flag.
 *   --recovery-key <64-hex>        owner-held recovery PUBLIC key (hex)
 *   --recovery-key-file <file>     step 2 only: 0600 PEM with the recovery
 *                                  PRIVATE key (signs the credential hash)
 *   --prebuilt-cdi <file>          step 2 only: use a pre-built unsigned CDI
 *                                  (Rust builder, address-bound) instead of
 *                                  rebuilding through the WASM V1 NoSeed path
 *   --state-dir <dir>              state directory (wallets.db + state DB)
 *   --step 1|2                     default 1
 *   --used-indexes <csv>           indexes already used on the identity
 *   --used-indexes-from-backup <file>  locally decrypt an operator mobile-wallet
 *                                  backup (0600) and derive used IDENTITY
 *                                  credential numbers from the matching
 *                                  identity's nextAccountNumber.
 *   --wallet-backup-password-file <file>  0600 file holding the backup password;
 *                                  preferred over AGENTTRUST_WALLET_BACKUP_PASSWORD
 *                                  (never in argv/chat/logs/network).
 *   --identity-from-backup <file>  local encrypted wallet backup used as the
 *                                  IdentityInput source (no identity file needed).
 *                                  Material is derived in memory, never written.
 *   --wallet-identity-name <name>  select one identity when the backup has several.
 *   --chain-params <file>          chain parameters (ordinary account-tx fee estimate only)
 *   --max-energy <n>               ordinary account-tx energy cap (step 2; default 1000000)
 *   --max-fee <n>                  ordinary account-tx fee cap (microCCD; step 2)
 *   --expiry-seconds <n>           tx expiry lead, seconds (default 3600)
 *   --node-host <host>             default grpc.testnet.concordium.com
 *   --node-port <n>                default 20000
 *   --broadcast                    submit (interactive confirmation required)
 *   --confirm-tx <hash>            step 1 only: verify finalization of an
 *                                  already-submitted deployment and record
 *                                  the address (no new broadcast)
 *   --help                         print this usage and exit 0
 *
 * Status recording (durable, in the wallet record + audit trail):
 *   - step 1 finalized → `deployment_status = step1_deployed` (with the
 *     credential index, threshold 1, and the expected recovery public
 *     key), plus the account address via `recordFunding()`.
 *   - step 2 finalized → `deployment_status = step2_deployed`, then
 *     `recovery_credential_status = installed`. An automatic on-chain
 *     verification runs immediately after: if `verifyRecoveryCredential()`
 *     confirms the recovery credential (index agent+1, expected public
 *     key, threshold 1), the status becomes `verified`. `installed`
 *     without verification is NOT payment-ready.
 *   - a deployment failure (build refusal in broadcast mode, submission
 *     error, post-finalization verification failure) records
 *     `deployment_status = failed` with the reason, and the provisioning
 *     attempt transitions to `failed` as well. A finalization
 *     timeout records NOTHING as failed — the outcome is unknown, not a
 *     failure — and for step 2 it records `recovery_credential_status =
 *     pending` instead. The provisioning attempt IS recorded as
 *     `submitted` (with the tx hash) the moment the submission returns,
 *     before waiting for finalization, so a crash or a timeout never
 *     loses the hash.
 *   - a dry run records no wallet-record change and no broadcast. It
 *     DOES record a `prepared` provisioning attempt (build + expected
 *     address), so a re-run reuses it instead of building a second one.
 *
 * Retry / partial deployment (idempotent — never double-deploys):
 *   - step 1 re-run with an account already on chain: the script checks
 *     the chain, prints the existing address, repairs the deployment
 *     record if it was never recorded, and exits 0 WITHOUT submitting.
 *     It never re-deploys an existing account.
 *   - step 1 submitted but not finalized within 120s (exit 2): the
 *     provisioning attempt is `submitted` with the tx hash. Re-run
 *     step 1 (same command, no --broadcast needed for the resolution)
 *     and the script resolves the existing submission against the chain
 *     instead of building or broadcasting again; or re-run with
 *     `--confirm-tx <hash>` to verify finalization and record the
 *     address + deployment status. No new broadcast either way. If the
 *     submission itself threw (no hash returned), the attempt is
 *     `failed` (reason `submission_failed`) and a retry prepares fresh
 *     — but check the expected account on CCDExplorer first: if the
 *     transaction reached the node despite the error, the account may
 *     already exist, and `--confirm-tx <expected-hash>` (the hash
 *     printed before the submission) resolves it.
 *   - step 1 re-run while a `prepared` attempt exists for the same
 *     invocation (same credential index, agent key, recovery key,
 *     owner, network) and the build is unexpired: the recorded build is
 *     reused exactly (same deployment, same digest, same expected
 *     address). A mismatched or expired prepared build is superseded
 *     (old attempt → `failed`, reason `prepared_superseded`) and a
 *     fresh one is prepared. A re-run while an attempt is `unknown`
 *     refuses to proceed until the operator resolves it.
 *   - step 2 re-run when the recovery credential is already installed
 *     and verified on chain: detected by an on-chain check before any
 *     confirmation, the record is repaired if needed, and the script
 *     exits 0 WITHOUT submitting. A stale record (says installed, chain
 *     says missing) proceeds with the deployment.
 *   - step 2 submitted but not finalized within 120s (exit 2): the
 *     recovery status is `pending`. Check the transaction on CCDExplorer;
 *     re-running step 2 re-checks the chain first and skips the
 *     re-submit if the credential landed.
 *   - `deployment_status = failed`: fix the cause named in the audit
 *     event, then re-run the same step. `failed` is not terminal.
 *
 * The identity file and the cryptographic-parameters file are read but
 * NEVER printed or logged (not even partially). The recovery PRIVATE key
 * IS needed for step 2 — it signs the credential hash — and is loaded
 * from a 0600 PEM file via --recovery-key-file; it is never printed,
 * logged, or written anywhere.
 *
 * Index domains (see src/pairing/agentProvisioning.ts and
 * src/pairing/provisioningRepair.ts — two different numbers, never
 * interchangeable):
 *   - IDENTITY credential number (0..25): identifies a credential
 *     derivation from an identity. Step 1 allocates a PAIR (agent N,
 *     recovery N+1) together; one identity supports at most 13
 *     fully-provisioned agents (26 / 2). Index 25 has no recovery
 *     number and can never become payment-ready — step 1 refuses it.
 *   - ACCOUNT credential index (per account): 0 = the agent credential
 *     (the account's initial credential, never removable), 1 = the
 *     recovery credential on a fresh account. Step 2 derives it from
 *     the on-chain AccountInfo (max(existing indexes)+1), never from
 *     the identity number — the earlier build wrote the identity
 *     number as the account index, placing later agents' recovery
 *     credentials at gapped account indexes. A recovery credential
 *     found on chain at a non-canonical index is recorded as installed
 *     (not verified) and never duplicated.
 *   - The wallet record's `credentialIndex` is the AGENT identity
 *     number. Step 2 records the agent number there — recording the
 *     recovery number there (the earlier bug) made the wallet look
 *     like identity 25 and blocked payment-readiness forever.
 *   - Repair: when no confirmed provisioning attempt exists,
 *     `agentCredentialId` is recovered from the chain — the `regId`
 *     at account index 0, with a sha256 self-check against the
 *     account address — by `reconcileAndRepairCredentialIds` (below),
 *     which applies the repair ONLY when the reconciliation reports
 *     no inconsistencies.
 *
 * Testnet only. No mainnet, no other network. The script refuses any
 * network that is not the Testnet CAIP-2.
 */

import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  AccountAddress,
  AccountTransactionType,
  SequenceNumber,
  Transaction,
  TransactionExpiry,
  TransactionHash,
  getAccountTransactionHandler,
  getCredentialDeploymentTransactionHash,
  serializeCredentialDeploymentPayload,
} from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials, decryptMobileWalletExport } from '@concordium/web-sdk/nodejs';
import { createPersistentStores } from '../src/pairing/persistentStores.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { AgenticWalletManager } from '../src/pairing/agenticWallet.js';
import { agentKeyStoreDir, createWalletKeyStore } from '../src/pairing/walletSigner.js';
import { loadRecoveryKeySigner } from '../src/pairing/recoveryKeySigner.js';
import {
  TESTNET_CAIP2,
  TESTNET_GENESIS_HASH,
  assembleSignedRecoveryCredential,
  buildRecoveryCredentialDeployment,
  buildRecoveryCredentialFromPrebuilt,
  verifyRecoveryCredential,
} from '../src/pairing/agentCredentialDeployment.js';
import {
  AGENT_ACCOUNT_CREDENTIAL_INDEX,
  ProvisioningStore,
  confirmStep1Attempt,
  prepareStep1Attempt,
  provisioningDbPath,
  submitStep1Attempt,
  validateIdentityNumberPair,
  type ProvisioningAttempt,
  type Step1ChainClient,
  type Step1ConfirmationOutcome,
} from '../src/pairing/agentProvisioning.js';
import {
  findCredentialByPublicKey,
  nextAccountIndexFor,
  parseAccountCredentials,
  reconcileWalletFromChain,
  type AccountInfoClient,
} from '../src/pairing/provisioningRepair.js';
import { createGrpcNonceProvider } from '../src/x402/agentSenderSigning.js';
import {
  backupFileProblem,
  identityInputFromBackupIdentity,
  mergeUsedIndexes,
  parseUsedIndexesArg,
  readPasswordFile,
  readLocalProvisioningMetadata,
  selectBackupIdentity,
  type LocalProvisioningMetadata,
  usedIdentityNumbersFromBackupIdentity,
  usedIdentityNumbersFromMobileWalletExport,
} from '../src/pairing/usedIdentityNumbers.js';

const NODE_HOST_DEFAULT = 'grpc.testnet.concordium.com';
const NODE_PORT_DEFAULT = 20000;
const FINALIZE_TIMEOUT_MS = 120_000;
const FINALIZE_POLL_MS = 5_000;

function fail(message: string): never {
  console.error(`deploy-agent-credential: ${message}`);
  process.exit(1);
}

/** Unwrap the SDK's Energy class instance (.value is the bigint); fail closed. */
function energyToBigint(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return BigInt(value);
  if (value && typeof value === 'object') {
    const v = (value as { value?: unknown }).value;
    if (typeof v === 'bigint') return v;
    if (typeof v === 'string' || typeof v === 'number') return BigInt(v);
  }
  fail(`cannot interpret energy value ${String(value)}`);
}

/** Usage text (also the retry / partial-deployment procedure). */
function printUsage(): void {
  console.log(`deploy-agent-credential: deploy an on-chain credential for a provisioned agent wallet (Concordium Testnet).

Usage:
  node node_modules/tsx/dist/cli.mjs scripts/deploy-agent-credential.mts --wallet <id> --identity <file> --crypto-params <file> --credential-index <n> --recovery-key <64-hex> --state-dir <dir> [--step 1|2] [--broadcast] [other options]

  --step 1 (default): deploy the agent credential (index 0) — creates the account.
  --step 2: deploy the owner recovery credential (index agent+1) via an update-credentials transaction.
  Without --broadcast this is a DRY RUN: build + validate only, nothing signed, submitted, or recorded.
  With --broadcast the operator must type the expected account address exactly at the interactive prompt.

Operator inputs (all local, 0600; no secret in argv/chat/logs/network):
  --identity <file>                 Own IdentityInput JSON (SDK v12 shape).
  --identity-from-backup <file>     OR: local encrypted Concordium wallet backup;
                                    IdentityInput is derived IN MEMORY, never written.
  --wallet-identity-name <name>     select one identity when the backup has several.
  --used-indexes <csv>              identity credential numbers already used (strict CSV).
  --local-metadata <file>           non-secret metadata from scripts/inspect-wallet-backup.mts;
                                    binds wallet id, signing key and allocation to this state.
  --used-indexes-from-backup <file> derive those numbers from a decrypted local backup.
  --wallet-backup-password-file <file> 0600 file with the backup password
                                    (preferred over AGENTTRUST_WALLET_BACKUP_PASSWORD).
  --recovery-key <64-hex>           owner-held Ed25519 recovery PUBLIC key.
  --recovery-key-file <file>        step 2 only: 0600 PEM with the recovery
                                    PRIVATE key; signs the credential hash
                                    (proof_acc_sk). Never logged.
  --prebuilt-cdi <file>             step 2 only: pre-built unsigned CDI JSON
                                    ({ unsignedCdi, randomness }, 0600) from the Rust
                                    builder; skips the WASM V1 rebuild.
  --crypto-params <file>            Testnet global params (scripts/fetch-crypto-params.mts).
  --state-dir <dir>                 durable launcher state (wallets.db + key store).

Retry / partial deployment (idempotent — never double-deploys):
  - Step 1 re-run with the account already on chain: detected by a chain check, prints the existing
    address, repairs the deployment record, exits 0 without submitting.
  - Step 1 submitted but not finalized in 120s (exit 2): re-run with --confirm-tx <hash> to verify
    finalization and record the address + deployment status. No new broadcast.
  - Step 2 re-run with the recovery credential already installed and verified: detected by an
    on-chain check before any confirmation, exits 0 without submitting.
  - Step 2 submitted but not finalized in 120s (exit 2): recovery status is 'pending'. Check the
    transaction on CCDExplorer; re-running step 2 re-checks the chain and skips the re-submit if
    the credential landed.
  - deployment_status 'failed': fix the cause named in the wallet audit event, then re-run the
    same step. 'failed' is not terminal.

Status recorded durably: step1_deployed / step2_deployed on finalization; recovery 'installed' on
step-2 finalization, then 'verified' after an automatic on-chain verification. 'installed' without
verification is NOT payment-ready. See the header comment of this script for the full contract.`);
}

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) fail(`unexpected argument: ${a}`);
    const key = a.slice(2);
    if (key === 'help') {
      printUsage();
      process.exit(0);
    }
    if (key === 'broadcast') {
      out[key] = true;
      continue;
    }
    const v = argv[++i];
    if (v === undefined || v.startsWith('--')) fail(`--${key} needs a value`);
    out[key] = v;
  }
  return out;
}

function required(args: Record<string, string | boolean>, key: string): string {
  const v = args[key];
  if (typeof v !== 'string' || v.length === 0) fail(`--${key} is required`);
  return v;
}

/** Read a JSON file. Contents are never printed or logged. */
function readJsonFile(path: string, label: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    fail(`cannot read ${label} file ${path}: ${(e as Error)?.message ?? e}`);
  }
  try {
    return JSON.parse(text!);
  } catch {
    fail(`${label} file ${path} is not valid JSON`);
  }
}

/** The identity file holds secret material: refuse it unless it is 0o600. */
function checkIdentityFile(path: string): void {
  let mode: number;
  try {
    mode = statSync(path).mode & 0o777;
  } catch (e) {
    fail(`cannot stat identity file ${path}: ${(e as Error)?.message ?? e}`);
  }
  if (mode! !== 0o600) {
    fail(`identity file ${path} has mode ${mode!.toString(8)} (must be 0600); run: chmod 600 ${path}`);
  }
}

function iso(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toISOString();
}

async function promptLine(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise<string>((resolve) => rl.question(question, resolve));
  } finally {
    rl.close();
  }
}

/** Interactive broadcast confirmation: the operator types the exact expected address. */
async function confirmBroadcast(expectedAddress: string): Promise<void> {
  if (!process.stdin.isTTY) {
    fail('broadcast requires an interactive terminal (stdin is not a TTY); re-run with --broadcast from a terminal');
  }
  console.log('');
  console.log('BROADCAST CONFIRMATION — this submits a real Testnet transaction.');
  console.log(`Type the expected account address exactly to approve: ${expectedAddress}`);
  const typed = (await promptLine('address: ')).trim();
  if (typed !== expectedAddress) {
    fail('confirmation does not match the expected address — NOTHING was submitted');
  }
}

function nodeClient(host: string, port: number): ConcordiumGRPCNodeClient {
  return new ConcordiumGRPCNodeClient(host, port, credentials.createSsl());
}

async function waitFinalized(
  client: ConcordiumGRPCNodeClient,
  txHash: string,
  timeoutMs = FINALIZE_TIMEOUT_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const status = await client.getBlockItemStatus(TransactionHash.fromHexString(txHash));
      const s = (status as { status?: string })?.status;
      if (s === 'finalized') return true;
      if (s === 'committed') {
        // Committed but not finalized yet: keep waiting.
      }
    } catch {
      // Not visible yet: keep waiting until the deadline.
    }
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, FINALIZE_POLL_MS));
  }
}

/**
 * Reconcile a wallet's credential identifiers against the chain and
 * repair the wallet record from the chain-derived ids (read-only
 * reconciliation — see `src/pairing/provisioningRepair.ts`). This is
 * the fix for the repair-path gap: when no confirmed provisioning
 * attempt exists, `agentCredentialId` cannot be recovered from the
 * wallet record alone, but it CAN be recovered from `getAccountInfo`
 * (the `regId` at account index 0). The repair applies ONLY when the
 * reconciliation reports no inconsistencies (chain id, attempt id, and
 * recorded id all agree, and the recovered id derives the account
 * address). Any inconsistency fails the repair — the record is left
 * untouched and the caller reports the findings instead of recording
 * a partial repair. The `status` recorded is the caller's (the repair
 * updates identifiers, it does not change the deployment state).
 */
async function reconcileAndRepairCredentialIds(args: {
  manager: AgenticWalletManager;
  provisioningStore: ProvisioningStore;
  chainClient: AccountInfoClient;
  walletId: string;
  accountAddress: string;
  status: 'step1_deployed' | 'step2_deployed';
  agentIdentityNumber?: number;
  expectedRecoveryPublicKeyHex?: string;
}): Promise<{ ok: boolean; detail: string }> {
  const wallet = args.manager.get(args.walletId);
  if (!wallet) return { ok: false, detail: `wallet ${args.walletId} not found` };
  const confirmedAttempt = args.provisioningStore.getConfirmedAttempt(args.walletId);
  const reconciliation = await reconcileWalletFromChain({
    accountAddress: args.accountAddress,
    ...(args.expectedRecoveryPublicKeyHex !== undefined ? { expectedRecoveryPublicKeyHex: args.expectedRecoveryPublicKeyHex } : {}),
    confirmedAttempt: confirmedAttempt ?? undefined,
    recordedAgentCredentialId: wallet.agentCredentialId,
    recordedRecoveryCredentialId: wallet.recoveryCredentialId,
    client: args.chainClient,
  });
  if (reconciliation.inconsistencies.length > 0) {
    return { ok: false, detail: `credential-id reconciliation failed — refusing to repair the record: ${reconciliation.inconsistencies.join(' | ')}` };
  }
  if (!reconciliation.accountExists) {
    return { ok: false, detail: `account ${args.accountAddress} is not on chain — nothing to reconcile` };
  }
  const agentId = reconciliation.repairs.find((r) => r.field === 'agentCredentialId');
  const recoveryId = reconciliation.repairs.find((r) => r.field === 'recoveryCredentialId');
  const agentNumber = args.agentIdentityNumber ?? wallet.credentialIndex ?? confirmedAttempt?.identityCredentialIndex ?? undefined;
  const recorded = args.manager.recordDeploymentStatus(args.walletId, args.status, {
    ...(agentNumber !== undefined ? { credentialIndex: agentNumber } : {}),
    threshold: 1,
    ...(args.expectedRecoveryPublicKeyHex !== undefined ? { recoveryPublicKeyHex: args.expectedRecoveryPublicKeyHex } : {}),
    ...(agentId ? { agentCredentialId: agentId.value } : {}),
    ...(recoveryId ? { recoveryCredentialId: recoveryId.value } : {}),
  });
  if (!recorded.ok) {
    return { ok: false, detail: `reconciliation succeeded but recording the repaired identifiers failed: ${recorded.reason}` };
  }
  const parts = [`agent credential id ${agentId ? agentId.value.slice(0, 16) + '…' : 'not recovered (no agent credential id on chain)'}`];
  if (recoveryId) parts.push(`recovery credential id ${recoveryId.value.slice(0, 16)}… (account index ${reconciliation.recoveryAccountIndex})`);
  return { ok: true, detail: `repaired from the chain: ${parts.join('; ')}` };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const step = args['step'] === undefined ? 1 : Number(args['step']);
  if (step !== 1 && step !== 2) fail('--step must be 1 or 2');
  const broadcast = args['broadcast'] === true;
  const confirmTx = typeof args['confirm-tx'] === 'string' ? (args['confirm-tx'] as string) : undefined;
  if (confirmTx !== undefined && broadcast) fail('--confirm-tx and --broadcast are mutually exclusive');
  if (confirmTx !== undefined && step !== 1) fail('--confirm-tx is step 1 only');

  const walletId = required(args, 'wallet');
  const stateDir = required(args, 'state-dir');
  const nodeHost = (args['node-host'] as string | undefined) ?? NODE_HOST_DEFAULT;
  const nodePort = Number((args['node-port'] as string | undefined) ?? NODE_PORT_DEFAULT);
  if (!Number.isSafeInteger(nodePort) || nodePort <= 0) fail('--node-port must be a positive integer');

  // ── wallet + keys (from the state directory) ──────────────────────────
  const walletDbPath = process.env.AGENTTRUST_WALLET_DB ?? join(stateDir, 'wallets.db');
  const walletStore = new WalletStore({ path: walletDbPath });
  const keyStore = createWalletKeyStore(agentKeyStoreDir(stateDir));
  const wallet = walletStore.get(walletId);
  if (!wallet) fail(`no wallet ${walletId} in ${walletDbPath}`);
  if (wallet.network !== TESTNET_CAIP2) fail(`wallet ${walletId} is on ${wallet.network}, not Testnet ${TESTNET_CAIP2}`);
  if (wallet.status === 'revoked') fail(`wallet ${walletId} is revoked`);
  if (wallet.status === 'paused') fail(`wallet ${walletId} is paused (resume it first)`);
  if (wallet.status === 'recovery_required') fail(`wallet ${walletId} is recovery_required (rotate + confirm first)`);
  const signer = keyStore.load(walletId);
  if (!signer) fail(`no signing key for wallet ${walletId} in ${agentKeyStoreDir(stateDir)}`);
  if (signer.publicKeyHex.toLowerCase() !== wallet.signingPublicKeyHex.toLowerCase()) {
    fail(`key store public key does not match the wallet record for ${walletId} — refusing to sign`);
  }
  const agentPublicKeyHex = wallet.signingPublicKeyHex;

  // Non-secret local metadata (scripts/inspect-wallet-backup.mts) binds the
  // operator's local inspection to THIS wallet/state. No IdentityInput or key
  // material is accepted here — only wallet identity + allocation evidence.
  const localMetadataPath = args['local-metadata'];
  let localMetadata: LocalProvisioningMetadata | undefined;
  if (localMetadataPath !== undefined) {
    const parsedMeta = readLocalProvisioningMetadata(localMetadataPath as string, TESTNET_CAIP2);
    if (!parsedMeta.ok) fail(`local metadata: ${parsedMeta.reason}`);
    localMetadata = parsedMeta.metadata;
    if (localMetadata.walletId !== undefined && localMetadata.walletId !== walletId) {
      fail(`local metadata wallet id ${localMetadata.walletId} does not match --wallet ${walletId}`);
    }
    if (localMetadata.signingPublicKeyHex !== undefined &&
        localMetadata.signingPublicKeyHex.toLowerCase() !== agentPublicKeyHex.toLowerCase()) {
      fail('local metadata signing public key does not match this wallet record');
    }
    const metaIndexExpectation = step === 1 ? localMetadata.nextAccountNumber : localMetadata.nextAccountNumber + 1;
    const requestedIndex = Number(args['credential-index']);
    if (!Number.isInteger(requestedIndex) || requestedIndex !== metaIndexExpectation) {
      fail(`local metadata expects credential index ${metaIndexExpectation} for --step ${step}, got ${String(requestedIndex)}`);
    }
  }

  // Manager (only for recording the deployed address, step 1).
  const { store: pairingStore, permissions, close: closeState } = createPersistentStores(stateDir);
  const manager = new AgenticWalletManager({
    store: walletStore,
    keyStore,
    permissions,
    pairingStore,
  });

  // Provisioning attempts (a separate SQLite file; the wallet record is
  // never the only copy of a submission). Opened for every invocation so
  // --confirm-tx and step-1 re-runs can resolve an in-flight attempt.
  const provisioningStore = new ProvisioningStore({ path: provisioningDbPath(stateDir) });

  try {
    // ── --confirm-tx: verify an already-submitted step-1 deployment ──
    if (confirmTx !== undefined) {
      // Resolve the expected address: the wallet record first; a
      // provisioning attempt second (prepared / submitted / unknown).
      // This is how a submission that timed out before recording its
      // address is confirmed — the attempt's expected address is the
      // build's derivation, and the chain check below is authoritative.
      const attempt = provisioningStore.getActiveAttempt(walletId);
      let confirmAddress = wallet.accountAddress;
      if (!confirmAddress) {
        if (attempt !== null && attempt.expectedAccountAddress !== null) {
          confirmAddress = attempt.expectedAccountAddress;
        }
      }
      if (!confirmAddress) {
        fail(`wallet ${walletId} has no recorded account address and no provisioning attempt with an expected address; re-run step 1 --broadcast to deploy it first`);
      }
      const client = nodeClient(nodeHost, nodePort);
      console.log(`confirm-tx: checking ${confirmTx} ...`);
      // Bind the supplied hash to THIS deployment: a finalized account
      // creation for the expected address, not any finalized block item.
      if (attempt?.txHash != null && attempt.txHash !== confirmTx) { // null = no hash recorded yet (prepared attempt); the flow below binds the supplied hash
        fail(`--confirm-tx ${confirmTx} does not match the recorded attempt hash ${attempt.txHash}; refusing to bind an unrelated transaction`);
      }
      const confirmOutcome = await confirmStep1Attempt(
        {
          getBlockItemStatus: (hash: string) => client.getBlockItemStatus(TransactionHash.fromHexString(hash)),
          getAccountInfo: (address: string) => client.getAccountInfo(AccountAddress.fromBase58(address)),
        },
        {
          attemptId: attempt?.attemptId ?? 'confirm-tx',
          state: attempt?.state ?? 'submitted',
          txHash: confirmTx,
          expectedAccountAddress: confirmAddress,
        } as ProvisioningAttempt,
      );
      if (confirmOutcome.outcome !== 'confirmed') {
        fail(`transaction ${confirmTx} is not a confirmed account creation for ${confirmAddress}: ${confirmOutcome.reason ?? 'unresolved'} — ${confirmOutcome.detail ?? ''}`);
      }
      if (confirmOutcome.finalizedAddress !== null && confirmOutcome.finalizedAddress !== confirmAddress) {
        fail(`transaction ${confirmTx} created ${confirmOutcome.finalizedAddress}, not ${confirmAddress}`);
      }
      // The deployment is confirmed on chain: record it durably. If the
      // wallet had no address (the attempt-record fallback), record the
      // address first — the attempt is only marked confirmed AFTER the
      // wallet record holds the address.
      if (!wallet.accountAddress) {
        const funded = manager.recordFunding(walletId, 0n, confirmAddress);
        if (!funded.ok) fail(`deployment confirmed on chain but recording the address failed: ${funded.reason}`);
      }
      // The recovery public key is recorded only when the
      // operator passes it — it is not required for the confirmation.
      const confirmRecoveryKey = typeof args['recovery-key'] === 'string' && /^[0-9a-fA-F]{64}$/.test(args['recovery-key'] as string)
        ? (args['recovery-key'] as string)
        : undefined;
      const recorded = manager.recordDeploymentStatus(walletId, 'step1_deployed', {
        threshold: 1,
        ...(confirmRecoveryKey !== undefined ? { recoveryPublicKeyHex: confirmRecoveryKey } : {}),
        // The agent credential id comes from the provisioning attempt
        // when one exists (it is the build's credentialId). When no
        // attempt exists, it is recovered from the chain by the
        // reconciliation below (the `regId` at account index 0) —
        // never left null merely because the attempt is missing.
        ...(attempt?.credentialId ? { agentCredentialId: attempt.credentialId } : {}),
      });
      if (!recorded.ok) {
        console.warn(`WARNING: deployment confirmed on chain but recording the status failed: ${recorded.reason}`);
      }
      // Repair path: when no attempt recorded the credential id,
      // recover it from the chain (and the recovery id, if the
      // recovery key is already on chain). A failed reconciliation
      // is a warning here, not a fatal error — the address and the
      // deployment status are already recorded; the operator can
      // re-run --confirm-tx to repair the identifiers later.
      if (!attempt?.credentialId) {
        const repair = await reconcileAndRepairCredentialIds({
          manager,
          provisioningStore,
          chainClient: { getAccountInfo: async (address: string) => client.getAccountInfo(AccountAddress.fromBase58(address)) },
          walletId,
          accountAddress: confirmAddress,
          status: 'step1_deployed',
          ...(confirmRecoveryKey !== undefined ? { expectedRecoveryPublicKeyHex: confirmRecoveryKey } : {}),
        });
        if (repair.ok) {
          console.log(`REPAIRED: ${repair.detail}`);
        } else {
          console.warn(`WARNING: ${repair.detail}`);
        }
      }
      // Resolve the provisioning attempt, if one was active: a prepared
      // or unknown attempt takes the supplied hash first (prepared →
      // submitted → confirmed), a submitted attempt goes straight to
      // confirmed. The wallet record already holds the address, so the
      // attempt transition cannot leave a confirmed attempt without one.
      let currentAttempt = attempt;
      if (currentAttempt !== null && (currentAttempt.state === 'prepared' || currentAttempt.state === 'unknown')) {
        currentAttempt = provisioningStore.transition(currentAttempt.attemptId, 'submitted', { txHash: confirmTx, detail: `hash supplied via --confirm-tx ${confirmTx}` });
      }
      if (currentAttempt !== null && currentAttempt.state === 'submitted') {
        provisioningStore.transition(currentAttempt.attemptId, 'confirmed', { detail: `confirmed via --confirm-tx ${confirmTx}` });
      }
      console.log(`CONFIRMED: ${confirmTx} finalized; account ${confirmAddress} exists on Testnet.`);
      console.log(`Deployment status is now step1_deployed for wallet ${walletId}.`);
      return;
    }

    // ── shared inputs ─────────────────────────────────────────────────
    const fromIdentityBackup = args['identity-from-backup'] !== undefined;
    const backupPath = args['identity-from-backup'] ?? args['used-indexes-from-backup'];
    if (fromIdentityBackup && args['identity'] !== undefined) {
      fail('--identity-from-backup and --identity are mutually exclusive');
    }
    const identityFile = fromIdentityBackup ? undefined : required(args, 'identity');
    const identityName = typeof args['wallet-identity-name'] === 'string' ? args['wallet-identity-name'] : undefined;
    const cryptoParamsFile = required(args, 'crypto-params');
    const recoveryKey = required(args, 'recovery-key');
    if (!/^[0-9a-fA-F]{64}$/.test(recoveryKey)) fail('--recovery-key must be a 64-hex public key');
    const credentialIndex = Number(required(args, 'credential-index'));
    if (!Number.isInteger(credentialIndex)) fail('--credential-index must be an integer');

    // Used identity numbers: explicit CSV (strict) and/or a locally
    // decrypted mobile-wallet backup. Nothing sensitive is printed or
    // logged; only the matching identity's name and the count of numbers.
    // The identity file is read here ONLY when a backup needs matching, so
    // the index-25 refusal still happens before any identity read.
    const parsedExplicit = args['used-indexes'] !== undefined
      ? parseUsedIndexesArg(args['used-indexes'] as string)
      : undefined;
    if (parsedExplicit !== undefined && !parsedExplicit.ok) fail(parsedExplicit.reason);
    let usedIndexes = parsedExplicit?.ok ? parsedExplicit.used : undefined;
    const passwordFile = args['wallet-backup-password-file'];
    let identity: unknown;
    if (backupPath !== undefined) {
      const backupProblem = backupFileProblem(backupPath as string);
      if (backupProblem !== null) fail(`wallet backup: ${backupProblem}`);
      if (!fromIdentityBackup) {
        checkIdentityFile(identityFile as string);
        identity = readJsonFile(identityFile as string, 'identity');
      }
      let password: string | undefined;
      if (passwordFile !== undefined) {
        const pf = readPasswordFile(passwordFile as string);
        if (!pf.ok) fail(`wallet backup password: ${pf.reason}`);
        password = pf.password;
      } else if (process.env.AGENTTRUST_WALLET_BACKUP_PASSWORD) {
        console.error('WARNING: backup password read from AGENTTRUST_WALLET_BACKUP_PASSWORD; prefer --wallet-backup-password-file <0600 file> so the secret is not visible in process environments.');
        password = process.env.AGENTTRUST_WALLET_BACKUP_PASSWORD;
      } else {
        fail('--used-indexes-from-backup requires --wallet-backup-password-file <0600 file> (or AGENTTRUST_WALLET_BACKUP_PASSWORD); the password is never taken from argv or chat');
      }
      let decrypted: unknown;
      try {
        decrypted = decryptMobileWalletExport(JSON.parse(readFileSync(backupPath as string, 'utf8')), password);
      } catch (e) {
        fail(`cannot decrypt wallet backup: ${(e as Error)?.message ?? e}`);
      }
      let derived: ReturnType<typeof usedIdentityNumbersFromBackupIdentity>;
      if (fromIdentityBackup) {
        const selected = selectBackupIdentity(decrypted, identityName);
        if (!selected.ok) fail(`wallet backup identity: ${selected.reason}`);
        const inputResult = identityInputFromBackupIdentity(selected.identity);
        if (!inputResult.ok) fail(`wallet backup identity: ${inputResult.reason}`);
        // IdentityInput stays in memory: never written to disk or logged.
        identity = inputResult.identityInput;
        derived = usedIdentityNumbersFromBackupIdentity(selected.identity);
      } else {
        derived = usedIdentityNumbersFromMobileWalletExport(decrypted, identity);
      }
      if (!derived.ok) fail(`wallet backup: ${derived.reason}`);
      const merged = mergeUsedIndexes(usedIndexes, derived.used);
      if (!merged.ok) fail(merged.reason);
      usedIndexes = merged.used;
      console.log('wallet backup preflight:');
      console.log(`  identity:          "${derived.identityName}"${fromIdentityBackup ? ' (IdentityInput derived in memory)' : ''}`);
      console.log(`  nextAccountNumber: ${derived.nextAccountNumber} (identity credential counter; used = 0..${Math.max(derived.nextAccountNumber - 1, 0)})`);
      console.log(`  used identity numbers: ${derived.used.join(',') || '(none)'}`);
      console.log(`  pair candidate:    (agent ${derived.nextAccountNumber}, recovery ${derived.nextAccountNumber + 1}) when both are free`);
      console.log('  NOTE: these are IDENTITY credential numbers, not ACCOUNT credential indexes (account index is derived later from on-chain AccountInfo).');
    }

    if (localMetadata !== undefined) {
      const mergedMeta = mergeUsedIndexes(usedIndexes, localMetadata.usedIdentityNumbers);
      if (!mergedMeta.ok) fail(`local metadata: ${mergedMeta.reason}`);
      usedIndexes = mergedMeta.used;
    }

    // ── identity-number pair validation ─────────────────────────────────
    // Two index domains (see src/pairing/agentProvisioning.ts): the CLI
    // --credential-index is an IDENTITY credential number (0..25). For
    // step 1 it is the agent number; the recovery number is agent + 1.
    // For step 2 it is the recovery number; the agent number is CLI - 1.
    // The ACCOUNT credential index (0 for the agent credential, 1 for
    // the recovery credential on a fresh account) is a different number
    // and is derived from the on-chain AccountInfo, never from this CLI
    // value.
    if (step === 1) {
      // Index 25 can never hold a recovery credential (25 + 1 = 26 is
      // out of range), so an account deployed at 25 can never become
      // payment-ready. Refuse it outright instead of creating a
      // dead-end account: the operator must choose a pair (N, N+1)
      // with N ≤ 24. One identity supports at most 13
      // fully-provisioned agents (26 identity numbers / 2 per agent).
      if (credentialIndex === 25) {
        fail('identity credential number 25 cannot be deployed as an agent account: its recovery identity number would be 26, out of range (0..25), so the account could never get a recovery credential and could never become payment-ready. Choose an agent identity number N ≤ 24 whose recovery number N+1 is free — one identity supports at most 13 fully-provisioned agents.');
      }
      // Reserve the pair together: the recovery identity number (N+1)
      // must be free, or the account could never get a recovery
      // credential. Check the operator's --used-indexes claim AND the
      // durable provisioning attempts for this owner (other wallets on
      // the same identity). The wallet's own attempts are excluded —
      // its own state machine (reuse / supersede / refuse) governs
      // them.
      const recoveryNumber = credentialIndex + 1;
      if (usedIndexes !== undefined) {
        const pairCheck = validateIdentityNumberPair(credentialIndex, recoveryNumber, usedIndexes);
        if (!pairCheck.ok) {
          fail(`identity-number pair (agent ${credentialIndex}, recovery ${recoveryNumber}) is not allocatable: ${pairCheck.reason}${pairCheck.detail ? ` — ${pairCheck.detail}` : ''}`);
        }
      } else {
        console.log('WARNING: --used-indexes was not supplied; the recovery identity number was not verified against the chain. Pass --used-indexes with every identity number already used (agent AND recovery numbers) so a collision fails here instead of at submission.');
      }
      const durableUsed = provisioningStore.usedIdentityNumbers(wallet.ownerWalletAddress, TESTNET_CAIP2, { excludeWalletId: walletId });
      if (durableUsed.some((n) => n === credentialIndex) || durableUsed.some((n) => n === recoveryNumber)) {
        const colliding = durableUsed.some((n) => n === credentialIndex) ? credentialIndex : recoveryNumber;
        fail(`identity credential number ${colliding} is already reserved by another wallet's provisioning attempt in this state directory (see provisioning.db) — choose a different agent identity number. The operator's --used-indexes list and the durable attempts must agree; the node is the final authority at submission.`);
      }
    }
    const maxEnergy = BigInt((args['max-energy'] as string | undefined) ?? 1_000_000);
    const maxFee = args['max-fee'] !== undefined ? BigInt(args['max-fee'] as string) : undefined;
    const expiryLead = Number((args['expiry-seconds'] as string | undefined) ?? 3600);
    if (!Number.isInteger(expiryLead) || expiryLead < 60 || expiryLead > 86_400) {
      fail('--expiry-seconds must be an integer between 60 and 86400');
    }
    const expiryEpochSeconds = Math.floor(Date.now() / 1000) + expiryLead;

    if (identity === undefined) {
      checkIdentityFile(identityFile);
      identity = readJsonFile(identityFile, 'identity');
    }
    const cryptoParams = readJsonFile(cryptoParamsFile, 'crypto-params');
    const chainParams = args['chain-params'] !== undefined ? readJsonFile(args['chain-params'] as string, 'chain-params') : undefined;

    const client = nodeClient(nodeHost, nodePort);

    // Adapter for the provisioning confirmation helper (the real node
    // client takes typed args; the helper takes plain strings).
    const chainClient: Step1ChainClient = {
      getBlockItemStatus: (hash: string) => client.getBlockItemStatus(TransactionHash.fromHexString(hash)),
      getAccountInfo: (address: string) => client.getAccountInfo(AccountAddress.fromBase58(address)),
    };

    /**
     * Resolve a `submitted` step-1 provisioning attempt against the
     * chain. On `confirmed`: records the address + step1_deployed on the
     * wallet record FIRST, then transitions the attempt to `confirmed`
     * (so a confirmed attempt never exists without a wallet address).
     * On `failed`: records the wallet `failed` and transitions the
     * attempt to `failed`. On `pending`/`unknown`: leaves the attempt
     * `submitted` (never claims confirmed, never re-broadcasts) and
     * prints how to resolve it later. Returns the outcome.
     */
    async function resolveSubmittedStep1(attempt: ProvisioningAttempt): Promise<Step1ConfirmationOutcome> {
      const outcome = await confirmStep1Attempt(chainClient, attempt);
      if (outcome.outcome === 'confirmed') {
        const expected = attempt.expectedAccountAddress as string;
        const recorded = manager.recordFunding(walletId, 0n, expected);
        if (!recorded.ok) {
          console.warn(`WARNING: deployment confirmed on chain but recording the address failed: ${recorded.reason} — re-run step 1 to repair the record (the attempt stays submitted).`);
          return outcome;
        }
        const statusRecorded = manager.recordDeploymentStatus(walletId, 'step1_deployed', {
          credentialIndex: attempt.identityCredentialIndex,
          threshold: 1,
          recoveryPublicKeyHex: recoveryKey,
          ...(attempt.credentialId ? { agentCredentialId: attempt.credentialId } : {}),
        });
        if (!statusRecorded.ok) {
          console.warn(`WARNING: address recorded but recording the deployment status failed: ${statusRecorded.reason} — re-run step 1 to repair the record (the attempt stays submitted).`);
          return outcome;
        }
        provisioningStore.transition(attempt.attemptId, 'confirmed', { detail: outcome.detail });
        console.log(`FINALIZED: account ${expected} exists on Testnet; address recorded on wallet ${walletId}.`);
        console.log(`Deployment status: step1_deployed (credential index ${attempt.identityCredentialIndex}, threshold 1). Recovery credential is NOT installed yet.`);
        console.log('Next: fund the account (faucet PUT https://wallet-proxy.testnet.concordium.com/v0/testnetGTUDrop/<address> or an owner transfer), then run step 2 with --step 2.');
        return outcome;
      }
      if (outcome.outcome === 'failed') {
        manager.recordDeploymentStatus(walletId, 'failed', { reason: outcome.reason ?? 'deployment_rejected_on_chain' });
        provisioningStore.transition(attempt.attemptId, 'failed', { reason: outcome.reason, detail: outcome.detail });
        console.log(`FAILED: ${outcome.detail}`);
        return outcome;
      }
      console.log(`NOT YET CONFIRMED (${outcome.outcome}): ${outcome.detail}`);
      if (attempt.txHash) {
        console.log(`Re-run to confirm and record the address: --confirm-tx ${attempt.txHash} --wallet ${walletId} --state-dir ${stateDir}`);
      }
      return outcome;
    }

    // ── step 1: agent credential deployment ──────────────────────────
    if (step === 1) {
      if (wallet.accountAddress) {
        // Idempotent re-run: the account may already exist on chain.
        // Verify it on chain before deciding — never re-deploy an
        // existing account, and never assume the record alone is proof.
        let onChainInfo: unknown = null;
        let nodeReachable = true;
        try {
          onChainInfo = await client.getAccountInfo(AccountAddress.fromBase58(wallet.accountAddress));
        } catch {
          nodeReachable = false;
        }
        if (!nodeReachable || !onChainInfo) {
          fail(
            `wallet ${walletId} already records on-chain account ${wallet.accountAddress}, but the account could not be confirmed on chain (${nodeReachable ? 'account not found' : 'node unreachable'}); refusing to re-deploy. Check the address on CCDExplorer, resolve the recorded address first, then re-run.`,
          );
        }
        // The account exists: step 1 is done. Repair the deployment
        // record when it was never recorded (e.g. a pre-status deployment),
        // and repair the credential identifiers when they are missing
        // (the repair gap: the agent credential id is recoverable from
        // the chain — the `regId` at account index 0 — even when no
        // confirmed provisioning attempt exists).
        const confirmedAttempt = provisioningStore.getConfirmedAttempt(walletId);
        if (wallet.deploymentStatus === 'not_deployed' || wallet.deploymentStatus === 'failed') {
          const repaired = manager.recordDeploymentStatus(walletId, 'step1_deployed', {
            threshold: 1,
            recoveryPublicKeyHex: recoveryKey,
            ...(confirmedAttempt?.credentialId ? { agentCredentialId: confirmedAttempt.credentialId } : {}),
          });
          if (!repaired.ok) fail(`step 1 already done on chain, but recording the deployment status failed: ${repaired.reason}`);
        }
        // Identifier repair: run the reconciliation whenever the agent
        // credential id is missing. A failed reconciliation is fatal
        // here — the operator asked for a repair, and a partial repair
        // must not be recorded. The status recorded is the wallet's
        // current one (never regressed).
        const refreshed = manager.get(walletId)!;
        if (refreshed.agentCredentialId === null) {
          const repair = await reconcileAndRepairCredentialIds({
            manager,
            provisioningStore,
            chainClient,
            walletId,
            accountAddress: wallet.accountAddress,
            status: refreshed.deploymentStatus === 'step2_deployed' ? 'step2_deployed' : 'step1_deployed',
            agentIdentityNumber: refreshed.credentialIndex ?? confirmedAttempt?.identityCredentialIndex,
            expectedRecoveryPublicKeyHex: recoveryKey,
          });
          if (!repair.ok) fail(`step 1 already done on chain, but ${repair.detail}`);
          console.log(`REPAIRED: ${repair.detail}`);
        }
        console.log(`STEP 1 already done: account ${wallet.accountAddress} exists on Testnet for wallet ${walletId}.`);
        console.log('No new deployment was submitted. Next: fund the account if unfunded, then run step 2:');
        console.log(`  node node_modules/tsx/dist/cli.mjs scripts/deploy-agent-credential.mts --wallet ${walletId} --identity ${identityFile} --crypto-params ${cryptoParamsFile} --credential-index ${credentialIndex + 1} --recovery-key ${recoveryKey} --state-dir ${stateDir} --step 2`);
        return;
      }
      // ── provisioning pipeline: prepare (build + record) or resume ──
      // A matching, unexpired `prepared` attempt is reused exactly (same
      // build, same digest, same expected address). A `submitted`
      // attempt is resolved against the chain — never rebuilt, never
      // re-broadcast. An `unknown` attempt refuses to proceed until the
      // operator resolves it. A `confirmed` attempt (account on chain
      // but no wallet address recorded) repairs the wallet record.
      const prepare = prepareStep1Attempt(provisioningStore, {
        walletId,
        agentId: wallet.agentId,
        ownerWalletAddress: wallet.ownerWalletAddress,
        network: TESTNET_CAIP2,
        buildInput: {
          identity,
          cryptographicParameters: cryptoParams,
          agentPublicKeyHex,
          recoveryPublicKeyHex: recoveryKey,
          credentialIndex,
          usedCredentialIndexes: usedIndexes,
          expiryEpochSeconds,
          network: TESTNET_CAIP2,
          genesisHash: TESTNET_GENESIS_HASH,
          maxEnergyNRG: maxEnergy,
          ...(maxFee !== undefined ? { maxFeeMicroCcd: maxFee } : {}),
          ...(chainParams !== undefined ? { chainParameters: chainParams } : {}),
        },
      });
      if (!prepare.ok) {
        if (prepare.reason === 'active_submission_exists') {
          const active = provisioningStore.getActiveAttempt(walletId);
          if (active === null) fail('provisioning state inconsistent: a submitted attempt was reported but none is recorded — inspect provisioning.db before re-running');
          console.log(`A deployment is already submitted for wallet ${walletId} (tx ${active.txHash ?? 'unknown'}). Resolving it against the chain instead of building or broadcasting again.`);
          const outcome = await resolveSubmittedStep1(active);
          if (outcome.outcome === 'confirmed') return;
          if (outcome.outcome === 'failed') fail(`deployment failed: ${outcome.detail}`);
          process.exit(2);
        }
        if (prepare.reason === 'active_unknown_attempt_exists') {
          fail(`wallet ${walletId} has a provisioning attempt in state 'unknown' (a submission may or may not have happened). Resolve it first: check the expected account on CCDExplorer, then re-run with --confirm-tx <hash> if the account exists, or inspect provisioning.db. Refusing to prepare a second deployment.`);
        }
        if (prepare.reason === 'already_confirmed') {
          // The account exists on chain (confirmed attempt) but the
          // wallet record has no address. Repair the record; the account
          // cannot be deleted on chain, so no re-check is needed.
          const confirmed = provisioningStore.getConfirmedAttempt(walletId);
          if (confirmed === null || confirmed.expectedAccountAddress === null) {
            fail('provisioning state inconsistent: a confirmed attempt was reported but no address is recorded — inspect provisioning.db before re-running');
          }
          const repairedFunding = manager.recordFunding(walletId, 0n, confirmed.expectedAccountAddress);
          if (!repairedFunding.ok) fail(`step 1 already done on chain, but recording the address failed: ${repairedFunding.reason}`);
          const repaired = manager.recordDeploymentStatus(walletId, 'step1_deployed', {
            credentialIndex: confirmed.identityCredentialIndex,
            threshold: 1,
            recoveryPublicKeyHex: recoveryKey,
            ...(confirmed.credentialId ? { agentCredentialId: confirmed.credentialId } : {}),
          });
          if (!repaired.ok) fail(`step 1 already done on chain, but recording the deployment status failed: ${repaired.reason}`);
          // Identifier repair: a confirmed attempt from before the
          // credential id was recorded carries no id. Recover it from
          // the chain (the `regId` at account index 0) instead of
          // leaving it null. A failed reconciliation is a warning
          // here — the confirmed record itself is not overwritten.
          const refreshed = manager.get(walletId)!;
          if (refreshed.agentCredentialId === null) {
            const repair = await reconcileAndRepairCredentialIds({
              manager,
              provisioningStore,
              chainClient,
              walletId,
              accountAddress: confirmed.expectedAccountAddress,
              status: 'step1_deployed',
              agentIdentityNumber: confirmed.identityCredentialIndex,
              expectedRecoveryPublicKeyHex: recoveryKey,
            });
            if (!repair.ok) {
              console.warn(`WARNING: account already confirmed but ${repair.detail}`);
            } else {
              console.log(`REPAIRED: ${repair.detail}`);
            }
          }
          console.log(`STEP 1 already done: account ${confirmed.expectedAccountAddress} exists on Testnet for wallet ${walletId} (confirmed provisioning attempt ${confirmed.attemptId}).`);
          console.log('No new deployment was submitted. Next: fund the account if unfunded, then run step 2.');
          return;
        }
        // A build refusal (or a storage error). A dry run records no
        // wallet-record change; a broadcast-mode build refusal is a
        // failed deployment attempt and is recorded as such (retry stays
        // possible — 'failed' is not terminal).
        if (broadcast) {
          const recorded = manager.recordDeploymentStatus(walletId, 'failed', { reason: prepare.reason });
          if (!recorded.ok) console.warn(`WARNING: could not record the failed deployment: ${recorded.reason}`);
        }
        fail(`deployment build refused: ${prepare.reason}${prepare.detail ? ` — ${prepare.detail}` : ''}`);
      }
      const attempt = prepare.attempt;
      const b = prepare.build;
      if (prepare.reused) {
        console.log(`Reusing the prepared provisioning attempt ${attempt.attemptId} (same invocation, build still unexpired — no new build, same digest, same expected address).`);
      } else {
        console.log(`Prepared provisioning attempt ${attempt.attemptId} (credential index ${b.credentialIndex}, expected account ${b.expectedAccountAddress}).`);
      }
      // Record the reserved identity-number pair on the wallet record
      // (broadcast mode only — a dry run records no wallet-record
      // change; the attempt record in provisioning.db holds the pair
      // in dry-run mode). The pair is immutable once recorded: a
      // different pair is refused, so the allocation survives restarts
      // and is auditable from the wallet record itself.
      if (broadcast && attempt.recoveryIdentityCredentialIndex !== null) {
        const pair = walletStore.recordIdentityPair(walletId, attempt.recoveryIdentityCredentialIndex);
        if (!pair.ok) {
          console.warn(`WARNING: provisioning attempt prepared but recording the identity-number pair on the wallet record failed: ${pair.reason} — the attempt record in provisioning.db still holds the pair; step 2 will refuse a mismatched pair.`);
        }
      }
      console.log('STEP 1 — agent credential deployment (Testnet)');
      console.log(`  wallet:            ${walletId}`);
      console.log(`  agent:             ${wallet.agentId}`);
      console.log(`  owner:             ${wallet.ownerWalletAddress}`);
      console.log(`  credential index:  ${b.credentialIndex}`);
      console.log(`  recovery id num:   ${attempt.recoveryIdentityCredentialIndex !== null ? `${attempt.recoveryIdentityCredentialIndex} (identity pair ${b.credentialIndex}/${attempt.recoveryIdentityCredentialIndex})` : 'none — identity number 25 has no recovery number (never payment-ready)'}`);
      console.log(`  expected account:  ${b.expectedAccountAddress}`);
      console.log(`  credential id:     ${b.credentialId}`);
      console.log(`  expiry:            ${iso(b.expiryEpochSeconds)} (${b.expiryEpochSeconds})`);
      console.log(`  block energy accounting: ${b.blockEnergyNRG} NRG (Normal credential, one key; node block accounting — NOT a transaction fee)`);
      console.log(`  transaction fee:       0 microCCD (credential deployment has no sender, nonce, energy header or fee)`);
      console.log('  funding:               not required before step 1; no sponsor/facilitator involved');
      console.log(`  sign digest:       ${b.signDigestHex}`);
      console.log(`  deployment bytes:  ${b.deploymentJsonBytes}`);
      if (!broadcast) {
        console.log('');
        console.log(`DRY RUN — no signature created, nothing submitted, no wallet-record change. Provisioning attempt ${attempt.attemptId} is recorded as 'prepared'; a re-run reuses this exact build.`);
        console.log('To broadcast, re-run this exact command with --broadcast:');
        console.log(`  node node_modules/tsx/dist/cli.mjs scripts/deploy-agent-credential.mts --wallet ${walletId} --identity ${identityFile} --crypto-params ${cryptoParamsFile} --credential-index ${credentialIndex} --recovery-key ${recoveryKey} --state-dir ${stateDir} --step 1 --expiry-seconds ${expiryLead}`);
        console.log('The broadcast asks you to type the expected account address exactly before it signs or submits.');
        return;
      }
      await confirmBroadcast(b.expectedAccountAddress);
      const signature = signer.signDigest(Uint8Array.from(Buffer.from(b.signDigestHex, 'hex')));
      const signatureHex = signature[0][0];
      // sendCredentialDeploymentTransaction expects the raw credential-deployment PAYLOAD (CDI + signatures only). The ForSubmission serializer returns the full block-item transaction and is rejected by the node.
      const serialized = serializeCredentialDeploymentPayload([signatureHex], b.deployment);
      const expectedHash = getCredentialDeploymentTransactionHash(b.deployment, [signatureHex]);
      console.log(`expected tx hash:  ${expectedHash}`);
      let txHash: unknown;
      try {
        txHash = await client.sendCredentialDeploymentTransaction(serialized, b.deployment.expiry);
      } catch (e) {
        // The submission threw. The transaction may or may not have
        // reached the node — but the recorded outcome is `failed`
        // (matching the wallet record), so a retry prepares fresh. If
        // the transaction DID reach the node despite the error, the
        // account may already exist: check the expected account on
        // CCDExplorer and resolve it with --confirm-tx <expected-hash>
        // (the hash printed above) instead of re-running.
        provisioningStore.transition(attempt.attemptId, 'failed', {
          reason: 'submission_failed',
          detail: `submission threw (${(e as Error)?.message ?? e}); expected hash ${expectedHash} — check the chain before retrying`,
        });
        manager.recordDeploymentStatus(walletId, 'failed', { reason: 'submission_failed' });
        fail(`credential deployment submission failed: ${(e as Error)?.message ?? e}`);
      }
      const returnedHash = String(txHash);
      console.log(`submitted tx hash: ${returnedHash}`);
      if (returnedHash.toLowerCase() !== expectedHash.toLowerCase()) {
        console.warn(`WARNING: returned hash differs from the precomputed hash (expected ${expectedHash}); tracking the returned hash.`);
      }
      // Record the submission IMMEDIATELY, before waiting for
      // finalization — a crash or a timeout must never lose the hash.
      const submitted = submitStep1Attempt(provisioningStore, attempt.attemptId, returnedHash);
      if (!submitted.ok) {
        console.warn(`WARNING: submitted tx ${returnedHash} but recording the submission failed (${submitted.reason}); the attempt stays 'prepared'. Resolve it with --confirm-tx ${returnedHash} before re-running.`);
        process.exit(2);
      }
      console.log('waiting for finalization (up to 120s) ...');
      const finalized = await waitFinalized(client, returnedHash);
      if (!finalized) {
        // Outcome unknown, NOT a failure: the transaction may still
        // finalize. The attempt is already `submitted` with the hash;
        // --confirm-tx (or a plain re-run) resolves it.
        console.log(`SUBMITTED but not finalized within 120s: ${returnedHash}`);
        console.log(`Provisioning attempt ${attempt.attemptId} is 'submitted'. Re-run to confirm and record the address: --confirm-tx ${returnedHash} --wallet ${walletId} --state-dir ${stateDir}`);
        process.exit(2);
      }
      // Finalized: resolve the submission against the chain (tx summary
      // type + the account existing at the expected address). The
      // wallet record is written first, then the attempt is confirmed.
      const outcome = await resolveSubmittedStep1(submitted.attempt);
      if (outcome.outcome === 'confirmed') return;
      if (outcome.outcome === 'failed') fail(`deployment failed: ${outcome.detail}`);
      process.exit(2);
    }

    // ── step 2: owner recovery credential (update-credentials) ───────
    if (!wallet.accountAddress) {
      fail(`wallet ${walletId} has no on-chain account yet; run step 1 first`);
    }
    const accountAddress = wallet.accountAddress;
    // ── identity-number pair consistency (step 2) ────────────────
    // The CLI --credential-index is the RECOVERY identity number. It
    // must match the wallet's durable pair: the wallet record's
    // recoveryIdentityCredentialIndex, else the confirmed attempt's,
    // else the deployed agent number + 1. A mismatch means the
    // operator is deploying a recovery credential for a different
    // provisioning than the one that created this account — refuse.
    // The agent identity number is the deployed account's number (the
    // wallet record's credentialIndex when set, else CLI - 1); it is
    // what step 2 records — NOT the recovery number.
    if (wallet.credentialIndex === 25) {
      fail(`wallet ${walletId} was deployed at identity credential number 25, which has no recovery identity number (25 + 1 = 26 is out of range) — this account can never get a recovery credential and can never become payment-ready. Do not deploy step 2 for it.`);
    }
    const agentIdentityNumber = wallet.credentialIndex ?? credentialIndex - 1;
    const durableRecoveryNumber =
      wallet.recoveryIdentityCredentialIndex ??
      provisioningStore.getConfirmedAttempt(walletId)?.recoveryIdentityCredentialIndex ??
      (wallet.credentialIndex !== null ? wallet.credentialIndex + 1 : null);
    if (durableRecoveryNumber !== null && durableRecoveryNumber !== credentialIndex) {
      fail(`--credential-index ${credentialIndex} does not match the wallet's reserved recovery identity number ${durableRecoveryNumber} (agent identity number ${agentIdentityNumber}). The pair is durable — re-run with the reserved recovery number.`);
    }
    if (durableRecoveryNumber === null) {
      console.log('WARNING: no durable identity-number pair is recorded for this wallet (no confirmed attempt, no recorded pair); the recovery identity number comes from --credential-index alone and was not verified against the allocation.');
    }
    // Pre-built CDI (Rust builder, address-bound): use the verified
    // existing-account CDI instead of rebuilding through the WASM V1
    // NoSeed path, which drops the address and is rejected by the node.
    const prebuiltCdiFile = typeof args['prebuilt-cdi'] === 'string' ? (args['prebuilt-cdi'] as string) : undefined;
    if (prebuiltCdiFile !== undefined && step !== 2) fail('--prebuilt-cdi is step 2 only');
    if (prebuiltCdiFile !== undefined) {
      const prebuiltMode = statSync(prebuiltCdiFile).mode & 0o777;
      if (prebuiltMode !== 0o600) fail('pre-built CDI file ' + prebuiltCdiFile + ' has mode ' + prebuiltMode.toString(8) + ' (must be 0600); run: chmod 600 ' + prebuiltCdiFile);
    }
    // Step 2 only: the credential hash (proof_acc_sk) must be signed by the
    // RECOVERY key, not the agent key — the node verifies it against the new
    // credential's public keys, and an agent-key signature is rejected as
    // InvalidCredentials (three broadcasts, ~1,383 CCD burned). Load the
    // recovery private key (0600 PEM) and verify the derived public key
    // matches --recovery-key, before building anything. The transaction
    // itself is still signed by the agent key (accountSigner below).
    const recoveryKeyFile = typeof args['recovery-key-file'] === 'string' ? (args['recovery-key-file'] as string) : undefined;
    if (recoveryKeyFile !== undefined && step !== 2) fail('--recovery-key-file is step 2 only');
    if (recoveryKeyFile === undefined) fail('--recovery-key-file is required for step 2 (0600 PEM with the recovery private key)');
    let recoverySigner: ReturnType<typeof loadRecoveryKeySigner>;
    try {
      recoverySigner = loadRecoveryKeySigner(recoveryKeyFile, recoveryKey);
    } catch (e) {
      fail((e as Error).message);
    }
    const recoveryBuilt = prebuiltCdiFile !== undefined
      ? buildRecoveryCredentialFromPrebuilt({
          prebuiltCdi: readJsonFile(prebuiltCdiFile, 'pre-built CDI'),
          identity,
          cryptographicParameters: cryptoParams,
          recoveryPublicKeyHex: recoveryKey,
          credentialIndex,
          agentCredentialIndex: credentialIndex - 1,
          usedCredentialIndexes: usedIndexes,
          accountAddress,
          network: TESTNET_CAIP2,
          genesisHash: TESTNET_GENESIS_HASH,
        })
      : buildRecoveryCredentialDeployment({
          identity,
          cryptographicParameters: cryptoParams,
          recoveryPublicKeyHex: recoveryKey,
          credentialIndex,
          agentCredentialIndex: credentialIndex - 1,
          usedCredentialIndexes: usedIndexes,
          accountAddress,
          network: TESTNET_CAIP2,
          genesisHash: TESTNET_GENESIS_HASH,
        });
    if (!recoveryBuilt.ok) {
      // A dry run records nothing; a broadcast-mode build refusal is a
      // failed deployment attempt and is recorded as such.
      if (broadcast) {
        const recorded = manager.recordDeploymentStatus(walletId, 'failed', { reason: recoveryBuilt.reason });
        if (!recorded.ok) console.warn(`WARNING: could not record the failed deployment: ${recorded.reason}`);
      }
      fail(`recovery credential build refused: ${recoveryBuilt.reason}${recoveryBuilt.detail ? ` — ${recoveryBuilt.detail}` : ''}`);
    }
    const r = recoveryBuilt.build;
    console.log('STEP 2 — owner recovery credential (Testnet)');
    console.log(`  wallet:            ${walletId}`);
    console.log(`  account:           ${accountAddress}`);
    console.log(`  recovery id num:   ${r.credentialIndex} (identity pair ${agentIdentityNumber}/${r.credentialIndex}; the ACCOUNT credential index is derived from the on-chain AccountInfo below, not from this number)`);
    console.log(`  sign digest:       ${r.signDigestHex}`);
    console.log('  (digest is signed by the RECOVERY key — the new credential owner; the transaction itself is signed by the account / agent key)');
    if (!broadcast) {
      console.log('');
      console.log('DRY RUN — no signature created, nothing submitted, no state changed.');
      console.log('To broadcast, re-run this exact command with --broadcast (the account must be FUNDED first — the update-credentials transaction is paid by the account itself):');
      console.log(`  node node_modules/tsx/dist/cli.mjs scripts/deploy-agent-credential.mts --wallet ${walletId} --identity ${identityFile} --crypto-params ${cryptoParamsFile} --credential-index ${credentialIndex} --recovery-key ${recoveryKey} --recovery-key-file ${recoveryKeyFile} --state-dir ${stateDir} --step 2 --expiry-seconds ${expiryLead}${prebuiltCdiFile !== undefined ? ` --prebuilt-cdi ${prebuiltCdiFile}` : ''}`);
      return;
    }
    // The account pays this transaction: it must hold a balance on chain.
    const onChain = await client.getAccountInfo(AccountAddress.fromBase58(accountAddress));
    // AccountInfo.accountAmount is a CcdAmount (microCcdAmount: bigint).
    const onChainAmount = (onChain as { accountAmount?: { microCcdAmount?: bigint } })?.accountAmount?.microCcdAmount;
    if (onChainAmount === undefined || onChainAmount <= 0n) {
      fail(`account ${accountAddress} holds no CCD on chain; fund it first (faucet or owner transfer)`);
    }
    // The ACCOUNT credential index (the ACCOUNT domain) is derived from
    // the on-chain AccountInfo — max(existing indexes) + 1 — never from
    // the identity number. The recovery credential is the account's
    // initial credential's successor: on a fresh account that is index
    // 1, whatever the identity number is. Fail closed on a malformed
    // or inconsistent account (no index 0, ambiguous keys, missing
    // credential ids) instead of guessing an index.
    const parsedAccount = parseAccountCredentials(accountAddress, onChain);
    if (!parsedAccount.ok) {
      fail(`account info for ${accountAddress} is malformed (${parsedAccount.reason}: ${parsedAccount.detail}) — refusing to build the update`);
    }
    const recoveryAccountIndex = nextAccountIndexFor(parsedAccount.account);
    if (!recoveryAccountIndex.ok) {
      fail(`cannot allocate an account credential index for ${accountAddress}: ${recoveryAccountIndex.reason}${recoveryAccountIndex.detail ? ` — ${recoveryAccountIndex.detail}` : ''} — refusing to build the update`);
    }
    console.log(`  account cred index: ${recoveryAccountIndex.index} (from the on-chain AccountInfo: max(existing indexes)+1; the identity number ${r.credentialIndex} is NOT the account index)`);
    // Idempotent re-run: check on chain (reusing the account info just
    // fetched) whether the recovery credential is already installed AND
    // verified. If so, repair the record if needed and exit WITHOUT
    // submitting — never deploy the same recovery credential twice.
    // A stale record (says installed, chain says missing) proceeds.
    // The verifier takes the agent credential's ACCOUNT index (always
    // 0), NOT the agent identity number.
    const preCheck = await verifyRecoveryCredential({
      accountAddress,
      expectedRecoveryPublicKeyHex: recoveryKey,
      agentCredentialIndex: AGENT_ACCOUNT_CREDENTIAL_INDEX,
      client: { getAccountInfo: async () => onChain },
    });
    if (preCheck.verified) {
      if (wallet.recoveryCredentialStatus !== 'verified') {
        manager.recordRecoveryStatus(walletId, 'verified');
      }
      if (wallet.deploymentStatus !== 'step2_deployed') {
        manager.recordDeploymentStatus(walletId, 'step2_deployed', {
          credentialIndex: agentIdentityNumber,
          threshold: 1,
          recoveryPublicKeyHex: recoveryKey,
          // The chain-derived id of the credential at account index 1
          // (the verifier just confirmed the expected key there) — not
          // the built CDI's id, which equals it only when the operator
          // re-ran with the same identity file as the original
          // deployment. The built CDI is the fallback (it cannot be
          // missing: the build produced it).
          recoveryCredentialId: parsedAccount.account.credentials.find((c) => c.index === AGENT_ACCOUNT_CREDENTIAL_INDEX + 1)?.credId ?? r.unsignedCdi.credId,
        });
      }
      console.log(`STEP 2 already done: recovery credential (identity number ${credentialIndex}, account index 1) is installed and VERIFIED on account ${accountAddress}.`);
      console.log('No new transaction was submitted.');
      return;
    }
    if (
      preCheck.reason === 'recovery_key_mismatch' ||
      preCheck.reason === 'threshold_mismatch' ||
      preCheck.reason === 'ambiguous_account_info' ||
      preCheck.reason === 'ambiguous_credential_keys' ||
      preCheck.reason === 'account_mismatch' ||
      preCheck.reason === 'invalid_input'
    ) {
      fail(
        `recovery credential state on chain blocks step 2: ${preCheck.reason} ` +
          `(credentials=${preCheck.evidence.credentialCount} threshold=${preCheck.evidence.threshold} indexes=[${preCheck.evidence.credentialIndexes.join(',')}]); resolve it before deploying — refusing to submit`,
      );
    }
    // Non-canonical index: the recovery key is on chain but NOT at the
    // canonical account index 1 — e.g. an older build wrote the
    // identity number as the account index. Do NOT submit a second
    // credential: record the installed one (with the chain-derived id)
    // and tell the operator to remove the old credential before
    // re-running step 2. (A key at index 0 is the agent credential
    // itself — that pathological case falls through to the submission
    // below, it is not a recovery credential.)
    const onChainRecovery = findCredentialByPublicKey(parsedAccount.account, recoveryKey);
    if (onChainRecovery !== null && onChainRecovery.index !== AGENT_ACCOUNT_CREDENTIAL_INDEX) {
      manager.recordDeploymentStatus(walletId, 'step2_deployed', {
        credentialIndex: agentIdentityNumber,
        threshold: 1,
        recoveryPublicKeyHex: recoveryKey,
        recoveryCredentialId: onChainRecovery.credId,
      });
      manager.recordRecoveryStatus(walletId, 'installed');
      console.log(`STEP 2 already done (non-canonical index): the recovery key is on account ${accountAddress} at account credential index ${onChainRecovery.index}, not the canonical index 1.`);
      console.log('No new transaction was submitted. The credential is recorded as installed, NOT verified — verification expects it at account index 1. Remove the credential at the non-canonical index first (update-credentials with removeCredentialIds), then re-run step 2 to install it at index 1.');
      return;
    }
    // 'insufficient_credentials' / 'recovery_credential_missing': the
    // credential is not on chain yet — proceed with the deployment.
    // ('account_not_found' / 'account_info_unavailable' cannot occur
    // here: the account info was just fetched successfully.)
    await confirmBroadcast(accountAddress);
    const recoverySignature = recoverySigner.signDigest(Uint8Array.from(Buffer.from(r.signDigestHex, 'hex')));
    const recoverySignatureHex = recoverySignature[0][0];
    const signedCredential = assembleSignedRecoveryCredential(r.unsignedCdi, recoverySignatureHex);
    const payload = {
      // The account index comes from the on-chain AccountInfo
      // (max(existing indexes)+1), NOT from the identity number.
      // The recovery CDI's identity number (r.credentialIndex) is
      // inside the signed credential itself — it is not the payload
      // index.
      newCredentials: [{ index: recoveryAccountIndex.index, cdi: signedCredential }],
      removeCredentialIds: [] as string[],
      threshold: 1,
    };
    const handler = getAccountTransactionHandler(AccountTransactionType.UpdateCredentials);
    const currentCredentialCount = BigInt(parsedAccount.account.credentials.length);
    const baseEnergy = handler.getBaseEnergyCost({ ...payload, currentNumberOfCredentials: currentCredentialCount });
    const getNextNonce = createGrpcNonceProvider({ host: nodeHost, port: nodePort, network: TESTNET_CAIP2 });
    const nonce = await getNextNonce(accountAddress);
    const txExpiry = Math.floor(Date.now() / 1000) + expiryLead;
    const tx = Transaction.updateCredentials(payload, currentCredentialCount).addMetadata({
      sender: AccountAddress.fromBase58(accountAddress),
      nonce: SequenceNumber.fromUnwrappedJSON(nonce),
      expiry: TransactionExpiry.fromEpochSeconds(txExpiry),
    });
    // updateCredentials() already set executionEnergyAmount from the handler's
    // getBaseEnergyCost({ ...payload, currentNumberOfCredentials: <on-chain count> }); the
    // metadata type carries sender/nonce/expiry only.
    // SDK v12: toJSON() of a Builder has no 'version' key, so the
    // signableFromJSON(toJSON(tx)) round-trip throws. Builder.build()
    // returns the SignableV0 directly (Configured -> SignableV0).
    const signable = tx.build();
    // The SDK returns an Energy class instance (.value is the bigint).
    const totalEnergy = Transaction.getEnergyCost(signable);
    const totalEnergyBig = energyToBigint(totalEnergy);
    if (totalEnergyBig > maxEnergy) {
      fail(`update-credentials total energy ${totalEnergyBig} NRG exceeds the authorized figure ${maxEnergy} NRG — refusing to submit`);
    }
    console.log(`  total energy:      ${totalEnergyBig} NRG (base ${baseEnergy})`);
    console.log(`  nonce:             ${nonce}`);
    console.log(`  expiry:            ${iso(txExpiry)} (${txExpiry})`);
    const accountSigner = {
      async sign(digest: ArrayBuffer) {
        return signer.signDigest(new Uint8Array(digest));
      },
      getSignatureCount() {
        return 1n;
      },
    };
    const finalizedTx = await Transaction.signAndFinalize(signable, accountSigner as never);
    let txHash2: unknown;
    try {
      txHash2 = await client.sendTransaction(finalizedTx);
    } catch (e) {
      manager.recordDeploymentStatus(walletId, 'failed', { reason: 'submission_failed' });
      fail(`recovery credential submission failed: ${(e as Error)?.message ?? e}`);
    }
    const returnedHash2 = String(txHash2);
    console.log(`submitted tx hash: ${returnedHash2}`);
    console.log('waiting for finalization (up to 120s) ...');
    const finalized2 = await waitFinalized(client, returnedHash2);
    if (!finalized2) {
      // Outcome unknown, NOT a failure: the transaction may still
      // finalize. The recovery status becomes 'pending' (submitted, not
      // confirmed) — never 'installed' and never 'verified' — until a
      // later chain check resolves it.
      manager.recordRecoveryStatus(walletId, 'pending');
      console.log(`SUBMITTED but not finalized within 120s: ${returnedHash2}`);
      console.log('Recovery status recorded as pending. Check the transaction on CCDExplorer; re-running step 2 re-checks the chain and skips the re-submit if the credential landed.');
      process.exit(2);
    }
    const step2Recorded = manager.recordDeploymentStatus(walletId, 'step2_deployed', {
      // The AGENT identity number — the recovery number (r.credentialIndex)
      // would corrupt the wallet's identity pair (see the index-25 bug).
      credentialIndex: agentIdentityNumber,
      threshold: 1,
      recoveryPublicKeyHex: recoveryKey,
      recoveryCredentialId: r.unsignedCdi.credId,
    });
    if (!step2Recorded.ok) {
      fail(`recovery credential finalized but recording the deployment status failed: ${step2Recorded.reason}`);
    }
    const installedRecorded = manager.recordRecoveryStatus(walletId, 'installed');
    if (!installedRecorded.ok) {
      fail(`recovery credential finalized but recording the recovery status failed: ${installedRecorded.reason}`);
    }
    console.log(`FINALIZED: recovery credential (identity number ${r.credentialIndex}, account index ${recoveryAccountIndex.index}) is on account ${accountAddress}.`);
    // Automatic on-chain verification: 'installed' is NOT payment-ready
    // until the credential is verified against the expected public key.
    let verification: Awaited<ReturnType<typeof verifyRecoveryCredential>> | null = null;
    try {
      const fresh = await client.getAccountInfo(AccountAddress.fromBase58(accountAddress));
      verification = await verifyRecoveryCredential({
        accountAddress,
        expectedRecoveryPublicKeyHex: recoveryKey,
        agentCredentialIndex: AGENT_ACCOUNT_CREDENTIAL_INDEX,
        client: { getAccountInfo: async () => fresh },
      });
    } catch (e) {
      console.warn(`WARNING: post-step-2 verification could not reach the node (${(e as Error)?.message ?? e}); recovery status stays 'installed', NOT verified. Re-run step 2 to verify (it will detect the installed credential and not re-submit).`);
    }
    if (verification !== null) {
      if (verification.verified) {
        const verifiedRecorded = manager.recordRecoveryStatus(walletId, 'verified');
        if (!verifiedRecorded.ok) {
          console.warn(`WARNING: recovery credential verified on chain but recording 'verified' failed: ${verifiedRecorded.reason}`);
        } else {
          console.log(`VERIFIED: recovery credential (identity number ${r.credentialIndex}, account index ${recoveryAccountIndex.index}) on account ${accountAddress} carries the expected owner recovery public key (threshold 1, ${verification.evidence.credentialCount} credentials).`);
        }
      } else {
        console.warn(
          `WARNING: step-2 transaction finalized but on-chain verification says otherwise: ${verification.reason} ` +
            `(credentials=${verification.evidence.credentialCount} threshold=${verification.evidence.threshold} indexes=[${verification.evidence.credentialIndexes.join(',')}] matchesExpected=${verification.evidence.matchesExpected}). ` +
            `Recovery status stays 'installed', NOT verified — investigate before relying on it.`,
        );
      }
    }
    console.log('The owner can now recover the account (rotate credential 0) with the recovery key if the agent key is ever compromised.');
  } finally {
    provisioningStore.close();
    closeState();
  }
}

main().catch((e) => {
  console.error(`deploy-agent-credential: ${(e as Error)?.message ?? e}`);
  process.exit(1);
});
