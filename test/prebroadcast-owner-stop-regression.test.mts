/**
 * Prebroadcast owner-stop regression — the prebroadcast Owner stop.
 *
 * The old prebroadcast owner stop (deleted from test/prebroadcast.test.mts)
 * signalled ONLY the tracked sudo process group and waited for
 * the sudo handle to exit. From a uid-1001 runner that group signal is
 * silently EPERM-skipped for every uid-997 member of the Owner chain,
 * and sudo's forwarding cascade stops at sh — so the tsx wrapper and
 * the node Owner survived, still holding their socket, while the stop
 * reported success (sudo dead). The prebroadcast call site now uses the shared
 * test/owner-stop.mts v3 helper (stopSpawnedOwner, EXACT-PID-ONLY —
 * no group signal anywhere) with the absolute Owner script path as the
 * identity marker.
 *
 * This file carries its own minimal prebroadcast-chain launcher (prebroadcast
 * .test.mts is a top-level script and cannot be imported). The fixture
 * is the proven minimal Owner setup from a live probe run:
 * fresh ed25519 key (0600,
 * ownerDir 0700 chown -R authowner), empty settlement DB file (0644),
 * sockDir 0755 chown authowner, env AUTHZ_OWNER_LOG /
 * AUTHZ_OWNER_PEERCRED_BIN / AUTHZ_SPONSOR_ADDRESS / AUTHZ_NETWORK /
 * AUTHZ_POLICY_VERSION / AUTHZ_DB_FILE / AUTHZ_SETTLEMENT_DB_FILE /
 * AUTHZ_AUTHORIZATION_KEY_FILE, spawn `sudo -u authowner env ... npx
 * tsx scripts/authz-owner.mts ownerDir sock 1001`, ready on stdout
 * `owner listening`, then `sudo chmod 666 sock`.
 *
 * LEAF DETECTION — READ THIS: the Owner leaf is identified by CMDLINE
 * substring ONLY (cmdline contains `scripts/authz-owner.mts` plus the
 * tsx loader marker). NEVER by /proc/<pid>/exe readlink: readlink
 * fails EACCES for foreign-UID processes, which is exactly the bug
 * that made an earlier probe's final summary line wrong (leaf
 * undefined while the Owner was alive per /proc + socket CONNECTED).
 *
 * BASE-DIR TRAVERSAL: the Owner runs as authowner (997) and must
 * traverse the scratch base dir — under umask 0007 the mkdtemp parent
 * is 0770 and unreadable to 997, so the Owner refuses to start ("key
 * file is not readable"). The fixture chmods BASE 0777, exactly like
 * prebroadcast chmods its ws dir 0777.
 *
 * Sections:
 *   01 cross-UID real prebroadcast chain stops (treeDead separate from exited)
 *   02 negative control: the OLD group-kill logic reports exited=true
 *      while the Owner lives (documents the false assurance)
 *   03 foreign decoy outside the tree survives (owner-stop §02 shape)
 *   04 detached / non-descendant process untouched
 *   05 orphan / reparented child fails safe, no wild signal
 *   06 wrong marker / identity change fails safe + double-stop guard
 *   07 stale socket is really free (fresh server answers on the path)
 *   08 no fixture processes left after each section (sweep)
 *   09 timeout / permission failure kills no unverified target
 *   10 in-group decoy SURVIVES the exact-PID-only stop (v3 fix of the
 *      v2 residual: a same-group non-descendant decoy used to DIE with
 *      the group signal — now it lives, and a control group signal
 *      proves it is in the group and would have died under v2)
 *   11 start-failure path does not leak
 *
 * Cross-UID sections need passwordless sudo to `authowner`; where that
 * is unavailable they SKIP (logged) instead of failing. Runner-aware
 * expectations (root vs uid 1001) follow owner-stop §04g/§07c — except the
 * checks v3 collapsed (01h, 06c: exact-PID delivery works the same on
 * every runner, so there is no root branch any more): the sandbox
 * uid-1001 run is the decisive one — local root runs mask the flaw.
 *
 * Run: npx tsx test/prebroadcast-owner-stop-regression.test.mts
 */

import { spawn, spawnSync } from 'node:child_process';
import { connect, createServer } from 'node:net';
import { generateKeyPairSync } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  stopSpawnedOwner, isAlive, processGroupId, snapshotTree,
} from './owner-stop.mts';
import type { ProcIdentity } from './owner-stop.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const OWNER_SCRIPT = join(root, 'scripts', 'authz-owner.mts');
const PEERCRED_BIN = join(root, 'scripts', 'authz-peercred');
const FAC_UID = Number(process.env.TEST_FACILITATOR_UID ?? 1001);
const OWNER_USER = 'authowner';
const PREBROADCAST_SPONSOR = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const IS_ROOT = process.getuid() === 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

/** UID of a PID from /proc/<pid>/status (read-only observation). */
const uidOf = (pid: number): number => {
  try {
    const m = readFileSync(`/proc/${pid}/status`, 'utf8').match(/^Uid:\s*(\d+)/m);
    return m ? Number(m[1]) : -1;
  } catch {
    return -1;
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


/** PIDs whose cmdline contains `needle` — read-only /proc scan. The
 *  11d check uses it to prove no straggler of this fixture survives;
 *  the start-failure sweep uses it to find late-born orphans, but a
 *  kill only follows a per-PID verification (cmdline must contain the
 *  fixture's unique base) — never a pattern kill. */
const scanPidsWithCmdline = (needle: string): number[] => {
  const out: number[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    if (cmdlineOf(pid).includes(needle)) out.push(pid);
  }
  return out;
};

const sudo = (...args: string[]) => {
  const r = spawnSync('sudo', args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`sudo ${args.join(' ')} failed: ${(r.stderr ?? '').trim().slice(0, 200)}`);
  return r;
};

const sudoChainAvailable = (() => {
  try {
    const r = spawnSync('sudo', ['-n', '-u', OWNER_USER, 'id', '-u'], { encoding: 'utf8' });
    return r.status === 0 && /^\d+$/.test(r.stdout.trim());
  } catch {
    return false;
  }
})();

/** Registry of every PID this file ever spawned, for the §08 sweep. */
const trackedPids = new Set<number>();
const trackSnapshot = (snap: Map<number, ProcIdentity>) => {
  for (const pid of snap.keys()) trackedPids.add(pid);
};

/**
 * Exact-PID cleanup of a verified survivor: the PID must have been in
 * the pre-stop snapshot AND its cmdline must still match the snapshot
 * (same re-verification the helper does). Never a pattern kill.
 */
const exactKillVerified = async (pid: number, snap: Map<number, ProcIdentity>): Promise<boolean> => {
  const was = snap.get(pid);
  if (!was) return false;
  if (!isAlive(pid)) return true;
  const now = cmdlineOf(pid);
  if (now !== was.cmdline) return false; // identity changed: refuse
  try {
    if (uidOf(pid) === process.getuid()) process.kill(pid, 'SIGKILL');
    else spawnSync('sudo', ['-n', 'kill', '-KILL', String(pid)], { stdio: 'ignore' });
  } catch {
    /* already dead */
  }
  for (let i = 0; i < 20 && isAlive(pid); i++) await sleep(100);
  return !isAlive(pid);
};

/** Kill every still-alive snapshot PID by verified exact PID. */
const cleanupSnapshot = async (snap: Map<number, ProcIdentity>): Promise<number[]> => {
  const left: number[] = [];
  for (const pid of [...snap.keys()].sort((a, b) => b - a)) {
    if (isAlive(pid) && !(await exactKillVerified(pid, snap))) left.push(pid);
  }
  return left;
};

const socketState = (sock: string): Promise<string> =>
  new Promise((resolve) => {
    const s = connect(sock);
    const t = setTimeout(() => { s.destroy(); resolve('TIMEOUT'); }, 3000);
    s.on('connect', () => { clearTimeout(t); s.destroy(); resolve('CONNECTED'); });
    s.on('error', (e: NodeJS.ErrnoException) => { clearTimeout(t); resolve(`ERROR ${e.code}`); });
  });

interface PrebroadcastOwnerFixture {
  proc: ReturnType<typeof spawn>;
  base: string;
  ownerDir: string;
  sockDir: string;
  sock: string;
  snapshot: Map<number, ProcIdentity>;
}

/** The script-node Owner leaf: cmdline contains the Owner script AND
 *  the tsx loader marker. NEVER exe readlink (EACCES cross-UID). */
const leafPidOf = (snap: Map<number, ProcIdentity>): number => {
  for (const [pid, ident] of snap) {
    if (ident.cmdline.includes('authz-owner.mts') && ident.cmdline.includes('loader.mjs')) return pid;
  }
  // Fallback: any descendant whose cmdline has the script but is not
  // the tsx CLI wrapper itself.
  for (const [pid, ident] of snap) {
    if (ident.cmdline.includes('authz-owner.mts') && !ident.cmdline.includes('.bin/tsx')) return pid;
  }
  return -1;
};

/** Poll until the chain's script node exists (npx+tsx take ~1–4 s). */
const waitForLeaf = async (rootPid: number, timeoutMs = 20_000): Promise<{ leaf: number; snap: Map<number, ProcIdentity> }> => {
  const deadline = Date.now() + timeoutMs;
  let snap = snapshotTree(rootPid);
  for (;;) {
    const leaf = leafPidOf(snap);
    if (leaf > 0) return { leaf, snap };
    if (Date.now() >= deadline) return { leaf: -1, snap };
    await sleep(200);
    snap = snapshotTree(rootPid);
  }
};

/**
 * Minimal prebroadcast Owner launcher — the proven fixture from a live
 * probe run. `readyTimeoutMs` bounds the wait for `owner listening`;
 * on !ready it runs the best-effort stop (shared helper) and then
 * throws, exactly like the fixed startPrebroadcastOwner in prebroadcast.
 */
const startPrebroadcastOwnerFixture = async (
  tag: string,
  opts: { readyTimeoutMs?: number; blockSocketPath?: boolean } = {},
): Promise<PrebroadcastOwnerFixture> => {
  const base = mkdtempSync(join(tmpdir(), `agenttrust-prebroadcast-stop-reg-${process.pid}-${tag}-`));
  const ownerDir = join(base, 'owner');
  const sockDir = join(base, 'sock');
  const settleDir = join(base, 'settle');
  mkdirSync(ownerDir, { mode: 0o700, recursive: true });
  mkdirSync(sockDir, { mode: 0o755, recursive: true });
  mkdirSync(settleDir, { mode: 0o755, recursive: true });
  // The Owner (997) must traverse BASE: under umask 0007 the mkdtemp
  // dir is 0770 and unreadable to 997 — chmod 0777 like prebroadcast.
  chmodSync(base, 0o777);
  const settleDb = join(settleDir, 'f.db');
  writeFileSync(settleDb, '');
  chmodSync(settleDb, 0o644);
  const ownerKeyFile = join(ownerDir, 'owner-key.pem');
  const { privateKey } = generateKeyPairSync('ed25519');
  writeFileSync(ownerKeyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const sock = join(sockDir, 'authz.sock');
  if (opts.blockSocketPath) writeFileSync(sock, 'not a socket');
  const ownerDb = join(ownerDir, 'authz.db');
  sudo('chown', '-R', OWNER_USER, ownerDir);
  sudo('chmod', '700', ownerDir);
  sudo('chown', OWNER_USER, sockDir);
  sudo('chmod', '755', sockDir);
  const env = {
    AUTHZ_OWNER_LOG: join(ownerDir, 'owner.log'),
    AUTHZ_OWNER_PEERCRED_BIN: PEERCRED_BIN,
    AUTHZ_SPONSOR_ADDRESS: PREBROADCAST_SPONSOR,
    AUTHZ_NETWORK: CAIP2,
    AUTHZ_POLICY_VERSION: 'local-v1',
    AUTHZ_DB_FILE: ownerDb,
    AUTHZ_SETTLEMENT_DB_FILE: settleDb,
    AUTHZ_AUTHORIZATION_KEY_FILE: ownerKeyFile,
  };
  const proc = spawn('sudo', ['-u', OWNER_USER, 'env', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), 'npx', 'tsx', OWNER_SCRIPT, ownerDir, sock, String(FAC_UID)], {
    stdio: ['ignore', 'pipe', 'pipe'], detached: true, cwd: root,
  });
  trackedPids.add(proc.pid as number);
  let ready = false;
  let stderr = '';
  proc.stderr.on('data', (c) => { stderr += c.toString(); });
  await new Promise<void>((resolve) => {
    const t = setTimeout(() => resolve(), opts.readyTimeoutMs ?? 40_000);
    proc.stdout.on('data', (c) => { if (c.toString().includes('owner listening')) { ready = true; clearTimeout(t); resolve(); } });
    proc.on('exit', () => { clearTimeout(t); resolve(); });
  });
  const snapshot = snapshotTree(proc.pid as number);
  trackSnapshot(snapshot);
  if (!ready) {
    // Best-effort stop of the live-but-never-ready chain, then throw.
    try { await stopSpawnedOwner(proc, { expect: OWNER_SCRIPT }); } catch { /* best-effort */ }
    // Late-born orphans: the stop snapshots once, so a launcher that
    // forks its successor after the snapshot but before its signal
    // leaves an orphan the stop cannot see (no group signal, and a
    // dead parent does not kill its children). Sweep this fixture's
    // own unique base path for a bounded settle window and kill any
    // straggler by verified exact PID — the cmdline must contain
    // this fixture's mkdtemp-unique base, which only this fixture's
    // spawn command carries, so the kill is targeted, never a
    // pattern kill. The 11d check below then asserts the final state.
    for (let i = 0; i < 10; i++) {
      const stragglers = scanPidsWithCmdline(base);
      if (stragglers.length === 0) break;
      for (const pid of stragglers) {
        if (!isAlive(pid)) continue;
        if (!cmdlineOf(pid).includes(base)) continue;
        try {
          if (uidOf(pid) === process.getuid()) process.kill(pid, 'SIGKILL');
          else spawnSync('sudo', ['-n', 'kill', '-KILL', String(pid)], { stdio: 'ignore' });
        } catch { /* already dead */ }
      }
      await sleep(200);
    }
    const after = snapshotTree(proc.pid as number);
    trackSnapshot(after);
    const err = new Error(`Prebroadcast fixture failed to start (${tag}): ${stderr.trim().split('\n').slice(-5).join(' | ')}`);
    (err as unknown as { fixtureBase: string }).fixtureBase = base;
    throw err;
  }
  sudo('chmod', '666', sock);
  return { proc, base, ownerDir, sockDir, sock, snapshot };
};

/** Hand a fixture base dir back to the runner UID and remove it. */
const cleanupBase = (base: string) => {
  try { sudo('chown', '-R', String(process.getuid()), base); } catch { /* root / same-uid: direct rm works */ }
  try { rmSync(base, { recursive: true, force: true }); } catch { /* best-effort */ }
  try { sudo('rm', '-rf', base); } catch { /* best-effort */ }
};

/** §08 sweep: every PID this file spawned must be dead by now. */
const sweepTracked = (label: string) => {
  const alive = [...trackedPids].filter((p) => isAlive(p));
  check(`08. no fixture processes left after ${label}`, alive.length === 0, alive.length ? `still alive: ${alive.join(',')}` : `${trackedPids.size} tracked, all dead`);
};

// ═══ 00. static guards ═════════════════════════════════════════════════

{
  const pre = readFileSync(join(root, 'test', 'prebroadcast.test.mts'), 'utf8');
  check(
    '00a. old prebroadcast owner stop is gone (no definition, no call)',
    !pre.includes('async function stopPrebroadcastOwner') && !pre.includes('await stopPrebroadcastOwner('),
    'the deleted helper must not be defined or called',
  );
  check(
    '00b. prebroadcast stop uses the shared helper with the script marker',
    pre.includes("stopSpawnedOwner(ownerProc.proc, { expect: OWNER_SCRIPT })"),
    'call site must pass { expect: OWNER_SCRIPT }',
  );
  check(
    '00c. prebroadcast asserts the stop result (treeDead && verified)',
    pre.includes("check('prebroadcast owner fully stopped (tree dead, verified)'"),
    'the prebroadcast finally must assert treeDead && verified',
  );
  const helper = readFileSync(join(root, 'test', 'owner-stop.mts'), 'utf8');
  const names = ['p' + 'grep', 'p' + 'kill', 'kill' + 'all'];
  const invoked = names.some((n) => helper.includes(`'${n}'`) || helper.includes(`"${n}"`));
  check('00d. shared helper invokes no pattern search and no negative-PID kill', !invoked && !helper.includes('process.kill(-') && helper.includes('export const stopSpawnedOwner'), 'helper must contain no pattern-search invocation and no process.kill(-…)');
}

// ═══ 01. cross-UID real prebroadcast chain stops ════════════════════════

if (!sudoChainAvailable) {
  check('01. cross-UID prebroadcast chain (SKIPPED — no passwordless sudo to authowner)', true, 'skipped: decisive run needs the sandbox');
} else {
  const fx = await startPrebroadcastOwnerFixture('s01');
  try {
    const { leaf, snap } = await waitForLeaf(fx.proc.pid as number);
    trackSnapshot(snap);
    check('01a. prebroadcast Owner leaf is alive before stop (cmdline-identified)', leaf > 0 && isAlive(leaf), `leaf pid=${leaf}`);
    check('01b. leaf really runs as a FOREIGN uid (the barrier exists)', leaf > 0 && uidOf(leaf) !== process.getuid(), `leaf uid=${uidOf(leaf)} runner uid=${process.getuid()}`);
    check('01c. socket CONNECTED before stop', (await socketState(fx.sock)) === 'CONNECTED', fx.sock);
    // The esbuild service child spawns with the leaf; wait briefly for
    // it to appear so the pre-stop snapshot covers the WHOLE chain.
    let before = snapshotTree(fx.proc.pid as number);
    for (let i = 0; i < 10 && ![...before.values()].some((id) => id.cmdline.includes('esbuild')); i++) {
      await sleep(200);
      before = snapshotTree(fx.proc.pid as number);
    }
    trackSnapshot(before);
    const res = await stopSpawnedOwner(fx.proc, { expect: OWNER_SCRIPT });
    check('01d. stop reports exited AND treeDead AND verified, separately', res.exited === true && res.treeDead === true && res.verified === true, `exited=${res.exited} treeDead=${res.treeDead} verified=${res.verified}`);
    await sleep(300);
    const survivors = [...before.keys()].filter((p) => isAlive(p));
    check('01e. ALL chain PIDs dead per /proc after stop (sudo, npm, sh, tsx, node, esbuild)', survivors.length === 0, survivors.length ? `survivors=${survivors.join(',')}` : `${before.size} pids dead`);
    const stragglers = scanPidsWithCmdline(fx.ownerDir);
    check('01f. no straggler holds this fixture (cmdline scan for the owner dir)', stragglers.length === 0, stragglers.length ? `stragglers=${stragglers.join(',')}` : 'none');
    const afterSock = await socketState(fx.sock);
    check('01g. socket REFUSED after stop (no Owner answers)', afterSock.startsWith('ERROR'), `socket state=${afterSock}`);
    // v3: the root/non-root branch collapses — on EVERY runner the leaf
    // dies by exact-PID delivery (privileged path non-root, direct path
    // as root) and NO group signal is ever sent.
    check('01h. leaf dies via exact-PID delivery on any runner (no group signal)', leaf > 0 && !isAlive(leaf) && (res.signaledViaSudo.includes(leaf) || res.signaledDirect.includes(leaf)) && res.groupKilled === false, `leaf pid=${leaf} signaledViaSudo=${res.signaledViaSudo.join(',')} signaledDirect=${res.signaledDirect.join(',')} groupKilled=${res.groupKilled}`);
    const left = await cleanupSnapshot(before);
    check('01i. exact-PID cleanup finds nothing left', left.length === 0, left.length ? `left=${left.join(',')}` : 'clean');
  } finally {
    cleanupBase(fx.base);
  }
  sweepTracked('§01');
}

// ═══ 02. negative control: OLD group-kill logic, false assurance ═══
// The verbatim deleted logic, run in this scratch harness only: group
// SIGTERM, wait on the sudo handle, escalate with group SIGKILL. It must
// report exited=true while the Owner lives (non-root) — the exact false
// assurance the remediation removes.

if (!sudoChainAvailable) {
  check('02. old-logic negative control (SKIPPED — no passwordless sudo to authowner)', true, 'skipped');
} else {
  const fx = await startPrebroadcastOwnerFixture('s02');
  try {
    const { leaf, snap } = await waitForLeaf(fx.proc.pid as number);
    trackSnapshot(snap);
    // --- verbatim old prebroadcast owner-stop body (prebroadcast.test.mts:196-214
    // as deleted), with its return value captured for the assertion. ---
    const oldGroupKillStop = async (o: { proc: ReturnType<typeof spawn> }): Promise<boolean> => {
      const pid = o.proc.pid;
      if (pid !== undefined) { try { process.kill(-pid, 'SIGTERM'); } catch { o.proc.kill('SIGTERM'); } } else o.proc.kill('SIGTERM');
      const exited = await new Promise<boolean>((resolve) => {
        if (o.proc.exitCode !== null) return resolve(true);
        const t = setTimeout(() => resolve(false), 10000);
        o.proc.on('exit', () => { clearTimeout(t); resolve(true); });
      });
      if (!exited) {
        if (pid !== undefined) { try { process.kill(-pid, 'SIGKILL'); } catch { o.proc.kill('SIGKILL'); } } else o.proc.kill('SIGKILL');
        await new Promise((r) => setTimeout(r, 500));
      }
      return exited;
    };
    const exited = await oldGroupKillStop({ proc: fx.proc });
    await sleep(500);
    check('02a. OLD logic reports exited=true (sudo handle dead)', exited === true, `exited=${exited}`);
    if (IS_ROOT) {
      check('02b. as root the OLD logic kills the leaf too (control: root masks the flaw)', leaf > 0 && !isAlive(leaf), `leaf pid=${leaf}`);
      check('02c. socket refused after OLD stop as root (control)', (await socketState(fx.sock)).startsWith('ERROR'), 'root control');
    } else {
      check('02b. NON-ROOT: Owner leaf STILL ALIVE per /proc after OLD stop (the false assurance)', leaf > 0 && isAlive(leaf), `leaf pid=${leaf} cmdline="${cmdlineOf(leaf).slice(0, 80)}"`);
      check('02c. NON-ROOT: socket still CONNECTED after OLD stop', (await socketState(fx.sock)) === 'CONNECTED', 'Owner still answers');
    }
    // Cleanup the survivors (non-root case) by verified exact PID.
    const after = snapshotTree(fx.proc.pid as number);
    const liveBefore = [...snap.keys()].filter((p) => isAlive(p));
    const left = await cleanupSnapshot(snap);
    check('02d. survivors cleaned up by verified exact-PID kill', left.length === 0 && liveBefore.every((p) => !isAlive(p)), left.length ? `left=${left.join(',')}` : `${liveBefore.length} survivors killed`);
    void after;
  } finally {
    cleanupBase(fx.base);
  }
  sweepTracked('§02');
}

// ═══ 03. foreign decoy outside the tree survives ═══════════════════════

if (!sudoChainAvailable) {
  check('03. foreign decoy (SKIPPED — no passwordless sudo to authowner)', true, 'skipped');
} else {
  const decoy = spawn('bash', ['-c', 'exec -a "scripts/authz-owner.mts /tmp/decoy-not-owned" sleep 60'], { stdio: 'ignore', detached: true });
  trackedPids.add(decoy.pid as number);
  const fx = await startPrebroadcastOwnerFixture('s03');
  try {
    await sleep(500);
    const decoyPid = decoy.pid as number;
    check('03a. decoy is alive before stop', isAlive(decoyPid), `decoy pid=${decoyPid}`);
    check('03b. decoy cmdline matches the OLD broad pattern (old code would have killed it)', cmdlineOf(decoyPid).includes('scripts/authz-owner.mts'), cmdlineOf(decoyPid));
    check('03c. decoy is in a DIFFERENT process group from the chain', processGroupId(decoyPid) !== fx.proc.pid, `decoy pgrp=${processGroupId(decoyPid)} chain pgid=${fx.proc.pid}`);
    const { leaf } = await waitForLeaf(fx.proc.pid as number);
    const res = await stopSpawnedOwner(fx.proc, { expect: OWNER_SCRIPT });
    check('03d. owned chain stops (treeDead && verified)', res.treeDead === true && res.verified === true, `treeDead=${res.treeDead} verified=${res.verified}`);
    await sleep(300);
    check('03e. owned Owner leaf is dead', leaf > 0 && !isAlive(leaf), `leaf pid=${leaf}`);
    check('03f. DECOY IS STILL ALIVE after stop (foreign process untouched)', isAlive(decoyPid), `decoy pid=${decoyPid}`);
    check('03g. decoy still matches the OLD broad pattern (spared, not missed)', cmdlineOf(decoyPid).includes('scripts/authz-owner.mts'), cmdlineOf(decoyPid));
  } finally {
    await stopSpawnedOwner(decoy);
    await sleep(200);
    check('03h. decoy cleaned up by its own handle', !isAlive(decoy.pid as number), `decoy pid=${decoy.pid}`);
    cleanupBase(fx.base);
  }
  sweepTracked('§03');
}

// ═══ 04. detached / non-descendant process untouched ════════════════════

{
  // A detached sleep in its own group + a non-detached sleep child of
  // this runner: neither is a descendant of any Owner chain.
  const outsider = spawn('sleep', ['60'], { stdio: 'ignore', detached: true });
  trackedPids.add(outsider.pid as number);
  const child = spawn('sleep', ['60'], { stdio: 'ignore' });
  trackedPids.add(child.pid as number);
  try {
    await sleep(400);
    const outPid = outsider.pid as number;
    const childPid = child.pid as number;
    check('04a. outsider + child alive before', isAlive(outPid) && isAlive(childPid), `outsider=${outPid} child=${childPid}`);
    if (!sudoChainAvailable) {
      check('04b. chain stop beside outsiders (SKIPPED — no passwordless sudo to authowner)', true, 'skipped');
      check('04c. outsider untouched (SKIPPED — no chain ran)', true, 'skipped');
    } else {
      const fx = await startPrebroadcastOwnerFixture('s04');
      try {
        const { leaf } = await waitForLeaf(fx.proc.pid as number);
        const res = await stopSpawnedOwner(fx.proc, { expect: OWNER_SCRIPT });
        check('04b. owned chain stops beside the outsiders', res.treeDead === true && res.verified === true && leaf > 0 && !isAlive(leaf), `treeDead=${res.treeDead} leaf=${leaf}`);
        await sleep(300);
        check('04c. detached outsider UNTOUCHED by the chain stop', isAlive(outPid), `outsider pid=${outPid}`);
        check('04d. non-detached child UNTOUCHED by the chain stop', isAlive(childPid), `child pid=${childPid}`);
        check('04e. runner itself unharmed', isAlive(process.pid), `runner pid=${process.pid}`);
      } finally {
        cleanupBase(fx.base);
      }
    }
  } finally {
    try { outsider.kill('SIGKILL'); } catch { /* gone */ }
    try { child.kill('SIGKILL'); } catch { /* gone */ }
    await sleep(200);
    check('04f. outsiders cleaned up by their own handles', !isAlive(outsider.pid as number) && !isAlive(child.pid as number), `outsider=${outsider.pid} child=${child.pid}`);
  }
  sweepTracked('§04');
}

// ═══ 05. orphan / reparented child fails safe ═══════════════════════════

if (!sudoChainAvailable) {
  check('05. orphan fail-safe (SKIPPED — no passwordless sudo to authowner)', true, 'skipped');
} else {
  const fx = await startPrebroadcastOwnerFixture('s05');
  try {
    const { leaf, snap } = await waitForLeaf(fx.proc.pid as number);
    trackSnapshot(snap);
    check('05a. leaf alive before the middle dies', leaf > 0 && isAlive(leaf), `leaf pid=${leaf}`);
    // Kill sudo directly: its DIRECT child (npm) reparents to init; the
    // leaf does NOT reparent — its own parent (the tsx wrapper) is
    // still alive, so the leaf stays deep in the orphaned subtree,
    // unreachable from the dead handle. (An earlier draft asserted
    // ppidOf(leaf) === 1; that is wrong — only the top of the orphaned
    // subtree reparents.)
    try { process.kill(fx.proc.pid as number, 'SIGKILL'); } catch { /* already dead */ }
    await sleep(800);
    check('05b. sudo handle is dead', fx.proc.exitCode !== null || fx.proc.signalCode !== null, `exitCode=${fx.proc.exitCode} signalCode=${fx.proc.signalCode}`);
    const topOrphan = [...snap.values()].find((i) => i.ppid === (fx.proc.pid as number));
    check('05c. sudo’s direct child reparented to an external reaper (PPID 1 or user systemd subreaper) and STILL ALIVE', topOrphan !== undefined && isExternalReaper(ppidOf(topOrphan.pid)) && isAlive(topOrphan.pid), `top orphan pid=${topOrphan?.pid} ppid=${topOrphan ? ppidOf(topOrphan.pid) : -1}`);
    check('05c2. leaf is STILL ALIVE inside the orphaned subtree (its parent is a live snapshot PID, not init)', leaf > 0 && isAlive(leaf) && snap.has(ppidOf(leaf)), `leaf pid=${leaf} ppid=${ppidOf(leaf)}`);
    const res = await stopSpawnedOwner(fx.proc, { expect: OWNER_SCRIPT });
    check('05d. stop on the dead handle reports unverified + ambiguous + treeDead=false', res.verified === false && res.ambiguous === true && res.treeDead === false, `verified=${res.verified} ambiguous=${res.ambiguous} treeDead=${res.treeDead}`);
    check('05e. NO signal was sent for the unverified tree (neither path)', res.signaledViaSudo.length === 0 && res.signaledDirect.length === 0, `signaledViaSudo=${res.signaledViaSudo.join(',')} signaledDirect=${res.signaledDirect.join(',')}`);
    check('05f. reparented leaf is STILL ALIVE (fail-safe: never signalled blindly)', leaf > 0 && isAlive(leaf), `leaf pid=${leaf}`);
    const left = await cleanupSnapshot(snap);
    check('05g. orphan cleaned up by verified exact-PID kill in test cleanup', left.length === 0 && leaf > 0 && !isAlive(leaf), left.length ? `left=${left.join(',')}` : 'clean');
  } finally {
    cleanupBase(fx.base);
  }
  sweepTracked('§05');
}

// ═══ 06. wrong marker fails safe + double-stop guard ════════════════════

if (!sudoChainAvailable) {
  check('06. wrong marker (SKIPPED — no passwordless sudo to authowner)', true, 'skipped');
} else {
  // (a) Wrong expect marker.
  const fxA = await startPrebroadcastOwnerFixture('s06a');
  try {
    const { leaf, snap } = await waitForLeaf(fxA.proc.pid as number);
    trackSnapshot(snap);
    const resA = await stopSpawnedOwner(fxA.proc, { expect: 'scripts/does-not-exist-xyz.mts' });
    check('06a. wrong marker reports unverified + ambiguous', resA.verified === false && resA.ambiguous === true, `verified=${resA.verified} ambiguous=${resA.ambiguous}`);
    check('06b. NO signal sent for the wrong-marker tree (neither path)', resA.signaledViaSudo.length === 0 && resA.signaledDirect.length === 0, `signaledViaSudo=${resA.signaledViaSudo.join(',')} signaledDirect=${resA.signaledDirect.join(',')}`);
    // v3: the wrong-marker chain stays alive on EVERY runner — v2's
    // ungated group signal killed it as root; v3 has no group signal
    // to leak through, and the helper sends nothing at all when the
    // snapshot is unverified (not even to the root handle).
    check('06c. chain is STILL ALIVE after the wrong-marker stop (any runner)', leaf > 0 && isAlive(leaf), `leaf pid=${leaf}`);
    check('06c2. sudo handle is ALSO still alive (no signal was sent to it either)', fxA.proc.exitCode === null && fxA.proc.signalCode === null, `exitCode=${fxA.proc.exitCode} signalCode=${fxA.proc.signalCode}`);
    // Clean up with a CORRECT-marker stop (the helper itself, not a raw kill).
    const resA2 = await stopSpawnedOwner(fxA.proc, { expect: OWNER_SCRIPT });
    check('06c3. the same chain dies with the CORRECT marker', leaf > 0 && !isAlive(leaf) && resA2.treeDead === true && resA2.verified === true, `treeDead=${resA2.treeDead} verified=${resA2.verified}`);
  } finally {
    cleanupBase(fxA.base);
  }
  // (b) Double-stop / PGID-recycle guard: a second stop on the dead
  // handle must not signal anything (in particular not a recycled
  // PGID), and a chain spawned right after must be unaffected.
  const fxB = await startPrebroadcastOwnerFixture('s06b');
  const { leaf: leafB } = await waitForLeaf(fxB.proc.pid as number);
  const resB1 = await stopSpawnedOwner(fxB.proc, { expect: OWNER_SCRIPT });
  check('06d. first stop kills the chain', resB1.treeDead === true && leafB > 0 && !isAlive(leafB), `treeDead=${resB1.treeDead} leaf=${leafB}`);
  const resB2 = await stopSpawnedOwner(fxB.proc, { expect: OWNER_SCRIPT });
  check('06e. second stop on the dead handle is a silent no-op (no signal, no throw)', resB2.exited === true && resB2.signaledViaSudo.length === 0 && resB2.signaledDirect.length === 0 && resB2.ambiguous === true, `exited=${resB2.exited} signaledViaSudo=${resB2.signaledViaSudo.join(',')} signaledDirect=${resB2.signaledDirect.join(',')} ambiguous=${resB2.ambiguous}`);
  const fxC = await startPrebroadcastOwnerFixture('s06c');
  try {
    const { leaf: leafC } = await waitForLeaf(fxC.proc.pid as number);
    check('06f. a chain spawned after the double-stop is alive (recycled PGID not hit)', leafC > 0 && isAlive(leafC), `leaf pid=${leafC}`);
    const resC = await stopSpawnedOwner(fxC.proc, { expect: OWNER_SCRIPT });
    check('06g. the new chain stops normally', resC.treeDead === true && resC.verified === true && leafC > 0 && !isAlive(leafC), `treeDead=${resC.treeDead} verified=${resC.verified}`);
  } finally {
    cleanupBase(fxB.base);
    cleanupBase(fxC.base);
  }
  sweepTracked('§06');
}

// ═══ 07. stale socket is really free ═══════════════════════════════════

if (!sudoChainAvailable) {
  check('07. stale socket (SKIPPED — no passwordless sudo to authowner)', true, 'skipped');
} else {
  const fx = await startPrebroadcastOwnerFixture('s07');
  try {
    const { leaf } = await waitForLeaf(fx.proc.pid as number);
    check('07a. socket CONNECTED while the Owner lives', (await socketState(fx.sock)) === 'CONNECTED', fx.sock);
    const res = await stopSpawnedOwner(fx.proc, { expect: OWNER_SCRIPT });
    check('07b. stop reports the tree dead', res.treeDead === true && res.verified === true && leaf > 0 && !isAlive(leaf), `treeDead=${res.treeDead} verified=${res.verified}`);
    check('07c. socket REFUSED once the Owner is dead', (await socketState(fx.sock)).startsWith('ERROR'), 'old Owner no longer answers');
    // Hand the socket dir back so the runner can unlink + rebind the
    // same path (it is authowner-owned 0755: traversable, not writable).
    sudo('chown', String(process.getuid()), fx.sockDir);
    try { unlinkSync(fx.sock); } catch { /* gone */ }
    let bindAfterOk = false;
    let freshAnswers = false;
    await new Promise<void>((resolve) => {
      const server = createServer((c) => { c.end('fresh-server'); });
      server.once('error', () => resolve());
      server.listen(fx.sock, () => {
        bindAfterOk = true;
        const client = connect(fx.sock);
        let data = '';
        client.on('data', (d) => { data += d.toString(); });
        client.once('end', () => { freshAnswers = data === 'fresh-server'; client.destroy(); server.close(); resolve(); });
        client.once('error', () => { server.close(); resolve(); });
        setTimeout(() => { try { client.destroy(); } catch { /* ignore */ } server.close(); resolve(); }, 3000);
      });
    });
    check('07d. the same path is bindable again after the stop', bindAfterOk, fx.sock);
    check('07e. a client reaches the FRESH server on that path (not the old Owner)', freshAnswers, 'fresh server answers with its own payload');
    try { unlinkSync(fx.sock); } catch { /* gone */ }
  } finally {
    cleanupBase(fx.base);
  }
  sweepTracked('§07');
}

// ═══ 09. timeout / permission failure kills no unverified target ═══════
// (Section number kept 09: 08 is the sweep run after every section.)

if (!sudoChainAvailable) {
  check('09. permission failure (SKIPPED — no passwordless sudo to authowner)', true, 'skipped');
} else {
  const fx = await startPrebroadcastOwnerFixture('s09');
  try {
    const { leaf } = await waitForLeaf(fx.proc.pid as number);
    // (a) The liveness lie, demonstrated: kill(pid,0) throws EPERM for
    // a LIVE foreign-UID process — so no stop decision may use it.
    let threwEperm = false;
    try { process.kill(leaf, 0); } catch (e: unknown) { threwEperm = (e as NodeJS.ErrnoException).code === 'EPERM'; }
    if (IS_ROOT) {
      check('09a. as root kill(pid,0) does NOT throw (control: no EPERM for root)', !threwEperm && isAlive(leaf), `leaf pid=${leaf}`);
    } else {
      check('09a. kill(leaf,0) throws EPERM while /proc says the leaf is ALIVE (the lie)', threwEperm && isAlive(leaf), `leaf pid=${leaf}`);
    }
    check('09b. /proc-existence liveness (the helper’s probe) reports the leaf alive', isAlive(leaf), `leaf pid=${leaf}`);
    const res = await stopSpawnedOwner(fx.proc, { expect: OWNER_SCRIPT });
    check('09c. the verified stop still kills the leaf (no unverified target touched)', res.treeDead === true && leaf > 0 && !isAlive(leaf), `treeDead=${res.treeDead} leaf=${leaf}`);
  } finally {
    cleanupBase(fx.base);
  }
}
{
  // Already-exited child: safe no-op, no throw.
    const quick = spawn('sleep', ['0.05'], { stdio: 'ignore' });
    trackedPids.add(quick.pid as number);
    await sleep(500);
    let threw = false;
    let res: Awaited<ReturnType<typeof stopSpawnedOwner>> | null = null;
    try { res = await stopSpawnedOwner(quick); } catch { threw = true; }
    check('09d. stop of an already-exited child is a no-op (no throw)', !threw && res !== null && res.exited === true, `exited=${res?.exited}`);
    // Handle with no PID at all: fail safe, no throw, no signal.
    const fake = { pid: undefined, exitCode: null, signalCode: null, kill: () => true, once: () => {}, on: () => {} } as unknown as Parameters<typeof stopSpawnedOwner>[0];
    threw = false;
    res = null;
    try { res = await stopSpawnedOwner(fake); } catch { threw = true; }
    check('09e. stop of a handle with no PID is a fail-safe no-op', !threw && res !== null && res.exited === false && res.ambiguous === true && res.signaledViaSudo.length === 0 && res.signaledDirect.length === 0, `exited=${res?.exited} ambiguous=${res?.ambiguous}`);
}
sweepTracked('§09');

// ═══ 10. in-group decoy SURVIVES the exact-PID-only stop (v3 fix) ═════
// v2 DOCUMENTED RESIDUAL, now FIXED: v2 still sent the group signal
// first, gated only on the group being the handle's own (PGID == handle
// PID), so a decoy inside that group DIED. v3 has no group signal at
// all. The decoy here is a TRUE non-descendant: the leader spawns an
// intermediate bash that backgrounds the decoy sleep and exits at once,
// so the decoy reparents to init (PPID 1) while KEEPING the leader's
// PGID — in the group, but NOT in the helper's snapshot. (The old §10
// decoy was a direct child of the leader, i.e. a descendant, so it
// would die under exact-PID-only too — correctly. This construction is
// the honest one.) A control group signal proves the decoy is in the
// group and would have died under v2.

{
  const leader = spawn('bash', ['-c', 'bash -c \'exec -a "decoy-not-owned" sleep 120 &\' ; sleep 120; wait'], { stdio: 'ignore', detached: true });
  trackedPids.add(leader.pid as number);
  await sleep(800); // intermediate bash exits; decoy reparents to init
  const snap = snapshotTree(leader.pid as number);
  trackSnapshot(snap);
  // The decoy is NOT in the snapshot: find it by /proc scan for its argv[0].
  let decoyPid = -1;
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    if (cmdlineOf(pid).startsWith('decoy-not-owned')) { decoyPid = pid; break; }
  }
  if (decoyPid > 0) trackedPids.add(decoyPid);
  const worker = [...snap.values()].find((i) => i.cmdline === 'sleep 120');
  check('10a. in-group decoy + worker alive before the stop (decoy reparented to an external reaper)', decoyPid > 0 && isAlive(decoyPid) && isExternalReaper(ppidOf(decoyPid)) && worker !== undefined && isAlive(worker.pid), `decoy=${decoyPid} ppid=${decoyPid > 0 ? ppidOf(decoyPid) : -1} worker=${worker?.pid}`);
  check('10b. decoy shares the leader process group (PGID == leader PID) but is NOT a snapshot descendant', decoyPid > 0 && processGroupId(decoyPid) === leader.pid && !snap.has(decoyPid), `decoy pgrp=${decoyPid > 0 ? processGroupId(decoyPid) : -1} leader=${leader.pid}`);
  check('10c. leader is its own process-group leader (group-signal precondition)', processGroupId(leader.pid as number) === leader.pid, `pgrp=${processGroupId(leader.pid as number)}`);
  const res = await stopSpawnedOwner(leader);
  check('10d. the in-group decoy SURVIVES the exact-PID-only stop (v2 residual fixed)', decoyPid > 0 && isAlive(decoyPid), `decoy pid=${decoyPid}`);
  check('10e. no signal was sent to the decoy (it is in neither signal list)', decoyPid > 0 && !res.signaledViaSudo.includes(decoyPid) && !res.signaledDirect.includes(decoyPid), `signaledViaSudo=${res.signaledViaSudo.join(',')} signaledDirect=${res.signaledDirect.join(',')}`);
  check('10f. NO group signal was sent at all', res.groupKilled === false, `groupKilled=${res.groupKilled}`);
  check('10g. group leader + worker are dead (verified descendants)', !isAlive(leader.pid as number) && (worker === undefined || !isAlive(worker.pid)), `leader=${leader.pid}`);
  if (decoyPid > 0 && isAlive(decoyPid)) {
    try { process.kill(decoyPid, 'SIGKILL'); } catch { /* already dead */ }
  }
  await sleep(200);
  check('10h. decoy cleaned up by its own exact PID', decoyPid <= 0 || !isAlive(decoyPid), `decoy pid=${decoyPid}`);
  sweepTracked('§10');
}

// 10-control: a group signal DOES kill the same-group decoy — proving
// it is in the group and vulnerable to group signalling (what v2 did).
{
  const leader = spawn('bash', ['-c', 'bash -c \'exec -a "decoy-not-owned" sleep 120 &\' ; sleep 120; wait'], { stdio: 'ignore', detached: true });
  trackedPids.add(leader.pid as number);
  await sleep(800);
  let decoyPid = -1;
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    if (cmdlineOf(pid).startsWith('decoy-not-owned')) { decoyPid = pid; break; }
  }
  if (decoyPid > 0) trackedPids.add(decoyPid);
  check('10i. CONTROL decoy alive before the group signal', decoyPid > 0 && isAlive(decoyPid), `decoy pid=${decoyPid}`);
  try { process.kill(-(leader.pid as number), 'SIGTERM'); } catch { /* leader dies either way */ }
  await sleep(800);
  check('10j. CONTROL: the group signal KILLS the same-group decoy (old behaviour)', decoyPid > 0 && !isAlive(decoyPid), `decoy pid=${decoyPid}`);
  check('10k. CONTROL: the group signal kills the leader too', !isAlive(leader.pid as number), `leader=${leader.pid}`);
  if (decoyPid > 0 && isAlive(decoyPid)) {
    try { process.kill(decoyPid, 'SIGKILL'); } catch { /* already dead */ }
  }
  await sleep(200);
  sweepTracked('§10-control');
}

// ═══ 11. start-failure path does not leak ════════════════════════════

if (!sudoChainAvailable) {
  check('11. start-failure no-leak (SKIPPED — no passwordless sudo to authowner)', true, 'skipped');
} else {
  // (a) Blocking non-socket file at the socket path: the Owner cannot
  // bind, ready never arrives, the best-effort stop runs, the throw lands —
  // and no chain process may survive the throw.
  let threwA = false;
  let baseA = '';
  try {
    const fx = await startPrebroadcastOwnerFixture('s11a', { blockSocketPath: true });
    baseA = fx.base; // unreachable on the throw path; kept for cleanup
    check('11a. blocked-socket start throws (ready failure)', false, 'start unexpectedly succeeded');
  } catch (e) {
    threwA = true;
    baseA = (e as unknown as { fixtureBase?: string }).fixtureBase ?? '';
    const stragglers = scanPidsWithCmdline('prebroadcast-stop-reg-');
    check('11a. blocked-socket start throws (ready failure)', threwA, 'start must throw');
    check('11b. no chain process survives the failed start (cmdline scan)', stragglers.length === 0, stragglers.length ? `stragglers=${stragglers.join(',')}` : 'none');
  }
  if (baseA) cleanupBase(baseA);
  // (b) Live chain that never reports ready: spawn a valid chain and
  // run the best-effort stop ~300 ms in — sudo is provably still
  // alive (npx startup takes seconds) and ready has not arrived —
  // then assert no chain process survives.
  let threwB = false;
  let baseB = '';
  try {
    const fxB = await startPrebroadcastOwnerFixture('s11b', { readyTimeoutMs: 300 });
    baseB = fxB.base;
    check('11c. live-but-never-ready chain: best-effort stop ran and the start threw', false, 'start unexpectedly succeeded within 300 ms');
  } catch (e) {
    threwB = true;
    baseB = (e as unknown as { fixtureBase?: string }).fixtureBase ?? '';
    check('11c. live-but-never-ready chain: best-effort stop ran and the start threw', threwB, 'fixture threw after the best-effort stop');
    const stragglers = scanPidsWithCmdline('prebroadcast-stop-reg-');
    check('11d. no chain process survives the never-ready start', stragglers.length === 0, stragglers.length ? `stragglers=${stragglers.join(',')}` : 'none');
  }
  if (baseB) cleanupBase(baseB);
  sweepTracked('§11');
}

// ═══ final sweep ═══════════════════════════════════════════════════════

sweepTracked('whole file (final)');

const failed = results.filter((r) => !r[1]).length;
console.log(`\nprebroadcast-owner-stop-regression: ${results.length - failed}/${results.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
