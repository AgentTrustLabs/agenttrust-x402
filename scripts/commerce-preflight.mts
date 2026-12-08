/**
 * Read-only commerce preflight CLI.
 *
 * Answers, from live read-only evidence only: could ONE autonomous paid task
 * proceed today? It reads the sender wallet record, the chain balance, the
 * spending permission, chain parameters (fee estimate), and the facilitator's
 * announced support. It never signs, broadcasts, reserves, or unlocks a vault.
 *
 *   node scripts/commerce-preflight.mts \
 *     --agent-id 1004 --owner <account> --recipient <account> \
 *     --amount-micro-ccd 1 [--state-db PATH] [--wallets-db PATH] \
 *     [--facilitator-url URL] [--node-host H] [--node-port N]
 *
 * Exit codes: 0 = READY, 2 = BLOCKED (blockers printed), 1 = usage/IO error.
 * The plan is a proposal for operator review; it is not a signature request.
 */
import { credentials } from '@grpc/grpc-js';
import { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import { AccountAddress } from '@concordium/web-sdk';
import { PermissionManager } from '../src/pairing/permissions.js';
import { SqlitePermissionBackend } from '../src/pairing/permissionsSqlite.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { buildCommercePreflight, type PreflightPermission } from '../src/pairing/commercePreflight.js';
import { DatabaseSync } from 'node:sqlite';
import { estimateDeploymentFeeMicroCcd } from '../src/pairing/agentCredentialDeployment.js';

const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
// A plain CCD transfer's header energy is the protocol base cost C_t
// (SIMPLE_TRANSFER_BASE_COST in the sender-signing code). Header energy is
// NOT the total; billing matches it to the transaction type.
const TRANSFER_ENERGY_NRG = 300n;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  const agentId = arg('--agent-id');
  const owner = arg('--owner');
  const recipient = arg('--recipient');
  const amount = arg('--amount-micro-ccd') ?? '1';
  const stateDb = arg('--state-db') ?? '/home/ubuntu/agenttrust-d1d3-staging/state/e2e.sqlite';
  const walletsDb = arg('--wallets-db') ?? stateDb.replace(/[^/]+$/, 'wallets.db');
  const facilitatorUrl = arg('--facilitator-url');
  if (!facilitatorUrl) {
    console.error('usage: --facilitator-url URL is required (no silent default facilitator)');
    return 1;
  }
  const nodeHost = (arg('--node-host') ?? 'https://grpc.testnet.concordium.com').replace(/^https?:\/\//, '');
  const nodePort = Number(arg('--node-port') ?? '20000');
  if (!agentId || !owner || !recipient) {
    console.error('usage: --agent-id ID --owner ACCOUNT --recipient ACCOUNT [--amount-micro-ccd N]');
    return 1;
  }

  const wallets = new WalletStore({ path: walletsDb });
  const wallet = wallets.find(owner, agentId, NETWORK);
  wallets.close();
  const senderAccount = wallet?.accountAddress ?? null;

  const permissions = new PermissionManager({ backend: new SqlitePermissionBackend(stateDb) });
  const permission = permissions.getPermission(owner, agentId, NETWORK);
  permissions.close();

  const client = new ConcordiumGRPCNodeClient(nodeHost, nodePort, credentials.createSsl());
  const withTimeout = <T,>(work: Promise<T>, ms: number): Promise<T> =>
    Promise.race([work, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('chain read timeout')), ms))]);
  let balance: string | null = null;
  let estimatedFee = '0';
  try {
    if (senderAccount) {
      const info = await withTimeout(client.getAccountInfo(AccountAddress.fromBase58(senderAccount)), 15_000);
      const raw = (info as unknown as { accountAmount?: { microCcdAmount?: bigint }; accountAvailableBalance?: unknown }).accountAmount?.microCcdAmount;
      balance = raw !== undefined ? raw.toString() : null;
    }
    const params = await withTimeout(client.getBlockChainParameters(), 15_000);
    const est = estimateDeploymentFeeMicroCcd(TRANSFER_ENERGY_NRG, params as unknown);
    estimatedFee = est.ok ? est.fee.toString() : '0';
  } catch {
    // An unreachable node is UNKNOWN evidence, never a zero balance: the
    // preflight plan reports balance_unavailable as a blocker.
    balance = null;
  } finally {
    try { client.close(); } catch { /* already closed */ }
  }

  let facilitatorSupports: boolean | null = null;
  try {
    const res = await fetch(`${facilitatorUrl.replace(/\/$/, '')}/supported`, { signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const body = (await res.json()) as Record<string, unknown>;
      const kinds = Array.isArray(body['kinds']) ? (body['kinds'] as Array<Record<string, unknown>>) : [];
      facilitatorSupports = kinds.some((k) => k['scheme'] === 'exact' && k['network'] === NETWORK);
    }
  } catch {
    facilitatorSupports = null;
  }

  const permView: PreflightPermission = permission ? {
    exists: true,
    enabled: permission.enabled,
    paused: permission.paused,
    revoked: permission.revoked,
    expired: permission.expiresAt !== null && Math.floor(Date.now() / 1000) > permission.expiresAt,
    policy: permission.policy,
    perTxMicroCcd: permission.limits.perTxMicroCcd?.toString() ?? null,
    dailyMicroCcd: permission.limits.dailyMicroCcd?.toString() ?? null,
    periodMicroCcd: permission.limits.periodMicroCcd?.toString() ?? null,
    periodSeconds: permission.limits.periodSeconds,
    recipientAllowlist: permission.recipientAllowlist,
  } : {
    exists: false, enabled: false, paused: false, revoked: false, expired: false,
    policy: null, perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null,
    recipientAllowlist: null,
  };

  // Policy boundary evidence comes from the actual policy store: an
  // ACTIVE payment.authorize policy for this agent must exist. A missing
  // or unreadable store blocks the plan (fail closed) — the engine is
  // wired in the launcher, but with no active policy every evaluated
  // action is denied.
  let policyBoundaryConfigured = false;
  let activePaymentPolicies = 0;
  try {
    const db = new DatabaseSync(stateDb, { readOnly: true });
    const rows = db.prepare(
      `SELECT COUNT(*) AS n FROM policies WHERE status = 'active' AND action = 'payment.authorize' AND agent_id = ?`,
    ).get(agentId) as { n: number };
    activePaymentPolicies = rows.n;
    db.close();
  } catch {
    activePaymentPolicies = 0;
  }
  policyBoundaryConfigured = activePaymentPolicies > 0;
  const plan = buildCommercePreflight({
    agentId, network: NETWORK, amountMicroCcd: amount, recipient,
    senderAccount, senderBalanceMicroCcd: balance, estimatedFeeMicroCcd: estimatedFee,
    permission: permView,
    facilitatorSupports,
    // x402 exact-scheme requirements carry extra.feePayer (the sponsor), so
    // the facilitator/sponsor covers the network fee; the sender is debited
    // the payment amount only.
    sponsorPaysFee: true,
    policyBoundaryConfigured,
  });
  console.log(JSON.stringify({ ...plan, activePaymentAuthorizePolicies: activePaymentPolicies, unsigned: true, signed: false, broadcast: false, settled: false }, null, 2));
  return plan.verdict === 'READY' ? 0 : 2;
}

main().then((code) => process.exit(code)).catch((e) => {
  console.error(`preflight failed: ${(e as Error)?.message ?? e}`);
  process.exit(1);
});
