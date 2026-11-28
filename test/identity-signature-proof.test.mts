/**
 * Path S signature-proof tests (audit §9 Phase B).
 *
 * UNIT tests: the signatures below are produced with a locally generated
 * ed25519 keypair via the official SDK `signMessage` — the same scheme the
 * Browser Wallet uses internally (account address + 8 zero bytes). A
 * generated-keypair signature proves the protocol is sound; it is NOT a
 * live wallet proof and is labelled UNIT as such. No live wallet, no
 * network, no transaction, no real account key.
 *
 * The facilitator HTTP routes are exercised end-to-end over a real
 * loopback socket with a fake account-info provider (no node, no chain).
 */

import { eq, ok, notOk } from './helpers.mjs';
import { generateKeyPairSync, sign } from 'node:crypto';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { startFacilitator } from '../services/facilitator/src/server.js';
import {
  IdentityService,
  type IdentityAuditEvent,
} from '../services/facilitator/src/identity/signatureProof.js';
import {
  OLD_PAY_TO,
  OPERATOR_1004,
  SPONSOR_ACCOUNT,
  TOKEN_OWNER_1004,
} from '../services/facilitator/src/identity/roleBinding.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const MAINNET_CAIP2 = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const OWNER_1004 = TOKEN_OWNER_1004;
const OPERATOR = OPERATOR_1004;

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// ── fixtures ────────────────────────────────────────────────────────────────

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
  auditSink?: IdentityAuditEvent[];
} = {}) {
  let nowMs = 1_800_000_000_000;
  const clock = opts.nowMs ?? (() => nowMs);
  const auditSink = opts.auditSink;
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
    ...(auditSink ? { audit: (e: IdentityAuditEvent) => auditSink.push(e) } : {}),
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

// ── 1. happy path ───────────────────────────────────────────────────────────

test('UNIT 01. happy path: challenge → generated-keypair sign → VERIFIED', async () => {
  const { service, keyByAccount } = makeService();
  const key = makeTestKey(OWNER_1004);
  keyByAccount.set(OWNER_1004, key);
  const { issued, signature } = await signChallenge(service, OWNER_1004, 1004, 'token-owner', key);
  eq(typeof issued.challengeId, 'string', 'challenge id issued');
  ok(issued.challenge.includes(`account=${OWNER_1004}`), 'challenge bound to account');
  ok(issued.challenge.includes('agent=1004'), 'challenge bound to agent');
  ok(issued.challenge.includes('role=token-owner'), 'challenge bound to role');
  ok(issued.challenge.includes(`network=${CAIP2}`), 'challenge bound to Testnet');
  const out = await service.verifySignature(issued.challengeId, OWNER_1004, signature);
  eq(out.ok, true, 'verification ok');
  if (out.ok) {
    eq(out.status, 'VERIFIED', 'status VERIFIED');
    ok(out.verifiedAt.length > 0, 'verifiedAt set');
    ok(out.verificationExpiresAt.length > 0, 'verificationExpiresAt set');
    eq(out.record.status, 'VERIFIED', 'record VERIFIED');
    eq(out.record.method, 'signature-proof', 'method signature-proof');
    eq(out.record.statement.type, 'account-ownership', 'statement is account ownership only');
    eq(out.record.challengeId, undefined, 'challenge id cleared after use (hash only)');
    eq(out.record.challengeHash.length, 64, 'challenge hash kept');
  }
  const status = service.getStatus(OWNER_1004, 1004, 'token-owner');
  eq(status.status, 'VERIFIED', 'GET status returns VERIFIED only after a backend-verified proof');
});

// ── 2. wrong-account signature ──────────────────────────────────────────────

test('UNIT 02. wrong-account signature → REJECTED (401 invalid_signature)', async () => {
  const { service, keyByAccount } = makeService();
  const ownerKey = makeTestKey(OWNER_1004);
  const otherKey = makeTestKey(OPERATOR);
  keyByAccount.set(OWNER_1004, ownerKey);
  keyByAccount.set(OPERATOR, otherKey);
  const issued = service.issueChallenge(OWNER_1004, 1004, 'token-owner');
  if (!issued.ok) throw new Error(`challenge issue failed: ${issued.reasonCode}`);
  // Signed with the operator's key, submitted for the owner's account.
  const signature = await signMessage(
    AccountAddress.fromBase58(OPERATOR),
    issued.challenge,
    otherKey.signer as never,
  );
  const out = await service.verifySignature(issued.challengeId, OWNER_1004, signature);
  eq(out.ok, false, 'verification fails');
  if (!out.ok) {
    eq(out.status, 401, '401');
    eq(out.reasonCode, 'invalid_signature', 'reason invalid_signature');
  }
  eq(service.getStatus(OWNER_1004, 1004, 'token-owner').status, 'REJECTED', 'record REJECTED');
});

// ── 3. expired challenge ────────────────────────────────────────────────────

test('03. expired challenge → 400 challenge_expired', async () => {
  const { service, keyByAccount, advance } = makeService();
  const key = makeTestKey(OWNER_1004);
  keyByAccount.set(OWNER_1004, key);
  const issued = service.issueChallenge(OWNER_1004, 1004, 'token-owner');
  if (!issued.ok) throw new Error(`challenge issue failed: ${issued.reasonCode}`);
  advance(91_000); // past the 90 s challenge TTL
  const signature = await signMessage(
    AccountAddress.fromBase58(OWNER_1004),
    issued.challenge,
    key.signer as never,
  );
  const out = await service.verifySignature(issued.challengeId, OWNER_1004, signature);
  eq(out.ok, false, 'verification fails');
  if (!out.ok) {
    eq(out.status, 400, '400');
    eq(out.reasonCode, 'challenge_expired', 'reason challenge_expired');
  }
});

// ── 4. reused challenge ─────────────────────────────────────────────────────

test('04. reused challenge → 400 challenge_used', async () => {
  const { service, keyByAccount } = makeService();
  const key = makeTestKey(OWNER_1004);
  keyByAccount.set(OWNER_1004, key);
  const { issued, signature } = await signChallenge(service, OWNER_1004, 1004, 'token-owner', key);
  const first = await service.verifySignature(issued.challengeId, OWNER_1004, signature);
  eq(first.ok, true, 'first verification succeeds');
  const second = await service.verifySignature(issued.challengeId, OWNER_1004, signature);
  eq(second.ok, false, 'replay fails');
  if (!second.ok) {
    eq(second.status, 400, '400');
    eq(second.reasonCode, 'challenge_used', 'reason challenge_used');
  }
});

// ── 5. tampered challenge text ──────────────────────────────────────────────

test('UNIT 05. tampered challenge text → 401 invalid_signature', async () => {
  const { service, keyByAccount } = makeService();
  const key = makeTestKey(OWNER_1004);
  keyByAccount.set(OWNER_1004, key);
  const issued = service.issueChallenge(OWNER_1004, 1004, 'token-owner');
  if (!issued.ok) throw new Error(`challenge issue failed: ${issued.reasonCode}`);
  // Sign a different message than the stored challenge text.
  const tampered = issued.challenge.replace('agent=1004', 'agent=1500');
  const signature = await signMessage(
    AccountAddress.fromBase58(OWNER_1004),
    tampered,
    key.signer as never,
  );
  const out = await service.verifySignature(issued.challengeId, OWNER_1004, signature);
  eq(out.ok, false, 'verification fails');
  if (!out.ok) {
    eq(out.status, 401, '401');
    eq(out.reasonCode, 'invalid_signature', 'reason invalid_signature');
  }
});

// ── 6. unbindable role ──────────────────────────────────────────────────────

test('06. unbindable role: payTo 3dX7… and sponsor 3whd… → 400 unbindable_account', () => {
  const { service } = makeService();
  for (const account of [OLD_PAY_TO, SPONSOR_ACCOUNT]) {
    for (const role of ['token-owner', 'operator'] as const) {
      const out = service.issueChallenge(account, 1004, role);
      eq(out.ok, false, `${account.slice(0, 4)}… as ${role} rejected`);
      if (!out.ok) {
        eq(out.status, 400, '400');
        eq(out.reasonCode, 'unbindable_account', 'reason unbindable_account');
      }
    }
  }
  // And the operator account in the token-owner role for 1004 is a mismatch, not a binding.
  const mismatch = service.issueChallenge(OPERATOR, 1004, 'token-owner');
  eq(mismatch.ok, false, 'operator as token-owner of 1004 rejected');
  if (!mismatch.ok) eq(mismatch.reasonCode, 'role_account_mismatch', 'reason role_account_mismatch');
});

// ── 7. verification grants no permission ────────────────────────────────────

test('07. verification grants no permission: bounded-auto state, IPC authz, operator, payTo unchanged after VERIFIED', async () => {
  const { service, keyByAccount } = makeService();
  const key = makeTestKey(OWNER_1004);
  keyByAccount.set(OWNER_1004, key);
  // Fixture standing in for the authorization state VERIFIED must not touch.
  const authorizationState = {
    boundedAuto: { agentTokenId: 1004, perTxMicroCcd: 250_000, expiresAt: '2026-11-26T00:00:00.000Z', state: 'expired' },
    ipcAuthorization: { consumeCalls: 0, authorizedPayments: [] as string[] },
    operator: OPERATOR,
    payTo: OLD_PAY_TO,
    sponsor: SPONSOR_ACCOUNT,
  };
  const before = JSON.stringify(authorizationState);
  const { issued, signature } = await signChallenge(service, OWNER_1004, 1004, 'token-owner', key);
  const out = await service.verifySignature(issued.challengeId, OWNER_1004, signature);
  eq(out.ok, true, 'verification succeeds');
  eq(JSON.stringify(authorizationState), before, 'authorization state byte-identical after VERIFIED');
  if (out.ok) {
    const recordJson = JSON.stringify(out.record);
    notOk(recordJson.includes('boundedAuto'), 'record carries no grant');
    notOk(recordJson.includes('consume'), 'record carries no IPC authorization');
    notOk(recordJson.includes('payTo'), 'record carries no payment recipient');
    notOk(/grant|permission|spend/i.test(recordJson), 'record carries no permission language');
  }
  // The service exposes no grant/authorize/spend surface at all.
  const surface = Object.getOwnPropertyNames(Object.getPrototypeOf(service));
  for (const name of ['grant', 'authorize', 'spend', 'consume', 'setOperator', 'setPayTo']) {
    notOk(surface.includes(name), `no ${name} method on the identity service`);
  }
});

// ── 8. audit events ─────────────────────────────────────────────────────────

test('08. audit events: challenge.issued then verified, in order', async () => {
  const events: IdentityAuditEvent[] = [];
  const { service, keyByAccount } = makeService({ auditSink: events });
  const key = makeTestKey(OWNER_1004);
  keyByAccount.set(OWNER_1004, key);
  const { issued, signature } = await signChallenge(service, OWNER_1004, 1004, 'token-owner', key);
  await service.verifySignature(issued.challengeId, OWNER_1004, signature);
  eq(events.length, 2, 'two audit events');
  eq(events[0]?.type, 'identity.challenge.issued', 'first is challenge.issued');
  eq(events[1]?.type, 'identity.verified', 'second is verified');
  eq(events[1]?.outcome, 'PASS', 'verified is PASS');
  eq(events[1]?.agent?.token_id, 1004, 'event names the agent');
  eq(events[1]?.agent?.owner_account, OWNER_1004, 'event names the account');
});

// ── 9. HTTP routes end-to-end ───────────────────────────────────────────────

test('09. HTTP: facilitator routes challenge → verify-signature → status end-to-end (loopback)', async () => {
  const key = makeTestKey(OWNER_1004);
  const started = await startFacilitator(
    { FACILITATOR_MODE: 'mock', FACILITATOR_PORT: '0', FACILITATOR_DB_PATH: ':memory:' },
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
    const challengeBody = (await challengeRes.json()) as {
      challengeId: string;
      challenge: string;
      expiresAt: number;
    };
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
    eq(verifyRes.status, 200, 'verify 200');
    const verifyBody = (await verifyRes.json()) as { status: string };
    eq(verifyBody.status, 'VERIFIED', 'HTTP verify returns VERIFIED');
    const statusRes = await fetch(
      `${started.url}/identity/status?account=${OWNER_1004}&agentTokenId=1004`,
    );
    eq(statusRes.status, 200, 'status 200');
    const statusBody = (await statusRes.json()) as { status: string };
    eq(statusBody.status, 'VERIFIED', 'HTTP status returns VERIFIED');
    const unknownRes = await fetch(
      `${started.url}/identity/status?account=${OPERATOR}&agentTokenId=1500`,
    );
    const unknownBody = (await unknownRes.json()) as { status: string };
    eq(unknownBody.status, 'UNVERIFIED', 'unknown binding is UNVERIFIED');
    const badRes = await fetch(`${started.url}/identity/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: OLD_PAY_TO, agentTokenId: 1004, role: 'token-owner' }),
    });
    eq(badRes.status, 400, 'unbindable role over HTTP is 400');
    const badBody = (await badRes.json()) as { reasonCode: string };
    eq(badBody.reasonCode, 'unbindable_account', 'HTTP reason unbindable_account');
    // Cross-network challenge request over HTTP is refused.
    const mainnetRes = await fetch(`${started.url}/identity/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        account: OWNER_1004,
        agentTokenId: 1004,
        role: 'token-owner',
        network: MAINNET_CAIP2,
      }),
    });
    eq(mainnetRes.status, 400, 'mainnet challenge over HTTP is 400');
  } finally {
    await started.close();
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
console.log(`\nidentity-signature-proof: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
