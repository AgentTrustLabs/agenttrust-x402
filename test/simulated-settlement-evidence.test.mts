/**
 * Simulated settlement evidence — labeling tests.
 *
 * A settlement produced without a chain transaction must be labeled
 * simulated at every level a reader might check: the decision, its
 * reason, and the receipt. It must never carry an explorer URL, which
 * would point at a transaction that does not exist.
 *
 * Offline: the evidence producer runs in a temporary directory and
 * writes only there; the committed evidence file is read as-is.
 * No network, no facilitator, no keys.
 *
 * Run: ./node_modules/.bin/tsx --test test/simulated-settlement-evidence.test.mts
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, ok, ROOT } from './helpers.mjs';

const tests: Array<[string, () => void]> = [];
const test = (name: string, fn: () => void) => tests.push([name, fn]);

type EvidenceDoc = {
  facilitator?: string;
  decision?: {
    granted?: boolean;
    reason?: string;
    simulated?: boolean;
    receipt?: { simulated?: boolean; explorerUrl?: string } | null;
  };
};

function assertSimulatedLabeling(label: string, doc: EvidenceDoc) {
  ok(String(doc.facilitator ?? '').includes('MOCK'), `${label}: facilitator is named as a mock`);
  const decision = doc.decision;
  ok(decision, `${label}: decision present`);
  eq(decision?.simulated, true, `${label}: decision is marked simulated`);
  eq(decision?.reason, 'settled_simulated', `${label}: reason names the simulated settle`);
  ok(decision?.receipt, `${label}: receipt present`);
  eq(decision?.receipt?.simulated, true, `${label}: receipt is marked simulated`);
  eq(decision?.receipt?.explorerUrl, undefined, `${label}: receipt carries no explorer URL`);
  ok(!JSON.stringify(doc).includes('ccdexplorer.io'), `${label}: no explorer link anywhere`);
}

test('generated mock settlement evidence is labeled simulated, never as a live settlement', () => {
  const dir = mkdtempSync(join(tmpdir(), 'simulated-evidence-'));
  try {
    const run = spawnSync(
      process.execPath,
      [`${ROOT}node_modules/tsx/dist/cli.mjs`, `${ROOT}scripts/x402-evidence.mts`],
      { cwd: dir, encoding: 'utf8' },
    );
    eq(run.status, 0, `evidence producer exits cleanly: ${run.stderr ?? ''}`);
    const doc = JSON.parse(
      readFileSync(join(dir, 'docs/evidence/x402-payment/06-mock-settlement.json'), 'utf8'),
    ) as EvidenceDoc;
    assertSimulatedLabeling('generated evidence', doc);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('committed mock settlement evidence is labeled simulated, never as a live settlement', () => {
  const doc = JSON.parse(
    readFileSync(`${ROOT}docs/evidence/x402-payment/06-mock-settlement.json`, 'utf8'),
  ) as EvidenceDoc;
  assertSimulatedLabeling('committed evidence', doc);
});

let passed = 0;
let failed = 0;
for (const [name, fn] of tests) {
  try {
    fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}`);
    console.log(`     ${e instanceof Error ? e.message : e}`);
  }
}
console.log(`\nsimulated-settlement-evidence: ${passed}/${passed + failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
