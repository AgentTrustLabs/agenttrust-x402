/**
 * Direct x402 payment — Agent A pays 1 microCCD to the provider (4dWn…).
 *
 * ONE-SHOT, operator-authorized (2026-11-25 ~09:56 WIB) for exactly one
 * payment: sender Agent A 32Vs…, recipient provider 4dWn…, amount exactly
 * 1 microCCD, Concordium Testnet, sponsor fee payer 3xRV… via the real
 * facilitator. This is the FIRST real x402 payment for AgentTrust.
 *
 * Flow (the normal application path, minus the A2A server — Agent B has no
 * provisioned wallet in this staging setup, so the A2A runner's card/skill
 * precondition cannot pass; the paid resource is the x402 resource server
 * itself):
 *   GET resource            → 402 (amount 1, payTo 4dWn…, feePayer 3xRV…)
 *   permission gate         → isPaymentAllowed (owner 3o2…, agent 1004)
 *   approval (TTY)          → operator types APPROVE 1 MICROCCD
 *   reservation             → checkAndReserve via createPaymentGate
 *                             (atomic; daily + period quota enforced)
 *   build + sign            → AgentPaymentPayloadFactory over
 *                             AgenticWalletManager (permission gate at
 *                             signing time + Agent A signing via IPC)
 *   retry with X-PAYMENT    → resource server settles via facilitator
 *   settlement + chain      → payment-response + INDEPENDENT on-chain read
 *                             (ConcordiumChainVerifier); the facilitator's
 *                             word alone never finalizes a reservation
 *   reservation outcome     → finalized → spending recorded once
 *                             definitive failure → reservation released
 *                             outcome_unknown → reservation RETAINED
 *                             (quota stays held until reconciled)
 *
 * Fail-closed: any mismatch (sender, recipient, amount, network, sponsor,
 * permission, facilitator) aborts BEFORE signing. Exactly one payment.
 * The operator must type exactly `APPROVE 1 MICROCCD` at an interactive
 * terminal (stdin must be a TTY); piped approval is refused. No retry on
 * outcome_unknown — reconcile by digest first.
 *
 * Env: AGENT_SIGNING_SECRET (required, 64+ hex — never printed/logged).
 *      AGENTTRUST_STATE_DB, AGENTTRUST_WALLET_DB, AGENTTRUST_FACILITATOR_URL.
 * Run as a non-root user (the signing service refuses uid 0).
 */

import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PaymentRequirements } from '@x402/core/types';
import { createPersistentStores } from '../src/pairing/persistentStores.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { AgenticWalletManager } from '../src/pairing/agenticWallet.js';
import { ensureAgentSigningService } from '../src/pairing/agentSigningService.js';
import { agentKeyStoreDir } from '../src/pairing/walletSigner.js';
import { createPaymentGate } from '../src/pairing/paymentGate.js';
import { createHttpFacilitator } from '../src/payments/x402Sdk.js';
import { CCD_TESTNET_CAIP2 } from '../src/payments/x402.js';
import { classifyCompatibility } from '../src/payments/facilitator.js';
import {
  agentWalletsPort,
  createAgentPaymentPayloadFactory,
  createGrpcNonceProvider,
} from '../src/x402/agentSenderSigning.js';
import { fetchPaidResource } from '../src/x402/client.js';
import { ConcordiumChainVerifier } from '../src/x402/concordiumChainVerifier.js';
import {
  classifyDirectPayOutcome,
  decideFromChain,
} from '../src/x402/directPaySettlement.js';
import { TESTNET } from '../src/core/types.js';
import { AgentRegistryMcp } from '../src/registry/mcpClient.js';
import { resolveRegistryOwner } from '../src/pairing/agentTrust.js';

const NETWORK = CCD_TESTNET_CAIP2;
const AGENT_ID = '1004';
const SENDER = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const RECIPIENT = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SPONSOR = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const AMOUNT = '1';
const RESOURCE_URL = 'http://127.0.0.1:4590/protected';
const FACILITATOR_URL = 'http://127.0.0.1:8787';
const NODE_HOST = 'grpc.testnet.concordium.com';
const NODE_PORT = 20000;
const APPROVAL_PHRASE = 'APPROVE 1 MICROCCD';

function fail(message: string): never {
  console.error(`x402-direct-pay: ${message}`);
  process.exit(1);
}

async function promptLine(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise<string>((resolve) => rl.question(question, resolve));
  } finally {
    rl.close();
  }
}

/**
 * Build the X-PAYMENT envelope for a signed payload.
 *
 * `agentId` / `walletId` ride top-level on the envelope: the resource
 * server's provider reads attribution only from top-level envelope keys
 * and threads it to the facilitator's settle request, so a payment made
 * through this script is attributable to the paying agent. The values
 * come from the caller's own agent and wallet records (the agent id and
 * the wallet id of the record the payload was built from). The provider
 * validates them (non-empty, at most 128 chars, no control chars);
 * malformed attribution refuses the payment instead of being dropped.
 */
export function buildDirectPayEnvelope(args: {
  requirements: PaymentRequirements;
  payload: unknown;
  resourceUrl: string;
  requestId: string;
  agentId: string;
  walletId: string;
}): Record<string, unknown> {
  return {
    x402Version: 2,
    accepted: args.requirements,
    payload: args.payload,
    resource: { url: args.resourceUrl },
    requestId: args.requestId,
    agentId: args.agentId,
    walletId: args.walletId,
  };
}

/**
 * Resolve the registry owner account for one agent token id, live from
 * the CIS-8004 registry. The owner is registry state, never a constant:
 * after the owner migration the wallet record is keyed to the registry
 * owner, so the record lookup below uses the resolved owner. A registry
 * that cannot be read, a missing record, or a non-active record fails
 * here — the script never proceeds with a guessed owner.
 */
async function ownerAccountForAgent(agentId: string): Promise<string> {
  const registryUrl = process.env.AGENTTRUST_REGISTRY_URL ?? TESTNET.mcpUrl;
  const registry = new AgentRegistryMcp(registryUrl, 'testnet');
  const resolution = await resolveRegistryOwner(
    async (_network, tokenId) => {
      const record = await registry.callToolRaw<Record<string, unknown>>('agent_of', { token_id: tokenId });
      return { agents: [record] };
    },
    agentId,
    NETWORK,
  );
  if (!resolution.ok) fail(`registry owner lookup failed for agent ${agentId}: ${resolution.reason}`);
  return resolution.ownerAccount;
}

async function main(): Promise<void> {
  const stateDbPath =
    process.env.AGENTTRUST_STATE_DB ?? '/home/ubuntu/agenttrust-e2e-staging/state/e2e.sqlite';
  const walletDbPath =
    process.env.AGENTTRUST_WALLET_DB ?? '/home/ubuntu/agenttrust-e2e-staging/state/wallets.db';
  const facilitatorUrl = (process.env.AGENTTRUST_FACILITATOR_URL ?? FACILITATOR_URL).replace(/\/+$/, '');
  const signingSecret = process.env.AGENT_SIGNING_SECRET;
  if (!signingSecret || signingSecret.length < 64) fail('AGENT_SIGNING_SECRET is required (64+ hex)');
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  if (uid === 0) fail('refusing to run as root (uid 0)');

  // Wallet-record owner key for agent 1004's provisioned wallet: the
  // registry owner, resolved live. Against a record that still names the
  // previous owner the lookup below fails closed.
  const OWNER = await ownerAccountForAgent(AGENT_ID);

  // The factory re-derives `<dir>/pairing-permissions.db` from a directory
  // unless AGENTTRUST_STATE_DB names the file explicitly, so passing only
  // the directory would silently open a different database than the one
  // resolved above. Pin the resolved file explicitly before opening.
  process.env.AGENTTRUST_STATE_DB = stateDbPath;
  const stateDir = dirname(stateDbPath);
  const stores = createPersistentStores(stateDir);
  const permissions = stores.permissions;
  const walletStore = new WalletStore({ path: walletDbPath });

  // ── Precondition 1: Agent A wallet ──
  const walletA = walletStore.find(OWNER, AGENT_ID, NETWORK);
  if (!walletA) fail(`Agent A wallet not found (owner ${OWNER}, agent ${AGENT_ID})`);
  if (walletA.accountAddress !== SENDER) fail(`Agent A sender mismatch: ${walletA.accountAddress} != ${SENDER}`);
  if (walletA.status !== 'active') fail(`Agent A wallet status is ${walletA.status}`);
  if (walletA.fundingStatus !== 'funded') fail(`Agent A wallet funding is ${walletA.fundingStatus}`);
  console.log(`precondition: Agent A wallet ${walletA.walletId} active+funded, sender ${SENDER}`);

  // ── Precondition 2: permission allows exactly this payment (early, read-only) ──
  // The authoritative reservation happens after approval, via the payment
  // gate below; this early check only avoids prompting for a payment the
  // gate would refuse.
  const allowed = permissions.isPaymentAllowed({
    walletAddress: OWNER,
    agentId: AGENT_ID,
    network: NETWORK,
    recipient: RECIPIENT,
    amountMicroCcd: AMOUNT,
    context: RESOURCE_URL,
  });
  if (!allowed.ok) fail(`permission gate refuses this payment: ${(allowed as { reason: string }).reason}`);
  // isPaymentAllowed already enforces expiry (returns permission_expired);
  // the live expiry was verified in preflight: 1795660162 (2026-11-26T02:29:22Z).
  const nowSec = Math.floor(Date.now() / 1000);
  console.log(
    `precondition: permission allows 1 microCCD to ${RECIPIENT} (bounded_auto, expiresAt 1795660162, ${1795660162 - nowSec}s left)`,
  );

  // ── Precondition 3: signing service reachable ──
  const signingSocket = process.env.AGENTTRUST_SIGNING_SOCKET ?? join(stateDir, 'agent-signing.sock');
  let signingHandle;
  try {
    signingHandle = await ensureAgentSigningService({
      socketPath: signingSocket,
      network: NETWORK,
      allowedUid: uid,
      keyRoot: agentKeyStoreDir(stateDir),
      authorizationSecret: signingSecret,
    });
  } catch (e) {
    fail(`signing service unreachable: ${(e as Error).message}`);
  }
  console.log(`precondition: signing service ${signingHandle.spawned ? 'spawned' : 'reused'} at ${signingSocket}`);

  // ── Precondition 4: facilitator reachable, Testnet, expected sponsor ──
  const facilitator = createHttpFacilitator({ url: facilitatorUrl });
  let supported;
  try {
    supported = await facilitator.getSupported();
  } catch (e) {
    fail(`facilitator unreachable at ${facilitatorUrl}: ${(e as Error).message}`);
  }
  const compat = classifyCompatibility(supported, NETWORK);
  if (!compat.usable || !compat.feePayer) fail(`facilitator not usable: ${compat.reason}`);
  if (compat.feePayer !== SPONSOR) fail(`facilitator feePayer ${compat.feePayer} != expected sponsor ${SPONSOR}`);
  console.log(`precondition: facilitator reachable at ${facilitatorUrl} (feePayer ${compat.feePayer}, exact/Testnet)`);

  // ── Precondition 5: payment readiness (account + credential + recovery + signing + funded + sponsor + policy) ──
  let sponsorState: 'ready' | 'unavailable' | 'unknown' = 'ready';
  const walletManager = new AgenticWalletManager({
    store: walletStore,
    keyStore: signingHandle.client,
    permissions,
    pairingStore: stores.store,
    sponsorReadiness: () => sponsorState,
  });
  const readiness = walletManager.getPaymentReadiness(walletA.walletId);
  if (!readiness.ready) {
    fail(`Agent A wallet not payment-ready: missing [${readiness.missing.join(', ')}]`);
  }
  console.log(`precondition: Agent A payment-ready (account ${readiness.accountAddress})`);

  // ── Precondition 6: the live 402 demands exactly this payment ──
  const probe = await fetch(RESOURCE_URL);
  if (probe.status !== 402) fail(`resource server did not return 402 (got ${probe.status})`);
  const challenge = (await probe.json()) as {
    accepts?: Array<{ amount?: string; payTo?: string; network?: string; extra?: { feePayer?: string } }>;
  };
  const accept = challenge.accepts?.[0];
  if (!accept) fail('402 carries no accepts entry');
  if (accept.amount !== AMOUNT) fail(`402 amount ${accept.amount} != ${AMOUNT}`);
  if (accept.payTo !== RECIPIENT) fail(`402 payTo ${accept.payTo} != ${RECIPIENT}`);
  if (accept.network !== NETWORK) fail(`402 network ${accept.network} != ${NETWORK}`);
  if (accept.extra?.feePayer !== SPONSOR) fail(`402 feePayer ${accept.extra?.feePayer} != ${SPONSOR}`);
  console.log(`precondition: 402 demands exactly 1 microCCD to ${RECIPIENT} (feePayer ${SPONSOR})`);

  // ── Approval (TTY only; the operator authorized this ONE payment) ──
  if (!process.stdin.isTTY) {
    fail('stdin is not a TTY — re-run from a terminal and type the approval phrase; piped approval is refused.');
  }
  console.log('APPROVAL — this submits a real Testnet transaction (1 microCCD from Agent A).');
  console.log(`Type exactly ${APPROVAL_PHRASE} to approve this ONE payment. Anything else aborts.`);
  const typed = (await promptLine('approval: ')).trim();
  if (typed !== APPROVAL_PHRASE) fail('approval phrase does not match — NOTHING was done (no payment attempted).');
  console.log('approval accepted. Reserving quota, then running the real x402 payment…');

  // ── Reservation: atomic quota check + reserve, BEFORE signing/broadcast ──
  // Same gate the provider payment executor uses: isPaymentAllowed (limits,
  // allowlist, expiry) + checkAndReserve in one transaction. A refusal
  // aborts here — nothing is signed or broadcast.
  const gateResult = createPaymentGate(permissions, {
    walletAddress: OWNER,
    agentId: AGENT_ID,
    network: NETWORK,
    recipient: RECIPIENT,
    amountMicroCcd: AMOUNT,
    context: RESOURCE_URL,
  });
  if (!gateResult.ok) fail(`payment gate unavailable: ${gateResult.reason}`);
  const gate = gateResult.gate;
  const reserved = gate.permissionCheck({
    recipient: RECIPIENT,
    amountMicroCcd: AMOUNT,
    network: NETWORK,
    nowSeconds: Math.floor(Date.now() / 1000),
  });
  if (!reserved.ok) fail(`quota reservation refused: ${reserved.reason} — NOTHING was signed or broadcast.`);
  const reservationId = reserved.reservationId!;
  console.log(`reservation: ${reservationId} (1 microCCD held against daily + period quota)`);

  // ── Execute: 402 → permission-gated IPC-signed payload → X-PAYMENT → settlement ──
  // `signed` is true only once the payload was actually built and signed;
  // it separates a transport failure before signing (release) from one
  // after signing (retain — the signed payload may have reached the server).
  let signed = false;
  const factory = createAgentPaymentPayloadFactory({
    wallets: agentWalletsPort(walletManager),
    getNextNonce: createGrpcNonceProvider({ host: NODE_HOST, port: NODE_PORT, network: NETWORK }),
  });
  const result = await fetchPaidResource(RESOURCE_URL, {
    createPaymentPayload: async ({ requirements, resourceUrl, requestId }) => {
      const built = await factory(requirements, {
        agentId: AGENT_ID,
        ownerWalletAddress: OWNER,
        network: NETWORK,
      });
      if (!built.ok) throw new Error(`payment refused: ${built.reason}`);
      console.log(`signed: sender=${built.sender} nonce=${built.nonce} digest=${built.digest} energy=${built.energy} NRG`);
      signed = true;
      return buildDirectPayEnvelope({
        requirements,
        payload: built.payload,
        resourceUrl,
        requestId,
        agentId: AGENT_ID,
        walletId: built.walletId,
      });
    },
  });

  console.log(`result: status=${result.status}`);
  console.log(JSON.stringify(result.body, null, 2));
  if ((result as { paymentResponse?: unknown }).paymentResponse) {
    console.log(`settlement: ${JSON.stringify((result as { paymentResponse: unknown }).paymentResponse)}`);
  }
  if ((result as { error?: string }).error) {
    console.log(
      `failed at stage: ${(result as { error: string }).error}${(result as { errorDetail?: string }).errorDetail ? ` — ${(result as { errorDetail: string }).errorDetail}` : ''}`,
    );
  }

  // ── Reservation outcome: classify, then (for a claimed settlement) verify on-chain ──
  let action = classifyDirectPayOutcome(result, signed);
  if (action === 'verify_chain') {
    const txHash = String((result.paymentResponse as Record<string, unknown>).transaction);
    const verifier = new ConcordiumChainVerifier({ host: NODE_HOST, port: NODE_PORT, network: NETWORK });
    let chain;
    try {
      chain = await verifier.readTransfer(txHash);
    } catch {
      chain = { status: 'unavailable' } as const;
    }
    console.log(
      `chain: tx ${txHash} status=${chain.status}${chain.failed ? ' failed=true' : ''}${chain.blockHash ? ` block=${chain.blockHash}` : ''}`,
    );
    action = decideFromChain(chain, { sender: SENDER, recipient: RECIPIENT, amount: AMOUNT, network: NETWORK });
  }

  let exitCode = 1;
  if (action === 'finalize') {
    gate.onSettleSuccess(reservationId);
    console.log(`reservation ${reservationId} FINALIZED — 1 microCCD recorded once against daily + period quota`);
    exitCode = result.status === 200 ? 0 : 1;
  } else if (action === 'release') {
    gate.onSettleFail(reservationId);
    console.log(`reservation ${reservationId} RELEASED — nothing was spent (quota freed)`);
  } else {
    gate.onAmbiguous(reservationId);
    console.log(
      `reservation ${reservationId} RETAINED (outcome_unknown) — quota stays held; reconcile by payment digest before reusing it`,
    );
  }
  try {
    signingHandle.close();
  } catch {
    /* ignore */
  }
  stores.close();
  process.exit(exitCode);
}

// Run only when executed directly, not when imported (a test imports this
// module to check the envelope builder). tsx puts the script path in argv;
// an importing process (test runner) does not.
const invokedDirectly = process.argv.slice(1).some((arg) => {
  try {
    return resolve(arg) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
});
if (invokedDirectly) {
  main().catch((e) => {
    console.error('x402-direct-pay failed:', e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
