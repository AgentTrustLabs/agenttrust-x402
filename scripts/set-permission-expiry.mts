/**
 * Set the 24h expiry on the live bounded-auto permission (owner 3o2…, agent 1004).
 *
 * This is a one-off correction, NOT a new grant: it reuses the existing
 * SqlitePermissionBackend.savePermission upsert to set expiresAt on the
 * already-granted permission. No challenge, no owner signature, no policy
 * change, no payment.
 *
 * Grant createdAt (from the permission record + permission_activity seq 1):
 *   1795573762  (2026-11-25T02:29:22Z / 2026-11-25 09:29:22 WIB)
 * Target expiry = createdAt + 86400:
 *   1795660162  (2026-11-26T02:29:22Z / 2026-11-26 09:29:22 WIB)
 *
 * Usage: node node_modules/tsx/dist/cli.mjs scripts/set-permission-expiry.mts
 * Env: AGENTTRUST_STATE_DB (defaults to the staging e2e.sqlite when unset).
 */

import { SqlitePermissionBackend } from '../src/pairing/permissionsSqlite.js';

const OWNER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const AGENT_ID = '1004';
const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GRANT_CREATED_AT = 1795573762;
const TARGET_EXPIRY = GRANT_CREATED_AT + 86400; // 1795660162

const dbPath =
  process.env.AGENTTRUST_STATE_DB ?? '/home/ubuntu/agenttrust-e2e-staging/state/e2e.sqlite';

function fail(msg: string): never {
  throw new Error(msg);
}

const backend = new SqlitePermissionBackend(dbPath);
try {
  const before = backend.getPermission(OWNER, AGENT_ID, NETWORK);
  if (!before) fail('permission not found');
  // Fail-closed: refuse to touch anything that is not the exact live grant.
  if (before.policy !== 'bounded_auto') fail(`unexpected policy: ${before.policy}`);
  if (before.enabled !== true || before.paused !== false || before.revoked !== false) {
    fail(`unexpected status enabled=${before.enabled} paused=${before.paused} revoked=${before.revoked}`);
  }
  const allow = before.recipientAllowlist ?? [];
  if (allow.length !== 1 || allow[0] !== '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d') {
    fail(`unexpected allowlist: ${JSON.stringify(allow)}`);
  }
  if (
    before.limits.perTxMicroCcd?.toString() !== '1' ||
    before.limits.dailyMicroCcd?.toString() !== '10' ||
    before.limits.periodMicroCcd?.toString() !== '100' ||
    before.limits.periodSeconds !== 604800
  ) {
    fail(`unexpected limits: ${JSON.stringify(before.limits)}`);
  }
  if (before.createdAt !== GRANT_CREATED_AT) {
    fail(`unexpected createdAt: ${before.createdAt} (expected ${GRANT_CREATED_AT})`);
  }
  if (before.expiresAt !== null) fail(`expiresAt already set: ${before.expiresAt}`);
  console.log('BEFORE:');
  console.log(`  policy=${before.policy} enabled=${before.enabled} paused=${before.paused} revoked=${before.revoked}`);
  console.log(`  limits perTx=${before.limits.perTxMicroCcd} daily=${before.limits.dailyMicroCcd} period=${before.limits.periodMicroCcd}/${before.limits.periodSeconds}s`);
  console.log(`  allowlist=${JSON.stringify(before.recipientAllowlist)}`);
  console.log(`  createdAt=${before.createdAt} expiresAt=${before.expiresAt}`);

  const nowSec = Math.floor(Date.now() / 1000);
  const updated = { ...before, expiresAt: TARGET_EXPIRY, updatedAt: nowSec };
  backend.savePermission(updated);
  backend.logActivity({
    at: nowSec,
    kind: 'permission_expiry_set',
    walletAddress: OWNER,
    agentId: AGENT_ID,
    network: NETWORK,
    detail: `expiry set to ${TARGET_EXPIRY} (grant ${GRANT_CREATED_AT} + 24h); not a new grant; policy/limits/allowlist unchanged`,
  });

  const after = backend.getPermission(OWNER, AGENT_ID, NETWORK);
  if (!after) fail('permission missing after save');
  if (after.expiresAt !== TARGET_EXPIRY) fail(`expiresAt mismatch after save: ${after.expiresAt}`);
  // Policy, limits, allowlist, status must be identical.
  if (
    after.policy !== before.policy ||
    JSON.stringify(after.recipientAllowlist) !== JSON.stringify(before.recipientAllowlist) ||
    after.limits.perTxMicroCcd?.toString() !== before.limits.perTxMicroCcd?.toString() ||
    after.limits.dailyMicroCcd?.toString() !== before.limits.dailyMicroCcd?.toString() ||
    after.limits.periodMicroCcd?.toString() !== before.limits.periodMicroCcd?.toString() ||
    after.limits.periodSeconds !== before.limits.periodSeconds ||
    after.enabled !== before.enabled ||
    after.paused !== before.paused ||
    after.revoked !== before.revoked ||
    after.pairingId !== before.pairingId ||
    after.createdAt !== before.createdAt
  ) {
    fail('policy/limits/allowlist/status changed unexpectedly');
  }
  console.log('AFTER:');
  console.log(`  expiresAt=${after.expiresAt} (2026-11-26T02:29:22Z / 2026-11-26 09:29:22 WIB)`);
  console.log(`  updatedAt=${after.updatedAt}`);
  console.log('  policy/limits/allowlist/status/pairing/createdAt unchanged');
  console.log('DONE');
} finally {
  backend.close();
}
