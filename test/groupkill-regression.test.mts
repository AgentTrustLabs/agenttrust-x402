/**
 * Group-kill regression.
 *
 * Proves the remediated stop patterns in the sibling suites never
 * signal a process group:
 *   (a) a non-descendant process in the SAME process group is not hit
 *       by the stop (§03 — reparented same-group decoy survives);
 *   (b) the remediated stop still terminates the intended process
 *       tree (§02 — async helper; §04 — sync helper);
 *   (c) wrong-marker / ambiguous identity yields no signal (§04);
 *   (d) no fixture processes leak after a normal run (§06 final sweep).
 *   (§05 is the CONTROL: a group signal DOES kill the same-group
 *   decoy, proving the decoy was in the group and vulnerable — the
 *   old behaviour. It is the only group signal in this file and it is
 *   deliberate; see the §05 header.)
 *
 * Fixtures are synthetic `sleep` chains only, with the distinct
 * marker prefix GKREG, so leak sweeps never confuse them with other
 * suites' fixture markers.
 *
 * Run standalone: npx tsx test/groupkill-regression.test.mts
 * Exit 0 when every check passes, 1 otherwise.
 */

import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  stopSpawnedOwner,
  isAlive,
  snapshotTree,
  procIdentity,
  processGroupId,
} from './owner-stop.mts';
import { signalTreeExactSync } from './exact-pid-stop.mts';

const results: Array<[string, boolean, string]> = [];
const check = (name: string, pass: boolean, detail = '') => {
  results.push([name, pass, detail]);
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const cmdlineOf = (pid: number): string => {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim();
  } catch {
    return '';
  }
};
const ppidOf = (pid: number): number => {
  const ident = procIdentity(pid);
  return ident === null ? -1 : ident.ppid;
};

// Orphans on this host reparent to PID 1 OR to the user-session systemd
// subreaper (user@1001's manager), depending on session ancestry. Both are
// external reapers outside the test tree; accepting either does not weaken
// the alive / not-in-tree / not-signalled checks that consume the predicate.
const commOf = (pid: number): string => {
  try { return readFileSync(`/proc/${pid}/comm`, 'utf8').trim(); } catch { return ''; }
};
const isExternalReaper = (ppid: number): boolean => ppid === 1 || commOf(ppid) === 'systemd';


/** PIDs whose cmdline contains the GKREG marker (excluding this process). */
const scanGkReg = (): number[] => {
  const out: number[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    if (cmdlineOf(pid).includes('GKREG')) out.push(pid);
  }
  return out;
};

/**
 * Spawn a synthetic chain. `decoy: true` backgrounds a decoy sleep
 * from an intermediate bash that exits at once, so the decoy
 * reparents to init (PPID 1) while KEEPING the chain's PGID: in the
 * group, but NOT in the helper's snapshot. `exec -a` gives the sleep
 * processes their marker argv[0] so the marker is in the cmdline.
 */
const spawnChain = (tag: string, decoy: boolean) => {
  const leaf = `GKREG-${tag}-LEAF`;
  const script = decoy
    ? `bash -c 'exec -a "GKREG-${tag}-DECOY" sleep 120 &' ; exec -a "${leaf}" sleep 120 & wait`
    : `exec -a "${leaf}" sleep 120 & wait`;
  const proc = spawn('bash', ['-c', script], { stdio: 'ignore', detached: true });
  return { proc, leaf, decoyMarker: `GKREG-${tag}-DECOY` };
};

/** Wait until a non-root snapshot descendant carries `marker`. */
const waitForLeaf = async (rootPid: number, marker: string, ms = 5_000): Promise<number> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const snap = snapshotTree(rootPid);
    for (const [pid, ident] of snap) {
      if (pid !== rootPid && ident.cmdline.includes(marker)) return pid;
    }
    if (Date.now() >= deadline) return -1;
    await sleep(100);
  }
};

/** Find a live PID by cmdline prefix (used for the reparented decoy). */
const scanPidByMarker = (marker: string): number => {
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    if (cmdlineOf(pid).startsWith(marker)) return pid;
  }
  return -1;
};

/**
 * Defensive exact-PID cleanup for a fixture PID: signal only when the
 * live cmdline still carries the GKREG marker (identity re-verified
 * immediately before the signal, never a group, never by name alone).
 */
const cleanupExact = (pid: number): void => {
  if (pid > 0 && isAlive(pid) && cmdlineOf(pid).includes('GKREG')) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already dead */
    }
  }
};

// ═══ §01. guard: no group-signal pattern in the remediated sites ═══

{
  const root = process.cwd();
  const remediated = [
    'test/prebroadcast.test.mts',
    'test/owner-storage-isolation.test.mts',
    'test/facilitator-sponsor-signer-wiring.test.mts',
    'test/separate-process-signing.test.mts',
    'test/sponsor-wallet-service-owner.test.mts',
    'test/ed25519-signing-and-fee-validation.test.mts',
    'scripts/verify-authz-owner.mts',
    'test/exact-pid-stop.mts',
  ];
  let clean = true;
  let detail = '';
  for (const f of remediated) {
    const src = readFileSync(join(root, f), 'utf8');
    if (src.includes('process.kill(-')) {
      clean = false;
      detail += `${f} `;
    }
  }
  check('01a. no process.kill(-…) in any remediated file or the sync helper', clean, detail || '8 files clean');
  const helperSrc = readFileSync(join(root, 'test/owner-stop.mts'), 'utf8');
  check('01b. shared helper still has no process.kill(-…)', !helperSrc.includes('process.kill(-'), 'owner-stop.mts v3');
  // 01c: the launcher-covered test must not import the async shared
  // helper — owner-stop.mts:421 has a latent strict error
  // (`process.getuid()` unguarded) that CI's typecheck:launcher
  // surfaces; the sync helper is self-contained for exactly this
  // reason (see test/exact-pid-stop.mts header). If that line is
  // ever guarded, this check may be dropped and the test re-unified
  // on stopSpawnedOwner.
  const sponsorSrc = readFileSync(join(root, 'test/sponsor-wallet-service-owner.test.mts'), 'utf8');
  check('01c. sponsor-wallet test does not import owner-stop.mts (typecheck:launcher constraint)', !sponsorSrc.includes("from './owner-stop.mts'"), 'uses the self-contained sync helper');
check('01d. reaper predicate accepts PID 1 (classic init reparenting)', isExternalReaper(1) === true, 'ppid=1 case');
check('01e. reaper predicate accepts the host subreaper found above the runner', (() => { let p = process.pid; for (let n = 0; n < 32; n++) { p = ppidOf(p); if (p <= 0) return false; if (p === 1 || commOf(p) === 'systemd') return isExternalReaper(p); } return false; })(), 'ancestry walk from runner pid');
check('01f. reaper predicate rejects in-tree/invalid parents (predicate not weakened)', isExternalReaper(process.pid) === false && isExternalReaper(0) === false && isExternalReaper(-1) === false, `runner pid=${process.pid}`);
}

// ═══ §02. (b) the remediated stop terminates the intended tree ═══

{
  const { proc, leaf } = spawnChain('B', false);
  const rootPid = proc.pid as number;
  const leafPid = await waitForLeaf(rootPid, leaf);
  check('02a. chain leaf alive before stop', leafPid > 0 && isAlive(leafPid), `leaf pid=${leafPid}`);
  const res = await stopSpawnedOwner(proc, { expect: leaf, termMs: 5_000 });
  check('02b. stop reports treeDead && verified', res.treeDead === true && res.verified === true, `treeDead=${res.treeDead} verified=${res.verified}`);
  check('02c. NO group signal was sent', res.groupKilled === false, `groupKilled=${res.groupKilled}`);
  check('02d. leaf is dead after the stop', leafPid > 0 && !isAlive(leafPid), `leaf pid=${leafPid}`);
  check('02e. handle exited', proc.exitCode !== null || proc.signalCode !== null, `exitCode=${proc.exitCode} signalCode=${proc.signalCode}`);
  check('02f. leaf was signalled by exact PID', leafPid > 0 && (res.signaledDirect.includes(leafPid) || res.signaledViaSudo.includes(leafPid)), `signaledDirect=${res.signaledDirect.join(',')} signaledViaSudo=${res.signaledViaSudo.join(',')}`);
  await sleep(300);
  check('02g. no GKREG process remains from §02', scanGkReg().length === 0, `remaining=${scanGkReg().join(',')}`);
}

// ═══ §03. (a) a non-descendant in the SAME process group is not hit ═══

{
  const { proc, leaf, decoyMarker } = spawnChain('A', true);
  const rootPid = proc.pid as number;
  const leafPid = await waitForLeaf(rootPid, leaf);
  await sleep(800); // intermediate bash exits; decoy reparents to init
  const snapBefore = snapshotTree(rootPid);
  const decoyPid = scanPidByMarker(decoyMarker);
  check('03a. same-group decoy exists, reparented to an external reaper (PPID 1 or user systemd subreaper)', decoyPid > 0 && isExternalReaper(ppidOf(decoyPid)) && isAlive(decoyPid), `decoy pid=${decoyPid} ppid=${decoyPid > 0 ? ppidOf(decoyPid) : -1}`);
  check('03b. decoy shares the chain process group (PGID == chain PID)', decoyPid > 0 && processGroupId(decoyPid) === rootPid, `decoy pgid=${decoyPid > 0 ? processGroupId(decoyPid) : -1} chain pgid=${rootPid}`);
  check('03c. decoy is NOT a snapshot descendant', decoyPid > 0 && !snapBefore.has(decoyPid), `decoy pid=${decoyPid} snapshot-size=${snapBefore.size}`);
  check('03d. leaf alive before stop', leafPid > 0 && isAlive(leafPid), `leaf pid=${leafPid}`);
  const res = await stopSpawnedOwner(proc, { expect: leaf, termMs: 5_000 });
  check('03e. chain stops (treeDead && verified) via exact-PID delivery', res.treeDead === true && res.verified === true && leafPid > 0 && !isAlive(leafPid), `treeDead=${res.treeDead} verified=${res.verified} leaf=${leafPid}`);
  check('03f. SAME-GROUP DECOY IS STILL ALIVE after the exact-PID-only stop', decoyPid > 0 && isAlive(decoyPid), `decoy pid=${decoyPid}`);
  check('03g. no signal was sent to the decoy (it is in neither signal list)', decoyPid > 0 && !res.signaledViaSudo.includes(decoyPid) && !res.signaledDirect.includes(decoyPid), `signaledViaSudo=${res.signaledViaSudo.join(',')} signaledDirect=${res.signaledDirect.join(',')}`);
  check('03h. no group signal was sent at all', res.groupKilled === false, `groupKilled=${res.groupKilled}`);
  cleanupExact(decoyPid);
  await sleep(300);
  check('03i. decoy cleaned up by its own exact PID', decoyPid <= 0 || !isAlive(decoyPid), `decoy pid=${decoyPid}`);
}

// ═══ §04. (c) wrong-marker / ambiguous identity yields no signal ═══

{
  // 04a–04d: async helper, wrong marker first.
  const { proc, leaf } = spawnChain('C', false);
  const rootPid = proc.pid as number;
  const leafPid = await waitForLeaf(rootPid, leaf);
  check('04a. chain leaf alive before wrong-marker stop', leafPid > 0 && isAlive(leafPid), `leaf pid=${leafPid}`);
  const wrong = await stopSpawnedOwner(proc, { expect: 'GKREG-NO-SUCH-MARKER', termMs: 2_000 });
  check('04b. wrong-marker stop is unverified and sends no signal', wrong.verified === false && wrong.signaledViaSudo.length === 0 && wrong.signaledDirect.length === 0, `verified=${wrong.verified} signaledViaSudo=${wrong.signaledViaSudo.join(',')} signaledDirect=${wrong.signaledDirect.join(',')}`);
  check('04c. chain is STILL ALIVE after the wrong-marker stop', leafPid > 0 && isAlive(leafPid) && (proc.exitCode === null && proc.signalCode === null), `leaf pid=${leafPid}`);
  const right = await stopSpawnedOwner(proc, { expect: leaf, termMs: 5_000 });
  check('04d. the same chain then stops with the correct marker', right.treeDead === true && right.verified === true && leafPid > 0 && !isAlive(leafPid), `treeDead=${right.treeDead} verified=${right.verified} leaf=${leafPid}`);
}
{
  // 04e–04h: sync helper, wrong marker first, then the real stop.
  const { proc, leaf } = spawnChain('S', false);
  const rootPid = proc.pid as number;
  const leafPid = await waitForLeaf(rootPid, leaf);
  check('04e. chain leaf alive before wrong-marker sync stop', leafPid > 0 && isAlive(leafPid), `leaf pid=${leafPid}`);
  const wrong = signalTreeExactSync(rootPid, 'GKREG-NO-SUCH-MARKER', 'SIGTERM');
  check('04f. wrong-marker sync stop is unverified and sends no signal', wrong.verified === false && wrong.signaledViaSudo.length === 0 && wrong.signaledDirect.length === 0, `verified=${wrong.verified} signaledDirect=${wrong.signaledDirect.join(',')}`);
  check('04g. chain is STILL ALIVE after the wrong-marker sync stop', leafPid > 0 && isAlive(leafPid), `leaf pid=${leafPid}`);
  const snapBefore = snapshotTree(rootPid);
  const right = signalTreeExactSync(rootPid, leaf, 'SIGTERM');
  await sleep(800);
  check('04h. sync helper stops the tree with the correct marker', right.verified === true && right.signaledDirect.includes(leafPid) && leafPid > 0 && !isAlive(leafPid), `verified=${right.verified} signaledDirect=${right.signaledDirect.join(',')} leaf=${leafPid}`);
  check('04i. every PID the sync helper signalled was a snapshot member', right.signaledDirect.length > 0 && right.signaledDirect.every((p) => snapBefore.has(p)), `signaledDirect=${right.signaledDirect.join(',')} snapshot=${[...snapBefore.keys()].join(',')}`);
  if (isAlive(rootPid) || isAlive(leafPid)) {
    // Defensive: the chain should already be dead; never leave it behind.
    cleanupExact(leafPid);
    cleanupExact(rootPid);
    await sleep(300);
  }
  check('04j. no GKREG process remains from §04', scanGkReg().length === 0, `remaining=${scanGkReg().join(',')}`);
}

// ═══ §05. CONTROL: a group signal DOES kill the same-group decoy ═══
// Deliberate — the only group signal in this file. It proves the §03
// decoy was really in the group and really vulnerable to group
// signalling (the old behaviour the remediation removes). It runs on
// a fixture chain this file spawned itself, never on any other process.

{
  const { proc, leaf, decoyMarker } = spawnChain('X', true);
  const rootPid = proc.pid as number;
  const leafPid = await waitForLeaf(rootPid, leaf);
  await sleep(800);
  const decoyPid = scanPidByMarker(decoyMarker);
  check('05a. CONTROL decoy alive before the group signal', decoyPid > 0 && isAlive(decoyPid), `decoy pid=${decoyPid}`);
  check('05b. CONTROL decoy shares the chain process group', decoyPid > 0 && processGroupId(decoyPid) === rootPid, `decoy pgid=${decoyPid > 0 ? processGroupId(decoyPid) : -1} chain pgid=${rootPid}`);
  try {
    process.kill(-rootPid, 'SIGTERM');
  } catch {
    /* chain dies either way */
  }
  await sleep(1200);
  check('05c. CONTROL: the group signal KILLS the same-group decoy (old behaviour)', decoyPid > 0 && !isAlive(decoyPid), `decoy pid=${decoyPid}`);
  check('05d. CONTROL: the group signal kills the leaf too', leafPid > 0 && !isAlive(leafPid), `leaf pid=${leafPid}`);
  cleanupExact(decoyPid);
  cleanupExact(leafPid);
  await sleep(300);
  check('05e. no GKREG process remains from §05', scanGkReg().length === 0, `remaining=${scanGkReg().join(',')}`);
}

// ═══ §06. (d) no fixture processes leak after a normal run ═══

{
  const remaining = scanGkReg();
  check('06a. no GKREG fixture process is alive at the end of the run', remaining.length === 0, `remaining=${remaining.join(',')}`);
  // A second sweep after a short settle, excluding this process itself
  // (scanGkReg already excludes it) — catches slow exits.
  await sleep(500);
  const remaining2 = scanGkReg();
  check('06b. re-sweep after settle still finds no GKREG process', remaining2.length === 0, `remaining=${remaining2.join(',')}`);
}

// ═══ runner ═══

{
  const passed = results.filter(([, ok]) => ok).length;
  const failed = results.length - passed;
  console.log(`\ngroupkill-regression: ${passed}/${results.length} passed, ${failed} failed`);
  if (failed > 0) {
    for (const [name, ok, detail] of results) {
      if (!ok) console.log(`FAILED: ${name} — ${detail}`);
    }
  }
  process.exit(failed ? 1 : 0);
}
