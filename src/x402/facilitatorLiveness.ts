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
 *   - last probe succeeded (and is fresh) → `'ready'`.
 *
 * The provider never performs I/O and never throws. `probe()` never
 * throws either: a failed probe is recorded as `'unavailable'`.
 *
 * This is a LIVENESS signal only: a probe success means the facilitator
 * answers `/supported`. It does NOT prove real mode (a mock facilitator
 * answers too — see G4 in the A2A Testnet runner doc) and it does NOT
 * replace the payment pipeline's own live facilitator verify/settle at
 * payment time. The readiness sponsor condition is a pre-gate; the
 * settlement proof is the facilitator settle + the independent chain
 * verification gate in `src/a2a/server.ts`.
 *
 * Long-running processes (the pairing-server launcher) call `probe()`
 * once at startup and `start()` for periodic refresh. One-shot
 * processes (the A2A Testnet runner) probe once and read the cell;
 * they do not need the interval.
 */

import type { SponsorReadinessProvider, SponsorReadinessState } from '../pairing/agenticWallet.js';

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
  /** Run one probe now; records the outcome and returns the state. Never throws. */
  probe(): Promise<SponsorReadinessState>;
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

  const provider: SponsorReadinessProvider = () => {
    if (snapshot.atMs === null) return 'unknown';
    if (now() - snapshot.atMs > maxAgeMs) return 'unknown';
    return snapshot.state;
  };

  const probe = async (): Promise<SponsorReadinessState> => {
    const atMs = now();
    try {
      const supported = await facilitator.getSupported();
      snapshot = { state: 'ready', atMs, kinds: kindsOf(supported) };
    } catch (e) {
      snapshot = { state: 'unavailable', atMs, kinds: null, error: (e as Error)?.message ?? String(e) };
    }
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

  return {
    provider,
    state: () => ({ ...snapshot }),
    probe,
    start,
    stop,
  };
}
