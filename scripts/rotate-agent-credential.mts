/**
 * Rotate the Agent A credential key (index 0) — a PLANNED rotation whose
 * old key is still available. Testnet only.
 *
 * PROTOCOL REQUIREMENT (verified by a live on-chain rejection 2026-11-24:
 * tx c54c5c69… finalized as FAILED with CredentialHolderDidNotSign):
 * UpdateCredentialKeys MUST be signed by the credential being rotated —
 * the node rejects it when any other credential signs. For credential
 * index 0 that is the OLD agent key. The recovery credential (index 1)
 * CANNOT authorize this operation, and credential index 0 can never be
 * removed or replaced via UpdateCredentials (RemoveFirstCredential).
 * The recovery credential is therefore NOT used to sign here at all: its
 * public key (--recovery-key) is only the chain-side check that
 * credential 1 is untouched. The old agent key is loaded from the
 * signing service's key store (--wallet + --state-dir, same pattern as
 * the deploy script) and signs the transaction at credential index 0.
 *
 * Flow (all values come from a chain read, never from a guess):
 *   1. Read the account from the chain: credentials (index / credId / keys),
 *      threshold, next nonce.
 *   2. Fail closed unless threshold is 1, credential index 1 exists and
 *      carries the expected recovery public key, and credential index 0
 *      exists (the one being rotated).
 *   3. Build the UpdateCredentialKeys transaction with
 *      `buildCredentialKeyRotation` (src/pairing/agentCredentialDeployment.ts).
 *      The builder returns the digest unsigned; the signer is credential
 *      index 0 (the credential being rotated) by construction. No identity
 *      is rebuilt and no credential is created — credential 0 keeps its
 *      index and id; only its key changes. Credential index 1 is never
 *      touched.
 *   4. Rebuild the signable from the builder's serialized payload + header
 *      and verify the recomputed digest equals the builder's digest (the
 *      reconstruction path, since web-sdk v12's signableFromJSON cannot
 *      read a type-13 signable back).
 *   5. Load the OLD agent key from the key store (fail-closed; its public
 *      key must match the chain agent key) and sign the digest with it.
 *      The private key is never printed, logged, or stored.
 *   6. Verify the signature locally against the agent public key read
 *      from the chain (must be valid) and against the recovery key (must
 *      be invalid), then attach it at credential index 0 and finalize the
 *      transaction.
 *
 * By default this is a DRY RUN: it prints the prepared transaction and the
 * exact broadcast command and exits 0 without submitting anything and
 * without changing any state. `--broadcast` submits — and only after the
 * operator types the exact account address at an interactive TTY prompt.
 * After submission it waits for finalization (up to 120s) and verifies
 * DIRECTLY from the chain that credential 0's key is the new key and
 * credential 1 is untouched; it never trusts a script-side "success" line.
 *
 * Usage (dry run):
 *   node node_modules/tsx/dist/cli.mjs scripts/rotate-agent-credential.mts \
 *     --account 32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E \
 *     --wallet w_10d170ca7938666a2fcf26e4 --state-dir /home/ubuntu/agenttrust-e2e-staging/state/ \
 *     --recovery-key b3183b12078c0e51d5adbfb0b103d4c4d4a329645e57655d1880032f3b0cddfa \
 *     --new-agent-key <fresh 64-hex public key>
 *
 * The fresh public key comes from the operator (e.g. the signing service's
 * two-phase rotate() — the pending key — or a locally generated keypair
 * whose private key the operator holds). The script never generates key
 * material itself.
 *
 * Broadcast (needs its own fresh authorization):
 *   ... same command ... --broadcast
 */
import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { createInterface } from 'node:readline';
import {
  AccountAddress,
  AccountTransactionV0,
  Energy,
  Payload,
  SequenceNumber,
  Transaction,
  TransactionExpiry,
  TransactionHash,
} from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { agentKeyStoreDir, createWalletKeyStore } from '../src/pairing/walletSigner.js';
import {
  TESTNET_CAIP2,
  TESTNET_GENESIS_HASH,
  buildCredentialKeyRotation,
} from '../src/pairing/agentCredentialDeployment.js';

const NODE_HOST_DEFAULT = 'grpc.testnet.concordium.com';
const NODE_PORT_DEFAULT = 20000;
const FINALIZE_TIMEOUT_MS = 120_000;
const AGENT_CREDENTIAL_INDEX = 0;
const RECOVERY_CREDENTIAL_INDEX = 1;

function fail(message: string): never {
  console.error(`rotate-agent-credential: ${message}`);
  process.exit(1);
}

function printUsage(): void {
  console.log(`rotate-agent-credential — rotate an agent credential key with the OLD agent key (Testnet)

Usage:
  node node_modules/tsx/dist/cli.mjs scripts/rotate-agent-credential.mts --account <base58> --wallet <id> --state-dir <dir> --recovery-key <64-hex> --new-agent-key <64-hex> [--node-host <host>] [--node-port <port>] [--expiry-seconds <n>] [--broadcast]

  --account            Agent account (base58), e.g. 32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E
  --wallet             Wallet id holding the OLD agent key, e.g. w_10d170ca7938666a2fcf26e4
  --state-dir          State directory holding agent-keys/ for --wallet
  --recovery-key       Expected owner recovery public key (64 hex) — chain check only, never signs
  --new-agent-key      Fresh public key (64 hex) credential ${AGENT_CREDENTIAL_INDEX} rotates to
  --node-host          gRPC node host (default ${NODE_HOST_DEFAULT})
  --node-port          gRPC node port (default ${NODE_PORT_DEFAULT})
  --expiry-seconds     Transaction expiry from now (default 3600)
  --broadcast          Submit the transaction (interactive TTY confirmation required).
                       Without it, this is a dry run: nothing is submitted, no state changes.`);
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

function isHex64(s: string): boolean {
  return /^[0-9a-fA-F]{64}$/.test(s);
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

async function waitFinalized(client: ConcordiumGRPCNodeClient, txHash: string, timeoutMs = FINALIZE_TIMEOUT_MS): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const status = await client.getBlockItemStatus(TransactionHash.fromHexString(txHash));
      const s = (status as { status?: string })?.status;
      if (s === 'finalized') return true;
    } catch {
      // Transient node error: keep waiting until the deadline.
    }
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 2000));
  }
}

function ed25519PubKeyFromHex(hex: string) {
  return createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(hex, 'hex').toString('base64url') },
    format: 'jwk',
  });
}

function verifySig(digestHex: string, sigHex: string, pubkeyHex: string): boolean {
  return cryptoVerify(null, Buffer.from(digestHex, 'hex'), ed25519PubKeyFromHex(pubkeyHex), Buffer.from(sigHex, 'hex'));
}

interface ChainCredential {
  index: number;
  credId: string;
  keys: string[];
}

interface ChainAccount {
  threshold: number;
  nextNonce: bigint;
  balanceMicroCcd: bigint;
  credentials: ChainCredential[];
}

function parseAccountInfo(info: unknown): ChainAccount {
  const inf = info as Record<string, unknown>;
  const thresholdRaw = (inf.accountThreshold as Record<string, unknown> | undefined)?.value ?? inf.accountThreshold;
  const threshold = Number(thresholdRaw);
  const nextNonce = BigInt(String(((inf.accountNonce as Record<string, unknown> | undefined)?.value)));
  const balanceMicroCcd = BigInt(String(((inf.accountAmount as Record<string, unknown> | undefined)?.microCcdAmount)));
  const creds = (inf.accountCredentials as Record<string, unknown>) ?? {};
  const credentials: ChainCredential[] = [];
  for (const [idx, cred] of Object.entries(creds)) {
    const c = cred as Record<string, unknown>;
    const value = (c.value as Record<string, unknown> | undefined) ?? {};
    const contents = (value.contents as Record<string, unknown> | undefined) ?? {};
    const keysObj = (contents.credentialPublicKeys as Record<string, unknown> | undefined)?.keys as Record<string, unknown> | undefined;
    const credId = String((contents as Record<string, unknown>).credId ?? (value as Record<string, unknown>).credId ?? '').toLowerCase();
    const keys: string[] = [];
    if (keysObj) {
      for (const k of Object.values(keysObj)) {
        const kk = k as Record<string, unknown> | null;
        if (kk && typeof kk.verifyKey === 'string') keys.push((kk.verifyKey as string).toLowerCase());
      }
    }
    credentials.push({ index: Number(idx), credId, keys });
  }
  credentials.sort((a, b) => a.index - b.index);
  return { threshold, nextNonce, balanceMicroCcd, credentials };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const broadcast = args['broadcast'] === true;
  const accountAddress = required(args, 'account');
  const walletId = required(args, 'wallet');
  const stateDir = required(args, 'state-dir');
  const recoveryPublicKeyHex = required(args, 'recovery-key').toLowerCase();
  const newAgentKeyHex = required(args, 'new-agent-key').toLowerCase();
  const nodeHost = (args['node-host'] as string | undefined) ?? NODE_HOST_DEFAULT;
  const nodePort = Number((args['node-port'] as string | undefined) ?? NODE_PORT_DEFAULT);
  const expirySeconds = Number((args['expiry-seconds'] as string | undefined) ?? 3600);
  if (!isHex64(recoveryPublicKeyHex)) fail('--recovery-key must be 64 hex chars');
  if (!isHex64(newAgentKeyHex)) fail('--new-agent-key must be 64 hex chars');
  if (!Number.isSafeInteger(nodePort) || nodePort <= 0) fail('--node-port must be a positive integer');
  if (!Number.isSafeInteger(expirySeconds) || expirySeconds <= 0) fail('--expiry-seconds must be a positive integer');
  try {
    AccountAddress.fromBase58(accountAddress);
  } catch {
    fail(`--account is not a valid base58 address: ${accountAddress}`);
  }

  // ── 1. Chain read (source of truth) ─────────────────────────────────────
  const client = nodeClient(nodeHost, nodePort);
  const info = await client.getAccountInfo(AccountAddress.fromBase58(accountAddress));
  const chain = parseAccountInfo(info);
  console.log('ROTATE AGENT CREDENTIAL KEY — planned rotation, signed by the old agent key (Testnet)');
  console.log(`  account:           ${accountAddress}`);
  console.log(`  threshold:         ${chain.threshold}`);
  console.log(`  credentials:       ${chain.credentials.length} (indexes ${chain.credentials.map((c) => c.index).join(', ')})`);
  console.log(`  next nonce:        ${chain.nextNonce}`);
  console.log(`  balance:           ${(Number(chain.balanceMicroCcd) / 1e6).toFixed(6)} CCD`);

  // ── 2. Fail closed on the credential layout ─────────────────────────────
  if (chain.threshold !== 1) fail(`account threshold is ${chain.threshold}, not 1 — refusing to rotate`);
  const agentCred = chain.credentials.find((c) => c.index === AGENT_CREDENTIAL_INDEX);
  const recoveryCred = chain.credentials.find((c) => c.index === RECOVERY_CREDENTIAL_INDEX);
  if (!agentCred) fail(`credential index ${AGENT_CREDENTIAL_INDEX} (agent) is not on the account — refusing to rotate`);
  if (!recoveryCred) fail(`credential index ${RECOVERY_CREDENTIAL_INDEX} (recovery) is not on the account — refusing to rotate`);
  if (agentCred.keys.length === 0) fail(`credential index ${AGENT_CREDENTIAL_INDEX} has no public key on chain`);
  if (recoveryCred.keys.length === 0) fail(`credential index ${RECOVERY_CREDENTIAL_INDEX} has no public key on chain`);
  const currentAgentKeyHex = agentCred.keys[0]!;
  const chainRecoveryKeyHex = recoveryCred.keys[0]!;
  if (chainRecoveryKeyHex !== recoveryPublicKeyHex) {
    fail(`chain recovery key ${chainRecoveryKeyHex.slice(0, 16)}... does not match --recovery-key ${recoveryPublicKeyHex.slice(0, 16)}... — refusing to rotate`);
  }
  if (newAgentKeyHex === currentAgentKeyHex) fail('--new-agent-key equals the current agent key — nothing to rotate to');
  if (newAgentKeyHex === recoveryPublicKeyHex) fail('--new-agent-key equals the recovery key — the two authorities must stay independent');
  console.log(`  agent cred:        index ${AGENT_CREDENTIAL_INDEX}, credId ${agentCred.credId.slice(0, 16)}..., key ${currentAgentKeyHex.slice(0, 16)}...`);
  console.log(`  recovery cred:     index ${RECOVERY_CREDENTIAL_INDEX}, credId ${recoveryCred.credId.slice(0, 16)}..., key ${chainRecoveryKeyHex.slice(0, 16)}...`);
  console.log(`  new agent key:     ${newAgentKeyHex.slice(0, 16)}...`);

  // ── 3. Load the OLD agent signer from the key store (fail-closed) ──────
  // The credential being rotated (index 0) MUST sign — the recovery
  // credential cannot authorize this operation (CredentialHolderDidNotSign).
  // The key store's load() returns the ACTIVE key, which is the old agent
  // key; the pending key is never loadable for signing until commit.
  const keyStore = createWalletKeyStore(agentKeyStoreDir(stateDir));
  const agentSigner = keyStore.load(walletId);
  if (!agentSigner) fail(`no signing key for wallet ${walletId} in ${agentKeyStoreDir(stateDir)}`);
  if (agentSigner.publicKeyHex.toLowerCase() !== currentAgentKeyHex) {
    fail(`key store agent key ${agentSigner.publicKeyHex.slice(0, 16)}... does not match the chain agent key ${currentAgentKeyHex.slice(0, 16)}... — refusing to rotate`);
  }

  // ── 4. Build the rotation (no identity rebuild, no new credential) ──────
  const expiryEpochSeconds = Math.floor(Date.now() / 1000) + expirySeconds;
  const rotation = buildCredentialKeyRotation({
    accountAddress,
    agentCredentialId: agentCred.credId,
    agentCredentialIndex: AGENT_CREDENTIAL_INDEX,
    newAgentPublicKeyHex: newAgentKeyHex,
    currentAgentPublicKeyHex: currentAgentKeyHex,
    recoveryPublicKeyHex,
    chain: {
      nonce: chain.nextNonce,
      expiryEpochSeconds,
      currentNumberOfCredentials: BigInt(chain.credentials.length),
    },
    network: TESTNET_CAIP2,
    genesisHash: TESTNET_GENESIS_HASH,
  });
  if (!rotation.ok) {
    // Narrowed by the check above; the cast keeps tsc from re-widening the
    // discriminated union inside the fail() argument (same class as the
    // pre-existing `reason` narrowing errors in agentCredentialDeployment.ts).
    const failed = rotation as { ok: false; reason: string; detail?: string };
    fail(`rotation build failed: ${failed.reason}${failed.detail ? ` (${failed.detail})` : ''}`);
  }
  const build = rotation.build;
  // The credential being rotated signs. Any other index here is the
  // CredentialHolderDidNotSign bug: the node rejects the transaction.
  if (build.signingCredentialIndex !== AGENT_CREDENTIAL_INDEX) {
    fail(`rotation signer is credential index ${build.signingCredentialIndex}, not ${AGENT_CREDENTIAL_INDEX} (the credential being rotated) — refusing to proceed`);
  }
  if (build.rotatedCredential.index !== AGENT_CREDENTIAL_INDEX || build.rotatedCredential.credId !== agentCred.credId) {
    fail('rotation does not target the chain agent credential — refusing to proceed');
  }
  console.log(`  sign digest:       ${build.signDigestHex}`);
  console.log(`  total energy:      ${build.totalEnergyNRG} NRG (base ${build.baseEnergyNRG})`);
  console.log(`  nonce:             ${build.nonce}`);
  console.log(`  expiry:            ${iso(build.expiryEpochSeconds)} (${build.expiryEpochSeconds})`);

  // ── 5. Rebuild the signable and verify the digest matches ───────────────
  const payload = Payload.deserialize(Buffer.from(build.serializedPayloadHex, 'hex'));
  const signable = new Transaction.Builder({ executionEnergyAmount: Energy.create(build.baseEnergyNRG) }, payload)
    .addMetadata({
      sender: AccountAddress.fromBase58(build.accountAddress),
      nonce: SequenceNumber.create(build.nonce),
      expiry: TransactionExpiry.fromEpochSeconds(build.expiryEpochSeconds),
    })
    .build();
  const recomputedDigestHex = Buffer.from(
    AccountTransactionV0.signDigest(Transaction.preFinalized(signable) as AccountTransactionV0.Unsigned),
  ).toString('hex');
  if (recomputedDigestHex !== build.signDigestHex) {
    fail('rebuilt signable digests to a different value than the builder — refusing to sign');
  }

  // ── 6. Sign with the OLD agent key; verify against the CHAIN keys ────────
  // The old agent key (credential 0) is the only signer the node accepts
  // for UpdateCredentialKeys. A recovery-key signature here is the
  // CredentialHolderDidNotSign failure — the checks below refuse it.
  const agentSig = agentSigner.signDigest(new Uint8Array(Buffer.from(build.signDigestHex, 'hex')));
  const agentSigHex = agentSig[0][0];
  if (typeof agentSigHex !== 'string' || agentSigHex.length !== 128) fail('agent signature is malformed — refusing to proceed');
  if (!verifySig(build.signDigestHex, agentSigHex, currentAgentKeyHex)) {
    fail('agent signature does NOT verify against the chain agent key — refusing to proceed');
  }
  if (verifySig(build.signDigestHex, agentSigHex, chainRecoveryKeyHex)) {
    fail('agent signature verifies against the RECOVERY key — wrong signer, refusing to proceed');
  }
  console.log('  agent signature verified against credential index 0 (agent); invalid against index 1 (recovery).');

  // ── 7. Attach the signature at credential index 0 and finalize ─────────
  const signed = Transaction.addSignature(signable, { [AGENT_CREDENTIAL_INDEX]: { 0: agentSigHex } });
  const finalizedTx = Transaction.finalize(signed);
  const blockItem = Transaction.serializeBlockItem(finalizedTx);
  const txHash = Buffer.from(Transaction.getAccountTransactionHash(finalizedTx)).toString('hex');
  console.log(`  prepared tx hash:  ${txHash}`);
  console.log(`  block item bytes:  ${blockItem.length}`);

  if (!broadcast) {
    console.log('');
    console.log('DRY RUN — no signature was submitted, nothing broadcast, no state changed.');
    console.log('To execute, re-run this exact command with --broadcast (the account pays the fee itself):');
    console.log(`  node node_modules/tsx/dist/cli.mjs scripts/rotate-agent-credential.mts --account ${accountAddress} --wallet ${walletId} --state-dir ${stateDir} --recovery-key ${recoveryPublicKeyHex} --new-agent-key ${newAgentKeyHex} --expiry-seconds ${expirySeconds} --broadcast`);
    return;
  }

  // ── 8. Broadcast (operator types the account address at the TTY) ────────
  await confirmBroadcast(accountAddress);
  let submittedHash: string;
  try {
    submittedHash = String(await client.sendTransaction(finalizedTx));
  } catch (e) {
    fail(`rotation submission failed: ${(e as Error)?.message ?? e}`);
  }
  console.log(`submitted tx hash: ${submittedHash}`);
  if (submittedHash.toLowerCase() !== txHash.toLowerCase()) {
    console.log(`  (note: node returned a different hash than the locally computed one: ${submittedHash})`);
  }
  console.log('waiting for finalization (up to 120s) ...');
  const finalized = await waitFinalized(client, submittedHash);
  if (!finalized) fail(`transaction ${submittedHash} did not finalize within 120s — verify on chain before any retry`);

  // ── 9. Verify DIRECTLY from the chain (never trust a script-side line) ──
  const status = await client.getBlockItemStatus(TransactionHash.fromHexString(submittedHash));
  const st = status as unknown as Record<string, unknown>;
  const outcome = st.outcome as Record<string, unknown> | undefined;
  const summary = outcome?.summary as Record<string, unknown> | undefined;
  const txType = summary?.transactionType as string | undefined;
  const rejectReason = summary?.rejectReason as string | undefined;
  const blockHash = (outcome as Record<string, unknown> | undefined)?.blockHash as string | undefined;
  if (st.status !== 'finalized') fail(`transaction status is ${String(st.status)}, not finalized — verify on chain`);
  if (txType === 'failed' || rejectReason !== undefined) {
    fail(`transaction failed on chain (type ${String(txType)}, reject reason ${String(rejectReason)}) — do NOT retry blindly`);
  }
  if (txType !== 'updateCredentialKeys') fail(`transaction type is ${String(txType)}, not updateCredentialKeys — verify on chain`);
  const after = parseAccountInfo(await client.getAccountInfo(AccountAddress.fromBase58(accountAddress)));
  const afterAgent = after.credentials.find((c) => c.index === AGENT_CREDENTIAL_INDEX);
  const afterRecovery = after.credentials.find((c) => c.index === RECOVERY_CREDENTIAL_INDEX);
  if (!afterAgent || afterAgent.keys[0] !== newAgentKeyHex) {
    fail('chain check FAILED: credential 0 does not carry the new key — verify on chain before any retry');
  }
  if (afterAgent.credId !== agentCred.credId) fail('chain check FAILED: credential 0 id changed — verify on chain');
  if (!afterRecovery || afterRecovery.keys[0] !== chainRecoveryKeyHex || afterRecovery.credId !== recoveryCred.credId) {
    fail('chain check FAILED: recovery credential 1 changed — verify on chain immediately');
  }
  console.log(`FINALIZED: credential ${AGENT_CREDENTIAL_INDEX} now carries the new key ${newAgentKeyHex.slice(0, 16)}...; credential ${RECOVERY_CREDENTIAL_INDEX} untouched.`);
  console.log(`VERIFIED: block ${blockHash ?? '(unknown)'}, next nonce ${after.nextNonce}, balance ${(Number(after.balanceMicroCcd) / 1e6).toFixed(6)} CCD.`);
}

main().catch((e) => fail((e as Error)?.message ?? String(e)));
