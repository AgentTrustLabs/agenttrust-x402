/**
 * Vault lock at the out-of-process signing service boundary
 * (`src/pairing/agentSigningService.ts`).
 *
 * Rules pinned here:
 *   - sign / get_public_key / create_key while the vault is locked are
 *     rejected with the distinct reason `vault_locked` — never served,
 *     never mislabelled as a signer error or a missing key;
 *   - key-presence reads (`has_key`, `get_key_state`) need no unlock:
 *     they read files only and never touch key material;
 *   - unlock restores signing with the same key (no half-open state).
 *
 * In-process `operate()` path (no socket, no peer credentials). All keys
 * are generated in-test; the passphrase is test-only, never a real
 * operator passphrase.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/vault-lock-signing-service.test.mts
 */

import { eq, ok } from './helpers.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { AccountTransactionV1, Transaction } from '@concordium/web-sdk';
import { VaultKeyStore } from '../src/pairing/embeddedVault.js';
import { deriveCredentialSigningKey } from '../src/pairing/hdDerivation.js';
import {
  createAgentSigningService,
  mintAgentSigningAuthorization,
} from '../src/pairing/agentSigningService.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
// Deterministic in-test seed material (BIP39 test-vector seed bytes).
const SEED_HEX = 'c55257c360c07c72029aebc1b53c05ed0362ada38ead3e3e9efa3708e53495531f09a6987599d18264c1e1c92f2cf141630c7a3c4ab7c81b2f001698e7463b04';
const PASS = 'vault-test-passphrase-9c41e2';
const SECRET = randomBytes(32).toString('hex');

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'vault-signing-service-test-'));
  const vault = new VaultKeyStore(root);
  const walletId = `w_${randomBytes(12).toString('hex')}`;
  const k = deriveCredentialSigningKey(Buffer.from(SEED_HEX, 'hex'), { credentialIndex: 0, keyIndex: 0 });
  vault.unlock(PASS);
  vault.stageDerivedKey(walletId, k.privateKeySeed, k.publicKeyHex, k.path);
  vault.ensure(walletId);
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const service = createAgentSigningService({
    keyStore: vault, network: CAIP2, allowedUid: uid === 0 ? 1000 : uid, authorizationSecret: SECRET,
  });
  return { root, vault, walletId, publicKeyHex: k.publicKeyHex, service };
}

let signNonce = 100;
function signRequest(walletId: string) {
  signNonce += 1;
  const transaction = {
    version: 1,
    header: {
      sender: '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E',
      nonce: signNonce, expiry: Math.floor(Date.now() / 1000) + 300,
      executionEnergyAmount: 300, numSignatures: 1,
      sponsor: { account: '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK', numSignatures: 1 },
    },
    payload: { type: 'transfer', toAddress: '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8', amount: '1' },
    signatures: { sender: {}, sponsor: {} },
  };
  const signable = Transaction.signableFromJSON(transaction as never);
  const unsigned = Transaction.preFinalized(signable as never);
  const digestHex = Buffer.from(AccountTransactionV1.signDigest(unsigned as never)).toString('hex');
  return {
    protocolVersion: 1,
    requestId: `req-${randomBytes(8).toString('hex')}`,
    operation: 'sign' as const,
    walletId,
    digest: digestHex,
    transaction,
    authorization: mintAgentSigningAuthorization(SECRET, walletId, digestHex),
  };
}

test('01. sign succeeds while unlocked', async () => {
  const { root, walletId, publicKeyHex, service } = setup();
  try {
    const res = await service.operate(signRequest(walletId));
    eq(res.outcome, 'ok', 'sign ok');
    eq((res.result as { publicKeyHex: string }).publicKeyHex, publicKeyHex, 'signs with the sealed key');
    const sig = (res.result as { signature: { 0: { 0: string } } }).signature;
    eq(typeof sig[0]['0'], 'string', 'signature present');
    eq(sig[0]['0'].length, 128, 'signature is 64 bytes hex');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('02. lock refuses sign, get_public_key, and create_key as vault_locked', async () => {
  const { root, vault, walletId, service } = setup();
  try {
    vault.lock();
    eq(vault.isUnlocked(), false, 'locked');
    const signed = await service.operate(signRequest(walletId));
    eq(signed.outcome, 'rejected', 'sign rejected');
    eq(signed.reason, 'vault_locked', 'sign reason is vault_locked, not signer_error');
    const pub = await service.operate({ protocolVersion: 1, requestId: 'req-pub', operation: 'get_public_key', walletId });
    eq(pub.outcome, 'rejected', 'get_public_key rejected');
    eq(pub.reason, 'vault_locked', 'get_public_key reason');
    const created = await service.operate({ protocolVersion: 1, requestId: 'req-create', operation: 'create_key', walletId });
    eq(created.outcome, 'rejected', 'create_key rejected');
    eq(created.reason, 'vault_locked', 'create_key reason');
    // Key-presence reads need no unlock: they read files only.
    const has = await service.operate({ protocolVersion: 1, requestId: 'req-has', operation: 'has_key', walletId });
    eq(has.outcome, 'ok', 'has_key still answers while locked');
    eq((has.result as { has: boolean }).has, true, 'key present');
    const state = await service.operate({ protocolVersion: 1, requestId: 'req-state', operation: 'get_key_state', walletId });
    eq(state.outcome, 'ok', 'get_key_state still answers while locked');
    eq((state.result as { status: string }).status, 'active', 'custody state readable');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('03. unlock after lock restores signing with the same key', async () => {
  const { root, vault, walletId, publicKeyHex, service } = setup();
  try {
    vault.lock();
    const denied = await service.operate(signRequest(walletId));
    eq(denied.reason, 'vault_locked', 'refused while locked');
    vault.unlock(PASS);
    eq(vault.isUnlocked(), true, 'unlocked again');
    const res = await service.operate(signRequest(walletId));
    eq(res.outcome, 'ok', 'sign ok after re-unlock');
    eq((res.result as { publicKeyHex: string }).publicKeyHex, publicKeyHex, 'same key after re-unlock');
  } finally {
    rmSync(root, { recursive: true, force: true });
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
console.log(`\nvault-lock-signing-service: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
