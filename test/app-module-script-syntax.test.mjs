/**
 * App module script syntax — the inline module script is the whole app.
 *
 * `web/prototype-v5-6.html` carries the app as one `<script type="module">`
 * block. If that block fails to parse, the browser drops the entire script:
 * no page ever renders past the static HTML, no API call ever fires, and
 * the failure is silent apart from a console SyntaxError. Nothing else in
 * the suite executes this script, so a parse break here went unnoticed
 * until a real browser run showed a static dashboard with no live data.
 *
 * These checks parse the real script — extraction plus `node --check` on
 * a `.mjs` file — for the committed source and for the built page the
 * build script produces. A text scan alone would not catch this class of
 * break; the parse is the assertion.
 *
 * Offline, no chain, no signing, no credentials.
 *
 * Run: node test/app-module-script-syntax.test.mjs
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, ok } from './helpers.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const SOURCE = join(ROOT, 'web/prototype-v5-6.html');
const BUILT = join(ROOT, 'web/dist/app.html');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

function extractModuleScript(html, label) {
  const open = html.match(/<script type="module">/);
  ok(open, `${label}: no <script type="module"> block found`);
  const start = open.index + open[0].length;
  const end = html.indexOf('</script>', start);
  ok(end > start, `${label}: module script has no closing tag`);
  return html.slice(start, end);
}

/** Parse `source` as a module with the real parser; throw with the parser's own message on failure. */
function assertParses(source, label) {
  const dir = mkdtempSync(join(tmpdir(), 'app-module-script-'));
  try {
    const file = join(dir, 'module.mjs');
    writeFileSync(file, source, 'utf8');
    const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    eq(r.status, 0, `${label}: module script must parse\n${r.stderr || ''}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Top-level declaration names in the module script, with their counts. */
function topLevelDeclarationCounts(source) {
  const counts = new Map();
  for (const line of source.split('\n')) {
    const m = line.match(/^    (let|const|var|function|class) ([A-Za-z_$][A-Za-z0-9_$]*)/);
    if (!m) continue;
    counts.set(m[2], (counts.get(m[2]) ?? 0) + 1);
  }
  return counts;
}

test('app module script parses without a syntax error', () => {
  const html = readFileSync(SOURCE, 'utf8');
  assertParses(extractModuleScript(html, 'source'), 'source');
});

test('built app page module script parses without a syntax error', () => {
  const env = {
    ...process.env,
    AGENTTRUST_PAIRING_API_BASE_URL: 'same-origin',
    AGENTTRUST_RESOURCE_API_BASE_URL: 'same-origin',
    AGENTTRUST_A2A_API_BASE_URL: 'same-origin',
  };
  const r = spawnSync(process.execPath, [join(ROOT, 'web/build.mjs')], { encoding: 'utf8', env });
  eq(r.status, 0, `web build must succeed\n${r.stderr || ''}`);
  ok(existsSync(BUILT), 'built app page must exist after the build');
  const html = readFileSync(BUILT, 'utf8');
  assertParses(extractModuleScript(html, 'built'), 'built');
});

test('app module script declares each top-level name once', () => {
  const html = readFileSync(SOURCE, 'utf8');
  const counts = topLevelDeclarationCounts(extractModuleScript(html, 'source'));
  const duplicated = [...counts.entries()].filter(([, c]) => c > 1);
  eq(
    duplicated.length,
    0,
    `duplicate top-level declarations: ${duplicated.map(([n, c]) => `${n} x${c}`).join(', ') || 'none'}`,
  );
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}\n       ${e.message.replace(/\n/g, '\n       ')}`);
  }
}
console.log(`\napp-module-script-syntax: ${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
