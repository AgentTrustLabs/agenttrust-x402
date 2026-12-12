/**
 * Offline signing proof (embedded wallet, server-side).
 *
 * Proves, without any broadcast and without any network:
 *   vault unlock → digest signing through the agent wallet manager
 *   boundary → `buildAgentPaymentPayload` → the facilitator's
 *   `SdkSenderVerifier` accepts the sender signature.
 *
 * The signing key is derived from seed bytes at the recorded path
 * (`m/44'/919'/0'/0/0'`), sealed into the encrypted vault, and
 * provisioned into the manager through the vault-backed key store — so
 * the key that signs is the key the vault holds, and the verifier is
 * the real acceptance oracle (not a re-implementation): it checks the
 * signature against on-chain-shaped account credentials supplied by a
 * fake account-info provider, using the SDK's `Transaction.verifySignature`.
 *
 * A second test runs the same signature through the parent/context
 * bridge (parentClient → context approval → manager boundary) and
 * verifies that result with the same oracle.
 *
 * No transaction is broadcast: the verifier only reads account info
 * from the injected fake provider. No real recovery phrase, key, or
 * wallet export is used — the seed bytes come from the public BIP39
 * test-vector phrase.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/embedded-wallet-offline-signing.test.mts
 */

import { eq, ok, notOk } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { SdkSenderVerifier, makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import {
  buildAgentPaymentPayload,
  createAgentPaymentPayloadFactory,
  agentWalletsPort,
  type PaymentReadiness,
} from '../src/x402/agentSenderSigning.js';
import { buildPaymentRequirements } from '../src/payments/x402.js';
import { mnemonicToSeed, deriveCredentialSigningKey, wipeBytes } from '../src/pairing/hdDerivation.js';
import { VaultKeyStore } from '../src/pairing/embeddedVault.js';
import { createParentClient } from '../src/pairing/embeddedWalletClient.js';
import { createEmbeddedWalletContext, managerSignerPort } from '../src/pairing/embeddedWalletContext.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const NOW_MS = 1_000_000_000_000;
const NOW_SEC = 1_000_000_000;
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AGENT_ACCOUNT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const PAY_TO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const AMOUNT = '1';
const RESOURCE_URL = 'https://example.com/protected';
const ORIGIN = 'http://127.0.0.1:4518';
const SESSION = 'offline-proof-session';
const VAULT_PASSPHRASE = Buffer.from('offline-proof-passphrase');

// Public BIP39 test-vector phrase — test seed material only.
const TEST_MNEMONIC = [...Array(11).fill('abandon'), 'about'].join(' ');

function makeTestKey(address = OWNER) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      return { 0: { 0: edSign(null, Buffer.from(digest), privateKey).toString('hex') } };
    },
    getSignatureCount() { return 1n; },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address, verifyKey: rawPub }) };
}

async function seedPairing(store: PairingStore, walletAddress: string, agentId: string) {
  const c = store.issueChallenge(agentId, CAIP2);
  const { signer, accountInfo } = makeTestKey(walletAddress);
  const sig = await signMessage(AccountAddress.fromBase58(walletAddress), c.message, signer as never);
  return (await store.verifyAndPair({
    agentId, walletAddress, challengeId: c.id, signature: sig, accountInfo: accountInfo as never,
    network: CAIP2, verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
  })).ok;
}

async function provisionWallet(mgr: AgenticWalletManager, owner = OWNER, agent = 'agent-1') {
  const { signer, accountInfo } = makeTestKey(owner);
  const challenge = createWalletChallenge({ ownerWalletAddress: owner, agentId: agent, network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(owner), challenge.message, signer as never);
  return mgr.provision({
    ownerWalletAddress: owner, agentId: agent, network: CAIP2, genesisHash: GENESIS, pairingId: 'p1',
    challenge, signature, accountInfo: accountInfo as never,
  });
}

async function grantPermission(permissions: PermissionManager) {
  const { signer, accountInfo } = makeTestKey();
  const challenge = permissions.issueChallenge({ walletAddress: OWNER, agentId: 'agent-1', network: CAIP2, action: 'grant' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, signer as never);
  return permissions.grantPermission({
    walletAddress: OWNER, agentId: 'agent-1', network: CAIP2, pairingId: 'p1',
    limits: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
    recipientAllowlist: null, policy: 'bounded_auto',
    challenge, signature, accountInfo: accountInfo as never,
  });
}

interface ProofStack {
  mgr: AgenticWalletManager;
  vault: VaultKeyStore;
  vaultRoot: string;
  walletId: string;
  signingPublicKeyHex: string;
  derivedSeedHex: string;
  port: ReturnType<typeof agentWalletsPort>;
  factory: ReturnType<typeof createAgentPaymentPayloadFactory>;
  requirements: ReturnType<typeof buildPaymentRequirements>;
  agent: { agentId: string; ownerWalletAddress: string; network: string; context: string };
  verifier: SdkSenderVerifier;
  cleanup: () => void;
}

async function buildProofStack(): Promise<ProofStack> {
  const vaultRoot = mkdtempSync(join(tmpdir(), 'offline-proof-vault-'));
  const cleanup = () => rmSync(vaultRoot, { recursive: true, force: true });
  try {
    // 1. Seed bytes → derived signing key at the recorded path.
    const seed = mnemonicToSeed(TEST_MNEMONIC, 'TREZOR');
    const derived = deriveCredentialSigningKey(seed, { credentialIndex: 0, keyIndex: 0 });
    const derivedSeedHex = derived.privateKeySeed.toString('hex');
    wipeBytes(seed);

    // 2. Vault: unlock, stage the derived key, provision through the manager.
    const vault = new VaultKeyStore(vaultRoot);
    vault.unlock(VAULT_PASSPHRASE);
    vault.stageNextKey(derived.privateKeySeed, derived.publicKeyHex);
    wipeBytes(derived.privateKeySeed);

    const pairing = new PairingStore({ now: () => NOW_MS });
    await seedPairing(pairing, OWNER, 'agent-1');
    const permissions = new PermissionManager({ now: () => NOW_MS });
    const mgr = new AgenticWalletManager({
      store: new WalletStore({ path: ':memory:' }), keyStore: vault,
      permissions, pairingStore: pairing, now: () => NOW_MS,
    });
    const p = await provisionWallet(mgr);
    if (!p.ok) throw new Error(`provision failed: ${(p as { reason?: string }).reason ?? 'unknown'}`);
    const wallet = (p as { wallet: { walletId: string; signingPublicKeyHex: string } }).wallet;
    const walletId = wallet.walletId;
    eq(wallet.signingPublicKeyHex, derived.publicKeyHex, 'provisioned key is the derived key');
    mgr.recordFunding(walletId, 1_000_000n, AGENT_ACCOUNT);
    await grantPermission(permissions);

    const getNextNonce = async (_sender: string): Promise<number> => 7;
    const ready: PaymentReadiness = {
      ready: true, missing: [], accountAddress: AGENT_ACCOUNT,
      agentCredential: 'deployed', recoveryCredential: 'verified',
      signingBoundary: 'ok', funded: true,
    };
    const port = agentWalletsPort(mgr);
    port.getPaymentReadiness = () => ready;
    const factory = createAgentPaymentPayloadFactory({ wallets: port, getNextNonce, now: () => NOW_MS });
    const requirements = buildPaymentRequirements({
      payTo: PAY_TO, amountMicroCcd: AMOUNT, resourceUrl: RESOURCE_URL,
      network: CAIP2, maxTimeoutSeconds: 300, feePayer: FEE_PAYER,
    });
    const agent = { agentId: 'agent-1', ownerWalletAddress: OWNER, network: CAIP2, context: RESOURCE_URL };

    // 3. The acceptance oracle: the facilitator's own verifier, with a
    // fake account-info provider that returns the agent account's
    // on-chain-shaped credentials for the derived public key.
    const accountInfo = makeFakeAccountInfo({ address: AGENT_ACCOUNT, verifyKey: derived.publicKeyHex });
    const verifier = new SdkSenderVerifier({
      network: CAIP2,
      accountInfoProvider: { async getAccountInfo() { return accountInfo; } },
    });
    return {
      mgr, vault, vaultRoot, walletId, signingPublicKeyHex: derived.publicKeyHex,
      derivedSeedHex, port, factory, requirements, agent, verifier, cleanup,
    };
  } catch (e) {
    cleanup();
    throw e;
  }
}

test('01. vault unlock → manager signDigest → payload → facilitator verifier accepts', async () => {
  const s = await buildProofStack();
  try {
    const built = await s.factory(s.requirements, s.agent);
    eq(built.ok, true, 'payload built');
    if (!built.ok) return;
    eq(built.energy, 635n, 'energy 635 NRG');
    eq(built.sender, AGENT_ACCOUNT, 'sender is the agent account');
    // The oracle: the facilitator's SdkSenderVerifier.
    const verdict = await s.verifier.verify(built.payload.signedTransaction);
    eq(verdict.ok, true, `facilitator verifier accepts: ${verdict.ok ? 'ok' : (verdict as { reason: string }).reason}`);
    // The vault file on disk holds no plaintext seed.
    const files = readdirSync(s.vaultRoot).filter((f) => f.endsWith('.vault.json'));
    eq(files.length, 1, 'one vault file');
    const raw = readFileSync(join(s.vaultRoot, files[0]!), 'utf8');
    notOk(raw.includes(s.derivedSeedHex), 'vault file has no plaintext seed');
    notOk(raw.includes(s.signingPublicKeyHex) === false, 'vault file records the public key');
  } finally {
    s.cleanup();
  }
});

test('02. tampered signature is rejected by the facilitator verifier', async () => {
  const s = await buildProofStack();
  try {
    const built = await s.factory(s.requirements, s.agent);
    eq(built.ok, true, 'payload built');
    if (!built.ok) return;
    const tx = JSON.parse(JSON.stringify(built.payload.signedTransaction)) as Record<string, unknown>;
    ((tx['signatures'] as Record<string, unknown>)['sender'] as Record<string, unknown>)['0'] = { 0: 'ff'.repeat(64) };
    const verdict = await s.verifier.verify(tx);
    eq(verdict.ok, false, 'tampered signature rejected');
    eq((verdict as { reason: string }).reason, 'invalid_signature', 'reason');
  } finally {
    s.cleanup();
  }
});

test('03. a signature for the wrong key is rejected by the facilitator verifier', async () => {
  const s = await buildProofStack();
  try {
    const built = await s.factory(s.requirements, s.agent);
    eq(built.ok, true, 'payload built');
    if (!built.ok) return;
    const { publicKey } = generateKeyPairSync('ed25519');
    const wrongPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
    const wrongInfo = makeFakeAccountInfo({ address: AGENT_ACCOUNT, verifyKey: wrongPub });
    const wrongVerifier = new SdkSenderVerifier({
      network: CAIP2,
      accountInfoProvider: { async getAccountInfo() { return wrongInfo; } },
    });
    const verdict = await wrongVerifier.verify(built.payload.signedTransaction);
    eq(verdict.ok, false, 'wrong-key account info rejects');
    eq((verdict as { reason: string }).reason, 'invalid_signature', 'reason');
  } finally {
    s.cleanup();
  }
});

test('04. a locked vault refuses signing: nothing is signed, payload refused', async () => {
  const s = await buildProofStack();
  try {
    s.vault.lock();
    const built = await s.factory(s.requirements, s.agent);
    eq(built.ok, false, 'payload refused while the vault is locked');
    eq((built as { reason: string }).reason, 'vault_locked', 'locked vault reports vault_locked, never a missing key');
    eq(s.mgr.events(s.walletId).filter((e) => e.event === 'wallet_signed').length, 0, 'nothing signed');
  } finally {
    s.cleanup();
  }
});

test('05. parentClient → context approval → manager boundary → verifier accepts', async () => {
  const s = await buildProofStack();
  try {
    // The approval path refuses without a policy; this test exercises the
    // parent-client transport, not the gate, so it wires an ALLOW double.
    const policy = {
      isAvailable: () => true,
      decide: (req: Record<string, unknown>) => ({
        decisionId: 'dec_test_1', result: 'ALLOW', policyId: null, policyVersion: null,
        agentId: req.agentId as string, runtimeId: null, action: req.action as string,
        resource: req.resource as string, network: req.network as string,
        amountMicroCcd: null, recipient: null, reasonCode: 'allowed',
        approvalId: null, decidedAt: 1700000000, digest: 'dd'.repeat(32),
      }),
    };
    const ctx = createEmbeddedWalletContext({
      allowedOrigins: [ORIGIN],
      sessionId: SESSION,
      walletId: s.walletId,
      expectedSender: AGENT_ACCOUNT,
      signer: managerSignerPort(s.mgr, {
        walletId: s.walletId, agentId: 'agent-1', ownerWalletAddress: OWNER, network: CAIP2,
      }),
      now: () => NOW_MS,
      policy: policy as never,
      agentId: 'agent-1',
      ownerWalletAddress: OWNER,
      network: CAIP2,
    });
    // Fake transport: parent postMessage → context handleRequest → the
    // approval page's decision → response back to the parent client.
    let clientRef: ReturnType<typeof createParentClient> | null = null;
    const client = createParentClient({
      expectedOrigin: ORIGIN,
      sessionId: SESSION,
      now: () => NOW_MS,
      // The parent submits the human decision with its verified owner
      // approver identity; the frame only reveals token + hash on click.
      submitDecision: async (intent) => {
        const decided = await ctx.decideApproval({
          approvalToken: intent.approvalToken,
          requestHash: intent.requestHash,
          decision: intent.decision,
          origin: intent.origin,
          approver: {
            walletAddress: OWNER, agentId: 'agent-1', network: CAIP2,
            pairingId: SESSION, sessionId: 'session-record-1',
          },
        });
        if (!decided.ok) throw new Error(`decision refused: ${decided.reason}`);
        return decided.response;
      },
      postMessage: (message) => {
        const handled = ctx.handleRequest({
          origin: ORIGIN,
          requestId: message.requestId,
          sessionId: message.sessionId,
          nonce: message.nonce,
          txJson: message.txJson,
        });
        if (!handled.ok) throw new Error(`context refused: ${handled.reason}`);
        // Simulate the human click in the approval frame.
        clientRef!.handleMessage({
          origin: ORIGIN,
          data: {
            type: 'embedded-wallet/sign-transaction/decision',
            requestId: message.requestId,
            sessionId: message.sessionId,
            nonce: message.nonce,
            decision: 'approve',
            approvalToken: handled.approvalToken,
            requestHash: handled.requestHash,
            origin: ORIGIN,
          },
        });
      },
    });
    clientRef = client;
    const txJson = {
      version: 1,
      header: {
        sender: AGENT_ACCOUNT, nonce: 7, expiry: NOW_SEC + 300,
        executionEnergyAmount: 300, numSignatures: 1,
        sponsor: { account: FEE_PAYER, numSignatures: 1 },
      },
      payload: { type: 'transfer', toAddress: PAY_TO, amount: AMOUNT },
      signatures: { sender: {}, sponsor: {} },
    };
    const result = await client.signTransaction(txJson, { expectedSender: AGENT_ACCOUNT });
    eq(result.ok, true, 'signed through the bridge');
    if (!result.ok) return;
    eq(result.energy, 635n, 'energy 635 NRG');
    const verdict = await s.verifier.verify(result.signedTransaction);
    eq(verdict.ok, true, `facilitator verifier accepts the bridged signature: ${verdict.ok ? 'ok' : (verdict as { reason: string }).reason}`);
    eq(s.mgr.events(s.walletId).filter((e) => e.event === 'wallet_signed').length, 1, 'exactly one signing event');
  } finally {
    s.cleanup();
  }
});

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
console.log(`\nembedded-wallet-offline-signing: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
