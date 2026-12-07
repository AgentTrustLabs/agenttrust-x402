/**
 * owner-storage timeout & startup cleanup regression (30 Nov 2026).
 *
 * Residual issue from the test-13 fix: the watchdog `run()` and the
 * three startup probes in test/owner-storage-isolation.test.mts still
 * killed only the tracked wrapper on timeout. A timed-out chain is
 * `npx -> sh -> tsx -> (esbuild + node leaf)` (plus a sudo layer for
 * run() calls with `as`): killing the wrapper alone leaves all five
 * descendants alive reparented to PPID 1 — proven live in the sandbox
 * probe (5 survivors per chain, both the sudo shape and the direct
 * npx shape). The fix replaces every timeout kill with
 * `stopSpawnedOwner` (async helper — every path here can await: the
 * watchdog runs inside a Promise executor whose timeout callback
 * awaits before resolving, the probes run inside async test fns, and
 * startOwner is an async fn; the sync helper `signalTreeExactSync`
 * is reserved for sync-only contexts such as process.on('exit') and
 * is NOT needed on any of these paths), plus a post-exit /proc sweep
 * over each probe's own unique dir marker, asserted by new checks
 * 10g and 14c in the suite itself.
 *
 * This suite proves the fix on synthetic chains ONLY — it never needs
 * the Owner process, root, or sudo, so it runs as a smoke locally
 * too. Sections: (01) static guard pinning the real file's text;
 * (02) watchdog timeout cleans wrapper AND descendants (plus the
 * non-timeout path still returns the real exit code); (03) startup
 * failure at EACH probe shape cleans the processes already created
 * (startScratch, 10d, 14b, plus the startOwner not-ready shape and
 * the natural-exit premise); (04) same-group non-descendant decoy
 * survives; (05) wrong marker yields zero signals; (06) repeated
 * cleanup is safe; (07) no new orphans after >=5 cycles; (08)
 * negative control proving the OLD failure mode; (09) the marker
 * premise run() relies on (the .mts script path is in descendant
 * cmdlines, so run() can derive `expect` from its args).
 *
 * Why §02 uses a replica: the real run() cannot be imported —
 * importing test/owner-storage-isolation.test.mts EXECUTES the whole
 * suite (top-level await startOwner, needs root). §01 therefore pins
 * the real file's text (the fixed timeout call must be present, the
 * old timeout pattern must be gone), §02 runs a line-faithful replica
 * of the fixed run() on the identical chain shape, and the sandbox
 * exact-code probe (evidence, not this suite) runs run() verbatim,
 * extracted from the fixed file, against a hanging sudo chain.
 *
 * Safety: no pattern search, no group signal, no pkill/killall/pgrep
 * anywhere in this file. Every cleanup is by an exact PID this test
 * recorded itself (its own handle, snapshot, or /proc scan for its own
 * distinct TOUTREG marker). Pre-existing sandbox orphans carry
 * different markers and are never matched by the sweep.
 *
 * Run: npx tsx test/owner-storage-timeout-regression.test.mts
 */

import { spawn, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, existsSync, statSync, unlinkSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stopSpawnedOwner, isAlive, snapshotTree } from './owner-stop.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MARKER = 'TOUTREG';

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
 * THIS test's own distinct marker only. Never a kill selector on its
 * own: callers use the returned PIDs only to assert 0 leftovers, or
 * to clean up exact PIDs this test spawned (recorded pre-kill in the
 * control sections).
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
 * Inline hanging server source, in test 13's shape: a unix socket
 * server that ignores incoming data and never exits. `marker` is
 * embedded as a string literal, so it appears verbatim in the
 * cmdline of every wrapper descendant — the same role the socket
 * path plays in test 13. With `decoy`, the leaf also spawns an
 * intermediate bash that backgrounds a decoy sleep and exits at
 * once, so the decoy reparents to init (PPID 1) while KEEPING this
 * chain's PGID.
 */
const hangCode = (marker: string, sockPath: string, decoy: boolean): string => {
  const lines = [
    `import { createServer } from 'node:net';`,
    `import { spawn } from 'node:child_process';`,
    `const __marker = ${JSON.stringify(marker)};`,
    `const srv = createServer((conn) => { conn.on('data', () => {}); });`,
    `srv.listen(${JSON.stringify(sockPath)}, () => console.log('hang listening ' + __marker));`,
    `setInterval(() => {}, 1000);`,
  ];
  if (decoy) {
    lines.push(`spawn('bash', ['-c', 'exec -a "TOUTREG-DECOY-' + __marker + '" sleep 120 &'], { stdio: 'ignore' });`);
  }
  return lines.join('\n');
};

/** Spawn the REAL npx -> sh -> tsx -> (esbuild + node leaf) chain. */
const spawnHangInline = (marker: string, sockPath: string, decoy = false) =>
  spawn('npx', ['tsx', '-e', hangCode(marker, sockPath, decoy)], {
    stdio: 'ignore',
    cwd: root,
  });

/** A hanging chain spawned via a .mts script file (the iso-* shape). */
const spawnHangScript = (scriptPath: string, marker: string) =>
  spawn('npx', ['tsx', scriptPath, marker], {
    stdio: 'ignore',
    cwd: root,
  });

/** Write a hanging script file (binds a socket, never exits). */
const writeHangScript = (dir: string, marker: string): { script: string; sock: string } => {
  const script = join(dir, 'hang.mts');
  const sock = join(dir, 'hang.sock');
  writeFileSync(script, [
    `import { createServer } from 'node:net';`,
    `const __m = ${JSON.stringify(marker)};`,
    `const srv = createServer(() => {});`,
    `srv.listen(${JSON.stringify(sock)}, () => console.log('hang script ' + __m));`,
    `setInterval(() => {}, 1000);`,
  ].join('\n'));
  return { script, sock };
};

/** The leaf node of an inline chain: the descendant running --eval. */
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

/**
 * Line-faithful replica of the FIXED run() timeout path in
 * test/owner-storage-isolation.test.mts (same spawn, same settled /
 * stopping guards, same stopSpawnedOwner call with `expect` derived
 * from the first .mts arg, same fail-safe fallback to the handle PID
 * only, same -1 timeout code). It exists because the real run() cannot
 * be imported without executing the whole owner-storage suite; §01
 * pins the real file's text and the sandbox exact-code probe runs
 * run() verbatim. Any divergence between this replica and the real
 * run() is a bug in this file, not in the suite.
 */
const runFixed = (cmd: string, args: string[], as?: string, timeout = 30000) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const full = as ? ['sudo', '-u', as, cmd, ...args] : [cmd, ...args];
    const p = spawn(full[0], full.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (c) => (out += c));
    p.stderr.on('data', (c) => (err += c));
    let settled = false;
    let stopping = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      resolve({ code, stdout: out.trim(), stderr: err.trim() });
    };
    const t = setTimeout(() => {
      if (p.exitCode !== null || p.signalCode !== null) { finish(p.exitCode ?? -1); return; }
      stopping = true;
      void (async () => {
        try {
          const expect = args.find((a) => a.endsWith('.mts'));
          const res = await stopSpawnedOwner(p, { expect, termMs: 5000 });
          if (!res.verified) p.kill('SIGKILL');
        } catch {
          try { p.kill('SIGKILL'); } catch { /* already dead */ }
        }
        finish(-1);
      })();
    }, timeout);
    p.on('close', (code) => {
      if (stopping) return;
      finish(code ?? -1);
    });
  });

/**
 * The fixed startup-probe timeout path, shared by startScratch, 10d
 * and 14b: on timeout, tree-stop the tracked handle (alive, so the
 * helper can snapshot) with the probe's marker, then report the
 * /proc sweep over the probe's own dir marker. Returns the stop
 * result plus leftover PIDs. (The suite's own probes inline this
 * same code with expect: ownerScript; this helper is the regression's
 * copy of it, pinned by §01 against the real file.)
 */
const probeTimeoutStop = async (proc: ReturnType<typeof spawn>, marker: string): Promise<{ res: Awaited<ReturnType<typeof stopSpawnedOwner>> | null; leftover: number[] }> => {
  let res: Awaited<ReturnType<typeof stopSpawnedOwner>> | null = null;
  try {
    res = await stopSpawnedOwner(proc, { expect: marker, termMs: 5000 });
    if (!res.verified) proc.kill('SIGKILL');
  } catch {
    try { proc.kill('SIGKILL'); } catch { /* already dead */ }
  }
  return { res, leftover: sweepMarker(marker) };
};

// ═══ 01. static guard: the real file's timeout paths are tree stops ═

{
  const ownerStorage = readFileSync(join(root, 'test', 'owner-storage-isolation.test.mts'), 'utf8');
  const helper = readFileSync(join(root, 'test', 'owner-stop.mts'), 'utf8');
  check(
    '01a. run() timeout tree-stops (stopSpawnedOwner with derived expect) and the old timeout pattern is gone',
    ownerStorage.includes('const res = await stopSpawnedOwner(p, { expect, termMs: 5000 });') &&
      !ownerStorage.includes("setTimeout(() => p.kill('SIGKILL'), timeout)"),
    'run() must tree-stop on timeout, never wrapper-kill',
  );
  check(
    '01b. run() derives expect from the first .mts spawn arg',
    ownerStorage.includes("args.find((a) => a.endsWith('.mts'))"),
    'the iso-*.mts script path is the verification marker',
  );
  const treeStops = ownerStorage.split('stopSpawnedOwner(proc, { expect: ownerScript, termMs: 5000 })').length - 1;
  check(
    '01c. all three startup probes tree-stop on timeout (startScratch, 10d, 14b)',
    treeStops >= 3 &&
      ownerStorage.includes('stopSpawnedOwner(dProc, { expect: ownerScript, termMs: 5000 })'),
    `proc-shape occurrences=${treeStops} (startOwner not-ready + startScratch + 14b) + dProc-shape for 10d`,
  );
  check(
    '01d. startOwner not-ready path tree-stops before throwing',
    ownerStorage.includes('startStop = await stopSpawnedOwner(proc, { expect: ownerScript, termMs: 5000 })'),
    'a hung Owner start must not leak its chain',
  );
  check(
    '01e. owner-storage suite has no negative-PID kill anywhere',
    !ownerStorage.includes('process.kill(-'),
    'no group signal in the suite',
  );
  check(
    '01f. helper source has no negative-PID kill',
    !helper.includes('process.kill(-'),
    'stopSpawnedOwner must be exact-PID-only',
  );
  check(
    '01g. new in-suite sweep checks exist (10g startup probes, 14c corrupt DB)',
    ownerStorage.includes('10g. no startup-probe process survives') &&
      ownerStorage.includes('14c. no corrupted-DB probe process survives'),
    'each probe must prove zero leftovers in-suite',
  );
}

// ═══ 02. (1) watchdog timeout cleans wrapper AND all descendants ═════

{
  const dir = mkdtempSync(join(tmpdir(), 'toutreg-run-'));
  const marker = `${MARKER}-RUN-${process.pid}`;
  const { script, sock } = writeHangScript(dir, marker);
  // Timeout 8 s: the chain needs ~1–3 s to come up (npx+tsx), so the
  // timeout must fire while the leaf is alive — otherwise the stop
  // would pass vacuously on a chain that never started.
  const r = await runFixed('npx', ['tsx', script, marker], undefined, 8000);
  // runFixed already waited for the stop; the chain must be gone now.
  const snapAfter = sweepMarker(marker);
  check('02a. timed-out run() reports the timeout code (-1)', r.code === -1, `code=${r.code}`);
  check('02b. zero leftover chain PIDs after the timed-out run()', snapAfter.length === 0, `leftover=${snapAfter.join(',')}`);
  let connectFailed = false;
  await new Promise<void>((resolve) => {
    const c = connect(sock);
    c.once('error', () => { connectFailed = true; resolve(); });
    c.once('connect', () => { c.end(); resolve(); });
    setTimeout(resolve, 2000);
  });
  check('02c. socket is closed after the timed-out run() (connect fails — no stale listener)', connectFailed, 'connect must fail after the leaf died');
  // A killed leaf leaves its socket FILE behind (no graceful unlink —
  // that is why ed25519 stop() does rmSync after the stop). Remove
  // the stale file, then the path must be bindable again.
  try { unlinkSync(sock); } catch { /* already gone */ }
  let bindAfterOk = false;
  await new Promise<void>((resolve) => {
    const s = createServer();
    s.once('error', () => resolve());
    s.listen(sock, () => { bindAfterOk = true; s.close(); resolve(); });
  });
  check('02d. socket path is bindable again after the timed-out run()', bindAfterOk, sock);
  // Snapshot-shape proof on a second chain, stopped the same way but
  // with the handle visible so the snapshot can be inspected. Own
  // subdir: the first chain's script/socket names must not collide.
  const dir2 = mkdtempSync(join(tmpdir(), 'toutreg-run2-'));
  const marker2 = `${MARKER}-RUN2-${process.pid}`;
  const { script: script2, sock: sock2 } = writeHangScript(dir2, marker2);
  const chain2 = spawnHangScript(script2, marker2);
  const chain2Pid = chain2.pid as number;
  const bound2 = await waitForSocket(sock2);
  const snapBefore2 = snapshotTree(chain2Pid);
  const leaf2 = [...snapBefore2.entries()].find(([, i]) => i.cmdline.includes('preflight'))?.[0] ?? -1;
  check('02e. second chain is up before its timeout (socket bound, leaf alive)', bound2 && leaf2 > 0 && isAlive(leaf2), `leaf=${leaf2} snapshot-size=${snapBefore2.size}`);
  const res2 = await stopSpawnedOwner(chain2, { expect: script2, termMs: 5000 });
  check('02f. tree stop on the script chain verifies and kills the whole tree', res2.verified === true && res2.treeDead === true && leaf2 > 0 && !isAlive(leaf2), `verified=${res2.verified} treeDead=${res2.treeDead} leaf=${leaf2}`);
  check('02g. every snapshot PID is dead after the script-chain stop', [...snapBefore2.keys()].every((p) => !isAlive(p)), `pids=${[...snapBefore2.keys()].join(',')}`);
  check('02h. zero leftover script-chain PIDs in the /proc sweep', sweepMarker(marker2).length === 0, `leftover=${sweepMarker(marker2).join(',')}`);
  // Non-timeout path still returns the real exit code (behavior preserved).
  const quickDir = mkdtempSync(join(tmpdir(), 'toutreg-quick-'));
  const quickScript = join(quickDir, 'quick.mts');
  writeFileSync(quickScript, `console.log('quick-ok-${MARKER}');\n`);
  const quick = await runFixed('npx', ['tsx', quickScript], undefined, 30000);
  check('02i. non-timed-out run() still returns the real exit code and stdout', quick.code === 0 && quick.stdout.includes(`quick-ok-${MARKER}`), `code=${quick.code} stdout=${quick.stdout.slice(0, 80)}`);
  try { spawnSync('rm', ['-rf', dir, dir2, quickDir], { stdio: 'ignore' }); } catch { /* ignore */ }
}

// ═══ 03. (2) startup failure at EACH probe cleans what it created ═══

{
  // (i) startScratch shape: npx tsx -e hang, timeout tree-stop.
  const markerA = `${MARKER}-PROBE-A-${process.pid}`;
  const dirA = mkdtempSync(join(tmpdir(), 'toutreg-probe-a-'));
  const sockA = join(dirA, 'a.sock');
  const chainA = spawnHangInline(markerA, sockA, false);
  const pidA = chainA.pid as number;
  const leafA = await waitForLeaf(pidA);
  const snapA = snapshotTree(pidA);
  const stopA = await probeTimeoutStop(chainA, markerA);
  check('03a. startScratch-shape timeout stop: leaf dead', leafA > 0 && !isAlive(leafA), `leaf=${leafA}`);
  check('03b. startScratch-shape timeout stop: every snapshot PID dead', [...snapA.keys()].every((p) => !isAlive(p)), `pids=${[...snapA.keys()].join(',')}`);
  check('03c. startScratch-shape timeout stop: verified + zero sweep leftovers', stopA.res !== null && stopA.res.verified === true && stopA.leftover.length === 0, `verified=${stopA.res?.verified} leftover=${stopA.leftover.join(',')}`);

  // (ii) 10d shape: same spawn, different dir marker.
  const markerB = `${MARKER}-PROBE-B-${process.pid}`;
  const dirB = mkdtempSync(join(tmpdir(), 'toutreg-probe-b-'));
  const sockB = join(dirB, 'b.sock');
  const chainB = spawnHangInline(markerB, sockB, false);
  const pidB = chainB.pid as number;
  const leafB = await waitForLeaf(pidB);
  const snapB = snapshotTree(pidB);
  const stopB = await probeTimeoutStop(chainB, markerB);
  check('03d. 10d-shape timeout stop: leaf dead', leafB > 0 && !isAlive(leafB), `leaf=${leafB}`);
  check('03e. 10d-shape timeout stop: every snapshot PID dead', [...snapB.keys()].every((p) => !isAlive(p)), `pids=${[...snapB.keys()].join(',')}`);
  check('03f. 10d-shape timeout stop: verified + zero sweep leftovers', stopB.res !== null && stopB.res.verified === true && stopB.leftover.length === 0, `verified=${stopB.res?.verified} leftover=${stopB.leftover.join(',')}`);

  // (iii) 14b shape: same spawn, corrupt-DB dir marker.
  const markerC = `${MARKER}-PROBE-C-${process.pid}`;
  const dirC = mkdtempSync(join(tmpdir(), 'toutreg-probe-c-'));
  const sockC = join(dirC, 'c.sock');
  const chainC = spawnHangInline(markerC, sockC, false);
  const pidC = chainC.pid as number;
  const leafC = await waitForLeaf(pidC);
  const snapC = snapshotTree(pidC);
  const stopC = await probeTimeoutStop(chainC, markerC);
  check('03g. 14b-shape timeout stop: leaf dead', leafC > 0 && !isAlive(leafC), `leaf=${leafC}`);
  check('03h. 14b-shape timeout stop: every snapshot PID dead', [...snapC.keys()].every((p) => !isAlive(p)), `pids=${[...snapC.keys()].join(',')}`);
  check('03i. 14b-shape timeout stop: verified + zero sweep leftovers', stopC.res !== null && stopC.res.verified === true && stopC.leftover.length === 0, `verified=${stopC.res?.verified} leftover=${stopC.leftover.join(',')}`);

  // (iv) startOwner not-ready shape: hung chain, stop before "throw".
  const markerD = `${MARKER}-PROBE-D-${process.pid}`;
  const dirD = mkdtempSync(join(tmpdir(), 'toutreg-probe-d-'));
  const sockD = join(dirD, 'd.sock');
  const chainD = spawnHangInline(markerD, sockD, false);
  const pidD = chainD.pid as number;
  const leafD = await waitForLeaf(pidD);
  const snapD = snapshotTree(pidD);
  const stopD = await probeTimeoutStop(chainD, markerD);
  check('03j. startOwner not-ready-shape stop: leaf dead, tree verified', leafD > 0 && !isAlive(leafD) && stopD.res !== null && stopD.res.verified === true, `leaf=${leafD} verified=${stopD.res?.verified}`);
  check('03k. startOwner not-ready-shape stop: every snapshot PID dead, sweep 0', [...snapD.keys()].every((p) => !isAlive(p)) && stopD.leftover.length === 0, `leftover=${stopD.leftover.join(',')}`);

  // (v) Natural-exit premise: a chain that exits 3 on its own leaves 0.
  const markerE = `${MARKER}-PROBE-E-${process.pid}`;
  const chainE = spawn('npx', ['tsx', '-e', `const __m = ${JSON.stringify(markerE)}; console.log(__m); process.exit(3);`], { stdio: 'ignore', cwd: root });
  const codeE = await new Promise<number | null>((resolve) => { chainE.on('exit', (c) => resolve(c)); setTimeout(() => resolve(null), 15000); });
  await sleep(500); // the settle the suite's exit paths wait before sweeping
  check('03l. natural-exit probe exits 3 (misconfig refusal shape)', codeE === 3, `exit=${codeE}`);
  check('03m. natural-exit probe leaves 0 marker PIDs (sweep premise)', sweepMarker(markerE).length === 0, `leftover=${sweepMarker(markerE).join(',')}`);
  check('03n. all four timeout stops needed no SIGKILL escalation', [stopA, stopB, stopC, stopD].every((s) => s.res !== null && s.res.escalated === false), `escalated=${[stopA, stopB, stopC, stopD].map((s) => s.res?.escalated).join(',')}`);
  for (const d of [dirA, dirB, dirC, dirD]) { try { spawnSync('rm', ['-rf', d], { stdio: 'ignore' }); } catch { /* ignore */ } }
}

// ═══ 04. (3) same-group non-descendant decoy survives ══════════════════

{
  const dir = mkdtempSync(join(tmpdir(), 'toutreg-decoy-'));
  const sockPath = join(dir, 'd.sock');
  const marker = `${MARKER}-DECOY-${process.pid}`;
  const chain = spawnHangInline(marker, sockPath, true);
  const chainPid = chain.pid as number;
  try {
    const leafPid = await waitForLeaf(chainPid);
    await sleep(800); // intermediate bash exits; decoy reparents to init
    const decoyPid = scanPidByCmdlinePrefix(`${MARKER}-DECOY-${marker}`);
    const snapBefore = snapshotTree(chainPid);
    check('04a. same-group decoy exists, reparented to an external reaper (PPID 1 or user systemd subreaper)', decoyPid > 0 && isExternalReaper(ppidOf(decoyPid)) && isAlive(decoyPid), `decoy pid=${decoyPid} ppid=${decoyPid > 0 ? ppidOf(decoyPid) : -1}`);
    check('04b. decoy shares the chain process group (PGID == chain PGID)', decoyPid > 0 && pgidOf(decoyPid) === pgidOf(chainPid), `decoy pgid=${decoyPid > 0 ? pgidOf(decoyPid) : -1} chain pgid=${pgidOf(chainPid)}`);
    check('04c. decoy is NOT a snapshot descendant (not in the helper tree)', decoyPid > 0 && !snapBefore.has(decoyPid), `decoy pid=${decoyPid} snapshot-size=${snapBefore.size}`);
    check('04d. leaf alive before stop', leafPid > 0 && isAlive(leafPid), `leaf pid=${leafPid}`);
    const res = await stopSpawnedOwner(chain, { expect: marker, termMs: 5000 });
    check('04e. chain stops (treeDead && verified) via exact-PID delivery', res.treeDead === true && res.verified === true && leafPid > 0 && !isAlive(leafPid), `treeDead=${res.treeDead} verified=${res.verified} leaf=${leafPid}`);
    check('04f. SAME-GROUP DECOY IS STILL ALIVE after the exact-PID-only stop', decoyPid > 0 && isAlive(decoyPid), `decoy pid=${decoyPid}`);
    check('04g. no signal was sent to the decoy (it is in neither signal list)', decoyPid > 0 && !res.signaledViaSudo.includes(decoyPid) && !res.signaledDirect.includes(decoyPid), `signaledDirect=${res.signaledDirect.join(',')} signaledViaSudo=${res.signaledViaSudo.join(',')}`);
    check('04h. no group signal was sent at all', res.groupKilled === false, `groupKilled=${res.groupKilled}`);
    if (decoyPid > 0 && isAlive(decoyPid)) await killExact([decoyPid]);
    check('04i. decoy cleaned up by its own exact PID', decoyPid > 0 && !isAlive(decoyPid), `decoy pid=${decoyPid}`);
  } finally {
    const left = sweepMarker(marker);
    if (left.length > 0) await killExact(left);
    try { unlinkSync(sockPath); } catch { /* ignore */ }
    try { spawnSync('rm', ['-rf', dir], { stdio: 'ignore' }); } catch { /* ignore */ }
  }
}

// ═══ 05. (4) wrong marker yields zero signals ══════════════════════════

{
  const dir = mkdtempSync(join(tmpdir(), 'toutreg-wrong-'));
  const sockPath = join(dir, 'w.sock');
  const marker = `${MARKER}-WRONG-${process.pid}`;
  const chain = spawnHangInline(marker, sockPath, false);
  const chainPid = chain.pid as number;
  try {
    const leafPid = await waitForLeaf(chainPid);
    const resA = await stopSpawnedOwner(chain, { expect: 'does-not-exist-xyz-marker', termMs: 5000 });
    check('05a. wrong marker reports unverified + ambiguous', resA.verified === false && resA.ambiguous === true, `verified=${resA.verified} ambiguous=${resA.ambiguous}`);
    check('05b. NO signal sent for the wrong-marker tree (neither path)', resA.signaledViaSudo.length === 0 && resA.signaledDirect.length === 0, `signaledViaSudo=${resA.signaledViaSudo.join(',')} signaledDirect=${resA.signaledDirect.join(',')}`);
    check('05c. chain is STILL ALIVE after the wrong-marker stop', leafPid > 0 && isAlive(leafPid), `leaf pid=${leafPid}`);
    check('05d. root handle is ALSO still alive (no signal was sent to it either)', chain.exitCode === null && chain.signalCode === null, `exitCode=${chain.exitCode} signalCode=${chain.signalCode}`);
    const resA2 = await stopSpawnedOwner(chain, { expect: marker, termMs: 5000 });
    check('05e. the same chain dies with the CORRECT marker', leafPid > 0 && !isAlive(leafPid) && resA2.treeDead === true && resA2.verified === true, `treeDead=${resA2.treeDead} verified=${resA2.verified}`);
  } finally {
    const left = sweepMarker(marker);
    if (left.length > 0) await killExact(left);
    try { unlinkSync(sockPath); } catch { /* ignore */ }
    try { spawnSync('rm', ['-rf', dir], { stdio: 'ignore' }); } catch { /* ignore */ }
  }
}

// ═══ 06. (5) repeated cleanup is safe/idempotent ═══════════════════════

{
  const dir = mkdtempSync(join(tmpdir(), 'toutreg-repeat-'));
  const sockPath = join(dir, 'r.sock');
  const marker = `${MARKER}-REPEAT-${process.pid}`;
  const chain = spawnHangInline(marker, sockPath, false);
  const chainPid = chain.pid as number;
  try {
    const leafPid = await waitForLeaf(chainPid);
    const first = await stopSpawnedOwner(chain, { expect: marker, termMs: 5000 });
    check('06a. first stop kills the tree', first.treeDead === true && leafPid > 0 && !isAlive(leafPid), `treeDead=${first.treeDead} leaf=${leafPid}`);
    let threw = false;
    let second: Awaited<ReturnType<typeof stopSpawnedOwner>> | null = null;
    try {
      second = await stopSpawnedOwner(chain, { expect: marker, termMs: 5000 });
    } catch {
      threw = true;
    }
    check('06b. second stop on the same handle does not throw', !threw && second !== null, 'no throw');
    check('06c. second stop reports exited:true (dead handle)', second !== null && second.exited === true, `exited=${second?.exited}`);
    check('06d. second stop sent NO signal at all (neither path)', second !== null && second.signaledDirect.length === 0 && second.signaledViaSudo.length === 0, `signaledDirect=${second?.signaledDirect.join(',')} signaledViaSudo=${second?.signaledViaSudo.join(',')}`);
    let third: Awaited<ReturnType<typeof stopSpawnedOwner>> | null = null;
    try {
      third = await stopSpawnedOwner(chain, { expect: marker, termMs: 5000 });
    } catch {
      threw = true;
    }
    check('06e. third stop is equally safe (no throw, no signal)', !threw && third !== null && third.exited === true && third.signaledDirect.length === 0 && third.signaledViaSudo.length === 0, `exited=${third?.exited}`);
    check('06f. zero leftover chain PIDs after repeated stops', sweepMarker(marker).length === 0, `leftover=${sweepMarker(marker).join(',')}`);
  } finally {
    const left = sweepMarker(marker);
    if (left.length > 0) await killExact(left);
    try { unlinkSync(sockPath); } catch { /* ignore */ }
    try { spawnSync('rm', ['-rf', dir], { stdio: 'ignore' }); } catch { /* ignore */ }
  }
}

// ═══ 07. (6) no new orphans after repeated testing ═════════════════════

{
  const cycles = 5;
  let cycleFailed = false;
  for (let i = 1; i <= cycles; i++) {
    const marker = `${MARKER}-CYCLE${i}-${process.pid}`;
    const dir = mkdtempSync(join(tmpdir(), `toutreg-cycle${i}-`));
    const sockPath = join(dir, 'c.sock');
    const chain = spawnHangInline(marker, sockPath, false);
    const chainPid = chain.pid as number;
    const leafPid = await waitForLeaf(chainPid);
    const bound = await waitForSocket(sockPath);
    const res = await stopSpawnedOwner(chain, { expect: marker, termMs: 5000 });
    await sleep(200);
    try { unlinkSync(sockPath); } catch { /* already gone */ }
    const leftover = sweepMarker(marker);
    const okCycle = leafPid > 0 && bound && res.treeDead === true && res.verified === true && leftover.length === 0;
    if (!okCycle) cycleFailed = true;
    check(`07${String.fromCharCode(96 + i)}. cycle ${i}/${cycles}: start+stop leaves 0 fixture PIDs`, okCycle, `leaf=${leafPid} bound=${bound} treeDead=${res.treeDead} verified=${res.verified} leftover=${leftover.join(',')}`);
    if (leftover.length > 0) await killExact(leftover);
    try { spawnSync('rm', ['-rf', dir], { stdio: 'ignore' }); } catch { /* ignore */ }
  }
  check('07f. final sweep over ALL cycle markers finds 0 leftover PIDs', sweepMarker(`${MARKER}-CYCLE`).length === 0, `leftover=${sweepMarker(`${MARKER}-CYCLE`).join(',')}`);
  check('07g. no cycle failed', !cycleFailed, `${cycles} cycles`);
}

// ═══ 08. (7) CONTROL: the OLD failure mode (wrapper-only kill) ════════
// The old run()/probe timeout did a handle-only kill and assumed the
// chain was dead. This control runs exactly that shape on the same
// synthetic chain (handle-only SIGTERM) and proves the leaf survives
// — the negative control that justifies the fix and proves this
// suite can detect the wrapper-only pattern. Cleanup afterwards uses
// exact PIDs recorded BEFORE the kill (the helper cannot snapshot
// from a dead handle).

{
  const dir = mkdtempSync(join(tmpdir(), 'toutreg-ctrl-'));
  const sockPath = join(dir, 'x.sock');
  const marker = `${MARKER}-CTRL-${process.pid}`;
  const chain = spawnHangInline(marker, sockPath, false);
  const chainPid = chain.pid as number;
  try {
    const leafPid = await waitForLeaf(chainPid);
    const snapBefore = snapshotTree(chainPid);
    check('08a. control chain leaf alive before the wrapper-only SIGTERM', leafPid > 0 && isAlive(leafPid), `leaf pid=${leafPid}`);
    check('08b. control chain has the full chain shape (snapshot premise)', snapBefore.size >= 4, `snapshot-size=${snapBefore.size}`);
    chain.kill('SIGTERM'); // the OLD timeout stop: handle only, no tree walk
    await sleep(1500);
    check('08c. CONTROL: handle dies on wrapper-only SIGTERM (the misleading old verdict)', chain.exitCode !== null || chain.signalCode !== null, `exitCode=${chain.exitCode} signalCode=${chain.signalCode}`);
    check('08d. CONTROL: leaf is STILL ALIVE after wrapper-only SIGTERM (the old leak)', leafPid > 0 && isAlive(leafPid), `leaf pid=${leafPid} — this is the bug the fix removes`);
    check('08e. CONTROL: leaf still holds its identity (same cmdline, reparented to the surviving tsx or init)', leafPid > 0 && (isExternalReaper(ppidOf(leafPid)) || snapBefore.has(ppidOf(leafPid))) && cmdlineOf(leafPid).includes(marker), `leaf ppid=${leafPid > 0 ? ppidOf(leafPid) : -1} (tsx survives too, so the leaf reparents to it, not to 1)`);
    // Cleanup: exact PIDs recorded pre-kill, deepest first.
    await killExact([...snapBefore.keys()]);
    check('08f. control chain cleaned up by its own exact PIDs', [...snapBefore.keys()].every((p) => !isAlive(p)), `pids=${[...snapBefore.keys()].join(',')}`);
    check('08g. zero leftover chain PIDs in the /proc sweep', sweepMarker(marker).length === 0, `leftover=${sweepMarker(marker).join(',')}`);
  } finally {
    const left = sweepMarker(marker);
    if (left.length > 0) await killExact(left);
    try { unlinkSync(sockPath); } catch { /* ignore */ }
    try { spawnSync('rm', ['-rf', dir], { stdio: 'ignore' }); } catch { /* ignore */ }
  }
}

// ═══ 09. marker premise: the .mts script path is in descendant cmdlines ═

{
  const dir = mkdtempSync(join(tmpdir(), 'toutreg-marker-'));
  const marker = `${MARKER}-MARKER-${process.pid}`;
  const { script, sock } = writeHangScript(dir, marker);
  const chain = spawnHangScript(script, marker);
  const chainPid = chain.pid as number;
  try {
    const bound = await waitForSocket(sock);
    const snap = snapshotTree(chainPid);
    const withScript = [...snap.entries()].filter(([, i]) => i.cmdline.includes(script)).map(([p]) => p);
    check('09a. script chain is up (socket bound, full chain snapshot)', bound && snap.size >= 4, `snapshot-size=${snap.size}`);
    check('09b. .mts script path appears in >=2 descendant cmdlines (run() expect premise)', withScript.filter((p) => p !== chainPid).length >= 2, `pids=${withScript.join(',')}`);
    check('09c. marker arg appears in >=2 descendant cmdlines', [...snap.entries()].filter(([, i]) => i.cmdline.includes(marker)).filter(([p]) => p !== chainPid).length >= 2, `marker=${marker}`);
    const res = await stopSpawnedOwner(chain, { expect: script, termMs: 5000 });
    check('09d. the same chain dies via a stop keyed on the script path alone', res.treeDead === true && res.verified === true && sweepMarker(marker).length === 0, `treeDead=${res.treeDead} verified=${res.verified}`);
  } finally {
    const left = sweepMarker(marker);
    if (left.length > 0) await killExact(left);
    try { spawnSync('rm', ['-rf', dir], { stdio: 'ignore' }); } catch { /* ignore */ }
  }
}

const failed = results.filter((r) => !r[1]).length;
console.log(`\nowner-storage-timeout-regression: ${results.length - failed}/${results.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
