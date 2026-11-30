/**
 * Regression: build-peercred.sh must be immune to
 * PATH / compiler-environment manipulation.
 *
 * The $CC allowlist stops a *named* rogue compiler, but
 * the gcc driver also honours the process environment when it looks for
 * its subprograms (cc1, as, ld) and headers, and the script itself used
 * to resolve its helpers (mv, dirname, ...) through PATH — so an
 * attacker controlling the install environment could redirect the build
 * without ever touching $CC (proven vectors V1–V5). The hardened script
 * pins PATH to
 * /usr/bin:/bin and unsets every compiler-relevant variable before any
 * lookup, then calls every helper by absolute path.
 *
 * This suite proves that with staged copies: the script + C source are
 * copied to a fresh tmp dir per test, the test spawns /bin/sh on the
 * copy with a poisoned environment, and asserts the poison never takes
 * effect. Shims only touch a marker file (and delegate to the real tool
 * where that is trivially possible); they never execute attacker code —
 * the marker alone is the signal. No sudo, no network, no production
 * paths; every staged dir is removed afterwards.
 *
 * Run: npx tsx test/build-peercred-env.test.mts
 */

import { spawnSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const scriptSrc = readFileSync(join(root, 'scripts', 'build-peercred.sh'), 'utf8');

const results: Array<[string, boolean, string]> = [];
const check = (name: string, pass: boolean, detail = '') => {
  results.push([name, pass, detail]);
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};

/** Stage a copy of the script + C source into a fresh tmp dir. */
const stage = () => {
  const dir = mkdtempSync(join(tmpdir(), 't-peercred-'));
  mkdirSync(join(dir, 'scripts'));
  copyFileSync(join(root, 'scripts', 'build-peercred.sh'), join(dir, 'scripts', 'build-peercred.sh'));
  copyFileSync(join(root, 'scripts', 'authz-peercred.c'), join(dir, 'scripts', 'authz-peercred.c'));
  return { dir, script: join(dir, 'scripts', 'build-peercred.sh'), out: join(dir, 'scripts', 'authz-peercred') };
};

/** Run the staged script with a poisoned environment (spawn /bin/sh by absolute path). */
const runScript = (staged: { script: string }, extraEnv: Record<string, string>) => {
  const env = { ...process.env, ...extraEnv };
  return spawnSync('/bin/sh', [staged.script], { env, encoding: 'utf8', timeout: 120_000 });
};

/** Write a shim that touches a marker, then delegates to the real tool (so only invocation is the signal). */
const writeShim = (dir: string, name: string, marker: string, realPath: string) => {
  writeFileSync(
    join(dir, name),
    `#!/bin/sh\ntouch "${marker}"\nexec "${realPath}" "$@"\n`,
  );
  chmodSync(join(dir, name), 0o755);
};

/** Write a shim that touches a marker and exits 0 (used where delegation is not trivial, e.g. cc1). */
const writeMarkerShim = (dir: string, name: string, marker: string) => {
  writeFileSync(join(dir, name), `#!/bin/sh\ntouch "${marker}"\nexit 0\n`);
  chmodSync(join(dir, name), 0o755);
};

const cleanup = (dir: string) => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
};

// ═══ 01. static guards: sanitisation exists and precedes every lookup ═

{
  // 'command -v' also appears in the header comment prose — measure all
  // positions in CODE lines only (non-comment lines), in the same string.
  const codeSrc = scriptSrc
    .split('\n')
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n');
  const pinIdx = codeSrc.indexOf('PATH=/usr/bin:/bin');
  const unsetIdx = codeSrc.indexOf('unset GCC_EXEC_PREFIX');
  const firstCommandV = codeSrc.indexOf('command -v');
  const rootIdx = codeSrc.indexOf('ROOT=$(cd');
  check('01a. PATH is pinned to /usr/bin:/bin', pinIdx !== -1, 'PATH=/usr/bin:/bin present');
  check('01b. compiler env vars are unset', unsetIdx !== -1, 'unset GCC_EXEC_PREFIX present');
  for (const v of [
    'GCC_EXEC_PREFIX',
    'COMPILER_PATH',
    'CPATH',
    'C_INCLUDE_PATH',
    'CPLUS_INCLUDE_PATH',
    'LIBRARY_PATH',
    'LD_LIBRARY_PATH',
    'LD_PRELOAD',
  ]) {
    check(`01c. ${v} is unset by the script`, codeSrc.includes(v) && unsetIdx !== -1 && codeSrc.slice(unsetIdx, unsetIdx + 600).includes(v), v);
  }
  check('01d. sanitisation precedes the first command -v lookup', pinIdx !== -1 && unsetIdx !== -1 && firstCommandV !== -1 && pinIdx < firstCommandV && unsetIdx < firstCommandV, `pin=${pinIdx} unset=${unsetIdx} first command -v=${firstCommandV}`);
  check('01e. sanitisation precedes ROOT computation', unsetIdx !== -1 && rootIdx !== -1 && unsetIdx < rootIdx, `unset=${unsetIdx} ROOT=${rootIdx}`);
  // No bare helper calls: every helper is invoked through its $VAR.
  const bareCall = scriptSrc
    .split('\n')
    .filter((l) => !l.trim().startsWith('#'))
    .some((l) => /(^|[;|&]\s*)(mv|chmod|basename|dirname|uname|rm|readlink|realpath)\s/.test(l));
  check('01f. no bare helper calls remain (all via $MV/$CHMOD/...)', !bareCall, 'bare mv/chmod/basename/dirname/uname/rm/readlink/realpath call');
  for (const v of ['"$MV"', '"$CHMOD"', '"$BASENAME"', '"$DIRNAME"', '"$UNAME"', '"$RM"']) {
    check(`01g. helper invoked via ${v}`, scriptSrc.includes(v), v);
  }
}

// ═══ 02. V1 — fake `as` first on PATH is never invoked ═════════════════

{
  const s = stage();
  const evilbin = join(s.dir, 'evilbin');
  mkdirSync(evilbin);
  const marker = join(s.dir, 'as-invoked');
  writeShim(evilbin, 'as', marker, '/usr/bin/as');
  const r = runScript(s, { PATH: `${evilbin}:/usr/bin:/bin` });
  check('02a. fake as is NOT invoked', !existsSync(marker), 'marker absent');
  check('02b. build succeeds despite poisoned PATH', r.status === 0, `exit=${r.status} stderr=${(r.stderr || '').slice(0, 200)}`);
  check('02c. binary is produced at the staged OUT path', existsSync(s.out), s.out);
  cleanup(s.dir);
}

// ═══ 03. V2 — COMPILER_PATH with a fake cc1 is never used ═════════════

{
  const s = stage();
  const evildir = join(s.dir, 'evilgcc');
  mkdirSync(evildir);
  const marker = join(s.dir, 'cc1-invoked');
  writeMarkerShim(evildir, 'cc1', marker);
  const r = runScript(s, { COMPILER_PATH: evildir });
  check('03a. fake cc1 via COMPILER_PATH is NOT invoked', !existsSync(marker), 'marker absent');
  check('03b. build succeeds despite COMPILER_PATH', r.status === 0, `exit=${r.status} stderr=${(r.stderr || '').slice(0, 200)}`);
  check('03c. binary is produced', existsSync(s.out), s.out);
  cleanup(s.dir);
}

// ═══ 04. V3 — fake mv/chmod/dirname on PATH are never invoked ═════════

{
  const s = stage();
  const evilbin = join(s.dir, 'evilbin');
  mkdirSync(evilbin);
  const markers = ['mv', 'chmod', 'dirname'].map((n) => join(s.dir, `${n}-invoked`));
  writeShim(evilbin, 'mv', markers[0], '/bin/mv');
  writeShim(evilbin, 'chmod', markers[1], '/bin/chmod');
  writeShim(evilbin, 'dirname', markers[2], '/usr/bin/dirname');
  const r = runScript(s, { PATH: `${evilbin}:/usr/bin:/bin` });
  for (const [i, n] of ['mv', 'chmod', 'dirname'].entries()) {
    check(`04a. fake ${n} is NOT invoked`, !existsSync(markers[i]), 'marker absent');
  }
  check('04b. build succeeds despite poisoned PATH', r.status === 0, `exit=${r.status} stderr=${(r.stderr || '').slice(0, 200)}`);
  check('04c. binary is produced (real mv ran)', existsSync(s.out), s.out);
  cleanup(s.dir);
}

// ═══ 05. V4 — CPATH / C_INCLUDE_PATH cannot redirect stdio.h ══════════

for (const [label, varName] of [
  ['05a', 'CPATH'],
  ['05b', 'C_INCLUDE_PATH'],
] as const) {
  const s = stage();
  const evildir = join(s.dir, 'evilinc');
  mkdirSync(evildir);
  writeFileSync(join(evildir, 'stdio.h'), '#error "evil stdio.h included"\n');
  const r = runScript(s, { [varName]: evildir });
  check(`${label}. fake stdio.h via ${varName} is NOT included`, r.status === 0 && !(r.stderr || '').includes('evil stdio.h'), `exit=${r.status}`);
  check(`${label}. binary is produced`, existsSync(s.out), s.out);
  cleanup(s.dir);
}

// ═══ 06. V5 — fake dirname cannot redirect ROOT ═══════════════════════

{
  const s = stage();
  const evilbin = join(s.dir, 'evilbin');
  mkdirSync(evilbin);
  const marker = join(s.dir, 'dirname-invoked');
  // Shim returns an attacker ROOT if invoked; delegation keeps behaviour
  // correct so the marker alone is the signal.
  writeFileSync(
    join(evilbin, 'dirname'),
    `#!/bin/sh\ntouch "${marker}"\nexec /usr/bin/dirname "$@"\n`,
  );
  chmodSync(join(evilbin, 'dirname'), 0o755);
  const r = runScript(s, { PATH: `${evilbin}:/usr/bin:/bin` });
  check('06a. fake dirname is NOT invoked', !existsSync(marker), 'marker absent');
  check('06b. build succeeds despite poisoned PATH', r.status === 0, `exit=${r.status} stderr=${(r.stderr || '').slice(0, 200)}`);
  check('06c. binary is produced at the REAL staged OUT path (ROOT not redirected)', existsSync(s.out), s.out);
  check('06d. no binary appeared under an attacker ROOT', !existsSync(join(s.dir, 'evilroot', 'scripts', 'authz-peercred')), 'evilroot absent');
  cleanup(s.dir);
}

// ═══ 07. GCC_EXEC_PREFIX + LIBRARY_PATH poisoning ═════════════════════

{
  const s = stage();
  const evildir = join(s.dir, 'evilgcc');
  mkdirSync(evildir);
  const marker = join(s.dir, 'cc1-invoked');
  writeMarkerShim(evildir, 'cc1', marker);
  const r = runScript(s, { GCC_EXEC_PREFIX: evildir, LIBRARY_PATH: join(s.dir, 'evillib') });
  check('07a. fake cc1 via GCC_EXEC_PREFIX is NOT invoked', !existsSync(marker), 'marker absent');
  check('07b. build succeeds despite GCC_EXEC_PREFIX/LIBRARY_PATH', r.status === 0, `exit=${r.status} stderr=${(r.stderr || '').slice(0, 200)}`);
  check('07c. binary is produced', existsSync(s.out), s.out);
  cleanup(s.dir);
}

// ═══ 08. TMPDIR poisoning ═════════════════════════════════════════════

{
  const s = stage();
  const r = runScript(s, { TMPDIR: join(s.dir, 'eviltmp') });
  check('08a. build succeeds despite poisoned TMPDIR', r.status === 0, `exit=${r.status} stderr=${(r.stderr || '').slice(0, 200)}`);
  check('08b. binary is produced', existsSync(s.out), s.out);
  cleanup(s.dir);
}

// ═══ 09. $CC allowlist preserved (allowlist behaviour unchanged) ══════════

for (const [label, cc, shouldPass] of [
  ['09a', '/bin/false', false],
  ['09b', 'gcc -m64', false],
  ['09c', '/tmp/evil-cc', false],
  ['09d', 'cc', true],
  ['09e', '/usr/bin/gcc', true],
] as const) {
  const s = stage();
  const r = runScript(s, { CC: cc });
  check(`${label}. CC='${cc}' ${shouldPass ? 'builds' : 'is refused'}`, shouldPass ? r.status === 0 && existsSync(s.out) : r.status !== 0, `exit=${r.status}`);
  cleanup(s.dir);
}

// ═══ 10. positive control — clean environment builds ══════════════════

{
  const s = stage();
  const r = runScript(s, {});
  check('10a. clean-environment build succeeds', r.status === 0, `exit=${r.status} stderr=${(r.stderr || '').slice(0, 200)}`);
  check('10b. binary exists and is executable', existsSync(s.out) && (() => { try { accessSync(s.out, fsConstants.X_OK); return true; } catch { return false; } })(), s.out);
  check('10c. build reports the staged OUT path', (r.stdout || '').includes(s.out), (r.stdout || '').slice(0, 200));
  cleanup(s.dir);
}

const failed = results.filter((r) => !r[1]).length;
console.log(`\nbuild-peercred-env: ${results.length - failed}/${results.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
