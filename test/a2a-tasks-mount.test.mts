/**
 * A2A tasks API mounted into the pairing server (`src/pairing/server.ts`).
 *
 * Proves the mounted `GET /api/a2a/tasks` + `GET /api/a2a/tasks/:id` read
 * the SAME durable store the A2A server writes to (same state DB file, two
 * separate SQLite connections + the pairing server's own persistent
 * stores — the real multi-connection case), that a task survives a
 * restart of both processes, and that the mount fails closed (503) when
 * the tasks store is not wired.
 *
 * No payment is settled here: the facilitator stub THROWS on verify/settle,
 * and only the free `echo` skill is used. No broadcast, no signing.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/a2a-tasks-mount.test.mts
 */

import { createServer } from 'node:http';
import { eq, ok } from './helpers.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import { A2AServer } from '../src/a2a/server.js';
import { buildAgentTrustAgentCard, a2aAgentBasePath } from '../src/a2a/agentCard.js';
import { createA2AClient } from '../src/a2a/client.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { createPersistentStores } from '../src/pairing/persistentStores.js';
import { WalletSession } from '../src/pairing/walletSession.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const PAY_TO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const AGENT_ID = '1004';
const CALLER = 'agent-1';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'agenttrust-a2a-mount-'));
}

async function api(
  port: number,
  method: string,
  path: string,
): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

/** The facilitator stub THROWS on verify/settle: no settlement is ever attempted. */
function throwingFacilitator(): never {
  return {
    async verify(): Promise<never> {
      throw new Error('test facilitator: verify must not be called in the mount test');
    },
    async settle(): Promise<never> {
      throw new Error('test facilitator: settle must not be called in the mount test');
    },
    async getSupported() {
      return { kinds: [] };
    },
  } as never;
}

interface Rig {
  dir: string;
  stateDbPath: string;
  stores: ReturnType<typeof createPersistentStores>;
  a2aStore: A2ATaskStore;
  mountStore: A2ATaskStore;
  a2aUrl: string;
  a2aBaseUrl: string;
  a2aClient: ReturnType<typeof createA2AClient>;
  pairingPort: number;
  /** Close everything; keepDir=true leaves the temp dir (for restart tests). */
  close: (keepDir?: boolean) => Promise<void>;
}

/**
 * One rig: an A2A server + a pairing handler, each holding its OWN
 * connection to the SAME state DB file (plus the pairing server's own
 * persistent stores on that file — three connections total, the real
 * multi-process-access shape).
 */
async function openRig(): Promise<Rig> {
  const dir = tmpDir();
  const stores = createPersistentStores(dir);
  const stateDbPath = stores.stateDbPath;

  const a2aStore = new A2ATaskStore({ path: stateDbPath });
  const mountStore = new A2ATaskStore({ path: stateDbPath });

  const a2aHttp = createServer();
  await new Promise<void>((resolve) => a2aHttp.listen(0, '127.0.0.1', () => resolve()));
  const a2aAddr = a2aHttp.address() as AddressInfo;
  const a2aUrl = `http://127.0.0.1:${a2aAddr.port}`;
  const card = buildAgentTrustAgentCard({ agentId: AGENT_ID, origin: a2aUrl, payTo: PAY_TO });
  const a2a = new A2AServer({
    agentId: AGENT_ID,
    agentCard: card,
    basePath: a2aAgentBasePath(AGENT_ID),
    taskStore: a2aStore,
    facilitator: throwingFacilitator(),
    payTo: PAY_TO,
    feePayer: FEE_PAYER,
    network: CAIP2,
  });
  a2aHttp.on('request', a2a.requestListener);
  const a2aBaseUrl = `${a2aUrl}${a2aAgentBasePath(AGENT_ID)}`;

  const pairingHttp = createServer(
    createPairingHandler({
      store: stores.store,
      session: new WalletSession(),
      config: { network: CAIP2, defaultAgentId: AGENT_ID },
      getAccountInfo: async () => null,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
      permissions: stores.permissions,
      sessions: stores.sessions,
      a2aTasks: mountStore,
    }),
  );
  await new Promise<void>((resolve) => pairingHttp.listen(0, '127.0.0.1', () => resolve()));
  const pairingPort = (pairingHttp.address() as AddressInfo).port;

  return {
    dir,
    stateDbPath,
    stores,
    a2aStore,
    mountStore,
    a2aUrl,
    a2aBaseUrl,
    a2aClient: createA2AClient({ baseUrl: a2aBaseUrl }),
    pairingPort,
    close: (keepDir = false) =>
      new Promise<void>((resolve) => {
        pairingHttp.close(() => {
          a2aHttp.close(() => {
            try {
              mountStore.close();
            } catch {
              /* already closed */
            }
            try {
              a2aStore.close();
            } catch {
              /* already closed */
            }
            try {
              stores.close();
            } catch {
              /* already closed */
            }
            if (!keepDir) rmSync(dir, { recursive: true, force: true });
            resolve();
          });
        });
      }),
  };
}

/** Send a free echo task through the A2A server; returns its task id. */
async function sendEcho(rig: Rig, text: string): Promise<string> {
  const res = await rig.a2aClient.sendMessage({ text, skillId: 'echo', callerAgentId: CALLER });
  const task = (res as { task?: { id: string; status: { state: string } } }).task;
  ok(task, 'SendMessage returned a task');
  eq(task.status.state, 'TASK_STATE_COMPLETED', 'free echo completes');
  return task.id;
}

// ── mount reads the same store ──────────────────────────────────────────────

test('01. free echo task written via the A2A server is listed by the pairing server', async () => {
  const rig = await openRig();
  try {
    const taskId = await sendEcho(rig, 'hello mount');
    const list = await api(rig.pairingPort, 'GET', '/api/a2a/tasks');
    eq(list.status, 200, 'mounted list answers 200');
    eq(list.json.ok, true, 'mounted list ok');
    eq(list.json.total, 1, 'one task listed');
    const row = list.json.tasks[0];
    eq(row.taskId, taskId, 'same task id on both sides');
    eq(row.taskState, 'TASK_STATE_COMPLETED', 'same task state on both sides');
    eq(row.paymentStatus, 'not_required', 'free task needs no payment');
    eq(row.task.status.state, 'TASK_STATE_COMPLETED', 'embedded task JSON matches');
    eq(row.callerAgentId, CALLER, 'caller agent recorded');
    eq(row.providerAgentId, AGENT_ID, 'provider agent recorded');
    eq(row.skillId, 'echo', 'skill recorded');
  } finally {
    await rig.close();
  }
});

test('02. task detail via the mounted /api/a2a/tasks/:id carries record + task + events', async () => {
  const rig = await openRig();
  try {
    const taskId = await sendEcho(rig, 'detail check');
    const detail = await api(rig.pairingPort, 'GET', `/api/a2a/tasks/${taskId}`);
    eq(detail.status, 200, 'mounted detail answers 200');
    eq(detail.json.ok, true, 'mounted detail ok');
    eq(detail.json.taskId, taskId, 'detail task id');
    eq(detail.json.taskState, 'TASK_STATE_COMPLETED', 'detail task state');
    ok(detail.json.task, 'embedded task present');
    eq(detail.json.task.id, taskId, 'embedded task id');
    ok(Array.isArray(detail.json.events), 'events array present');
    ok(detail.json.events.length >= 1, 'at least the creation event is recorded');
    eq(detail.json.events[detail.json.events.length - 1].toState, 'TASK_STATE_COMPLETED', 'last event reaches COMPLETED');
  } finally {
    await rig.close();
  }
});

test('03. mounted list filters by state and callerAgentId', async () => {
  const rig = await openRig();
  try {
    await sendEcho(rig, 'filter me');
    const done = await api(rig.pairingPort, 'GET', '/api/a2a/tasks?state=TASK_STATE_COMPLETED');
    eq(done.json.total, 1, 'state filter finds the completed task');
    const failed = await api(rig.pairingPort, 'GET', '/api/a2a/tasks?state=TASK_STATE_FAILED');
    eq(failed.json.total, 0, 'state filter excludes other states');
    const mine = await api(rig.pairingPort, 'GET', `/api/a2a/tasks?callerAgentId=${CALLER}`);
    eq(mine.json.total, 1, 'caller filter finds my task');
    const other = await api(rig.pairingPort, 'GET', '/api/a2a/tasks?callerAgentId=someone-else');
    eq(other.json.total, 0, 'caller filter excludes other agents');
  } finally {
    await rig.close();
  }
});

test('04. mounted detail for an unknown task id is 404 task_not_found', async () => {
  const rig = await openRig();
  try {
    const res = await api(rig.pairingPort, 'GET', '/api/a2a/tasks/does-not-exist');
    eq(res.status, 404, 'unknown task is 404');
    eq(res.json.error, 'task_not_found', 'error names the missing task');
  } finally {
    await rig.close();
  }
});

test('05. mounted tasks API without the store fails closed with 503', async () => {
  const dir = tmpDir();
  const stores = createPersistentStores(dir);
  const pairingHttp = createServer(
    createPairingHandler({
      store: stores.store,
      session: new WalletSession(),
      config: { network: CAIP2, defaultAgentId: AGENT_ID },
      getAccountInfo: async () => null,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
      permissions: stores.permissions,
      sessions: stores.sessions,
      // No a2aTasks dep: the mount must fail closed, never serve stale/empty data.
    }),
  );
  try {
    await new Promise<void>((resolve) => pairingHttp.listen(0, '127.0.0.1', () => resolve()));
    const port = (pairingHttp.address() as AddressInfo).port;
    const list = await api(port, 'GET', '/api/a2a/tasks');
    eq(list.status, 503, 'no store → 503');
    eq(list.json.error, 'a2a_tasks_unavailable', 'error names the missing store');
    const detail = await api(port, 'GET', '/api/a2a/tasks/anything');
    eq(detail.status, 503, 'detail without store → 503');
  } finally {
    await new Promise<void>((resolve) => pairingHttp.close(() => resolve()));
    try {
      stores.close();
    } catch {
      /* already closed */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── restart durability ──────────────────────────────────────────────────────

test('06. task survives a restart of both servers, readable via the mount and via GetTask', async () => {
  const rig = await openRig();
  const taskId = await sendEcho(rig, 'survive restart');
  const stateDbPath = rig.stateDbPath;
  const dir = rig.dir;
  // Full restart: close both HTTP servers AND every SQLite connection —
  // but KEEP the directory (close() deletes it by default).
  await rig.close(true);

  // Reopen on the same state DB file, as a fresh process would.
  const stores2 = createPersistentStores(dir);
  const a2aStore2 = new A2ATaskStore({ path: stateDbPath });
  const mountStore2 = new A2ATaskStore({ path: stateDbPath });
  const a2aHttp2 = createServer();
  try {
    await new Promise<void>((resolve) => a2aHttp2.listen(0, '127.0.0.1', () => resolve()));
    const a2aUrl2 = `http://127.0.0.1:${(a2aHttp2.address() as AddressInfo).port}`;
    const card2 = buildAgentTrustAgentCard({ agentId: AGENT_ID, origin: a2aUrl2, payTo: PAY_TO });
    const a2a2 = new A2AServer({
      agentId: AGENT_ID,
      agentCard: card2,
      basePath: a2aAgentBasePath(AGENT_ID),
      taskStore: a2aStore2,
      facilitator: throwingFacilitator(),
      payTo: PAY_TO,
      feePayer: FEE_PAYER,
      network: CAIP2,
    });
    a2aHttp2.on('request', a2a2.requestListener);
    const pairingHttp2 = createServer(
      createPairingHandler({
        store: stores2.store,
        session: new WalletSession(),
        config: { network: CAIP2, defaultAgentId: AGENT_ID },
        getAccountInfo: async () => null,
        verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
        permissions: stores2.permissions,
        sessions: stores2.sessions,
        a2aTasks: mountStore2,
      }),
    );
    await new Promise<void>((resolve) => pairingHttp2.listen(0, '127.0.0.1', () => resolve()));
    const pairingPort2 = (pairingHttp2.address() as AddressInfo).port;
    try {
      // Mounted read API on the restarted pairing server.
      const detail = await api(pairingPort2, 'GET', `/api/a2a/tasks/${taskId}`);
      eq(detail.status, 200, 'task still readable via the mount after restart');
      eq(detail.json.taskId, taskId, 'same task id after restart');
      eq(detail.json.taskState, 'TASK_STATE_COMPLETED', 'same task state after restart');
      // JSON-RPC GetTask on the restarted A2A server.
      const client2 = createA2AClient({ baseUrl: `${a2aUrl2}${a2aAgentBasePath(AGENT_ID)}` });
      const task = await client2.getTask(taskId);
      eq(task.id, taskId, 'GetTask returns the same task after restart');
      eq(task.status.state, 'TASK_STATE_COMPLETED', 'GetTask state survives restart');
    } finally {
      await new Promise<void>((resolve) => pairingHttp2.close(() => resolve()));
      await new Promise<void>((resolve) => a2aHttp2.close(() => resolve()));
    }
  } finally {
    try {
      mountStore2.close();
    } catch {
      /* already closed */
    }
    try {
      a2aStore2.close();
    } catch {
      /* already closed */
    }
    try {
      stores2.close();
    } catch {
      /* already closed */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── contention smoke test ───────────────────────────────────────────────────

test('07. rapid writes + reads across the two connections never hit "database is locked"', async () => {
  const rig = await openRig();
  try {
    for (let i = 0; i < 10; i++) {
      const taskId = await sendEcho(rig, `contention ${i}`);
      ok(taskId.length > 0, `task ${i} written`);
      const list = await api(rig.pairingPort, 'GET', '/api/a2a/tasks');
      eq(list.status, 200, `list read ${i} answers 200`);
      eq(list.json.total, i + 1, `list sees ${i + 1} tasks after write ${i}`);
    }
    const finalList = await api(rig.pairingPort, 'GET', '/api/a2a/tasks?limit=200');
    eq(finalList.json.total, 10, 'all 10 tasks visible via the mount');
  } finally {
    await rig.close();
  }
});

// ── runner ──────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
const failures: string[] = [];
for (const [name, fn] of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed += 1;
    failures.push(name);
    console.log(`FAIL ${name}`);
    console.log(e instanceof Error ? e.stack ?? e.message : String(e));
  }
}
console.log(`\na2a-tasks-mount: ${passed}/${passed + failed} passed, ${failed} failed`);
if (failures.length > 0) console.log(`failed: ${failures.join(', ')}`);
process.exit(failed === 0 ? 0 : 1);
