/**
 * A2A durable task store tests (`src/a2a/taskStore.ts`).
 *
 * Covers: create/get/list (filters + pagination), state transitions with
 * an event per transition, payment-evidence recording, and durability
 * across close/reopen on a real file (the store is the same SQLite state
 * DB file the pairing server uses — the tables are created alongside the
 * existing tables without touching them).
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/a2a-task-store.test.mts
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, ok, notOk, throws } from './helpers.mjs';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import type { DatabaseSync } from 'node:sqlite';
import type { Task } from '../src/a2a/types.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function makeTask(id: string, state: string): Task {
  return {
    id,
    contextId: `ctx-${id}`,
    status: { state: state as Task['status']['state'], timestamp: '2026-11-23T03:00:00.000Z' },
    history: [],
  };
}

test('store: create + get round-trips the full task JSON and the record fields', () => {
  const store = new A2ATaskStore({ path: ':memory:' });
  try {
    const task = makeTask('t1', 'TASK_STATE_INPUT_REQUIRED');
    const rec = store.create({
      task,
      callerAgentId: 'agent-1',
      providerAgentId: '1004',
      walletId: 'w1',
      skillId: 'reverse_text',
      paymentStatus: 'required',
      requirementsJson: '{"amount":"1"}',
    });
    eq(rec.taskId, 't1', 'record id');
    eq(rec.callerAgentId, 'agent-1', 'caller recorded');
    eq(rec.providerAgentId, '1004', 'provider recorded');
    eq(rec.walletId, 'w1', 'wallet recorded');
    eq(rec.skillId, 'reverse_text', 'skill recorded');
    eq(rec.paymentStatus, 'required', 'payment status recorded');
    eq(rec.requirementsJson, '{"amount":"1"}', 'requirements JSON recorded');
    eq(rec.paymentDigest, null, 'no digest yet');
    eq(rec.txHash, null, 'no tx hash yet');
    const got = store.get('t1');
    ok(got !== null, 'get returns the record');
    eq(got?.taskState, 'TASK_STATE_INPUT_REQUIRED', 'get returns the state');
    const parsed = store.taskOf(got as never);
    eq(parsed?.id, 't1', 'stored task JSON parses back');
    eq(parsed?.contextId, 'ctx-t1', 'stored task context survives');
    eq(store.get('missing'), null, 'get on an unknown id is null');
    eq(store.taskOf({ taskJson: 'not json' } as never), null, 'unparseable task JSON is null, not a throw');
  } finally {
    store.close();
  }
});

test('store: every update appends a transition event; events are ordered oldest first', () => {
  const store = new A2ATaskStore({ path: ':memory:' });
  try {
    const task = makeTask('t2', 'TASK_STATE_SUBMITTED');
    store.create({ task, callerAgentId: 'agent-1', providerAgentId: '1004', skillId: 'echo', paymentStatus: 'not_required' });
    const events0 = store.events('t2');
    eq(events0.length, 1, 'create appends one event');
    eq(events0[0]?.fromState, null, 'create event has no from-state');
    eq(events0[0]?.toState, 'TASK_STATE_SUBMITTED', 'create event to-state is SUBMITTED');
    store.update('t2', { taskState: 'TASK_STATE_WORKING', detail: 'started' });
    store.update('t2', { taskState: 'TASK_STATE_COMPLETED', detail: 'done' });
    const events = store.events('t2');
    eq(events.length, 3, 'three events after two updates');
    eq(events[1]?.fromState, 'TASK_STATE_SUBMITTED', 'second event from-state');
    eq(events[1]?.toState, 'TASK_STATE_WORKING', 'second event to-state');
    eq(events[2]?.toState, 'TASK_STATE_COMPLETED', 'third event to-state');
    eq(events[2]?.detail, 'done', 'third event detail');
    eq(store.update('missing', { taskState: 'TASK_STATE_COMPLETED', detail: 'x' }), null, 'update on an unknown id is null');
    eq(store.events('missing').length, 0, 'no events for an unknown id');
  } finally {
    store.close();
  }
});

test('store: recordPayment stores the digest, tx hash, block, and facilitator ref', () => {
  const store = new A2ATaskStore({ path: ':memory:' });
  try {
    const task = makeTask('t3', 'TASK_STATE_INPUT_REQUIRED');
    store.create({ task, callerAgentId: 'agent-1', providerAgentId: '1004', walletId: 'w1', skillId: 'reverse_text', paymentStatus: 'required' });
    const rec = store.recordPayment('t3', {
      paymentStatus: 'settled',
      paymentDigest: 'aa'.repeat(32),
      txHash: 'bb'.repeat(32),
      block: 51107042,
      facilitatorRecordRef: 'aa'.repeat(32),
      detail: 'settled',
    });
    ok(rec !== null, 'recordPayment returns the record');
    eq(rec?.paymentStatus, 'settled', 'payment status is settled');
    eq(rec?.paymentDigest, 'aa'.repeat(32), 'digest recorded');
    eq(rec?.txHash, 'bb'.repeat(32), 'tx hash recorded');
    eq(rec?.block, 51107042, 'block recorded');
    eq(rec?.facilitatorRecordRef, 'aa'.repeat(32), 'facilitator ref recorded');
    eq(rec?.taskState, 'TASK_STATE_INPUT_REQUIRED', 'state untouched by recordPayment');
    eq(store.recordPayment('missing', { paymentStatus: 'settled', detail: 'x' }), null, 'recordPayment on an unknown id is null');
  } finally {
    store.close();
  }
});

test('store: list filters by state/payment/caller and paginates', () => {
  const store = new A2ATaskStore({ path: ':memory:' });
  try {
    for (let i = 0; i < 5; i++) {
      const state = i < 3 ? 'TASK_STATE_COMPLETED' : 'TASK_STATE_INPUT_REQUIRED';
      store.create({
        task: makeTask(`l${i}`, state),
        callerAgentId: i % 2 === 0 ? 'agent-1' : 'agent-2',
        providerAgentId: '1004',
        skillId: i < 3 ? 'echo' : 'reverse_text',
        paymentStatus: i < 3 ? 'not_required' : 'required',
      });
    }
    const all = store.list();
    eq(all.total, 5, 'five tasks total');
    eq(all.records.length, 5, 'five records returned');
    eq(store.list({ taskState: 'TASK_STATE_COMPLETED' }).total, 3, 'three completed');
    eq(store.list({ paymentStatus: 'required' }).total, 2, 'two awaiting payment');
    eq(store.list({ callerAgentId: 'agent-2' }).total, 2, 'two from agent-2');
    eq(store.list({ providerAgentId: '9999' }).total, 0, 'none from an unknown provider');
    const page1 = store.list({ limit: 2, offset: 0 });
    eq(page1.records.length, 2, 'page 1 has two');
    const page2 = store.list({ limit: 2, offset: 2 });
    eq(page2.records.length, 2, 'page 2 has two');
    const page3 = store.list({ limit: 2, offset: 4 });
    eq(page3.records.length, 1, 'page 3 has one');
    notOk(page1.records.some((r) => page2.records.some((p) => p.taskId === r.taskId)), 'pages do not overlap');
  } finally {
    store.close();
  }
});

test('store: records survive close/reopen on a real file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-task-store-'));
  try {
    const dbPath = join(dir, 'state.db');
    const first = new A2ATaskStore({ path: dbPath });
    first.create({
      task: makeTask('d1', 'TASK_STATE_COMPLETED'),
      callerAgentId: 'agent-1',
      providerAgentId: '1004',
      skillId: 'echo',
      paymentStatus: 'not_required',
    });
    first.recordPayment('d1', { paymentStatus: 'settled', paymentDigest: 'cc'.repeat(32), txHash: 'dd'.repeat(32), block: 51107042, facilitatorRecordRef: 'cc'.repeat(32), detail: 'settled' });
    first.close();
    const second = new A2ATaskStore({ path: dbPath });
    try {
      const rec = second.get('d1');
      ok(rec !== null, 'record survives reopen');
      eq(rec?.paymentStatus, 'settled', 'payment status survives');
      eq(rec?.txHash, 'dd'.repeat(32), 'tx hash survives');
      eq(rec?.block, 51107042, 'block survives');
      eq(second.events('d1').length, 2, 'events survive reopen');
      eq(second.list().total, 1, 'list sees the reopened record');
    } finally {
      second.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('store: a second open of the same file does not drop the tables', () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-task-store-'));
  try {
    const dbPath = join(dir, 'state.db');
    const a = new A2ATaskStore({ path: dbPath });
    a.create({ task: makeTask('s1', 'TASK_STATE_SUBMITTED'), callerAgentId: 'a', providerAgentId: '1004', skillId: 'echo', paymentStatus: 'not_required' });
    const b = new A2ATaskStore({ path: dbPath });
    try {
      eq(b.get('s1')?.taskId, 's1', 'second connection sees the row');
      b.create({ task: makeTask('s2', 'TASK_STATE_SUBMITTED'), callerAgentId: 'a', providerAgentId: '1004', skillId: 'echo', paymentStatus: 'not_required' });
      eq(a.list().total, 2, 'first connection sees the second row');
    } finally {
      b.close();
    }
    a.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('store: foreign keys are enforced — an event for a missing task fails instead of orphaning', () => {
  const store = new A2ATaskStore({ path: ':memory:' });
  try {
    const db = (store as unknown as { db: DatabaseSync }).db;
    const pragma = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
    eq(pragma.foreign_keys, 1, 'foreign keys are on for this connection');
    throws(
      () =>
        db
          .prepare(
            'INSERT INTO a2a_task_events (task_id, from_state, to_state, payment_status, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run('no-such-task', null, 'TASK_STATE_WORKING', 'required', 'orphan', new Date().toISOString()),
      'FOREIGN KEY',
      'event for a missing task is refused',
    );
    eq(store.events('no-such-task').length, 0, 'no orphan event was recorded');
  } finally {
    store.close();
  }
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
console.log(`\na2a-task-store: ${passed} passed, ${failed} failed (${tests.length} total)`);
process.exit(failed ? 1 : 0);
