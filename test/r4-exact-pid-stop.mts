/**
 * R4 (29 Nov 2026) — SYNCHRONOUS exact-PID-only tree signal.
 *
 * The async path is test/owner-stop.mts `stopSpawnedOwner` and MUST be
 * used everywhere an `await` is possible. This module exists ONLY for
 * the call sites that cannot await:
 *   - `process.on('exit', …)` handlers (the event loop is ending; an
 *     async stop's escalation would never run),
 *   - `setTimeout` callbacks inside a `new Promise` executor (the
 *     30 s watchdog in sponsor-wallet-service-owner's `spawnLauncher`),
 *   - `finally` cleanups that must signal immediately without
 *     restructuring the surrounding test to await a stop,
 *   - the whole of test/sponsor-wallet-service-owner.test.mts, which
 *     is the one test file covered by CI's `typecheck:launcher`
 *     (see below).
 *
 * Same standard as owner-stop.mts v3, synchronously:
 *   1. Snapshot the descendant tree from the tracked root PID only
 *      (BFS via /proc/<pid>/task/<tid>/children — never a global scan).
 *   2. Verify the snapshot: the `expect` marker must appear in a
 *      DESCENDANT's cmdline. A root that IS the leaf (no descendants)
 *      fails verification by design — exactly like `stopSpawnedOwner`
 *      — and gets NO signal.
 *   3. Signal verified exact PIDs only, deepest first, root handle
 *      last. Each PID is re-verified (pid, cmdline, exe, ppid, uid,
 *      pgrp) IMMEDIATELY before its signal; any mismatch fails safe
 *      with no signal to that PID.
 *   4. Same-UID PIDs go direct (`process.kill(pid, signal)`); foreign
 *      PIDs go through one privileged invocation per PID
 *      (`sudo -n kill -<SIGNAL> <pid>`, PID as a single argv element,
 *      no shell) — the same delivery `stopSpawnedOwner` uses.
 *   5. Liveness is /proc existence only; signal 0 is never used.
 *   6. With `escalate`, the helper re-polls the SAME snapshot after a
 *      grace period and SIGKILLs still-alive verified PIDs — one
 *      snapshot for both passes, so a root handle that dies on SIGTERM
 *      cannot hide a surviving descendant from the escalation (the
 *      dead-handle fail-safe that `stopSpawnedOwner` documents).
 *
 * NEVER signals a negative PID, a PGID, a SID, or a process group:
 * there is no group-signal path in this file. A process that shares
 * the root's process group but is NOT a snapshot descendant is never
 * signalled.
 *
 * WHY SELF-CONTAINED: this module deliberately does NOT import the
 * /proc primitives from test/owner-stop.mts, even though they are
 * exported there. `owner-stop.mts:421` calls `process.getuid()`
 * unguarded, which is a strict error under @types/node 26 (where
 * `getuid` is optional) — latent, because no tsconfig includes
 * test/, but it surfaces the moment the file enters the
 * `typecheck:launcher` program (CI, ci.yml), and that file must not
 * be touched in this mandate (parallel worker, read-only). The
 * primitives below therefore MIRROR owner-stop.mts v3 line-for-line
 * in semantics (same fields, same comparisons, same BFS bound);
 * behavioural parity between the two implementations is proven by
 * test/r4-groupkill-regression.test.mts (§02 async vs §04 sync on
 * identical fixtures). If owner-stop.mts changes, update this file
 * too. The one-line fix that would allow re-unification is
 * `typeof process.getuid === 'function' ? process.getuid() : -1`
 * at owner-stop.mts:421 (this file already guards it that way).
 */

import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

// ── /proc primitives (mirror of owner-stop.mts v3) ─────────────────────────

export interface ProcIdentity {
  pid: number;
  ppid: number;
  pgrp: number;
  session: number;
  uid: number;
  cmdline: string;
  exe: string;
}

/** Liveness, permission-independent: /proc/<pid> exists. Never signal 0. */
export const isPidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  return existsSync(`/proc/${pid}`);
};

/** Identity of one PID from /proc, or null when it is gone/unreadable. */
export const procIdentity = (pid: number): ProcIdentity | null => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ppid = Number(fields[1]);
    const pgrp = Number(fields[2]);
    const session = Number(fields[3]);
    if (!Number.isInteger(ppid) || !Number.isInteger(pgrp) || !Number.isInteger(session)) return null;
    let uid = -1;
    try {
      const m = readFileSync(`/proc/${pid}/status`, 'utf8').match(/^Uid:\s*(\d+)/m);
      if (m) uid = Number(m[1]);
    } catch {
      /* uid stays -1 */
    }
    let cmdline = '';
    try {
      cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim();
    } catch {
      /* cmdline stays empty */
    }
    let exe = '';
    try {
      exe = readlinkSync(`/proc/${pid}/exe`);
    } catch {
      /* exe stays empty */
    }
    return { pid, ppid, pgrp, session, uid, cmdline, exe };
  } catch {
    return null;
  }
};

/**
 * Full identity comparison, for the re-verification immediately before
 * every signal. ALL fields must match the snapshot. An empty cmdline
 * on either side is unverifiable and never matches.
 */
export const identityMatches = (now: ProcIdentity, was: ProcIdentity): boolean => {
  if (now.pid !== was.pid) return false;
  if (!now.cmdline || !was.cmdline) return false;
  if (now.cmdline !== was.cmdline) return false;
  if (now.exe !== was.exe) return false;
  if (now.ppid !== was.ppid) return false;
  if (now.uid !== was.uid) return false;
  if (now.pgrp !== was.pgrp) return false;
  return true;
};

/** Direct children of a PID, from /proc/<pid>/task/<tid>/children. */
const childrenOf = (pid: number): number[] => {
  const out: number[] = [];
  let tasks: string[];
  try {
    tasks = readdirSync(`/proc/${pid}/task`);
  } catch {
    return out;
  }
  for (const tid of tasks) {
    try {
      const raw = readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf8').trim();
      if (!raw) continue;
      for (const c of raw.split(/\s+/)) {
        const n = Number(c);
        if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
      }
    } catch {
      /* raced with exit */
    }
  }
  return out;
};

/** BFS descendant snapshot from the tracked root PID only. Bounded. */
export const snapshotTree = (rootPid: number, maxNodes = 256): Map<number, ProcIdentity> => {
  const seen = new Map<number, ProcIdentity>();
  const queue = [rootPid];
  while (queue.length > 0) {
    const pid = queue.shift() as number;
    if (seen.has(pid)) continue;
    const ident = procIdentity(pid);
    if (ident === null) continue;
    seen.set(pid, ident);
    if (seen.size >= maxNodes) break;
    for (const child of childrenOf(pid)) {
      if (!seen.has(child)) queue.push(child);
    }
  }
  return seen;
};

/**
 * Snapshot verification. The tree must contain the expected command in
 * at least one descendant's cmdline (when a marker is given) and must
 * not have hit the snapshot bound (a truncated tree is unverified).
 */
export const verifySnapshot = (
  snapshot: Map<number, ProcIdentity>,
  rootPid: number,
  expect?: string,
): { ok: boolean; reason: string } => {
  if (!snapshot.has(rootPid)) return { ok: false, reason: 'root not in snapshot' };
  if (snapshot.size >= 256) return { ok: false, reason: 'snapshot truncated at bound' };
  if (expect !== undefined) {
    let found = false;
    for (const [pid, ident] of snapshot) {
      if (pid !== rootPid && ident.cmdline.includes(expect)) {
        found = true;
        break;
      }
    }
    if (!found) return { ok: false, reason: `marker not in tree: ${expect}` };
  }
  return { ok: true, reason: '' };
};

// ── synchronous exact-PID delivery ─────────────────────────────────────────

export interface ExactSignalResult {
  /** True when the snapshot passed the identity check. */
  verified: boolean;
  /** True when any target was skipped (identity changed / delivery failed). */
  ambiguous: boolean;
  /** True when SIGTERM did not stop the tree in time and SIGKILL was escalated. */
  escalated: boolean;
  /** PIDs signalled directly (same UID as the runner, incl. the root handle). */
  signaledDirect: number[];
  /** PIDs signalled through the privileged per-PID path. */
  signaledViaSudo: number[];
  /** PIDs whose delivery failed. */
  failed: number[];
  /** Snapshot PIDs (tracked root + descendants) at signal time. */
  targets: number[];
}

export interface EscalateOptions {
  /** Grace for the first signal before escalation (milliseconds). */
  afterMs: number;
  /** Escalation signal (only SIGKILL is supported). */
  signal: 'SIGKILL';
}

/** Synchronous sleep (poll tick for the escalation wait). */
const sleepSync = (ms: number): void => {
  // Atomics.wait is the synchronous sleep on the main thread; the
  // shared buffer is never shared with another thread here.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/**
 * Synchronously signal a tracked process tree by exact PID only.
 * Returns without signalling anything when the root PID is missing or
 * the snapshot cannot be verified (wrong/absent marker, truncated
 * snapshot). With `escalate`, waits up to `afterMs` for the snapshot
 * PIDs to die, then re-verifies and escalates still-alive PIDs — all
 * from the ONE snapshot taken before the first signal. The caller is
 * responsible for waiting for handle exit when it needs to know the
 * tree is dead (async callers: use `stopSpawnedOwner` instead).
 */
export const signalTreeExactSync = (
  rootPid: number | undefined,
  expect: string,
  signal: 'SIGTERM' | 'SIGKILL',
  escalate?: EscalateOptions,
): ExactSignalResult => {
  const empty: ExactSignalResult = {
    verified: false,
    ambiguous: false,
    escalated: false,
    signaledDirect: [],
    signaledViaSudo: [],
    failed: [],
    targets: [],
  };
  if (rootPid === undefined || !Number.isInteger(rootPid) || rootPid <= 0) {
    return { ...empty, ambiguous: true };
  }
  const snapshot = snapshotTree(rootPid);
  const result: ExactSignalResult = { ...empty, targets: [...snapshot.keys()] };
  const verification = verifySnapshot(snapshot, rootPid, expect);
  result.verified = verification.ok;
  if (!verification.ok) {
    // Unverified snapshot: NO signal at all — not even to the root
    // handle. The tree's identity was not proven; signalling anything
    // in it would be a guess.
    result.ambiguous = true;
    return result;
  }
  const runnerUid = typeof process.getuid === 'function' ? process.getuid() : -1;
  const signalOne = (pid: number, sig: 'SIGTERM' | 'SIGKILL'): void => {
    if (!isPidAlive(pid)) return;
    const now = procIdentity(pid);
    const was = snapshot.get(pid);
    if (now === null || was === undefined || !identityMatches(now, was)) {
      result.ambiguous = true;
      return;
    }
    if (now.uid === runnerUid) {
      try {
        process.kill(pid, sig);
        result.signaledDirect.push(pid);
      } catch (e) {
        // ESRCH: raced with exit; the target is dead, nothing to do.
        if ((e as NodeJS.ErrnoException | null)?.code !== 'ESRCH') {
          result.failed.push(pid);
          result.ambiguous = true;
        }
      }
    } else {
      // Foreign-UID target: one privileged invocation per exact PID,
      // no shell, PID as a single argv element.
      const r = spawnSync('sudo', ['-n', 'kill', `-${sig}`, String(pid)], {
        stdio: 'ignore',
        timeout: 10_000,
      });
      if (r.status === 0) result.signaledViaSudo.push(pid);
      else result.failed.push(pid);
    }
  };
  // Descendants deepest first (reverse BFS order), root handle last —
  // a child's parent is still alive, and its ppid therefore still
  // matches the snapshot, when the child is signalled.
  const deliver = (sig: 'SIGTERM' | 'SIGKILL'): void => {
    const pids = [...snapshot.keys()].reverse();
    for (const pid of pids) {
      if (pid !== rootPid) signalOne(pid, sig);
    }
    signalOne(rootPid, sig);
  };
  deliver(signal);
  if (escalate !== undefined && signal === 'SIGTERM' && escalate.signal === 'SIGKILL') {
    const deadline = Date.now() + escalate.afterMs;
    for (;;) {
      let allGone = true;
      for (const pid of snapshot.keys()) {
        if (isPidAlive(pid)) {
          allGone = false;
          break;
        }
      }
      if (allGone) break;
      if (Date.now() >= deadline) break;
      sleepSync(50);
    }
    let anyAlive = false;
    for (const pid of snapshot.keys()) {
      if (isPidAlive(pid)) {
        anyAlive = true;
        break;
      }
    }
    if (anyAlive) {
      result.escalated = true;
      deliver('SIGKILL');
    }
  }
  return result;
};
