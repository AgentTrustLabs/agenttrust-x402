/**
 * Independent agent runtime.
 *
 * A SEPARATE long-running process from the website/pairing server. It:
 *   - registers its runtime identity once (operator enrolment proof), and
 *   - sends authenticated heartbeats with a monotonically increasing
 *     sequence, persisting its own runtime id + credential in a 0600 file
 *     so a restart reconnects as the SAME runtime (never a duplicate),
 *   - retries with bounded exponential backoff while the control plane is
 *     unavailable, and honestly reports itself as NOT online meanwhile,
 *   - stops heartbeating cleanly on SIGINT/SIGTERM.
 *
 * It does NOT execute tasks, touch wallets, or need the operator vault: it
 * only reports runtime health; task execution is a separate concern.
 *
 * Configuration (env or flags, flags win):
 *   AGENTTRUST_RUNTIME_CONTROL_URL   control plane base URL (default loopback dev port)
 *   AGENTTRUST_RUNTIME_AGENT_ID      explicit agent id (REQUIRED, no default)
 *   AGENTTRUST_RUNTIME_ENROLMENT    enrolment proof for the FIRST registration
 *   AGENTTRUST_RUNTIME_STATE_FILE   runtime identity/credential file (0600)
 *   AGENTTRUST_RUNTIME_INTERVAL_MS  heartbeat interval (bounded)
 *   AGENTTRUST_RUNTIME_VERSION     runtime version string
 *
 * Run: npx tsx scripts/agent-runtime.mts --agent-id <id>
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import { RuntimeWorker } from '../src/pairing/runtimeWorker.js';
import { SkillRegistry } from '../src/pairing/skillRegistry.js';
import { PolicyEngine } from '../src/pairing/policyEngine.js';
import { SqlitePolicyBackend } from '../src/pairing/policySqlite.js';
import { SqliteSkillRegistryBackend } from '../src/pairing/skillSqlite.js';
import { WorkflowEngine } from '../src/pairing/workflowEngine.js';
import { SqliteWorkflowBackend } from '../src/pairing/workflowSqlite.js';
import { SkillSandbox } from '../src/pairing/skillSandbox.js';

export const RUNTIME_VERSION = '0.1.0';
export const PROTOCOL_VERSION = '1';

export interface RuntimeConfig {
  controlUrl: string;
  agentId: string;
  enrolment: string;
  stateFile: string;
  intervalMs: number;
  capabilities: string[];
  /**
   * Optional task execution: when a state DB is configured, the runtime
   * claims and executes FREE A2A tasks addressed to its agent. Paid tasks
   * stay with the payment path (the runtime never settles).
   */
  taskDbPath: string | null;
}

export interface RuntimeIdentity {
  runtimeId: string;
  credential: string;
  agentId: string;
}

const MIN_INTERVAL_MS = 1000;
const MAX_INTERVAL_MS = 300_000;

export function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = 'true';
    else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

/**
 * Validate configuration. Throws with a specific, secret-free message so a
 * misconfigured runtime never starts half-alive.
 */
export function loadRuntimeConfig(
  env: Record<string, string | undefined>,
  args: Record<string, string> = {},
  defaultControlUrl = 'http://127.0.0.1:4519',
): RuntimeConfig {
  const agentId = (args['agent-id'] ?? env['AGENTTRUST_RUNTIME_AGENT_ID'] ?? '').trim();
  if (!/^\d+$/.test(agentId)) throw new Error('runtime: --agent-id <CIS-8004 token id> is required (no default agent)');
  const controlUrl = (args['control-url'] ?? env['AGENTTRUST_RUNTIME_CONTROL_URL'] ?? defaultControlUrl).replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(controlUrl);
  } catch {
    throw new Error(`runtime: control URL is not a valid URL: ${controlUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('runtime: control URL must be http(s)');
  const intervalRaw = Number(args['interval-ms'] ?? env['AGENTTRUST_RUNTIME_INTERVAL_MS'] ?? '10000');
  if (!Number.isSafeInteger(intervalRaw) || intervalRaw < MIN_INTERVAL_MS || intervalRaw > MAX_INTERVAL_MS) {
    throw new Error(`runtime: heartbeat interval must be an integer ${MIN_INTERVAL_MS}-${MAX_INTERVAL_MS} ms`);
  }
  const stateFile = resolve(args['state-file'] ?? env['AGENTTRUST_RUNTIME_STATE_FILE'] ?? '.agenttrust-runtime.json');
  const capsRaw = (args['capabilities'] ?? env['AGENTTRUST_RUNTIME_CAPABILITIES'] ?? 'heartbeat').trim();
  const capabilities = capsRaw.split(',').map((c) => c.trim()).filter((c) => c !== '');
  if (capabilities.length === 0 || capabilities.length > 32) throw new Error('runtime: capabilities must be 1-32 entries');
  const taskDbPath = (args['task-db'] ?? env['AGENTTRUST_RUNTIME_TASK_DB'] ?? '').trim();
  return {
    controlUrl,
    agentId,
    enrolment: args['enrolment'] ?? env['AGENTTRUST_RUNTIME_ENROLMENT'] ?? '',
    stateFile,
    intervalMs: intervalRaw,
    capabilities,
    taskDbPath: taskDbPath !== '' ? resolve(taskDbPath) : null,
  };
}

/** Identity + credential file: 0600, never printed, never in argv. */
export function readIdentity(path: string): RuntimeIdentity | null {
  if (!existsSync(path)) return null;
  const raw = readFileSync(path, 'utf8');
  const parsed = JSON.parse(raw) as Partial<RuntimeIdentity>;
  if (typeof parsed.runtimeId !== 'string' || typeof parsed.credential !== 'string' || typeof parsed.agentId !== 'string') return null;
  return { runtimeId: parsed.runtimeId, credential: parsed.credential, agentId: parsed.agentId };
}

export function writeIdentity(path: string, identity: RuntimeIdentity): void {
  writeFileSync(path, JSON.stringify({ runtimeId: identity.runtimeId, credential: identity.credential, agentId: identity.agentId }), { mode: 0o600 });
  chmodSync(path, 0o600);
}

export interface HeartbeatSender {
  /** POST one heartbeat; resolves to the control plane's answer. */
  send(seq: number, health: 'ok' | 'degraded' | 'unhealthy', detail?: string): Promise<{ ok: boolean; status: number; error?: string }>;
}

/**
 * The heartbeat loop, isolated from process concerns so it is testable:
 * one attempt per tick, sequence increments ONLY on acceptance, and the
 * backoff grows while the control plane is unreachable (capped at 8× the
 * interval) and resets on success. Never claims online while failing.
 */
export class HeartbeatLoop {
  private seq: number;
  private backoffMs = 0;
  private stopped = false;
  constructor(
    private readonly sender: HeartbeatSender,
    startSeq = 0,
    private readonly intervalMs = 10_000,
    private readonly health: () => { health: 'ok' | 'degraded' | 'unhealthy'; detail?: string } = () => ({ health: 'ok' }),
  ) {
    this.seq = startSeq;
  }

  get sequence(): number {
    return this.seq;
  }

  stop(): void {
    this.stopped = true;
  }

  /** One attempt. Returns the delay to wait before the next attempt. */
  async tick(): Promise<{ accepted: boolean; nextDelayMs: number }> {
    if (this.stopped) return { accepted: false, nextDelayMs: 0 };
    const { health, detail } = this.health();
    const next = this.seq + 1;
    let result: { ok: boolean; status: number; error?: string };
    try {
      result = await this.sender.send(next, health, detail);
    } catch (e) {
      result = { ok: false, status: 0, error: (e as Error)?.message ?? 'unreachable' };
    }
    if (result.ok) {
      this.seq = next;
      this.backoffMs = 0;
      return { accepted: true, nextDelayMs: this.intervalMs };
    }
    this.backoffMs = this.backoffMs === 0 ? this.intervalMs : Math.min(this.backoffMs * 2, this.intervalMs * 8);
    return { accepted: false, nextDelayMs: this.backoffMs };
  }
}

/** Register (or reconnect) and return the identity to persist. */
export async function fetchControlNetwork(controlUrl: string, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  try {
    const res = await fetchImpl(`${controlUrl}/api/config`, { headers: { accept: 'application/json' } });
    if (res.status !== 200) return null;
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return typeof body['network'] === 'string' ? body['network'] : null;
  } catch {
    return null;
  }
}

export async function registerRuntime(
  config: RuntimeConfig,
  existing: RuntimeIdentity | null,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; identity: RuntimeIdentity; leaseSeconds: number; intervalSeconds: number; lastSequence: number } | { ok: false; status: number; error: string }> {
  const network = await fetchControlNetwork(config.controlUrl, fetchImpl);
  if (network === null) return { ok: false, status: 0, error: 'control_plane_unreachable' };
  const res = await fetchImpl(`${config.controlUrl}/api/runtime/register`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(config.enrolment !== '' ? { 'X-AgentTrust-Enrolment': config.enrolment } : {}),
    },
    body: JSON.stringify({
      agentId: config.agentId,
      ...(existing ? { runtimeId: existing.runtimeId } : {}),
      runtimeVersion: RUNTIME_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      network,
      capabilities: config.capabilities,
      startedAt: Math.floor(Date.now() / 1000),
      instance: { process: 'agent-runtime', pidClass: 'runtime' },
    }),
  }).catch((e: Error) => ({ status: 0, json: async () => ({ ok: false, error: e.message }) }) as Response);
  const body = (await (res as Response).json().catch(() => ({}))) as Record<string, unknown>;
  if ((res as Response).status !== 200 || body['ok'] !== true) {
    return { ok: false, status: (res as Response).status, error: String(body['error'] ?? 'register_failed') };
  }
  const runtimeId = String(body['runtimeId']);
  const credential = body['credential'];
  if (typeof credential !== 'string' || credential === '') {
    // Reconnect of an existing id: server keeps the stored credential.
    if (!existing) return { ok: false, status: 200, error: 'no_credential_returned' };
    return { ok: true, identity: existing, leaseSeconds: Number(body['leaseSeconds'] ?? 30), intervalSeconds: Number(body['heartbeatIntervalSeconds'] ?? 10), lastSequence: Number(body['lastSequence'] ?? 0) };
  }
  return {
    ok: true,
    identity: { runtimeId, credential, agentId: config.agentId },
    leaseSeconds: Number(body['leaseSeconds'] ?? 30),
    intervalSeconds: Number(body['heartbeatIntervalSeconds'] ?? 10),
    lastSequence: Number(body['lastSequence'] ?? 0),
  };
}

/**
 * Ask the control plane to sign one sponsored transfer transaction for
 * this runtime's agent. The runtime presents its credential and the full
 * transaction: key material never leaves the control plane, which
 * validates the transaction, derives the sender, recipient, amount and
 * digest from it, and applies the wallet binding, policy, permission and
 * spending checks before signing. A bare digest is never signed. A locked
 * vault or a down signing service fails closed here (no fallback signer).
 */
export async function requestRuntimeSignature(
  controlUrl: string,
  identity: RuntimeIdentity,
  req: {
    agentId: string;
    walletId: string;
    network: string;
    transaction: unknown;
    digestHex: string;
    recipient: string;
    amountMicroCcd: string;
    context?: string;
    reservationId?: string;
    approvalToken?: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; signature: unknown; publicKeyHex: string } | { ok: false; status: number; error: string }> {
  const res = await fetchImpl(`${controlUrl.replace(/\/+$/, '')}/api/runtime/sign`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${identity.credential}` },
    body: JSON.stringify(req),
  }).catch((e: Error) => ({ status: 0, json: async () => ({ ok: false, error: e.message }) }) as Response);
  const body = (await (res as Response).json().catch(() => ({}))) as Record<string, unknown>;
  if ((res as Response).status === 200 && body['ok'] === true) {
    return { ok: true, signature: body['signature'], publicKeyHex: String(body['publicKeyHex']) };
  }
  return { ok: false, status: (res as Response).status, error: String(body['error'] ?? 'signing_failed') };
}

export function makeHeartbeatSender(
  controlUrl: string,
  identity: RuntimeIdentity,
  fetchImpl: typeof fetch = fetch,
  network = '',
): HeartbeatSender {
  return {
    async send(seq, health, detail) {
      const res = await fetchImpl(`${controlUrl}/api/runtime/heartbeat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${identity.credential}` },
        body: JSON.stringify({
          runtimeId: identity.runtimeId,
          agentId: identity.agentId,
          sequence: seq,
          sentAt: Math.floor(Date.now() / 1000),
          health,
          network,
          ...(detail !== undefined ? { diagnostics: detail.slice(0, 512) } : {}),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return { ok: res.status === 200 && body['ok'] === true, status: res.status, ...(body['error'] !== undefined ? { error: String(body['error']) } : {}) };
    },
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = loadRuntimeConfig(process.env as Record<string, string | undefined>, args);
  const existing = readIdentity(config.stateFile);
  if (existing && existing.agentId !== config.agentId) {
    throw new Error(`runtime: state file belongs to agent ${existing.agentId}, not ${config.agentId} — refusing to reuse it`);
  }
  const reg = await registerRuntime(config, existing);
  if (!reg.ok) throw new Error(`runtime: registration failed (${reg.status} ${reg.error})`);
  writeIdentity(config.stateFile, reg.identity);
  console.log(`runtime registered runtimeId=${reg.identity.runtimeId} agentId=${config.agentId} interval=${reg.intervalSeconds}s lease=${reg.leaseSeconds}s`);
  const loop = new HeartbeatLoop(
    makeHeartbeatSender(config.controlUrl, reg.identity),
    reg.lastSequence,
    Math.max(config.intervalMs, reg.intervalSeconds * 1000),
  );
  let stopping = false;
  let wake: (() => void) | null = null;
  const stop = (): void => {
    stopping = true;
    loop.stop();
    console.log('runtime stopping: heartbeats stopped');
    if (wake) wake();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  // Task execution (optional): the runtime claims free tasks for its agent
  // from the durable store. The heartbeat below is independent of it.
  const taskStore = config.taskDbPath !== null ? new A2ATaskStore({ path: config.taskDbPath }) : null;
  // Unified policy boundary for the runtime process — FAIL CLOSED.
  // Execution requires (a) a valid owner identity for policy scoping and
  // (b) a successfully initialized policy store. If either is unavailable
  // the process runs HEARTBEAT-ONLY: it never claims a task, never executes
  // a skill, and never calls the signing service. There is no legacy
  // fallback path in this process.
  const policyOwnerRaw = process.env.AGENTTRUST_RUNTIME_OWNER_ADDRESS ?? '';
  const policyOwnerValid = /^[1-9A-HJ-NP-Za-km-z]{40,60}$/.test(policyOwnerRaw);
  const policyNetwork = process.env.AGENTTRUST_RUNTIME_NETWORK ?? 'ccd:testnet';
  let policyEngine: PolicyEngine | null = null;
  let policyInitError: string | null = null;
  if (taskStore !== null && policyOwnerValid) {
    try {
      policyEngine = new PolicyEngine({ backend: new SqlitePolicyBackend(config.taskDbPath!) });
    } catch (e) {
      policyInitError = (e as Error)?.message ?? String(e);
    }
  }
  const policyReady = taskStore === null || (policyOwnerValid && policyEngine !== null);
  if (taskStore !== null && !policyReady) {
    const reason = !policyOwnerValid
      ? 'AGENTTRUST_RUNTIME_OWNER_ADDRESS missing or invalid'
      : `policy store initialization failed (${policyInitError})`;
    console.log(`task execution DISABLED: ${reason} — heartbeat-only mode (no task claims, no skill execution, no signing calls)`);
  }
  const policyOwner = policyOwnerValid ? policyOwnerRaw : '';
  const worker = taskStore !== null && policyReady
    ? new RuntimeWorker({
        agentId: config.agentId,
        runtimeId: reg.identity.runtimeId,
        tasks: taskStore,
        // The skills registry lives in the same state DB: manifests and the
        // agent's grants are read fresh on every execution.
        skills: new SkillRegistry(new SqliteSkillRegistryBackend(config.taskDbPath!)),
        sandbox: new SkillSandbox(),
        policy: policyEngine!,
        policyOwner,
        network: policyNetwork,
        requirePolicy: true,
      })
    : null;
  if (worker !== null) console.log(`runtime executing free A2A tasks for agent ${config.agentId} from ${config.taskDbPath}`);
  // Workflow coordination (optional, same DB): advance instances this agent
  // coordinates so dependents are dispatched and outcomes adopted without the
  // website being open.
  const workflows = taskStore !== null && policyReady
    ? new WorkflowEngine({ backend: new SqliteWorkflowBackend(config.taskDbPath!), tasks: taskStore, skills: new SkillRegistry(new SqliteSkillRegistryBackend(config.taskDbPath!)), policy: policyEngine! })
    : null;
  while (!stopping) {
    if (worker !== null && !stopping) {
      try {
        for (const done of await worker.runOnce()) {
          console.log(`task ${done.taskId} skill=${done.skillId} outcome=${done.outcome}${done.reason ? ' reason=' + done.reason : ''}`);
        }
      } catch (e) {
        console.log(`task execution error: ${(e as Error)?.message ?? e}`);
      }
    }
    if (workflows !== null && !stopping) {
      try {
        const advanced = workflows.advanceAllFor(config.agentId);
        if (advanced > 0) console.log(`workflow tick: ${advanced} instance(s) advanced`);
      } catch (e) {
        console.log(`workflow tick error: ${(e as Error)?.message ?? e}`);
      }
    }
    if (stopping) break;
    // eslint-disable-next-line no-await-in-loop
    const { accepted, nextDelayMs } = await loop.tick();
    console.log(`heartbeat seq=${loop.sequence} ${accepted ? 'accepted' : 'not accepted (control plane unreachable or rejected) — NOT online'}`);
    // Interruptible wait: a signal stops the loop immediately instead of
    // after the (possibly backed-off) delay.
    // eslint-disable-next-line no-await-in-loop
    await new Promise<void>((r) => {
      const t = setTimeout(() => { wake = null; r(); }, nextDelayMs);
      wake = () => { clearTimeout(t); wake = null; r(); };
    });
  }
}

const isEntry = process.argv[1] !== undefined && /agent-runtime\.(mts|ts|js)$/.test(process.argv[1]);
if (isEntry) {
  main().catch((e: Error) => {
    console.error(e.message);
    process.exit(1);
  });
}
