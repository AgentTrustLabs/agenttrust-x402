/**
 * Adversarial regression tests for the capability-free extraction harness
 * (test/vm-sandbox.mts).
 *
 * The old node:vm harness was PROVEN ESCAPABLE at all 34 call-sites: it
 * passed host-realm objects (documentStub, fetchStub, escapeHtml,
 * TESTNET_NETWORK_LABELS, setTimeout/clearTimeout, AbortController,
 * URLSearchParams) as arguments/extraGlobals and called the factory on the
 * host, so `document.constructor.constructor('return process')()` returned
 * the live host `process`. These tests prove the replacement cannot be
 * escaped the same way — and that the real extracted page functions still
 * behave identically through the new harness.
 *
 * Rules of the new harness under test:
 *   - no host object ever enters the vm (data crosses only as JSON);
 *   - every source is AST-gated before it runs (assertSafeSource);
 *   - every vm call carries a real execution timeout;
 *   - the factory is never returned to the host.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, ok, notOk } from './helpers.mjs';
import {
  CapabilityFreeSession,
  UnsafeExtractedSourceError,
  assertSafeSource,
  staticConstObject,
} from './vm-sandbox.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'web', 'prototype-v5-6.html'), 'utf8');

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function extractFunctionSource(name: string): string {
  const start = html.indexOf(`function ${name}(`);
  ok(start >= 0, `function ${name} exists`);
  let depth = 0;
  for (let j = html.indexOf('{', start); j < html.length; j++) {
    if (html[j] === '{') depth++;
    else if (html[j] === '}') {
      depth--;
      if (depth === 0) return html.slice(start, j + 1);
    }
  }
  throw new Error(`unbalanced function ${name}`);
}

// A source is rejected when assertSafeSource throws UnsafeExtractedSourceError.
const rejects = (source: string, label: string) => {
  let threw: unknown = null;
  try {
    assertSafeSource(source);
  } catch (e) {
    threw = e;
  }
  ok(threw instanceof UnsafeExtractedSourceError, `${label}: rejected (${threw instanceof Error ? threw.message : String(threw)})`);
};

const accepts = (source: string, label: string) => {
  assertSafeSource(source);
  ok(true, `${label}: accepted`);
};

// ── 1. The AST gate rejects every known escape shape ───────────────────────

test('01. the gate rejects .constructor.constructor("return process")', () => {
  rejects(`function p() { return document.constructor.constructor('return process')(); }`, 'via document');
  rejects(`function p() { return ({}).constructor.constructor('return process')(); }`, 'via object literal');
  rejects(`function p() { return escapeHtml.constructor('return process')(); }`, 'via a host function');
  rejects(`function p() { const c = this.constructor; return c('return process')(); }`, 'via this.constructor');
  rejects(`function p() { return x['constructor']['constructor']('return process')(); }`, 'via computed string keys');
});

test('02. the gate rejects __proto__ / prototype access', () => {
  rejects(`function p() { return ({}).__proto__; }`, '__proto__ read');
  rejects(`function p(o) { o.__proto__ = {}; }`, '__proto__ write');
  rejects(`function p() { return Array.prototype; }`, 'prototype read');
  rejects(`function p() { return o['__proto__']; }`, 'computed __proto__');
  rejects(`function p() { const o = { __proto__: {} }; return o; }`, '__proto__ object key');
  rejects(`function p() { return ({}).__defineGetter__('x', function () {}); }`, '__defineGetter__');
  rejects(`function p(f) { return f.caller; }`, '.caller');
  rejects(`function p() { return arguments.callee; }`, 'arguments.callee');
});

test('03. the gate rejects dynamic evaluation', () => {
  rejects(`function p() { return eval('1 + 1'); }`, 'eval');
  rejects(`function p() { return Function('return 1')(); }`, 'Function constructor');
  rejects(`function p() { return new Function('return 1')(); }`, 'new Function');
  rejects(`function p() { return globalThis.eval('1'); }`, 'globalThis.eval');
});

test('04. the gate rejects free identifiers outside the allowlist', () => {
  rejects(`function p() { return process.pid; }`, 'process');
  rejects(`function p() { return require('fs'); }`, 'require');
  rejects(`function p() { return window.location; }`, 'window');
  rejects(`function p() { return document.title; }`, 'document (not provided)');
  rejects(`function p() { return globalThis.process; }`, 'globalThis');
  rejects(`function p() { return hostFn(); }`, 'closure over a host function');
  rejects(`function p() { return Buffer.from('x'); }`, 'Buffer');
  rejects(`function p() { return module.exports; }`, 'module');
});

test('05. the gate rejects constant-true loops and forbidden syntax', () => {
  rejects(`function p() { while (true) {} }`, 'while(true)');
  rejects(`function p() { do {} while (true); }`, 'do-while(true)');
  rejects(`function p() { for (;;) {} }`, 'for(;;)');
  rejects(`class C {}`, 'class declaration');
  rejects(`function p() { return class {}; }`, 'class expression');
  rejects(`function p() { with (o) { return x; } }`, 'with');
  rejects(`import x from 'y';`, 'import');
  rejects(`function p() { return 1; } export { p };`, 'export');
  rejects(`function p() { debugger; }`, 'debugger');
  rejects(`function p() { return new XMLHttpRequest(); }`, 'new on non-allowlisted constructor');
  rejects(`function p( {`, 'syntax error');
});

test('06. the gate accepts ordinary pure page code', () => {
  accepts(`function p(s) { return String(s).replace(/[&<>\"']/g, c => ({ '&': '&amp;' }[c])); }`, 'escapeHtml-shaped');
  accepts(`function p() { const m = new Map(); m.set('a', 1); return m.get('a'); }`, 'new Map');
  accepts(`function p() { const s = new Set([1, 2]); return [...s].length; }`, 'new Set + spread');
  accepts(`function p() { return new Date(0).getTime(); }`, 'new Date');
  accepts(`async function p() { const v = await Promise.resolve(3); return v * 2; }`, 'async/await');
  accepts(`function p() { let x = 0; while (x < 10) { x++; } return x; }`, 'bounded while loop');
  accepts(`function p(o) { return o?.a?.b ?? 'dflt'; }`, 'optional chaining + ??');
  accepts(`function p() { const { a, b = 2 } = { a: 1 }; return a + b; }`, 'destructuring');
  accepts(extractFunctionSource('escapeHtml'), 'real escapeHtml source');
  accepts(extractFunctionSource('liveProofProgress'), 'real liveProofProgress source');
});

// ── 2. A session that passes the gate still cannot reach the host ──────────

test('07. a gate-passing probe cannot see host process', () => {
  // `process` is not an allowlisted free identifier, so even asking for
  // its type is rejected at session construction — stronger than a
  // runtime 'undefined'. A probe that passes the gate and reads the
  // dispatcher `this` (the only object a function can reach undeclared)
  // sees no host process either.
  let threw: unknown = null;
  try {
    new CapabilityFreeSession({
      sources: [`function probe() { return typeof process; }`],
      exports: ['probe'],
    });
  } catch (e) {
    threw = e;
  }
  ok(threw instanceof UnsafeExtractedSourceError, 'typeof process is rejected at construction');
  const s = new CapabilityFreeSession({
    sources: [`function probe() { return typeof this.process; }`],
    exports: ['probe'],
  });
  eq(s.callSync('probe', []).value, 'undefined', 'typeof this.process is undefined inside the vm');
});

test('08. a gate-passing probe cannot see host globals through the vm global', () => {
  // globalThis itself is not an allowed free identifier, so any source
  // referencing it is rejected at construction; a probe that only reads
  // its own scope sees nothing host-owned.
  rejects(`function probe() { return typeof globalThis.process; }`, 'globalThis reference');
  const s = new CapabilityFreeSession({
    sources: [
      `function probe() { return Object.keys(this).length; }`,
      `function probeThis() { return this === undefined; }`,
    ],
    exports: ['probe', 'probeThis'],
  });
  eq(s.callSync('probe', []).value, 0, 'dispatcher this has no host keys');
  eq(s.callSync('probeThis', []).value, false, 'this is the null-prototype dispatcher object, not undefined');
});

test('09. host objects smuggled as arguments are rejected, never delivered', () => {
  const s = new CapabilityFreeSession({
    sources: [`function echo(x) { return x; }`],
    exports: ['echo'],
  });
  const hostFn = () => 42;
  let threw: unknown = null;
  try {
    s.callSync('echo', [hostFn]);
  } catch (e) {
    threw = e;
  }
  ok(threw instanceof TypeError, 'a host function argument throws TypeError');
  threw = null;
  try {
    s.callSync('echo', [[hostFn]]);
  } catch (e) {
    threw = e;
  }
  ok(threw instanceof TypeError, 'a host function nested in an array throws TypeError');
  threw = null;
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  try {
    s.callSync('echo', [cyclic]);
  } catch (e) {
    threw = e;
  }
  ok(threw instanceof TypeError, 'a cyclic argument throws TypeError');
  threw = null;
  try {
    s.callSync('echo', [10n]);
  } catch (e) {
    threw = e;
  }
  ok(threw instanceof TypeError, 'a bigint argument throws TypeError');
});

test('10. argument mutation inside the vm cannot reach the host', () => {
  const s = new CapabilityFreeSession({
    sources: [`function mutate(xs) { xs.push(99); xs[0].a = 2; return xs.length; }`],
    exports: ['mutate'],
  });
  const hostArg = [{ a: 1 }];
  eq(s.callSync('mutate', [hostArg]).value, 2, 'the vm saw its own copy (length 2)');
  eq(hostArg.length, 1, 'the host array was not mutated');
  eq(hostArg[0].a, 1, 'the host object was not mutated');
});

test('11. a host Error crosses only as data and is revived as a vm Error', () => {
  const s = new CapabilityFreeSession({
    sources: [
      `function errMsg(e) { return e.message; }`,
      `function errIsError(e) { return e instanceof Error; }`,
      `function errName(e) { return e.name; }`,
    ],
    exports: ['errMsg', 'errIsError', 'errName'],
  });
  const err = new Error('boom');
  eq(s.callSync('errMsg', [err]).value, 'boom', 'message survives the crossing');
  eq(s.callSync('errIsError', [err]).value, true, 'revived as a real vm Error');
  eq(s.callSync('errName', [err]).value, 'Error', 'name survives the crossing');
});

test('12. vm-side shims cannot be used to reach the host', () => {
  // The same shim names the real harnesses provide (setTimeout,
  // AbortController, URLSearchParams, fetch) — defined INSIDE the vm from
  // source strings. A gate-passing probe sees them as plain vm values;
  // any constructor-escape attempt is rejected at session construction.
  const s = new CapabilityFreeSession({
    sources: [
      // fetch is not a session shim: like the real harnesses, the
      // preamble defines it inside the vm from a source string.
      `async function fetch(url) { void url; return { ok: true, json: async function () { return {}; } }; }`,
      `function probeTimeout() { return typeof setTimeout; }`,
      `function probeAbort() { const c = new AbortController(); return typeof c.signal; }`,
      `function probeParams() { const p = new URLSearchParams(); p.set('a', '1'); return p.toString(); }`,
      `function probeFetch() { return typeof fetch; }`,
    ],
    exports: ['probeTimeout', 'probeAbort', 'probeParams', 'probeFetch'],
    free: ['fetch'],
  });
  eq(s.callSync('probeTimeout', []).value, 'function', 'setTimeout is a vm function');
  eq(s.callSync('probeAbort', []).value, 'object', 'AbortController signal is a vm object');
  eq(s.callSync('probeParams', []).value, 'a=1', 'URLSearchParams works vm-side');
  eq(s.callSync('probeFetch', []).value, 'function', 'fetch is a vm function');
  rejects(
    `function probe() { return setTimeout.constructor.constructor('return process')(); }`,
    'constructor escape via setTimeout',
  );
  rejects(
    `function probe() { return AbortController.constructor('return process')(); }`,
    'constructor escape via AbortController',
  );
  rejects(
    `function probe() { return fetch.constructor.constructor('return process')(); }`,
    'constructor escape via fetch',
  );
});

test('13. a hostile source is rejected at session construction, before any code runs', () => {
  let threw: unknown = null;
  try {
    new CapabilityFreeSession({
      sources: [
        `const document = { getElementById: function () { return null; } };`,
        `function p() { return document.constructor.constructor('return process')(); }`,
      ],
      exports: ['p'],
      free: ['document'],
    });
  } catch (e) {
    threw = e;
  }
  ok(threw instanceof UnsafeExtractedSourceError, 'hostile session rejected at construction');
});

// ── 3. The execution timeout stops an infinite loop ─────────────────────────

test('14. a non-constant infinite loop is stopped by the execution timeout', () => {
  // The loop test is not a constant, so the gate allows it — but it never
  // terminates (x wraps past 1e9 back to 0). The vm timeout must stop it.
  const s = new CapabilityFreeSession({
    sources: [`function spin() { let x = 0; while (x >= 0) { x = x + 1; if (x > 1000000000) x = 0; } return x; }`],
    exports: ['spin'],
    timeoutMs: 200,
    asyncTimeoutMs: 2000,
  });
  const started = Date.now();
  let threw: unknown = null;
  try {
    s.callSync('spin', []);
  } catch (e) {
    threw = e;
  }
  const elapsed = Date.now() - started;
  // The timeout error is created inside the vm, so it is a vm-realm
  // Error: host `instanceof Error` is false across realms. Assert on the
  // message and the bounded elapsed time instead.
  ok(threw !== null && threw !== undefined, 'the spinning call threw');
  const msg = String((threw as { message?: unknown } | null)?.message ?? threw);
  ok(msg.includes('timed out'), `the throw names the timeout (${msg})`);
  ok(elapsed < 3000, `the timeout fired within a bounded time (elapsed ${elapsed}ms)`);
  notOk(msg.includes('process'), 'the thrown error carries no host value');
});

// ── 4. staticConstObject: pure static evaluation only ───────────────────────

test('15. staticConstObject evaluates literal maps and rejects everything else', () => {
  const labels = staticConstObject<Record<string, string>>(`{ mainnet: 'Mainnet', testnet: 'Testnet' }`);
  eq(labels.testnet, 'Testnet', 'literal map evaluates');
  const nested = staticConstObject<{ a: { b: number[] } }>(`{ a: { b: [1, 2, 3] } }`);
  eq(nested.a.b[2], 3, 'nested literals evaluate');
  const arr = staticConstObject<number[]>(`[1, 2, 3]`);
  eq(arr[2], 3, 'a literal array evaluates (still pure static data)');
  for (const [label, literal] of [
    ['function value', `{ a: function () {} }`],
    ['reference value', `{ a: SOME_GLOBAL }`],
    ['bare reference', `SOME_GLOBAL`],
    ['spread', `{ ...other }`],
    ['computed key', `{ ['a' + 'b']: 1 }`],
    ['method shorthand', `{ m() { return 1; } }`],
  ] as Array<[string, string]>) {
    let threw: unknown = null;
    try {
      staticConstObject(literal);
    } catch (e) {
      threw = e;
    }
    ok(threw instanceof UnsafeExtractedSourceError, `${label} is rejected`);
  }
  // The real page constant, evaluated statically — no execution.
  const start = html.indexOf('const TESTNET_NETWORK_LABELS = {');
  ok(start >= 0, 'TESTNET_NETWORK_LABELS exists in the page');
  const brace = html.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let j = brace; j < html.length; j++) {
    if (html[j] === '{') depth++;
    else if (html[j] === '}') {
      depth--;
      if (depth === 0) { end = j; break; }
    }
  }
  ok(end > brace, 'TESTNET_NETWORK_LABELS braces balance');
  const real = staticConstObject<Record<string, string>>(html.slice(brace, end + 1));
  eq(real['ccd:4221332d34e1694168c2a0c0b3fd0f27'], 'Concordium Testnet', 'real TESTNET_NETWORK_LABELS evaluates statically');
  eq(Object.keys(real).length, 1, 'real TESTNET_NETWORK_LABELS is a single-key map');
});

// ── 5. Positive control: the real extracted functions still behave ──────────

test('16. the real escapeHtml and liveProofProgress behave identically through a session', () => {
  const s = new CapabilityFreeSession({
    sources: [extractFunctionSource('escapeHtml'), extractFunctionSource('liveProofProgress')],
    exports: ['escapeHtml', 'liveProofProgress'],
  });
  eq(
    s.callSync('escapeHtml', ['<script>alert("x")</script>']).value,
    '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;',
    'escapeHtml escapes markup exactly',
  );
  eq(s.callSync('escapeHtml', ["a'b&c"]).value, 'a&#39;b&amp;c', 'escapeHtml escapes quotes and ampersands');
  const evidence = {
    available: true, observed: 'finalized', finalized: true,
    source: 'concordium-grpc', blockHash: 'a'.repeat(64),
  };
  const verified = s.callSync('liveProofProgress', [{
    state: 'finalized', finalized: true, verification: { ...evidence },
  }]).value as { percent: number | null; label: string };
  eq(verified.percent, 100, 'liveProofProgress gates verified evidence at 100%');
  eq(verified.label, 'VERIFIED FINALITY', 'liveProofProgress labels verified evidence');
  const unverified = s.callSync('liveProofProgress', [{
    state: 'finalized', finalized: true, verification: null,
  }]).value as { percent: number | null; label: string };
  eq(unverified.percent, null, 'liveProofProgress withholds the percent without evidence');
  eq(unverified.label, 'NOT VERIFIED — evidence unavailable', 'liveProofProgress labels missing evidence');
});

// ═══ runner ═════════════════════════════════════════════════════════════

let failed = 0;
let n = 0;
for (const [name, fn] of tests) {
  n++;
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}\n       ${String((e as Error)?.message ?? e).replace(/\n/g, '\n       ')}`);
  }
}
console.log(`\nvm-escape-adversarial: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
