/**
 * Capability-free execution harness for extracted page code.
 *
 * REPLACES the old node:vm harness (commit 737976a), which was PROVEN
 * ESCAPABLE at all 34 call-sites: it passed host-realm objects
 * (documentStub, fetchStub, escapeHtml, setTimeout, AbortController,
 * URLSearchParams, ...) into the vm context and called the factory on the
 * host, so `document.constructor.constructor('return process')()` returned
 * the live host `process`. Its 5 s timeout also applied only to factory
 * creation, not execution, and `Object.freeze(context)` froze nothing the
 * sandboxed code could reach. None of those claims survive here.
 *
 * NEW THREAT MODEL — capability-free by construction:
 *   1. NO host value ever enters the vm context. The context is created
 *      from an empty object. Data crosses the boundary ONLY as JSON
 *      strings: the host embeds arguments as JSON string literals in the
 *      dispatched source, and results leave as JSON strings produced
 *      inside the vm. Functions, Errors (revived, see below), Maps,
 *      class instances, and every other host object are unrepresentable
 *      across the boundary — the session rejects host functions,
 *      symbols, and bigints in arguments outright.
 *   2. STUBS LIVE INSIDE THE VM. document/fetch/apiJsonTimeout, the
 *      virtual timers, AbortController, and URLSearchParams are all
 *      defined from SOURCE STRINGS inside the context. They read and
 *      write vm-side state (`__state`, `__dom`, `__counters`), which the
 *      host syncs in as JSON before a call and reads back as a JSON
 *      snapshot after it. A stub can therefore never hand the page code
 *      a host object to climb out through.
 *   3. EVERY source is AST-checked BEFORE it runs (see the allowlist
 *      below). Execution uses `vm.runInContext` with a real timeout on
 *      EVERY call — including the execution itself, not just factory
 *      creation — and async calls are additionally bounded by a
 *      host-side wall-clock deadline. NOTE: a vm promise awaited
 *      directly from the host deadlocks (the host continuation registers
 *      on the vm promise, but the vm promise only resolves when the vm
 *      microtask queue drains, and that queue drains on host microtask
 *      turns the suspended await never yields — verified empirically:
 *      `await Promise.race([vmPromise, timer])` hangs forever, while
 *      one bare `await Promise.resolve()` lets the same promise settle).
 *      `callAsync` therefore records settlement via `.then` and pumps
 *      the host microtask queue until the call settles or the deadline
 *      passes, yielding to the event loop regularly. A call that times
 *      out (dispatch timeout or async deadline) closes the session for
 *      further execution — see the async bound below.
 *   4. `codeGeneration: { strings: false, wasm: false }` stays on, so
 *      code inside the vm cannot compile further code from strings.
 *
 * ASYNC BOUND (verified, not assumed): a vm-realm loop that yields
 * (`while (cond) { await ...; }` with a never-false condition) is
 * stopped, not merely waited out. The vm timeout bounds the microtask
 * drain inside each `runInContext` dispatch, so a loop that yields only
 * through already-resolved promises is terminated by the dispatch
 * timeout: the dispatch throws after the configured timeout, and no
 * continuation of the loop was observed to run afterwards — host timers
 * fire on schedule, host microtask turns complete promptly, and a later
 * bare `runInContext` in the same context returns at once. A loop
 * suspended on a harness-controlled stub (virtual timer, fetch
 * delivery) advances only when the host delivers, so it is stopped by
 * the host-side wall-clock deadline instead. On either timeout the
 * session closes: every further execution entry point (`callSync`,
 * `callAsync`, `control`, timer advance, `setState`) refuses
 * immediately without running guest code, and no pending stub
 * resolution is ever delivered — the close removes the only resumption
 * path (a further `runInContext` in this context) and the only delivery
 * path, so the loop cannot run again. `snapshot()` stays available as a
 * read-only observation: it runs the preamble snapshot reader under the
 * vm timeout, so a spin resumed during a snapshot read would itself be
 * bounded by that timeout and the session would stay closed for
 * execution. The AST gate rejects constant-true loops and `for (;;)`;
 * the page source is reviewed as code (it remains a trust boundary). A
 * vm-realm escape (`({}).constructor.constructor(...)`) yields only the
 * VM-realm Function, which cannot compile strings (rule 4) and has no
 * host globals to reach — that path is closed by construction, not by
 * luck.
 *
 * AST ALLOWLIST + REJECTION RULES (enforced by assertSafeSource):
 *   Allowed: function/arrow/async declarations and expressions, var/let/
 *   const, literals (incl. template + regex), object/array literals,
 *   spread, destructuring, member access (incl. computed with any key),
 *   calls, `new` on allowlisted constructors only (Map, Set, WeakMap,
 *   WeakSet, Error + error subtypes, Promise, Date, RegExp, URL,
 *   URLSearchParams, AbortController, or a locally declared function),
 *   control flow (if/switch/try/catch/throw/for/for-in/for-of/while/
 *   do-while with a non-constant test), await, yield, delete, `in`,
 *   `instanceof`, `typeof`, `void`, labels, getters/setters in object
 *   literals, `this` (bound to a null-prototype object by the
 *   dispatcher, never the vm global).
 *   Free identifiers must resolve to: a binding declared in the same
 *   source, a session-provided name (the session's `free` list, its
 *   `exports`, its `data` names, `__state`, and the timer/shim names),
 *   or a safe global: JSON, Math, Object, Array, String, Number,
 *   Boolean, BigInt, Symbol, Map, Set, WeakMap, WeakSet, Promise,
 *   Error, TypeError, RangeError, SyntaxError, ReferenceError,
 *   EvalError, URIError, AggregateError, Date, RegExp, ArrayBuffer,
 *   DataView, typed arrays, Intl, isNaN, isFinite, parseInt,
 *   parseFloat, decodeURI, decodeURIComponent, encodeURI,
 *   encodeURIComponent, escape, unescape, undefined, NaN, Infinity,
 *   arguments.
 *   Rejected, always: `eval` / `Function` as identifiers; property
 *   access or object keys named `constructor`, `__proto__`, `prototype`,
 *   `__defineGetter__`, `__defineSetter__`, `__lookupGetter__`,
 *   `__lookupSetter__`, `caller`, `callee` (literal or computed-string);
 *   `while (true)` / `do … while (true)` / `for (;;)`; module syntax
 *   (import/export); class declarations/expressions; `with`;
 *   `import.meta` / `new.target` / `super`; `debugger`; any syntax
 *   error. Anything not on the allowlist fails closed: the session
 *   throws at construction and no code runs.
 *
 * DATA CROSSING NOTES: arguments and results are JSON, with three
 * faithful exceptions encoded as markers and revived inside the vm:
 * `NaN` / `±Infinity` (`{__number: 'NaN' | 'Infinity' | '-Infinity'}`),
 * `undefined` (`{__undefined: true}`), and host `Error` arguments
 * (revived as real vm `Errors`, name + message preserved, so
 * `err.message` reads work). Everything else follows JSON: -0 → 0.
 * Returned values must be JSON-serializable; a vm `NaN` result
 * stringifies to null, and Maps/Sets/functions in a return value
 * stringify to `{}`/are dropped.
 */

import vm from 'node:vm';
import * as ts from 'typescript';

export const VM_TIMEOUT_MS = 5_000;
export const VM_ASYNC_TIMEOUT_MS = 5_000;

export class UnsafeExtractedSourceError extends Error {}

/** Safe globals a checked source may reference without declaration. */
const SAFE_GLOBALS = new Set([
  'JSON', 'Math', 'Object', 'Array', 'String', 'Number', 'Boolean',
  'BigInt', 'Symbol', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise',
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError',
  'EvalError', 'URIError', 'AggregateError', 'Date', 'RegExp',
  'ArrayBuffer', 'DataView', 'Int8Array', 'Uint8Array',
  'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array',
  'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array',
  'BigUint64Array', 'Intl', 'isNaN', 'isFinite', 'parseInt',
  'parseFloat', 'decodeURI', 'decodeURIComponent', 'encodeURI',
  'encodeURIComponent', 'escape', 'unescape', 'undefined', 'NaN',
  'Infinity', 'arguments',
]);

/** Property names that can climb to a constructor. Never readable/writable. */
const DENIED_PROPS = new Set([
  'constructor', '__proto__', 'prototype', '__defineGetter__',
  '__defineSetter__', '__lookupGetter__', '__lookupSetter__',
  'caller', 'callee',
]);

/** Constructors `new X()` may target (plus any locally declared function). */
const ALLOWED_NEW = new Set([
  'Map', 'Set', 'WeakMap', 'WeakSet', 'Error', 'TypeError',
  'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError',
  'URIError', 'AggregateError', 'Promise', 'Date', 'RegExp', 'URL',
  'URLSearchParams', 'AbortController',
]);

/** Names the session shim provides (timers, AbortController, URLSearchParams). */
const SHIM_NAMES = new Set([
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'AbortController', 'URLSearchParams',
]);

const IDENT_RE = /^[A-Za-z_$][A-Za-z_$0-9]*$/;

function collectBindingNames(name: ts.BindingName, into: Set<string>): void {
  if (ts.isIdentifier(name)) {
    into.add(name.text);
    return;
  }
  for (const el of name.elements) {
    if (ts.isBindingElement(el)) collectBindingNames(el.name, into);
  }
}

/** Every name declared anywhere in the source (hoisting over-approximation: safe). */
function collectDeclaredNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node)) collectBindingNames(node.name, names);
    else if (
      (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) ||
        ts.isClassDeclaration(node) || ts.isClassExpression(node)) &&
      node.name && ts.isIdentifier(node.name)
    ) {
      names.add(node.name.text);
    } else if (ts.isCatchClause(node) && node.variableDeclaration) {
      collectBindingNames(node.variableDeclaration.name, names);
    }
    if (
      ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) || ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node) ||
      ts.isConstructorDeclaration(node)
    ) {
      for (const p of node.parameters) collectBindingNames(p.name, names);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

/** True when this Identifier node is a variable reference (not a declaration/property/label). */
function isReference(id: ts.Identifier): boolean {
  const p = id.parent;
  if (!p) return true;
  if (ts.isPropertyAccessExpression(p) && p.name === id) return false;
  if (ts.isPropertyAssignment(p) && p.name === id) return false;
  if (ts.isPropertyDeclaration(p) && p.name === id) return false;
  if (ts.isMethodDeclaration(p) && p.name === id) return false;
  if (ts.isGetAccessorDeclaration(p) && p.name === id) return false;
  if (ts.isSetAccessorDeclaration(p) && p.name === id) return false;
  if (ts.isPropertySignature(p) && p.name === id) return false;
  if (ts.isMethodSignature(p) && p.name === id) return false;
  if (
    (ts.isVariableDeclaration(p) || ts.isFunctionDeclaration(p) ||
      ts.isFunctionExpression(p) || ts.isClassDeclaration(p) ||
      ts.isClassExpression(p) || ts.isEnumDeclaration(p)) && p.name === id
  ) return false;
  if (ts.isBindingElement(p) && p.propertyName === id) return false;
  if (ts.isLabeledStatement(p) && p.label === id) return false;
  if ((ts.isBreakStatement(p) || ts.isContinueStatement(p)) && p.label === id) return false;
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) return false;
  if (ts.isQualifiedName(p)) return false;
  return true;
}

function propNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  if (ts.isNumericLiteral(name)) return name.text;
  return null;
}

function checkDeniedProp(text: string | null, where: string): void {
  if (text !== null && DENIED_PROPS.has(text)) {
    throw new UnsafeExtractedSourceError(`denied property '${text}' (${where})`);
  }
}

/**
 * Parse `source` as plain JavaScript and enforce the AST allowlist.
 * `free` is the set of additional identifiers the source may reference
 * (session-provided names). Throws UnsafeExtractedSourceError; never
 * executes anything.
 */
export function assertSafeSource(
  source: string,
  free: ReadonlySet<string> | readonly string[] = [],
): void {
  const freeSet = free instanceof Set ? free : new Set(free);
  const sf = ts.createSourceFile(
    'extracted.js', source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS,
  );
  const parseDiags = (sf as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics;
  if (parseDiags && parseDiags.length > 0) {
    const first = parseDiags[0];
    throw new UnsafeExtractedSourceError(
      `syntax error: ${ts.flattenDiagnosticMessageText(first.messageText, ' ')}`,
    );
  }
  const declared = collectDeclaredNames(sf);
  const fail = (msg: string): never => {
    throw new UnsafeExtractedSourceError(msg);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ||
      ts.isExportAssignment(node) || ts.isImportEqualsDeclaration(node)) {
      fail('module syntax (import/export) is not allowed in extracted code');
    }
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      fail('class declarations are not allowed in extracted code');
    }
    if (ts.isWithStatement(node)) fail('`with` is not allowed in extracted code');
    if (node.kind === ts.SyntaxKind.MetaProperty) fail('import.meta / new.target is not allowed');
    if (node.kind === ts.SyntaxKind.SuperKeyword) fail('`super` is not allowed');
    if (node.kind === ts.SyntaxKind.DebuggerStatement) fail('`debugger` is not allowed');
    if (ts.isWhileStatement(node)) {
      if (node.expression.kind === ts.SyntaxKind.TrueKeyword) {
        fail('constant-true loop is not allowed (unbounded execution)');
      }
    }
    if (ts.isDoStatement(node)) {
      if (node.expression.kind === ts.SyntaxKind.TrueKeyword) {
        fail('constant-true loop is not allowed (unbounded execution)');
      }
    }
    if (ts.isForStatement(node) && !node.condition) {
      fail('`for (;;)` is not allowed (unbounded execution)');
    }
    if (ts.isPropertyAccessExpression(node)) {
      checkDeniedProp(node.name.text, 'member access');
    }
    if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)) {
      checkDeniedProp(node.argumentExpression.text, 'computed member access');
    }
    if (
      ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node) ||
      ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) || ts.isShorthandPropertyAssignment(node) ||
      ts.isPropertySignature(node) || ts.isMethodSignature(node)
    ) {
      checkDeniedProp(propNameText(node.name), 'object key');
    }
    if (ts.isNewExpression(node)) {
      const callee = node.expression;
      if (!ts.isIdentifier(callee) || (!ALLOWED_NEW.has(callee.text) && !declared.has(callee.text))) {
        fail('`new` is only allowed on allowlisted constructors or locally declared functions');
      }
    }
    if (ts.isIdentifier(node) && isReference(node)) {
      const text = node.text;
      if (text === 'eval' || text === 'Function') {
        fail(`identifier '${text}' (dynamic evaluation) is not allowed`);
      }
      if (!declared.has(text) && !freeSet.has(text) && !SAFE_GLOBALS.has(text)) {
        fail(`free identifier '${text}' is not allowlisted`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

/**
 * Evaluate an object/array literal WITHOUT executing it: the literal is
 * parsed and walked, and only literal values (strings, numbers, booleans,
 * null, nested literals) are materialised. Anything else — function
 * values, references, spreads, computed keys, method/getter definitions —
 * throws. Used for `const X = {...}` maps extracted from the page.
 */
export function staticConstObject<T>(literal: string): T {
  const sf = ts.createSourceFile(
    'literal.js', `const __v = ${literal};`, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS,
  );
  const parseDiags = (sf as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics;
  if (parseDiags && parseDiags.length > 0) {
    throw new UnsafeExtractedSourceError(
      `const literal syntax error: ${ts.flattenDiagnosticMessageText(parseDiags[0].messageText, ' ')}`,
    );
  }
  const build = (node: ts.Node): unknown => {
    if (ts.isStringLiteral(node)) return node.text;
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (node.kind === ts.SyntaxKind.NullKeyword) return null;
    if (ts.isIdentifier(node) && node.text === 'undefined') return undefined;
    if (ts.isPrefixUnaryExpression(node) && ts.isNumericLiteral(node.operand)) {
      const n = Number(node.operand.text);
      if (node.operator === ts.SyntaxKind.MinusToken) return -n;
      if (node.operator === ts.SyntaxKind.PlusToken) return n;
    }
    if (ts.isObjectLiteralExpression(node)) {
      const out: Record<string, unknown> = {};
      for (const prop of node.properties) {
        if (!ts.isPropertyAssignment(prop)) {
          throw new UnsafeExtractedSourceError('const literal: only plain key: value properties are allowed');
        }
        const key = propNameText(prop.name);
        if (key === null) {
          throw new UnsafeExtractedSourceError('const literal: computed keys are not allowed');
        }
        checkDeniedProp(key, 'const literal key');
        out[key] = build(prop.initializer);
      }
      return out;
    }
    if (ts.isArrayLiteralExpression(node)) {
      return node.elements.map((el) => {
        if (ts.isOmittedExpression(el) || ts.isSpreadElement(el)) {
          throw new UnsafeExtractedSourceError('const literal: holes and spreads are not allowed');
        }
        return build(el);
      });
    }
    throw new UnsafeExtractedSourceError(`const literal: unsupported node ${ts.SyntaxKind[node.kind]}`);
  };
  let found: ts.VariableDeclaration | null = null;
  const find = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && !found) found = node;
    ts.forEachChild(node, find);
  };
  find(sf);
  if (!found || !found.initializer) {
    throw new UnsafeExtractedSourceError('const literal: no initializer found');
  }
  return build(found.initializer) as T;
}

/** JSON replacer: host Errors / non-finite numbers / undefined cross as revivable markers. */
function errorReplacer(_key: string, value: unknown): unknown {
  if (value instanceof Error) {
    return { __error: true, name: value.name, message: value.message };
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return { __number: Number.isNaN(value) ? 'NaN' : value > 0 ? 'Infinity' : '-Infinity' };
  }
  if (value === undefined) return { __undefined: true };
  return value;
}

function assertJsonArgs(args: readonly unknown[]): void {
  // A DAG with shared references is NOT cyclic: JSON.stringify duplicates
  // shared nodes and throws only on a true cycle. Track the current
  // path (add on entry, remove on exit), not a global seen set — the
  // old version flagged shared fixtures as cyclic.
  const path = new Set<object>();
  const check = (v: unknown): void => {
    if (typeof v === 'function') throw new TypeError('host functions cannot cross into the capability-free session');
    if (typeof v === 'symbol') throw new TypeError('symbols cannot cross into the capability-free session');
    if (typeof v === 'bigint') throw new TypeError('bigints cannot cross into the capability-free session (use strings)');
    if (v !== null && typeof v === 'object') {
      if (path.has(v as object)) throw new TypeError('cyclic arguments cannot cross into the capability-free session');
      path.add(v as object);
      try {
        if (Array.isArray(v)) v.forEach(check);
        else if (!(v instanceof Error)) Object.values(v as Record<string, unknown>).forEach(check);
      } finally {
        path.delete(v as object);
      }
    }
  };
  args.forEach(check);
}

/** Session prologue: state, revive, dispatchers, virtual timers, AbortController, URLSearchParams. */
const SESSION_PROLOGUE = `
globalThis.__state = {};
globalThis.__revive = function (v) {
  if (v !== null && typeof v === 'object') {
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) v[i] = globalThis.__revive(v[i]);
      return v;
    }
    if (v.__undefined === true) return undefined;
    if (typeof v.__number === 'string') {
      if (v.__number === 'NaN') return NaN;
      if (v.__number === 'Infinity') return Infinity;
      if (v.__number === '-Infinity') return -Infinity;
    }
    if (v.__error === true && typeof v.message === 'string') {
      const e = new Error(v.message);
      if (typeof v.name === 'string') e.name = v.name;
      return e;
    }
    const keys = Object.keys(v);
    for (let i = 0; i < keys.length; i++) v[keys[i]] = globalThis.__revive(v[keys[i]]);
    return v;
  }
  return v;
};
globalThis.__safeSnapshot = function () {
  try {
    return JSON.parse(globalThis.__takeSnapshot());
  } catch (e) {
    return {};
  }
};
globalThis.__callSync = function (name, argsJson) {
  const fn = globalThis.__fns[name];
  if (typeof fn !== 'function') return JSON.stringify({ ok: false, error: 'unknown function: ' + name });
  let args;
  try {
    args = globalThis.__revive(JSON.parse(argsJson));
  } catch (e) {
    return JSON.stringify({ ok: false, error: 'bad args: ' + (e && e.message) });
  }
  let value;
  try {
    value = fn.apply(Object.create(null), args);
  } catch (e) {
    return JSON.stringify({ ok: false, error: (e && e.message) || String(e) });
  }
  if (value !== null && typeof value === 'object' && typeof value.then === 'function') {
    return JSON.stringify({ ok: false, error: 'async function called via callSync: ' + name });
  }
  try {
    return JSON.stringify({ ok: true, value: value, args: args, snapshot: globalThis.__safeSnapshot() });
  } catch (e) {
    return JSON.stringify({ ok: false, error: 'unserializable result: ' + (e && e.message) });
  }
};
globalThis.__callAsync = async function (name, argsJson) {
  const fn = globalThis.__fns[name];
  if (typeof fn !== 'function') return JSON.stringify({ ok: false, error: 'unknown function: ' + name });
  let args;
  try {
    args = globalThis.__revive(JSON.parse(argsJson));
  } catch (e) {
    return JSON.stringify({ ok: false, error: 'bad args: ' + (e && e.message) });
  }
  let value;
  try {
    value = await fn.apply(Object.create(null), args);
  } catch (e) {
    return JSON.stringify({ ok: false, error: (e && e.message) || String(e) });
  }
  try {
    return JSON.stringify({ ok: true, value: value, args: args, snapshot: globalThis.__safeSnapshot() });
  } catch (e) {
    return JSON.stringify({ ok: false, error: 'unserializable result: ' + (e && e.message) });
  }
};
globalThis.__setState = function (json) {
  globalThis.__state = JSON.parse(json);
};
globalThis.__takeSnapshot = function () {
  try {
    return JSON.stringify(typeof __snapshot === 'function' ? __snapshot() : {});
  } catch (e) {
    return JSON.stringify({ __snapshotError: (e && e.message) || String(e) });
  }
};
const __timers = new Map();
let __timerSeq = 0;
let __nowMs = 0;
function setTimeout(fn, ms) {
  const id = ++__timerSeq;
  __timers.set(id, { fn: fn, at: __nowMs + (typeof ms === 'number' ? ms : 0), repeat: false, ms: 0 });
  return id;
}
function clearTimeout(id) {
  __timers.delete(id);
}
function setInterval(fn, ms) {
  const id = ++__timerSeq;
  __timers.set(id, { fn: fn, at: __nowMs + (typeof ms === 'number' ? ms : 0), repeat: true, ms: (typeof ms === 'number' ? ms : 0) });
  return id;
}
function clearInterval(id) {
  __timers.delete(id);
}
globalThis.__advanceTimers = function (msJson) {
  const ms = JSON.parse(msJson);
  __nowMs += ms;
  let fired = 0;
  for (let guard = 0; guard < 10000; guard++) {
    let nextId = 0;
    let nextAt = Infinity;
    __timers.forEach(function (t, id) {
      if (t.at <= __nowMs && t.at < nextAt) { nextAt = t.at; nextId = id; }
    });
    if (nextId === 0) break;
    const t = __timers.get(nextId);
    if (!t.repeat) __timers.delete(nextId);
    else t.at = __nowMs + t.ms;
    fired++;
    t.fn();
  }
  return JSON.stringify({ fired: fired });
};
function AbortController() {
  const signal = {
    aborted: false,
    reason: undefined,
    addEventListener: function () {},
    removeEventListener: function () {},
    dispatchEvent: function () { return false; },
  };
  this.signal = signal;
  this.abort = function (reason) {
    signal.aborted = true;
    signal.reason = reason;
  };
}
function URLSearchParams(init) {
  const pairs = [];
  const decode = function (s) { return decodeURIComponent(s.replace(/\\+/g, ' ')); };
  const encode = function (s) { return encodeURIComponent(s).replace(/%20/g, '+'); };
  if (typeof init === 'string') {
    const qs = init.charAt(0) === '?' ? init.slice(1) : init;
    if (qs !== '') {
      const parts = qs.split('&');
      for (let i = 0; i < parts.length; i++) {
        const eq = parts[i].indexOf('=');
        if (eq >= 0) pairs.push([decode(parts[i].slice(0, eq)), decode(parts[i].slice(eq + 1))]);
        else if (parts[i] !== '') pairs.push([decode(parts[i]), '']);
      }
    }
  }
  this.set = function (name, value) {
    let found = false;
    for (let i = pairs.length - 1; i >= 0; i--) {
      if (pairs[i][0] === name) {
        if (!found) { pairs[i][1] = String(value); found = true; }
        else pairs.splice(i, 1);
      }
    }
    if (!found) pairs.push([name, String(value)]);
  };
  this.get = function (name) {
    for (let i = 0; i < pairs.length; i++) {
      if (pairs[i][0] === name) return pairs[i][1];
    }
    return null;
  };
  this.has = function (name) { return this.get(name) !== null; };
  this.append = function (name, value) { pairs.push([name, String(value)]); };
  this.delete = function (name) {
    for (let i = pairs.length - 1; i >= 0; i--) {
      if (pairs[i][0] === name) pairs.splice(i, 1);
    }
  };
  this.toString = function () {
    const out = [];
    for (let i = 0; i < pairs.length; i++) out.push(encode(pairs[i][0]) + '=' + encode(pairs[i][1]));
    return out.join('&');
  };
}
`;

export interface CallOutcome {
  value: unknown;
  args: unknown[];
  snapshot: Record<string, unknown>;
}

export interface CapabilityFreeSessionOptions {
  /** Preamble + extracted sources, in order. Each is AST-gated. */
  sources: string[];
  /** Function names the session exposes (must be declared by the sources). */
  exports: string[];
  /** Init-time const bindings (JSON values), e.g. TESTNET_NETWORK_LABELS. */
  data?: Record<string, unknown>;
  /** Extra free identifiers (names the preamble provides: document, fetch, apiUrl, ...). */
  free?: string[];
  /**
   * Preamble functions to expose on globalThis for host-driven control
   * (fetch delivery, counter resets). Declared by the preamble as plain
   * functions; the session wires them — user sources never reference
   * `globalThis` themselves.
   */
  controls?: string[];
  /** vm timeout per runInContext call (sync slices + init). Default 5000. */
  timeoutMs?: number;
  /** Host-side wall-clock cap for async calls. Default 5000. */
  asyncTimeoutMs?: number;
}

/**
 * One capability-free vm context. The context receives NO host objects:
 * sources run from strings, arguments cross as JSON string literals,
 * results and snapshots return as JSON strings. State that must persist
 * across calls (module-level lets, caches, WeakSets) lives in the single
 * init script's scope; per-call inputs arrive via setState as JSON.
 */
export class CapabilityFreeSession {
  private readonly context: vm.Context;
  private readonly timeoutMs: number;
  private readonly asyncTimeoutMs: number;
  private lastSnapshot: Record<string, unknown> = {};
  private closed = false;
  private closeReason = '';

  constructor(opts: CapabilityFreeSessionOptions) {
    this.timeoutMs = opts.timeoutMs ?? VM_TIMEOUT_MS;
    this.asyncTimeoutMs = opts.asyncTimeoutMs ?? VM_ASYNC_TIMEOUT_MS;
    const dataNames = Object.keys(opts.data ?? {});
    for (const name of [...opts.exports, ...dataNames, ...(opts.free ?? []), ...(opts.controls ?? [])]) {
      if (!IDENT_RE.test(name) || DENIED_PROPS.has(name)) {
        throw new UnsafeExtractedSourceError(`invalid session name '${name}'`);
      }
    }
    const free = new Set<string>([
      ...SAFE_GLOBALS,
      ...SHIM_NAMES,
      ...opts.exports,
      ...dataNames,
      ...(opts.free ?? []),
      ...(opts.controls ?? []),
      '__state',
    ]);
    for (const source of opts.sources) assertSafeSource(source, free);
    const generatedFree = new Set<string>([...free, 'globalThis', '__snapshot']);
    const dataDecls = dataNames
      .map((name) => `const ${name} = JSON.parse(${JSON.stringify(JSON.stringify(opts.data?.[name] ?? null))});`)
      .join('\n');
    assertSafeSource(SESSION_PROLOGUE + '\n' + dataDecls, generatedFree);
    const fnsEntries = opts.exports.map((name) => `${name}: ${name}`).join(', ');
    const controlWires = (opts.controls ?? []).map((name) => `globalThis.${name} = ${name};`).join('\n');
    const epilogue = `globalThis.__fns = { ${fnsEntries} };\n${controlWires}`;
    assertSafeSource(epilogue, generatedFree);
    const init = [SESSION_PROLOGUE, dataDecls, ...opts.sources, epilogue].join('\n');
    this.context = vm.createContext(Object.create(null), {
      name: 'capability-free-extracted-code',
      codeGeneration: { strings: false, wasm: false },
      microtaskMode: 'afterEvaluate',
    });
    try {
      vm.runInContext(init, this.context, { timeout: this.timeoutMs });
    } catch (e) {
      throw new Error(`capability-free session init failed: ${(e as Error)?.message ?? String(e)}`);
    }
  }

  /**
   * Close the session for further execution. A timeout means guest code
   * may still be suspended inside this context (a yielding loop, or a
   * loop waiting on a stub resolution); the only ways such code can run
   * again are a further runInContext in this context or a stub delivery,
   * and closing removes both — every execution entry point refuses, and
   * no control runs. Ordinary guest failures (a call that returns or
   * rejects normally) do NOT close the session. The first close reason
   * is kept: it names the timeout that stopped the execution.
   */
  private closeSession(reason: string): void {
    if (!this.closed) {
      this.closed = true;
      this.closeReason = reason;
    }
  }

  /** Throw unless the session is still open for execution. */
  private requireOpen(caller: string): void {
    if (this.closed) {
      throw new Error(
        `capability-free session is closed (${this.closeReason}); ${caller} refused without running guest code`,
      );
    }
  }

  /** Replace the vm-side `__state` (read by stubs at call time) from host JSON. */
  setState(state: unknown): void {
    this.requireOpen('setState');
    assertJsonArgs([state]);
    const json = JSON.stringify(JSON.stringify(state, errorReplacer));
    try {
      vm.runInContext(`globalThis.__setState(${json})`, this.context, { timeout: this.timeoutMs });
    } catch (e) {
      this.closeSession(`setState failed: ${(e as Error)?.message ?? String(e)}`);
      throw e;
    }
  }

  /** Read the vm-side snapshot (`__snapshot()` in the preamble, or {}) as host JSON. */
  snapshot(): Record<string, unknown> {
    // Read-only observation: stays available on a closed session, so a
    // stopped loop's frozen state can still be observed. The read itself
    // runs under the vm timeout, so a spin resumed during the read is
    // bounded by that timeout and the session stays closed for execution.
    let raw: string;
    try {
      raw = vm.runInContext('globalThis.__takeSnapshot()', this.context, { timeout: this.timeoutMs }) as string;
    } catch (e) {
      this.closeSession(`snapshot failed: ${(e as Error)?.message ?? String(e)}`);
      throw e;
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    this.lastSnapshot = parsed;
    return parsed;
  }

  /** Last snapshot taken by a call (same content as snapshot(), cached). */
  get cachedSnapshot(): Record<string, unknown> {
    return this.lastSnapshot;
  }

  /**
   * Invoke a vm-side control function (defined in the preamble as
   * `globalThis.<fnName>`, taking JSON strings, returning a JSON string):
   * fetch delivery, timer advance, counter resets. Synchronous.
   */
  control(fnName: string, ...args: unknown[]): unknown {
    this.requireOpen(`control ${fnName}`);
    if (!IDENT_RE.test(fnName) || DENIED_PROPS.has(fnName)) {
      throw new UnsafeExtractedSourceError(`invalid control name '${fnName}'`);
    }
    assertJsonArgs(args);
    const encoded = args.map((a) => JSON.stringify(JSON.stringify(a, errorReplacer))).join(', ');
    let raw: unknown;
    try {
      raw = vm.runInContext(
        `globalThis.${fnName}(${encoded})`,
        this.context,
        { timeout: this.timeoutMs },
      ) as unknown;
    } catch (e) {
      this.closeSession(`control ${fnName} failed: ${(e as Error)?.message ?? String(e)}`);
      throw e;
    }
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        return raw;
      }
    }
    return raw;
  }

  /** Advance the vm-side virtual clock by `ms` (fires due timers). Returns `{ fired }`. */
  advanceTimers(ms: number): unknown {
    return this.control('__advanceTimers', ms);
  }

  private parseOutcome(raw: string, name: string): CallOutcome {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw new Error(`capability-free call ${name} returned unparseable output`);
    }
    const res = parsed as { ok?: unknown; error?: unknown; value?: unknown; args?: unknown; snapshot?: unknown };
    if (res.ok !== true) {
      throw new Error(`capability-free call ${name} failed: ${String(res.error ?? 'unknown error')}`);
    }
    const snapshot = (res.snapshot ?? {}) as Record<string, unknown>;
    this.lastSnapshot = snapshot;
    return {
      value: res.value,
      args: (res.args ?? []) as unknown[],
      snapshot,
    };
  }

  /** Call a synchronous vm function. Throws on any vm-side failure. */
  callSync(name: string, args: unknown[]): CallOutcome {
    this.requireOpen(`callSync ${name}`);
    assertJsonArgs(args);
    const encoded = JSON.stringify(JSON.stringify(args, errorReplacer));
    let raw: string;
    try {
      raw = vm.runInContext(
        `globalThis.__callSync(${JSON.stringify(name)}, ${encoded})`,
        this.context,
        { timeout: this.timeoutMs },
      ) as string;
    } catch (e) {
      this.closeSession(`callSync ${name} failed: ${(e as Error)?.message ?? String(e)}`);
      throw e;
    }
    return this.parseOutcome(raw, name);
  }

  /** Call a (possibly async) vm function. Throws on failure or wall-clock timeout. */
  async callAsync(name: string, args: unknown[]): Promise<CallOutcome> {
    this.requireOpen(`callAsync ${name}`);
    assertJsonArgs(args);
    const encoded = JSON.stringify(JSON.stringify(args, errorReplacer));
    let pending: Promise<string>;
    try {
      pending = vm.runInContext(
        `globalThis.__callAsync(${JSON.stringify(name)}, ${encoded})`,
        this.context,
        { timeout: this.timeoutMs },
      ) as Promise<string>;
    } catch (e) {
      this.closeSession(`callAsync ${name} dispatch failed: ${(e as Error)?.message ?? String(e)}`);
      throw e;
    }
    // A vm promise awaited directly from the host deadlocks: the host
    // continuation registers on the vm promise, but the vm promise can
    // only resolve when the vm microtask queue drains, and that queue
    // drains on host microtask turns — which the suspended await never
    // yields. (Verified empirically: `await Promise.race([vmPromise,
    // timer])` hangs forever, while one bare `await Promise.resolve()`
    // lets the same promise settle.) So: record settlement via .then and
    // pump the host microtask queue until the call settles or the
    // wall-clock deadline passes. The loop yields to the event loop
    // regularly so timers/IO are not starved while waiting on a
    // manually delivered fetch.
    let settled = false;
    let outcome: string | undefined;
    let failure: unknown;
    let failed = false;
    pending.then(
      (v) => { settled = true; outcome = v; },
      (e) => { settled = true; failed = true; failure = e; },
    );
    const deadline = Date.now() + this.asyncTimeoutMs;
    let spins = 0;
    while (!settled) {
      if (Date.now() >= deadline) {
        this.closeSession(`callAsync ${name} exceeded its ${this.asyncTimeoutMs} ms wall-clock deadline`);
        throw new Error(
          `capability-free call ${name} timed out after ${this.asyncTimeoutMs} ms ` +
          `(async wall-clock deadline; the session is now closed)`,
        );
      }
      if ((spins++ & 63) === 63) await new Promise((r) => setImmediate(r));
      else await Promise.resolve();
    }
    if (failed) throw failure;
    return this.parseOutcome(outcome as string, name);
  }
}
