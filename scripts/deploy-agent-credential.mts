#!/usr/bin/env node
/**
 * Deploy an agent credential to Concordium Testnet, in two steps.
 *
 * Step 1 (default): build a credential deployment for a provisioned
 * agent wallet (identity credential index N), sign its digest with
 * the agent key (the vault key the wallet record is bound to), and
 * submit it as a credential deployment transaction. The step-1 fee
 * is exactly 0 CCD — a credential deployment costs no fee.
 *
 * Step 2 (`--step 2`): after step 1 is confirmed on chain AND the
 * new account is funded, add the owner recovery credential (index
 * N+1) to the new account with an UpdateCredentials transaction.
 * Step 2 is paid by the new account itself, so it refuses when the
 * account balance is zero.
 *
 * DRY-RUN IS THE DEFAULT. Without `--live` the script only builds
 * the deployment and prints it: no store write, no signature, no
 * submit, no prompt, no vault unlock. `--live` opts into the submit
 * path, and even then nothing is submitted until the operator types
 * the exact word `YES` at an interactive prompt after reading the
 * printed deployment. There is no `--yes` flag and no way to confirm
 * non-interactively: a deployment must never be submitted by a
 * pipeline that did not show it to the operator first.
 *
 * Identity input (operator-supplied, 0600) and the cryptographic
 * parameters file are read from disk and validated; their contents
 * are never printed, logged, or copied anywhere. This script never
 * writes on Mainnet: `--network` must be the Testnet CAIP-2 id.
 *
 * Usage (step 1, dry run — the safe first command):
 *   node scripts/deploy-agent-credential.mts \
 *     --wallet w_... --agent-id 1004 \
 *     --owner 4dWn8miA... \
 *     --identity /path/to/identity.json \
 *     --crypto-params /path/to/crypto-params.json \
 *     --credential-index 0 --recovery-key <64 hex> \
 *     --state-dir /path/to/state
 *
 * Live step 1 adds `--live`; step 2 adds `--step 2 --live` (and
 * requires the account already funded — fund it between the runs).
 *
 * Run: node scripts/deploy-agent-credential.mts --help
 */

import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  AccountAddress,
  AccountTransactionV0,
  Transaction,
  TransactionExpiry,
} from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import {
  getCredentialDeploymentTransactionHash,
  serializeCredentialDeploymentTransactionForSubmission,
} from '@concordium/web-sdk/wasm';
import {
  assembleSignedRecoveryCredential,
  buildAgentCredentialDeployment,
  buildCredentialUpdate,
  buildRecoveryCredentialDeployment,
  TESTNET_CAIP2,
  TESTNET_GENESIS_HASH,
  validateCryptographicParameters,
  validateIdentityInput,
} from '../src/pairing/agentCredentialDeployment.js';
import {
  confirmStep1Attempt,
  prepareStep1Attempt,
  provisioningDbPath,
  ProvisioningStore,
} from '../src/pairing/agentProvisioning.js';
import { AgenticWalletManager } from '../src/pairing/agenticWallet.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { promptHidden, promptLine } from '../src/pairing/ttyPrompt.js';
import { VaultKeyStore } from '../src/pairing/embeddedVault.js';
import { WalletStore } from '../src/pairing/walletStore.js';

const REPO_ROOT = new URL('..', import.meta.url).pathname;
const CONFIRM_WORD = 'YES';
const POLL_INTERVAL_MS = 15_000;
const POLL_MAX_ATTEMPTS = 40; // ~10 minutes

// ─── CLI ────────────────────────────────────────────────────────────────────

function parseArgs(argv: string[]): Record<string, string> {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--live') {
      args['live'] = '1';
      continue;
    }
    if (arg === '--help') {
      args['help'] = '1';
      continue;
    }
    if (arg === '--no-tls') {
      args['no-tls'] = '1';
      continue;
    }
    if (!arg.startsWith('--')) throw new Error(`unexpected argument: ${arg}`);
    const key = arg.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`--${key} needs a value`);
    args[key] = value;
    i++;
  }
  return args;
}

function required(args: Record<string, string>, key: string): string {
  const value = args[key];
  if (value === undefined || value === '') {
    console.error(`missing required flag: --${key}`);
    process.exit(2);
  }
  return value;
}

function parseIndex(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 25) {
    console.error(`--${flag} must be an integer 0..25, got '${raw}'`);
    process.exit(2);
  }
  return n;
}

function usage(): void {
  console.log(`deploy-agent-credential.mts — deploy an agent credential (Testnet only)

DRY-RUN IS THE DEFAULT. Add --live to submit, and type YES at the prompt.

  --wallet <id>            wallet id of the provisioned agent wallet (required)
  --agent-id <n>           agent token id (default 1004)
  --owner <address>        owner wallet address, base58 (required)
  --network <caip2>        default ${TESTNET_CAIP2} (only Testnet is accepted)
  --identity <path>        identity input JSON, mode 0600 (required)
  --crypto-params <path>   cryptographic parameters JSON (required)
  --credential-index <0-25> identity credential index of the agent credential (required)
  --recovery-key <64 hex> owner recovery PUBLIC key (required)
  --state-dir <dir>        state dir holding provisioning.db (required)
  --wallet-db <path>       default \$AGENTTRUST_WALLET_DB or <state-dir>/wallets.db
  --vault-dir <path>       default \$AGENTTRUST_VAULT_DIR or <repo>/agent-vault
  --used-indexes <csv>     identity numbers the operator knows are used (default '')
  --expiry-seconds <n>     tx expiry window, 60..86400 (default 3600)
  --node-host <host>       default grpc.testnet.concordium.com
  --node-port <n>          default 20000
  --no-tls                 use a plaintext node connection (local node only)
  --step <1|2>             1 = credential deployment, 2 = add recovery credential (default 1)
  --live                   submit path (still requires typing YES at the prompt)

Exit codes: 0 = done (or dry run printed, or operator aborted at the prompt),
1 = failed / unknown outcome (reconcile before retrying), 2 = usage / input error.`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isHex64(s: string): boolean {
  return /^[0-9a-fA-F]{64}$/.test(s);
}

// ─── main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args['help'] !== undefined) {
    usage();
    return;
  }
  const live = args['live'] === '1';
  const step = Number(args['step'] ?? '1');
  if (step !== 1 && step !== 2) {
    console.error('--step must be 1 or 2');
    process.exit(2);
  }

  const walletId = required(args, 'wallet');
  const agentId = args['agent-id'] ?? '1004';
  const ownerWalletAddress = required(args, 'owner');
  const network = args['network'] ?? TESTNET_CAIP2;
  if (network !== TESTNET_CAIP2) {
    console.error(`refusing: only Testnet (${TESTNET_CAIP2}) is accepted, got '${network}'`);
    process.exit(2);
  }
  const identityPath = required(args, 'identity');
  const cryptoParamsPath = required(args, 'crypto-params');
  const credentialIndex = parseIndex(required(args, 'credential-index'), 'credential-index');
  const recoveryKey = required(args, 'recovery-key');
  if (!isHex64(recoveryKey)) {
    console.error('--recovery-key must be 64 hex characters (owner recovery PUBLIC key)');
    process.exit(2);
  }
  const stateDir = required(args, 'state-dir');
  const walletDbPath = args['wallet-db'] ?? process.env.AGENTTRUST_WALLET_DB ?? join(stateDir, 'wallets.db');
  const vaultDir = args['vault-dir'] ?? process.env.AGENTTRUST_VAULT_DIR ?? join(REPO_ROOT, 'agent-vault');
  const expirySeconds = Number(args['expiry-seconds'] ?? '3600');
  if (!Number.isInteger(expirySeconds) || expirySeconds < 60 || expirySeconds > 86400) {
    console.error('--expiry-seconds must be an integer 60..86400');
    process.exit(2);
  }
  const nodeHost = (args['node-host'] ?? 'grpc.testnet.concordium.com').replace(/^https?:\/\//, '');
  const nodePort = Number(args['node-port'] ?? '20000');
  const useTls = args['no-tls'] !== '1';
  const usedIndexes = (args['used-indexes'] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => Number(s));
  if (usedIndexes.some((n) => !Number.isInteger(n) || n < 0 || n > 25)) {
    console.error('--used-indexes must be a comma list of integers 0..25');
    process.exit(2);
  }

  // 1. Identity input: 0600 only, contents never printed.
  let identityStat;
  try {
    identityStat = statSync(identityPath);
  } catch {
    console.error(`identity file not found: ${identityPath}`);
    process.exit(2);
  }
  if ((identityStat.mode & 0o777) !== 0o600) {
    console.error(`refusing: identity file must be mode 0600, got 0o${(identityStat.mode & 0o777).toString(8)}`);
    process.exit(2);
  }
  let identity: unknown;
  let cryptoParams: unknown;
  try {
    identity = JSON.parse(readFileSync(identityPath, 'utf8')) as unknown;
  } catch {
    console.error('identity file is not valid JSON');
    process.exit(2);
  }
  try {
    cryptoParams = JSON.parse(readFileSync(cryptoParamsPath, 'utf8')) as unknown;
  } catch {
    console.error('crypto-params file is not valid JSON');
    process.exit(2);
  }
  const identityReason = validateIdentityInput(identity);
  if (identityReason !== null) {
    console.error(`identity input refused: ${identityReason}`);
    process.exit(2);
  }
  const paramsReason = validateCryptographicParameters(cryptoParams, TESTNET_GENESIS_HASH);
  if (paramsReason !== null) {
    console.error(`crypto-params refused: ${paramsReason}`);
    process.exit(2);
  }
  try {
    AccountAddress.fromBase58(ownerWalletAddress);
  } catch {
    console.error(`--owner is not a valid Concordium account address: ${ownerWalletAddress}`);
    process.exit(2);
  }

  // 2. Wallet record + used-number collision check (durable store is
  // the source of truth; the operator's --used-indexes is checked
  // against it, never trusted alone).
  const walletStore = new WalletStore({ path: walletDbPath });
  const record = walletStore.get(walletId);
  if (!record) {
    console.error(`wallet not found in ${walletDbPath}: ${walletId}`);
    process.exit(2);
  }
  if (record.agentId !== agentId) {
    console.error(`wallet agent mismatch: record is ${record.agentId}, --agent-id is ${agentId}`);
    process.exit(2);
  }
  if (record.ownerWalletAddress !== ownerWalletAddress) {
    console.error('wallet owner mismatch: record owner differs from --owner');
    process.exit(2);
  }
  if (record.network !== network) {
    console.error(`wallet network mismatch: record is ${record.network}, --network is ${network}`);
    process.exit(2);
  }
  if (record.status === 'revoked') {
    console.error('wallet is revoked — refusing');
    process.exit(2);
  }
  const agentPublicKeyHex = record.signingPublicKeyHex;
  if (!isHex64(agentPublicKeyHex)) {
    console.error('wallet record has no valid agent signing public key');
    process.exit(2);
  }

  const provStore = new ProvisioningStore({ path: provisioningDbPath(stateDir) });
  const used = new Set<number>(provStore.usedIdentityNumbers(ownerWalletAddress, network, { excludeWalletId: walletId }));
  for (const n of usedIndexes) used.add(n);
  if (used.has(credentialIndex) || used.has(credentialIndex + 1)) {
    console.error(
      `identity credential ${credentialIndex} (or its recovery pair ${credentialIndex + 1}) is already used for this owner — refusing (used: ${[...used].sort((a, b) => a - b).join(', ')})`,
    );
    process.exit(2);
  }
  if (credentialIndex === 25) {
    console.error('credential index 25 has no recovery pair (index 26 does not exist) — refusing');
    process.exit(2);
  }

  const client = new ConcordiumGRPCNodeClient(
    nodeHost,
    nodePort,
    useTls ? credentials.createSsl() : credentials.createInsecure(),
  );

  const buildInput = {
    walletId,
    agentId,
    ownerWalletAddress,
    network,
    genesisHash: TESTNET_GENESIS_HASH,
    agentPublicKeyHex,
    credentialIndex,
    recoveryPublicKeyHex: recoveryKey.toLowerCase(),
    identity: identity as Parameters<typeof buildAgentCredentialDeployment>[0]['identity'],
    cryptographicParameters: cryptoParams as Parameters<typeof buildAgentCredentialDeployment>[0]['cryptographicParameters'],
    expiryEpochSeconds: Math.floor(Date.now() / 1000) + expirySeconds,
  };

  if (step === 1) {
    await runStep1({ live, buildInput, walletStore, provStore, client, vaultDir, expirySeconds, agentId, ownerWalletAddress, network, walletId });
  } else {
    await runStep2({ live, walletId, agentId, ownerWalletAddress, network, credentialIndex, recoveryKey, identity, cryptoParams, expirySeconds, walletStore, provStore, client, vaultDir });
  }
}

// ─── step 1 ─────────────────────────────────────────────────────────────────

async function runStep1(ctx: {
  live: boolean;
  buildInput: Parameters<typeof buildAgentCredentialDeployment>[0];
  walletStore: WalletStore;
  provStore: ProvisioningStore;
  client: ConcordiumGRPCNodeClient;
  vaultDir: string;
  expirySeconds: number;
  agentId: string;
  ownerWalletAddress: string;
  network: string;
  walletId: string;
}): Promise<void> {
  const { live, buildInput, walletStore, provStore, client } = ctx;

  if (!live) {
    // Dry run: build only. No store write, no signature, no submit.
    const build = buildAgentCredentialDeployment(buildInput);
    if (!build.ok) {
      console.error(`build refused: ${build.reason} — ${build.detail ?? ''}`);
      process.exit(1);
    }
    printStep1(build);
    console.log('\nDRY RUN — nothing submitted, nothing recorded. Add --live to submit (typed YES required).');
    return;
  }

  // Live: prepare the attempt first (recorded, idempotent — a second
  // run with the same inputs reuses the prepared attempt instead of
  // consuming a second identity number).
  const prepared = prepareStep1Attempt(ctx.provStore, {
    walletId: ctx.walletId,
    agentId: ctx.agentId,
    ownerWalletAddress: ctx.ownerWalletAddress,
    network: ctx.network,
    buildInput: ctx.buildInput,
    now: () => Date.now(),
  });
  if (!prepared.ok) {
    console.error(`prepare refused: ${prepared.reason} — ${prepared.detail ?? ''}`);
    process.exit(1);
  }
  const { attempt, build } = prepared;
  console.log(prepared.reused ? `reusing prepared attempt ${attempt.attemptId}` : `prepared attempt ${attempt.attemptId}`);
  printStep1(build);

  if (!process.stdin.isTTY) {
    console.error('refusing: --live requires an interactive terminal for the YES confirmation');
    process.exit(2);
  }
  const answer = await promptLine(`\nType ${CONFIRM_WORD} to submit this step-1 credential deployment (anything else aborts): `);
  if (answer !== CONFIRM_WORD) {
    console.log('aborted by operator — nothing submitted. The prepared attempt stays recorded; re-run to resume.');
    return;
  }

  // Vault unlock + sign (binding checks + permission gate apply).
  const passphrase = await promptHidden('Vault passphrase: ');
  if (passphrase === null || passphrase === '') {
    console.error('no vault passphrase given — aborting, nothing submitted');
    process.exit(2);
  }
  const vault = new VaultKeyStore(ctx.vaultDir);
  vault.unlock(passphrase);
  const manager = new AgenticWalletManager({
    store: ctx.walletStore,
    keyStore: vault,
    permissions: new PermissionManager(),
    pairingStore: new PairingStore(),
  });
  const signed = manager.signDigest({
    walletId: ctx.walletId,
    agentId: ctx.agentId,
    ownerWalletAddress: ctx.ownerWalletAddress,
    network: ctx.network,
    digest: Buffer.from(build.signDigestHex, 'hex'),
    params: { context: 'credential-deployment' },
  });
  if (!signed.ok) {
    console.error(`signing refused: ${signed.reason} — nothing submitted`);
    process.exit(1);
  }
  const sigHex = signed.signature[0][0];
  if (!/^[0-9a-fA-F]{128}$/.test(sigHex)) {
    console.error('signing produced a malformed signature — aborting, nothing submitted');
    process.exit(1);
  }

  const rawPayload = serializeCredentialDeploymentTransactionForSubmission(build.deployment, [sigHex]);
  const localHash = getCredentialDeploymentTransactionHash(build.deployment, [sigHex]).toLowerCase();
  let nodeHash: string;
  try {
    nodeHash = String(await client.sendCredentialDeploymentTransaction(rawPayload, TransactionExpiry.fromEpochSeconds(build.expiryEpochSeconds))).toLowerCase();
  } catch (e) {
    // Submit-throw ambiguity: the node may have received the tx. The
    // attempt stays 'prepared' and the operator reconciles by tx hash
    // before any retry — a blind resubmit could double-deploy.
    console.error(`submit threw (${(e as Error).message}) — outcome unknown. Do NOT blindly retry: reconcile by the local hash ${localHash} first.`);
    process.exit(1);
  }
  if (nodeHash !== localHash) {
    console.error(`node hash ${nodeHash} != local hash ${localHash} — outcome unknown. Reconcile before retrying.`);
    process.exit(1);
  }
  console.log(`submitted step-1 tx ${nodeHash}`);
  ctx.provStore.transition(attempt.attemptId, 'submitted', { txHash: nodeHash, detail: `submitted tx ${nodeHash}` });

  // Poll confirmation (bounded): the attempt only becomes 'confirmed'
  // after the node finalizes the account creation AND the account
  // exists at the expected address.
  for (let i = 0; i < POLL_MAX_ATTEMPTS; i++) {
    const outcome = await confirmStep1Attempt(client, ctx.provStore.getAttempt(attempt.attemptId)!);
    if (outcome.outcome === 'confirmed') {
      ctx.provStore.transition(attempt.attemptId, 'confirmed', { detail: outcome.detail });
      manager.recordDeploymentStatus(ctx.walletId, 'step1_deployed', {
        credentialIndex: buildInput.credentialIndex,
        threshold: 1,
        recoveryPublicKeyHex: buildInput.recoveryPublicKeyHex,
        agentCredentialId: build.credentialId,
      });
      manager.recordFunding(ctx.walletId, 0n, build.expectedAccountAddress);
      console.log(`\nSTEP 1 CONFIRMED: account ${build.expectedAccountAddress} exists on chain (tx ${nodeHash}).`);
      console.log(`Fund the new account, then run step 2: --step 2 --live (same flags). Step 2 is paid by the new account itself.`);
      return;
    }
    if (outcome.outcome === 'failed') {
      ctx.provStore.transition(attempt.attemptId, 'failed', { reason: outcome.reason ?? 'deployment_rejected_on_chain', detail: outcome.detail });
      manager.recordDeploymentStatus(ctx.walletId, 'failed', { reason: outcome.reason ?? 'deployment_rejected_on_chain' });
      console.error(`step 1 FAILED on chain: ${outcome.detail}`);
      process.exit(1);
    }
    if (outcome.outcome === 'unknown' && outcome.reason === 'ambiguous_confirmation') {
      ctx.provStore.transition(attempt.attemptId, 'unknown', { reason: outcome.reason, detail: outcome.detail });
      console.error(`step 1 outcome UNKNOWN: ${outcome.detail} — reconcile before retrying.`);
      process.exit(1);
    }
    // pending or transient-unavailable: keep polling.
    if (i < POLL_MAX_ATTEMPTS - 1) await sleep(POLL_INTERVAL_MS);
  }
  ctx.provStore.transition(attempt.attemptId, 'unknown', { reason: 'confirmation_timeout', detail: `tx ${nodeHash} did not finalize within ${POLL_MAX_ATTEMPTS * POLL_INTERVAL_MS / 1000}s — reconcile by tx hash before retrying` });
  console.error(`confirmation timed out for tx ${nodeHash} — outcome unknown. Reconcile before retrying.`);
  process.exit(1);
}

function printStep1(build: Extract<ReturnType<typeof buildAgentCredentialDeployment>, { ok: true }>): void {
  console.log(`step-1 deployment (wallet ${build.walletId ?? ''}):
  expected account address : ${build.expectedAccountAddress}
  credential id            : ${build.credentialId}
  credential index         : ${build.credentialIndex}
  recovery identity index  : ${build.credentialIndex + 1}
  expiry (epoch seconds)   : ${build.expiryEpochSeconds}
  block energy (NRG)       : ${build.blockEnergyNRG}
  transaction fee          : ${build.transactionFeeMicroCcd} microCCD (credential deployment costs no fee)
  sign digest (hex)        : ${build.signDigestHex}`);
}

// ─── step 2 ─────────────────────────────────────────────────────────────────

async function runStep2(ctx: {
  live: boolean;
  walletId: string;
  agentId: string;
  ownerWalletAddress: string;
  network: string;
  credentialIndex: number;
  recoveryKey: string;
  identity: unknown;
  cryptoParams: unknown;
  expirySeconds: number;
  walletStore: WalletStore;
  provStore: ProvisioningStore;
  client: ConcordiumGRPCNodeClient;
  vaultDir: string;
}): Promise<void> {
  const { live, walletId, agentId, ownerWalletAddress, network, credentialIndex, recoveryKey, identity, cryptoParams, expirySeconds, walletStore, provStore, client } = ctx;
  const recoveryIndex = credentialIndex + 1;
  const confirmed = provStore.getConfirmedAttempt(walletId);
  if (!confirmed) {
    console.error(`no confirmed step-1 attempt for wallet ${walletId} — run step 1 first and fund the account`);
    process.exit(2);
  }
  const accountAddress = confirmed.expectedAccountAddress;
  const record = walletStore.get(walletId);
  if (!record || record.accountAddress !== accountAddress) {
    console.error(`wallet record has no account address matching the confirmed attempt (${accountAddress}) — repair the record before step 2`);
    process.exit(2);
  }

  // Chain state: current credentials + nonce + balance. Step 2 is
  // paid by the new account itself — refuse on a zero balance.
  let info;
  try {
    info = await client.getAccountInfo(accountAddress);
  } catch {
    console.error(`node read failed for account ${accountAddress}`);
    process.exit(1);
  }
  if (info === null) {
    console.error(`account ${accountAddress} is not on chain — step 1 was not confirmed`);
    process.exit(1);
  }
  const balanceMicroCcd = info.accountAmount.microCcdAmount;
  if (balanceMicroCcd <= 0n) {
    console.error(`account ${accountAddress} has balance 0 — fund it before step 2 (step 2 is paid by the account itself)`);
    process.exit(2);
  }
  const currentCredentials = Object.values(info.accountCredentials);
  const nextNonce = await client.getNextAccountNonce(AccountAddress.fromBase58(accountAddress));
  const expiryEpochSeconds = Math.floor(Date.now() / 1000) + expirySeconds;

  const recoveryBuild = buildRecoveryCredentialDeployment({
    identity: identity as Parameters<typeof buildRecoveryCredentialDeployment>[0]['identity'],
    cryptographicParameters: cryptoParams as Parameters<typeof buildRecoveryCredentialDeployment>[0]['cryptographicParameters'],
    recoveryPublicKeyHex: recoveryKey.toLowerCase(),
    credentialIndex: recoveryIndex,
    agentCredentialIndex: credentialIndex,
    accountAddress,
    network,
    genesisHash: TESTNET_GENESIS_HASH,
    expiryEpochSeconds,
  });
  if (!recoveryBuild.ok) {
    console.error(`recovery credential build refused: ${recoveryBuild.reason} — ${recoveryBuild.detail ?? ''}`);
    process.exit(1);
  }

  console.log(`step-2 recovery credential (unsigned):
  account                  : ${accountAddress}
  agent credential index   : ${credentialIndex}
  recovery credential index: ${recoveryIndex}
  recovery credential id   : ${recoveryBuild.unsignedCdi.credId}
  current credentials      : ${currentCredentials.length} (indexes ${Object.keys(info.accountCredentials).join(', ')})
  next nonce               : ${nextNonce.nonce.toString()}
  account balance          : ${balanceMicroCcd} microCCD
  expiry (epoch seconds)   : ${expiryEpochSeconds}
  recovery sign digest     : ${recoveryBuild.signDigestHex}`);

  if (!live) {
    console.log('\nDRY RUN — nothing submitted, nothing recorded. The credential update itself is built only after the recovery digest is signed (live mode). Add --live to continue.');
    return;
  }
  if (!process.stdin.isTTY) {
    console.error('refusing: --live requires an interactive terminal for the YES confirmation');
    process.exit(2);
  }

  const passphrase = await promptHidden('Vault passphrase: ');
  if (passphrase === null || passphrase === '') {
    console.error('no vault passphrase given — aborting, nothing submitted');
    process.exit(2);
  }
  const vault = new VaultKeyStore(ctx.vaultDir);
  vault.unlock(passphrase);
  const manager = new AgenticWalletManager({
    store: walletStore,
    keyStore: vault,
    permissions: new PermissionManager(),
    pairingStore: new PairingStore(),
  });

  // The recovery digest is signed locally here only so the full
  // update can be built and printed for the operator. A signature is
  // not a submission: nothing leaves this machine and nothing lands
  // on chain before the YES gate below, and aborting afterwards has
  // no on-chain effect.
  const recoverySigned = manager.signDigest({
    walletId,
    agentId,
    ownerWalletAddress,
    network,
    digest: Buffer.from(recoveryBuild.signDigestHex, 'hex'),
    params: { context: 'credential-deployment-step2' },
  });
  if (!recoverySigned.ok) {
    console.error(`recovery signing refused: ${recoverySigned.reason} — nothing submitted`);
    process.exit(1);
  }
  const signedCdi = assembleSignedRecoveryCredential(recoveryBuild.unsignedCdi, recoverySigned.signature[0][0]);
  const updateBuild = buildCredentialUpdate({
    accountAddress,
    agentCredentialIndex: credentialIndex,
    recoveryCredentialIndex: recoveryIndex,
    currentCredentials,
    newCredentials: [{ index: recoveryIndex, cdi: signedCdi }],
    newThreshold: 1,
    chain: { nonce: nextNonce.nonce, expiryEpochSeconds, currentNumberOfCredentials: BigInt(currentCredentials.length) },
    network,
    genesisHash: TESTNET_GENESIS_HASH,
    expectedSigningCredentialIndex: credentialIndex,
  });
  if (!updateBuild.ok) {
    console.error(`credential update build refused: ${updateBuild.reason} — ${updateBuild.detail ?? ''}`);
    process.exit(1);
  }

  console.log(`step-2 credential update:
  update energy (NRG)      : ${updateBuild.totalEnergyNRG}
  update sign digest       : ${updateBuild.signDigestHex}`);

  const answer = await promptLine(`\nType ${CONFIRM_WORD} to submit this step-2 credential update (anything else aborts): `);
  if (answer !== CONFIRM_WORD) {
    console.log('aborted by operator — nothing submitted.');
    return;
  }

  // Sign the update digest and assemble the finalized transaction.
  const updateSigned = manager.signDigest({
    walletId,
    agentId,
    ownerWalletAddress,
    network,
    digest: Buffer.from(updateBuild.signDigestHex, 'hex'),
    params: { context: 'credential-deployment-step2' },
  });
  if (!updateSigned.ok) {
    console.error(`update signing refused: ${updateSigned.reason} — nothing submitted`);
    process.exit(1);
  }
  const accountSigner = {
    sign: async (digest: Uint8Array) => {
      if (Buffer.from(digest).toString('hex') !== updateBuild.signDigestHex) {
        throw new Error('digest mismatch: refusing to sign a digest that is not the built update digest');
      }
      return { [credentialIndex]: { 0: updateSigned.signature[0][0] } };
    },
  };
  const signable = Transaction.signableFromJSON(updateBuild.signableJson);
  const preFinalized = Transaction.preFinalized(signable);
  if (Buffer.from(preFinalized.digest).toString('hex') !== updateBuild.signDigestHex) {
    console.error('assembled digest does not match the build digest — refusing to submit');
    process.exit(1);
  }
  const signedTx = await Transaction.sign(signable, accountSigner);
  const finalized = Transaction.finalize(signedTx);
  const localHash = AccountTransactionV0.getAccountTransactionHash(finalized).toLowerCase();

  let nodeHash: string;
  try {
    nodeHash = String(await client.sendTransaction(finalized)).toLowerCase();
  } catch (e) {
    console.error(`submit threw (${(e as Error).message}) — outcome unknown. Do NOT blindly retry: reconcile by the local hash ${localHash} first.`);
    process.exit(1);
  }
  if (nodeHash !== localHash) {
    console.error(`node hash ${nodeHash} != local hash ${localHash} — outcome unknown. Reconcile before retrying.`);
    process.exit(1);
  }
  console.log(`submitted step-2 tx ${nodeHash}`);

  for (let i = 0; i < POLL_MAX_ATTEMPTS; i++) {
    let status: Awaited<ReturnType<typeof client.getBlockItemStatus>>;
    try {
      status = await client.getBlockItemStatus(nodeHash);
    } catch {
      if (i < POLL_MAX_ATTEMPTS - 1) {
        await sleep(POLL_INTERVAL_MS);
        continue;
      }
      console.error(`confirmation timed out for tx ${nodeHash} — outcome unknown. Reconcile before retrying.`);
      process.exit(1);
    }
    const state = (status as { status?: string })['status'];
    if (state === 'finalized') {
      const summary = (status as { outcome?: { summary?: Record<string, unknown> } })['outcome']?.summary;
      if (summary?.['type'] === 'accountTransaction' && summary['transactionType'] === 'success') {
        manager.recordDeploymentStatus(walletId, 'step2_deployed', {
          credentialIndex,
          threshold: 1,
          recoveryPublicKeyHex: recoveryKey.toLowerCase(),
          recoveryCredentialId: signedCdi.credId,
        });
        manager.recordRecoveryStatus(walletId, 'installed');
        console.log(`\nSTEP 2 CONFIRMED: recovery credential ${recoveryIndex} installed on ${accountAddress} (tx ${nodeHash}).`);
        return;
      }
      const reject = summary?.['type'] === 'accountTransaction' && summary['transactionType'] === 'failed';
      manager.recordDeploymentStatus(walletId, 'failed', { reason: reject ? 'step2_rejected_on_chain' : 'step2_ambiguous_confirmation' });
      console.error(`step 2 ${reject ? 'FAILED' : 'outcome UNKNOWN'} on chain: ${JSON.stringify(summary ?? null).slice(0, 300)}`);
      process.exit(1);
    }
    if (state !== 'received' && state !== 'committed') {
      console.error(`step 2 outcome UNKNOWN: getBlockItemStatus returned status '${String(state)}' — reconcile before retrying.`);
      process.exit(1);
    }
    if (i < POLL_MAX_ATTEMPTS - 1) await sleep(POLL_INTERVAL_MS);
  }
  console.error(`confirmation timed out for tx ${nodeHash} — outcome unknown. Reconcile before retrying.`);
  process.exit(1);
}

main().catch((e: unknown) => {
  console.error(`deploy-agent-credential failed: ${(e as Error).message}`);
  process.exit(1);
});
