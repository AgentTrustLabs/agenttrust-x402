/**
 * Owner authorization route tests.
 *
 * The pairing server exposes the owner-authorization contract the
 * dashboard expects: a signed-challenge flow (challenge → authorize /
 * revoke) plus a server-state read. Authorization is separate from
 * provider pairing: authorizing an owner never creates or edits a
 * pairing, and revoking one never touches a pairing. A grant needs a
 * fresh signature over a challenge issued for that exact action, the
 * challenge is single-use, and only the configured primary account may
 * hold a grant.
 *
 * Tests 12–15 pin the post-migration grant flow: a grant superseded
 * by the owner re-key lets the new owner record through the API while
 * the old grant keeps reading `superseded` (never `revoked`), and a
 * still-live grant for another wallet keeps blocking a new grant —
 * there is no displacement through the API.
 *
 * Offline: no node, no registry, no network, no transaction. Account
 * info is a local fixture keyed to a locally generated test key.
 */

import { eq, ok } from './helpers.mjs';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { createPersistentStores, type PersistentStores } from '../src/pairing/persistentStores.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
// The test's configured owner: stands in for the registry-resolved owner for the test agent.
const PRIMARY = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
// The owner after the re-key: the registry-resolved owner for agent 1004.
const NEW_OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const OTHER = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
const AGENT_ID = '1004';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

async function makeTestKey(address: string) {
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

async function api(port: number, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

interface Stack {
  dir: string;
  stores: PersistentStores;
  primary: { signer: any; accountInfo: any };
  newOwner: { signer: any; accountInfo: any };
  other: { signer: any; accountInfo: any };
  handle: ServerHandle;
}

async function buildStack(withOwnerStore = true, allowedOwner: string | null = PRIMARY): Promise<Stack> {
  const dir = mkdtempSync(join(tmpdir(), 'owner-routes-'));
  const stores = createPersistentStores(dir, {
    ...(allowedOwner !== null ? { ownerAuthorizationAllowedOwner: allowedOwner } : {}),
  });
  const primary = await makeTestKey(PRIMARY);
  const newOwner = await makeTestKey(NEW_OWNER);
  const other = await makeTestKey(OTHER);
  const accounts = new Map<string, unknown>([
    [PRIMARY, primary.accountInfo],
    [NEW_OWNER, newOwner.accountInfo],
    [OTHER, other.accountInfo],
  ]);
  const handle = await startServer({
    store: stores.store,
    session: new WalletSession(),
    sessions: stores.sessions,
    config: { network: CAIP2, defaultAgentId: AGENT_ID, ownerPrimaryAccount: PRIMARY },
    getAccountInfo: async (address: string) => (accounts.get(address) as never) ?? null,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    permissions: stores.permissions,
    ...(withOwnerStore ? { ownerAuthorizations: stores.ownerAuthorizations } : {}),
  });
  return { dir, stores, primary, newOwner, other, handle };
}

async function teardown(s: Stack): Promise<void> {
  await s.handle.close();
  s.stores.close();
  rmSync(s.dir, { recursive: true, force: true });
}

async function authorizeFlow(
  port: number,
  signer: any,
  address: string,
  agentId: string,
  action: 'authorize' | 'revoke',
) {
  const ch = await api(port, '/api/owner/challenge', { ownerWalletAddress: address, agentId, action });
  if (ch.status !== 200 || !ch.json.ok) return { challenge: ch, result: null as any };
  const signature = await signMessage(AccountAddress.fromBase58(address), ch.json.message, signer as never);
  const url = action === 'revoke' ? '/api/owner/revoke' : '/api/owner/authorize';
  const result = await api(port, url, { ownerWalletAddress: address, agentId, challengeId: ch.json.challengeId, signature });
  return { challenge: ch, result };
}

/**
 * Supersede a grant the way the owner re-key does: the stored row
 * leaves 'active' for 'superseded' with its provenance, and no new
 * row is created. Runs on a second connection while the server holds
 * the store open (WAL + busy_timeout, so the write waits its turn).
 */
function supersedeGrant(s: Stack, walletAddress: string, provenance: string): void {
  const db = new DatabaseSync(s.stores.stateDbPath);
  try {
    const res = db.prepare(
      `UPDATE owner_authorizations SET state = 'superseded', superseded_at = ?, superseded_by = ?
       WHERE wallet_address = ? AND agent_id = ? AND network = ? AND state = 'active'`,
    ).run(Math.floor(Date.now() / 1000), provenance, walletAddress, AGENT_ID, CAIP2);
    eq(Number(res.changes), 1, 'exactly one grant superseded');
  } finally {
    db.close();
  }
}

test('01. read before any grant reports not authorized', async () => {
  const s = await buildStack();
  try {
    const read = await api(s.handle.port, `/api/owner/authorization?walletAddress=${PRIMARY}&agentId=${AGENT_ID}`);
    eq(read.status, 200, 'read status');
    eq(read.json.ok, true, 'read ok');
    eq(read.json.authorized, false, 'not authorized');
    eq(read.json.state, 'none', 'no row');
  } finally {
    await teardown(s);
  }
});

test('02. a challenge for an unknown action is rejected', async () => {
  const s = await buildStack();
  try {
    const ch = await api(s.handle.port, '/api/owner/challenge', { ownerWalletAddress: PRIMARY, agentId: AGENT_ID, action: 'delete' });
    eq(ch.status, 400, 'bad action rejected');
    eq(ch.json.ok, false, 'not ok');
  } finally {
    await teardown(s);
  }
});

test('03. authorize with a wrong signature is refused and authorizes nothing', async () => {
  const s = await buildStack();
  try {
    const ch = await api(s.handle.port, '/api/owner/challenge', { ownerWalletAddress: PRIMARY, agentId: AGENT_ID, action: 'authorize' });
    eq(ch.status, 200, 'challenge ok');
    // Signed with the other key: verification against the primary account fails.
    const badSig = await signMessage(AccountAddress.fromBase58(PRIMARY), ch.json.message, s.other.signer as never);
    const out = await api(s.handle.port, '/api/owner/authorize', {
      ownerWalletAddress: PRIMARY, agentId: AGENT_ID, challengeId: ch.json.challengeId, signature: badSig,
    });
    eq(out.status, 403, 'bad signature refused');
    eq(out.json.ok, false, 'not ok');
    const read = await api(s.handle.port, `/api/owner/authorization?walletAddress=${PRIMARY}&agentId=${AGENT_ID}`);
    eq(read.json.authorized, false, 'still not authorized');
  } finally {
    await teardown(s);
  }
});

test('04. challenge → authorize → read reports an active grant', async () => {
  const s = await buildStack();
  try {
    const { challenge, result } = await authorizeFlow(s.handle.port, s.primary.signer, PRIMARY, AGENT_ID, 'authorize');
    eq(challenge.status, 200, 'challenge ok');
    eq(result.status, 200, 'authorize status');
    eq(result.json.ok, true, 'authorized');
    eq(result.json.idempotent, false, 'first grant is not idempotent');
    eq(result.json.authorization.state, 'active', 'active grant');
    ok(typeof result.json.authorization.expiresAt === 'number', 'expiry set');
    eq(result.json.authorization.scope, 'provisioning + permissions', 'scope');
    const read = await api(s.handle.port, `/api/owner/authorization?walletAddress=${PRIMARY}&agentId=${AGENT_ID}`);
    eq(read.json.authorized, true, 'read reports authorized');
    eq(read.json.state, 'active', 'active state');
    eq(read.json.expiresAt, result.json.authorization.expiresAt, 'expiry matches');
  } finally {
    await teardown(s);
  }
});

test('05. re-authorizing an active grant with a fresh challenge is idempotent', async () => {
  const s = await buildStack();
  try {
    const first = await authorizeFlow(s.handle.port, s.primary.signer, PRIMARY, AGENT_ID, 'authorize');
    eq(first.result.status, 200, 'first grant ok');
    const second = await authorizeFlow(s.handle.port, s.primary.signer, PRIMARY, AGENT_ID, 'authorize');
    eq(second.result.status, 200, 'second grant ok');
    eq(second.result.json.ok, true, 'second ok');
    eq(second.result.json.idempotent, true, 'idempotent');
  } finally {
    await teardown(s);
  }
});

test('06. a consumed challenge cannot authorize twice', async () => {
  const s = await buildStack();
  try {
    const ch = await api(s.handle.port, '/api/owner/challenge', { ownerWalletAddress: PRIMARY, agentId: AGENT_ID, action: 'authorize' });
    eq(ch.status, 200, 'challenge ok');
    const signature = await signMessage(AccountAddress.fromBase58(PRIMARY), ch.json.message, s.primary.signer as never);
    const body = { ownerWalletAddress: PRIMARY, agentId: AGENT_ID, challengeId: ch.json.challengeId, signature };
    const first = await api(s.handle.port, '/api/owner/authorize', body);
    eq(first.status, 200, 'first authorize ok');
    const replay = await api(s.handle.port, '/api/owner/authorize', body);
    eq(replay.status, 422, 'replay refused');
    eq(replay.json.ok, false, 'replay not ok');
  } finally {
    await teardown(s);
  }
});

test('07. a challenge issued for revocation cannot authorize', async () => {
  const s = await buildStack();
  try {
    const ch = await api(s.handle.port, '/api/owner/challenge', { ownerWalletAddress: PRIMARY, agentId: AGENT_ID, action: 'revoke' });
    eq(ch.status, 200, 'challenge ok');
    const signature = await signMessage(AccountAddress.fromBase58(PRIMARY), ch.json.message, s.primary.signer as never);
    const out = await api(s.handle.port, '/api/owner/authorize', {
      ownerWalletAddress: PRIMARY, agentId: AGENT_ID, challengeId: ch.json.challengeId, signature,
    });
    eq(out.status, 422, 'action mismatch refused');
    eq(out.json.error, 'challenge_action_mismatch', 'reason');
    const read = await api(s.handle.port, `/api/owner/authorization?walletAddress=${PRIMARY}&agentId=${AGENT_ID}`);
    eq(read.json.authorized, false, 'nothing authorized');
  } finally {
    await teardown(s);
  }
});

test('08. revoke ends the grant and a second revoke reports nothing changed', async () => {
  const s = await buildStack();
  try {
    const granted = await authorizeFlow(s.handle.port, s.primary.signer, PRIMARY, AGENT_ID, 'authorize');
    eq(granted.result.status, 200, 'grant ok');
    const revoked = await authorizeFlow(s.handle.port, s.primary.signer, PRIMARY, AGENT_ID, 'revoke');
    eq(revoked.result.status, 200, 'revoke status');
    eq(revoked.result.json.ok, true, 'revoke ok');
    eq(revoked.result.json.revoked, true, 'revoked');
    const read = await api(s.handle.port, `/api/owner/authorization?walletAddress=${PRIMARY}&agentId=${AGENT_ID}`);
    eq(read.json.authorized, false, 'no longer authorized');
    eq(read.json.state, 'revoked', 'revoked grant reads as revoked, not never-authorized');
    eq(read.json.revoked, true, 'revoked flag');
    const again = await authorizeFlow(s.handle.port, s.primary.signer, PRIMARY, AGENT_ID, 'revoke');
    eq(again.result.status, 200, 'second revoke status');
    eq(again.result.json.revoked, false, 'nothing to revoke');
  } finally {
    await teardown(s);
  }
});

test('09. an account other than the primary owner cannot authorize', async () => {
  const s = await buildStack();
  try {
    const { result } = await authorizeFlow(s.handle.port, s.other.signer, OTHER, AGENT_ID, 'authorize');
    eq(result.status, 422, 'non-primary refused');
    eq(result.json.error, 'owner_account_mismatch', 'reason');
    const read = await api(s.handle.port, `/api/owner/authorization?walletAddress=${OTHER}&agentId=${AGENT_ID}`);
    eq(read.json.authorized, false, 'nothing authorized');
  } finally {
    await teardown(s);
  }
});

test('10. owner routes fail closed without the store', async () => {
  const s = await buildStack(false);
  try {
    const read = await api(s.handle.port, `/api/owner/authorization?walletAddress=${PRIMARY}&agentId=${AGENT_ID}`);
    eq(read.status, 503, 'read unavailable');
    eq(read.json.error, 'owner_authorization_unavailable', 'reason');
    const ch = await api(s.handle.port, '/api/owner/challenge', { ownerWalletAddress: PRIMARY, agentId: AGENT_ID, action: 'authorize' });
    eq(ch.status, 503, 'challenge unavailable');
  } finally {
    await teardown(s);
  }
});

test('11. authorizing and revoking an owner never creates or edits a pairing', async () => {
  const s = await buildStack();
  try {
    const granted = await authorizeFlow(s.handle.port, s.primary.signer, PRIMARY, AGENT_ID, 'authorize');
    eq(granted.result.status, 200, 'grant ok');
    eq(s.stores.store.findPaired(AGENT_ID, CAIP2), undefined, 'no pairing after authorize');
    const revoked = await authorizeFlow(s.handle.port, s.primary.signer, PRIMARY, AGENT_ID, 'revoke');
    eq(revoked.result.status, 200, 'revoke ok');
    eq(s.stores.store.findPaired(AGENT_ID, CAIP2), undefined, 'no pairing after revoke');
    eq(s.stores.store.listPairings().length, 0, 'no pairing rows at all');
  } finally {
    await teardown(s);
  }
});

test('12. post-migration: a superseded old grant lets the new owner record via the API, old grant stays superseded', async () => {
  // No allowlist here: the old owner held the grant before the re-key,
  // the new owner records after it — the allowlist itself is covered
  // by test 09 and would refuse one side of this flow either way.
  const s = await buildStack(true, null);
  try {
    const granted = await authorizeFlow(s.handle.port, s.primary.signer, PRIMARY, AGENT_ID, 'authorize');
    eq(granted.result.status, 200, 'old grant ok');
    supersedeGrant(s, PRIMARY, 'owner-migration:test-migration');
    const oldRead = await api(s.handle.port, `/api/owner/authorization?walletAddress=${PRIMARY}&agentId=${AGENT_ID}`);
    eq(oldRead.status, 200, 'old read status');
    eq(oldRead.json.authorized, false, 'superseded grant authorizes nothing');
    eq(oldRead.json.state, 'superseded', 'old grant reads superseded');
    eq(oldRead.json.superseded, true, 'superseded flag');
    eq(oldRead.json.supersededBy, 'owner-migration:test-migration', 'superseded provenance');
    eq(oldRead.json.revoked, false, 'supersede is not a revoke');
    eq(oldRead.json.revokedAt, null, 'no revoked timestamp on a superseded row');
    const fresh = await authorizeFlow(s.handle.port, s.newOwner.signer, NEW_OWNER, AGENT_ID, 'authorize');
    eq(fresh.result.status, 200, 'new grant status');
    eq(fresh.result.json.ok, true, 'new grant recorded');
    eq(fresh.result.json.idempotent, false, 'new grant is fresh, not a renewal');
    eq(fresh.result.json.authorization.state, 'active', 'new grant active');
    const newRead = await api(s.handle.port, `/api/owner/authorization?walletAddress=${NEW_OWNER}&agentId=${AGENT_ID}`);
    eq(newRead.json.authorized, true, 'new owner reads authorized');
    eq(newRead.json.state, 'active', 'new grant active on read');
    const oldAgain = await api(s.handle.port, `/api/owner/authorization?walletAddress=${PRIMARY}&agentId=${AGENT_ID}`);
    eq(oldAgain.json.state, 'superseded', 'old grant still superseded after the new grant');
    eq(oldAgain.json.revoked, false, 'old grant still not revoked');
  } finally {
    await teardown(s);
  }
});

test('13. a live grant for another wallet blocks a new grant', async () => {
  const s = await buildStack(true, null);
  try {
    const granted = await authorizeFlow(s.handle.port, s.primary.signer, PRIMARY, AGENT_ID, 'authorize');
    eq(granted.result.status, 200, 'first grant ok');
    const blocked = await authorizeFlow(s.handle.port, s.newOwner.signer, NEW_OWNER, AGENT_ID, 'authorize');
    eq(blocked.result.status, 422, 'second live grant refused');
    eq(blocked.result.json.error, 'owner_already_authorized', 'refusal reason');
    const newRead = await api(s.handle.port, `/api/owner/authorization?walletAddress=${NEW_OWNER}&agentId=${AGENT_ID}`);
    eq(newRead.json.authorized, false, 'blocked owner authorizes nothing');
    eq(newRead.json.state, 'none', 'blocked owner has no grant row');
    const oldRead = await api(s.handle.port, `/api/owner/authorization?walletAddress=${PRIMARY}&agentId=${AGENT_ID}`);
    eq(oldRead.json.state, 'active', 'live grant untouched by the refused grant');
  } finally {
    await teardown(s);
  }
});

test('14. authorize without a signature or with an unissued challenge is refused', async () => {
  const s = await buildStack();
  try {
    const ch = await api(s.handle.port, '/api/owner/challenge', { ownerWalletAddress: PRIMARY, agentId: AGENT_ID, action: 'authorize' });
    eq(ch.status, 200, 'challenge ok');
    // No signature at all: verification cannot pass.
    const unsigned = await api(s.handle.port, '/api/owner/authorize', {
      ownerWalletAddress: PRIMARY, agentId: AGENT_ID, challengeId: ch.json.challengeId,
    });
    eq(unsigned.status, 403, 'unsigned authorize refused');
    eq(unsigned.json.ok, false, 'not ok');
    // A challenge id this server never issued: well-formed (64 hex)
    // so it passes validation, but not bound to any action.
    const unknown = await api(s.handle.port, '/api/owner/authorize', {
      ownerWalletAddress: PRIMARY, agentId: AGENT_ID, challengeId: 'ff'.repeat(32), signature: '00'.repeat(64),
    });
    eq(unknown.status, 422, 'unissued challenge refused');
    eq(unknown.json.error, 'challenge_action_mismatch', 'reason');
    const read = await api(s.handle.port, `/api/owner/authorization?walletAddress=${PRIMARY}&agentId=${AGENT_ID}`);
    eq(read.json.authorized, false, 'nothing authorized by either refusal');
  } finally {
    await teardown(s);
  }
});

test('15. owner read rejects missing or malformed params', async () => {
  const s = await buildStack();
  try {
    const missing = await api(s.handle.port, '/api/owner/authorization');
    eq(missing.status, 400, 'missing params rejected');
    const bad = await api(s.handle.port, `/api/owner/authorization?walletAddress=not-an-address&agentId=${AGENT_ID}`);
    eq(bad.status, 400, 'malformed address rejected');
  } finally {
    await teardown(s);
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
console.log(`\nowner-authorization-routes: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
