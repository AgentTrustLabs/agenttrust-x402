/**
 * Two-phase Agent A signing-key rotation, wired to the existing key store
 * and signing service — no new key-management system.
 *
 * The machinery already exists and is reused as-is:
 *   - `FileWalletKeyStore.rotate()` (src/pairing/walletSigner.ts) generates
 *     a fresh Ed25519 keypair and stores it as PENDING
 *     (`<walletId>.key.pending`, 0600); the old key stays ACTIVE and keeps
 *     signing until `confirmRotation()` promotes the pending key. A second
 *     `rotate()` while one is pending is refused. The old key is never
 *     destroyed by prepare — on confirm it is retired to the audit archive
 *     (`<walletId>.key.retired-<generation>`), never loadable for signing.
 *   - `AgenticWalletManager.rotate()` (src/pairing/agenticWallet.ts)
 *     records the pending public key on the wallet record
 *     (`pendingSigningPublicKeyHex`) and writes the audit event.
 *   - `AgenticWalletManager.confirmKeyRotationVerified()` promotes the
 *     pending key ONLY when chain evidence proves the on-chain credential
 *     key actually rotated (account address + credential index 0 + the
 *     pending public key). Any mismatch refuses and the pending key is
 *     NOT promoted.
 *   - `AgenticWalletManager.cancelKeyRotation()` discards the pending key;
 *     the old key never stopped signing.
 *   - The signing service IPC already exposes the same three operations
 *     (`rotate_key`, `confirm_rotation`, `cancel_rotation`).
 *
 * This script is the operator-facing wiring for those pieces, in four
 * phases (one invocation each):
 *
 *   prepare — PHASE 1. Generate + store the new key as pending, verify the
 *     pending keypair locally (public key derived from the private key
 *     matches the stored public key; the pending key signs a test digest),
 *     and print the new public key plus the exact
 *     `rotate-agent-credential.mts` command that consumes it as
 *     `--new-agent-key`. The old key stays active. No chain call, no
 *     broadcast.
 *
 *   commit — PHASE 2. Verify ON CHAIN (read-only) that credential index 0
 *     now carries the pending public key (`verifyCredentialKey`) and that
 *     the recovery credential index 1 is untouched, then promote the
 *     pending key via `confirmKeyRotationVerified()`. If the chain does
 *     NOT show the rotation (transaction failed, not yet finalized, or
 *     uncertain), this REFUSES and the old key stays active — it never
 *     promotes on an unverified claim. No broadcast.
 *
 *   cancel — ROLLBACK. Discard the pending key; the old key keeps signing.
 *     Use when the on-chain rotation failed or was abandoned.
 *
 *   status — READ-ONLY. Show the wallet's key state (active key, pending
 *     key, custody state). No changes.
 *
 * The recovery credential (index 1) and the recovery private key are
 * never touched and never enter the signing service: this script only
 * ever reads the recovery PUBLIC key (as `--recovery-key`, for the
 * chain-side "index 1 untouched" check in commit).
 *
 * Usage:
 *   node node_modules/tsx/dist/cli.mjs scripts/rotate-agent-key.mts \
 *     --wallet w_10d170ca7938666a2fcf26e4 --state-dir /home/ubuntu/agenttrust-e2e-staging/state/ \
 *     --phase prepare [--account 32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E]
 *
 *   node node_modules/tsx/dist/cli.mjs scripts/rotate-agent-key.mts \
 *     --wallet w_10d170ca7938666a2fcf26e4 --state-dir /home/ubuntu/agenttrust-e2e-staging/state/ \
 *     --phase commit --account 32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E \
 *     --recovery-key b3183b12078c0e51d5adbfb0b103d4c4d4a329645e57655d1880032f3b0cddfa \
 *     [--expected-key <pending 64-hex>]
 *
 *   node node_modules/tsx/dist/cli.mjs scripts/rotate-agent-key.mts \
 *     --wallet w_10d170ca7938666a2fcf26e4 --state-dir /home/ubuntu/agenttrust-e2e-staging/state/ \
 *     --phase cancel
 */
import { createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccountAddress } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { createPersistentStores } from '../src/pairing/persistentStores.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { AgenticWalletManager } from '../src/pairing/agenticWallet.js';
import { agentKeyStoreDir, createWalletKeyStore } from '../src/pairing/walletSigner.js';
import { verifyCredentialKey } from '../src/pairing/agentCredentialDeployment.js';
import { AGENT_ACCOUNT_CREDENTIAL_INDEX } from '../src/pairing/agentProvisioning.js';

const NODE_HOST_DEFAULT = 'grpc.testnet.concordium.com';
const NODE_PORT_DEFAULT = 20000;
const RECOVERY_CREDENTIAL_INDEX = 1;

function fail(message: string): never {
  console.error(`rotate-agent-key: ${message}`);
  process.exit(1);
}

function printUsage(): void {
  console.log(`rotate-agent-key — two-phase Agent A signing-key rotation (Testnet)

Usage:
  node node_modules/tsx/dist/cli.mjs scripts/rotate-agent-key.mts --wallet <id> --state-dir <dir> --phase <prepare|commit|cancel|status> [--account <base58>] [--recovery-key <64-hex>] [--node-host <host>] [--node-port <port>] [--expected-key <64-hex>]

  --wallet         Wallet id, e.g. w_10d170ca7938666a2fcf26e4
  --state-dir      State directory holding wallets.db + agent-keys/
  --phase          prepare | commit | cancel | status
  --account        Agent account (base58). Required for commit; cross-checked in prepare.
  --recovery-key   Expected recovery public key (64 hex). Required for commit (index 1 untouched check).
  --node-host      gRPC node host (default ${NODE_HOST_DEFAULT})
  --node-port      gRPC node port (default ${NODE_PORT_DEFAULT})
  --expected-key   Expected pending public key (64 hex). Commit only; must match the pending key.

Phases:
  prepare  Generate + store the new key as pending, verify the keypair, print the
           new public key and the rotate-agent-credential.mts command that uses it.
           Old key stays active. No chain call, no broadcast.
  commit   Verify on chain that credential 0 now carries the pending key and that
           credential 1 is untouched, then promote the pending key. Refuses when
           the chain does not show the rotation. No broadcast.
  cancel   Discard the pending key; the old key keeps signing.
  status   Read-only: show the wallet's key state.`);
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

function safeWalletId(walletId: string): string {
  const safe = walletId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (safe !== walletId || safe.length === 0) fail(`invalid wallet id: ${walletId}`);
  return safe;
}

/**
 * Read-only verification of the pending keypair stored by `rotate()`.
 * Reads `<stateDir>/agent-keys/<walletId>.key.pending` (JSON
 * `{publicKeyHex, privateKeyDer}`), derives the public key from the
 * PKCS#8 private key, checks it matches the stored public key, and
 * signs + verifies a test digest with the pending private key. The
 * private key material is never printed or returned. Throws on any
 * mismatch — a corrupt or mismatched pending key must never be used.
 */
function verifyPendingKeypair(stateDir: string, walletId: string, expectedPublicKeyHex: string): void {
  const pendingPath = join(agentKeyStoreDir(stateDir), `${safeWalletId(walletId)}.key.pending`);
  if (!existsSync(pendingPath)) fail(`pending key file is missing: ${pendingPath}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(pendingPath, 'utf8'));
  } catch {
    fail('pending key file is not valid JSON — refusing to proceed');
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj['publicKeyHex'] !== 'string' || typeof obj['privateKeyDer'] !== 'string') {
    fail('pending key file is malformed (missing publicKeyHex/privateKeyDer) — refusing to proceed');
  }
  const storedPub = (obj['publicKeyHex'] as string).toLowerCase();
  if (storedPub !== expectedPublicKeyHex.toLowerCase()) {
    fail('pending key file public key does not match the rotation result — refusing to proceed');
  }
  let privKey;
  try {
    privKey = createPrivateKey({ key: Buffer.from(obj['privateKeyDer'] as string, 'base64'), format: 'der', type: 'pkcs8' });
  } catch {
    fail('pending private key does not parse as PKCS#8 Ed25519 — refusing to proceed');
  }
  const derivedPubHex = Buffer.from(
    (createPublicKey(privKey).export({ format: 'jwk' }) as { x: string }).x,
    'base64url',
  ).toString('hex');
  if (derivedPubHex.toLowerCase() !== storedPub) {
    fail('pending private key does NOT derive the stored public key — refusing to proceed');
  }
  const testDigest = Buffer.from('agenttrust-pending-key-test', 'utf8');
  const sig = cryptoSign(null, testDigest, privKey);
  const ok = cryptoVerify(null, testDigest, createPublicKey(privKey), sig);
  if (!ok) fail('pending key test signature does not verify — refusing to proceed');
}

function nodeClient(host: string, port: number): ConcordiumGRPCNodeClient {
  return new ConcordiumGRPCNodeClient(host, port, credentials.createSsl());
}

interface ChainCredential {
  index: number;
  credId: string;
  keys: string[];
}

function parseCredentials(info: unknown): { threshold: number; credentials: ChainCredential[] } {
  const inf = info as Record<string, unknown>;
  const thresholdRaw = (inf.accountThreshold as Record<string, unknown> | undefined)?.value ?? inf.accountThreshold;
  const threshold = Number(thresholdRaw);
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
  return { threshold, credentials };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const walletId = required(args, 'wallet');
  const stateDir = required(args, 'state-dir');
  const phase = required(args, 'phase');
  if (!['prepare', 'commit', 'cancel', 'status'].includes(phase)) fail(`--phase must be prepare|commit|cancel|status, got ${phase}`);
  const nodeHost = (args['node-host'] as string | undefined) ?? NODE_HOST_DEFAULT;
  const nodePort = Number((args['node-port'] as string | undefined) ?? NODE_PORT_DEFAULT);
  if (!Number.isSafeInteger(nodePort) || nodePort <= 0) fail('--node-port must be a positive integer');

  const walletDbPath = join(stateDir, 'wallets.db');
  const walletStore = new WalletStore({ path: walletDbPath });
  const keyStore = createWalletKeyStore(agentKeyStoreDir(stateDir));
  const { store: pairingStore, permissions, close: closeState } = createPersistentStores(stateDir);
  const manager = new AgenticWalletManager({ store: walletStore, keyStore, permissions, pairingStore });
  try {
    const wallet = walletStore.get(walletId);
    if (!wallet) fail(`no wallet ${walletId} in ${walletDbPath}`);
    if (wallet.status === 'revoked') fail(`wallet ${walletId} is revoked — refusing to rotate`);

    if (phase === 'status') {
      const rot = keyStore.rotationStatus(walletId);
      const custody = keyStore.keyState(walletId);
      console.log(`wallet:            ${walletId}`);
      console.log(`  status:          ${wallet.status} (funding ${wallet.fundingStatus})`);
      console.log(`  account:         ${wallet.accountAddress ?? '(none)'}`);
      console.log(`  active key:      ${wallet.signingPublicKeyHex.slice(0, 16)}...`);
      console.log(`  pending key:     ${wallet.pendingSigningPublicKeyHex ? wallet.pendingSigningPublicKeyHex.slice(0, 16) + '...' : '(none)'}`);
      console.log(`  rotation:        ${rot.status}${rot.pendingPublicKeyHex ? ` (pending ${rot.pendingPublicKeyHex.slice(0, 16)}...)` : ''}`);
      console.log(`  custody:         ${custody.status}${custody.pendingPublicKeyHex ? ` (pending ${custody.pendingPublicKeyHex.slice(0, 16)}...)` : ''}`);
      console.log(`  recovery pubkey: ${wallet.recoveryPublicKeyHex ? wallet.recoveryPublicKeyHex.slice(0, 16) + '...' : '(none)'} (public key only — the recovery private key is never held here)`);
      return;
    }

    if (phase === 'prepare') {
      const account = args['account'] as string | undefined;
      if (account !== undefined) {
        try {
          AccountAddress.fromBase58(account);
        } catch {
          fail(`--account is not a valid base58 address: ${account}`);
        }
        if (wallet.accountAddress !== null && wallet.accountAddress !== account) {
          fail(`wallet ${walletId} belongs to account ${wallet.accountAddress}, not ${account} — refusing to rotate`);
        }
      }
      const rotated = manager.rotate(walletId);
      if (!rotated.ok) {
        if (rotated.reason === 'rotation_pending') {
          fail(`a rotation is already pending for ${walletId} — commit or cancel it first (run --phase status to see it)`);
        }
        fail(`prepare failed: ${rotated.reason}`);
      }
      const { publicKeyHex, previousPublicKeyHex } = rotated;
      if (publicKeyHex.toLowerCase() === previousPublicKeyHex.toLowerCase()) {
        fail('rotation produced a new key identical to the old key — refusing to proceed');
      }
      // Local verification of the pending keypair (read-only): the stored
      // public key must be derivable from the pending private key, and
      // the pending key must sign a test digest.
      verifyPendingKeypair(stateDir, walletId, publicKeyHex);
      const fresh = walletStore.get(walletId);
      if (!fresh || fresh.pendingSigningPublicKeyHex?.toLowerCase() !== publicKeyHex.toLowerCase()) {
        fail('wallet record does not carry the pending key after rotate() — refusing to proceed');
      }
      if (fresh.signingPublicKeyHex.toLowerCase() !== previousPublicKeyHex.toLowerCase()) {
        fail('wallet record active key changed during prepare — the old key must stay active until commit');
      }
      console.log('PREPARED — new key stored as pending; old key still active.');
      console.log(`  wallet:            ${walletId}`);
      console.log(`  account:           ${wallet.accountAddress ?? '(none)'}`);
      console.log(`  new public key:    ${publicKeyHex}`);
      console.log(`  previous key:      ${previousPublicKeyHex}`);
      console.log('  pending keypair verified: public key derives from the private key; test signature verifies.');
      console.log('');
      console.log('Next: rotate the on-chain credential key to the new public key with:');
      const accountArg = wallet.accountAddress ?? '<account>';
      console.log(`  node node_modules/tsx/dist/cli.mjs scripts/rotate-agent-credential.mts --account ${accountArg} --recovery-key ${wallet.recoveryPublicKeyHex ?? '<recovery-key>'} --recovery-key-file <0600-pem> --new-agent-key ${publicKeyHex} --expiry-seconds 3600`);
      console.log('Then commit with:');
      console.log(`  node node_modules/tsx/dist/cli.mjs scripts/rotate-agent-key.mts --wallet ${walletId} --state-dir ${stateDir} --phase commit --account ${accountArg} --recovery-key ${wallet.recoveryPublicKeyHex ?? '<recovery-key>'}`);
      console.log('If the on-chain rotation fails or is abandoned, roll back with:');
      console.log(`  node node_modules/tsx/dist/cli.mjs scripts/rotate-agent-key.mts --wallet ${walletId} --state-dir ${stateDir} --phase cancel`);
      return;
    }

    if (phase === 'cancel') {
      const cancelled = manager.cancelKeyRotation(walletId);
      if (!cancelled.ok) fail(`cancel failed: ${cancelled.reason}`);
      const fresh = walletStore.get(walletId);
      const active = keyStore.load(walletId);
      if (!fresh || fresh.pendingSigningPublicKeyHex !== null) fail('wallet record still carries a pending key after cancel — refusing to report success');
      if (!active || active.publicKeyHex.toLowerCase() !== fresh.signingPublicKeyHex.toLowerCase()) {
        fail('active signer does not match the wallet record after cancel — refusing to report success');
      }
      console.log('CANCELLED — pending key discarded; old key still active and signing.');
      console.log(`  wallet:            ${walletId}`);
      console.log(`  active key:        ${fresh.signingPublicKeyHex.slice(0, 16)}...`);
      return;
    }

    // ── phase === 'commit' ────────────────────────────────────────────────
    const accountAddress = required(args, 'account');
    const recoveryPublicKeyHex = required(args, 'recovery-key').toLowerCase();
    const expectedKey = args['expected-key'] as string | undefined;
    if (!isHex64(recoveryPublicKeyHex)) fail('--recovery-key must be 64 hex chars');
    if (expectedKey !== undefined && !isHex64(expectedKey)) fail('--expected-key must be 64 hex chars');
    try {
      AccountAddress.fromBase58(accountAddress);
    } catch {
      fail(`--account is not a valid base58 address: ${accountAddress}`);
    }
    if (wallet.accountAddress !== null && wallet.accountAddress !== accountAddress) {
      fail(`wallet ${walletId} belongs to account ${wallet.accountAddress}, not ${accountAddress} — refusing to commit`);
    }
    const pendingKeyHex = wallet.pendingSigningPublicKeyHex;
    if (!pendingKeyHex) fail(`no pending rotation for ${walletId} — run --phase prepare first`);
    if (expectedKey !== undefined && expectedKey.toLowerCase() !== pendingKeyHex.toLowerCase()) {
      fail(`--expected-key ${expectedKey.slice(0, 16)}... does not match the pending key ${pendingKeyHex.slice(0, 16)}... — refusing to commit`);
    }
    if (pendingKeyHex.toLowerCase() === wallet.signingPublicKeyHex.toLowerCase()) {
      fail('pending key equals the active key — refusing to commit');
    }
    if (pendingKeyHex.toLowerCase() === recoveryPublicKeyHex) {
      fail('pending key equals the recovery key — the two authorities must stay independent; refusing to commit');
    }

    // Chain evidence, read-only: credential 0 must carry the pending key.
    const client = nodeClient(nodeHost, nodePort);
    const verification = await verifyCredentialKey({
      client: { getAccountInfo: (address: string) => client.getAccountInfo(AccountAddress.fromBase58(address)) },
      accountAddress,
      credentialIndex: AGENT_ACCOUNT_CREDENTIAL_INDEX,
      expectedPublicKeyHex: pendingKeyHex,
    });
    if (!verification.verified) {
      fail(
        `chain does NOT show the rotation yet (${verification.reason}) — credential 0 does not carry the pending key ${pendingKeyHex.slice(0, 16)}...; old key stays active, nothing promoted. ` +
          `Check the rotation transaction status first; if it failed, run --phase cancel to roll back.`,
      );
    }
    // Recovery credential untouched: threshold 1, index 1 carries the expected recovery key.
    const info = await client.getAccountInfo(AccountAddress.fromBase58(accountAddress));
    const { threshold, credentials } = parseCredentials(info);
    if (threshold !== 1) fail(`chain threshold is ${threshold}, not 1 — refusing to commit`);
    const recoveryCred = credentials.find((c) => c.index === RECOVERY_CREDENTIAL_INDEX);
    if (!recoveryCred) fail('recovery credential index 1 is not on the account — refusing to commit');
    if (recoveryCred.keys[0] !== recoveryPublicKeyHex) {
      fail('recovery credential index 1 key changed on chain — refusing to commit; investigate before touching the key store');
    }
    const agentCred = credentials.find((c) => c.index === AGENT_ACCOUNT_CREDENTIAL_INDEX);
    if (!agentCred || agentCred.keys[0] !== pendingKeyHex.toLowerCase()) {
      fail('chain re-read does not show the pending key on credential 0 — refusing to commit');
    }

    const confirmed = manager.confirmKeyRotationVerified(walletId, {
      accountAddress,
      credentialIndex: AGENT_ACCOUNT_CREDENTIAL_INDEX,
      expectedPublicKeyHex: pendingKeyHex,
      verified: true,
    });
    if (!confirmed.ok) fail(`commit refused by the manager: ${confirmed.reason} — old key stays active`);
    const fresh = walletStore.get(walletId);
    const active = keyStore.load(walletId);
    if (!fresh || fresh.signingPublicKeyHex.toLowerCase() !== pendingKeyHex.toLowerCase() || fresh.pendingSigningPublicKeyHex !== null) {
      fail('wallet record does not show the new key as active after commit — verify the key store before signing anything');
    }
    if (!active || active.publicKeyHex.toLowerCase() !== pendingKeyHex.toLowerCase()) {
      fail('active signer does not match the new key after commit — verify the key store before signing anything');
    }
    console.log('COMMITTED — pending key is now active; old key retired to the audit archive.');
    console.log(`  wallet:            ${walletId}`);
    console.log(`  account:           ${accountAddress}`);
    console.log(`  new active key:    ${pendingKeyHex.slice(0, 16)}...`);
    console.log(`  previous key:      ${wallet.signingPublicKeyHex.slice(0, 16)}... (retired, audit only)`);
    console.log(`  recovery cred:     index ${RECOVERY_CREDENTIAL_INDEX} untouched (${recoveryPublicKeyHex.slice(0, 16)}...).`);
  } finally {
    try {
      closeState();
    } catch {
      /* best effort */
    }
    try {
      walletStore.close();
    } catch {
      /* best effort */
    }
  }
}

main().catch((e) => fail((e as Error)?.message ?? String(e)));
