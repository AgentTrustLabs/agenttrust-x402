/**
 * Phase 3 identity integrity tests (D3: HMAC-signed records; R-H02, R-H03,
 * R-M08, R-M09, R-M17, R-L03, R-L04, R-L07).
 *
 * Covers: HMAC sign/verify round-trip, hand-edited record → UNVERIFIED,
 * unsigned legacy record → quarantined, wrong key → quarantined, rotation
 * grace, `expiresAt` refresh per verification, 0600 record files, the
 * operator-authenticated revoke endpoint end-to-end with a chained
 * `identity.revoked` audit event, tampered chained-audit detection,
 * `purgeExpired` scheduling hook, no-role `getStatus` preferring the live
 * VERIFIED record, the `transitionStatus` guard on the verify path, and
 * fail-closed startup without an HMAC key.
 *
 * UNIT tests where a signature is involved: locally generated ed25519
 * keypairs via the official SDK `signMessage` (same scheme the Browser
 * Wallet uses). No live wallet, no network, no transaction, no real
 * account key. HTTP tests run against real loopback facilitators.
 * HMAC keys below are random per run and sign test records only.
 */

import { eq, ok, testIdentityHmacKey } from './helpers.mjs';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  existsSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { startFacilitator } from '../services/facilitator/src/server.js';
import { IdentityService } from '../services/facilitator/src/identity/signatureProof.js';
import {
  createIdentityChallenge,
  InMemoryIdentityChallengeStore,
} from '../services/facilitator/src/identity/challengeStore.js';
import {
  InMemoryVerificationRecordStore,
  JsonFileVerificationRecordStore,
} from '../services/facilitator/src/identity/verificationRecordStore.js';
import { createRecordSigner } from '../services/facilitator/src/identity/recordSigning.js';
import { AuditTrail } from '../src/audit/trail.js';
import {
  TOKEN_OWNER_1004,
  TOKEN_OWNER_1500,
} from '../services/facilitator/src/identity/roleBinding.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const OWNER_1004 = TOKEN_OWNER_1004;
const OWNER_1500 = TOKEN_OWNER_1500;

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

/** Locally generated test key (UNIT only — never a real account key). */
function makeTestKey(address: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      const sig = sign(null, Buffer.from(digest), privateKey);
      return { 0: { 0: sig.toString('hex') } };
    },
    getSignatureCount() {
      return 1n;
    },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address, verifyKey: rawPub }) };
}

function makeService(opts: {
  nowMs?: () => number;
  accountInfo?: (account: string) => Promise<unknown>;
  recordStore?: InstanceType<typeof InMemoryVerificationRecordStore>;
  challengeStore?: InstanceType<typeof InMemoryIdentityChallengeStore>;
  auditSink?: Array<{ type: string }>;
} = {}) {
  let nowMs = 1_800_000_000_000;
  const clock = opts.nowMs ?? (() => nowMs);
  const keyByAccount = new Map<string, ReturnType<typeof makeTestKey>>();
  const accountInfo =
    opts.accountInfo ??
    (async (account: string) => {
      const k = keyByAccount.get(account);
      return (k?.accountInfo ?? null) as never;
    });
  const service = new IdentityService({
    now: clock,
    accountInfo: accountInfo as never,
    ...(opts.recordStore ? { recordStore: opts.recordStore } : {}),
    ...(opts.challengeStore ? { challengeStore: opts.challengeStore } : {}),
    ...(opts.auditSink
      ? { audit: (e: { type: string }) => opts.auditSink!.push(e) }
      : {}),
  });
  return {
    service,
    keyByAccount,
    setNow: (ms: number) => {
      nowMs = ms;
    },
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

async function signChallenge(
  service: IdentityService,
  account: string,
  agentTokenId: number,
  role: 'token-owner' | 'operator',
  key: ReturnType<typeof makeTestKey>,
) {
  const issued = service.issueChallenge(account, agentTokenId, role);
  if (!issued.ok) throw new Error(`challenge issue failed: ${issued.reasonCode}`);
  const signature = await signMessage(
    AccountAddress.fromBase58(account),
    issued.challenge,
    key.signer as never,
  );
  return { issued, signature };
}

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), 't61-phase3-'));
}

// ── 1. HMAC round-trip ───────────────────────────────────────────────────

test('HMAC 01. signed round-trip: VERIFIED record reloads VERIFIED under the same key', async () => {
  const dir = tmpDir();
  try {
    const keyHex = testIdentityHmacKey();
    const signer = createRecordSigner(keyHex);
    const recordPath = join(dir, 'records.json');
    const store = new JsonFileVerificationRecordStore(recordPath, { signer });
    const { service, keyByAccount } = makeService({ recordStore: store });
    const key = makeTestKey(OWNER_1004);
    keyByAccount.set(OWNER_1004, key);
    const { issued, signature } = await signChallenge(service, OWNER_1004, 1004, 'token-owner', key);
    const out = await service.verifySignature(issued.challengeId, OWNER_1004, signature);
    eq(out.ok, true, 'verification ok');
    if (out.ok) {
      eq(out.record.signatureVersion, 1, 'signature version 1');
      ok(typeof out.record.signature === 'string' && /^[0-9a-f]{64}$/.test(out.record.signature), '64-hex HMAC signature on the stored record');
    }
    // Reload from the same file with the same key: the record verifies.
    const reloaded = new JsonFileVerificationRecordStore(recordPath, { signer });
    eq(reloaded.list().length, 1, 'one record reloads');
    eq(reloaded.list()[0]?.status, 'VERIFIED', 'reloaded record is VERIFIED');
    eq(reloaded.quarantinedRecords.length, 0, 'nothing quarantined');
    const service2 = makeService({ recordStore: reloaded }).service;
    eq(service2.getStatus(OWNER_1004, 1004, 'token-owner').status, 'VERIFIED', 'status VERIFIED after reload');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 2. hand-edited record ────────────────────────────────────────────────

test('HMAC 02. hand-edited verificationExpiresAt → quarantined, UNVERIFIED, never VERIFIED', async () => {
  const dir = tmpDir();
  try {
    const keyHex = testIdentityHmacKey();
    const signer = createRecordSigner(keyHex);
    const recordPath = join(dir, 'records.json');
    const store = new JsonFileVerificationRecordStore(recordPath, { signer });
    const { service, keyByAccount } = makeService({ recordStore: store });
    const key = makeTestKey(OWNER_1004);
    keyByAccount.set(OWNER_1004, key);
    const { issued, signature } = await signChallenge(service, OWNER_1004, 1004, 'token-owner', key);
    const out = await service.verifySignature(issued.challengeId, OWNER_1004, signature);
    eq(out.ok, true, 'verification ok');
    // Hand-edit: push the expiry 900 years out without re-signing.
    const records = JSON.parse(readFileSync(recordPath, 'utf8')) as Array<Record<string, unknown>>;
    records[0]!['verificationExpiresAt'] = '2999-01-01T00:00:00.000Z';
    writeFileSync(recordPath, JSON.stringify(records) + '\n');
    const reloaded = new JsonFileVerificationRecordStore(recordPath, { signer });
    eq(reloaded.list().length, 0, 'tampered record is not in the live store');
    eq(reloaded.quarantinedRecords.length, 1, 'one record quarantined');
    eq(reloaded.quarantinedRecords[0]?.reason, 'signature_mismatch', 'quarantine reason is signature_mismatch');
    ok(existsSync(`${recordPath}.quarantined.json`), 'quarantine sidecar file exists');
    const service2 = makeService({ recordStore: reloaded }).service;
    eq(service2.getStatus(OWNER_1004, 1004, 'token-owner').status, 'UNVERIFIED', 'status UNVERIFIED after tamper, never VERIFIED');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 3. unsigned legacy record ────────────────────────────────────────────

test('HMAC 03. unsigned legacy (pre-HMAC) record → quarantined, UNVERIFIED', () => {
  const dir = tmpDir();
  try {
    const signer = createRecordSigner(testIdentityHmacKey());
    const recordPath = join(dir, 'records.json');
    // A pre-HMAC record: VERIFIED on its face, no signature fields at all.
    writeFileSync(
      recordPath,
      JSON.stringify([
        {
          id: '0ae5cb09-0000-4000-8000-000000000000',
          account: OWNER_1004,
          agentTokenId: 1004,
          role: 'token-owner',
          method: 'signature-proof',
          status: 'VERIFIED',
          statement: { type: 'account-ownership' },
          challengeHash: 'a'.repeat(64),
          createdAt: '2026-11-29T02:38:22.507Z',
          expiresAt: '2026-11-29T02:39:52.000Z',
          verifiedAt: '2026-11-29T02:40:23.360Z',
          verificationExpiresAt: '2027-02-27T02:40:23.360Z',
          verifier: 'self',
        },
      ]) + '\n',
    );
    const store = new JsonFileVerificationRecordStore(recordPath, { signer });
    eq(store.list().length, 0, 'unsigned record is not in the live store');
    eq(store.quarantinedRecords.length, 1, 'one record quarantined');
    eq(store.quarantinedRecords[0]?.reason, 'unknown_signature_version', 'quarantine reason is unknown_signature_version');
    const service = makeService({ recordStore: store }).service;
    eq(service.getStatus(OWNER_1004, 1004, 'token-owner').status, 'UNVERIFIED', 'unsigned record reads UNVERIFIED');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 4. wrong key ─────────────────────────────────────────────────────────

test('HMAC 04. record signed under another key → quarantined, UNVERIFIED', async () => {
  const dir = tmpDir();
  try {
    const recordPath = join(dir, 'records.json');
    const storeA = new JsonFileVerificationRecordStore(recordPath, {
      signer: createRecordSigner(testIdentityHmacKey()),
    });
    const { service, keyByAccount } = makeService({ recordStore: storeA });
    const key = makeTestKey(OWNER_1004);
    keyByAccount.set(OWNER_1004, key);
    const { issued, signature } = await signChallenge(service, OWNER_1004, 1004, 'token-owner', key);
    eq((await service.verifySignature(issued.challengeId, OWNER_1004, signature)).ok, true, 'verification ok');
    const storeB = new JsonFileVerificationRecordStore(recordPath, {
      signer: createRecordSigner(testIdentityHmacKey()),
    });
    eq(storeB.list().length, 0, 'record signed under another key is not live');
    eq(storeB.quarantinedRecords.length, 1, 'one record quarantined');
    eq(storeB.quarantinedRecords[0]?.reason, 'signature_mismatch', 'quarantine reason is signature_mismatch');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 5. rotation grace ────────────────────────────────────────────────────

test('HMAC 05. rotation grace: old-key record verifies under (new + previous), not under new alone', async () => {
  const dir = tmpDir();
  try {
    const oldKey = testIdentityHmacKey();
    const newKey = testIdentityHmacKey();
    const recordPath = join(dir, 'records.json');
    const store = new JsonFileVerificationRecordStore(recordPath, {
      signer: createRecordSigner(oldKey),
    });
    const { service, keyByAccount } = makeService({ recordStore: store });
    const key = makeTestKey(OWNER_1004);
    keyByAccount.set(OWNER_1004, key);
    const { issued, signature } = await signChallenge(service, OWNER_1004, 1004, 'token-owner', key);
    eq((await service.verifySignature(issued.challengeId, OWNER_1004, signature)).ok, true, 'verification ok');
    const grace = new JsonFileVerificationRecordStore(recordPath, {
      signer: createRecordSigner(newKey, oldKey),
    });
    eq(grace.list().length, 1, 'old-key record verifies during grace');
    eq(grace.list()[0]?.status, 'VERIFIED', 'grace record is VERIFIED');
    const retired = new JsonFileVerificationRecordStore(recordPath, {
      signer: createRecordSigner(newKey),
    });
    eq(retired.list().length, 0, 'old-key record fails after the previous key retires');
    eq(retired.quarantinedRecords.length, 1, 'one record quarantined after retirement');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 6. expiresAt refresh + id stability ──────────────────────────────────

test('HMAC 06. re-verification refreshes expiresAt past verifiedAt and keeps the record id', async () => {
  const dir = tmpDir();
  try {
    const signer = createRecordSigner(testIdentityHmacKey());
    const recordPath = join(dir, 'records.json');
    const store = new JsonFileVerificationRecordStore(recordPath, { signer });
    const { service, keyByAccount, advance } = makeService({ recordStore: store });
    const key = makeTestKey(OWNER_1004);
    keyByAccount.set(OWNER_1004, key);
    const first = await signChallenge(service, OWNER_1004, 1004, 'token-owner', key);
    const out1 = await service.verifySignature(first.issued.challengeId, OWNER_1004, first.signature);
    eq(out1.ok, true, 'first verification ok');
    advance(3_600_000); // one hour later: first challenge long expired
    const second = await signChallenge(service, OWNER_1004, 1004, 'token-owner', key);
    const out2 = await service.verifySignature(second.issued.challengeId, OWNER_1004, second.signature);
    eq(out2.ok, true, 'second verification ok');
    if (out1.ok && out2.ok) {
      eq(out2.record.id, out1.record.id, 'record id unchanged across re-verification');
      eq(out2.record.createdAt, out1.record.createdAt, 'createdAt preserved');
      ok(out2.record.expiresAt > out2.record.verifiedAt, 'expiresAt is after verifiedAt (R-M08)');
      eq(
        out2.record.expiresAt,
        new Date(second.issued.expiresAt * 1000).toISOString(),
        'expiresAt is the new challenge expiry',
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 7. 0600 record files ──────────────────────────────────────────────────

test('HMAC 07. record file is mode 0600 after upsert', async () => {
  const dir = tmpDir();
  try {
    const signer = createRecordSigner(testIdentityHmacKey());
    const recordPath = join(dir, 'records.json');
    const store = new JsonFileVerificationRecordStore(recordPath, { signer });
    const { service, keyByAccount } = makeService({ recordStore: store });
    const key = makeTestKey(OWNER_1004);
    keyByAccount.set(OWNER_1004, key);
    const { issued } = await signChallenge(service, OWNER_1004, 1004, 'token-owner', key);
    ok(issued.challengeId.length > 0, 'challenge issued');
    eq(statSync(recordPath).mode & 0o777, 0o600, 'record file is 0600');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 8. revoke end-to-end (HTTP) ───────────────────────────────────────────

test('HMAC 08. revoke end-to-end: operator-only, VERIFIED → REJECTED, chained identity.revoked, re-verify works', async () => {
  const dir = tmpDir();
  const dbPath = join(dir, 'facilitator.db');
  const operatorToken = 'test-operator-token-0123456789abcdef';
  const tokenSha256 = createHash('sha256').update(operatorToken).digest('hex');
  const key = makeTestKey(OWNER_1004);
  const started = await startFacilitator(
    {
      FACILITATOR_MODE: 'mock',
      FACILITATOR_PORT: '0',
      FACILITATOR_DB_PATH: dbPath,
      FACILITATOR_IDENTITY_HMAC_KEY: testIdentityHmacKey(),
      FACILITATOR_OPERATOR_TOKEN_SHA256: tokenSha256,
    },
    {
      identityAccountInfoProvider: (async (account: string) =>
        account === OWNER_1004 ? (key.accountInfo as never) : null) as never,
    },
  );
  try {
    const challengeRes = await fetch(`${started.url}/identity/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: OWNER_1004, agentTokenId: 1004, role: 'token-owner' }),
    });
    eq(challengeRes.status, 200, 'challenge 200');
    const challengeBody = (await challengeRes.json()) as { challengeId: string; challenge: string };
    const signature = await signMessage(
      AccountAddress.fromBase58(OWNER_1004),
      challengeBody.challenge,
      key.signer as never,
    );
    const verifyRes = await fetch(`${started.url}/identity/verify-signature`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId: challengeBody.challengeId, account: OWNER_1004, signature }),
    });
    eq(verifyRes.status, 200, 'verify 200');
    const status = async () =>
      (await (
        await fetch(`${started.url}/identity/status?account=${OWNER_1004}&agentTokenId=1004&role=token-owner`)
      ).json()) as { status: string; reasonCode?: string };
    eq((await status()).status, 'VERIFIED', 'status VERIFIED before revoke');
    // No credential → 401; wrong credential → 403.
    const noAuth = await fetch(`${started.url}/identity/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: OWNER_1004, agentTokenId: 1004, role: 'token-owner' }),
    });
    eq(noAuth.status, 401, 'revoke without a credential is 401');
    const badAuth = await fetch(`${started.url}/identity/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-operator-token-0123456789abcdef' },
      body: JSON.stringify({ account: OWNER_1004, agentTokenId: 1004, role: 'token-owner' }),
    });
    eq(badAuth.status, 403, 'revoke with a wrong credential is 403');
    eq((await status()).status, 'VERIFIED', 'failed revoke attempts leave VERIFIED untouched');
    // Operator credential → 200, REJECTED.
    const revokeRes = await fetch(`${started.url}/identity/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${operatorToken}` },
      body: JSON.stringify({ account: OWNER_1004, agentTokenId: 1004, role: 'token-owner' }),
    });
    eq(revokeRes.status, 200, 'revoke 200');
    const revokeBody = (await revokeRes.json()) as { status: string };
    eq(revokeBody.status, 'REJECTED', 'revoke returns REJECTED');
    const after = await status();
    eq(after.status, 'REJECTED', 'status REJECTED after revoke');
    eq(after.reasonCode, 'revoked', 'reasonCode revoked');
    // Revoking again → 404 (nothing revocable).
    const again = await fetch(`${started.url}/identity/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${operatorToken}` },
      body: JSON.stringify({ account: OWNER_1004, agentTokenId: 1004, role: 'token-owner' }),
    });
    eq(again.status, 404, 'second revoke is 404 no_verified_record');
    // Re-verification with a fresh challenge still works.
    const challengeRes2 = await fetch(`${started.url}/identity/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: OWNER_1004, agentTokenId: 1004, role: 'token-owner' }),
    });
    eq(challengeRes2.status, 200, 're-verify challenge 200');
    const challengeBody2 = (await challengeRes2.json()) as { challengeId: string; challenge: string };
    const signature2 = await signMessage(
      AccountAddress.fromBase58(OWNER_1004),
      challengeBody2.challenge,
      key.signer as never,
    );
    const verifyRes2 = await fetch(`${started.url}/identity/verify-signature`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId: challengeBody2.challengeId, account: OWNER_1004, signature: signature2 }),
    });
    eq(verifyRes2.status, 200, 're-verify 200');
    eq((await status()).status, 'VERIFIED', 'status VERIFIED again after re-verification');
  } finally {
    await started.close();
    // Chained audit trail: identity.revoked is present and the chain verifies.
    const trailFile = `${dbPath}.identity-audit-trail.jsonl`;
    ok(existsSync(trailFile), 'chained identity audit trail exists');
    ok(!existsSync(`${dbPath}.identity-audit.jsonl`), 'legacy plain audit file is frozen (never created for a fresh store)');
    const trailText = readFileSync(trailFile, 'utf8');
    ok(trailText.includes('identity.revoked'), 'trail contains identity.revoked');
    ok(trailText.includes('identity.verified'), 'trail contains identity.verified');
    const check = AuditTrail.verify(trailFile);
    eq(check.ok, true, `chained trail verifies (${check.problems.join('; ')})`);
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 9. revoke without a configured operator token ─────────────────────────

test('HMAC 09. revoke without a configured operator token → 404 (route does not exist)', async () => {
  const started = await startFacilitator({
    FACILITATOR_MODE: 'mock',
    FACILITATOR_PORT: '0',
    FACILITATOR_DB_PATH: ':memory:',
  });
  try {
    const res = await fetch(`${started.url}/identity/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: OWNER_1004, agentTokenId: 1004, role: 'token-owner' }),
    });
    eq(res.status, 404, 'revoke is 404 when no operator token is configured');
  } finally {
    await started.close();
  }
});

// ── 10. tampered chained audit line ────────────────────────────────────────

test('HMAC 10. tampered chained audit line is detected by AuditTrail.verify()', async () => {
  const dir = tmpDir();
  const dbPath = join(dir, 'facilitator.db');
  const key = makeTestKey(OWNER_1004);
  const started = await startFacilitator(
    {
      FACILITATOR_MODE: 'mock',
      FACILITATOR_PORT: '0',
      FACILITATOR_DB_PATH: dbPath,
      FACILITATOR_IDENTITY_HMAC_KEY: testIdentityHmacKey(),
    },
    {
      identityAccountInfoProvider: (async (account: string) =>
        account === OWNER_1004 ? (key.accountInfo as never) : null) as never,
    },
  );
  try {
    const challengeRes = await fetch(`${started.url}/identity/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: OWNER_1004, agentTokenId: 1004, role: 'token-owner' }),
    });
    const challengeBody = (await challengeRes.json()) as { challengeId: string; challenge: string };
    const signature = await signMessage(
      AccountAddress.fromBase58(OWNER_1004),
      challengeBody.challenge,
      key.signer as never,
    );
    await fetch(`${started.url}/identity/verify-signature`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId: challengeBody.challengeId, account: OWNER_1004, signature }),
    });
  } finally {
    await started.close();
  }
  const trailFile = `${dbPath}.identity-audit-trail.jsonl`;
  const before = AuditTrail.verify(trailFile);
  eq(before.ok, true, 'untampered trail verifies');
  ok(before.events.length >= 2, 'trail holds challenge.issued + verified');
  // Tamper: flip one outcome in the verified line, keeping the JSON valid.
  const lines = readFileSync(trailFile, 'utf8').split('\n').filter(Boolean);
  const verifiedIdx = lines.findIndex((l) => l.includes('identity.verified'));
  ok(verifiedIdx >= 0, 'verified line present');
  lines[verifiedIdx] = lines[verifiedIdx]!.replace('"PASS"', '"FAIL"');
  writeFileSync(trailFile, lines.join('\n') + '\n');
  const after = AuditTrail.verify(trailFile);
  eq(after.ok, false, 'tampered trail does not verify');
  ok(after.problems.length > 0, 'tamper is reported');
  ok(after.problems.some((p) => /hash mismatch/.test(p)), 'problem names the hash mismatch');
  rmSync(dir, { recursive: true, force: true });
});

// ── 11. purgeExpired ───────────────────────────────────────────────────────

test('HMAC 11. purgeExpiredChallenges drops expired challenges and used tombstones', async () => {
  const challengeStore = new InMemoryIdentityChallengeStore();
  const { service, keyByAccount, advance } = makeService({ challengeStore });
  const key = makeTestKey(OWNER_1004);
  keyByAccount.set(OWNER_1004, key);
  const { issued, signature } = await signChallenge(service, OWNER_1004, 1004, 'token-owner', key);
  ok(challengeStore.get(issued.challengeId) !== undefined, 'challenge present before purge');
  eq((await service.verifySignature(issued.challengeId, OWNER_1004, signature)).ok, true, 'verification ok');
  ok(challengeStore.isUsed(issued.challengeId), 'used tombstone present before purge');
  advance(91_000); // past the 90 s challenge TTL
  service.purgeExpiredChallenges();
  eq(challengeStore.get(issued.challengeId), undefined, 'expired challenge purged');
  eq(challengeStore.isUsed(issued.challengeId), false, 'expired used tombstone purged');
  // A fresh challenge survives a purge.
  const fresh = service.issueChallenge(OWNER_1004, 1004, 'token-owner');
  if (!fresh.ok) throw new Error(`fresh challenge failed: ${fresh.reasonCode}`);
  service.purgeExpiredChallenges();
  ok(challengeStore.get(fresh.challengeId) !== undefined, 'live challenge survives purge');
});

// ── 12. no-role getStatus prefers VERIFIED ─────────────────────────────────

test('HMAC 12. no-role getStatus prefers the live VERIFIED record (dual-role binding)', async () => {
  const { service, keyByAccount } = makeService();
  const key = makeTestKey(OWNER_1500);
  keyByAccount.set(OWNER_1500, key);
  // 3o2g… is both token-owner and operator of 1500: verify token-owner,
  // leave operator PENDING, then query without a role.
  const { issued, signature } = await signChallenge(service, OWNER_1500, 1500, 'token-owner', key);
  eq((await service.verifySignature(issued.challengeId, OWNER_1500, signature)).ok, true, 'token-owner verifies');
  const pending = service.issueChallenge(OWNER_1500, 1500, 'operator');
  eq(pending.ok, true, 'operator challenge issues (PENDING)');
  const view = service.getStatus(OWNER_1500, 1500);
  eq(view.status, 'VERIFIED', 'no-role query returns the VERIFIED record');
  eq(view.role, 'token-owner', 'no-role query returns the token-owner role');
  eq(service.getStatus(OWNER_1500, 1500, 'operator').status, 'PENDING', 'explicit operator query still PENDING');
});

// ── 13. transitionStatus guard on the verify path ─────────────────────────

test('HMAC 13. verify through the guard: EXPIRED record + live challenge → illegal transition throws', async () => {
  const signer = createRecordSigner(testIdentityHmacKey());
  const challengeStore = new InMemoryIdentityChallengeStore();
  const recordStore = new InMemoryVerificationRecordStore({ signer });
  // A live challenge, preloaded without going through issueChallenge…
  const challenge = createIdentityChallenge({
    account: OWNER_1004,
    agentTokenId: 1004,
    role: 'token-owner',
    network: CAIP2,
    now: () => 1_800_000_000_000,
  });
  challengeStore.issue(challenge);
  // …and an EXPIRED record for the same binding (no re-challenge happened).
  recordStore.upsert({
    id: '00000000-0000-4000-8000-000000000001',
    account: OWNER_1004,
    agentTokenId: 1004,
    role: 'token-owner',
    method: 'signature-proof',
    status: 'EXPIRED',
    statement: { type: 'account-ownership' },
    challengeHash: 'b'.repeat(64),
    createdAt: '2027-01-27T00:00:00.000Z',
    expiresAt: '2027-01-27T00:01:30.000Z',
    verifiedAt: '2027-01-27T00:00:30.000Z',
    verificationExpiresAt: '2027-04-27T00:00:30.000Z',
    verifier: 'self',
    reasonCode: 'verification_expired',
  });
  const { service, keyByAccount } = makeService({ challengeStore, recordStore });
  const key = makeTestKey(OWNER_1004);
  keyByAccount.set(OWNER_1004, key);
  const signature = await signMessage(
    AccountAddress.fromBase58(OWNER_1004),
    challenge.message,
    key.signer as never,
  );
  let threw = '';
  try {
    await service.verifySignature(challenge.id, OWNER_1004, signature);
  } catch (e) {
    threw = (e as Error).message;
  }
  ok(/illegal verification transition: EXPIRED --verified-->/.test(threw), `EXPIRED --verified--> throws (got: ${threw})`);
  eq(service.getStatus(OWNER_1004, 1004, 'token-owner').status, 'EXPIRED', 'no VERIFIED record written by the illegal transition');
});

// ── 14. fail-closed startup ────────────────────────────────────────────────

test('HMAC 14. durable store without an HMAC key refuses to start', async () => {
  const dir = tmpDir();
  try {
    let message = '';
    try {
      const started = await startFacilitator({
        FACILITATOR_MODE: 'mock',
        FACILITATOR_PORT: '0',
        FACILITATOR_DB_PATH: join(dir, 'facilitator.db'),
      });
      await started.close();
    } catch (e) {
      message = (e as Error).message;
    }
    ok(/FACILITATOR_IDENTITY_HMAC_KEY/.test(message), `startup refused without a key (got: ${message})`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 15. quarantined id preservation ────────────────────────────────────────

test('HMAC 15. re-verification after a quarantine keeps the binding record id', async () => {
  const dir = tmpDir();
  try {
    const signer = createRecordSigner(testIdentityHmacKey());
    const recordPath = join(dir, 'records.json');
    const legacyId = '0ae5cb09-0000-4000-8000-000000000000';
    writeFileSync(
      recordPath,
      JSON.stringify([
        {
          id: legacyId,
          account: OWNER_1004,
          agentTokenId: 1004,
          role: 'token-owner',
          method: 'signature-proof',
          status: 'VERIFIED',
          statement: { type: 'account-ownership' },
          challengeHash: 'a'.repeat(64),
          createdAt: '2026-11-29T02:38:22.507Z',
          expiresAt: '2026-11-29T02:39:52.000Z',
          verifiedAt: '2026-11-29T02:40:23.360Z',
          verificationExpiresAt: '2027-02-27T02:40:23.360Z',
          verifier: 'self',
        },
      ]) + '\n',
    );
    const store = new JsonFileVerificationRecordStore(recordPath, { signer });
    eq(store.quarantinedRecords.length, 1, 'legacy record quarantined on load');
    const { service, keyByAccount } = makeService({ recordStore: store });
    const key = makeTestKey(OWNER_1004);
    keyByAccount.set(OWNER_1004, key);
    const { issued, signature } = await signChallenge(service, OWNER_1004, 1004, 'token-owner', key);
    const out = await service.verifySignature(issued.challengeId, OWNER_1004, signature);
    eq(out.ok, true, 're-verification ok');
    if (out.ok) eq(out.record.id, legacyId, 'record id preserved across the quarantine');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 16. mock-mode log line (R-L07) ─────────────────────────────────────────

test('HMAC 16. mock-mode startup log states account-info reads go to the live node when one is configured', () => {
  const src = readFileSync(
    new URL('../services/facilitator/src/server.ts', import.meta.url),
    'utf8',
  );
  ok(
    /Account-info reads go to the live Testnet node/.test(src),
    'mock-mode log names the live node for account-info reads',
  );
  ok(
    /if \(nodeHost\) \{[\s\S]{0,400}?Account-info reads go to the live Testnet node/.test(src),
    'the node-aware line is conditional on a configured node (the "No chain is contacted" line survives only for the no-node case)',
  );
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
console.log(`\nidentity-hmac-records: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
