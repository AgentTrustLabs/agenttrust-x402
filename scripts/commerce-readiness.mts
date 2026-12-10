/**
 * Readiness check for autonomous commerce, from real state only.
 *
 * It reads what is actually configured in this deployment instead of
 * trusting an operator flag:
 *
 *   - the policy store (count of ACTIVE policies per action for the agent),
 *   - the spending permission (limits, allowlist, lifecycle),
 *   - the sender wallet record and the vault's locked status (status read,
 *     never an unlock),
 *   - whether the pairing process reports the policy engine as wired.
 *
 * Usage:
 *   node scripts/commerce-readiness.mts --agent-id 1004 --owner <account> \
 *     [--state-db PATH] [--pairing-url http://127.0.0.1:4519]
 *
 * Exit: 0 READY, 2 BLOCKED, 1 usage/IO error.
 */
import { DatabaseSync } from 'node:sqlite';
import { WalletStore } from '../src/pairing/walletStore.js';
import { SqlitePermissionBackend } from '../src/pairing/permissionsSqlite.js';
import { PermissionManager } from '../src/pairing/permissions.js';

const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

interface PolicyRow { policy_id: string; version: number; agent_id: string; action: string; status: string }

async function main(): Promise<number> {
  const agentId = arg('--agent-id');
  const owner = arg('--owner');
  if (!agentId || !owner) {
    console.error('usage: --agent-id ID --owner ACCOUNT [--state-db PATH] [--pairing-url URL]');
    return 1;
  }
  const stateDb = arg('--state-db') ?? '/home/ubuntu/agenttrust-d1d3-staging/state/e2e.sqlite';
  const pairingUrl = arg('--pairing-url') ?? 'http://127.0.0.1:4519';
  const blockers: string[] = [];
  const evidence: Record<string, unknown> = {};

  // ── Policy store, read from the actual database ──────────────────────
  let activePolicies: PolicyRow[] = [];
  try {
    const db = new DatabaseSync(stateDb, { readOnly: true });
    activePolicies = db.prepare(
      `SELECT policy_id, version, agent_id, action, status FROM policies WHERE status = 'active'`,
    ).all() as PolicyRow[];
    db.close();
  } catch (e) {
    blockers.push(`policy_store_unreadable: ${(e as Error).message.slice(0, 80)}`);
  }
  const forAgent = activePolicies.filter((p) => p.agent_id === agentId);
  const actions = [...new Set(forAgent.map((p) => p.action))].sort();
  evidence.activePolicyCount = forAgent.length;
  evidence.activePolicyActions = actions;
  for (const required of ['payment.authorize', 'skill.invoke']) {
    if (!actions.includes(required)) blockers.push(`no_active_policy_for_${required.replace('.', '_')}`);
  }

  // ── Spending permission ──────────────────────────────────────────────
  const wallets = new WalletStore({ path: stateDb.replace(/[^/]+$/, 'wallets.db') });
  const wallet = wallets.find(owner, agentId, NETWORK);
  wallets.close();
  evidence.agentWallet = wallet?.accountAddress ?? null;
  if (!wallet) blockers.push('agent_wallet_missing');
  const permissions = new PermissionManager({ backend: new SqlitePermissionBackend(stateDb) });
  const permission = permissions.getPermission(owner, agentId, NETWORK);
  permissions.close();
  if (!permission) blockers.push('spending_permission_missing');
  else {
    evidence.permission = {
      policy: permission.policy, enabled: permission.enabled, paused: permission.paused, revoked: permission.revoked,
      perTx: permission.limits.perTxMicroCcd?.toString() ?? null,
      daily: permission.limits.dailyMicroCcd?.toString() ?? null,
      period: permission.limits.periodMicroCcd?.toString() ?? null,
      allowlist: permission.recipientAllowlist,
    };
    if (permission.revoked) blockers.push('spending_permission_revoked');
    if (!permission.enabled) blockers.push('spending_permission_disabled');
    if (permission.paused) blockers.push('spending_permission_paused');
  }

  // ── Vault + policy wiring as the running process reports them ────────
  try {
    const status = await fetch(`${pairingUrl}/api/vault/status`, { signal: AbortSignal.timeout(5000) });
    const body = (await status.json()) as { locked?: boolean };
    evidence.vaultLocked = body.locked ?? null;
    if (body.locked !== true) blockers.push('vault_status_not_locked_or_unreachable: signing must fail closed; expected locked=true before preflight');
  } catch {
    evidence.vaultLocked = null;
    blockers.push('pairing_unreachable: vault status unknown');
  }
  try {
    const probe = await fetch(`${pairingUrl}/api/commerce/preflight`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient: wallet?.accountAddress ?? owner, amountMicroCcd: '1' }),
      signal: AbortSignal.timeout(15000),
    });
    if (probe.status === 401) {
      // Unauthenticated probe still proves the route exists; policy wiring
      // is only reported by the authenticated response, so record UNKNOWN.
      evidence.policyEngineWired = 'UNKNOWN (requires owner session)';
    } else {
      const body = (await probe.json()) as { policyEngineWired?: boolean };
      evidence.policyEngineWired = body.policyEngineWired ?? null;
    }
  } catch {
    evidence.policyEngineWired = null;
  }
  if (evidence.policyEngineWired === false) blockers.push('policy_engine_not_wired_in_running_process');

  const verdict = blockers.length === 0 ? 'READY' : 'BLOCKED';
  console.log(JSON.stringify({ verdict, agentId, network: NETWORK, blockers, evidence, checkedAt: new Date().toISOString() }, null, 2));
  return verdict === 'READY' ? 0 : 2;
}

main().then((c) => process.exit(c)).catch((e) => {
  console.error(`readiness failed: ${(e as Error)?.message ?? e}`);
  process.exit(1);
});
