/**
 * Agent key custody tests — independent keys, the signing boundary,
 * rotation, revocation/suspension, file permissions, atomic storage.
 *
 * Covers, against the real code (no mocks of the boundary):
 * - Agent A and Agent B have independent key material, key files, and
 *   custody state — nothing shared.
 * - Cross-agent signing rejection: an authorization minted for A cannot
 *   sign with B's key (authorization_mismatch), in either direction.
 * - Unauthorized IPC rejection: wrong secret, replayed authorization,
 *   dead socket — fail-closed, zero signatures. (Wrong-UID peer
 *   rejection is covered by the real-socket suite
 *   `agent-signing-service-ipc.test.mts`, run as the ubuntu user.)
 * - Missing key store: a wallet with no key, and a key root deleted
 *   out from under the store, both fail closed — no signing, no fallback
 *   to an in-process key.
 * - Rotation: begin → old key still signs; confirm → new key signs, old
 *   key does not; cancel → old key signs; rotate with no key throws;
 *   second begin while pending throws; every transition is in the audit log.
 * - Revocation/suspension: refused at the signing boundary before any
 *   signing; state is durable across a store restart and auditable;
 *   resume-after-revoke is refused; on-chain revocation is never claimed
 *   without evidence (`onChainRevocation` stays `not_confirmed`).
 * - Protected file permissions (0o600 files / 0o700 dir) and atomic
 *   storage (valid JSON after every operation, no `.tmp-*` leftovers).
 *
 * Offline. No node, no transaction, no broadcast. Temp fixtures only,
 * deleted afterwards. No real production keys.
 */

import { eq, ok, notOk } from './helpers.mjs';
import { randomBytes, createPublicKey, verify as edVerify } from 'node:crypto';
import { mkdtempSync, rmSync, readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileWalletKeyStore, InMemoryWalletKeyStore, keyStoreErrorCode } from '../src/pairing/walletSigner.js';
import {
  createAgentSigningService,
  mintAgentSigningAuthorization,
  AgentSigningServiceClient,
} from '../src/pairing/agentSigningService.js';

const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const NOW = 1_782_720_000; // fixed epoch seconds for the suite
const SECRET = randomBytes(32).toString('hex');
const WRONG_SECRET = randomBytes(32).toString('hex');
const WALLET_A = 'w_' + 'aa'.repeat(12);
const WALLET_B = 'w_' + 'bb'.repeat(12);
const DIGEST = 'ab'.repeat(32);

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function makeService(keyStore: InMemoryWalletKeyStore | FileWalletKeyStore) {
  return createAgentSigningService({
    keyStore,
    network: NETWORK,
    allowedUid: 1000,
    authorizationSecret: SECRET,
    now: () => NOW * 1000,
  });
}

function auth(walletId: string, digest: string, secret: string = SECRET) {
  return mintAgentSigningAuthorization(secret, walletId, digest, NOW * 1000 + 60_000);
}

function signReq(walletId: string, token: string, requestId: string) {
  return { protocolVersion: 1, requestId, operation: 'sign' as const, walletId, digest: DIGEST, authorization: token };
}

function verifySig(pubHex: string, digest: Uint8Array, sigHex: string): boolean {
  const pubDer = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(pubHex, 'hex')]);
  return edVerify(null, Buffer.from(digest), createPublicKey({ key: pubDer, format: 'der', type: 'spki' }), Buffer.from(sigHex, 'hex'));
}

function result<T>(res: { result: unknown }): T {
  return res.result as T;
}

/** Every *.json / *.key file in the dir parses; no temp files left behind. */
function assertAtomicDir(dir: string, label: string) {
  const names = readdirSync(dir);
  ok(!names.some((n) => n.includes('.tmp-')), `${label}: no .tmp-* leftovers`);
  for (const n of names) {
    if (n.endsWith('.json')) {
      JSON.parse(readFileSync(join(dir, n), 'utf8'));
    }
    if (n.endsWith('.key') || n.endsWith('.key.pending') || n.includes('.key.retired-')) {
      const parsed = JSON.parse(readFileSync(join(dir, n), 'utf8'));
      ok(typeof parsed.publicKeyHex === 'string' && /^[0-9a-f]{64}$/.test(parsed.publicKeyHex), `${label}: ${n} parses with a public key`);
    }
  }
}

function readEvents(dir: string): Array<{ event: string; detail: string }> {
  const p = join(dir, 'events.jsonl');
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// ── 1. independence ─────────────────────────────────────────────────────────

test('01. Agent A and Agent B have independent keys, files, and state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agenttrust-custody-'));
  try {
    const store = new FileWalletKeyStore(dir);
    const a = store.ensure(WALLET_A);
    const b = store.ensure(WALLET_B);
    ok(a.publicKeyHex !== b.publicKeyHex, 'different key material');
    ok(/^[0-9a-f]{64}$/.test(a.publicKeyHex) && /^[0-9a-f]{64}$/.test(b.publicKeyHex), 'public key shape');
    // Different key files, different content — no shared state.
    const aFile = readFileSync(join(dir, `${WALLET_A}.key`), 'utf8');
    const bFile = readFileSync(join(dir, `${WALLET_B}.key`), 'utf8');
    ok(aFile !== bFile, 'different key files');
    ok(JSON.parse(aFile).publicKeyHex === a.publicKeyHex, 'A file holds A key');
    ok(JSON.parse(bFile).publicKeyHex === b.publicKeyHex, 'B file holds B key');
    // Independent custody state: suspending A leaves B active.
    store.suspend(WALLET_A, 'test');
    eq(store.keyState(WALLET_A).status, 'suspended', 'A suspended');
    eq(store.keyState(WALLET_B).status, 'active', 'B still active');
    store.resume(WALLET_A);
    eq(store.keyState(WALLET_A).status, 'active', 'A resumed independently');
    assertAtomicDir(dir, 'independence');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 2. cross-agent signing rejection ────────────────────────────────────────

test('02. an authorization for A cannot sign with B key, in either direction', async () => {
  const service = makeService(new InMemoryWalletKeyStore());
  await service.operate({ protocolVersion: 1, requestId: 'c-a', operation: 'create_key', walletId: WALLET_A });
  await service.operate({ protocolVersion: 1, requestId: 'c-b', operation: 'create_key', walletId: WALLET_B });
  const pubA = result<{ publicKeyHex: string }>(await service.operate({ protocolVersion: 1, requestId: 'p-a', operation: 'get_public_key', walletId: WALLET_A })).publicKeyHex;
  const pubB = result<{ publicKeyHex: string }>(await service.operate({ protocolVersion: 1, requestId: 'p-b', operation: 'get_public_key', walletId: WALLET_B })).publicKeyHex;
  ok(pubA !== pubB, 'keys differ');

  // A's authorization presented for B's wallet: rejected, zero signatures.
  const crossAB = await service.operate(signReq(WALLET_B, auth(WALLET_A, DIGEST), 'x-ab'));
  eq(crossAB.outcome, 'rejected', 'A authz for B rejected');
  eq(crossAB.reason, 'authorization_mismatch', 'reason');
  ok(!('result' in crossAB) || (crossAB as { result?: unknown }).result === undefined || (crossAB as { result: { signature?: unknown } }).result?.signature === undefined, 'no signature produced');
  // And the reverse direction.
  const crossBA = await service.operate(signReq(WALLET_A, auth(WALLET_B, DIGEST), 'x-ba'));
  eq(crossBA.outcome, 'rejected', 'B authz for A rejected');
  eq(crossBA.reason, 'authorization_mismatch', 'reason');
  // Each agent's own authorization signs with its own key only.
  const ownA = await service.operate(signReq(WALLET_A, auth(WALLET_A, DIGEST), 'o-a'));
  eq(ownA.outcome, 'ok', 'A signs with A authz');
  ok(verifySig(pubA, Buffer.from(DIGEST, 'hex'), result<{ signature: { 0: { 0: string } } }>(ownA).signature[0][0]), 'A signature verifies against A key');
  notOk(verifySig(pubB, Buffer.from(DIGEST, 'hex'), result<{ signature: { 0: { 0: string } } }>(ownA).signature[0][0]), 'A signature does not verify against B key');
  const ownB = await service.operate(signReq(WALLET_B, auth(WALLET_B, DIGEST), 'o-b'));
  eq(ownB.outcome, 'ok', 'B signs with B authz');
  ok(verifySig(pubB, Buffer.from(DIGEST, 'hex'), result<{ signature: { 0: { 0: string } } }>(ownB).signature[0][0]), 'B signature verifies against B key');
});

// ── 3. unauthorized IPC rejection ───────────────────────────────────────────

test('03. wrong secret, replayed authorization, dead socket fail closed with zero signatures', async () => {
  const service = makeService(new InMemoryWalletKeyStore());
  await service.operate({ protocolVersion: 1, requestId: 'c-1', operation: 'create_key', walletId: WALLET_A });
  const pubA = result<{ publicKeyHex: string }>(await service.operate({ protocolVersion: 1, requestId: 'p-1', operation: 'get_public_key', walletId: WALLET_A })).publicKeyHex;

  // Wrong secret: the authorization never verifies.
  const wrongSecret = await service.operate(signReq(WALLET_A, auth(WALLET_A, DIGEST, WRONG_SECRET), 'w-1'));
  eq(wrongSecret.outcome, 'rejected', 'wrong secret rejected');
  eq(wrongSecret.reason, 'authorization_invalid', 'reason');
  // Replayed authorization: first use signs, second use is refused.
  const token = auth(WALLET_A, DIGEST);
  const first = await service.operate(signReq(WALLET_A, token, 'r-1'));
  eq(first.outcome, 'ok', 'first use signs');
  ok(verifySig(pubA, Buffer.from(DIGEST, 'hex'), result<{ signature: { 0: { 0: string } } }>(first).signature[0][0]), 'first signature verifies');
  const replay = await service.operate(signReq(WALLET_A, token, 'r-2'));
  eq(replay.outcome, 'rejected', 'replay rejected');
  eq(replay.reason, 'authorization_replayed', 'reason');
  // Dead socket: the client fails closed, never falls back to a local key.
  const client = new AgentSigningServiceClient({ socketPath: '/tmp/does-not-exist-agent-key-custody.sock', authorizationSecret: SECRET });
  let threw = false;
  try {
    client.load(WALLET_A);
  } catch (e) {
    threw = true;
    ok(/signing_service_unavailable/.test((e as Error).message), 'transport failure named');
  }
  ok(threw, 'dead socket throws instead of signing');
});

// ── 4. missing key store ────────────────────────────────────────────────────

test('04. missing key fails closed: no signing, no fallback to an in-process key', async () => {
  const service = makeService(new InMemoryWalletKeyStore());
  // Wallet never created: the boundary refuses before any signing.
  const missing = await service.operate(signReq(WALLET_A, auth(WALLET_A, DIGEST), 'm-1'));
  eq(missing.outcome, 'rejected', 'missing key rejected');
  eq(missing.reason, 'key_not_found', 'reason');
  eq(result<{ has: boolean }>(await service.operate({ protocolVersion: 1, requestId: 'h-1', operation: 'has_key', walletId: WALLET_A })).has, false, 'has_key false');

  // Key root deleted out from under a file store: same fail-closed shape.
  const dir = mkdtempSync(join(tmpdir(), 'agenttrust-custody-'));
  try {
    const store = new FileWalletKeyStore(dir);
    store.ensure(WALLET_A);
    eq(store.keyState(WALLET_A).status, 'active', 'active before delete');
    rmSync(dir, { recursive: true, force: true });
    eq(store.keyState(WALLET_A).status, 'absent', 'absent after root deleted');
    eq(store.has(WALLET_A), false, 'has false after root deleted');
    eq(store.load(WALLET_A), null, 'load null after root deleted — no fallback key');
    const deadService = makeService(store);
    const gone = await deadService.operate(signReq(WALLET_A, auth(WALLET_A, DIGEST), 'm-2'));
    eq(gone.outcome, 'rejected', 'signing refused after root deleted');
    eq(gone.reason, 'key_not_found', 'reason');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 5. rotation ─────────────────────────────────────────────────────────────

test('05. rotation: begin keeps the old key signing, confirm promotes, cancel restores', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agenttrust-custody-'));
  try {
    const store = new FileWalletKeyStore(dir);
    const service = makeService(store);
    store.ensure(WALLET_A);
    const pub1 = store.load(WALLET_A)!.publicKeyHex;

    // Begin: pending file appears, active file unchanged, old key signs.
    const begun = store.rotate(WALLET_A);
    eq(begun.previousPublicKeyHex, pub1, 'previous key recorded');
    ok(begun.publicKeyHex !== pub1, 'fresh pending key');
    ok(existsSync(join(dir, `${WALLET_A}.key.pending`)), 'pending file exists');
    eq(store.keyState(WALLET_A).status, 'active', 'still active while pending');
    eq(store.keyState(WALLET_A).pendingPublicKeyHex, begun.publicKeyHex, 'pending key in state');
    const signedOld = await service.operate(signReq(WALLET_A, auth(WALLET_A, DIGEST), 'rot-s1'));
    eq(signedOld.outcome, 'ok', 'old key still signs');
    ok(verifySig(pub1, Buffer.from(DIGEST, 'hex'), result<{ signature: { 0: { 0: string } } }>(signedOld).signature[0][0]), 'verifies against the old key');
    assertAtomicDir(dir, 'rotation begin');

    // Cancel: pending file gone, old key still the live key.
    const cancelled = store.cancelRotation(WALLET_A);
    eq(cancelled.publicKeyHex, pub1, 'old key restored');
    ok(!existsSync(join(dir, `${WALLET_A}.key.pending`)), 'pending file gone after cancel');
    eq(store.keyState(WALLET_A).pendingPublicKeyHex, null, 'pending cleared in state');

    // Begin again, then confirm: new key signs, old key does not, retired file kept.
    const begun2 = store.rotate(WALLET_A);
    const confirmed = store.confirmRotation(WALLET_A);
    eq(confirmed.publicKeyHex, begun2.publicKeyHex, 'pending key promoted');
    eq(confirmed.previousPublicKeyHex, pub1, 'previous key recorded');
    ok(!existsSync(join(dir, `${WALLET_A}.key.pending`)), 'pending file gone after confirm');
    ok(existsSync(join(dir, `${WALLET_A}.key.retired-1`)), 'retired key kept for audit');
    eq(store.load(WALLET_A)!.publicKeyHex, begun2.publicKeyHex, 'new key is live');
    const signedNew = await service.operate(signReq(WALLET_A, auth(WALLET_A, DIGEST), 'rot-s2'));
    eq(signedNew.outcome, 'ok', 'new key signs');
    const newSig = result<{ signature: { 0: { 0: string } } }>(signedNew).signature[0][0];
    ok(verifySig(begun2.publicKeyHex, Buffer.from(DIGEST, 'hex'), newSig), 'verifies against the new key');
    notOk(verifySig(pub1, Buffer.from(DIGEST, 'hex'), newSig), 'does not verify against the old key');
    assertAtomicDir(dir, 'rotation confirm');

    // Audit log records the whole rotation.
    const events = readEvents(dir).map((e) => e.event);
    for (const want of ['key_rotation_begun', 'key_rotation_cancelled', 'key_rotation_begun', 'key_rotation_confirmed']) {
      ok(events.includes(want), `event recorded: ${want}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('06. rotation errors: no key, second begin while pending, confirm/cancel with nothing pending', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agenttrust-custody-'));
  try {
    const store = new FileWalletKeyStore(dir);
    let code: string | null = null;
    try { store.rotate(WALLET_A); } catch (e) { code = keyStoreErrorCode(e); }
    eq(code, 'key_not_found', 'rotate with no key throws key_not_found');
    try { store.confirmRotation(WALLET_A); } catch (e) { code = keyStoreErrorCode(e); }
    eq(code, 'no_pending_rotation', 'confirm with nothing pending');
    try { store.cancelRotation(WALLET_A); } catch (e) { code = keyStoreErrorCode(e); }
    eq(code, 'no_pending_rotation', 'cancel with nothing pending');
    store.ensure(WALLET_A);
    store.rotate(WALLET_A);
    try { store.rotate(WALLET_A); } catch (e) { code = keyStoreErrorCode(e); }
    eq(code, 'rotation_pending', 'second begin while pending throws rotation_pending');
    store.cancelRotation(WALLET_A);
    assertAtomicDir(dir, 'rotation errors');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 6. revocation / suspension ──────────────────────────────────────────────

test('07. revocation and suspension refuse signing at the boundary, durably and auditable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agenttrust-custody-'));
  try {
    const store = new FileWalletKeyStore(dir);
    const service = makeService(store);
    store.ensure(WALLET_A);
    const pub1 = store.load(WALLET_A)!.publicKeyHex;

    // Suspend: the boundary refuses BEFORE any signing.
    store.suspend(WALLET_A, 'compromise suspected');
    eq(store.keyState(WALLET_A).status, 'suspended', 'suspended');
    const suspended = await service.operate(signReq(WALLET_A, auth(WALLET_A, DIGEST), 'susp-1'));
    eq(suspended.outcome, 'rejected', 'suspended key refused');
    eq(suspended.reason, 'key_suspended', 'reason');
    // Resume: signing works again with the same key.
    store.resume(WALLET_A);
    const resumed = await service.operate(signReq(WALLET_A, auth(WALLET_A, DIGEST), 'susp-2'));
    eq(resumed.outcome, 'ok', 'resumed key signs');
    ok(verifySig(pub1, Buffer.from(DIGEST, 'hex'), result<{ signature: { 0: { 0: string } } }>(resumed).signature[0][0]), 'same key after resume');

    // Revoke: terminal, immediate, and the key file is kept for audit.
    store.revokeKey(WALLET_A, 'key compromised');
    eq(store.keyState(WALLET_A).status, 'revoked', 'revoked');
    eq(store.keyState(WALLET_A).onChainRevocation, 'not_confirmed', 'on-chain revocation NOT claimed');
    ok(existsSync(join(dir, `${WALLET_A}.key`)), 'revoked key file kept for audit');
    const revoked = await service.operate(signReq(WALLET_A, auth(WALLET_A, DIGEST), 'rev-1'));
    eq(revoked.outcome, 'rejected', 'revoked key refused');
    eq(revoked.reason, 'key_revoked', 'reason');
    // Resume-after-revoke is refused.
    let code: string | null = null;
    try { store.resume(WALLET_A); } catch (e) { code = keyStoreErrorCode(e); }
    eq(code, 'key_revoked', 'resume after revoke refused');
    try { store.suspend(WALLET_A); } catch (e) { code = keyStoreErrorCode(e); }
    eq(code, 'key_revoked', 'suspend after revoke refused');

    // Durable across restart: a fresh store on the same dir sees the revocation.
    const reopened = new FileWalletKeyStore(dir);
    eq(reopened.keyState(WALLET_A).status, 'revoked', 'revocation survives restart');
    eq(reopened.keyState(WALLET_A).onChainRevocation, 'not_confirmed', 'still not claimed after restart');
    // Auditable: the event log names every transition, with the reason.
    const events = readEvents(dir);
    const names = events.map((e) => e.event);
    for (const want of ['key_suspended', 'key_resumed', 'key_revoked']) {
      ok(names.includes(want), `event recorded: ${want}`);
    }
    ok(events.find((e) => e.event === 'key_revoked')!.detail.includes('key compromised'), 'revocation reason in the audit log');
    // The on-chain revocation record is a separate, explicit step with evidence.
    reopened.recordOnChainRevocation(WALLET_A, 'pending', 'tx:deadbeef');
    eq(reopened.keyState(WALLET_A).onChainRevocation, 'pending', 'on-chain revocation recorded as pending with evidence');
    assertAtomicDir(dir, 'revocation');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 7. permissions + atomic storage ─────────────────────────────────────────

test('08. protected file permissions and atomic storage after every operation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agenttrust-custody-'));
  try {
    const store = new FileWalletKeyStore(dir);
    eq(statSync(dir).mode & 0o777, 0o700, 'key dir 0o700');
    store.ensure(WALLET_A);
    store.rotate(WALLET_A);
    store.confirmRotation(WALLET_A);
    store.suspend(WALLET_A, 'perm check');
    store.resume(WALLET_A);
    store.revokeKey(WALLET_A, 'perm check');
    // Every file the store created is 0o600.
    for (const n of readdirSync(dir)) {
      eq(statSync(join(dir, n)).mode & 0o777, 0o600, `${n} is 0o600`);
    }
    // State file is valid JSON with the revoked status; the retired key
    // from the rotation is still there; no temp files survived.
    const state = JSON.parse(readFileSync(join(dir, `${WALLET_A}.state.json`), 'utf8'));
    eq(state.status, 'revoked', 'state file valid JSON, revoked');
    ok(existsSync(join(dir, `${WALLET_A}.key.retired-1`)), 'retired key present');
    assertAtomicDir(dir, 'permissions');
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
console.log(`\nagent-key-custody: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
