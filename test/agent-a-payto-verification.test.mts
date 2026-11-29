/**
 * Agent A payTo Testnet verification — Workstream C (Testnet Activation
 * Unblock & Provisioning Preflight Sprint, 23 Nov 2026).
 *
 * Resolves the payTo Testnet blocker from the previous sprint: the pinned
 * recipient `4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5` (Agent B,
 * A2A `reverse_text`) does not exist on Concordium Testnet (confirmed twice
 * last sprint, best blocks 51,181,097 and 51,181,287).
 *
 * What this suite proves:
 *   Section A (source, no network) — the five binding locations split by
 *     payment flow. The codebase has TWO payTos for TWO distinct services:
 *       - A2A flow (Agent B `reverse_text`): `KNOWN_AGENT_B_PAYTO` +
 *         the prepared policy allowlist + the A2A server's payTo (from
 *         Agent B's wallet record) all name `4EfgogKPX…` (payTo B).
 *       - Protected-resource flow (`svc_agenttrust_x402`): the provider
 *         configuration `AGENTTRUST_PAY_TO` + the resource-server default
 *         + the registry record all name `3dX7PEbU…` (the recipient of
 *         the 8 verified live payments).
 *     Challenge validation and the facilitator binding follow the
 *     requirement's payTo (they are flow-agnostic); the permission
 *     allowlist is the enforcement point for the recipient.
 *   Section B (live, read-only) — the pinned payTo B is re-queried twice
 *     (independent clients), the candidate `3dX7PEbU…` is queried twice,
 *     and owner/sponsor controls + the fixture address are recorded.
 *     No signing, no submission, no broadcast, no state change.
 *   Section C (source, no network) — the candidate is usable: it is not
 *     the sponsor, not the owner, and switching the recipient is a policy
 *     change (fresh signed owner grant), not a code change.
 *
 * Live-section behaviour: the suite probes the node once at startup
 * (getConsensusStatus, 15 s timeout). If the node is unreachable the
 * Section B tests are SKIPPED (counted separately, never silently
 * passed, never a failure) and the suite still exits 0 when every other
 * test passes. When the node is reachable the live tests run and must
 * pass. Run live: node node_modules/tsx/dist/cli.mjs
 * test/agent-a-payto-verification.test.mts
 *
 * OPERATOR CORRECTION: `3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf`
 * is the OWNER PRIMARY wallet, NOT a provider payTo. `3dX7PEbU…` is the
 * retired historical payTo, never an owner. No independently
 * verified provider recipient exists in this workspace: the provider flow
 * is BLOCKED. This suite now proves the fail-closed role separation.
 */

import { readFileSync } from 'node:fs';
import { generateKeyPairSync, sign } from 'node:crypto';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import { credentials } from '@grpc/grpc-js';
import { eq, ok, notOk } from './helpers.mjs';
import { AGENTTRUST_PAY_TO, agenttrustServiceInput } from '../src/discovery/firstProvider.js';
import { OWNER_PRIMARY_WALLET, providerPayToProblem } from '../src/core/walletRoles.js';
import { validateAgentRequirement } from '../src/x402/agentSenderSigning.js';
import { PermissionManager, validateBoundedAutoPolicy } from '../src/pairing/permissions.js';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const KNOWN_GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const NODE_HOST = 'grpc.testnet.concordium.com';
const NODE_PORT = 20000;

const PAY_TO_B = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const OWNER_PRIMARY = OWNER_PRIMARY_WALLET; // operator correction: owner wallet is not a provider
const TEST_RECIPIENT = '4MyVHYbRkAU6fqQsoSDzni6mrVz1KEvhDJoMVmDmrCgPBD8b7S';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SPONSOR = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const FIXTURE_ADDR = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const AGENT_A = 'agent-1';
const CLOCK0 = 1_000_000_000_000; // ms
const NOW0 = 1_000_000_000; // seconds

/** The prepared Agent A bounded autonomous policy (NOT activated) — as in D's suite. */
const AGENT_A_POLICY = {
  perTxMicroCcd: 1n,
  dailyMicroCcd: 10n,
  periodMicroCcd: 100n,
  periodSeconds: 7 * 86400,
  recipientAllowlist: [PAY_TO_B],
};

const tests: Array<[string, () => Promise<string | void> | string | void]> = [];
const test = (name: string, fn: () => Promise<string | void> | string | void) => tests.push([name, fn]);

const ROOT = new URL('..', import.meta.url).pathname;
const readSrc = (p: string) => readFileSync(`${ROOT}${p}`, 'utf8');

// ── live-node probe (once, at startup; 15 s timeout) ─────────────────────────

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timeout after ${ms}ms: ${what}`)), ms)),
  ]);
}

interface LiveProbe { reachable: boolean; reason?: string; bestBlockHeight?: number; bestBlockHash?: string; genesis?: string }
let LIVE: LiveProbe = { reachable: false, reason: 'not probed' };
{
  const client = new ConcordiumGRPCNodeClient(NODE_HOST, NODE_PORT, credentials.createSsl());
  try {
    const consensus: any = await withTimeout(client.getConsensusStatus(), 15_000, 'getConsensusStatus');
    const genesis = String(consensus?.genesisBlock ?? '');
    const height = Number(consensus?.bestBlockHeight ?? NaN);
    if (genesis !== KNOWN_GENESIS) {
      LIVE = { reachable: false, reason: `genesis mismatch: node reports ${genesis}` };
    } else if (!Number.isSafeInteger(height) || height <= 0) {
      LIVE = { reachable: false, reason: 'consensus returned no usable best block height' };
    } else {
      LIVE = { reachable: true, bestBlockHeight: height, bestBlockHash: String(consensus?.bestBlock ?? ''), genesis };
    }
  } catch (e) {
    LIVE = { reachable: false, reason: String((e as Error).message).slice(0, 200) };
  } finally {
    try { (client as any).close?.(); } catch { /* ignore */ }
  }
  console.log(`live probe: ${LIVE.reachable ? `node reachable (best block ${LIVE.bestBlockHeight})` : `node unreachable — Section B will SKIP (${LIVE.reason})`}`);
}

/** Run a read-only query against a FRESH client (independent query). */
async function withFreshClient<T>(fn: (client: ConcordiumGRPCNodeClient) => Promise<T>): Promise<T> {
  const client = new ConcordiumGRPCNodeClient(NODE_HOST, NODE_PORT, credentials.createSsl());
  try {
    return await withTimeout(fn(client), 20_000, 'node query');
  } finally {
    try { (client as any).close?.(); } catch { /* ignore */ }
  }
}

type AccountQuery = { exists: true; balanceCcd: string; nonce: string; threshold: string } | { exists: false; error: string };

async function queryAccount(address: string): Promise<AccountQuery> {
  return withFreshClient(async (client) => {
    try {
      const info: any = await client.getAccountInfo(AccountAddress.fromBase58(address));
      return {
        exists: true as const,
        balanceCcd: String(info?.accountAmount ?? '?'),
        nonce: String(info?.accountNonce ?? '?'),
        threshold: String(info?.accountThreshold ?? '?'),
      };
    } catch (e) {
      return { exists: false as const, error: String((e as Error).message).slice(0, 200) };
    }
  });
}

/** Skip marker for the live section when the node is unreachable. */
function needLive(): 'skipped' | void {
  if (!LIVE.reachable) return 'skipped';
}

// ── fixtures (permission gate) ───────────────────────────────────────────────

function makeTestKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      const sig = sign(null, Buffer.from(digest), privateKey);
      return { 0: { 0: sig.toString('hex') } };
    },
    getSignatureCount() { return 1n; },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address: OWNER, verifyKey: rawPub }) };
}

async function grantBounded(m: PermissionManager, allowlist: string[]) {
  const key = makeTestKey();
  const challenge = m.issueChallenge({ walletAddress: OWNER, agentId: AGENT_A, network: CAIP2, action: 'grant' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, key.signer as never);
  return m.grantBoundedAutoPolicy({
    walletAddress: OWNER,
    agentId: AGENT_A,
    network: CAIP2,
    pairingId: 'pairing-a',
    perTxMicroCcd: AGENT_A_POLICY.perTxMicroCcd,
    dailyMicroCcd: AGENT_A_POLICY.dailyMicroCcd,
    periodMicroCcd: AGENT_A_POLICY.periodMicroCcd,
    periodSeconds: AGENT_A_POLICY.periodSeconds,
    recipientAllowlist: allowlist,
    expiresAt: NOW0 + 86400,
    challenge,
    signature,
    accountInfo: key.accountInfo as never,
  });
}

function payArgs(recipient: string, amount = '1') {
  return { walletAddress: OWNER, agentId: AGENT_A, network: CAIP2, recipient, amountMicroCcd: amount };
}

function requirement(payTo: string) {
  return {
    scheme: 'exact',
    network: CAIP2,
    asset: 'CCD',
    amount: '1',
    payTo,
    maxTimeoutSeconds: 300,
    extra: { feePayer: SPONSOR },
  };
}

// ── Section A — source binding (no network) ──────────────────────────────────

test('A01. provider payTo is UNVERIFIED (owner wallet is not a provider)', () => {
  eq(AGENTTRUST_PAY_TO, null, 'no baked-in provider payTo');
  ok(providerPayToProblem(OWNER_PRIMARY) !== null, 'owner wallet refused as provider payTo');
});

test('A02. resource-server has no owner-wallet PAY_TO default', () => {
  const src = readSrc('scripts/x402-resource-server.mts');
  notOk(src.includes(`?? '${OWNER_PRIMARY}'`), 'no owner-wallet default');
  ok(src.includes('providerPayToProblem'), 'fail-closed validation wired');
  ok(src.includes('buildServicePaymentRequirements(firstService!, resourceUrl'), 'registry-first path present');
});

test('A03. service input requires an explicit verified recipient', () => {
  let threw = false;
  try { agenttrustServiceInput('https://api.sabokun.my.id/agenttrust/protected', OWNER_PRIMARY); } catch { threw = true; }
  ok(threw, 'owner wallet refused');
  const input = agenttrustServiceInput('https://api.sabokun.my.id/agenttrust/protected', TEST_RECIPIENT);
  eq(input.pricing.payTo, TEST_RECIPIENT, 'explicit test recipient bound');
  eq(input.network, CAIP2, 'service network Testnet');
  const registry = readSrc('src/discovery/registry.ts');
  ok(registry.includes('payTo: service.pricing.payTo,'), 'buildServicePaymentRequirements uses pricing.payTo');
});

test('A04. KNOWN_AGENT_B_PAYTO is 4EfgogKPX…', () => {
  const src = readSrc('scripts/a2a-testnet-e2e.mts');
  ok(src.includes(`const KNOWN_AGENT_B_PAYTO = '${PAY_TO_B}';`), 'KNOWN_AGENT_B_PAYTO literal');
  ok(src.includes("Agent B's payTo, only used when it cannot be read from the shared state DB."), 'fallback-only comment');
});

test('A05. A2A server payTo comes from the provider wallet record', () => {
  const src = readSrc('scripts/a2a-server.mts');
  ok(src.includes('const payTo = providerWallet?.accountAddress ?? null;'), 'payTo from wallet record');
  ok(src.includes('paid skills DISABLED'), 'no account → paid skills disabled');
});

test('A06. runner payTo resolution order is override > state DB > KNOWN_AGENT_B_PAYTO', () => {
  const src = readSrc('scripts/a2a-testnet-e2e.mts');
  ok(src.includes("let payToB = args['agent-b-payto'] ?? null;"), 'override wins');
  ok(src.includes('payToB = walletB?.accountAddress ?? null;'), 'state DB second');
  ok(src.includes('if (!payToB) payToB = KNOWN_AGENT_B_PAYTO;'), 'KNOWN fallback last');
});

test('A07. prepared policy allowlist is exactly [payTo B]', () => {
  eq(JSON.stringify(AGENT_A_POLICY.recipientAllowlist), JSON.stringify([PAY_TO_B]), 'allowlist');
  eq(validateBoundedAutoPolicy({ ...AGENT_A_POLICY, expiresAt: NOW0 + 86400 }, NOW0).ok, true, 'prepared spec validates');
  const dSrc = readSrc('test/agent-a-autonomous-policy.test.mts');
  ok(dSrc.includes(`const PAY_TO_B = '${PAY_TO_B}';`), 'D suite pins the same payTo B');
  ok(dSrc.includes('recipientAllowlist: [PAY_TO_B],'), 'D suite allowlist is payTo B only');
});

test('A08. protected-resource recipient is BLOCKED; A2A payTo is separate', () => {
  eq(AGENTTRUST_PAY_TO, null, 'no provider payTo baked in');
  eq(PAY_TO_B, '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5', 'A2A flow recipient');
  notOk(PAY_TO_B === OWNER_PRIMARY, 'A2A payTo is not the owner wallet');
});

test('A09. challenge validation is syntactic; role gate is separate', () => {
  eq(validateAgentRequirement(requirement(PAY_TO_B), CAIP2), null, 'payTo B validates');
  eq(validateAgentRequirement(requirement(TEST_RECIPIENT), CAIP2), null, 'test recipient validates');
  eq(validateAgentRequirement(requirement('not-an-address'), CAIP2), 'invalid_payto', 'garbage refused');
  const selfPay = { ...requirement(TEST_RECIPIENT), extra: { feePayer: TEST_RECIPIENT } };
  eq(validateAgentRequirement(selfPay, CAIP2), 'sponsor_is_recipient', 'feePayer == payTo refused');
});

test('A10. policy allowlist enforces recipient, owner wallet cannot be granted', async () => {
  const mB = new PermissionManager({ now: () => CLOCK0 });
  const gB = await grantBounded(mB, [PAY_TO_B]);
  eq(gB.ok, true, 'payTo B policy granted');
  eq(mB.checkAndReserve(payArgs(PAY_TO_B)).ok, true, 'payment to payTo B allowed');
  const rB = mB.checkAndReserve(payArgs(TEST_RECIPIENT));
  eq(rB.ok, false, 'other recipient refused under payTo B policy');
  eq((rB as { reason: string }).reason, 'recipient_not_allowed', 'reason');
  mB.close();

  const mC = new PermissionManager({ now: () => CLOCK0 });
  const gC = await grantBounded(mC, [OWNER_PRIMARY]);
  eq(gC.ok, false, 'owner-wallet allowlist refused at grant');
  eq((gC as { reason: string }).reason, 'recipient_is_owner_wallet', 'reason');
  mC.close();
});

test('A11. facilitator binding follows the requirement payTo (signed recipient, ground truth)', () => {
  const core = readSrc('services/facilitator/src/core.ts');
  ok(core.includes("recipient: String(this.signedRecipientOf(payload) ?? acceptedAny['payTo'])"), 'signed-recipient binding');
  const authz = readSrc('services/facilitator/src/authorization.ts');
  ok(authz.includes("if (ev.recipient !== request.recipient) mismatches.push('recipient');"), 'on-chain recipient must match request');
});

// ── Section B — live read-only Testnet queries (skip if node unreachable) ───

test('B01. consensus: genesis matches known Testnet genesis; best block recorded', async () => {
  const skip = needLive();
  if (skip) return skip;
  eq(LIVE.genesis, KNOWN_GENESIS, 'genesis');
  ok(Number.isSafeInteger(LIVE.bestBlockHeight) && (LIVE.bestBlockHeight as number) > 51_000_000, 'best block height sane');
  console.log(`    live: best block height ${LIVE.bestBlockHeight} hash ${String(LIVE.bestBlockHash).slice(0, 16)}…`);
});

test('B02. payTo B does not exist — first query (fresh client)', async () => {
  const skip = needLive();
  if (skip) return skip;
  const r = await queryAccount(PAY_TO_B);
  eq(r.exists, false, 'payTo B must not exist');
  ok(/not found/i.test((r as { error: string }).error), 'node error is not-found');
  console.log(`    live: payTo B query → ${ (r as { error: string }).error }`);
});

test('B03. payTo B does not exist — second independent query (fresh client)', async () => {
  const skip = needLive();
  if (skip) return skip;
  const r = await queryAccount(PAY_TO_B);
  eq(r.exists, false, 'payTo B must not exist on re-query');
  ok(/not found/i.test((r as { error: string }).error), 'node error is not-found on re-query');
});

test('B04. owner primary wallet exists — first query (fresh client)', async () => {
  const skip = needLive();
  if (skip) return skip;
  const r = await queryAccount(OWNER_PRIMARY);
  eq(r.exists, true, 'owner primary wallet must exist');
  if (r.exists) {
    eq(r.threshold, '1', 'threshold 1');
    ok(/^\d+$/.test(r.nonce), 'nonce is an integer');
    console.log(`    live: owner primary balance=${r.balanceCcd} CCD nonce=${r.nonce} threshold=${r.threshold}`);
  }
});

test('B05. owner primary wallet exists — second independent query (fresh client)', async () => {
  const skip = needLive();
  if (skip) return skip;
  const r = await queryAccount(OWNER_PRIMARY);
  eq(r.exists, true, 'owner primary wallet must exist on re-query');
  if (r.exists) {
    eq(r.threshold, '1', 'threshold 1 on re-query');
    console.log(`    live: owner primary re-query balance=${r.balanceCcd} CCD nonce=${r.nonce} threshold=${r.threshold}`);
  }
});

test('B06. registry agent owner + sponsor exist', async () => {
  const skip = needLive();
  if (skip) return skip;
  const registryOwner = await queryAccount(OWNER);
  eq(registryOwner.exists, true, 'CIS-8004 token owner exists');
  if (registryOwner.exists) console.log(`    live: registry agent owner balance=${registryOwner.balanceCcd} CCD nonce=${registryOwner.nonce}`);
  const sponsor = await queryAccount(SPONSOR);
  eq(sponsor.exists, true, 'sponsor exists');
  if (sponsor.exists) console.log(`    live: sponsor balance=${sponsor.balanceCcd} CCD nonce=${sponsor.nonce} threshold=${sponsor.threshold}`);
});

test('B07. fixture address exists by coincidence but is NOT a provider recipient', async () => {
  const skip = needLive();
  if (skip) return skip;
  const r = await queryAccount(FIXTURE_ADDR);
  eq(r.exists, true, 'fixture address happens to exist (coincidence, recorded)');
  notOk(FIXTURE_ADDR === OWNER_PRIMARY, 'fixture is not the owner wallet');
  notOk(FIXTURE_ADDR === PAY_TO_B, 'fixture is not payTo B');
  notOk(AGENT_A_POLICY.recipientAllowlist.includes(FIXTURE_ADDR), 'fixture is not in the prepared allowlist');
  if (r.exists) console.log(`    live: fixture balance=${r.balanceCcd} CCD nonce=${r.nonce} — exists by coincidence only`);
});

// ── Section C — role protection (no network) ─────────────────────────────────

test('C01. test recipient is not the sponsor', () => {
  notOk(TEST_RECIPIENT === SPONSOR, 'recipient != sponsor');
  const selfPay = { ...requirement(TEST_RECIPIENT), extra: { feePayer: TEST_RECIPIENT } };
  eq(validateAgentRequirement(selfPay, CAIP2), 'sponsor_is_recipient', 'recipient as its own sponsor refused');
  eq(validateAgentRequirement(requirement(TEST_RECIPIENT), CAIP2), null, 'recipient with real sponsor validates');
});

test('C02. owner wallet is never a provider recipient', () => {
  ok(providerPayToProblem(OWNER_PRIMARY) !== null, 'owner wallet refused');
  notOk(OWNER_PRIMARY === OWNER, 'owner primary != registry agent owner');
  notOk(PAY_TO_B === OWNER_PRIMARY, 'payTo B != owner primary');
});

test('C03. switching the recipient is a policy change, not a code change', () => {
  const testSpec = { ...AGENT_A_POLICY, recipientAllowlist: [TEST_RECIPIENT], expiresAt: NOW0 + 86400 };
  eq(validateBoundedAutoPolicy(testSpec, NOW0).ok, true, 'explicit test recipient spec validates structurally');
  notOk(JSON.stringify(testSpec.recipientAllowlist) === JSON.stringify(AGENT_A_POLICY.recipientAllowlist), 'test spec differs from the prepared spec');
  const ownerSpec = { ...AGENT_A_POLICY, recipientAllowlist: [OWNER_PRIMARY], expiresAt: NOW0 + 86400 };
  eq(validateBoundedAutoPolicy(ownerSpec, NOW0).ok, false, 'owner-wallet recipient cannot become active');
});

// ── runner ──────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
let skipped = 0;
for (const [name, fn] of tests) {
  try {
    const r = await fn();
    if (r === 'skipped') {
      skipped++;
      console.log('SKIP ', name, '— node unreachable, live evidence not collected');
    } else {
      passed++;
      console.log('ok  ', name);
    }
  } catch (err) {
    failed++;
    console.log('FAIL', name);
    console.error(err instanceof Error ? err.stack ?? err.message : err);
  }
}
console.log(`\nagent-a-payto-verification: ${passed}/${tests.length} passed, ${skipped} skipped, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
