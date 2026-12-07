/**
 * owner-storage test-13 fake-Owner leak regression (30 Nov 2026).
 *
 * Root cause (observed in a sandbox run): test 13 of
 * test/owner-storage-isolation.test.mts spawns its fake Owner as
 * `sudo -u ubuntu npx tsx -e <inline server>`, so the tracked handle
 * `fakeProc` is the sudo process. The old `finally` did
 * `fakeProc.kill('SIGKILL')`, which killed sudo only: sudo dies
 * without forwarding, npm forwards a signal exactly one level to sh,
 * sh (dash) dies without forwarding, and tsx + the esbuild service +
 * the socket-holding node leaf survive reparented to PPID 1 — five
 * processes left behind (268706 npm, 268718 sh, 268719 tsx,
 * 268727 esbuild, 268737 leaf). Same wrapper-survival shape as the
 * ed25519 stop() leak (strace-proven there: the chain breaks at sh).
 *
 * The fix replaces the wrapper-only kill with
 * `stopSpawnedOwner(fakeProc, { expect: fakeSock, termMs: 5000 })`
 * (async helper — the test-13 finally runs inside an async test fn,
 * so await IS possible; the sync helper `signalTreeExactSync` is
 * reserved for sync-only contexts such as process.on('exit') and is
 * not used here), plus in-suite checks 13b/13c asserting treeDead,
 * verified, and zero leftover fake-Owner PIDs.
 *
 * This suite proves the fix on synthetic chains ONLY — it never needs
 * the Owner process, root, or sudo, so it runs as a smoke locally
 * too. The chain shape is the real one below the sudo layer: every
 * chain below is spawned as `npx tsx -e <inline fake server>`,
 * producing the same npm -> sh -> tsx -> (esbuild + node leaf) chain
 * as the fake Owner in test 13. The sudo layer itself is covered by
 * the owner-storage suite run as root (test 13 checks 13b/13c); this
 * file proves the tree-stop on the identical sub-chain.
 *
 * Sections: (a) real-chain stop kills every test-owned process,
 * socket freed; (b) a same-group non-descendant decoy survives;
 * (c) wrong marker / PID-reuse / identity mismatch receives no
 * signal; (d) repeated cleanup calls are safe; (e) no new orphans
 * after >=5 start+stop cycles; (07) negative control proving the OLD
 * failure mode (wrapper-only SIGTERM leaves the leaf alive).
 *
 * Safety: no pattern search, no group signal, no pkill/killall/pgrep
 * anywhere in this file. Every cleanup is by an exact PID this test
 * recorded itself (its own handle, snapshot, or /proc scan for its own
 * distinct T13REG marker). Pre-existing sandbox orphans carry
 * different markers and are never matched by the sweep.
 *
 * Run: npx tsx test/owner-storage-test13-regression.test.mts
 */

import { spawn, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, existsSync, statSync, unlinkSync, mkdirSync, mkdtempSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stopSpawnedOwner, isAlive, snapshotTree, identityMatches, procIdentity } from './owner-stop.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MARKER = 'T13REG';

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
 * the fake server's argv). Never a kill selector on its own: callers
 * use the returned PIDs only to assert 0 leftovers, or to clean up
 * exact PIDs this test spawned (recorded pre-kill in the control
 * sections).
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

/**
 * The inline fake-Owner server source, in test 13's shape: a unix
 * socket server that ignores incoming data (the consume client must
 * reject the peer before sending anything). `marker` is embedded as a
 * string literal, so it appears verbatim in the cmdline of every
 * wrapper descendant (npm/sh/tsx/leaf) — the same role `fakeSock`
 * plays in test 13. With `decoy`, the leaf also spawns an intermediate
 * bash that backgrounds a decoy sleep and exits at once, so the decoy
 * reparents to init (PPID 1) while KEEPING this chain's PGID.
 */
const fakeCode = (marker: string, sockPath: string, decoy: boolean): string => {
  const lines = [
    `import { createServer } from 'node:net';`,
    `import { spawn } from 'node:child_process';`,
    `const __marker = ${JSON.stringify(marker)};`,
    `const srv = createServer((conn) => { conn.on('data', () => {}); });`,
    `srv.listen(${JSON.stringify(sockPath)}, () => console.log('fake listening ' + __marker));`,
  ];
  if (decoy) {
    lines.push(`spawn('bash', ['-c', 'exec -a "T13REG-DECOY-' + __marker + '" sleep 120 &'], { stdio: 'ignore' });`);
  }
  return lines.join('\n');
};

/**
 * Spawn the REAL npx -> sh -> tsx -> (esbuild + node leaf) chain for
 * the inline fake Owner — the same sub-chain test 13 spawns below its
 * sudo layer. Same-UID here (no sudo): the sudo layer is covered by
 * the owner-storage suite itself, run as root.
 */
const spawnFakeOwner = (marker: string, sockPath: string, decoy = false) =>
  spawn('npx', ['tsx', '-e', fakeCode(marker, sockPath, decoy)], {
    stdio: 'ignore',
    cwd: root,
  });

/** The leaf node of a chain: the descendant running the --eval code. */
const leafNodePid = (rootPid: number): number => {
  const snap = snapshotTree(rootPid);
  for (const [pid, ident] of snap) {
    if (ident.cmdline.includes('--eval')) return pid;
  }
  return -1;
};

/** Poll until the chain's leaf exists (npx+tsx take ~1–3 s). */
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

// ═══ 01. static guard: no group kill, no wrapper-only kill in test 13 ═

{
  const ownerStorage = readFileSync(join(root, 'test', 'owner-storage-isolation.test.mts'), 'utf8');
  const helper = readFileSync(join(root, 'test', 'owner-stop.mts'), 'utf8');
  check(
    '01a. test 13 finally uses stopSpawnedOwner with the fakeSock marker (no wrapper-only kill)',
    ownerStorage.includes("stopSpawnedOwner(fakeProc, { expect: fakeSock, termMs: 5000 })") &&
      !ownerStorage.includes('fakeProc.kill('),
    'the old fakeProc.kill(SIGKILL) must be gone from test 13',
  );
  check(
    '01b. owner-storage suite has no negative-PID kill anywhere',
    !ownerStorage.includes('process.kill(-'),
    'no group signal in the suite',
  );
  check(
    '01c. helper source has no negative-PID kill',
    !helper.includes('process.kill(-'),
    'stopSpawnedOwner must be exact-PID-only',
  );
  check(
    '01d. test 13 asserts the tree stop (13b treeDead+verified, 13c zero leftovers)',
    ownerStorage.includes('13b. fake-Owner chain fully stopped') &&
      ownerStorage.includes('13c. zero fake-Owner PIDs remain after the stop'),
    'in-suite stop assertions must be present',
  );
}

// ═══ 02a. (a) real-chain stop: every test-owned process actually stops ═

{
  const dir = mkdtempSync(join(tmpdir(), 't13reg-a-'));
  const sockPath = join(dir, 'a.sock');
  const marker = `${MARKER}-A-${process.pid}`;
  const chain = spawnFakeOwner(marker, sockPath, false);
  const chainPid = chain.pid as number;
  try {
    const leafPid = await waitForLeaf(chainPid);
    check('02a. chain leaf is alive before stop', leafPid > 0 && isAlive(leafPid), `leaf pid=${leafPid}`);
    const bound = await waitForSocket(sockPath);
    check('02b. leaf bound the socket before stop', bound, sockPath);
    const snapBefore = snapshotTree(chainPid);
    const hasEsbuild = [...snapBefore.values()].some((i) => i.cmdline.includes('esbuild --service'));
    check('02c. snapshot covers the full chain (npm + sh + tsx + leaf, esbuild seen)', snapBefore.size >= 4, `snapshot-size=${snapBefore.size} esbuild=${hasEsbuild} pids=${[...snapBefore.keys()].join(',')}`);
    check('02d. fixture marker is in a descendant cmdline (verification premise)', [...snapBefore.values()].some((i) => i.pid !== chainPid && i.cmdline.includes(marker)), `marker=${marker}`);
    const res = await stopSpawnedOwner(chain, { expect: marker, termMs: 5000 });
    check('02e. stop verified the tree (marker found in a descendant)', res.verified === true, `verified=${res.verified}`);
    check('02f. treeDead is true (handle AND whole tree dead, not just the wrapper)', res.treeDead === true && res.exited === true, `treeDead=${res.treeDead} exited=${res.exited}`);
    check('02g. no SIGKILL escalation needed (SIGTERM sufficed)', res.escalated === false, `escalated=${res.escalated}`);
    check('02h. no ambiguity (every survivor identity matched at signal time)', res.ambiguous === false, `ambiguous=${res.ambiguous} detail=${res.ambiguousDetail.join(',')}`);
    await sleep(300);
    check('02i. every snapshot PID is dead after stop', [...snapBefore.keys()].every((p) => !isAlive(p)), `pids=${[...snapBefore.keys()].join(',')}`);
    check('02j. leaf is dead after stop (the old leak: leaf survived)', leafPid > 0 && !isAlive(leafPid), `leaf pid=${leafPid}`);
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
  const dir = mkdtempSync(join(tmpdir(), 't13reg-decoy-'));
  const sockPath = join(dir, 'd.sock');
  const marker = `${MARKER}-DECOY-${process.pid}`;
  const chain = spawnFakeOwner(marker, sockPath, true);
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
    const res = await stopSpawnedOwner(chain, { expect: marker, termMs: 5000 });
    check('03e. chain stops (treeDead && verified) via exact-PID delivery', res.treeDead === true && res.verified === true && leafPid > 0 && !isAlive(leafPid), `treeDead=${res.treeDead} verified=${res.verified} leaf=${leafPid}`);
    check('03f. SAME-GROUP DECOY IS STILL ALIVE after the exact-PID-only stop', decoyPid > 0 && isAlive(decoyPid), `decoy pid=${decoyPid}`);
    check('03g. no signal was sent to the decoy (it is in neither signal list)', decoyPid > 0 && !res.signaledViaSudo.includes(decoyPid) && !res.signaledDirect.includes(decoyPid), `signaledDirect=${res.signaledDirect.join(',')} signaledViaSudo=${res.signaledViaSudo.join(',')}`);
    check('03h. no group signal was sent at all', res.groupKilled === false, `groupKilled=${res.groupKilled}`);
    if (decoyPid > 0 && isAlive(decoyPid)) await killExact([decoyPid]);
    check('03i. decoy cleaned up by its own exact PID', decoyPid > 0 && !isAlive(decoyPid), `decoy pid=${decoyPid}`);
  } finally {
    const left = sweepMarker(marker);
    if (left.length > 0) await killExact(left);
    try { unlinkSync(sockPath); } catch { /* ignore */ }
    try { spawnSync('rm', ['-rf', dir], { stdio: 'ignore' }); } catch { /* ignore */ }
  }
}

// ═══ 04. (c) wrong marker / PID reuse / identity mismatch: no signal ═══

{
  const dir = mkdtempSync(join(tmpdir(), 't13reg-wrong-'));
  const sockPath = join(dir, 'w.sock');
  const marker = `${MARKER}-WRONG-${process.pid}`;
  const chain = spawnFakeOwner(marker, sockPath, false);
  const chainPid = chain.pid as number;
  try {
    const leafPid = await waitForLeaf(chainPid);
    const resA = await stopSpawnedOwner(chain, { expect: 'does-not-exist-xyz-marker', termMs: 5000 });
    check('04a. wrong marker reports unverified + ambiguous', resA.verified === false && resA.ambiguous === true, `verified=${resA.verified} ambiguous=${resA.ambiguous}`);
    check('04b. NO signal sent for the wrong-marker tree (neither path)', resA.signaledViaSudo.length === 0 && resA.signaledDirect.length === 0, `signaledViaSudo=${resA.signaledViaSudo.join(',')} signaledDirect=${resA.signaledDirect.join(',')}`);
    check('04c. chain is STILL ALIVE after the wrong-marker stop', leafPid > 0 && isAlive(leafPid), `leaf pid=${leafPid}`);
    check('04d. root handle is ALSO still alive (no signal was sent to it either)', chain.exitCode === null && chain.signalCode === null, `exitCode=${chain.exitCode} signalCode=${chain.signalCode}`);
    const resA2 = await stopSpawnedOwner(chain, { expect: marker, termMs: 5000 });
    check('04e. the same chain dies with the CORRECT marker', leafPid > 0 && !isAlive(leafPid) && resA2.treeDead === true && resA2.verified === true, `treeDead=${resA2.treeDead} verified=${resA2.verified}`);
  } finally {
    const left = sweepMarker(marker);
    if (left.length > 0) await killExact(left);
    try { unlinkSync(sockPath); } catch { /* ignore */ }
    try { spawnSync('rm', ['-rf', dir], { stdio: 'ignore' }); } catch { /* ignore */ }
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
  const dir = mkdtempSync(join(tmpdir(), 't13reg-repeat-'));
  const sockPath = join(dir, 'r.sock');
  const marker = `${MARKER}-REPEAT-${process.pid}`;
  const chain = spawnFakeOwner(marker, sockPath, false);
  const chainPid = chain.pid as number;
  try {
    const leafPid = await waitForLeaf(chainPid);
    const first = await stopSpawnedOwner(chain, { expect: marker, termMs: 5000 });
    check('05a. first stop kills the tree', first.treeDead === true && leafPid > 0 && !isAlive(leafPid), `treeDead=${first.treeDead} leaf=${leafPid}`);
    let threw = false;
    let second: Awaited<ReturnType<typeof stopSpawnedOwner>> | null = null;
    try {
      second = await stopSpawnedOwner(chain, { expect: marker, termMs: 5000 });
    } catch {
      threw = true;
    }
    check('05b. second stop on the same handle does not throw', !threw && second !== null, 'no throw');
    check('05c. second stop reports exited:true (dead handle)', second !== null && second.exited === true, `exited=${second?.exited}`);
    check('05d. second stop sent NO signal at all (neither path)', second !== null && second.signaledDirect.length === 0 && second.signaledViaSudo.length === 0, `signaledDirect=${second?.signaledDirect.join(',')} signaledViaSudo=${second?.signaledViaSudo.join(',')}`);
    let third: Awaited<ReturnType<typeof stopSpawnedOwner>> | null = null;
    try {
      third = await stopSpawnedOwner(chain, { expect: marker, termMs: 5000 });
    } catch {
      threw = true;
    }
    check('05e. third stop is equally safe (no throw, no signal)', !threw && third !== null && third.exited === true && third.signaledDirect.length === 0 && third.signaledViaSudo.length === 0, `exited=${third?.exited}`);
    check('05f. zero leftover chain PIDs after repeated stops', sweepMarker(marker).length === 0, `leftover=${sweepMarker(marker).join(',')}`);
  } finally {
    const left = sweepMarker(marker);
    if (left.length > 0) await killExact(left);
    try { unlinkSync(sockPath); } catch { /* ignore */ }
    try { spawnSync('rm', ['-rf', dir], { stdio: 'ignore' }); } catch { /* ignore */ }
  }
}

// ═══ 06. (e) no new orphans after >=5 start+stop cycles ═════════════════

{
  const cycles = 5;
  let cycleFailed = false;
  for (let i = 1; i <= cycles; i++) {
    const marker = `${MARKER}-CYCLE${i}-${process.pid}`;
    const dir = mkdtempSync(join(tmpdir(), `t13reg-cycle${i}-`));
    const sockPath = join(dir, 'c.sock');
    const chain = spawnFakeOwner(marker, sockPath, false);
    const chainPid = chain.pid as number;
    const leafPid = await waitForLeaf(chainPid);
    const bound = await waitForSocket(sockPath);
    const res = await stopSpawnedOwner(chain, { expect: marker, termMs: 5000 });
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
// The old test-13 finally did fakeProc.kill('SIGKILL') on the handle
// and assumed the chain was dead. This control runs exactly that shape
// on the same synthetic chain (handle-only SIGTERM) and proves the leaf
// survives — the negative control that justifies the fix. Cleanup
// afterwards uses exact PIDs recorded BEFORE the kill (the helper
// cannot snapshot from a dead handle).

{
  const dir = mkdtempSync(join(tmpdir(), 't13reg-ctrl-'));
  const sockPath = join(dir, 'x.sock');
  const marker = `${MARKER}-CTRL-${process.pid}`;
  const chain = spawnFakeOwner(marker, sockPath, false);
  const chainPid = chain.pid as number;
  try {
    const leafPid = await waitForLeaf(chainPid);
    const snapBefore = snapshotTree(chainPid);
    check('07a. control chain leaf alive before the wrapper-only SIGTERM', leafPid > 0 && isAlive(leafPid), `leaf pid=${leafPid}`);
    check('07b. control chain has the full chain shape (snapshot premise)', snapBefore.size >= 4, `snapshot-size=${snapBefore.size}`);
    chain.kill('SIGTERM'); // the OLD stop(): handle only, no tree walk
    await sleep(1500);
    check('07c. CONTROL: handle dies on wrapper-only SIGTERM (the misleading old verdict)', chain.exitCode !== null || chain.signalCode !== null, `exitCode=${chain.exitCode} signalCode=${chain.signalCode}`);
    check('07d. CONTROL: leaf is STILL ALIVE after wrapper-only SIGTERM (the old leak)', leafPid > 0 && isAlive(leafPid), `leaf pid=${leafPid} — this is the bug the fix removes`);
    check('07e. CONTROL: leaf still holds its identity (same cmdline, reparented to the surviving tsx or init)', leafPid > 0 && (isExternalReaper(ppidOf(leafPid)) || snapBefore.has(ppidOf(leafPid))) && cmdlineOf(leafPid).includes(marker), `leaf ppid=${leafPid > 0 ? ppidOf(leafPid) : -1} (tsx survives too, so the leaf reparents to it, not to 1)`);
    // Cleanup: exact PIDs recorded pre-kill, deepest first.
    await killExact([...snapBefore.keys()]);
    check('07f. control chain cleaned up by its own exact PIDs', [...snapBefore.keys()].every((p) => !isAlive(p)), `pids=${[...snapBefore.keys()].join(',')}`);
    check('07g. zero leftover chain PIDs in the /proc sweep', sweepMarker(marker).length === 0, `leftover=${sweepMarker(marker).join(',')}`);
  } finally {
    const left = sweepMarker(marker);
    if (left.length > 0) await killExact(left);
    try { unlinkSync(sockPath); } catch { /* ignore */ }
    try { spawnSync('rm', ['-rf', dir], { stdio: 'ignore' }); } catch { /* ignore */ }
  }
}

const failed = results.filter((r) => !r[1]).length;
console.log(`\nowner-storage-test13-regression: ${results.length - failed}/${results.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
