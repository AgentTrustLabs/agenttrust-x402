/**
 * Payment attribution tests — workstream D.
 *
 * Covers, all offline (mock signer, in-memory store, loopback HTTP, no chain):
 *   1. repository: setAttribution is first-writer-wins; listPayments filters by agent/wallet.
 *   2. core: settle records attribution at settle time; malformed attribution is refused;
 *      a second settle with different attribution cannot rewrite the first; a duplicate
 *      settle submits exactly once.
 *   3. HTTP: settle with attribution via createHttpFacilitator; GET /payments filters;
 *      GET /payment/:id matches the list item (same record shape, same attribution).
 *   4. authorizePayment threads attribution to the facilitator settle call.
 *   5. provider: a settle response whose hash does not match the chain (amount) is rejected.
 *
 * No real payment payload, no key, no wallet, no broadcast.
 */

import { eq, ok } from './helpers.mjs';
import { startFacilitator } from '../services/facilitator/src/server.js';
import { createMockSigner, type SponsorSigner } from '../services/facilitator/src/signer.js';
import { FacilitatorCore } from '../services/facilitator/src/core.js';
import { SqliteSettlementRepository } from '../services/facilitator/src/repository.js';
import { paymentDigest, requirementsKey } from '../services/facilitator/src/store.js';
import { createHttpFacilitator } from '../src/payments/x402Sdk.js';
import { authorizePayment, buildPaymentRequirements } from '../src/payments/x402.js';
import { createX402Provider, type ChainTransferSummary } from '../src/x402/provider.js';
import { buildPaymentRequired, preflightPaymentPayload } from '../src/payments/x402.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const PAY_TO = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SENDER = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const SPONSOR = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const RECIPIENT = '4MyVHYbRkAU6fqQsoSDzni6mrVz1KEvhDJoMVmDmrCgPBD8b7S';
const RESOURCE_URL = 'http://127.0.0.1/protected';
const HASH = 'ab'.repeat(32);
const NOW = 1_800_000_000; // fixed clock, seconds
const REAL_NOW = Math.floor(Date.now() / 1000);

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function payloadFixture(over: Record<string, unknown> = {}) {
  const requirements = {
    scheme: 'exact',
    network: CAIP2,
    asset: 'CCD',
    amount: '250000',
    payTo: PAY_TO,
    maxTimeoutSeconds: 300,
    extra: { feePayer: '3mockSponsorPlaceholderNotARealAccountAddress0000' },
  };
  return {
    x402Version: 2,
    resource: { url: (over.resourceUrl as string) ?? 'agenttrust://resource/1004' },
    accepted: { ...requirements },
    payload: {
      signedTransaction: {
        version: 1,
        header: {
          sender: SENDER,
          nonce: (over.nonce as number) ?? 7,
          expiry: (over.expiry as number) ?? ((over.nowSec as number) ?? NOW) + 200,
          numSignatures: 1,
          sponsor: { address: '3mockSponsorPlaceholderNotARealAccountAddress0000', numSignatures: 0 },
        },
        payload: { type: 'transfer', toAddress: PAY_TO, amount: '250000' },
        signatures: { sender: { 0: { 0: '00' } }, sponsor: {} },
      },
    },
  };
}

const envelope = (
  paymentPayload: unknown,
  paymentRequirements: unknown,
  attribution?: { agentId?: string; walletId?: string },
) => ({
  x402Version: 2,
  paymentPayload,
  paymentRequirements,
  ...(attribution ? { ...attribution } : {}),
});

const coreWith = (behaviour: 'submit-ok', opts: { signer?: SponsorSigner } = {}) => {
  const signer =
    opts.signer ?? createMockSigner({ network: CAIP2, behaviour, now: () => NOW * 1000 });
  return new FacilitatorCore({ network: CAIP2, signer, now: () => NOW * 1000 });
};

/** A mock signer that counts submitTransaction calls (delegates everything else). */
function countingSigner(): { signer: SponsorSigner; submits: () => number } {
  const inner = createMockSigner({ network: CAIP2, behaviour: 'submit-ok', now: () => NOW * 1000 });
  let n = 0;
  const signer: SponsorSigner = {
    info: () => inner.info(),
    addSponsorSignature: (tx, opts) => inner.addSponsorSignature(tx, opts),
    submitTransaction: async (tx, opts) => {
      n++;
      return inner.submitTransaction(tx, opts);
    },
    waitForFinalization: (h, t) => inner.waitForFinalization(h, t),
    simulated: true,
  };
  return { signer, submits: () => n };
}

// ═══ 1. repository: attribution storage + list filter ═══════════════════

test('01. setAttribution is first-writer-wins and never throws for an unknown digest', () => {
  const repo = new SqliteSettlementRepository(':memory:');
  try {
    const p = payloadFixture({ nonce: 11 });
    const digest = paymentDigest(p);
    const key = requirementsKey(p.accepted as never, 'agenttrust://resource/1004');
    repo.noteVerified(digest, key);
    repo.setAttribution(digest, { agentId: 'agent-1', walletId: 'w-1' });
    // A later write with different values must not overwrite the first.
    repo.setAttribution(digest, { agentId: 'agent-2', walletId: 'w-2' });
    // A partial write must not clobber the other column either.
    repo.setAttribution(digest, { walletId: 'w-9' });
    const row = repo.get(digest)!;
    eq(row.agent_id, 'agent-1', 'first agent wins');
    eq(row.wallet_id, 'w-1', 'first wallet wins');
    // Unknown digest: no-op, no throw.
    repo.setAttribution('00'.repeat(32), { agentId: 'ghost' });
    eq(repo.get('00'.repeat(32)), undefined, 'unknown digest stays unknown');
    // Empty attribution: no-op.
    repo.setAttribution(digest, {});
    eq(repo.get(digest)!.agent_id, 'agent-1', 'empty attribution changes nothing');
  } finally {
    repo.close();
  }
});

test('02. listPayments filters by agent, by wallet, and by both', () => {
  const repo = new SqliteSettlementRepository(':memory:');
  try {
    const seed = (nonce: number, attr: { agentId?: string; walletId?: string }) => {
      const p = payloadFixture({ nonce });
      const digest = paymentDigest(p);
      repo.noteVerified(digest, requirementsKey(p.accepted as never, 'agenttrust://resource/1004'));
      repo.setAttribution(digest, attr);
      return digest;
    };
    seed(21, { agentId: 'agent-1', walletId: 'w-1' });
    seed(22, { agentId: 'agent-1', walletId: 'w-2' });
    seed(23, { agentId: 'agent-2', walletId: 'w-1' });
    seed(24, {}); // unattributed row stays visible unfiltered, invisible filtered
    eq(repo.listPayments(10).length, 4, 'unfiltered returns all');
    eq(repo.listPayments(10, { agentId: 'agent-1' }).length, 2, 'agent filter');
    eq(repo.listPayments(10, { walletId: 'w-1' }).length, 2, 'wallet filter');
    const both = repo.listPayments(10, { agentId: 'agent-1', walletId: 'w-2' });
    eq(both.length, 1, 'agent+wallet filter');
    eq(both[0]!.wallet_id, 'w-2', 'the right row');
    eq(repo.listPayments(10, { agentId: 'nobody' }).length, 0, 'no match returns empty');
    // Filtered rows still carry the full record.
    const one = repo.listPayments(10, { agentId: 'agent-2' })[0]!;
    eq(one.agent_id, 'agent-2', 'agent on row');
    eq(one.wallet_id, 'w-1', 'wallet on row');
  } finally {
    repo.close();
  }
});

// ═══ 2. core: settle records attribution at settle time ═════════════════

test('03. settle with attribution records it on the payment row', async () => {
  const core = coreWith('submit-ok');
  const p = payloadFixture();
  const r = await core.settle(envelope(p, p.accepted, { agentId: 'agent-1', walletId: 'w-1' }));
  eq(r.success, true, 'settled');
  const row = core.store.get(paymentDigest(p))!;
  eq(row.agent_id, 'agent-1', 'agent recorded');
  eq(row.wallet_id, 'w-1', 'wallet recorded');
});

test('04. settle without attribution leaves the row unattributed (legacy preserved)', async () => {
  const core = coreWith('submit-ok');
  const p = payloadFixture();
  const r = await core.settle(envelope(p, p.accepted));
  eq(r.success, true, 'settled');
  const row = core.store.get(paymentDigest(p))!;
  eq(row.agent_id, null, 'agent null');
  eq(row.wallet_id, null, 'wallet null');
});

test('05. malformed attribution is refused fail-closed, never silently dropped', async () => {
  const core = coreWith('submit-ok');
  const bad: Array<[unknown, string]> = [
    [{ agentId: 123 }, 'non-string agentId'],
    [{ agentId: '' }, 'empty agentId'],
    [{ agentId: 'x'.repeat(129) }, 'over-long agentId'],
    [{ walletId: 'w\n1' }, 'control char in walletId'],
    [{ walletId: '' }, 'empty walletId'],
  ];
  for (let i = 0; i < bad.length; i++) {
    const [attr, label] = bad[i]!;
    const p = payloadFixture({ nonce: 31 + i });
    const r = await core.settle(envelope(p, p.accepted, attr as never));
    eq(r.success, false, `${label}: refused`);
    eq(r.errorReason, 'invalid_request', `${label}: reason`);
    eq(core.store.get(paymentDigest(p)), undefined, `${label}: no row created`);
  }
});

test('06. a second settle with different attribution cannot rewrite the first', async () => {
  const core = coreWith('submit-ok');
  const p = payloadFixture();
  const first = await core.settle(envelope(p, p.accepted, { agentId: 'agent-1', walletId: 'w-1' }));
  eq(first.success, true, 'first settled');
  const second = await core.settle(envelope(p, p.accepted, { agentId: 'agent-2', walletId: 'w-2' }));
  eq(second.success, true, 'second reports settled');
  eq(second.transaction, first.transaction, 'same transaction hash');
  eq((second.extra as Record<string, unknown>)['idempotentReplay'], true, 'marked idempotent replay');
  const row = core.store.get(paymentDigest(p))!;
  eq(row.agent_id, 'agent-1', 'first agent kept');
  eq(row.wallet_id, 'w-1', 'first wallet kept');
});

test('07. a duplicate settle submits exactly once (one settlement, not two)', async () => {
  const { signer, submits } = countingSigner();
  const core = coreWith('submit-ok', { signer });
  const p = payloadFixture();
  const first = await core.settle(envelope(p, p.accepted, { agentId: 'agent-1', walletId: 'w-1' }));
  const second = await core.settle(envelope(p, p.accepted, { agentId: 'agent-1', walletId: 'w-1' }));
  eq(first.success, true, 'first settled');
  eq(second.success, true, 'second reports settled');
  eq(second.transaction, first.transaction, 'same hash');
  eq(submits(), 1, 'exactly one submission');
});

// ═══ 3. HTTP: list filter + list/detail consistency ═════════════════════

test('08. HTTP settle with attribution is listed, filtered, and detailed consistently', async () => {
  const f = await startFacilitator({ FACILITATOR_MODE: 'mock', FACILITATOR_PORT: '0' });
  try {
    const http = createHttpFacilitator({ url: f.url });
    const p = payloadFixture({ nowSec: REAL_NOW });
    const settled = await http.settle(p as never, p.accepted as never, {
      attribution: { agentId: 'agent-1', walletId: 'w-1' },
    });
    eq((settled as Record<string, unknown>)['success'], true, 'settled over HTTP');

    const listRes = await fetch(`${f.url}/payments`);
    eq(listRes.status, 200, 'list status');
    const list = (await listRes.json()) as { payments: Array<Record<string, unknown>>; count: number };
    eq(list.count, 1, 'one payment listed');
    const item = list.payments[0]!;
    eq(item['agentId'], 'agent-1', 'list agent');
    eq(item['walletId'], 'w-1', 'list wallet');
    eq(item['amount'], '250000', 'list amount');
    eq(item['payTo'], PAY_TO, 'list payTo (provider)');
    eq(item['network'], CAIP2, 'list network');
    ok(typeof item['transactionHash'] === 'string' && (item['transactionHash'] as string).length === 64, 'list tx hash');

    // Agent filter: match returns it, another agent returns empty.
    const filtered = (await (await fetch(`${f.url}/payments?agent=agent-1`)).json()) as {
      payments: Array<Record<string, unknown>>;
      count: number;
    };
    eq(filtered.count, 1, 'agent filter matches');
    const other = (await (await fetch(`${f.url}/payments?agent=agent-2`)).json()) as { count: number };
    eq(other.count, 0, 'other agent sees nothing');
    const byWallet = (await (await fetch(`${f.url}/payments?wallet=w-1`)).json()) as { count: number };
    eq(byWallet.count, 1, 'wallet filter matches');
    const byBoth = (await (await fetch(`${f.url}/payments?agent=agent-1&wallet=w-2`)).json()) as {
      count: number;
    };
    eq(byBoth.count, 0, 'agent+wallet mismatch returns empty');

    // Detail: same payment, same attribution, same state/hash as the list item.
    const detailRes = await fetch(`${f.url}/payment/${item['paymentDigest']}`);
    eq(detailRes.status, 200, 'detail status');
    const detail = (await detailRes.json()) as Record<string, unknown>;
    eq(detail['paymentDigest'], item['paymentDigest'], 'detail digest matches list');
    eq(detail['state'], item['state'], 'detail state matches list');
    eq(detail['transactionHash'], item['transactionHash'], 'detail hash matches list');
    eq(detail['agentId'], 'agent-1', 'detail agent matches list');
    eq(detail['walletId'], 'w-1', 'detail wallet matches list');
    eq((detail['requirements'] as Record<string, unknown>)['amount'], '250000', 'detail amount matches list');
    eq((detail['requirements'] as Record<string, unknown>)['payTo'], PAY_TO, 'detail payTo matches list');
    // Honest states: the detail's `finalized` flag follows the STORED state
    // and never gets ahead of it. (In mock mode the mock signer reports
    // finalization, so the stored state IS `finalized` via the reconcile
    // path — and the settle response is marked simulated.)
    eq(detail['finalized'], detail['state'] === 'finalized', 'finalized flag follows stored state');
    eq(detail['state'], 'finalized', 'mock settle finalizes via the reconcile path');
    eq(
      ((settled as Record<string, unknown>)['extra'] as Record<string, unknown>)['simulated'],
      true,
      'mock settlement is marked simulated',
    );
  } finally {
    await f.close();
  }
});

test('09. HTTP list rejects a malformed agent filter instead of silently ignoring it', async () => {
  const f = await startFacilitator({ FACILITATOR_MODE: 'mock', FACILITATOR_PORT: '0' });
  try {
    const res = await fetch(`${f.url}/payments?agent=${'x'.repeat(129)}`);
    eq(res.status, 400, 'over-long agent filter is a 400');
    const body = (await res.json()) as Record<string, unknown>;
    eq(body['error'], 'invalid_request', 'reason');
  } finally {
    await f.close();
  }
});

test('10. HTTP settle without attribution lists the payment unattributed', async () => {
  const f = await startFacilitator({ FACILITATOR_MODE: 'mock', FACILITATOR_PORT: '0' });
  try {
    const http = createHttpFacilitator({ url: f.url });
    const p = payloadFixture({ nowSec: REAL_NOW });
    const settled = await http.settle(p as never, p.accepted as never);
    eq((settled as Record<string, unknown>)['success'], true, 'settled over HTTP');
    const list = (await (await fetch(`${f.url}/payments`)).json()) as {
      payments: Array<Record<string, unknown>>;
    };
    eq(list.payments.length, 1, 'one payment');
    eq(list.payments[0]!['agentId'], null, 'agent null');
    eq(list.payments[0]!['walletId'], null, 'wallet null');
  } finally {
    await f.close();
  }
});

// ═══ 4. authorizePayment threads attribution to settle ══════════════════

test('11. authorizePayment passes attribution to facilitator.settle, and omits it when absent', async () => {
  const seen: Array<{ args: number; attribution: unknown }> = [];
  const mockFacilitator = {
    verify: async () => ({ isValid: true }),
    settle: async (...args: unknown[]) => {
      const opts = args[2] as { attribution?: unknown } | undefined;
      seen.push({ args: args.length, attribution: opts?.attribution });
      return { success: true, transaction: HASH, network: CAIP2 };
    },
    getSupported: async () => ({ kinds: [] }),
  };
  const requirements = buildPaymentRequirements({
    payTo: PAY_TO,
    amountMicroCcd: '250000',
    maxTimeoutSeconds: 300,
    resourceUrl: 'agenttrust://resource/1004',
    network: CAIP2,
  });
  const p = payloadFixture();
  const granted = await authorizePayment({
    facilitator: mockFacilitator as never,
    paymentPayload: p,
    requirements,
    settle: true,
    nowSeconds: NOW,
    attribution: { agentId: 'agent-1', walletId: 'w-1' },
  });
  eq(granted.granted, true, 'granted');
  eq(seen.length, 1, 'settle called once');
  eq(
    JSON.stringify(seen[0]!.attribution),
    JSON.stringify({ agentId: 'agent-1', walletId: 'w-1' }),
    'attribution threaded to settle',
  );

  const plain = await authorizePayment({
    facilitator: mockFacilitator as never,
    paymentPayload: payloadFixture({ nonce: 41 }),
    requirements,
    settle: true,
    nowSeconds: NOW,
  });
  eq(plain.granted, true, 'granted without attribution');
  eq(seen.length, 2, 'settle called again');
  eq(seen[1]!.args, 2, 'no-attribution call stays two-arg');
  eq(seen[1]!.attribution, undefined, 'no attribution passed');
});

// ═══ 5. provider: settle response that does not match the chain is rejected

test('12. chain amount mismatch is rejected even though the facilitator reported success', async () => {
  const requirements = buildPaymentRequirements({
    payTo: RECIPIENT,
    amountMicroCcd: '1',
    maxTimeoutSeconds: 300,
    resourceUrl: RESOURCE_URL,
    feePayer: SPONSOR,
    network: CAIP2,
  });
  const chain: ChainTransferSummary = {
    status: 'finalized',
    sender: SENDER,
    sponsor: SPONSOR,
    recipient: RECIPIENT,
    amount: '2', // the chain says 2 microCCD; the requirement says 1
    network: CAIP2,
    blockHash: 'cd'.repeat(32),
    failed: false,
  };
  const provider = createX402Provider(
    {
      requirements,
      resourceUrl: RESOURCE_URL,
      description: 'Protected',
      resource: { secret: 'data' },
    },
    {
      facilitator: {
        verify: async () => ({ isValid: true }),
        settle: async () => ({ success: true, transaction: HASH, network: CAIP2 }),
      },
      chain: { readTransfer: async () => chain },
    },
    {
      preflight: (p, r, now) => preflightPaymentPayload(p, r as never, now),
      buildRequired: buildPaymentRequired,
      expectSender: SENDER,
      expectSponsor: SPONSOR,
    },
  );
  const payload = {
    x402Version: 2,
    resource: { url: RESOURCE_URL },
    requestId: 'req-1',
    accepted: requirements,
    payload: { signedTransaction: { version: 1, header: { expiry: Math.floor(Date.now() / 1000) + 200 } } },
  };
  const out = await provider.handlePayment(JSON.stringify(payload));
  eq(out.status, 402, 'status');
  eq(out.reason, 'chain_mismatch', 'reason: facilitator word alone never unlocks');
});

test('13. legacy database migrates additively: existing rows survive untouched', async () => {
  // Build a database with the PRE-attribution schema (no agent_id,
  // wallet_id, or rejection_observation_count), one settled row in it,
  // then open it through the repository: migrate() must add the columns
  // and leave the row exactly as it was.
  const { DatabaseSync } = await import('node:sqlite');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { unlinkSync } = await import('node:fs');
  const path = join(tmpdir(), `payment-attribution-legacy-${Date.now()}.db`);
  const legacy = new DatabaseSync(path);
  legacy.exec(`
    CREATE TABLE payments (
      payment_digest   TEXT PRIMARY KEY,
      requirements_key TEXT NOT NULL,
      state            TEXT NOT NULL,
      tx_hash          TEXT,
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL,
      attempted        INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE payment_claims (
      payment_digest   TEXT NOT NULL,
      requirements_key TEXT NOT NULL,
      claimed_at       INTEGER NOT NULL,
      PRIMARY KEY (payment_digest, requirements_key)
    );
    CREATE TABLE settlements (
      payment_digest TEXT PRIMARY KEY,
      tx_hash        TEXT NOT NULL,
      created_at     INTEGER NOT NULL
    );
    CREATE TABLE transitions (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      payment_digest TEXT NOT NULL,
      from_state     TEXT,
      to_state       TEXT NOT NULL,
      reason         TEXT NOT NULL,
      tx_hash        TEXT,
      evidence       TEXT,
      at             INTEGER NOT NULL
    );
  `);
  const digest = 'cd'.repeat(32);
  const key = 'ccd:4221332d34e1694168c2a0c0b3fd0f27|4MyVHYbRkAU6fqQsoSDzni6mrVz1KEvhDJoMVmDmrCgPBD8b7S|1|CCD|agenttrust://resource/1004';
  legacy.prepare('INSERT INTO payments VALUES (?,?,?,?,?,?,?)').run(digest, key, 'finalized', HASH, 1000, 2000, 1);
  legacy.prepare('INSERT INTO settlements VALUES (?,?,?)').run(digest, HASH, 1500);
  legacy.close();

  const repo = new SqliteSettlementRepository(path);
  try {
    const row = repo.get(digest)!;
    eq(row.state, 'finalized', 'legacy state preserved');
    eq(row.tx_hash, HASH, 'legacy hash preserved');
    eq(row.agent_id, null, 'legacy row has no agent');
    eq(row.wallet_id, null, 'legacy row has no wallet');
    eq(row.rejection_observation_count, 0, 'legacy row defaults the counter to 0');
    eq(repo.listPayments(10).length, 1, 'legacy row lists');
    // The migrated row accepts attribution afterwards (it is not frozen).
    repo.setAttribution(digest, { agentId: 'agent-1', walletId: 'w-1' });
    eq(repo.get(digest)!.agent_id, 'agent-1', 'attribution recordable after migration');
  } finally {
    repo.close();
    try {
      unlinkSync(path);
    } catch {
      /* best-effort cleanup */
    }
    for (const suffix of ['-wal', '-shm']) {
      try {
        unlinkSync(`${path}${suffix}`);
      } catch {
        /* best-effort cleanup */
      }
    }
  }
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
console.log(`\npayment-attribution: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
