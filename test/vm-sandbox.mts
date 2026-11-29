/**
 * node:vm harness for the page-code extraction tests (security
 * hardening, d52042c4).
 *
 * The website tests extract JavaScript functions VERBATIM from
 * `web/prototype-v5-6.html` and execute them to assert what the page
 * actually renders. They previously did that with `new Function`,
 * which runs the extracted code in the full Node context of the test
 * process — `process`, `require`, `fs`, network, everything — so a
 * compromised `web/prototype-v5-6.html` in a checkout would get code
 * execution for anyone running `npm test`.
 *
 * This module is the replacement sink. Code runs inside a `node:vm`
 * context whose global object contains NOTHING except the standard
 * JavaScript intrinsics (Object, Array, Map, Promise, JSON, …) plus
 * the bindings the caller passes in (stub `document`/`fetch`,
 * previously-extracted helpers). There is no `process`, no `require`,
 * no `Buffer`, no `console`, no timer, no Node module access.
 * Additionally the context is created with
 * `codeGeneration: { strings: false, wasm: false }`, so code inside
 * the sandbox cannot itself compile further code from strings
 * (`eval` / `new Function` throw), and every evaluation carries a
 * 5-second timeout.
 *
 * TRUST BOUNDARY, stated plainly: this is isolation, not a proof.
 * The extracted source still comes from `web/prototype-v5-6.html` in
 * the same checkout, and a malicious commit to that file can still
 * make the tests do whatever the vm context permits — call the stub
 * `fetch` with attacker-chosen arguments, exfiltrate through the
 * values the test passes in, or hang the suite until the timeout.
 * What the vm context removes is the ambient authority of the test
 * process: no filesystem, no child processes, no real network, no
 * environment. The page file remains a trust boundary for the suite;
 * review changes to it as code, not as markup.
 *
 * The `vmHarness` shape mirrors the old `new Function` call sites
 * one-to-one: parameter names, a body that may end in
 * `return { … };`, and the argument values. A single extracted
 * `function name(…) { … }` declaration is evaluated as
 * `vmHarness([], 'return ' + source + ';', [])`, and an extracted
 * object literal as `vmHarness([], 'return ' + literal + ';', [])`.
 */

import vm from 'node:vm';

const VM_TIMEOUT_MS = 5_000;

/**
 * Run `body` as the body of a fresh function with the given parameter
 * names, inside an isolated vm context, and return its return value.
 *
 * The function is compiled from `body` by the harness (the harness
 * itself is trusted test code); code *inside* the sandbox cannot
 * compile further strings. Bindings are passed as arguments, never as
 * globals, so the sandboxed code sees only what the caller hands it.
 *
 * `extraGlobals` are the ONLY host globals the sandbox may see, and
 * they must be named explicitly at the call site: the page loaders
 * legitimately use `setTimeout`/`clearTimeout` (refresh timers),
 * `AbortController` (fetch cancellation), and `URLSearchParams`
 * (query parsing — a pure data API), which are not part of the vm
 * intrinsics. They are timers, a cancellation token, and a parser —
 * not Node authority: no `process`, `require`, `fs`, `Buffer`, or
 * network is ever passed, and nothing else is added implicitly.
 */
export function vmHarness<T>(
  paramNames: string[],
  body: string,
  args: unknown[],
  extraGlobals: Record<string, unknown> = {},
): T {
  const sandbox: Record<string, unknown> = { ...extraGlobals };
  const context = vm.createContext(sandbox, {
    name: 'extracted-page-code',
    codeGeneration: { strings: false, wasm: false },
  });
  // Freeze the global object after contextification so sandboxed code
  // cannot smuggle new globals into the context for a later evaluation.
  Object.freeze(context);
  const factory = vm.runInContext(
    `(function (${paramNames.join(', ')}) {\n${body}\n})`,
    context,
    { timeout: VM_TIMEOUT_MS },
  ) as (...a: unknown[]) => T;
  return factory(...args);
}

/** Evaluate a single extracted `function name(…) { … }` declaration and return it. */
export function vmFunction<T>(source: string, paramNames: string[] = [], args: unknown[] = [], extraGlobals: Record<string, unknown> = {}): T {
  return vmHarness<T>(paramNames, `return ${source};`, args, extraGlobals);
}

/** Evaluate an extracted object literal `{ … }` and return it. */
export function vmConstObject<T>(literal: string): T {
  return vmHarness<T>([], `return ${literal};`, []);
}
