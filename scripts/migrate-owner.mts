/**
 * Operator CLI for a one-agent owner migration.
 *
 * Moves one agent's wallet record and permission-family rows from the
 * recorded owner to the registry owner for that token. The target owner
 * is resolved live from the registry for the token — there is no
 * --target-owner flag and no configured-owner fallback: when the
 * registry cannot be reached the run refuses before any write.
 *
 *   node node_modules/tsx/dist/cli.mjs scripts/migrate-owner.mts \
 *     --agent-id 1004 --from <current-owner> \
 *     --state-db /tmp/copy/e2e.sqlite --wallet-db /tmp/copy/wallets.db \
 *     [--provisioning-db /tmp/copy/provisioning.db] [--dry-run | --apply | --rollback]
 *
 * --state-db and --wallet-db take no default. A path under a live
 * state directory refuses in every mode unless the operator passes
 * --allow-live together with --expect-owner; a live --apply or
 * --rollback additionally requires --confirm-live with the plan hash
 * printed by a prior --dry-run against the same data. A live
 * --dry-run needs no confirmation: it opens the databases read-only
 * and writes nothing, so it is the step that produces the hash.
 * The migration otherwise runs against copies; the operator copies
 * the live files, proves the migration on the copies, then applies
 * it to the live files with the server stopped.
 *
 * Live sequence:
 *
 *   node node_modules/tsx/dist/cli.mjs scripts/migrate-owner.mts \
 *     --agent-id 1004 --from <current-owner> \
 *     --state-db <live-state-db> --wallet-db <live-wallet-db> \
 *     --expect-owner <registry-owner> --allow-live --dry-run
 *   # record the printed plan hash, then:
 *   node node_modules/tsx/dist/cli.mjs scripts/migrate-owner.mts \
 *     --agent-id 1004 --from <current-owner> \
 *     --state-db <live-state-db> --wallet-db <live-wallet-db> \
 *     --expect-owner <registry-owner> --allow-live \
 *     --confirm-live <plan-hash> --apply
 *
 * Exit codes: 0 clean outcome (including already-migrated and
 * nothing-to-rollback); 1 refused before any write or unexpected error;
 * 2 partial failure (a phase committed, then a later phase failed) or
 * the core migration applied but the provisioning consistency step
 * failed — re-run apply to retry it. Usage errors exit 2.
 */

import { AgentRegistryMcp } from '../src/registry/mcpClient.js';
import { TESTNET } from '../src/core/types.js';
import { resolveRegistryOwner } from '../src/pairing/agentTrust.js';
import {
  OwnerMigrationError,
  runOwnerMigration,
  type OwnerMigrationMode,
  type OwnerMigrationReport,
} from '../src/pairing/ownerMigration.js';

const FLAGS = new Set(['dry-run', 'apply', 'rollback', 'json', 'help', 'allow-live']);
const VALUE_OPTS = new Set([
  'agent-id',
  'from',
  'state-db',
  'wallet-db',
  'provisioning-db',
  'network',
  'expect-owner',
  'confirm-live',
]);

function printUsage(): void {
  console.log(
    `usage: migrate-owner.mts --agent-id <id> --from <owner> --state-db <path> --wallet-db <path>
       [--provisioning-db <path>] [--network <network>] [--expect-owner <owner>]
       [--dry-run | --apply | --rollback] [--json]
       [--allow-live --confirm-live <plan-hash>]

  --agent-id        CIS-8004 token id, e.g. 1004 (required)
  --from            expected current owner of the agent's wallet record (required)
  --state-db        state database file (required, no default)
  --wallet-db       wallet database file (required, no default)
  --provisioning-db provisioning database file (optional; a missing file is
                    skipped, never created)
  --network         network of the agent's rows (optional; defaults to the
                    wallet row's network)
  --expect-owner    pin the resolved registry owner; the run refuses when the
                    registry names a different owner (required on live paths)
  --allow-live      permit paths under a known live state directory;
                    without it a live path refuses in every mode
  --confirm-live    plan hash printed by a prior --dry-run against the same
                    data; required for a live --apply/--rollback, and when
                    supplied on any path it must match the hash recomputed
                    from the current data
  --dry-run         validate and print the planned changes, write nothing
                    (default when no mode flag is given); on a live path it
                    needs --allow-live and --expect-owner but no
                    --confirm-live, and it prints the plan hash to confirm
  --apply           run the migration (two phases plus provisioning consistency)
  --rollback        revert an applied migration back to --from
  --json            print the report as JSON instead of text`,
  );
}

function failUsage(message: string): never {
  console.error(`migrate-owner: ${message}`);
  printUsage();
  process.exit(2);
}

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) failUsage(`unexpected argument ${arg}`);
    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (FLAGS.has(key)) {
      if (eq !== -1) failUsage(`--${key} takes no value`);
      out[key] = true;
      continue;
    }
    if (!VALUE_OPTS.has(key)) failUsage(`unknown option --${key}`);
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (value === undefined || value === '') failUsage(`--${key} needs a value`);
    out[key] = value;
  }
  return out;
}

function required(opts: Record<string, string | boolean>, key: string): string {
  const value = opts[key];
  if (typeof value !== 'string' || value.length === 0) failUsage(`--${key} is required`);
  return value as string;
}

function optional(opts: Record<string, string | boolean>, key: string): string | null {
  const value = opts[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function printReport(r: OwnerMigrationReport): void {
  console.log(`owner migration: agent ${r.agentId} on ${r.network}`);
  console.log(`mode: ${r.mode}  outcome: ${r.outcome}`);
  console.log(`plan hash: ${r.planHash}`);
  console.log(`owner: ${r.fromOwner} -> ${r.toOwner}`);
  if (r.migrationId !== null) console.log(`migration: ${r.migrationId}`);
  console.log('counts (rows keyed by owner, before -> after):');
  for (const c of r.counts) {
    console.log(
      `  ${c.table}: from ${c.keyedFromBefore} -> ${c.keyedFromAfter}, ` +
        `to ${c.keyedToBefore} -> ${c.keyedToAfter} (${c.note})`,
    );
  }
  console.log('phases:');
  for (const p of r.phases) console.log(`  ${p.phase}: ${p.result}`);
  console.log(`provisioning: ${r.provisioning}`);
  console.log(`other agents unchanged: ${r.otherAgentsUnchanged ? 'yes' : 'NO'}`);
  if (r.notes.length > 0) {
    console.log('notes:');
    for (const n of r.notes) console.log(`  - ${n}`);
  }
}

async function main(): Promise<number> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts['help'] === true) {
    printUsage();
    return 0;
  }
  const modes = (['dry-run', 'apply', 'rollback'] as const).filter((m) => opts[m] === true);
  if (modes.length > 1) failUsage('exactly one of --dry-run, --apply, --rollback');
  const mode: OwnerMigrationMode = modes[0] ?? 'dry-run';

  // Registry wiring, same shape as the launcher: the registry owner for
  // the token is the only target source. No configured-owner fallback —
  // when the registry cannot be reached the migration refuses.
  const registryUrl = process.env.AGENTTRUST_REGISTRY_URL ?? TESTNET.mcpUrl;
  const configuredNetwork = process.env.AGENTTRUST_PAIRING_NETWORK ?? TESTNET.caip2;
  const registry = new AgentRegistryMcp(registryUrl, configuredNetwork === TESTNET.caip2 ? 'testnet' : 'mainnet');
  const discoverAgent = async (_network: string, tokenId: number) => {
    const record = await registry.callToolRaw<Record<string, unknown>>('agent_of', { token_id: tokenId });
    return { agents: [record] };
  };

  const report = await runOwnerMigration({
    agentId: required(opts, 'agent-id'),
    fromOwner: required(opts, 'from'),
    stateDbPath: required(opts, 'state-db'),
    walletDbPath: required(opts, 'wallet-db'),
    provisioningDbPath: optional(opts, 'provisioning-db'),
    network: optional(opts, 'network'),
    expectOwner: optional(opts, 'expect-owner'),
    allowLive: opts['allow-live'] === true,
    confirmLive: optional(opts, 'confirm-live'),
    mode,
    resolveRegistryOwner: (agentId, network) => resolveRegistryOwner(discoverAgent, agentId, network),
  });

  if (opts['json'] === true) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printReport(report);
  }
  // The core migration applied but the provisioning consistency step
  // failed: the operator must see a non-zero exit even though the report
  // outcome is applied — re-running apply retries the step.
  return report.provisioning === 'failed' ? 2 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    if (err instanceof OwnerMigrationError) {
      console.error(
        `owner migration ${err.partial ? 'failed after partial writes' : 'refused'}: ${err.reason}: ${err.message}`,
      );
      process.exit(err.partial ? 2 : 1);
    }
    console.error(`owner migration error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
