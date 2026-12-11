/**
 * Consumed-payment replay claims: a claim recorded before a restart is
 * still refused after it, on either the transaction hash or the
 * request id. The in-memory form keeps its existing behaviour.
 */

import { eq } from './helpers.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReplayStore } from '../src/x402/provider.js';

const tests: Array<[string, () => void]> = [];
const test = (name: string, fn: () => void) => { tests.push([name, fn]); };

test('01. a durable claim survives a new store instance on the same file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'replay-store-'));
  try {
    const path = join(dir, 'replay.db');
    const first = new ReplayStore(path);
    eq(first.claim('req-1', 'hash-1'), true, 'first claim accepted');
    eq(first.claim('req-1', 'hash-2'), false, 'same request id refused');
    eq(first.claim('req-2', 'hash-1'), false, 'same hash refused');
    first.close();

    const reopened = new ReplayStore(path);
    eq(reopened.hasHash('hash-1'), true, 'hash remembered after reopen');
    eq(reopened.hasRequestId('req-1'), true, 'request id remembered after reopen');
    eq(reopened.claim('req-1', 'hash-1'), false, 'replayed pair refused after reopen');
    eq(reopened.claim('req-3', 'hash-3'), true, 'fresh pair still accepted');
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('02. the in-memory form still claims exactly once', () => {
  const store = new ReplayStore();
  eq(store.claim('req-a', 'hash-a'), true, 'first claim accepted');
  eq(store.claim('req-a', 'hash-a'), false, 'second claim refused');
  eq(store.hasHash('hash-a'), true, 'hash recorded');
  eq(store.hasRequestId('req-a'), true, 'request id recorded');
  store.close();
});

let failed = 0;
for (const [name, fn] of tests) {
  try { fn(); console.log('ok   ' + name); }
  catch (e) { failed++; console.error('FAIL ' + name + ': ' + (e instanceof Error ? e.message : String(e))); }
}
console.log(`replay-store: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
