/**
 * Agent signing service tests — in-process `operate()` + client unit tests.
 *
 * Covers the authorization protocol (mint/verify/tamper/mismatch/expiry,
 * single-use, replay), key operations, digest recomputation from a validated
 * V1 transaction (never trust a bare digest), expiry/energy policy, request
 * validation, request-id reuse, and the client's fail-closed behaviour when
 * the service is unreachable.
 *
 * The real socket / separate-process end-to-end is in
 * `agent-signing-service-ipc.test.mts` (it requires a non-root runner).
 *
 * Offline. No node, no transaction, no broadcast.
 */

import { eq, ok, notOk } from './helpers.mjs';
import { randomBytes, createPublicKey, verify as edVerify } from 'node:crypto';
import { Transaction } from '@concordium/web-sdk';
import { AccountTransactionV1 } from '@concordium/web-sdk/transactions';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import {
  createAgentSigningService,
  mintAgentSigningAuthorization,
  verifyAgentSigningAuthorization,
  AgentSigningServiceClient,
  type AgentSigningRequest,
} from '../src/pairing/agentSigningService.js';

const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const SENDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const RECIPIENT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const SPONSOR = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const NOW = 1_782_720_000; // fixed epoch seconds for the suite
const SECRET = randomBytes(32).toString('hex');
const WALLET_A = 'w_' + '11'.repeat(12);
const WALLET_B = 'w_' + '22'.repeat(12);

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function makeService(over: { maxEnergy?: bigint; allowedUid?: number } = {}) {
  return createAgentSigningService({
    keyStore: new InMemoryWalletKeyStore(),
    network: NETWORK,
    // In-process tests never hit the socket peer check, but the constructor
    // refuses uid 0 by design — use a positive uid even when running as root.
    allowedUid: over.allowedUid ?? 1000,
    authorizationSecret: SECRET,
    now: () => NOW * 1000,
    ...(over.maxEnergy !== undefined ? { maxEnergy: over.maxEnergy } : {}),
  });
}

/** Independent digest computation (raw SDK calls, not the module helper). */
function digestOf(tx: Record<string, unknown>): string {
  return Buffer.from(AccountTransactionV1.signDigest(
    Transaction.preFinalized(Transaction.signableFromJSON(tx as never)),
  )).toString('hex');
}

/** Signable fixture: sponsor pays the fee for a sender→recipient transfer. */
const fixtureTx = (over: Record<string, unknown> = {}) => ({
  version: 1,
  header: {
    sender: SENDER,
    nonce: 7,
    expiry: NOW + 200,
    executionEnergyAmount: 300,
    numSignatures: 1,
    sponsor: { account: SPONSOR, numSignatures: 1 },
  },
  payload: { type: 'transfer', toAddress: RECIPIENT, amount: '250000' },
  signatures: { sender: { 0: { 0: 'aa'.repeat(64) } }, sponsor: {} },
  ...over,
});

function auth(walletId: string, digest: string, over: { expiresAt?: number; nonce?: string } = {}) {
  return mintAgentSigningAuthorization(SECRET, walletId, digest, over.expiresAt ?? NOW * 1000 + 60_000);
}

function signReq(over: Partial<AgentSigningRequest> = {}): AgentSigningRequest {
  return {
    protocolVersion: 1,
    requestId: 'r_' + randomBytes(6).toString('hex'),
    operation: 'sign',
    walletId: WALLET_A,
    digest: 'ab'.repeat(32),
    ...over,
  } as AgentSigningRequest;
}

function verifySig(pubHex: string, digest: Uint8Array, sigHex: string): boolean {
  const pubDer = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(pubHex, 'hex')]);
  return edVerify(null, Buffer.from(digest), createPublicKey({ key: pubDer, format: 'der', type: 'spki' }), Buffer.from(sigHex, 'hex'));
}

function result<T>(res: { result: unknown }): T {
  return res.result as T;
}

// ── 1. authorization protocol ───────────────────────────────────────────────

test('01. authorization mint/verify round-trips; tamper/mismatch/expiry rejected', () => {
  const digest = 'ab'.repeat(32);
  const token = auth(WALLET_A, digest);
  eq(verifyAgentSigningAuthorization(SECRET, token, WALLET_A, digest, NOW * 1000).ok, true, 'round-trips');
  const tampered = token.slice(0, -1) + (token.at(-1) === 'a' ? 'b' : 'a');
  eq((verifyAgentSigningAuthorization(SECRET, tampered, WALLET_A, digest, NOW * 1000) as { reason: string }).reason, 'authorization_invalid', 'tampered mac');
  eq((verifyAgentSigningAuthorization(SECRET, token, WALLET_B, digest, NOW * 1000) as { reason: string }).reason, 'authorization_mismatch', 'wrong wallet');
  eq((verifyAgentSigningAuthorization(SECRET, token, WALLET_A, 'cd'.repeat(32), NOW * 1000) as { reason: string }).reason, 'authorization_mismatch', 'wrong digest');
  const expired = auth(WALLET_A, digest, { expiresAt: NOW * 1000 - 1 });
  eq((verifyAgentSigningAuthorization(SECRET, expired, WALLET_A, digest, NOW * 1000) as { reason: string }).reason, 'authorization_expired', 'expired');
  eq((verifyAgentSigningAuthorization(randomBytes(32).toString('hex'), token, WALLET_A, digest, NOW * 1000) as { reason: string }).reason, 'authorization_invalid', 'wrong secret');
  eq((verifyAgentSigningAuthorization(SECRET, 'garbage', WALLET_A, digest, NOW * 1000) as { reason: string }).reason, 'authorization_invalid', 'malformed token');
});

test('02. service construction fails closed on a bad secret / bad allowedUid', () => {
  let threw = false;
  try {
    createAgentSigningService({ keyStore: new InMemoryWalletKeyStore(), network: NETWORK, allowedUid: 1000, authorizationSecret: 'short' });
  } catch (e) {
    threw = true;
    ok(/authorizationSecret/.test((e as Error).message), 'reason names the secret');
  }
  ok(threw, 'short secret rejected at construction');
  threw = false;
  try {
    createAgentSigningService({ keyStore: new InMemoryWalletKeyStore(), network: NETWORK, allowedUid: 0, authorizationSecret: SECRET });
  } catch (e) {
    threw = true;
    ok(/allowedUid/.test((e as Error).message), 'reason names allowedUid');
  }
  ok(threw, 'uid 0 refused at construction');
});

// ── 2. key operations + signing through operate() ───────────────────────────

test('03. sign via operate(): signature verifies; key ops work', async () => {
  const service = makeService();
  const digest = 'ab'.repeat(32);
  const created = await service.operate({ protocolVersion: 1, requestId: 'create-1', operation: 'create_key', walletId: WALLET_A });
  eq(created.outcome, 'ok', 'create_key');
  eq(result<{ created: boolean }>(created).created, true, 'created flag');
  const pub = await service.operate({ protocolVersion: 1, requestId: 'pub-1', operation: 'get_public_key', walletId: WALLET_A });
  eq(pub.outcome, 'ok', 'get_public_key');
  const pubHex = result<{ publicKeyHex: string }>(pub).publicKeyHex;
  ok(/^[0-9a-f]{64}$/.test(pubHex), 'public key shape');
  const has = await service.operate({ protocolVersion: 1, requestId: 'has-1', operation: 'has_key', walletId: WALLET_A });
  eq(result<{ has: boolean }>(has).has, true, 'has_key true');
  const signed = await service.operate(signReq({ authorization: auth(WALLET_A, digest) }));
  eq(signed.outcome, 'ok', 'sign');
  const sigHex = result<{ signature: { 0: { 0: string } } }>(signed).signature[0][0];
  ok(verifySig(pubHex, Buffer.from(digest, 'hex'), sigHex), 'signature verifies');
  const removed = await service.operate({ protocolVersion: 1, requestId: 'rm-1', operation: 'remove_key', walletId: WALLET_A });
  eq(removed.outcome, 'ok', 'remove_key');
  const gone = await service.operate({ protocolVersion: 1, requestId: 'pub-2', operation: 'get_public_key', walletId: WALLET_A });
  eq(gone.outcome, 'rejected', 'key gone');
  eq(gone.reason, 'key_not_found', 'reason');
  const signAfterRemove = await service.operate(signReq({ authorization: auth(WALLET_A, digest), requestId: 'sign-2' }));
  eq(signAfterRemove.outcome, 'rejected', 'sign after remove rejected');
  eq(signAfterRemove.reason, 'key_not_found', 'reason');
  const hasAfter = await service.operate({ protocolVersion: 1, requestId: 'has-2', operation: 'has_key', walletId: WALLET_A });
  eq(result<{ has: boolean }>(hasAfter).has, false, 'has_key false after removal');
});

test('04. rotate_key begins a two-phase rotation: old key keeps signing until confirm_rotation', async () => {
  const service = makeService();
  await service.operate({ protocolVersion: 1, requestId: 'c-1', operation: 'create_key', walletId: WALLET_A });
  const before = await service.operate({ protocolVersion: 1, requestId: 'p-1', operation: 'get_public_key', walletId: WALLET_A });
  const beforeHex = result<{ publicKeyHex: string }>(before).publicKeyHex;
  const digest = 'ab'.repeat(32);
  const rotated = await service.operate({ protocolVersion: 1, requestId: 'rot-1', operation: 'rotate_key', walletId: WALLET_A });
  eq(rotated.outcome, 'ok', 'rotate_key');
  const rot = result<{ publicKeyHex: string; previousPublicKeyHex: string; status: string }>(rotated);
  ok(rot.publicKeyHex !== beforeHex, 'fresh key');
  eq(rot.previousPublicKeyHex, beforeHex, 'previous key recorded');
  eq(rot.status, 'pending', 'pending until confirmed');
  // The old key is still the live key: it is what get_public_key returns,
  // and it still signs.
  const stillOld = await service.operate({ protocolVersion: 1, requestId: 'p-2', operation: 'get_public_key', walletId: WALLET_A });
  eq(result<{ publicKeyHex: string }>(stillOld).publicKeyHex, beforeHex, 'old key still active');
  const signedOld = await service.operate(signReq({ authorization: auth(WALLET_A, digest), requestId: 's-1' }));
  eq(signedOld.outcome, 'ok', 'old key still signs');
  ok(verifySig(beforeHex, Buffer.from(digest, 'hex'), result<{ signature: { 0: { 0: string } } }>(signedOld).signature[0][0]), 'signature verifies against the old key');
  // A second rotate while one is pending is refused.
  const second = await service.operate({ protocolVersion: 1, requestId: 'rot-2', operation: 'rotate_key', walletId: WALLET_A });
  eq(second.outcome, 'rejected', 'second rotate refused');
  eq(second.reason, 'rotation_pending', 'reason');
  // Confirm promotes the pending key.
  const confirmed = await service.operate({ protocolVersion: 1, requestId: 'conf-1', operation: 'confirm_rotation', walletId: WALLET_A });
  eq(confirmed.outcome, 'ok', 'confirm_rotation');
  eq(result<{ publicKeyHex: string }>(confirmed).publicKeyHex, rot.publicKeyHex, 'pending key promoted');
  const after = await service.operate({ protocolVersion: 1, requestId: 'p-3', operation: 'get_public_key', walletId: WALLET_A });
  eq(result<{ publicKeyHex: string }>(after).publicKeyHex, rot.publicKeyHex, 'new key is the live key');
  const signedNew = await service.operate(signReq({ authorization: auth(WALLET_A, digest), requestId: 's-2' }));
  eq(signedNew.outcome, 'ok', 'new key signs');
  const newSigHex = result<{ signature: { 0: { 0: string } } }>(signedNew).signature[0][0];
  ok(verifySig(rot.publicKeyHex, Buffer.from(digest, 'hex'), newSigHex), 'signature verifies against the new key');
  notOk(verifySig(beforeHex, Buffer.from(digest, 'hex'), newSigHex), 'old key does not verify the new signature');
  // A second confirm with nothing pending is refused.
  const reconfirm = await service.operate({ protocolVersion: 1, requestId: 'conf-2', operation: 'confirm_rotation', walletId: WALLET_A });
  eq(reconfirm.outcome, 'rejected', 'second confirm refused');
  eq(reconfirm.reason, 'no_pending_rotation', 'reason');
});

test('04b. cancel_rotation discards the pending key; the old key keeps signing', async () => {
  const service = makeService();
  await service.operate({ protocolVersion: 1, requestId: 'c-1', operation: 'create_key', walletId: WALLET_B });
  const before = await service.operate({ protocolVersion: 1, requestId: 'p-1', operation: 'get_public_key', walletId: WALLET_B });
  const beforeHex = result<{ publicKeyHex: string }>(before).publicKeyHex;
  const rotated = await service.operate({ protocolVersion: 1, requestId: 'rot-1', operation: 'rotate_key', walletId: WALLET_B });
  eq(rotated.outcome, 'ok', 'rotate_key');
  const cancelled = await service.operate({ protocolVersion: 1, requestId: 'cancel-1', operation: 'cancel_rotation', walletId: WALLET_B });
  eq(cancelled.outcome, 'ok', 'cancel_rotation');
  eq(result<{ publicKeyHex: string }>(cancelled).publicKeyHex, beforeHex, 'old key restored as the live key');
  const after = await service.operate({ protocolVersion: 1, requestId: 'p-2', operation: 'get_public_key', walletId: WALLET_B });
  eq(result<{ publicKeyHex: string }>(after).publicKeyHex, beforeHex, 'old key still the live key');
  const digest = 'ab'.repeat(32);
  const signed = await service.operate(signReq({ walletId: WALLET_B, authorization: auth(WALLET_B, digest), requestId: 's-1' }));
  eq(signed.outcome, 'ok', 'old key still signs after cancel');
  // Cancelling again with nothing pending is refused.
  const recancel = await service.operate({ protocolVersion: 1, requestId: 'cancel-2', operation: 'cancel_rotation', walletId: WALLET_B });
  eq(recancel.outcome, 'rejected', 'second cancel refused');
  eq(recancel.reason, 'no_pending_rotation', 'reason');
});

// ── 3. authorization consumption + replay ───────────────────────────────────

test('05. an authorization is single-use: second use is authorization_replayed', async () => {
  const service = makeService();
  await service.operate({ protocolVersion: 1, requestId: 'c-1', operation: 'create_key', walletId: WALLET_A });
  const digest = 'ab'.repeat(32);
  const token = auth(WALLET_A, digest);
  const first = await service.operate(signReq({ authorization: token, requestId: 's-1' }));
  eq(first.outcome, 'ok', 'first use');
  const second = await service.operate(signReq({ authorization: token, requestId: 's-2' }));
  eq(second.outcome, 'rejected', 'second use rejected');
  eq(second.reason, 'authorization_replayed', 'reason');
});

test('06. sign without authorization is a protocol error; bad digest/wallet rejected', async () => {
  const service = makeService();
  await service.operate({ protocolVersion: 1, requestId: 'c-1', operation: 'create_key', walletId: WALLET_A });
  const noAuth = await service.operate(signReq({}));
  eq(noAuth.outcome, 'protocol_error', 'no authorization');
  eq(noAuth.reason, 'authorization_missing', 'reason');
  const wrongAuth = await service.operate(signReq({ authorization: auth(WALLET_B, 'ab'.repeat(32)), requestId: 's-x' }));
  eq(wrongAuth.outcome, 'rejected', 'authorization for another wallet');
  eq(wrongAuth.reason, 'authorization_mismatch', 'reason');
  const badDigest = await service.operate(signReq({ digest: 'not-hex', authorization: auth(WALLET_A, 'ab'.repeat(32)), requestId: 's-y' }));
  eq(badDigest.outcome, 'protocol_error', 'bad digest');
  eq(badDigest.reason, 'invalid_digest', 'reason');
  const badWallet = await service.operate(signReq({ walletId: 'garbage', authorization: auth(WALLET_A, 'ab'.repeat(32)), requestId: 's-z' }));
  eq(badWallet.outcome, 'protocol_error', 'bad wallet id');
  eq(badWallet.reason, 'invalid_wallet_id', 'reason');
});

// ── 4. digest recomputation from a validated transaction ────────────────────

test('07. digest must match the supplied transaction (recomputed, never trusted)', async () => {
  const service = makeService();
  await service.operate({ protocolVersion: 1, requestId: 'c-1', operation: 'create_key', walletId: WALLET_A });
  const tx = fixtureTx();
  const realDigest = digestOf(tx);
  const pub = await service.operate({ protocolVersion: 1, requestId: 'p-1', operation: 'get_public_key', walletId: WALLET_A });
  const pubHex = result<{ publicKeyHex: string }>(pub).publicKeyHex;

  const mismatch = await service.operate(signReq({
    requestId: 's-mismatch', digest: 'ab'.repeat(32),
    authorization: auth(WALLET_A, 'ab'.repeat(32)), transaction: tx,
  }));
  eq(mismatch.outcome, 'rejected', 'digest mismatch refused');
  eq(mismatch.reason, 'digest_mismatch', 'reason');

  const good = await service.operate(signReq({
    requestId: 's-good', digest: realDigest,
    authorization: auth(WALLET_A, realDigest), transaction: tx,
  }));
  eq(good.outcome, 'ok', 'matching digest signs');
  ok(verifySig(pubHex, Buffer.from(realDigest, 'hex'), result<{ signature: { 0: { 0: string } } }>(good).signature[0][0]), 'signature verifies');

  const expiredTx = fixtureTx({ header: { ...fixtureTx().header, expiry: NOW - 10 } });
  const expiredDigest = digestOf(expiredTx);
  const expired = await service.operate(signReq({
    requestId: 's-exp', digest: expiredDigest,
    authorization: auth(WALLET_A, expiredDigest), transaction: expiredTx,
  }));
  eq(expired.outcome, 'rejected', 'expired transaction refused');
  eq(expired.reason, 'transaction_expired', 'reason');
});

test('08. energy above the service cap is refused before any signing', async () => {
  const service = makeService({ maxEnergy: 100n });
  await service.operate({ protocolVersion: 1, requestId: 'c-1', operation: 'create_key', walletId: WALLET_A });
  const tx = fixtureTx();
  const digest = digestOf(tx);
  const r = await service.operate(signReq({
    requestId: 's-energy', digest, authorization: auth(WALLET_A, digest), transaction: tx,
  }));
  eq(r.outcome, 'rejected', 'energy over cap refused');
  eq(r.reason, 'energy_exceeds_cap', 'reason');
});

// ── 5. request validation + replay protection ───────────────────────────────

test('09. malformed requests are protocol errors', async () => {
  const service = makeService();
  const v2 = await service.operate({ protocolVersion: 2, requestId: 'x-1', operation: 'has_key', walletId: WALLET_A });
  eq(v2.outcome, 'protocol_error', 'unsupported protocol version');
  eq(v2.reason, 'unsupported_protocol', 'reason');
  const unknown = await service.operate({ protocolVersion: 1, requestId: 'x-2', operation: 'bogus', walletId: WALLET_A } as never);
  eq(unknown.outcome, 'protocol_error', 'unknown operation');
  eq(unknown.reason, 'unknown_operation', 'reason');
  const noId = await service.operate({ protocolVersion: 1, operation: 'has_key', walletId: WALLET_A } as never);
  eq(noId.outcome, 'protocol_error', 'missing request id');
  eq(noId.reason, 'invalid_field', 'reason');
});

test('10. identical requestId+content returns the original; reuse with different content is a protocol error', async () => {
  const service = makeService();
  await service.operate({ protocolVersion: 1, requestId: 'c-1', operation: 'create_key', walletId: WALLET_A });
  const digest = 'ab'.repeat(32);
  const token = auth(WALLET_A, digest);
  const req = signReq({ authorization: token, requestId: 'replay-1' });
  const first = await service.operate(req);
  eq(first.outcome, 'ok', 'first');
  const again = await service.operate(req);
  eq(again.outcome, 'ok', 'identical retry returns the original');
  eq(JSON.stringify(again), JSON.stringify(first), 'identical response');
  const reuse = await service.operate(signReq({ authorization: auth(WALLET_A, 'cd'.repeat(32)), digest: 'cd'.repeat(32), requestId: 'replay-1' }));
  eq(reuse.outcome, 'protocol_error', 'id reuse with different content');
  eq(reuse.reason, 'request_id_reuse', 'reason');
});

test('11. the authorization is consumed even when signing fails (no retry with a spent token)', async () => {
  const service = makeService();
  // No key created for WALLET_A: the sign fails with key_not_found, and the
  // authorization is still consumed (consume happens before signing).
  const digest = 'ab'.repeat(32);
  const token = auth(WALLET_A, digest);
  const first = await service.operate(signReq({ authorization: token, requestId: 'f-1' }));
  eq(first.outcome, 'rejected', 'sign without a key rejected');
  eq(first.reason, 'key_not_found', 'reason');
  const second = await service.operate(signReq({ authorization: token, requestId: 'f-2' }));
  eq(second.outcome, 'rejected', 'second use of the same token rejected');
  eq(second.reason, 'authorization_replayed', 'reason');
});

// ── 6. client fail-closed ───────────────────────────────────────────────────

test('12. client fails closed when the service is unreachable', () => {
  const client = new AgentSigningServiceClient({ socketPath: '/tmp/does-not-exist-agent-signing.sock', authorizationSecret: SECRET });
  let threw = false;
  try {
    client.load(WALLET_A);
  } catch (e) {
    threw = true;
    ok(/signing_service_unavailable/.test((e as Error).message), 'transport failure named');
  }
  ok(threw, 'load() throws when unreachable');
  threw = false;
  try {
    client.has(WALLET_A);
  } catch (e) {
    threw = true;
    ok(/signing_service_unavailable/.test((e as Error).message), 'has() also fails closed');
  }
  ok(threw, 'has() throws when unreachable');
  threw = false;
  try {
    client.ensure(WALLET_A);
  } catch (e) {
    threw = true;
    ok(/signing_service_unavailable/.test((e as Error).message), 'ensure() also fails closed');
  }
  ok(threw, 'ensure() throws when unreachable');
});

test('13. client construction validates its own config', () => {
  let threw = false;
  try {
    new AgentSigningServiceClient({ socketPath: '', authorizationSecret: SECRET });
  } catch {
    threw = true;
  }
  ok(threw, 'empty socket path rejected');
  threw = false;
  try {
    new AgentSigningServiceClient({ socketPath: '/tmp/x.sock', authorizationSecret: 'short' });
  } catch {
    threw = true;
  }
  ok(threw, 'short secret rejected');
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
console.log(`\nagent-signing-service: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
