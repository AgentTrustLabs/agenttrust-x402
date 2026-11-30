/**
 * Regression tests for the async execution bound of the capability-free
 * session (test/vm-sandbox.mts).
 *
 * A yielding infinite loop (`while (cond) { await ...; }`) is not stopped
 * by a timer error alone — so these tests prove the stop instead of
 * asserting the timer error:
 *   - a loop that yields only through already-resolved promises is
 *     terminated by the dispatch timeout, and its observable counter
 *     stops increasing (read back through the snapshot) while host
 *     timers keep firing on schedule;
 *   - a loop suspended on a harness-controlled stub advances only when
 *     the host delivers, and stops at the async deadline because the
 *     session then refuses every further delivery;
 *   - a closed session refuses further execution immediately, without
 *     running guest code again.
 * Positive controls pin the other side: ordinary async calls still
 * settle, and an ordinary guest failure does not close the session.
 */

import { eq, ok } from './helpers.mjs';
import { CapabilityFreeSession } from './vm-sandbox.mts';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Expect `fn` to throw (sync) with a message containing `match`. */
const throwsSync = (fn: () => unknown, match: string, label: string): void => {
  let threw: unknown = null;
  try {
    fn();
  } catch (e) {
    threw = e;
  }
  ok(threw !== null && threw !== undefined, `${label}: threw`);
  const msg = String((threw as { message?: unknown } | null)?.message ?? threw);
  ok(msg.includes(match), `${label}: message names '${match}' (got: ${msg})`);
};

/** Expect the awaited call to reject with a message containing `match`; return the elapsed ms. */
const rejectsWith = async (p: Promise<unknown>, match: string, label: string): Promise<number> => {
  const started = Date.now();
  let threw: unknown = null;
  try {
    await p;
  } catch (e) {
    threw = e;
  }
  const elapsed = Date.now() - started;
  ok(threw !== null && threw !== undefined, `${label}: rejected`);
  const msg = String((threw as { message?: unknown } | null)?.message ?? threw);
  ok(msg.includes(match), `${label}: message names '${match}' (got: ${msg})`);
  return elapsed;
};

/** The loop counter, read back through the read-only snapshot. */
const countOf = (s: CapabilityFreeSession): number => {
  const snap = s.snapshot();
  const n = snap.n;
  ok(typeof n === 'number', `snapshot carries a numeric counter (got ${String(n)})`);
  return n as number;
};

// ── 1. Pure microtask loop: dispatch timeout terminates it ──────────────────

test('01. a yielding infinite loop is terminated by the dispatch timeout and its counter freezes', async () => {
  const s = new CapabilityFreeSession({
    sources: [
      `function __snapshot() { return { n: __state.n || 0 }; }`,
      `async function spin() { while (__state.go) { __state.n = (__state.n || 0) + 1; await Promise.resolve(); } return 'done'; }`,
    ],
    exports: ['spin'],
    timeoutMs: 200,
    asyncTimeoutMs: 2000,
  });
  s.setState({ go: true, n: 0 });
  const elapsed = await rejectsWith(s.callAsync('spin', []), 'timed out', 'the spinning call throws');
  ok(elapsed < 3000, `the dispatch timeout fired within a bounded time (elapsed ${elapsed}ms)`);
  // The loop genuinely ran before it was stopped (non-vacuous), then froze.
  const first = countOf(s);
  ok(first > 100, `the loop ran before the timeout (counter ${first})`);
  // The host event loop recovered: a timer fires on schedule, and host
  // microtask turns complete promptly, while the counter stays frozen.
  const t0 = Date.now();
  await sleep(300);
  const timerElapsed = Date.now() - t0;
  ok(timerElapsed >= 200 && timerElapsed < 5000, `a host timer fired on schedule after the timeout (${timerElapsed}ms)`);
  const m0 = Date.now();
  for (let i = 0; i < 1000; i++) await Promise.resolve();
  ok(Date.now() - m0 < 1000, 'host microtask turns complete promptly after the timeout');
  const second = countOf(s);
  eq(second, first, 'the counter stopped increasing after the timeout');
  // The session is closed: further execution is refused immediately,
  // without running guest code again.
  throwsSync(() => s.callSync('spin', []), 'closed', 'callSync after the timeout');
  throwsSync(() => s.control('__advanceTimers', 0), 'closed', 'control after the timeout');
  throwsSync(() => s.setState({ go: false, n: 0 }), 'closed', 'setState after the timeout');
  const refusedElapsed = await rejectsWith(s.callAsync('spin', []), 'closed', 'callAsync after the timeout');
  ok(refusedElapsed < 100, `the refused call returned at once (${refusedElapsed}ms)`);
  // The read-only snapshot still observes the frozen counter.
  eq(countOf(s), first, 'the counter is still frozen on a later read');
});

// ── 2. Stub-suspended loop: deadline stops it, close blocks delivery ───────

test('02. a loop suspended on a stub advances only on delivery and stops at the async deadline', async () => {
  // One preamble string: the gate, its resolver, the snapshot reader, the
  // delivery control and the loop share module-level bindings, so they
  // must be checked (and run) as one source, as in the page preambles.
  const sources = [`
    let __gateResolve = null;
    let __gate = new Promise(function (r) { __gateResolve = r; });
    function __snapshot() { return { n: __state.n || 0 }; }
    function deliver() { const r = __gateResolve; __gate = new Promise(function (rr) { __gateResolve = rr; }); r(1); return __state.n || 0; }
    async function spin() { while (__state.go) { __state.n = (__state.n || 0) + 1; await __gate; } return 'done'; }
  `];
  const s = new CapabilityFreeSession({
    sources,
    exports: ['spin'],
    controls: ['deliver'],
    timeoutMs: 2000,
    asyncTimeoutMs: 200,
  });
  s.setState({ go: true, n: 0 });
  const elapsed = await rejectsWith(s.callAsync('spin', []), 'timed out', 'the stub-suspended call throws at the deadline');
  ok(elapsed >= 100 && elapsed < 3000, `the async deadline fired within a bounded time (elapsed ${elapsed}ms)`);
  // The loop ran exactly one iteration, then suspended on the undelivered gate.
  const first = countOf(s);
  eq(first, 1, 'the loop ran one iteration, then suspended on the gate');
  // No further delivery is possible: the session is closed.
  throwsSync(() => s.control('deliver'), 'closed', 'delivery after the deadline');
  const t0 = Date.now();
  await sleep(300);
  ok(Date.now() - t0 < 5000, 'a host timer fired on schedule after the deadline');
  eq(countOf(s), first, 'the counter stayed frozen without delivery');
  // Non-vacuous control: in a live session the same gate drives the loop.
  const live = new CapabilityFreeSession({
    sources,
    exports: ['spin'],
    controls: ['deliver'],
    timeoutMs: 2000,
    asyncTimeoutMs: 2000,
  });
  live.setState({ go: true, n: 0 });
  const pending = live.callAsync('spin', []);
  live.control('deliver');
  live.control('deliver');
  eq(countOf(live), 3, 'two deliveries advance the live loop by two iterations');
  live.setState({ go: false });
  live.control('deliver');
  const done = await pending;
  eq(done.value, 'done', 'the live loop exits once its condition clears');
});

// ── 3. Positive controls: normal async still works, guest failure is not a close ──

test('03. ordinary async calls still settle, and a guest failure does not close the session', async () => {
  const s = new CapabilityFreeSession({
    sources: [
      `function __snapshot() { return {}; }`,
      `async function finite() { let total = 0; for (let i = 0; i < 5; i++) { total++; await Promise.resolve(); } return total; }`,
      `async function waitMs() { await new Promise(function (r) { setTimeout(r, 10); }); return 'woke'; }`,
      `async function boom() { throw new Error('guest boom'); }`,
      `function echo(x) { return x; }`,
    ],
    exports: ['finite', 'waitMs', 'boom', 'echo'],
    timeoutMs: 2000,
    asyncTimeoutMs: 2000,
  });
  eq((await s.callAsync('finite', [])).value, 5, 'a finite yielding call settles');
  const waking = s.callAsync('waitMs', []);
  s.advanceTimers(10);
  eq((await waking).value, 'woke', 'a call waiting on a virtual timer settles when the timer advances');
  const boomElapsed = await rejectsWith(s.callAsync('boom', []), 'guest boom', 'a guest failure rejects with the guest error');
  ok(boomElapsed < 1000, 'the guest failure rejects at once');
  eq(s.callSync('echo', [7]).value, 7, 'the session stays open after a guest failure');
  eq((await s.callAsync('finite', [])).value, 5, 'async calls still work after a guest failure');
});

// ── 4. Synchronous loop: timeout closes the session too ─────────────────────

test('04. a synchronous infinite loop closes the session too', () => {
  const s = new CapabilityFreeSession({
    sources: [`function spin() { let x = 0; while (x >= 0) { x = x + 1; if (x > 1000000000) x = 0; } return x; }`],
    exports: ['spin'],
    timeoutMs: 200,
    asyncTimeoutMs: 2000,
  });
  const started = Date.now();
  throwsSync(() => s.callSync('spin', []), 'timed out', 'the spinning sync call throws');
  ok(Date.now() - started < 3000, 'the sync timeout fired within a bounded time');
  const refused = Date.now();
  throwsSync(() => s.callSync('spin', []), 'closed', 'a second sync call is refused');
  ok(Date.now() - refused < 100, 'the refused call returned at once');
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
console.log(`\nvm-async-timeout: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
