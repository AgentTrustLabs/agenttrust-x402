/**
 * Stop ONLY a test's own spawned Owner process tree.
 * v3: EXACT-PID-ONLY delivery — the group signal is gone.
 *
 * Replaces the old pattern-match kill: the old stopOwner in
 * test/ipc-protocol.test.mts ran a broad pattern search for
 * `scripts/authz-owner.mts` (no tmp-dir qualifier) and force-killed every
 * matching PID as root, which also matched — and killed — the PRODUCTION
 * Owner (36 kills on 29 Nov, 109 since 18 Nov). The scoped variants in the
 * sibling suites had the same shape (pattern search + force-kill over its
 * results) and are replaced here too.
 *
 * Root cause fixed by v2 (proven in the sandbox, probes v3–v6,
 * 29 Nov 2026): the v1 helper signalled ONLY the tracked sudo process
 * group and waited for the sudo handle to exit. That is not enough when
 * the test runner is NOT root (Daytona CI runs as uid 1001, the Owner
 * chain runs as uid 997):
 *   - A group signal from uid 1001 is delivered to sudo (uid 1001) and
 *     SILENTLY SKIPPED for every uid-997 member (per-member permission
 *     failure). kill() still returns 0 because at least one member was
 *     signalled, so no error is ever raised.
 *   - sudo forwards the signal to its direct child only (npx), npm
 *     forwards it to sh, and sh dies without forwarding — so the tsx
 *     wrapper and the node Owner never receive any signal and survive,
 *     still bound to their socket (ipc-integration 02, ipc-protocol §6f).
 *   - The old liveness probe (signal 0) LIES across UIDs: it throws the
 *     same permission error for a LIVE foreign-UID process, so a
 *     "dead" verdict meant "unreachable", not "dead".
 * The earlier session-split theory is DISPROVEN and must not be
 * re-introduced: the sudoers flag is set on both the VM and the sandbox,
 * strace shows sudo allocates no pty when stdin is not a tty, and the
 * whole chain stays in sudo's session in every probe. The orphan
 * sessions in the CI evidence are simply the dead sudo's session — the
 * chain never left it. On the VM the suites passed because the runner
 * there is root, and a group signal from root reaches every UID.
 *
 * v3 mechanism — handle-derived tree walk + verified, targeted delivery,
 * NO group signal anywhere:
 *   1. BEFORE any signal, snapshot the descendant tree of the tracked
 *      handle via /proc/<pid>/task/<tid>/children (BFS from the handle's
 *      PID only — never a global scan), recording each PID's identity
 *      (ppid, pgrp, session, uid, cmdline, exe).
 *   2. Verify the snapshot: the tree must contain the expected command
 *      (the `expect` substring, taken from the spawn args the caller
 *      passed — e.g. the Owner script path) in at least one
 *      descendant's cmdline. If the marker is absent, the snapshot is
 *      truncated, or a survivor's identity changed since the snapshot,
 *      the helper FAILS SAFE: no signal is sent for that target, and
 *      the result reports verified:false / ambiguous:true.
 *   3. Deliver SIGTERM to EXACT PIDs only, deepest first (reverse BFS
 *      order, so a child's parent is still alive — and its ppid
 *      therefore still matches the snapshot — when the child is
 *      signalled). Each PID is re-verified against the snapshot
 *      (cmdline + exe + ppid + uid + pgrp) IMMEDIATELY before it is
 *      signalled, so a PID reused by an unrelated process is never
 *      touched. Same-UID PIDs are signalled directly with
 *      process.kill(pid, signal); foreign-UID PIDs go through one
 *      privileged invocation per PID (`sudo -n kill -<SIGNAL> <pid>`,
 *      PID as a single argv element, no shell). The root handle itself
 *      is signalled LAST via proc.kill(signal) — exact PID, same-UID
 *      sudo process, never a group.
 *   4. Wait for the HANDLE *and* every snapshot PID to be dead
 *      (up to termMs), then escalate to SIGKILL on the same verified
 *      set only, in the same order. The result reports treeDead
 *      separately from the handle's exit, so a stop that only killed
 *      sudo can never again be mistaken for a stop that killed the
 *      Owner.
 *   5. `groupKilled` is retained in the result shape for compatibility
 *      but is ALWAYS false in v3: this helper never signals a negative
 *      PID, a PGID, a SID, or a process group. A process that shares
 *      the handle's process group but is NOT a snapshot descendant is
 *      never signalled — that is the point of v3, and the regression
 *      suite proves it with a reparented same-group decoy.
 *
 * Already-exiting-PID note (proven by reproduction): a stop can report
 * `ambiguous:true` together with `treeDead:true, verified:true` when a
 * mid-chain PID is already exiting between the `isAlive` check and the
 * re-verification read: its /proc entry still exists, but its cmdline
 * is already empty (mm released in do_exit, state R, or zombie state
 * Z), so `identityMatches` fails. That PID is never signalled (as
 * before) but is now recorded in `exitedDuringStop` instead of
 * `ambiguous`; a genuine identity change still sets `ambiguous:true`
 * with the PID and branch in `ambiguousDetail`. The `now === null`
 * branch never fired in 44 instrumented stops and stays ambiguous.
 *
 * v3.2: a stop can also report `ambiguous:true` when a mid-chain PID
 * legitimately changes identity between the snapshot and its signal
 * (its launcher execs to the next stage, so cmdline/exe change while
 * it stays the same process and descendant), and a stop can leave a
 * survivor when a launcher forks its successor after the snapshot but
 * before its signal (the successor is never in the snapshot and its
 * dead parent cannot kill it — there is no group signal). Both are
 * the same shape: the chain mutates while the stop runs, and a single
 * point-in-time snapshot goes stale. The helper now closes over that
 * mutation instead of trusting the snapshot: (a) before signalling a
 * PID it reads that PID's live children and enqueues any newborn
 * (proven a tree member by the kernel children file, and by the
 * identity marker when one is given); (b) when a re-verification
 * fails for a non-exiting PID it re-walks the tree from the live
 * root — a PID still reachable is still a tree member (same process,
 * new image) and is signalled with its fresh identity; a PID no
 * longer reachable stays ambiguous and is never signalled. A
 * reparented PID is still never signalled: its parentage is gone, so
 * membership cannot be proven. A mismatch that stays ambiguous now
 * records which identity fields differed, so a recurrence can be
 * attributed without re-running.
 *
 * Liveness is /proc existence, never signal 0 (see the v2 note above).
 *
 * Dead-handle note: if the handle already exited when stop is called,
 * the helper returns fail-safe (exited:true, treeDead:false,
 * ambiguous:true) WITHOUT snapshotting. A dead handle's PID may be a
 * zombie or already reused, so a tree walked from it cannot be proven
 * to belong to this spawn; the only safe answer is "unknown", reported,
 * never signalled. The same applies to an unverified snapshot: no
 * signal is sent at all, not even to the root handle.
 *
 * Fixture note (proven by reproduction): the owner-stop
 * regression's 42/45 residual was NOT a helper regression. The fixture
 * file `test/owner-stop-chain-fixture.mts` had mode 0660 locally
 * (umask 0007) and landed in the sandbox as 0640 after a tarball
 * re-extraction, so the uid-997 leaf crashed at startup with EACCES
 * opening it and the whole chain exited upward — which looked exactly
 * like a "full cascade". The fixture is 0644 now, and the regression
 * suite preflights its readability by authowner before spawning.
 *
 * This module never spawns a shell, never searches for processes by
 * pattern, never signals a negative PID, and never signals a PID that
 * is not in the snapshot taken from the tracked handle.
 */

import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

export interface StopResult {
  /**
   * ALWAYS false in v3. Retained for shape compatibility: the group
   * signal was removed entirely — this helper never signals a process
   * group. (v2 set it true when the group SIGTERM was delivered.)
   */
  groupKilled: boolean;
  /** True when the tracked child process was observed to exit. */
  exited: boolean;
  /** True when SIGTERM did not stop it in time and SIGKILL was escalated. */
  escalated: boolean;
  /** True when the snapshot passed the identity check (see header). */
  verified: boolean;
  /** True when every snapshot PID was observed dead via /proc. */
  treeDead: boolean;
  /** Snapshot PIDs (tracked root + descendants) at stop time. */
  targets: number[];
  /** PIDs actually signalled through the privileged delivery path. */
  signaledViaSudo: number[];
  /** PIDs whose privileged delivery failed (non-zero exit). */
  sudoKillFailed: number[];
  /** PIDs actually signalled directly (same UID as the runner, incl. the root handle). */
  signaledDirect: number[];
  /** PIDs whose direct delivery failed (ESRCH excluded: already dead). */
  directKillFailed: number[];
  /** True when verification failed or a survivor's identity changed. */
  ambiguous: boolean;
  /**
   * PIDs skipped at signal time because they were already exiting:
   * cmdline non-empty at snapshot, empty at re-verification, /proc
   * state Z (zombie) or R with mm released (in do_exit). Never
   * signalled (as before); recorded here instead of `ambiguous`.
   */
  exitedDuringStop: number[];
  /**
   * Attributable ambiguity detail, one entry per ambiguous event:
   * `<where>:<pid>:<reason>` (`deliver`/`root`, `identity-unreadable`
   * or `identity-changed`). Empty when nothing was ambiguous.
   */
  ambiguousDetail: string[];
}

export interface StopOptions {
  /** Substring that must appear in a descendant's cmdline (spawn args). */
  expect?: string;
  /** Grace for SIGTERM before SIGKILL escalation (default 10 s). */
  termMs?: number;
}

/**
 * Liveness, permission-independent: /proc/<pid> exists. Signal 0 is NOT
 * used here — it throws a permission error for a live process owned by
 * another UID, which reads as "dead" and hides a surviving Owner.
 */
export const isAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  return existsSync(`/proc/${pid}`);
};

/** Identity of one PID from /proc, or null when it is gone/unreadable. */
export interface ProcIdentity {
  pid: number;
  ppid: number;
  pgrp: number;
  session: number;
  uid: number;
  cmdline: string;
  exe: string;
}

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
 * every signal. ALL fields must match the snapshot: cmdline, exe, ppid,
 * uid, pgrp. An empty cmdline on either side is unverifiable and never
 * matches (a PID whose cmdline cannot be read cannot be proven to be
 * the snapshotted process). exe is compared exactly as read — for a
 * foreign-UID process it is '' on both sides (EACCES readlink), which
 * is the honest cross-UID comparison; ppid/uid/pgrp (world-readable in
 * /proc) carry the identity there.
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

/**
 * Names of the identity fields that differ between two readings of
 * one PID (pid, cmdline, exe, ppid, uid, pgrp), in that order.
 * Diagnostic only: it tells a later reader WHICH field changed when
 * a re-verification fails, without recording any value. Pure; the
 * 07g comparator checks cover it.
 */
export const diffIdentityFields = (now: ProcIdentity, was: ProcIdentity): string[] => {
  const out: string[] = [];
  if (now.pid !== was.pid) out.push('pid');
  if (now.cmdline !== was.cmdline) out.push('cmdline');
  if (now.exe !== was.exe) out.push('exe');
  if (now.ppid !== was.ppid) out.push('ppid');
  if (now.uid !== was.uid) out.push('uid');
  if (now.pgrp !== was.pgrp) out.push('pgrp');
  return out;
};

/**
 * Already-exiting PID: a PID whose cmdline was non-empty at snapshot but is empty now,
 * with /proc state Z (zombie) or R-with-empty-cmdline (mm released in
 * do_exit), is already exiting — not a changed identity. It must still
 * never be signalled; it is only not called ambiguous. Any other state
 * (or an unreadable /proc) is not exiting.
 */
export const isExiting = (now: ProcIdentity): boolean => {
  if (now.cmdline !== '') return false;
  try {
    const stat = readFileSync(`/proc/${now.pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
    return state === 'Z' || state === 'R';
  } catch {
    return false;
  }
};

/**
 * Process-group id of a PID, read from /proc/<pid>/stat.
 * stat layout: `pid (comm) state ppid pgrp ...` — comm is parenthesised
 * and may contain spaces, so fields are read after the LAST ')'.
 * Returns null when the process is gone or /proc is unreadable.
 * (Read-only observation helper; v3 never uses a PGID as a signal
 * target.)
 */
export const processGroupId = (pid: number): number | null => {
  const ident = procIdentity(pid);
  return ident === null ? null : ident.pgrp;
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
 * The marker is a VERIFICATION predicate on handle-derived PIDs only —
 * never a search selector.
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

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Privileged delivery of a signal to ONE exact, already-verified PID.
 * No shell: argv is a fixed list, the PID is a single argv element.
 * The test suites already rely on passwordless sudo for their root
 * helpers (chown/chmod); this is the same privilege, narrowed to one
 * verified PID. Returns true only when the invocation exited 0.
 */
const signalViaSudo = (pid: number, signal: 'SIGTERM' | 'SIGKILL'): boolean => {
  try {
    const r = spawnSync('sudo', ['-n', 'kill', `-${signal}`, String(pid)], {
      stdio: 'ignore',
      timeout: 10_000,
    });
    return r.status === 0;
  } catch {
    return false;
  }
};

/**
 * Direct delivery of a signal to ONE exact, already-verified PID owned
 * by the runner's UID. Returns 'ok' when the signal was sent, 'esrch'
 * when the PID is already dead (not a failure — the target is gone),
 * 'failed' for any other error (notably EPERM, which must never happen
 * for a same-UID PID and is treated as a failure, not a silent skip).
 */
const signalDirect = (pid: number, signal: 'SIGTERM' | 'SIGKILL'): 'ok' | 'esrch' | 'failed' => {
  try {
    process.kill(pid, signal);
    return 'ok';
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | null)?.code;
    if (code === 'ESRCH') return 'esrch';
    return 'failed';
  }
};

/** True when the handle has exited AND every snapshot PID is dead. */
const treeDead = async (
  proc: ChildProcess,
  snapshot: Map<number, ProcIdentity>,
  ms: number,
): Promise<boolean> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const handleGone = proc.exitCode !== null || proc.signalCode !== null;
    let allGone = true;
    for (const pid of snapshot.keys()) {
      if (isAlive(pid)) {
        allGone = false;
        break;
      }
    }
    if (handleGone && allGone) return true;
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
};

/**
 * Stop a test's own spawned Owner (or any detached spawned child) and
 * nothing else. Snapshot the handle-derived tree, verify the identity
 * marker, deliver SIGTERM to verified exact PIDs only (deepest first,
 * root handle last), wait for the handle AND the whole tree to die,
 * then SIGKILL the same verified set only. Safe to call on an
 * already-dead process (no-op). The second argument may be an options
 * object, or a bare termMs number for callers of the v1 signature.
 *
 * NEVER signals a negative PID, a PGID, a SID, or a process group:
 * there is no group-signal path in this file at all. A process that
 * shares the handle's process group but is not a snapshot descendant
 * is never signalled.
 */
export const stopSpawnedOwner = async (
  proc: ChildProcess,
  opts?: StopOptions | number,
): Promise<StopResult> => {
  const options: StopOptions =
    typeof opts === 'number' ? { termMs: opts } : (opts ?? {});
  const termMs = options.termMs ?? 10_000;
  const empty: StopResult = {
    groupKilled: false,
    exited: false,
    escalated: false,
    verified: false,
    treeDead: false,
    targets: [],
    signaledViaSudo: [],
    sudoKillFailed: [],
    signaledDirect: [],
    directKillFailed: [],
    ambiguous: false,
    exitedDuringStop: [],
    ambiguousDetail: [],
  };
  if (proc.exitCode !== null || proc.signalCode !== null) {
    // Handle already dead before this call: exited is true, but the
    // tree was never snapshotted here, so its state is ambiguous
    // (unverified, not proven dead in this call). No snapshot is
    // attempted: the PID may be a zombie or already reused, and a tree
    // walked from it cannot be proven to belong to this spawn.
    return { ...empty, exited: true, treeDead: false, ambiguous: true };
  }
  const rootPid = proc.pid;
  if (rootPid === undefined) return { ...empty, ambiguous: true };

  // 1. Snapshot BEFORE any signal — reparenting during the stop cannot
  //    hide a PID that was already recorded here.
  const snapshot = snapshotTree(rootPid);
  const result: StopResult = {
    ...empty,
    targets: [...snapshot.keys()],
  };
  const verification = verifySnapshot(snapshot, rootPid, options.expect);
  result.verified = verification.ok;
  if (!verification.ok) {
    // Unverified snapshot: NO signal at all — not even to the root
    // handle. The tree's identity was not proven; signalling anything
    // in it would be a guess.
    result.ambiguous = true;
    result.exited = proc.exitCode !== null || proc.signalCode !== null;
    return result;
  }

  const runnerUid = process.getuid();

  /**
   * Re-verification of one snapshot PID immediately before its signal,
   * with two fallbacks for a chain that mutates while the stop runs.
   * Returns the identity to signal with, or a reason to skip:
   *   - 'gone': the process is dead (absent from a fresh tree walk
   *     and from /proc); skipped silently — the tree-dead wait
   *     confirms the death.
   *   - 'exiting': already exiting (empty cmdline, state Z or R);
   *     recorded in `exitedDuringStop`, never signalled.
   *   - 'ambiguous': identity changed and membership could not be
   *     re-proven; recorded with the differing fields, never signalled.
   * A PID still reachable from the live root is still a tree member
   * (same process, new image after an exec) and is signalled with its
   * fresh identity; the snapshot is updated so the escalation pass
   * uses the fresh identity too. A PID no longer reachable from the
   * root (reparented or reused) stays ambiguous.
   */
  const reverify = (
    pid: number,
    where: 'deliver' | 'root',
  ): { ok: true; ident: ProcIdentity } | { ok: false; reason: 'gone' | 'exiting' | 'ambiguous'; detail: string } => {
    const was = snapshot.get(pid) as ProcIdentity;
    if (!isAlive(pid)) return { ok: false, reason: 'gone', detail: '' };
    let now = procIdentity(pid);
    if (now === null) {
      // Raced with exit, or a transient read failure: re-walk the
      // tree from the live root to tell the two apart.
      const fresh = snapshotTree(rootPid);
      const freshIdent = fresh.get(pid);
      if (freshIdent === undefined) {
        return isAlive(pid)
          ? { ok: false, reason: 'ambiguous', detail: `${where}:${pid}:identity-unreadable` }
          : { ok: false, reason: 'gone', detail: '' };
      }
      now = freshIdent;
    }
    if (identityMatches(now, was)) return { ok: true, ident: now };
    if (isExiting(now)) return { ok: false, reason: 'exiting', detail: '' };
    // Benign mutation? A PID still reachable from the live root is
    // still a tree member — its launcher exec'd to the next stage.
    const fresh = snapshotTree(rootPid);
    const freshIdent = fresh.get(pid);
    if (freshIdent !== undefined) {
      snapshot.set(pid, freshIdent);
      return { ok: true, ident: freshIdent };
    }
    if (!isAlive(pid)) return { ok: false, reason: 'gone', detail: '' };
    return {
      ok: false,
      reason: 'ambiguous',
      detail: `${where}:${pid}:identity-changed:${diffIdentityFields(now, was).join(',')}`,
    };
  };

  /** Deliver one signal to an already re-verified PID. */
  const signalVerified = (pid: number, ident: ProcIdentity, signal: 'SIGTERM' | 'SIGKILL'): void => {
    if (ident.uid === runnerUid) {
      const outcome = signalDirect(pid, signal);
      if (outcome === 'ok') result.signaledDirect.push(pid);
      else if (outcome === 'failed') {
        result.directKillFailed.push(pid);
        result.ambiguous = true;
      }
      // 'esrch': raced with exit; the target is dead, nothing to do.
    } else if (signalViaSudo(pid, signal)) {
      result.signaledViaSudo.push(pid);
    } else {
      result.sudoKillFailed.push(pid);
    }
  };

  // 2. Exact-PID delivery to verified descendants, DEEPEST FIRST
  //    (reverse BFS order: a child's parent is still alive — and its
  //    ppid therefore still matches the snapshot — when the child is
  //    signalled). Each target is re-verified immediately before its
  //    signal (see reverify); any identity change that cannot be
  //    re-proven fails safe with NO signal to it. Before signalling
  //    a PID, its live children are read: a launcher can fork its
  //    successor after the snapshot, and that newborn — proven a
  //    member by the kernel children file, and by the identity marker
  //    when one is given — is enqueued ahead of its parent so it is
  //    signalled first. Same-UID targets go direct; foreign-UID
  //    targets go through the privileged per-PID path. The root
  //    handle is signalled separately (step 3), never as part of
  //    this loop. The worklist is bounded: a chain that keeps forking
  //    is reported ambiguous instead of looping forever.
  const deliver = (signal: 'SIGTERM' | 'SIGKILL'): void => {
    const queue: number[] = [...snapshot.keys()].reverse();
    const done = new Set<number>();
    let discovered = 0;
    const MAX_DISCOVERED = 64;
    let iterations = 0;
    const MAX_ITERATIONS = 1024;
    while (queue.length > 0 && iterations < MAX_ITERATIONS) {
      iterations++;
      const pid = queue.shift() as number;
      if (pid === rootPid || done.has(pid)) continue;
      // Just-in-time newborn discovery: read this PID's live
      // children now; any child not yet in the snapshot was born
      // after the snapshot and must be signalled before its parent.
      let deferred = false;
      for (const child of childrenOf(pid)) {
        if (snapshot.has(child) || done.has(child) || queue.includes(child)) continue;
        if (discovered >= MAX_DISCOVERED) {
          result.ambiguous = true;
          result.ambiguousDetail.push(`deliver:${pid}:newborn-bound`);
          done.add(child);
          continue;
        }
        const cIdent = procIdentity(child);
        if (cIdent === null) continue; // raced with exit; not a member to signal
        if (cIdent.cmdline === '') {
          if (isExiting(cIdent)) {
            result.exitedDuringStop.push(child);
          } else {
            result.ambiguous = true;
            result.ambiguousDetail.push(`deliver:${child}:identity-unreadable`);
          }
          done.add(child);
          continue;
        }
        if (options.expect !== undefined && !cIdent.cmdline.includes(options.expect)) {
          result.ambiguous = true;
          result.ambiguousDetail.push(`deliver:${child}:identity-unverified`);
          done.add(child);
          continue;
        }
        snapshot.set(child, cIdent);
        result.targets.push(child);
        discovered++;
        queue.unshift(child);
        deferred = true;
      }
      if (deferred) {
        // Newborns go first (deepest first); revisit this PID after them.
        queue.push(pid);
        continue;
      }
      done.add(pid);
      const r = reverify(pid, 'deliver');
      if (!r.ok) {
        if (r.reason === 'exiting') result.exitedDuringStop.push(pid);
        else if (r.reason === 'ambiguous') {
          result.ambiguous = true;
          result.ambiguousDetail.push(r.detail);
        }
        // 'gone': silently skipped — the process is dead.
        continue;
      }
      signalVerified(pid, r.ident, signal);
    }
    if (queue.length > 0) {
      result.ambiguous = true;
      result.ambiguousDetail.push('deliver:tree:discovery-bound');
    }
  };

  // 3. The root handle itself, LAST and only after re-verification
  //    against the snapshot. proc.kill targets the exact handle PID
  //    (same-UID sudo process) — it is NOT a group signal.
  const signalRoot = (signal: 'SIGTERM' | 'SIGKILL'): void => {
    if (!isAlive(rootPid)) return;
    const r = reverify(rootPid, 'root');
    if (!r.ok) {
      if (r.reason === 'exiting') result.exitedDuringStop.push(rootPid);
      else if (r.reason === 'ambiguous') {
        result.ambiguous = true;
        result.ambiguousDetail.push(r.detail);
      }
      // 'gone': silently skipped — the handle is dead.
      return;
    }
    try {
      if (proc.kill(signal)) result.signaledDirect.push(rootPid);
      else result.directKillFailed.push(rootPid);
    } catch {
      result.directKillFailed.push(rootPid);
      result.ambiguous = true;
    }
  };

  deliver('SIGTERM');
  signalRoot('SIGTERM');

  // 4. Wait for the handle AND the whole tree to die.
  let dead = await treeDead(proc, snapshot, termMs);
  if (!dead) {
    result.escalated = true;
    deliver('SIGKILL');
    signalRoot('SIGKILL');
    dead = await treeDead(proc, snapshot, 2_000);
    await sleep(300);
  }
  result.exited = proc.exitCode !== null || proc.signalCode !== null;
  // treeDead is only claimed when the snapshot was verified complete:
  // an unverified snapshot cannot prove the tree is dead (a reparented
  // leaf is unreachable from a dead root and would be missed).
  result.treeDead = dead && result.verified;
  return result;
};
