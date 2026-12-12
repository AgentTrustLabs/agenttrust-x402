/**
 * Skill execution sandbox.
 *
 * A skill runs in a SEPARATE CHILD PROCESS, never in the control plane's
 * process. The child is given:
 *   - a minimal, allowlisted environment (nothing inherited from the parent,
 *     so no vault/vault-token/seed env vars can leak in),
 *   - an empty temp working directory (removed afterwards),
 *   - Node's permission model (`--permission`): read access only to the
 *     runner script, the compiled skills module and the work dir; no fs
 *     writes, no child processes, no inspector,
 *   - when the host allows it, a network namespace with no interfaces
 *     (`unshare -rn`, via passwordless sudo where required): no network at
 *     all, not even loopback to the control plane.
 * The parent enforces a wall-clock timeout (SIGKILL of the process group),
 * an output size cap, and per-skill concurrency.
 *
 * This is a real process/namespace boundary with fail-closed behaviour: if
 * the sandbox cannot be established, execution is refused, never run
 * unsandboxed. It is NOT a container/VM: the host kernel is shared, and that
 * limitation is reported, not hidden. Requires the compiled build
 * (`dist/a2a/skills.js`) because the child runs plain Node without a loader.
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface SandboxLimits {
  timeoutMs: number;
  maxOutputBytes: number;
  maxConcurrency: number;
  network: boolean;
}

export interface SandboxRequest {
  skillId: string;
  input: unknown;
  limits: SandboxLimits;
}

export type SandboxResult =
  | { ok: true; output: unknown; durationMs: number }
  | { ok: false; reason: 'timeout' | 'output_limit' | 'crash' | 'invalid_output' | 'concurrency_limit' | 'sandbox_unavailable'; detail: string; exitCode?: number | null };

export interface SandboxProbe {
  /** Command prefix that enters the network-less namespace, or [] when unavailable. */
  prefix: string[];
  runnerPath: string;
  skillsPath: string;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');

function probeUnshare(prefix: string[]): boolean {
  try {
    const r = spawnSync(prefix[0]!, [...prefix.slice(1), 'true'], { stdio: 'ignore', timeout: 5000 });
    return r.status === 0;
  } catch {
    return false;
  }
}

/** Pick the strongest namespace prefix the host actually permits. */
export function detectSandbox(): SandboxProbe {
  const runnerPath = join(REPO_ROOT, 'scripts', 'skill-runner.mjs');
  const skillsPath = join(REPO_ROOT, 'dist', 'a2a', 'skills.js');
  let prefix: string[] = [];
  if (probeUnshare(['unshare', '-rn'])) prefix = ['unshare', '-rn', '--'];
  else if (probeUnshare(['sudo', '-n', 'unshare', '-rn'])) prefix = ['sudo', '-n', 'unshare', '-rn', '--'];
  return { prefix, runnerPath, skillsPath };
}

export class SkillSandbox {
  private readonly inFlight = new Map<string, number>();
  private readonly probe: SandboxProbe;
  private readonly allowTestProbes: boolean;
  private readonly nodeBin: string;

  constructor(opts: { allowTestProbes?: boolean; nodeBin?: string; probe?: SandboxProbe } = {}) {
    this.probe = opts.probe ?? detectSandbox();
    this.allowTestProbes = opts.allowTestProbes ?? false;
    // Under sudo+unshare the child is root-in-namespace and cannot exec a
    // node binary under a private home directory; prefer the system node
    // when the namespace prefix uses sudo and one is installed.
    const usesSudo = this.probe.prefix.includes('sudo');
    this.nodeBin = opts.nodeBin ?? (usesSudo && existsSync('/usr/bin/node') ? '/usr/bin/node' : process.execPath);
  }

  /** True when the child runs with no network interfaces at all. */
  get networkIsolated(): boolean {
    return this.probe.prefix.length > 0;
  }

  get runnerAvailable(): boolean {
    return existsSync(this.probe.runnerPath) && existsSync(this.probe.skillsPath);
  }

  concurrency(skillId: string): number {
    return this.inFlight.get(skillId) ?? 0;
  }

  async run(skillId: string, req: SandboxRequest): Promise<SandboxResult> {
    if (this.concurrency(skillId) >= req.limits.maxConcurrency) {
      return { ok: false, reason: 'concurrency_limit', detail: `skill ${skillId} already has ${req.limits.maxConcurrency} executions` };
    }
    if (req.limits.network && this.networkIsolated) {
      // A skill that NEEDS network cannot run under the network-less
      // sandbox, and the sandbox is never weakened for it.
      return { ok: false, reason: 'sandbox_unavailable', detail: `skill ${skillId} requires network but the sandbox is network-less on this host` };
    }
    if (!this.runnerAvailable) {
      return { ok: false, reason: 'sandbox_unavailable', detail: 'sandbox runner or compiled skills module is missing (run the build first)' };
    }
    this.inFlight.set(skillId, this.concurrency(skillId) + 1);
    try {
      return await this.runChild(req);
    } finally {
      const left = (this.inFlight.get(skillId) ?? 1) - 1;
      if (left <= 0) this.inFlight.delete(skillId);
      else this.inFlight.set(skillId, left);
    }
  }

  private runChild(req: SandboxRequest): Promise<SandboxResult> {
    const started = Date.now();
    const workDir = mkdtempSync(join(tmpdir(), 'skill-sandbox-'));
    const inputFile = join(workDir, 'input.json');
    writeFileSync(inputFile, JSON.stringify({ skillId: req.skillId, input: req.input }), { mode: 0o644 });
    // The namespaced child runs as an unmapped uid on this host, so the
    // throwaway work dir must be traversable/readable by it. The input is
    // skill text, never credential material; the dir is deleted on exit.
    chmodSync(workDir, 0o755);
    chmodSync(inputFile, 0o644);
    const env: Record<string, string> = { PATH: '/usr/bin:/bin', HOME: workDir, TMPDIR: workDir };
    const nodeArgs = [
      '--permission',
      `--allow-fs-read=${this.probe.runnerPath}`,
      `--allow-fs-read=${this.probe.skillsPath}`,
      `--allow-fs-read=${workDir}`,
      this.probe.runnerPath,
      ...(this.allowTestProbes ? ['--test-probes'] : []),
      inputFile,
    ];
    const cmd = this.probe.prefix.length > 0 ? this.probe.prefix[0]! : this.nodeBin;
    const args = this.probe.prefix.length > 0
      ? [...this.probe.prefix.slice(1), this.nodeBin, ...nodeArgs]
      : nodeArgs;
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(cmd, args, { cwd: workDir, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      } catch (e) {
        rmSync(workDir, { recursive: true, force: true });
        resolve({ ok: false, reason: 'sandbox_unavailable', detail: (e as Error).message });
        return;
      }
      let stdout = '';
      let stderr = '';
      let killedFor: 'timeout' | 'output_limit' | null = null;
      const killGroup = (): void => {
        try {
          process.kill(-(child.pid as number), 'SIGKILL');
        } catch {
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
        }
      };
      const timer = setTimeout(() => { killedFor = 'timeout'; killGroup(); }, req.limits.timeoutMs);
      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdout.length + chunk.length > req.limits.maxOutputBytes) {
          killedFor = 'output_limit';
          killGroup();
          return;
        }
        stdout += chunk.toString();
      });
      child.stderr?.on('data', (d: Buffer) => { if (stderr.length < 4096) stderr += d.toString(); });
      child.on('error', (e) => {
        clearTimeout(timer);
        rmSync(workDir, { recursive: true, force: true });
        resolve({ ok: false, reason: 'sandbox_unavailable', detail: e.message });
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        rmSync(workDir, { recursive: true, force: true });
        const durationMs = Date.now() - started;
        if (killedFor === 'timeout') return resolve({ ok: false, reason: 'timeout', detail: `exceeded ${req.limits.timeoutMs} ms`, exitCode: code });
        if (killedFor === 'output_limit') return resolve({ ok: false, reason: 'output_limit', detail: `exceeded ${req.limits.maxOutputBytes} bytes`, exitCode: code });
        if (code !== 0) return resolve({ ok: false, reason: 'crash', detail: `exit ${code} signal ${signal ?? 'none'}: ${stderr.trim().slice(0, 300)}`, exitCode: code });
        try {
          return resolve({ ok: true, output: JSON.parse(stdout) as unknown, durationMs });
        } catch {
          return resolve({ ok: false, reason: 'invalid_output', detail: 'child output is not valid JSON', exitCode: code });
        }
      });
    });
  }
}
