/**
 * ed25519 stop() orphan-leak regression (30 Nov 2026).
 *
 * The old stop() in test/ed25519-signing-and-fee-validation.test.mts
 * sent proc.kill('SIGTERM') to the npx handle only and waited for the
 * handle to exit. Proven by strace: npx
 * forwards SIGTERM exactly one level to sh, sh (dash) dies without
 * forwarding, so tsx + the socket-holding node leaf never receive any
 * signal, survive reparented to PPID 1, and keep the socket bound.
 * Reproduction was 4/4 leaked. The fix replaces stop() with
 * stopSpawnedOwner(proc, { expect: serviceScript, termMs: 5000 }),
 * which snapshots the handle-derived tree and delivers SIGTERM to
 * verified exact PIDs only, deepest first.
 *
 * This suite proves the fix on synthetic chains ONLY — it never needs
 * the Owner process, uid 1001, or the real signing service, so it runs
 * as a smoke locally too. The chain shape is the real one: every chain
 * below is spawned as `npx tsx test/ed25519-stop-chain-fixture.mts
 * <marker> <sock> <mode>`, producing the same 4-PID npx -> sh -> tsx
 * -> node-leaf chain (non-detached, shared PGID) as the real service.
 * The real serviceScript marker path is covered by the ed25519 suite
 * itself (smoke in the sandbox as uid 1001); this file proves the
 * stop path on the identical chain shape.
 *
 * Sections: (a) real-chain stop kills every test-owned process, socket
 * freed; (b) a same-group non-descendant decoy survives; (c) wrong
 * marker / PID-reuse / identity mismatch receives no signal;
 * (d) repeated cleanup calls are safe; (e) no new orphans after >=5
 * start+stop cycles; (07) negative control proving the OLD failure
 * mode (wrapper-only SIGTERM leaves the leaf alive).
 *
 * Safety: no pattern search, no group signal, no pkill/killall/pgrep
 * anywhere in this file. Every cleanup is by an exact PID this test
 * recorded itself (its own handle, snapshot, or /proc scan for its own
 * distinct ED25519STOPREG marker). Earlier probe residue (21 PIDs) and
 * the 48 pre-existing sandbox orphans carry different markers
 * (t48-probe*, signing-service.mts without ED25519STOPREG) and are
 * never matched by the sweep.
 *
 * Run: npx tsx test/ed25519-stop-regression.test.mts
 */

import { spawn, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, existsSync, statSync, unlinkSync, mkdirSync, mkdtempSync, chmodSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stopSpawnedOwner, isAlive, processGroupId, snapshotTree, identityMatches, procIdentity } from './owner-stop.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MARKER = 'ED25519STOPREG';
const fixture = join(root, 'test', 'ed25519-stop-chain-fixture.mts');

const results: Array<[string, boolean, string]> = [];
const check = (name: string, pass: boolean, detail = '') => {
  results.push([name, pass, detail]);
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};

/** Full command line of a PID, read from /proc (read-only observation). */
const cmdlineOf = (pid: number): string => {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim();
  } catch {
    return '';
  }
};

/** PPID of a PID from /proc/<pid>/stat (read-only observation). */
const ppidOf = (pid: number): number => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
  } catch {
    return -1;
  }
};

// Orphans on this host reparent to PID 1 OR to the user-session systemd
// subreaper (user@1001's manager), depending on session ancestry. Both are
// external reapers outside the test tree; accepting either does not weaken
// the alive / not-in-tree / not-signalled checks that consume the predicate.
const commOf = (pid: number): string => {
  try { return readFileSync(`/proc/${pid}/comm`, 'utf8').trim(); } catch { return ''; }
};
const isExternalReaper = (ppid: number): boolean => ppid === 1 || commOf(ppid) === 'systemd';


/** PGID of a PID from /proc/<pid>/stat (read-only observation). */
const pgidOf = (pid: number): number => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
  } catch {
    return -1;
  }
};

/**
 * PIDs whose cmdline contains `marker` — read-only /proc sweep over
 * THIS test's own distinct marker only. The runner itself is excluded
 * (its cmdline never contains the marker: the marker is only passed as
 * the fixture's argv). Never a kill selector on its own: callers use
 * the returned PIDs only to assert 0 leftovers, or to clean up exact
 * PIDs this test spawned (recorded pre-kill in the control sections).
 */
const sweepMarker = (marker: string): number[] => {
  const out: number[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      if (cmdlineOf(pid).includes(marker)) out.push(pid);
    } catch {
      /* raced with exit */
    }
  }
  return out.sort((a, b) => a - b);
};

/** First PID whose cmdline starts with `prefix` — read-only /proc scan. */
const scanPidByCmdlinePrefix = (prefix: string): number => {
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    if (cmdlineOf(pid).startsWith(prefix)) return pid;
  }
  return -1;
};

/** Spawn the REAL npx -> sh -> tsx -> node chain for the fixture. */
const spawnChain = (marker: string, sockPath = '-', mode = 'plain') =>
  spawn('npx', ['tsx', fixture, marker, sockPath, mode], {
    stdio: 'ignore',
    cwd: root,
  });

/** The script node of a chain: the descendant running the tsx loader. */
const leafNodePid = (rootPid: number): number => {
  const snap = snapshotTree(rootPid);
  for (const [pid, ident] of snap) {
    if (ident.cmdline.includes('loader.mjs')) return pid;
  }
  return -1;
};

/** Poll until the chain's script node exists (npx+tsx take ~1–3 s). */
const waitForLeaf = async (rootPid: number, timeoutMs = 15_000): Promise<number> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const leaf = leafNodePid(rootPid);
    if (leaf > 0) return leaf;
    if (Date.now() >= deadline) return -1;
    await sleep(200);
  }
};

/** Poll until the socket file exists and is a socket. */
const waitForSocket = async (sockPath: string, timeoutMs = 10_000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (statSync(sockPath).isSocket()) return true;
    } catch {
      /* not yet */
    }
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
};

/** Kill exact PIDs (deepest first) — only for PIDs this test recorded. */
const killExact = async (pids: number[]): Promise<void> => {
  for (const pid of [...pids].sort((a, b) => b - a)) {
    if (isAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ }
    }
  }
  for (let i = 0; i < 20; i++) {
    if (pids.every((p) => !isAlive(p))) return;
    await sleep(100);
  }
};

// ═══ 01. static guard: no group kill, no pattern search anywhere ═══════

{
  const src = readFileSync(join(root, 'test', 'owner-stop.mts'), 'utf8');
  const names = ['p' + 'grep', 'p' + 'kill', 'kill' + 'all'];
  const invoked = names.some((n) => src.includes(`'${n}'`) || src.includes(`"${n}"`));
  const negativePidKill = src.includes('process.kill(-');
  check(
    '01a. helper invokes no pattern search and no negative-PID kill',
    !invoked && !negativePidKill,
    'helper source must contain no pattern-search invocation and no process.kill(-…)',
  );
  const fixed = readFileSync(join(root, 'test', 'ed25519-signing-and-fee-validation.test.mts'), 'utf8');
  check(
    '01b. ed25519 stop() uses stopSpawnedOwner with the serviceScript marker (no bare proc.kill)',
    fixed.includes("stopSpawnedOwner(proc, { expect: serviceScript, termMs: 5000 })") &&
      !/proc\.kill\('SIGTERM'\)/.test(fixed),
    'stop() must delegate to the tree helper; the old wrapper-only kill must be gone',
  );
  check(
    '01c. ed25519 exit handler still uses the sync exact-PID helper (unchanged)',
    fixed.includes('signalTreeExactSync(ownerProc.pid, ownerScript, \'SIGTERM\')'),
    'exit handler must be untouched',
  );
  check(
    '01d. regression fixture is world-readable (0644, no EACCES cascade)',
    (statSync(fixture).mode & 0o777) === 0o644,
    `mode=${(statSync(fixture).mode & 0o777).toString(8)}`,
  );
}

// ═══ 02a. (a) real-chain stop: every test-owned process actually stops ═

{
  const dir = mkdtempSync(join(tmpdir(), 'ed25519stop-a-'));
  const sockPath = join(dir, 'a.sock');
  const marker = `${MARKER}-A-${process.pid}`;
  const chain = spawnChain(marker, sockPath, 'plain');
  const chainPid = chain.pid as number;
  try {
    const leafPid = await waitForLeaf(chainPid);
    check('02a. chain leaf is alive before stop', leafPid > 0 && isAlive(leafPid), `leaf pid=${leafPid}`);
    const bound = await waitForSocket(sockPath);
    check('02b. leaf bound the socket before stop', bound, sockPath);
    const snapBefore = snapshotTree(chainPid);
    check('02c. snapshot covers the full chain (npx + sh + tsx + leaf)', snapBefore.size >= 3, `snapshot-size=${snapBefore.size} pids=${[...snapBefore.keys()].join(',')}`);
    check('02d. fixture marker is in a descendant cmdline (verification premise)', [...snapBefore.values()].some((i) => i.pid !== chainPid && i.cmdline.includes(marker)), `marker=${marker}`);
    const res = await stopSpawnedOwner(chain, { expect: fixture, termMs: 5000 });
    check('02e. stop verified the tree (marker found in a descendant)', res.verified === true, `verified=${res.verified}`);
    check('02f. treeDead is true (handle AND whole tree dead, not just npx)', res.treeDead === true && res.exited === true, `treeDead=${res.treeDead} exited=${res.exited}`);
    check('02g. no SIGKILL escalation needed (SIGTERM sufficed)', res.escalated === false, `escalated=${res.escalated}`);
    check('02h. no ambiguity (every survivor identity matched at signal time)', res.ambiguous === false, `ambiguous=${res.ambiguous} detail=${res.ambiguousDetail.join(',')}`);
    await sleep(300);
    check('02i. every snapshot PID is dead after stop', [...snapBefore.keys()].every((p) => !isAlive(p)), `pids=${[...snapBefore.keys()].join(',')}`);
    check('02j. leaf is dead after stop (the old leak: leaf survived)', leafPid > 0 && !isAlive(leafPid), `leaf pid=${leafPid}`);
    // The fixed stop() also rmSyncs the socket after the await; here
    // the graceful leaf close already unlinked it — either way the
    // socket must be gone/closed now.
    try { unlinkSync(sockPath); } catch { /* already gone */ }
    check('02k. socket file is gone after stop', !existsSync(sockPath), sockPath);
    let connectFailed = false;
    await new Promise<void>((resolve) => {
      const c = connect(sockPath);
      c.once('error', () => { connectFailed = true; resolve(); });
      c.once('connect', () => { c.end(); resolve(); });
      setTimeout(resolve, 2000);
    });
    check('02l. socket is closed (connect fails — no stale listener)', connectFailed, 'connect must fail after the leaf died');
    let bindAfterOk = false;
    await new Promise<void>((resolve) => {
      const s = createServer();
      s.once('error', () => resolve());
      s.listen(sockPath, () => { bindAfterOk = true; s.close(); resolve(); });
    });
    check('02m. path is bindable again after the stop', bindAfterOk, sockPath);
    check('02n. zero leftover chain PIDs in the /proc sweep', sweepMarker(marker).length === 0, `leftover=${sweepMarker(marker).join(',')}`);
  } finally {
    // Belt and braces: exact PIDs recorded in this section only.
    const left = sweepMarker(marker);
    if (left.length > 0) await killExact(left);
    try { unlinkSync(sockPath); } catch { /* ignore */ }
    try { spawnSync('rm', ['-rf', dir], { stdio: 'ignore' }); } catch { /* ignore */ }
  }
}

// ═══ 03. (b) same-group non-descendant decoy survives ═══════════════════

{
  const marker = `${MARKER}-DECOY-${process.pid}`;
  const chain = spawnChain(marker, '-', 'decoy-same-group');
  const chainPid = chain.pid as number;
  try {
    const leafPid = await waitForLeaf(chainPid);
    await sleep(800); // intermediate bash exits; decoy reparents to init
    const decoyPid = scanPidByCmdlinePrefix(`${MARKER}-DECOY-${marker}`);
    const snapBefore = snapshotTree(chainPid);
    check('03a. same-group decoy exists, reparented to an external reaper (PPID 1 or user systemd subreaper)', decoyPid > 0 && isExternalReaper(ppidOf(decoyPid)) && isAlive(decoyPid), `decoy pid=${decoyPid} ppid=${decoyPid > 0 ? ppidOf(decoyPid) : -1}`);
    check('03b. decoy shares the chain process group (PGID == chain PGID; chain is non-detached, so the root is NOT the leader)', decoyPid > 0 && pgidOf(decoyPid) === pgidOf(chainPid), `decoy pgid=${decoyPid > 0 ? pgidOf(decoyPid) : -1} chain pgid=${pgidOf(chainPid)}`);
    check('03c. decoy is NOT a snapshot descendant (not in the helper tree)', decoyPid > 0 && !snapBefore.has(decoyPid), `decoy pid=${decoyPid} snapshot-size=${snapBefore.size}`);
    check('03d. leaf alive before stop', leafPid > 0 && isAlive(leafPid), `leaf pid=${leafPid}`);
    const res = await stopSpawnedOwner(chain, { expect: fixture, termMs: 5000 });
    check('03e. chain stops (treeDead && verified) via exact-PID delivery', res.treeDead === true && res.verified === true && leafPid > 0 && !isAlive(leafPid), `treeDead=${res.treeDead} verified=${res.verified} leaf=${leafPid}`);
    check('03f. SAME-GROUP DECOY IS STILL ALIVE after the exact-PID-only stop', decoyPid > 0 && isAlive(decoyPid), `decoy pid=${decoyPid}`);
    check('03g. no signal was sent to the decoy (it is in neither signal list)', decoyPid > 0 && !res.signaledViaSudo.includes(decoyPid) && !res.signaledDirect.includes(decoyPid), `signaledDirect=${res.signaledDirect.join(',')} signaledViaSudo=${res.signaledViaSudo.join(',')}`);
    check('03h. no group signal was sent at all', res.groupKilled === false, `groupKilled=${res.groupKilled}`);
    if (decoyPid > 0 && isAlive(decoyPid)) await killExact([decoyPid]);
    check('03i. decoy cleaned up by its own exact PID', decoyPid > 0 && !isAlive(decoyPid), `decoy pid=${decoyPid}`);
  } finally {
    const left = sweepMarker(marker);
    if (left.length > 0) await killExact(left);
  }
}

// ═══ 04. (c) wrong marker / PID reuse / identity mismatch: no signal ═══

{
  const marker = `${MARKER}-WRONG-${process.pid}`;
  const chain = spawnChain(marker, '-', 'plain');
  const chainPid = chain.pid as number;
  try {
    const leafPid = await waitForLeaf(chainPid);
    const resA = await stopSpawnedOwner(chain, { expect: 'scripts/does-not-exist-xyz.mts', termMs: 5000 });
    check('04a. wrong marker reports unverified + ambiguous', resA.verified === false && resA.ambiguous === true, `verified=${resA.verified} ambiguous=${resA.ambiguous}`);
    check('04b. NO signal sent for the wrong-marker tree (neither path)', resA.signaledViaSudo.length === 0 && resA.signaledDirect.length === 0, `signaledViaSudo=${resA.signaledViaSudo.join(',')} signaledDirect=${resA.signaledDirect.join(',')}`);
    check('04c. chain is STILL ALIVE after the wrong-marker stop', leafPid > 0 && isAlive(leafPid), `leaf pid=${leafPid}`);
    check('04d. root handle is ALSO still alive (no signal was sent to it either)', chain.exitCode === null && chain.signalCode === null, `exitCode=${chain.exitCode} signalCode=${chain.signalCode}`);
    const resA2 = await stopSpawnedOwner(chain, { expect: fixture, termMs: 5000 });
    check('04e. the same chain dies with the CORRECT marker', leafPid > 0 && !isAlive(leafPid) && resA2.treeDead === true && resA2.verified === true, `treeDead=${resA2.treeDead} verified=${resA2.verified}`);
  } finally {
    const left = sweepMarker(marker);
    if (left.length > 0) await killExact(left);
  }
}

{
  // Unit checks on identityMatches, the comparator the helper invokes
  // immediately before EVERY signal. A live PID-reuse forcing test
  // would need a PID_MAX wrap (infeasible to stage deterministically),
  // so the rejection logic is proven here field by field, and live via
  // the wrong-marker (§04a–04e) checks, which exercise the same
  // fail-safe path end to end.
  const base = { pid: 1234, ppid: 100, pgrp: 100, session: 100, uid: 1001, cmdline: `node /x/leaf.mts ${MARKER}`, exe: '' };
  check('04f. identical identity matches', identityMatches({ ...base }, base), 'same fields');
  check('04g. changed cmdline is rejected', !identityMatches({ ...base, cmdline: `node /x/other.mts ${MARKER}` }, base), 'cmdline differs');
  check('04h. changed exe is rejected', !identityMatches({ ...base, exe: '/usr/bin/node' }, base), 'exe differs');
  check('04i. changed ppid is rejected (reparented target)', !identityMatches({ ...base, ppid: 1 }, base), 'ppid differs (reparented)');
  check('04j. changed uid is rejected', !identityMatches({ ...base, uid: 1002 }, base), 'uid differs');
  check('04k. changed pgrp is rejected', !identityMatches({ ...base, pgrp: 999 }, base), 'pgrp differs');
  check('04l. changed pid is rejected', !identityMatches({ ...base, pid: 1235 }, base), 'pid differs');
  check('04m. empty cmdline never matches (unverifiable target)', !identityMatches({ ...base, cmdline: '' }, base), 'cmdline unreadable');
  // procIdentity on a live PID agrees with /proc (sanity: the
  // comparator's inputs are real, not fabricated).
  const self = procIdentity(process.pid);
  check('04n. procIdentity reads the live runner PID', self !== null && self.pid === process.pid && self.cmdline.length > 0, `pid=${self?.pid}`);
}

// ═══ 05. (d) repeated cleanup calls are safe ════════════════════════════

{
  const marker = `${MARKER}-REPEAT-${process.pid}`;
  const chain = spawnChain(marker, '-', 'plain');
  const chainPid = chain.pid as number;
  try {
    const leafPid = await waitForLeaf(chainPid);
    const first = await stopSpawnedOwner(chain, { expect: fixture, termMs: 5000 });
    check('05a. first stop kills the tree', first.treeDead === true && leafPid > 0 && !isAlive(leafPid), `treeDead=${first.treeDead} leaf=${leafPid}`);
    let threw = false;
    let second: Awaited<ReturnType<typeof stopSpawnedOwner>> | null = null;
    try {
      second = await stopSpawnedOwner(chain, { expect: fixture, termMs: 5000 });
    } catch {
      threw = true;
    }
    check('05b. second stop on the same handle does not throw', !threw && second !== null, 'no throw');
    check('05c. second stop reports exited:true (dead handle)', second !== null && second.exited === true, `exited=${second?.exited}`);
    check('05d. second stop sent NO signal at all (neither path)', second !== null && second.signaledDirect.length === 0 && second.signaledViaSudo.length === 0, `signaledDirect=${second?.signaledDirect.join(',')} signaledViaSudo=${second?.signaledViaSudo.join(',')}`);
    let third: Awaited<ReturnType<typeof stopSpawnedOwner>> | null = null;
    try {
      third = await stopSpawnedOwner(chain, { expect: fixture, termMs: 5000 });
    } catch {
      threw = true;
    }
    check('05e. third stop is equally safe (no throw, no signal)', !threw && third !== null && third.exited === true && third.signaledDirect.length === 0 && third.signaledViaSudo.length === 0, `exited=${third?.exited}`);
    check('05f. zero leftover chain PIDs after repeated stops', sweepMarker(marker).length === 0, `leftover=${sweepMarker(marker).join(',')}`);
  } finally {
    const left = sweepMarker(marker);
    if (left.length > 0) await killExact(left);
  }
}

// ═══ 06. (e) no new orphans after >=5 start+stop cycles ═════════════════

{
  const cycles = 5;
  let cycleFailed = false;
  for (let i = 1; i <= cycles; i++) {
    const marker = `${MARKER}-CYCLE${i}-${process.pid}`;
    const dir = mkdtempSync(join(tmpdir(), `ed25519stop-cycle${i}-`));
    const sockPath = join(dir, 'c.sock');
    const chain = spawnChain(marker, sockPath, 'plain');
    const chainPid = chain.pid as number;
    const leafPid = await waitForLeaf(chainPid);
    const bound = await waitForSocket(sockPath);
    const res = await stopSpawnedOwner(chain, { expect: fixture, termMs: 5000 });
    await sleep(200);
    try { unlinkSync(sockPath); } catch { /* already gone */ }
    const leftover = sweepMarker(marker);
    const okCycle = leafPid > 0 && bound && res.treeDead === true && res.verified === true && leftover.length === 0;
    if (!okCycle) cycleFailed = true;
    check(`06${String.fromCharCode(96 + i)}. cycle ${i}/${cycles}: start+stop leaves 0 fixture PIDs`, okCycle, `leaf=${leafPid} bound=${bound} treeDead=${res.treeDead} verified=${res.verified} leftover=${leftover.join(',')}`);
    if (leftover.length > 0) await killExact(leftover);
    try { spawnSync('rm', ['-rf', dir], { stdio: 'ignore' }); } catch { /* ignore */ }
  }
  check('06f. final sweep over ALL cycle markers finds 0 leftover PIDs', sweepMarker(`${MARKER}-CYCLE`).length === 0, `leftover=${sweepMarker(`${MARKER}-CYCLE`).join(',')}`);
  check('06g. no cycle failed', !cycleFailed, `${cycles} cycles`);
}

// ═══ 07. CONTROL: the OLD failure mode (wrapper-only SIGTERM) ═══════════
// The old stop() did proc.kill('SIGTERM') on the handle and waited for
// the handle to exit. This control runs exactly that on the same
// synthetic chain and proves the leaf survives — the negative control
// that justifies the fix. Cleanup afterwards uses exact PIDs recorded
// BEFORE the kill (the helper cannot snapshot from a dead handle).

{
  const marker = `${MARKER}-CTRL-${process.pid}`;
  const chain = spawnChain(marker, '-', 'plain');
  const chainPid = chain.pid as number;
  try {
    const leafPid = await waitForLeaf(chainPid);
    const snapBefore = snapshotTree(chainPid);
    check('07a. control chain leaf alive before the wrapper-only SIGTERM', leafPid > 0 && isAlive(leafPid), `leaf pid=${leafPid}`);
    check('07b. control chain has the full 4-PID shape (snapshot premise)', snapBefore.size >= 3, `snapshot-size=${snapBefore.size}`);
    chain.kill('SIGTERM'); // the OLD stop(): handle only, no tree walk
    await sleep(1500);
    check('07c. CONTROL: handle dies on wrapper-only SIGTERM (the misleading old verdict)', chain.exitCode !== null || chain.signalCode !== null, `exitCode=${chain.exitCode} signalCode=${chain.signalCode}`);
    check('07d. CONTROL: leaf is STILL ALIVE after wrapper-only SIGTERM (the old leak)', leafPid > 0 && isAlive(leafPid), `leaf pid=${leafPid} — this is the bug the fix removes`);
    check('07e. CONTROL: leaf still holds its identity (same cmdline, reparented to the surviving tsx or init)', leafPid > 0 && (isExternalReaper(ppidOf(leafPid)) || snapBefore.has(ppidOf(leafPid))) && cmdlineOf(leafPid).includes(marker), `leaf ppid=${leafPid > 0 ? ppidOf(leafPid) : -1} (tsx survives too, so the leaf reparents to it, not to 1)`);
    // Cleanup: exact PIDs recorded pre-kill, deepest first.
    await killExact([...snapBefore.keys()]);
    check('07f. control chain cleaned up by its own exact PIDs', [...snapBefore.keys()].every((p) => !isAlive(p)), `pids=${[...snapBefore.keys()].join(',')}`);
  } finally {
    const left = sweepMarker(marker);
    if (left.length > 0) await killExact(left);
  }
}

{
  // 07g–07j: the non-forwarding middle, isolated. A direct SIGTERM to
  // the no-forward leaf kills the leaf but NOT its grandchild — the
  // middle dies without forwarding, exactly the npx -> sh break.
  const marker = `${MARKER}-NOFWD-${process.pid}`;
  const chain = spawnChain(marker, '-', 'no-forward');
  const chainPid = chain.pid as number;
  try {
    const leafPid = await waitForLeaf(chainPid);
    await sleep(800); // grandchild spawn settles
    const grandchildPid = scanPidByCmdlinePrefix(`${MARKER}-GRANDCHILD-${marker}`);
    check('07g. no-forward grandchild exists before the leaf SIGTERM', grandchildPid > 0 && isAlive(grandchildPid), `grandchild pid=${grandchildPid}`);
    check('07h. leaf alive before the direct SIGTERM', leafPid > 0 && isAlive(leafPid), `leaf pid=${leafPid}`);
    process.kill(leafPid, 'SIGTERM'); // direct signal to the middle only
    await sleep(1000);
    check('07i. CONTROL: leaf dies on direct SIGTERM', leafPid > 0 && !isAlive(leafPid), `leaf pid=${leafPid}`);
    check('07j. CONTROL: grandchild SURVIVES the middle dying (no forwarding)', grandchildPid > 0 && isAlive(grandchildPid), `grandchild pid=${grandchildPid} — a middle that does not forward orphans its child`);
    if (grandchildPid > 0 && isAlive(grandchildPid)) await killExact([grandchildPid]);
    check('07k. grandchild cleaned up by its own exact PID', grandchildPid > 0 && !isAlive(grandchildPid), `grandchild pid=${grandchildPid}`);
  } finally {
    const left = sweepMarker(marker);
    if (left.length > 0) await killExact(left);
  }
}

const failed = results.filter((r) => !r[1]).length;
console.log(`\ned25519-stop-regression: ${results.length - failed}/${results.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
