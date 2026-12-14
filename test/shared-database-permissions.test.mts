/**
 * Shared-database file permission tests.
 *
 * The state and wallet databases are opened by two processes running as
 * different users in one shared group, so a newly created file must be
 * group-writable (0660) even under a restrictive umask. SQLite creates
 * files 0644, which a 0007 umask turns into group-read-only 0640; the
 * second process then fails with "attempt to write a readonly database".
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/shared-database-permissions.test.mts
 */

import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, ok } from './helpers.mjs';
import { openStateDb } from '../src/pairing/persistentState.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import type { Task } from '../src/a2a/types.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

function eqMode(path: string, expected: number, label: string): void {
  eq(modeOf(path).toString(8), expected.toString(8), label);
}

function withRestrictiveUmask<T>(fn: () => T): T {
  const previous = process.umask(0o007);
  try {
    return fn();
  } finally {
    process.umask(previous);
  }
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'shared-db-permissions-'));
}

test('openStateDb: a new database is group-writable under umask 0007', () => {
  const dir = tempDir();
  try {
    const path = join(dir, 'state.db');
    const db = withRestrictiveUmask(() => openStateDb(path));
    try {
      eqMode(path, 0o660, 'state database mode');
      for (const suffix of ['-wal', '-shm']) {
        if (existsSync(`${path}${suffix}`)) {
          eqMode(`${path}${suffix}`, 0o660, `state database ${suffix} mode`);
        }
      }
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WalletStore: a new database is group-writable under umask 0007', () => {
  const dir = tempDir();
  try {
    const path = join(dir, 'wallets.db');
    const store = withRestrictiveUmask(() => new WalletStore({ path }));
    try {
      eqMode(path, 0o660, 'wallet database mode');
      for (const suffix of ['-wal', '-shm']) {
        if (existsSync(`${path}${suffix}`)) {
          eqMode(`${path}${suffix}`, 0o660, `wallet database ${suffix} mode`);
        }
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A2ATaskStore: a new database is group-writable under umask 0007', () => {
  const dir = tempDir();
  try {
    const path = join(dir, 'state.db');
    const store = withRestrictiveUmask(() => new A2ATaskStore({ path }));
    try {
      eqMode(path, 0o660, 'task database mode');
      for (const suffix of ['-wal', '-shm']) {
        if (existsSync(`${path}${suffix}`)) {
          eqMode(`${path}${suffix}`, 0o660, `task database ${suffix} mode`);
        }
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reopening corrects a drifted mode and keeps existing records', () => {
  const dir = tempDir();
  try {
    const path = join(dir, 'state.db');
    const task: Task = {
      id: 't1',
      contextId: 'ctx-t1',
      status: { state: 'TASK_STATE_INPUT_REQUIRED', timestamp: '2026-11-23T03:00:00.000Z' },
      history: [],
    };
    const first = new A2ATaskStore({ path });
    first.create({
      task,
      callerAgentId: 'agent-1',
      providerAgentId: '1004',
      skillId: 'reverse_text',
      paymentStatus: 'required',
    });
    first.close();

    chmodSync(path, 0o640);
    eqMode(path, 0o640, 'drifted mode before reopen');

    const second = withRestrictiveUmask(() => new A2ATaskStore({ path }));
    try {
      eqMode(path, 0o660, 'mode corrected on reopen');
      const rec = second.get('t1');
      ok(rec !== null, 'existing record survives reopen');
      eq(rec?.skillId, 'reverse_text', 'existing record content intact');
    } finally {
      second.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(':memory: databases still open for every shared store', () => {
  const db = openStateDb(':memory:');
  db.close();
  const wallets = new WalletStore({ path: ':memory:' });
  wallets.close();
  const tasks = new A2ATaskStore({ path: ':memory:' });
  tasks.close();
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
console.log(`\nshared-database-permissions: ${passed} passed, ${failed} failed (${tests.length} total)`);
process.exit(failed ? 1 : 0);
