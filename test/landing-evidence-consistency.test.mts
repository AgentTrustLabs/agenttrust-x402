/**
 * Landing-page settlement claims stay internally consistent: the
 * finalized count in the stats row is the only finalized claim, and
 * recorded historical transfers are never labelled as finalized
 * settlements or counted toward that total.
 */

import { eq, ok } from './helpers.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const html = readFileSync(join(process.cwd(), 'web', 'landing.html'), 'utf8');

const tests: Array<[string, () => void]> = [];
const test = (name: string, fn: () => void) => { tests.push([name, fn]); };

test('01. the finalized stat counts one evidence-backed settlement', () => {
  ok(html.includes('<div class="num">1</div><div class="lbl">Finalized settlements with on-chain evidence</div>'),
    'stat names one finalized settlement with on-chain evidence');
});

test('02. no recorded transfer row claims finalized status', () => {
  const rows = html.match(/<span class="tx-status">[^<]*<\/span>/g) ?? [];
  ok(rows.length > 0, 'recorded transfer rows are preserved');
  for (const row of rows) {
    eq(row.includes('FINALIZED'), false, 'row status does not claim finalized: ' + row);
  }
});

test('03. the section copy does not present every figure as a settlement', () => {
  eq(html.includes('Every figure below is a real Testnet settlement'), false,
    'blanket settlement claim removed');
  ok(html.includes('not counted in the finalized total'),
    'copy separates recorded transfers from the finalized total');
});

let failed = 0;
for (const [name, fn] of tests) {
  try { fn(); console.log('ok   ' + name); }
  catch (e) { failed++; console.error('FAIL ' + name + ': ' + (e instanceof Error ? e.message : String(e))); }
}
console.log(`landing-evidence-consistency: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
