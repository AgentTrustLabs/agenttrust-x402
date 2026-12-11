/**
 * App module script syntax — the inline module script is the whole app.
 *
 * `web/prototype-v5-6.html` carries the app as one `<script type="module">`
 * block that imports local modules from `web/`. If the inline block or any
 * module it imports (transitively) fails to parse, the browser drops the
 * entire module graph: no page ever renders past the static HTML, no API
 * call ever fires, and the failure is silent apart from a console
 * SyntaxError. Nothing else in the suite executes this graph, so a parse
 * break here went unnoticed until a real browser run showed a static
 * dashboard with no live data.
 *
 * These checks parse the real code — extraction plus `node --check` on a
 * `.mjs` file — for the inline script and for every local module it
 * imports, in the committed source and in the built page the build script
 * produces. Import discovery uses a text scan, but a text scan alone would
 * not catch this class of break; the parse is the assertion.
 *
 * Offline, no chain, no signing, no credentials.
 *
 * Run: node test/app-module-script-syntax.test.mjs
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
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

/** Parse `source` as a module with the real parser; return the parser's message, or null. */
function parseError(source) {
  const dir = mkdtempSync(join(tmpdir(), 'app-module-script-'));
  try {
    const file = join(dir, 'module.mjs');
    writeFileSync(file, source, 'utf8');
    const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    return r.status === 0 ? null : (r.stderr || `parser exited ${r.status}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Parse `source` as a module with the real parser; throw with the parser's own message on failure. */
function assertParses(source, label) {
  const err = parseError(source);
  eq(err, null, `${label}: module script must parse\n${err || ''}`);
}

/**
 * Local (relative) import specifiers in a module's source: static imports,
 * re-exports, and dynamic `import()` with a literal specifier. Bare
 * specifiers (resolved by the page's import map) are not local files and
 * are left out.
 */
function localImportSpecifiers(source) {
  const specifiers = [];
  const patterns = [
    /(?:^|[\n;])\s*import\s+(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/g,
    /(?:^|[\n;])\s*export\s+[^'"]*?\sfrom\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const m of source.matchAll(pattern)) {
      if (m[1].startsWith('./') || m[1].startsWith('../')) specifiers.push(m[1]);
    }
  }
  return specifiers;
}

/**
 * Every local module reachable from the entry script, transitively, plus
 * any relative import that does not resolve to a real file. Resolution is
 * exact, matching browser ESM semantics: no extension guessing.
 */
function discoverLocalModules(entrySource, entryDir, entryLabel) {
  const modules = [];
  const unresolved = [];
  const visited = new Set();
  const queue = [{ source: entrySource, dir: entryDir, label: entryLabel }];
  while (queue.length > 0) {
    const { source, dir, label } = queue.shift();
    for (const specifier of localImportSpecifiers(source)) {
      const file = resolve(dir, specifier);
      if (!existsSync(file) || !statSync(file).isFile()) {
        unresolved.push(`${label} imports '${specifier}', which does not resolve to a file`);
        continue;
      }
      if (visited.has(file)) continue;
      visited.add(file);
      modules.push(file);
      queue.push({
        source: readFileSync(file, 'utf8'),
        dir: dirname(file),
        label: relative(ROOT, file),
      });
    }
  }
  return { modules, unresolved };
}

/** Every local module in the entry graph resolves and parses as JavaScript. */
function assertModuleGraphParses(entrySource, entryDir, label) {
  const { modules, unresolved } = discoverLocalModules(entrySource, entryDir, label);
  ok(modules.length > 0, `${label}: no local modules discovered from the entry script`);
  eq(unresolved.length, 0, `${label}: unresolved local imports:\n${unresolved.join('\n')}`);
  const failures = [];
  for (const file of modules) {
    const err = parseError(readFileSync(file, 'utf8'));
    if (err !== null) failures.push(`${relative(ROOT, file)} must parse as JavaScript\n${err}`);
  }
  eq(
    failures.length,
    0,
    `${label}: ${failures.length} of ${modules.length} local modules failed to parse:\n${failures.join('\n')}`,
  );
  return modules;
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

function buildApp() {
  const env = {
    ...process.env,
    AGENTTRUST_PAIRING_API_BASE_URL: 'same-origin',
    AGENTTRUST_RESOURCE_API_BASE_URL: 'same-origin',
    AGENTTRUST_A2A_API_BASE_URL: 'same-origin',
  };
  const r = spawnSync(process.execPath, [join(ROOT, 'web/build.mjs')], { encoding: 'utf8', env });
  eq(r.status, 0, `web build must succeed\n${r.stderr || ''}`);
  ok(existsSync(BUILT), 'built app page must exist after the build');
}

test('app module script parses without a syntax error', () => {
  const html = readFileSync(SOURCE, 'utf8');
  assertParses(extractModuleScript(html, 'source'), 'source');
});

test('every local module imported by the app module script parses', () => {
  const html = readFileSync(SOURCE, 'utf8');
  assertModuleGraphParses(extractModuleScript(html, 'source'), dirname(SOURCE), 'source');
});

test('built app page module script parses without a syntax error', () => {
  buildApp();
  const html = readFileSync(BUILT, 'utf8');
  assertParses(extractModuleScript(html, 'built'), 'built');
});

test('every local module imported by the built app page parses', () => {
  buildApp();
  const html = readFileSync(BUILT, 'utf8');
  assertModuleGraphParses(extractModuleScript(html, 'built'), dirname(BUILT), 'built');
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
