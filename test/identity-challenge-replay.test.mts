/**
 * Path S challenge-replay tests (audit §9 Phase B).
 *
 * UNIT tests where a signature is involved: locally generated ed25519
 * keypairs via the official SDK `signMessage` (same scheme the Browser
 * Wallet uses). A generated-keypair signature proves the protocol is
 * sound; it is NOT a live wallet proof. No live wallet, no network, no
 * transaction, no real account key.
 */

import { eq } from './helpers.mjs';
import { generateKeyPairSync, sign } from 'node:crypto';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { IdentityService } from '../services/facilitator/src/identity/signatureProof.js';
import { TOKEN_OWNER_1004 } from '../services/facilitator/src/identity/roleBinding.js';

const MAINNET_CAIP2 = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const OWNER_1004 = TOKEN_OWNER_1004;
const OPERATOR_1004 = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';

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

function makeService(opts: { challengesPerMinute?: number } = {}) {
  let nowMs = 1_800_000_000_000;
  const keyByAccount = new Map<string, ReturnType<typeof makeTestKey>>();
  const service = new IdentityService({
    now: () => nowMs,
    challengesPerMinute: opts.challengesPerMinute ?? 5,
    accountInfo: (async (account: string) => {
      const k = keyByAccount.get(account);
      return (k?.accountInfo ?? null) as never;
    }) as never,
  });
  return {
    service,
    keyByAccount,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

// ── 1. replay a used challenge ──────────────────────────────────────────────

test('UNIT 01. replay used challenge → 400 challenge_used', async () => {
  const { service, keyByAccount } = makeService();
  const key = makeTestKey(OWNER_1004);
  keyByAccount.set(OWNER_1004, key);
  const issued = service.issueChallenge(OWNER_1004, 1004, 'token-owner');
  if (!issued.ok) throw new Error(`challenge issue failed: ${issued.reasonCode}`);
  const signature = await signMessage(
    AccountAddress.fromBase58(OWNER_1004),
    issued.challenge,
    key.signer as never,
  );
  const first = await service.verifySignature(issued.challengeId, OWNER_1004, signature);
  eq(first.ok, true, 'first verification succeeds');
  const replay = await service.verifySignature(issued.challengeId, OWNER_1004, signature);
  eq(replay.ok, false, 'replay fails');
  if (!replay.ok) {
    eq(replay.status, 400, '400');
    eq(replay.reasonCode, 'challenge_used', 'reason challenge_used');
  }
});

// ── 2. older of two challenges ──────────────────────────────────────────────

test('02. older of two challenges used after the newer → 400 unknown_challenge', async () => {
  const { service, keyByAccount } = makeService();
  const key = makeTestKey(OWNER_1004);
  keyByAccount.set(OWNER_1004, key);
  const first = service.issueChallenge(OWNER_1004, 1004, 'token-owner');
  if (!first.ok) throw new Error(`first challenge failed: ${first.reasonCode}`);
  const second = service.issueChallenge(OWNER_1004, 1004, 'token-owner');
  if (!second.ok) throw new Error(`second challenge failed: ${second.reasonCode}`);
  // The newer challenge is the only live one.
  const signature = await signMessage(
    AccountAddress.fromBase58(OWNER_1004),
    second.challenge,
    key.signer as never,
  );
  const newerOk = await service.verifySignature(second.challengeId, OWNER_1004, signature);
  eq(newerOk.ok, true, 'newer challenge verifies');
  // The older challenge was superseded at issue time: unknown, not usable.
  const olderSig = await signMessage(
    AccountAddress.fromBase58(OWNER_1004),
    first.challenge,
    key.signer as never,
  );
  const older = await service.verifySignature(first.challengeId, OWNER_1004, olderSig);
  eq(older.ok, false, 'older challenge fails');
  if (!older.ok) {
    eq(older.status, 400, '400');
    eq(older.reasonCode, 'unknown_challenge', 'reason unknown_challenge (superseded)');
  }
});

// ── 3. cross-network ────────────────────────────────────────────────────────

test('03. cross-network mainnet CAIP-2 → 400 unsupported_network', () => {
  const { service } = makeService();
  const out = service.issueChallenge(OWNER_1004, 1004, 'token-owner', MAINNET_CAIP2);
  eq(out.ok, false, 'mainnet challenge refused');
  if (!out.ok) {
    eq(out.status, 400, '400');
    eq(out.reasonCode, 'unsupported_network', 'reason unsupported_network');
  }
});

// ── 4. challenge bound to another account ───────────────────────────────────

test('04. challenge verified under a different account → 400 account_mismatch', async () => {
  const { service, keyByAccount } = makeService();
  const ownerKey = makeTestKey(OWNER_1004);
  const operatorKey = makeTestKey(OPERATOR_1004);
  keyByAccount.set(OWNER_1004, ownerKey);
  keyByAccount.set(OPERATOR_1004, operatorKey);
  const issued = service.issueChallenge(OWNER_1004, 1004, 'token-owner');
  if (!issued.ok) throw new Error(`challenge issue failed: ${issued.reasonCode}`);
  const signature = await signMessage(
    AccountAddress.fromBase58(OWNER_1004),
    issued.challenge,
    ownerKey.signer as never,
  );
  const out = await service.verifySignature(issued.challengeId, OPERATOR_1004, signature);
  eq(out.ok, false, 'verification fails');
  if (!out.ok) {
    eq(out.status, 400, '400');
    eq(out.reasonCode, 'account_mismatch', 'reason account_mismatch');
  }
});

// ── 5. rate limit ───────────────────────────────────────────────────────────

test('05. challenge flooding → 429 rate_limited, service stays up', () => {
  const { service } = makeService({ challengesPerMinute: 3 });
  for (let i = 0; i < 3; i++) {
    const out = service.issueChallenge(OWNER_1004, 1004, 'token-owner');
    eq(out.ok, true, `challenge ${i + 1} issued`);
  }
  const flooded = service.issueChallenge(OWNER_1004, 1004, 'token-owner');
  eq(flooded.ok, false, '4th challenge refused');
  if (!flooded.ok) {
    eq(flooded.status, 429, '429');
    eq(flooded.reasonCode, 'rate_limited', 'reason rate_limited');
  }
  // A different account is unaffected: the limit is per account.
  const other = service.issueChallenge(OPERATOR_1004, 1004, 'operator');
  eq(other.ok, true, 'other account still served');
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
console.log(`\nidentity-challenge-replay: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
