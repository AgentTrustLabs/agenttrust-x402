/**
 * Facilitator liveness tracker — the sponsor-readiness evidence source.
 *
 * `AgenticWalletManager` takes its sponsor signal from a SYNCHRONOUS
 * provider (`SponsorReadinessProvider`), but liveness evidence is
 * inherently asynchronous (an HTTP probe). This tracker bridges the two:
 * it holds the last probe outcome in a cell and the provider reads the
 * cell, returning `'ready'` ONLY while the last successful probe is
 * fresh (younger than `maxAgeMs`).
 *
 * Honesty rules (fail-closed):
 *   - no probe has run yet → `'unknown'` (no evidence, never ready);
 *   - last probe succeeded but is older than `maxAgeMs` → `'unknown'`
 *     (stale evidence is not fresh evidence);
 *   - last probe failed (and is fresh) → `'unavailable'` (known down);
 *   - last probe returned a usable kinds announcement (and is fresh) →
 *     `'ready'`; a probe that resolves with no usable kinds announcement
 *     is recorded as `'unavailable'`, exactly like a failed probe.
 *
 * The provider never performs I/O and never throws. `probe()` never
 * throws either: a failed probe is recorded as `'unavailable'`.
 *
 * This is a LIVENESS signal only: a probe success means the facilitator
 * answers `/supported`. It does NOT prove real mode (a mock facilitator
 * answers too) and it does NOT replace the payment pipeline's own live
 * facilitator verify/settle at payment time. The readiness sponsor
 * condition is a pre-gate; the settlement proof is the facilitator
 * settle + the independent chain verification gate.
 *
 * Long-running processes (the A2A server launcher) seed the tracker
 * from the `/supported` response they already fetched at startup — or
 * call `probe()` once when no valid startup response exists — and
 * `start()` for periodic refresh. A seed is evidence from an
 * already-fetched response: it counts exactly like a successful probe
 * (fresh → ready, stale → unknown). One-shot processes probe once and
 * read the cell; they do not need the interval.
 *
 * Configuration binding: the tracker never names a facilitator URL
 * itself. `createFacilitatorLivenessTrackerFromConfig` resolves the
 * URL through `resolveFacilitatorConfig` (`src/x402/facilitatorConfig.ts`)
 * and builds the HTTP facilitator from the resolved URL only. A missing
 * URL, a malformed URL, a staging deployment pointed at the production
 * facilitator port (8787), or an undeclared environment pointed at
 * 8787 is refused fail-closed (`FacilitatorConfigError`) before any
 * probe runs — there is no default URL and no silent fallback.
 */

import type { SponsorReadinessProvider, SponsorReadinessState } from '../pairing/agenticWallet.js';
import {
  resolveFacilitatorConfig,
  type FacilitatorConfigInput,
  type ResolvedFacilitatorConfig,
} from './facilitatorConfig.js';
import { createHttpFacilitator, type HttpFacilitatorOptions } from '../payments/x402Sdk.js';
import type { ConsumerFacilitator } from '../payments/x402.js';

/** Minimal facilitator surface the tracker needs: the `/supported` read. */
export interface FacilitatorLivenessProbe {
  getSupported(): Promise<unknown>;
}

export interface FacilitatorLivenessOptions {
  /** Probe interval in ms once started. Default 30_000. */
  intervalMs?: number;
  /** Maximum age (ms) of a successful probe that still counts as fresh. Default 90_000. */
  maxAgeMs?: number;
  /** Clock in milliseconds. Defaults to `Date.now`. Injected for tests. */
  now?: () => number;
}

export interface FacilitatorLivenessSnapshot {
  state: SponsorReadinessState;
  /** Wall-clock ms of the last probe, or null when no probe has run. */
  atMs: number | null;
  /** Number of kinds the facilitator announced on the last success, or null. */
  kinds: number | null;
  /** Last probe failure message, when the last probe failed. */
  error?: string;
}

export interface FacilitatorLivenessTracker {
  /** Synchronous sponsor-readiness provider for `AgenticWalletManager`. */
  provider: SponsorReadinessProvider;
  /** Current snapshot (a copy). */
  state(): FacilitatorLivenessSnapshot;
  /**
   * Run one probe now; records the outcome and returns the state. Never throws.
   * A response with no usable kinds announcement is recorded as
   * `'unavailable'` with the reason, never as `'ready'` — probe() and
   * seed() apply the same structural floor.
   */
  probe(): Promise<SponsorReadinessState>;
  /**
   * Record an already-fetched `/supported` response as liveness
   * evidence, without performing another fetch. The stored snapshot is
   * exactly the shape a successful `probe()` stores (`ready`, the
   * current timestamp, the announced kinds count), so `provider()`
   * behaves identically to a successful probe. A structurally invalid
   * response is refused: the snapshot is left untouched and the current
   * provider state is returned — seeding never marks an invalid
   * response ready. Returns the provider state after the seed.
   */
  seed(supported: unknown): SponsorReadinessState;
  /** Start periodic probing. Returns a stop function. Safe to call twice. */
  start(): () => void;
  /** Stop periodic probing. */
  stop(): void;
}

function kindsOf(supported: unknown): number | null {
  if (supported && typeof supported === 'object') {
    const kinds = (supported as { kinds?: unknown }).kinds;
    if (Array.isArray(kinds)) return kinds.length;
  }
  return null;
}

/**
 * A `/supported` response is seedable only when it is structurally a
 * kinds announcement: an object whose `kinds` is a non-empty array.
 * Anything else (null, a primitive, no kinds, empty kinds) is not
 * evidence of a live facilitator and must never seed the tracker ready.
 * Full compatibility (network, scheme, version, sponsor address) is the
 * caller's check (`classifyCompatibility`); this is only the structural
 * floor the tracker itself enforces.
 */
function isSeedable(supported: unknown): boolean {
  if (!supported || typeof supported !== 'object') return false;
  const kinds = (supported as { kinds?: unknown }).kinds;
  return Array.isArray(kinds) && kinds.length > 0;
}

export function createFacilitatorLivenessTracker(
  facilitator: FacilitatorLivenessProbe,
  opts: FacilitatorLivenessOptions = {},
): FacilitatorLivenessTracker {
  const intervalMs = opts.intervalMs ?? 30_000;
  const maxAgeMs = opts.maxAgeMs ?? 90_000;
  const now = opts.now ?? (() => Date.now());
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) {
    throw new Error('facilitator liveness: intervalMs must be a positive integer');
  }
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0) {
    throw new Error('facilitator liveness: maxAgeMs must be a positive integer');
  }

  let snapshot: FacilitatorLivenessSnapshot = { state: 'unknown', atMs: null, kinds: null };
  let timer: NodeJS.Timeout | null = null;
  let inFlight: Promise<SponsorReadinessState> | null = null;

  // The injected clock can throw; a clock read that throws is never fresh
  // evidence, so it reports no time instead of propagating.
  const readClock = (): number | null => {
    try {
      return now();
    } catch {
      return null;
    }
  };

  const provider: SponsorReadinessProvider = () => {
    if (snapshot.atMs === null) return 'unknown';
    const current = readClock();
    if (current === null) return 'unknown';
    if (current - snapshot.atMs > maxAgeMs) return 'unknown';
    return snapshot.state;
  };

  const probe = async (): Promise<SponsorReadinessState> => {
    // In-flight guard: concurrent probes share one fetch instead of
    // racing each other — overlapping probes could otherwise resolve
    // out of order and leave the older outcome in the cell.
    if (inFlight !== null) return inFlight;
    const run = (async (): Promise<SponsorReadinessState> => {
      // The clock read is inside the guarded path: a throwing clock
      // records nothing and reports the current provider state, so
      // probe() never throws and the interval callback can never become
      // an unhandled rejection.
      const atMs = readClock();
      if (atMs === null) return provider();
      try {
        const supported = await facilitator.getSupported();
        if (!isSeedable(supported)) {
          // Same structural floor as seed(): a response that announces no
          // usable kinds is not evidence of a live facilitator. Record it
          // as unavailable (with the reason) instead of ready.
          snapshot = {
            state: 'unavailable',
            atMs,
            kinds: null,
            error: 'facilitator /supported response announces no usable kinds (kinds must be a non-empty array)',
          };
        } else {
          snapshot = { state: 'ready', atMs, kinds: kindsOf(supported) };
        }
      } catch (e) {
        snapshot = { state: 'unavailable', atMs, kinds: null, error: (e as Error)?.message ?? String(e) };
      }
      return snapshot.state;
    })();
    inFlight = run;
    try {
      return await run;
    } finally {
      if (inFlight === run) inFlight = null;
    }
  };

  const seed = (supported: unknown): SponsorReadinessState => {
    if (!isSeedable(supported)) return provider();
    const atMs = readClock();
    if (atMs === null) return provider();
    snapshot = { state: 'ready', atMs, kinds: kindsOf(supported) };
    return snapshot.state;
  };

  const start = (): (() => void) => {
    if (timer !== null) return stop;
    timer = setInterval(() => {
      void probe();
    }, intervalMs);
    // Never hold the process open for liveness alone; the launcher stops
    // the tracker explicitly on shutdown.
    timer.unref?.();
    return stop;
  };

  const stop = (): void => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  // The snapshot records the last probe outcome; the state it reports is
  // the live one: a success older than maxAgeMs is stale evidence and
  // reports 'unknown', exactly like provider(). The recorded timestamp
  // and kinds are kept so the staleness itself stays visible. A clock
  // that cannot be read reports the snapshot as recorded.
  const state = (): FacilitatorLivenessSnapshot => {
    if (snapshot.atMs !== null) {
      const current = readClock();
      if (current !== null && current - snapshot.atMs > maxAgeMs) {
        return { ...snapshot, state: 'unknown' };
      }
    }
    return { ...snapshot };
  };

  return {
    provider,
    state,
    probe,
    seed,
    start,
    stop,
  };
}

/** A liveness tracker bound to a fail-closed facilitator configuration. */
export interface ConfiguredFacilitatorLiveness {
  /** The resolved configuration (declared environment + normalized URL). */
  config: ResolvedFacilitatorConfig;
  /** The HTTP facilitator built from the resolved URL only. */
  facilitator: ConsumerFacilitator;
  /** The tracker probing that facilitator. */
  tracker: FacilitatorLivenessTracker;
}

/**
 * Build a facilitator liveness tracker from an unresolved configuration.
 *
 * The URL comes ONLY from `resolveFacilitatorConfig` — the caller names
 * the environment and the URL (flag, else environment variable) and the
 * resolver either returns the normalized URL or throws
 * `FacilitatorConfigError`. There is no default URL, no fallback, and
 * no path by which a staging or undeclared deployment reaches the
 * production facilitator port (8787). A misconfiguration is refused
 * here, before any probe runs and before any facilitator is built.
 *
 * `facilitatorOpts` carries only non-URL client options (timeout,
 * headers, attribution token); the URL itself is never accepted here.
 */
export function createFacilitatorLivenessTrackerFromConfig(
  input: FacilitatorConfigInput,
  trackerOpts: FacilitatorLivenessOptions = {},
  facilitatorOpts: Omit<HttpFacilitatorOptions, 'url'> = {},
): ConfiguredFacilitatorLiveness {
  const config = resolveFacilitatorConfig(input);
  const facilitator = createHttpFacilitator({ url: config.url, ...facilitatorOpts });
  const tracker = createFacilitatorLivenessTracker(facilitator, trackerOpts);
  return { config, facilitator, tracker };
}
