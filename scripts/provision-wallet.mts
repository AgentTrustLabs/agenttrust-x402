/**
 * Provision an embedded agent wallet into the encrypted vault.
 *
 * Operator-run, terminal-only. The recovery phrase and the vault
 * passphrase are read from hidden terminal prompts (never from
 * arguments, files, pipes, or the environment) and never printed,
 * logged, or stored. The derived key is staged into the vault and the
 * wallet record is written to the shared wallet database, so the
 * pairing server can load it after a restart + unlock — the server
 * itself never sees the phrase.
 *
 * Flow:
 *   1. Fetch the owner's on-chain account info (read-only; fails fast
 *      when the node is unreachable or the account does not exist).
 *   2. Vault passphrase, entered twice (a typo must not seal the key
 *      under a passphrase the operator cannot reproduce).
 *   3. Recovery phrase, entered once. The derived public key and
 *      derivation path are printed for the operator to confirm before
 *      anything is sealed — type YES to proceed.
 *   4. Provisioning challenge: the message is printed for the operator
 *      to sign with the OWNER account (Browser Wallet sign-message or
 *      equivalent) and paste back. The signature proves ownership of
 *      the owner address; the local invocation plus phrase possession
 *      is the operator's authorization for this one provisioning.
 *   5. Stage the derived key + provision in-process. The vault is
 *      locked again before exit.
 *
 * Run while the pairing server is stopped: both processes share
 * wallets.db and the vault directory, and the server reads the sealed
 * vault file from disk on its next unlock.
 *
 * Test only with public test-vector phrase material. Never run this
 * against a live wallet's real phrase except in the operator's own
 * trusted local session, and never paste a real phrase anywhere else.
 *
 * Usage:
 *   npx tsx scripts/provision-wallet.mts --agent-id <id> --owner <address>
 *     [--network <caip2>] [--vault-dir <dir>] [--wallet-db <path>]
 *     [--credential-index <n>] [--key-index <n>]
 */

import { join } from 'node:path';
import { AccountAddress } from '@concordium/web-sdk';
import { TESTNET } from '../src/core/types.js';
import { TESTNET_GENESIS_HASH } from '../src/pairing/walletSession.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { VaultKeyStore } from '../src/pairing/embeddedVault.js';
import {
  derivationPathForCredential, deriveCredentialSigningKey, mnemonicToSeed, wipeBytes,
} from '../src/pairing/hdDerivation.js';
import { promptHidden, promptLine } from '../src/pairing/ttyPrompt.js';
import { GrpcAccountInfoProvider } from '../services/facilitator/src/grpcAccountInfoProvider.js';
import { AgentRegistryMcp } from '../src/registry/mcpClient.js';
import { verifyRegistryOwner } from '../src/pairing/agentTrust.js';

const REPO_ROOT = new URL('../', import.meta.url).pathname;

function usage(): void {
  console.error(
    'usage: npx tsx scripts/provision-wallet.mts --agent-id <id> --owner <address>\n' +
    '  [--network <caip2>] [--vault-dir <dir>] [--wallet-db <path>]\n' +
    '  [--credential-index <n>] [--key-index <n>]',
  );
}

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      console.log(
        'Provision an embedded agent wallet into the encrypted vault.\n' +
        'The recovery phrase and vault passphrase are read from hidden\n' +
        'terminal prompts and never printed or stored.\n' +
        'Run while the pairing server is stopped.',
      );
      usage();
      process.exit(0);
    }
    if (!arg.startsWith('--')) {
      console.error(`unexpected argument: ${arg}`);
      usage();
      process.exit(2);
    }
    const key = arg.slice(2);
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) {
      console.error(`missing value for ${arg}`);
      usage();
      process.exit(2);
    }
    out[key] = value;
  }
  return out;
}

function parseIndex(raw: string | undefined, name: string, dflt: number): number {
  if (raw === undefined) return dflt;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) {
    console.error(`${name} must be a non-negative integer — got '${raw}'`);
    process.exit(2);
  }
  return n;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const agentId = args['agent-id'];
  const ownerWalletAddress = args['owner'];
  if (!agentId || agentId.length < 1 || agentId.length > 64 || !ownerWalletAddress) {
    console.error('--agent-id and --owner are required');
    usage();
    process.exit(2);
  }
  try {
    AccountAddress.fromBase58(ownerWalletAddress);
  } catch {
    console.error(`--owner is not a valid Concordium account address: ${ownerWalletAddress}`);
    process.exit(2);
  }
  const network = args['network'] ?? TESTNET.caip2;
  const credentialIndex = parseIndex(args['credential-index'], '--credential-index', 0);
  const keyIndex = parseIndex(args['key-index'], '--key-index', 0);
  const vaultDir = args['vault-dir'] ?? process.env.AGENTTRUST_VAULT_DIR ?? join(REPO_ROOT, 'agent-vault');
  const walletDbPath = args['wallet-db'] ?? process.env.AGENTTRUST_WALLET_DB ?? join(REPO_ROOT, 'wallets.db');
  const genesisHash = network === TESTNET.caip2 ? TESTNET_GENESIS_HASH : '';

  if (!process.stdin.isTTY) {
    console.error('refusing to run: stdin is not a terminal — the phrase and passphrase are read from hidden terminal prompts only');
    process.exit(2);
  }

  // 1. Owner account info first (read-only): fail fast when the node is
  // unreachable or the owner account does not exist, before any prompt.
  const nodeHostRaw = process.env.AGENTTRUST_NODE_HOST ?? TESTNET.grpcHost;
  const nodeHost = nodeHostRaw.replace(/^https?:\/\//, '');
  const nodePort = Number(process.env.AGENTTRUST_NODE_PORT ?? TESTNET.grpcPort);
  const accountProvider = new GrpcAccountInfoProvider({ host: nodeHost, port: nodePort, network });
  try {
    await accountProvider.verifyNode();
  } catch {
    console.error(`node unreachable: ${nodeHost}:${nodePort}`);
    process.exit(1);
  }
  let accountInfo: Awaited<ReturnType<typeof accountProvider.getAccountInfo>>;
  try {
    accountInfo = await accountProvider.getAccountInfo(ownerWalletAddress, network);
  } catch {
    console.error(`node read failed for owner ${ownerWalletAddress}`);
    process.exit(1);
  }
  if (accountInfo === null) {
    console.error(`owner account does not exist on ${network}: ${ownerWalletAddress}`);
    process.exit(1);
  }

  // 1b. Registry owner cross-check (read-only): the --owner value must be
  // the registry owner for this token. A mismatch refuses provisioning:
  // a wallet provisioned under a non-registry owner would never be
  // served (the launcher resolves the owner from the registry and finds
  // no wallet row for it). An unreachable registry only warns loudly —
  // provisioning is operator-attended, the account's on-chain existence
  // was just verified above, and the launcher re-verifies the owner
  // against the registry at startup before serving anything.
  const registryUrl = process.env.AGENTTRUST_REGISTRY_URL ?? TESTNET.mcpUrl;
  const registry = new AgentRegistryMcp(registryUrl, network === TESTNET.caip2 ? 'testnet' : 'mainnet');
  const ownerCheck = await verifyRegistryOwner(
    async (_network: string, tokenId: number) => {
      const record = await registry.callToolRaw<Record<string, unknown>>('agent_of', { token_id: tokenId });
      return { agents: [record] };
    },
    agentId,
    network,
    ownerWalletAddress,
  );
  if (!ownerCheck.ok && !ownerCheck.registryUnreachable) {
    console.error(`--owner does not match the registry owner: ${ownerCheck.reason}`);
    process.exit(1);
  }
  if (!ownerCheck.ok) {
    console.error(
      `WARNING: could not verify --owner against the registry (${ownerCheck.reason}) — proceeding without registry confirmation. ` +
        'The launcher re-verifies the owner at startup before serving anything.',
    );
  }

  const vault = new VaultKeyStore(vaultDir);
  const walletStore = new WalletStore({ path: walletDbPath });
  const manager = new AgenticWalletManager({
    store: walletStore,
    keyStore: vault,
    permissions: new PermissionManager(),
    pairingStore: new PairingStore(),
  });

  const derivationPath = derivationPathForCredential({ credentialIndex, keyIndex });

  let seed: Buffer | null = null;
  let derivedSeed: Buffer | null = null;
  try {
    // 2. Vault passphrase, entered twice: a typo must not seal the key
    // under a passphrase the operator cannot reproduce.
    let vaultPassphrase: string | null = await promptHidden('Vault passphrase: ');
    if (vaultPassphrase === null || vaultPassphrase.length === 0) {
      throw new Error('aborted: a vault passphrase is required');
    }
    const vaultConfirm = await promptHidden('Vault passphrase (again): ');
    if (vaultConfirm === null || vaultConfirm !== vaultPassphrase) {
      throw new Error('aborted: vault passphrases do not match');
    }

    // 3. Recovery phrase → derived key. The phrase is dropped as soon as
    // the seed is derived; the seed is wiped after staging.
    let phrase: string | null = await promptHidden('Recovery phrase: ');
    if (phrase === null || phrase.trim().length === 0) {
      throw new Error('aborted: a recovery phrase is required');
    }
    seed = mnemonicToSeed(phrase);
    phrase = null;
    const derived = deriveCredentialSigningKey(seed, { credentialIndex, keyIndex });
    derivedSeed = derived.privateKeySeed;
    const publicKeyHex = derived.publicKeyHex;
    if (derived.path !== derivationPath) {
      throw new Error('aborted: derived path does not match the requested path');
    }

    console.log('Derived key (verify this before sealing):');
    console.log(`  agent=${agentId} owner=${ownerWalletAddress} network=${network}`);
    console.log(`  derivation path=${derivationPath}`);
    console.log(`  public key=${publicKeyHex}`);
    const confirm = await promptLine('Type YES to seal this key into the vault and provision the wallet: ');
    if (confirm === null || confirm.trim() !== 'YES') {
      throw new Error('aborted: not confirmed');
    }

    // 4. Provisioning challenge: the operator signs this message with
    // the OWNER account and pastes the signature back. The signature
    // is not a secret; it is single-use for this challenge.
    const challenge = createWalletChallenge({
      ownerWalletAddress, agentId, network, action: 'provision',
    });
    console.log('Sign this message with the OWNER account and paste the signature:');
    console.log(`  ${challenge.message}`);
    console.log(`  (challenge expires ${new Date(challenge.expiresAt * 1000).toISOString()})`);
    const pasted = await promptLine('Signature: ');
    if (pasted === null || pasted.trim().length === 0) {
      throw new Error('aborted: a signature is required');
    }
    let signature: unknown = pasted.trim();
    try {
      const parsed: unknown = JSON.parse(pasted.trim());
      if (parsed && typeof parsed === 'object') signature = parsed;
    } catch {
      // Not JSON: pass the raw string through unchanged.
    }

    // 5. Stage + provision in-process. The local invocation plus phrase
    // possession is the operator's authorization for this one
    // provisioning; the signed challenge proves ownership of the owner
    // address.
    vault.unlock(vaultPassphrase);
    vaultPassphrase = null;
    vault.stageNextKey(derivedSeed, publicKeyHex, derivationPath);
    wipeBytes(derivedSeed);
    derivedSeed = null;
    const result = await manager.provision({
      ownerWalletAddress,
      agentId,
      network,
      genesisHash,
      pairingId: '',
      challenge,
      signature,
      accountInfo,
      ownerAuthorized: true,
    });
    if (!result.ok) {
      throw new Error(`provisioning failed: ${result.reason}`);
    }
    console.log('Wallet provisioned into the encrypted vault:');
    console.log(`  walletId=${result.wallet.walletId}`);
    console.log(`  agent=${result.wallet.agentId} owner=${result.wallet.ownerWalletAddress}`);
    console.log(`  network=${result.wallet.network} status=${result.wallet.status}`);
    console.log(`  signing key=${result.wallet.signingPublicKeyHex}`);
    console.log(`  derivation path=${derivationPath}`);
    console.log(`  created=${result.created}`);
    console.log('Restart the pairing server and unlock the vault to use it.');
  } finally {
    if (seed) wipeBytes(seed);
    if (derivedSeed) wipeBytes(derivedSeed);
    try { vault.lock(); } catch { /* best effort */ }
  }
}

main().catch((e) => {
  console.error('provision-wallet failed:', e instanceof Error ? e.message : e);
  process.exit(1);
});
