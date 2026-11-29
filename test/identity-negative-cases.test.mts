/**
 * Path S negative cases (audit §9 Phase B, 12-case coverage map).
 *
 * Covers the three cases the two Phase B suites do not reach:
 *   (10) storage failure — a failing durable store must fail closed
 *        (throw / HTTP 500), never return a challenge id or VERIFIED;
 *   (11) verifier/backend unavailable — no account-info provider, or a
 *        throwing provider, must answer 503 `account_info_unavailable`
 *        and never consume the challenge, never VERIFIED;
 *   (12) unauthorized status modification — there is no status-write
 *        route (POST/PUT /identity/status, POST /identity/revoke are
 *        404), a forged challenge id is unknown, a failed
 *        re-verification cannot downgrade a live VERIFIED record, and
 *        the state machine throws on any illegal transition.
 * Plus a wrong-token isolation check (case 4): a VERIFIED record for
 * token 1004 never leaks to token 1500.
 *
 * UNIT tests where a signature is involved: locally generated ed25519
 * keypairs via the official SDK `signMessage` (same scheme the Browser
 * Wallet uses). No live wallet, no network, no transaction, no real
 * account key. HTTP tests run against a real loopback facilitator.
 */

import { eq, ok, notOk, throws, testIdentityHmacKey } from './helpers.mjs';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { startFacilitator } from '../services/facilitator/src/server.js';
import { IdentityService } from '../services/facilitator/src/identity/signatureProof.js';
import {
  createIdentityChallenge,
  JsonFileIdentityChallengeStore,
} from '../services/facilitator/src/identity/challengeStore.js';
import { JsonFileVerificationRecordStore } from '../services/facilitator/src/identity/verificationRecordStore.js';
import { transitionStatus } from '../services/facilitator/src/identity/verificationStatus.js';
import {
  OPERATOR_1004,
  TOKEN_OWNER_1004,
} from '../services/facilitator/src/identity/roleBinding.js';

const OWNER_1004 = TOKEN_OWNER_1004;
const OPERATOR = OPERATOR_1004;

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
} = {}) {
  const nowMs = 1_800_000_000_000;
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
  });
  return { service, keyByAccount };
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

// ── 4. wrong token: no cross-token leakage ─────────────────────────────────

test('04. wrong token: VERIFIED for 1004 never leaks to 1500', async () => {
  const { service, keyByAccount } = makeService();
  const key = makeTestKey(OWNER_1004);
  keyByAccount.set(OWNER_1004, key);
  const { issued, signature } = await signChallenge(service, OWNER_1004, 1004, 'token-owner', key);
  const out = await service.verifySignature(issued.challengeId, OWNER_1004, signature);
  eq(out.ok, true, 'verification for 1004 succeeds');
  eq(service.getStatus(OWNER_1004, 1004, 'token-owner').status, 'VERIFIED', '1004 is VERIFIED');
  eq(service.getStatus(OWNER_1004, 1500, 'token-owner').status, 'UNVERIFIED', '1500 stays UNVERIFIED');
  eq(service.getStatus(OWNER_1004, 1500).status, 'UNVERIFIED', '1500 stays UNVERIFIED without role too');
});

// ── 10. storage failure ────────────────────────────────────────────────────

test('10a. storage failure: challenge store with an unwritable path throws on issue', () => {
  const dir = mkdtempSync(join(tmpdir(), 't61b-neg-'));
  try {
    // Parent is a regular file, so the store directory can never be created.
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'not a directory\n');
    const badPath = join(blocker, 'challenges.json');
    const store = new JsonFileIdentityChallengeStore(badPath);
    const challenge = createIdentityChallenge({
      account: OWNER_1004,
      agentTokenId: 1004,
      role: 'token-owner',
      network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
      now: () => 1_800_000_000_000,
    });
    throws(() => store.issue(challenge), '', 'issue to an unwritable store throws');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('10b. storage failure: corrupt store files start empty (fail-closed, nothing resurrected)', () => {
  const dir = mkdtempSync(join(tmpdir(), 't61b-neg-'));
  try {
    const challengePath = join(dir, 'challenges.json');
    writeFileSync(challengePath, '{not json at all\n');
    const challengeStore = new JsonFileIdentityChallengeStore(challengePath);
    eq(challengeStore.get('deadbeef'), undefined, 'corrupt challenge file yields no challenge');
    eq(challengeStore.snapshot().challenges.length, 0, 'corrupt challenge file yields empty snapshot');
    const recordPath = join(dir, 'records.json');
    writeFileSync(recordPath, '["unterminated\n');
    const recordStore = new JsonFileVerificationRecordStore(recordPath);
    eq(recordStore.list().length, 0, 'corrupt record file yields no records');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('10c. storage failure: record store with an unwritable path throws on upsert', () => {
  const dir = mkdtempSync(join(tmpdir(), 't61b-neg-'));
  try {
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'not a directory\n');
    const badPath = join(blocker, 'records.json');
    const store = new JsonFileVerificationRecordStore(badPath);
    throws(
      () =>
        store.upsert({
          id: '00000000-0000-0000-0000-000000000000',
          account: OWNER_1004,
          agentTokenId: 1004,
          role: 'token-owner',
          method: 'signature-proof',
          status: 'PENDING',
          statement: { type: 'account-ownership' },
          challengeHash: '00'.repeat(32),
          createdAt: '2027-01-27T00:00:00.000Z',
          expiresAt: '2027-01-27T00:01:30.000Z',
          verifier: 'self',
        }),
      '',
      'upsert to an unwritable store throws',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('10d. storage failure (HTTP): unwritable challenge store → 500, status stays UNVERIFIED', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't61b-neg-'));
  const dbPath = join(dir, 'db.sqlite');
  // The challenge-store file path is a directory, so the atomic
  // tmp+rename persist fails (EISDIR) on the first issue.
  mkdirSync(`${dbPath}.identity-challenges.json`);
  const started = await startFacilitator({
    FACILITATOR_MODE: 'mock',
    FACILITATOR_PORT: '0',
    FACILITATOR_DB_PATH: dbPath,
    FACILITATOR_IDENTITY_HMAC_KEY: testIdentityHmacKey(),
  });
  try {
    const challengeRes = await fetch(`${started.url}/identity/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: OWNER_1004, agentTokenId: 1004, role: 'token-owner' }),
    });
    eq(challengeRes.status, 500, 'challenge issue with a broken store is 500, never 200');
    const statusRes = await fetch(
      `${started.url}/identity/status?account=${OWNER_1004}&agentTokenId=1004`,
    );
    eq(statusRes.status, 200, 'status still readable after the 500');
    const statusBody = (await statusRes.json()) as { status: string };
    eq(statusBody.status, 'UNVERIFIED', 'no VERIFIED status from a failed issue');
  } finally {
    await started.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 11. verifier/backend unavailable ───────────────────────────────────────

test('11a. backend unavailable: no account-info provider → 503, challenge NOT consumed', async () => {
  const service = new IdentityService({ now: () => 1_800_000_000_000 });
  const issued = service.issueChallenge(OWNER_1004, 1004, 'token-owner');
  if (!issued.ok) throw new Error(`challenge issue failed: ${issued.reasonCode}`);
  const out = await service.verifySignature(issued.challengeId, OWNER_1004, '00'.repeat(64));
  eq(out.ok, false, 'verification fails without a provider');
  if (!out.ok) {
    eq(out.status, 503, '503');
    eq(out.reasonCode, 'account_info_unavailable', 'reason account_info_unavailable');
  }
  // The challenge was not consumed: the caller may retry after the node
  // is configured, and the record is still PENDING, never VERIFIED.
  const retry = await service.verifySignature(issued.challengeId, OWNER_1004, '00'.repeat(64));
  eq(retry.ok, false, 'retry also fails');
  if (!retry.ok) {
    eq(retry.status, 503, 'retry is still 503, not unknown_challenge');
    eq(retry.reasonCode, 'account_info_unavailable', 'retry reason unchanged');
  }
  eq(service.getStatus(OWNER_1004, 1004, 'token-owner').status, 'PENDING', 'status stays PENDING');
});

test('11b. backend unavailable: throwing account-info provider → 503, status stays PENDING', async () => {
  const service = new IdentityService({
    now: () => 1_800_000_000_000,
    accountInfo: (async () => {
      throw new Error('node unreachable (fixture)');
    }) as never,
  });
  const issued = service.issueChallenge(OWNER_1004, 1004, 'token-owner');
  if (!issued.ok) throw new Error(`challenge issue failed: ${issued.reasonCode}`);
  const out = await service.verifySignature(issued.challengeId, OWNER_1004, '00'.repeat(64));
  eq(out.ok, false, 'verification fails on transport failure');
  if (!out.ok) {
    eq(out.status, 503, '503');
    eq(out.reasonCode, 'account_info_unavailable', 'reason account_info_unavailable');
  }
  eq(service.getStatus(OWNER_1004, 1004, 'token-owner').status, 'PENDING', 'status stays PENDING');
});

test('11c. backend unavailable: account absent from the node → 401 account_not_found', async () => {
  const service = new IdentityService({
    now: () => 1_800_000_000_000,
    accountInfo: (async () => null) as never,
  });
  const issued = service.issueChallenge(OWNER_1004, 1004, 'token-owner');
  if (!issued.ok) throw new Error(`challenge issue failed: ${issued.reasonCode}`);
  const out = await service.verifySignature(issued.challengeId, OWNER_1004, '00'.repeat(64));
  eq(out.ok, false, 'verification fails for an unknown account');
  if (!out.ok) {
    eq(out.status, 401, '401');
    eq(out.reasonCode, 'account_not_found', 'reason account_not_found');
  }
  eq(service.getStatus(OWNER_1004, 1004, 'token-owner').status, 'REJECTED', 'record REJECTED');
});

test('11d. backend unavailable (HTTP): facilitator with no node → verify answers 503', async () => {
  const key = makeTestKey(OWNER_1004);
  const started = await startFacilitator(
    { FACILITATOR_MODE: 'mock', FACILITATOR_PORT: '0', FACILITATOR_DB_PATH: ':memory:' },
    {
      // No identityAccountInfoProvider and no FACILITATOR_NODE_HOST:
      // verification is unavailable, fail-closed.
    },
  );
  try {
    const challengeRes = await fetch(`${started.url}/identity/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: OWNER_1004, agentTokenId: 1004, role: 'token-owner' }),
    });
    eq(challengeRes.status, 200, 'challenge 200 (issue needs no node)');
    const challengeBody = (await challengeRes.json()) as { challengeId: string; challenge: string };
    const signature = await signMessage(
      AccountAddress.fromBase58(OWNER_1004),
      challengeBody.challenge,
      key.signer as never,
    );
    const verifyRes = await fetch(`${started.url}/identity/verify-signature`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        challengeId: challengeBody.challengeId,
        account: OWNER_1004,
        signature,
      }),
    });
    eq(verifyRes.status, 503, 'verify without a node is 503');
    const verifyBody = (await verifyRes.json()) as { reasonCode: string };
    eq(verifyBody.reasonCode, 'account_info_unavailable', 'HTTP reason account_info_unavailable');
    const statusRes = await fetch(
      `${started.url}/identity/status?account=${OWNER_1004}&agentTokenId=1004`,
    );
    const statusBody = (await statusRes.json()) as { status: string };
    eq(statusBody.status, 'PENDING', 'status stays PENDING, never VERIFIED');
  } finally {
    await started.close();
  }
});

// ── 12. unauthorized status modification ───────────────────────────────────

test('12a. unauthorized status modification: no status-write route exists (all 404)', async () => {
  const started = await startFacilitator({
    FACILITATOR_MODE: 'mock',
    FACILITATOR_PORT: '0',
    FACILITATOR_DB_PATH: ':memory:',
  });
  try {
    for (const [method, path] of [
      ['POST', '/identity/status'],
      ['PUT', '/identity/status'],
      ['POST', '/identity/revoke'],
      ['POST', '/identity/verify'],
    ] as const) {
      const res = await fetch(`${started.url}${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ account: OWNER_1004, agentTokenId: 1004, status: 'VERIFIED' }),
      });
      eq(res.status, 404, `${method} ${path} is 404 (no status-write route)`);
    }
    const statusRes = await fetch(
      `${started.url}/identity/status?account=${OWNER_1004}&agentTokenId=1004`,
    );
    const statusBody = (await statusRes.json()) as { status: string };
    eq(statusBody.status, 'UNVERIFIED', 'status still UNVERIFIED after the write attempts');
  } finally {
    await started.close();
  }
});

test('12b. unauthorized status modification: forged challenge id → 400 unknown_challenge', async () => {
  const { service, keyByAccount } = makeService();
  const key = makeTestKey(OWNER_1004);
  keyByAccount.set(OWNER_1004, key);
  const out = await service.verifySignature('0'.repeat(64), OWNER_1004, '00'.repeat(64));
  eq(out.ok, false, 'verification fails for a forged challenge id');
  if (!out.ok) {
    eq(out.status, 400, '400');
    eq(out.reasonCode, 'unknown_challenge', 'reason unknown_challenge');
  }
  eq(service.getStatus(OWNER_1004, 1004, 'token-owner').status, 'UNVERIFIED', 'status stays UNVERIFIED');
});

test('12c. unauthorized status modification: failed re-verification cannot downgrade live VERIFIED', async () => {
  const { service, keyByAccount } = makeService();
  const ownerKey = makeTestKey(OWNER_1004);
  const operatorKey = makeTestKey(OPERATOR);
  keyByAccount.set(OWNER_1004, ownerKey);
  keyByAccount.set(OPERATOR, operatorKey);
  const { issued, signature } = await signChallenge(service, OWNER_1004, 1004, 'token-owner', ownerKey);
  const first = await service.verifySignature(issued.challengeId, OWNER_1004, signature);
  eq(first.ok, true, 'first verification succeeds');
  const before = service.getStatus(OWNER_1004, 1004, 'token-owner');
  eq(before.status, 'VERIFIED', 'status VERIFIED before the attack');
  // Attacker issues a fresh challenge for the same binding and fails it
  // with a wrong-account signature: the live VERIFIED record must survive.
  const issued2 = service.issueChallenge(OWNER_1004, 1004, 'token-owner');
  if (!issued2.ok) throw new Error(`second challenge issue failed: ${issued2.reasonCode}`);
  const badSignature = await signMessage(
    AccountAddress.fromBase58(OPERATOR),
    issued2.challenge,
    operatorKey.signer as never,
  );
  const attack = await service.verifySignature(issued2.challengeId, OWNER_1004, badSignature);
  eq(attack.ok, false, 'attack verification fails');
  if (!attack.ok) eq(attack.status, 401, 'attack is 401');
  const after = service.getStatus(OWNER_1004, 1004, 'token-owner');
  eq(after.status, 'VERIFIED', 'status still VERIFIED after the failed re-verification');
  eq(after.verifiedAt, before.verifiedAt, 'verifiedAt unchanged by the failed attempt');
});

test('12d. unauthorized status modification: illegal state transitions throw', () => {
  throws(() => transitionStatus('UNVERIFIED', 'verified'), 'illegal', 'UNVERIFIED --verified--> throws');
  throws(() => transitionStatus('VERIFIED', 'challenge_issued'), 'illegal', 'VERIFIED --challenge_issued--> throws');
  throws(() => transitionStatus('VERIFIED', 'verified'), 'illegal', 'VERIFIED --verified--> throws');
  throws(() => transitionStatus('REJECTED', 'verified'), 'illegal', 'REJECTED --verified--> throws');
  throws(() => transitionStatus('EXPIRED', 'verified'), 'illegal', 'EXPIRED --verified--> throws');
  // The legal transitions still work, so the machine is usable, not frozen.
  eq(transitionStatus('PENDING', 'verified'), 'VERIFIED', 'PENDING --verified--> VERIFIED');
  eq(transitionStatus('VERIFIED', 'revoked'), 'REJECTED', 'VERIFIED --revoked--> REJECTED');
  eq(transitionStatus('VERIFIED', 'expired'), 'EXPIRED', 'VERIFIED --expired--> EXPIRED');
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
console.log(`\nidentity-negative-cases: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
