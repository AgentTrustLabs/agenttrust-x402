/**
 * Re-authentication for already-paired agents, over a real loopback socket
 * against `createPairingHandler`.
 *
 * Covers the contract the dashboard needs to renew a lapsed session without
 * unlinking and without changing the signer:
 *   - POST /api/reauth/challenge issues a challenge only for a paired agent,
 *     naming the pairing's registered wallet address as the signer.
 *   - POST /api/reauth verifies the signature cryptographically and then
 *     issues `session { id, secret, expiresAt }` (superseding the previous
 *     session for the same tuple); GET /api/session validates it.
 *   - A valid signature from any other key is rejected as `wrong_signer`,
 *     including the provisioning authorizer and the payment sender, and a
 *     rejected attempt does not burn the challenge.
 *   - Expired challenges, reused challenges (including parallel attempts:
 *     exactly one wins), challenges bound to another agent, and pairing
 *     challenges presented for re-auth are all rejected.
 *   - Re-auth after unlink is refused (`not_paired`).
 *   - Without a session manager the endpoint fails closed with
 *     `session_unavailable` and the challenge stays usable.
 *
 * No network beyond loopback, no chain, no broadcast. Keys are generated
 * in-test; account info and the identity verifier are fakes. The signature
 * path uses the official SDK (`signMessage` / `verifyMessageSignature`)
 * over a locally generated ed25519 key — no mocks on the verify path.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/reauth-session.test.mts
 */

import { eq, ok, notOk } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import type { AccountInfo } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { createPairingHandler } from '../src/pairing/server.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const NOW_MS = 1_000_000_000_000;
// Agent 1004 fixture: the pairing signer and the provisioning authorizer
// differ (live shape). A session evidences the pairing, so re-auth binds
// the signer — never the authorizer, never the payment sender.
const SIGNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AUTHORIZER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const PAYMENT_SENDER = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';

function makeTestKey(address: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      return { 0: { 0: edSign(null, Buffer.from(digest), privateKey).toString('hex') } };
    },
    getSignatureCount() {
      return 1n;
    },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address, verifyKey: rawPub }) };
}

interface ServerHandle {
  port: number;
  close: () => Promise<void>;
}

async function startServer(deps: Parameters<typeof createPairingHandler>[0]): Promise<ServerHandle> {
  const server = createServer(createPairingHandler(deps));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function api(
  port: number,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(headers ?? {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json, text };
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

interface Stack {
  port: number;
  close: () => Promise<void>;
  clock: { ms: number };
  pairing: PairingStore;
  sessions: SessionManager;
  signerKey: ReturnType<typeof makeTestKey>;
  authorizerKey: ReturnType<typeof makeTestKey>;
}

async function buildServer(opts: { withSessions?: boolean } = {}): Promise<Stack> {
  const clock = { ms: NOW_MS };
  const now = () => clock.ms;
  const pairing = new PairingStore({ now });
  const sessions = new SessionManager({ now, ttlSeconds: 3600 });
  const signerKey = makeTestKey(SIGNER);
  const authorizerKey = makeTestKey(AUTHORIZER);
  const infos = new Map<string, unknown>([
    [SIGNER, signerKey.accountInfo],
    [AUTHORIZER, authorizerKey.accountInfo],
  ]);
  const getAccountInfo = async (address: string) => (infos.get(address) ?? null) as unknown as AccountInfo;
  const h = await startServer({
    store: pairing,
    session: new WalletSession(),
    ...(opts.withSessions === false ? {} : { sessions }),
    config: { network: CAIP2, defaultAgentId: '1004' },
    getAccountInfo,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
  });
  return { ...h, clock, pairing, sessions, signerKey, authorizerKey };
}

/** Pair an agent over HTTP with a real signature; returns the pair response. */
async function pairAgent(
  port: number,
  key: ReturnType<typeof makeTestKey>,
  agentId: string,
  walletAddress: string,
): Promise<{ status: number; json: any }> {
  const ch = await api(port, '/api/challenge', { agentId });
  eq(ch.status, 200, `challenge for ${agentId}`);
  const sig = await signMessage(AccountAddress.fromBase58(walletAddress), ch.json.message, key.signer as never);
  const pair = await api(port, '/api/pair', {
    agentId,
    challengeId: ch.json.challengeId,
    walletAddress,
    signature: sig,
  });
  eq(pair.status, 200, `pair ${agentId}`);
  eq(pair.json.ok, true, `paired ${agentId}`);
  return pair;
}

async function reauthChallenge(port: number, agentId: string): Promise<{ status: number; json: any }> {
  return api(port, '/api/reauth/challenge', { agentId });
}

async function signChallenge(
  key: ReturnType<typeof makeTestKey>,
  walletAddress: string,
  message: string,
): Promise<unknown> {
  return signMessage(AccountAddress.fromBase58(walletAddress), message, key.signer as never);
}

test('01. re-auth challenge is issued only for a paired agent and names the registered signer', async () => {
  const s = await buildServer();
  try {
    const before = await reauthChallenge(s.port, '1004');
    eq(before.status, 404, 'unpaired agent refused');
    eq(before.json.error, 'not_paired', 'reason');

    await pairAgent(s.port, s.signerKey, '1004', SIGNER);

    const ch = await reauthChallenge(s.port, '1004');
    eq(ch.status, 200, 'challenge status');
    eq(ch.json.ok, true, 'challenge ok');
    eq(ch.json.network, CAIP2, 'network bound');
    eq(ch.json.walletAddress, SIGNER, 'registered signer named');
    ok(ch.json.message.startsWith('AgentTrust re-authentication\n'), 're-auth verb');
    ok(ch.json.message.includes('agent=1004'), 'agent bound');
    ok(ch.json.message.includes(`network=${CAIP2}`), 'network in message');
    ok(/nonce=[0-9a-f]{32}/.test(ch.json.message), 'nonce in message');
    eq(ch.json.expiresAt, Math.floor(NOW_MS / 1000) + 300, 'default 300s TTL');
    notOk(ch.json.message.startsWith('AgentTrust pairing\n'), 'not a pairing message');
  } finally {
    await s.close();
  }
});

test('02. valid signature issues a session that resolves for the paired agent and signer', async () => {
  const s = await buildServer();
  try {
    const pair = await pairAgent(s.port, s.signerKey, '1004', SIGNER);
    const oldToken = `${pair.json.session.id}.${pair.json.session.secret}`;
    const pairingId = pair.json.pairing.id;

    const ch = await reauthChallenge(s.port, '1004');
    const sig = await signChallenge(s.signerKey, SIGNER, ch.json.message);
    const re = await api(s.port, '/api/reauth', {
      agentId: '1004',
      challengeId: ch.json.challengeId,
      walletAddress: SIGNER,
      signature: sig,
    });
    eq(re.status, 200, 're-auth status');
    eq(re.json.ok, true, 're-auth ok');
    eq(re.json.agentId, '1004', 'agent');
    eq(re.json.walletAddress, SIGNER, 'signer');
    eq(re.json.pairingId, pairingId, 'same pairing, no re-pair');
    ok(/^[0-9a-f]{32}$/.test(re.json.session.id), 'session id shape');
    ok(/^[0-9a-f]{64}$/.test(re.json.session.secret), 'secret shape');
    eq(re.json.session.expiresAt, Math.floor(NOW_MS / 1000) + 3600, 'session TTL 3600s');

    const token = `${re.json.session.id}.${re.json.session.secret}`;
    const sess = await api(s.port, '/api/session', undefined, bearer(token));
    eq(sess.status, 200, 'new session resolves');
    eq(sess.json.authenticated, true, 'authenticated');
    eq(sess.json.session.agentId, '1004', 'session agent');
    eq(sess.json.session.walletAddress, SIGNER, 'session signer');
    eq(sess.json.session.pairingId, pairingId, 'session pairing');

    const old = await api(s.port, '/api/session', undefined, bearer(oldToken));
    eq(old.status, 401, 'previous session superseded');
    eq(old.json.error, 'session_revoked', 'revoked reason');
  } finally {
    await s.close();
  }
});

test('03. a valid signature from the provisioning authorizer is rejected and does not burn the challenge', async () => {
  const s = await buildServer();
  try {
    await pairAgent(s.port, s.signerKey, '1004', SIGNER);
    const ch = await reauthChallenge(s.port, '1004');

    const wrongSig = await signChallenge(s.authorizerKey, AUTHORIZER, ch.json.message);
    const wrong = await api(s.port, '/api/reauth', {
      agentId: '1004',
      challengeId: ch.json.challengeId,
      walletAddress: AUTHORIZER,
      signature: wrongSig,
    });
    eq(wrong.status, 422, 'authorizer rejected');
    eq(wrong.json.error, 'wrong_signer', 'reason');
    notOk('session' in wrong.json, 'no session issued');

    // The rejected attempt did not consume the challenge: the registered
    // signer can still use it.
    const goodSig = await signChallenge(s.signerKey, SIGNER, ch.json.message);
    const good = await api(s.port, '/api/reauth', {
      agentId: '1004',
      challengeId: ch.json.challengeId,
      walletAddress: SIGNER,
      signature: goodSig,
    });
    eq(good.status, 200, 'registered signer still succeeds');
    eq(good.json.ok, true, 're-auth ok');
  } finally {
    await s.close();
  }
});

test('04. the payment sender address is rejected as a signer', async () => {
  const s = await buildServer();
  try {
    await pairAgent(s.port, s.signerKey, '1004', SIGNER);
    const ch = await reauthChallenge(s.port, '1004');
    const r = await api(s.port, '/api/reauth', {
      agentId: '1004',
      challengeId: ch.json.challengeId,
      walletAddress: PAYMENT_SENDER,
      signature: { '0': { '0': 'aa'.repeat(64) } },
    });
    eq(r.status, 422, 'payment sender rejected');
    eq(r.json.error, 'wrong_signer', 'reason');
    notOk('session' in r.json, 'no session issued');
  } finally {
    await s.close();
  }
});

test('05. expired challenge is rejected', async () => {
  const s = await buildServer();
  try {
    await pairAgent(s.port, s.signerKey, '1004', SIGNER);
    const ch = await reauthChallenge(s.port, '1004');
    const sig = await signChallenge(s.signerKey, SIGNER, ch.json.message);
    s.clock.ms += 301_000;
    const r = await api(s.port, '/api/reauth', {
      agentId: '1004',
      challengeId: ch.json.challengeId,
      walletAddress: SIGNER,
      signature: sig,
    });
    eq(r.status, 422, 'expired rejected');
    eq(r.json.error, 'challenge_expired', 'reason');
    notOk('session' in r.json, 'no session issued');
  } finally {
    await s.close();
  }
});

test('06. a consumed challenge cannot be reused', async () => {
  const s = await buildServer();
  try {
    await pairAgent(s.port, s.signerKey, '1004', SIGNER);
    const ch = await reauthChallenge(s.port, '1004');
    const sig = await signChallenge(s.signerKey, SIGNER, ch.json.message);
    const body = {
      agentId: '1004',
      challengeId: ch.json.challengeId,
      walletAddress: SIGNER,
      signature: sig,
    };
    const first = await api(s.port, '/api/reauth', body);
    eq(first.status, 200, 'first use ok');
    const second = await api(s.port, '/api/reauth', body);
    eq(second.status, 422, 'reuse rejected');
    eq(second.json.error, 'challenge_used', 'reason');
    notOk('session' in second.json, 'no second session');
  } finally {
    await s.close();
  }
});

test('07. parallel re-auth attempts with one challenge issue exactly one session', async () => {
  const s = await buildServer();
  try {
    await pairAgent(s.port, s.signerKey, '1004', SIGNER);
    const ch = await reauthChallenge(s.port, '1004');
    const sig = await signChallenge(s.signerKey, SIGNER, ch.json.message);
    const body = {
      agentId: '1004',
      challengeId: ch.json.challengeId,
      walletAddress: SIGNER,
      signature: sig,
    };
    const results = await Promise.all(Array.from({ length: 8 }, () => api(s.port, '/api/reauth', body)));
    const winners = results.filter((r) => r.status === 200);
    const losers = results.filter((r) => r.status === 422 && r.json.error === 'challenge_used');
    eq(winners.length, 1, 'exactly one winner');
    eq(losers.length, 7, 'the rest lose as challenge_used');
    const token = `${winners[0]!.json.session.id}.${winners[0]!.json.session.secret}`;
    const sess = await api(s.port, '/api/session', undefined, bearer(token));
    eq(sess.status, 200, 'winning session resolves');
    eq(sess.json.session.agentId, '1004', 'winning session agent');
  } finally {
    await s.close();
  }
});

test('08. a challenge bound to another agent is rejected', async () => {
  const s = await buildServer();
  try {
    await pairAgent(s.port, s.signerKey, '1004', SIGNER);
    await pairAgent(s.port, s.signerKey, '1005', SIGNER);
    const ch = await reauthChallenge(s.port, '1004');
    const sig = await signChallenge(s.signerKey, SIGNER, ch.json.message);
    const other = await api(s.port, '/api/reauth', {
      agentId: '1005',
      challengeId: ch.json.challengeId,
      walletAddress: SIGNER,
      signature: sig,
    });
    eq(other.status, 422, 'other agent rejected');
    eq(other.json.error, 'challenge_agent_mismatch', 'reason');
    const neverPaired = await api(s.port, '/api/reauth', {
      agentId: '1006',
      challengeId: ch.json.challengeId,
      walletAddress: SIGNER,
      signature: sig,
    });
    eq(neverPaired.status, 422, 'never-paired agent rejected as mismatch first');
    eq(neverPaired.json.error, 'challenge_agent_mismatch', 'reason');
  } finally {
    await s.close();
  }
});

test('09. a pairing challenge cannot be spent as a re-auth challenge', async () => {
  const s = await buildServer();
  try {
    await pairAgent(s.port, s.signerKey, '1004', SIGNER);
    const ch = await api(s.port, '/api/challenge', { agentId: '1004' });
    eq(ch.status, 200, 'pairing challenge issued');
    const sig = await signChallenge(s.signerKey, SIGNER, ch.json.message);
    const r = await api(s.port, '/api/reauth', {
      agentId: '1004',
      challengeId: ch.json.challengeId,
      walletAddress: SIGNER,
      signature: sig,
    });
    eq(r.status, 422, 'pairing challenge rejected for re-auth');
    eq(r.json.error, 'wrong_challenge_purpose', 'reason');
    notOk('session' in r.json, 'no session issued');
  } finally {
    await s.close();
  }
});

test('10. re-auth without a session manager fails closed without burning the challenge', async () => {
  const clock = { ms: NOW_MS };
  const now = () => clock.ms;
  const pairing = new PairingStore({ now });
  const sessions = new SessionManager({ now, ttlSeconds: 3600 });
  const signerKey = makeTestKey(SIGNER);
  const infos = new Map<string, unknown>([[SIGNER, signerKey.accountInfo]]);
  const getAccountInfo = async (address: string) => (infos.get(address) ?? null) as unknown as AccountInfo;
  const deps = {
    store: pairing,
    session: new WalletSession(),
    config: { network: CAIP2, defaultAgentId: '1004' },
    getAccountInfo,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
  };
  // Two handlers share one store: one without a session manager, one with.
  const bare = await startServer(deps);
  const wired = await startServer({ ...deps, sessions });
  try {
    await pairAgent(wired.port, signerKey, '1004', SIGNER);
    const ch = await reauthChallenge(wired.port, '1004');
    const sig = await signChallenge(signerKey, SIGNER, ch.json.message);
    const body = {
      agentId: '1004',
      challengeId: ch.json.challengeId,
      walletAddress: SIGNER,
      signature: sig,
    };
    const refused = await api(bare.port, '/api/reauth', body);
    eq(refused.status, 503, 'no session manager fails closed');
    eq(refused.json.error, 'session_unavailable', 'reason');
    const retried = await api(wired.port, '/api/reauth', body);
    eq(retried.status, 200, 'same challenge still usable on the wired handler');
    eq(retried.json.ok, true, 're-auth ok');
  } finally {
    await bare.close();
    await wired.close();
  }
});

test('11. re-auth after unlink is refused', async () => {
  const s = await buildServer();
  try {
    const pair = await pairAgent(s.port, s.signerKey, '1004', SIGNER);
    const ch = await reauthChallenge(s.port, '1004');
    const sig = await signChallenge(s.signerKey, SIGNER, ch.json.message);
    const un = await api(s.port, '/api/unlink', { pairingId: pair.json.pairing.id });
    eq(un.json.ok, true, 'unlink ok');
    const r = await api(s.port, '/api/reauth', {
      agentId: '1004',
      challengeId: ch.json.challengeId,
      walletAddress: SIGNER,
      signature: sig,
    });
    eq(r.status, 404, 'unlinked agent refused');
    eq(r.json.error, 'not_paired', 'reason');
    notOk('session' in r.json, 'no session issued');
  } finally {
    await s.close();
  }
});

test('12. unknown challenge is rejected', async () => {
  const s = await buildServer();
  try {
    await pairAgent(s.port, s.signerKey, '1004', SIGNER);
    const r = await api(s.port, '/api/reauth', {
      agentId: '1004',
      challengeId: 'a'.repeat(64),
      walletAddress: SIGNER,
      signature: { '0': { '0': 'aa'.repeat(64) } },
    });
    eq(r.status, 404, 'unknown challenge rejected');
    eq(r.json.error, 'unknown_challenge', 'reason');
  } finally {
    await s.close();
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
    console.error(`FAIL ${name}`);
    console.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
  }
}
if (failed > 0) {
  console.error(`${failed} test(s) failed`);
  process.exit(1);
}
console.log(`all ${tests.length} tests passed`);
