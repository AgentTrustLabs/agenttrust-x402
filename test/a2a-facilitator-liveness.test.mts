/**
 * Facilitator liveness — configuration binding tests.
 *
 * Proves the liveness tracker is bound to the fail-closed facilitator
 * configuration (`src/x402/facilitatorConfig.ts`) through
 * `createFacilitatorLivenessTrackerFromConfig`
 * (`src/x402/facilitatorLiveness.ts`):
 *
 *   - a missing facilitator URL is refused (there is no default);
 *   - staging pointed at the production facilitator port (8787) is
 *     refused, as is an undeclared environment pointed at 8787;
 *   - an unknown environment value and a malformed URL are refused;
 *   - an allowed configuration resolves, and the tracker built from it
 *     probes exactly that facilitator: healthy → ready, down →
 *     unavailable, recovered → ready again.
 *
 * The tracker behaviour itself (freshness, staleness, interval refresh)
 * is covered in `test/a2a-autonomous-x402.test.mts`. Seeding the tracker
 * from an already-fetched `/supported` response (`seed()`) is covered
 * here. No chain, no broadcast, no real facilitator: the live endpoint
 * here is an in-test HTTP stub on an ephemeral loopback port.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/a2a-facilitator-liveness.test.mts
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq, ok } from './helpers.mjs';
import {
  createFacilitatorLivenessTracker,
  createFacilitatorLivenessTrackerFromConfig,
  type FacilitatorLivenessTracker,
} from '../src/x402/facilitatorLiveness.js';
import { FacilitatorConfigError } from '../src/x402/facilitatorConfig.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Assert `fn` throws a `FacilitatorConfigError` (fail-closed refusal). */
function throwsConfigError(fn: () => unknown, label: string): void {
  try {
    fn();
  } catch (e) {
    ok(e instanceof FacilitatorConfigError, `${label} (threw ${(e as Error).name}, expected FacilitatorConfigError)`);
    return;
  }
  throw new Error(`${label} (did not throw — misconfiguration was accepted)`);
}

interface StubFacilitator {
  url: string;
  requests: number;
  setBehavior: (behavior: 'ok' | 'fail') => void;
  close: () => Promise<void>;
}

/** In-test facilitator stub: answers `/supported` on an ephemeral loopback port. */
async function startStubFacilitator(): Promise<StubFacilitator> {
  let behavior: 'ok' | 'fail' = 'ok';
  let requests = 0;
  const server: Server = createServer((req, res) => {
    if (req.url === '/supported') {
      requests++;
      if (behavior === 'fail') {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('down');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ kinds: [{ x402Version: 2 }] }));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    get requests() {
      return requests;
    },
    setBehavior: (next: 'ok' | 'fail') => {
      behavior = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

test('factory: missing facilitator URL is refused fail-closed (no default)', () => {
  for (const environment of ['local', 'staging', 'production', undefined] as const) {
    throwsConfigError(
      () => createFacilitatorLivenessTrackerFromConfig({ environment, facilitatorUrl: undefined }),
      `missing URL with environment=${environment ?? 'undeclared'} refused`,
    );
    throwsConfigError(
      () => createFacilitatorLivenessTrackerFromConfig({ environment, facilitatorUrl: '   ' }),
      `blank URL with environment=${environment ?? 'undeclared'} refused`,
    );
  }
});

test('factory: staging + production port 8787 is refused (no staging→production path)', () => {
  throwsConfigError(
    () => createFacilitatorLivenessTrackerFromConfig({ environment: 'staging', facilitatorUrl: 'http://127.0.0.1:8787' }),
    'staging + 127.0.0.1:8787 refused',
  );
  throwsConfigError(
    () =>
      createFacilitatorLivenessTrackerFromConfig({
        environment: 'staging',
        facilitatorUrl: 'http://facilitator.internal:8787',
      }),
    'staging + non-loopback host on 8787 refused (the gate is on the port, not the host)',
  );
});

test('factory: undeclared environment + 8787 is refused (no silent default)', () => {
  throwsConfigError(
    () => createFacilitatorLivenessTrackerFromConfig({ facilitatorUrl: 'http://127.0.0.1:8787' }),
    'undeclared environment + 8787 refused',
  );
});

test('factory: unknown environment value and malformed URL are refused', () => {
  throwsConfigError(
    () =>
      createFacilitatorLivenessTrackerFromConfig({
        environment: 'dev',
        facilitatorUrl: 'http://127.0.0.1:8788',
      }),
    'unknown environment value refused',
  );
  throwsConfigError(
    () => createFacilitatorLivenessTrackerFromConfig({ environment: 'local', facilitatorUrl: 'not-a-url' }),
    'malformed URL refused',
  );
  throwsConfigError(
    () =>
      createFacilitatorLivenessTrackerFromConfig({
        environment: 'local',
        facilitatorUrl: 'http://127.0.0.1:8788/supported?x=1',
      }),
    'URL with a path/query refused',
  );
});

test('factory: local + 8787 resolves without probing (explicit local use is allowed)', () => {
  const { config, tracker } = createFacilitatorLivenessTrackerFromConfig({
    environment: 'local',
    facilitatorUrl: 'http://127.0.0.1:8787',
  });
  eq(config.environment, 'local', 'resolved environment is local');
  eq(config.url, 'http://127.0.0.1:8787', 'resolved URL is the named 8787 endpoint');
  eq(tracker.provider(), 'unknown', 'no probe yet → unknown (construction alone proves nothing)');
  tracker.stop();
});

test('factory: allowed configuration probes exactly the resolved facilitator (healthy → ready)', async () => {
  const stub = await startStubFacilitator();
  try {
    const { config, tracker } = createFacilitatorLivenessTrackerFromConfig(
      { environment: 'staging', facilitatorUrl: stub.url },
      { intervalMs: 1_000, maxAgeMs: 10_000 },
    );
    eq(config.environment, 'staging', 'resolved environment is staging');
    eq(config.url, stub.url, 'resolved URL is the staging facilitator');
    eq(tracker.provider(), 'unknown', 'no probe yet → unknown');
    eq(await tracker.probe(), 'ready', 'healthy stub → ready');
    eq(tracker.provider(), 'ready', 'fresh success → ready');
    eq(tracker.state().kinds, 1, 'snapshot records the announced kinds');
    ok(stub.requests >= 1, 'the probe reached the resolved facilitator (no silent fallback)');
    tracker.stop();
  } finally {
    await stub.close();
  }
});

test('factory: tracker detects unhealthy, then recovers after healthy', async () => {
  const stub = await startStubFacilitator();
  let tracker: FacilitatorLivenessTracker | null = null;
  try {
    ({ tracker } = createFacilitatorLivenessTrackerFromConfig(
      { environment: 'staging', facilitatorUrl: stub.url },
      { intervalMs: 1_000, maxAgeMs: 10_000 },
    ));
    eq(await tracker.probe(), 'ready', 'healthy stub → ready');
    stub.setBehavior('fail');
    eq(await tracker.probe(), 'unavailable', 'failing stub → unavailable');
    eq(tracker.provider(), 'unavailable', 'fresh failure → unavailable (known down)');
    stub.setBehavior('ok');
    eq(await tracker.probe(), 'ready', 'recovered stub → ready again');
    eq(tracker.provider(), 'ready', 'recovery is visible to the provider');
  } finally {
    tracker?.stop();
    await stub.close();
  }
});

test('factory: unreachable facilitator is unavailable, never ready', async () => {
  const stub = await startStubFacilitator();
  const deadUrl = stub.url;
  await stub.close();
  const { tracker } = createFacilitatorLivenessTrackerFromConfig(
    { environment: 'staging', facilitatorUrl: deadUrl },
    { intervalMs: 1_000, maxAgeMs: 10_000 },
  );
  try {
    eq(await tracker.probe(), 'unavailable', 'connection-refused probe → unavailable');
    eq(tracker.provider(), 'unavailable', 'fresh failure → unavailable');
  } finally {
    tracker.stop();
  }
});

test('factory: invalid tracker options are refused', () => {
  // The throw here is the tracker's own option validation, surfaced
  // through the factory — still a fail-closed refusal, not a default.
  let threw = false;
  try {
    createFacilitatorLivenessTrackerFromConfig(
      { environment: 'local', facilitatorUrl: 'http://127.0.0.1:8788' },
      { intervalMs: 0 },
    );
  } catch (e) {
    threw = true;
    ok(
      (e as Error).message.includes('intervalMs must be a positive integer'),
      `intervalMs 0 refused with the option error (got: ${(e as Error).message})`,
    );
  }
  ok(threw, 'intervalMs 0 refused (did not throw)');
});

// ── tests: seeding from an already-fetched /supported response ─────────────

test('tracker: seed() records an already-fetched response without probing', () => {
  let nowMs = 1_000_000;
  const now = () => nowMs;
  let calls = 0;
  const facilitator = {
    getSupported: async () => {
      calls++;
      return { kinds: [{ x402Version: 2 }] };
    },
  };
  const tracker = createFacilitatorLivenessTracker(facilitator, { intervalMs: 1_000, maxAgeMs: 100, now });
  eq(tracker.provider(), 'unknown', 'no probe or seed yet → unknown');
  eq(tracker.seed({ kinds: [{ x402Version: 2 }, { x402Version: 2 }] }), 'ready', 'seed of a valid response → ready');
  eq(tracker.provider(), 'ready', 'seeded evidence is fresh → ready');
  eq(tracker.state().kinds, 2, 'seed snapshot records the announced kinds');
  ok(tracker.state().atMs === nowMs, 'seed snapshot is timestamped at the seed time');
  eq(calls, 0, 'seeding performed no fetch (the response was already fetched)');
  nowMs += 101;
  eq(tracker.provider(), 'unknown', 'seeded evidence goes stale exactly like probe evidence');
  tracker.stop();
});

test('tracker: seed() refuses structurally invalid responses (never ready)', () => {
  const tracker = createFacilitatorLivenessTracker(
    { getSupported: async () => ({ kinds: [{ x402Version: 2 }] }) },
    { intervalMs: 1_000, maxAgeMs: 10_000 },
  );
  const invalid: unknown[] = [null, undefined, 'not-an-object', 42, {}, { kinds: 'nope' }, { kinds: [] }];
  for (const response of invalid) {
    eq(tracker.seed(response), 'unknown', `seed(${String(response)}) does not mark ready`);
    eq(tracker.provider(), 'unknown', 'provider stays unknown after a refused seed');
    eq(tracker.state().atMs, null, 'no evidence timestamp is recorded by a refused seed');
  }
  eq(tracker.seed({ kinds: [{ x402Version: 2 }] }), 'ready', 'valid seed after refused seeds → ready');
  tracker.stop();
});

test('tracker: start() still refreshes after a seed (seed does not replace the interval)', async () => {
  let behavior: 'ok' | 'fail' = 'ok';
  let calls = 0;
  const facilitator = {
    getSupported: async () => {
      calls++;
      if (behavior === 'fail') throw new Error('down');
      return { kinds: [{ x402Version: 2 }] };
    },
  };
  const tracker = createFacilitatorLivenessTracker(facilitator, { intervalMs: 20, maxAgeMs: 10_000 });
  eq(tracker.seed({ kinds: [{ x402Version: 2 }] }), 'ready', 'seed → ready');
  eq(calls, 0, 'seed performed no fetch');
  tracker.start();
  behavior = 'fail';
  await sleep(70);
  eq(tracker.provider(), 'unavailable', 'interval refresh after a seed records the failure');
  ok(calls >= 2, 'interval probed after the seed');
  tracker.stop();
});

// ── tests: probe() applies the same kinds-announcement floor as seed() ────

test('tracker: probe() refuses responses with no usable kinds announcement (never ready)', async () => {
  const invalid: unknown[] = [null, undefined, 'not-an-object', 42, {}, { kinds: 'nope' }, { kinds: [] }];
  for (const response of invalid) {
    const label = JSON.stringify(response) ?? String(response);
    const tracker = createFacilitatorLivenessTracker(
      { getSupported: async () => response },
      { intervalMs: 1_000, maxAgeMs: 10_000 },
    );
    eq(await tracker.probe(), 'unavailable', `probe(${label}) does not mark ready`);
    eq(tracker.provider(), 'unavailable', `provider reports probe(${label}) as unavailable`);
    eq(tracker.state().kinds, null, `no kinds count is recorded for probe(${label})`);
    ok(
      typeof tracker.state().error === 'string' && (tracker.state().error as string).length > 0,
      `the refusal reason is recorded for probe(${label})`,
    );
    tracker.stop();
  }
  // A valid announcement after refused probes still recovers to ready.
  const tracker = createFacilitatorLivenessTracker(
    { getSupported: async () => ({ kinds: [{ x402Version: 2 }] }) },
    { intervalMs: 1_000, maxAgeMs: 10_000 },
  );
  eq(await tracker.probe(), 'ready', 'probe of a valid non-empty kinds array → ready');
  eq(tracker.provider(), 'ready', 'fresh valid probe → ready');
  eq(tracker.state().kinds, 1, 'snapshot records the announced kinds');
  tracker.stop();
});

test('tracker: probe() and seed() accept or refuse the same responses', async () => {
  const cases: Array<{ response: unknown; accepted: boolean }> = [
    { response: null, accepted: false },
    { response: undefined, accepted: false },
    { response: 'not-an-object', accepted: false },
    { response: 42, accepted: false },
    { response: {}, accepted: false },
    { response: { kinds: 'nope' }, accepted: false },
    { response: { kinds: [] }, accepted: false },
    { response: { kinds: [{ x402Version: 2 }] }, accepted: true },
    { response: { kinds: [{ x402Version: 2 }, { x402Version: 2 }] }, accepted: true },
  ];
  for (const { response, accepted } of cases) {
    const label = JSON.stringify(response) ?? String(response);
    const seeded = createFacilitatorLivenessTracker(
      { getSupported: async () => ({ kinds: [{ x402Version: 2 }] }) },
      { intervalMs: 1_000, maxAgeMs: 10_000 },
    );
    eq(seeded.seed(response) === 'ready', accepted, `seed(${label}) marks ready iff the response is usable`);
    seeded.stop();
    const probed = createFacilitatorLivenessTracker(
      { getSupported: async () => response },
      { intervalMs: 1_000, maxAgeMs: 10_000 },
    );
    eq((await probed.probe()) === 'ready', accepted, `probe(${label}) marks ready iff the response is usable`);
    probed.stop();
  }
});

test('tracker: state() reports stale evidence as unknown, like provider()', async () => {
  let nowMs = 1_000_000;
  const now = () => nowMs;
  const tracker = createFacilitatorLivenessTracker(
    { getSupported: async () => ({ kinds: [{ x402Version: 2 }] }) },
    { intervalMs: 1_000, maxAgeMs: 100, now },
  );
  eq(await tracker.probe(), 'ready', 'probe → ready');
  eq(tracker.state().state, 'ready', 'fresh snapshot reports ready');
  nowMs += 101;
  eq(tracker.provider(), 'unknown', 'provider reports stale evidence unknown');
  eq(tracker.state().state, 'unknown', 'state() reports stale evidence unknown');
  eq(tracker.state().atMs, 1_000_000, 'state() keeps the last probe timestamp so the staleness stays visible');
  eq(tracker.state().kinds, 1, 'state() keeps the announced kinds');
  tracker.stop();
});

test('tracker: a throwing clock never rejects probe(), provider(), seed(), or state()', async () => {
  const throwingNow = (): number => {
    throw new Error('clock broken');
  };
  const tracker = createFacilitatorLivenessTracker(
    { getSupported: async () => ({ kinds: [{ x402Version: 2 }] }) },
    { intervalMs: 1_000, maxAgeMs: 10_000, now: throwingNow },
  );
  eq(await tracker.probe(), 'unknown', 'probe with a throwing clock reports the current (unknown) state, never throws');
  eq(tracker.provider(), 'unknown', 'provider with a throwing clock is unknown');
  eq(tracker.seed({ kinds: [{ x402Version: 2 }] }), 'unknown', 'seed with a throwing clock reports unknown, never throws');
  eq(tracker.state().state, 'unknown', 'state() with a throwing clock reports unknown');
  tracker.stop();
});

test('tracker: concurrent probe() calls share one fetch', async () => {
  let calls = 0;
  const facilitator = {
    getSupported: async () => {
      calls++;
      await sleep(20);
      return { kinds: [{ x402Version: 2 }] };
    },
  };
  const tracker = createFacilitatorLivenessTracker(facilitator, { intervalMs: 1_000, maxAgeMs: 10_000 });
  const [a, b] = await Promise.all([tracker.probe(), tracker.probe()]);
  eq(a, 'ready', 'first concurrent probe → ready');
  eq(b, 'ready', 'second concurrent probe → ready');
  eq(calls, 1, 'one fetch served both concurrent probes');
  tracker.stop();
});

// ── runner ──────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (e) {
    failed++;
    console.error(`FAIL - ${name}\n  ${(e as Error).message}`);
  }
}
console.log(`\na2a-facilitator-liveness: ${passed} passed, ${failed} failed (${tests.length} total)`);
process.exit(failed ? 1 : 0);
