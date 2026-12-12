/**
 * CIS-8004 identity + Agent Card verifier for agent pairing.
 *
 * Thin adapter over the EXISTING `verifyAgent()` pipeline, which is the
 * independent-consumer verifier already used by the `trust.verify` MCP tool. The
 * pairing store stays free of network I/O; this module is the injected
 * `verifyAgentIdentity` implementation that a real deployment wires in.
 *
 * It deliberately fails closed: an unreadable registry, an unreachable card, or a
 * non-TRUSTED verdict is never treated as trust. No keys, no secrets, no
 * transactions.
 */

import { verifyAgent, parseDiscoveryResponse, type TrustResult, type VerifyInputs } from '../verify/crossAgent.js';
import { isConcordiumAccount } from '../payments/x402.js';
import type { AgentIdentityVerification } from './pairing.js';

/** The CIS-8004 / CIS-8 contract references a verifier must see on Testnet. */
const CIS8004 = '12802.0';
const CIS8 = '12801.0';

const CAIP2_BY_NETWORK: Record<string, string> = {
  testnet: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
  mainnet: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb',
};

export interface AgentIdentityVerifierOptions {
  /**
   * Fetch the registry record for one agent. Production uses `AgentRegistryMcp`
   * (`agent_of`); tests inject a fixture. Must resolve the record shaped for
   * `parseDiscoveryResponse` (`{ agents: [record] }`) or throw.
   */
  discoverAgent: (network: string, tokenId: number) => Promise<unknown>;
  /** Fetch implementation for the Agent Card. Omit for the pinned production transport. */
  fetchImpl?: VerifyInputs['fetchImpl'];
  /** Require the registry owner to equal this account, when supplied. */
  expectOwner?: string;
  /** Bound on a single card fetch. */
  cardTimeoutMs?: number;
  /** Permit private/loopback agent_uri targets. Off by default. */
  allowPrivateCardHosts?: boolean;
}

/** Map a `verifyAgent` failure into a short, non-secret reason. */
function reasonOf(result: TrustResult): string {
  if (result.failure_kind === 'contradiction') {
    return `contradicted: ${result.failed_requirements.join(', ') || 'unspecified'}`;
  }
  return 'evidence_unavailable';
}

/**
 * Check an explicitly configured owner against the registry owner for one
 * token. Returns ok when they agree. A registry that cannot be reached is
 * reported as a lookup failure, never as agreement: the caller decides
 * whether that refuses the operation or only warns.
 */
export async function verifyRegistryOwner(
  discoverAgent: AgentIdentityVerifierOptions['discoverAgent'],
  agentId: string,
  network: string,
  expectedOwner: string,
  timeoutMs = 10_000,
): Promise<{ ok: true } | { ok: false; reason: string; registryUnreachable: boolean }> {
  const resolution = await resolveRegistryOwner(discoverAgent, agentId, network, timeoutMs);
  if (!resolution.ok) {
    return { ok: false, reason: resolution.reason, registryUnreachable: true };
  }
  if (resolution.ownerAccount !== expectedOwner) {
    return {
      ok: false,
      reason: `registry owner for agent ${agentId} is ${resolution.ownerAccount}, not ${expectedOwner}`,
      registryUnreachable: false,
    };
  }
  return { ok: true };
}

/**
 * Build the injected verifier consumed by `PairingStore.verifyAndPair`.
 * Returns `trusted: false` for anything other than a TRUSTED verdict.
 */
export function createAgentIdentityVerifier(opts: AgentIdentityVerifierOptions) {
  return async (agentId: string, network: string): Promise<AgentIdentityVerification> => {
    const tokenId = Number(agentId);
    if (!Number.isSafeInteger(tokenId) || tokenId < 1 || tokenId > 0xffffffff) {
      return { trusted: false, verdict: 'REJECTED', reason: 'agent_id is not a CIS-8004 token id' };
    }
    let result: TrustResult;
    try {
      const discoveryPayload = await opts.discoverAgent(network, tokenId);
      result = await verifyAgent({
        expect: {
          network: CAIP2_BY_NETWORK[network] ?? CAIP2_BY_NETWORK['testnet']!,
          cis8004: CIS8004,
          cis8: CIS8,
          tokenId,
          ...(opts.expectOwner ? { ownerAccount: opts.expectOwner } : {}),
        },
        discoveryPayload,
        ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl as never } : {}),
        ...(opts.cardTimeoutMs !== undefined ? { cardTimeoutMs: opts.cardTimeoutMs } : {}),
        ...(opts.allowPrivateCardHosts ? { allowPrivateCardHosts: true } : {}),
      });
    } catch (e) {
      return { trusted: false, verdict: 'INCONCLUSIVE', reason: (e as Error)?.message ?? 'verification failed' };
    }
    if (result.trust_decision === 'TRUSTED') {
      return { trusted: true, verdict: 'TRUSTED' };
    }
    return { trusted: false, verdict: result.trust_decision, reason: reasonOf(result) };
  };
}

/**
 * Resolve the registry owner of one agent from verified agent identity.
 *
 * Reads the same `agent_of` record the identity verifier checks and
 * returns its `owner_account`: the account the registry names as the
 * token's owner. The owner is per token — it is not a constant. The
 * provisioning authorizer for the token is this same account: the
 * authorizer is the registry owner, resolved per token. A missing
 * record, a record without an owner, or
 * an unreachable registry resolves to a failure, never to a guessed
 * address: the caller decides the fallback (explicit configuration)
 * or refuses to start.
 */
export async function resolveRegistryOwner(
  discoverAgent: AgentIdentityVerifierOptions['discoverAgent'],
  agentId: string,
  network: string,
  timeoutMs = 10_000,
): Promise<
  | { ok: true; ownerAccount: string; agentWallet: string | null; status: string | null; metadataHashHex: string | null; agentUri: string | null }
  | { ok: false; reason: string }
> {
  const tokenId = Number(agentId);
  if (!Number.isSafeInteger(tokenId) || tokenId < 1 || tokenId > 0xffffffff) {
    return { ok: false, reason: 'agent_id is not a CIS-8004 token id' };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let payload: unknown;
  try {
    payload = await Promise.race([
      discoverAgent(network, tokenId),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('registry owner resolution timed out')), timeoutMs);
      }),
    ]);
  } catch (e) {
    return { ok: false, reason: (e as Error)?.message ?? 'registry lookup failed' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  const found = parseDiscoveryResponse(payload, { tokenId, owner: '' });
  if (!found.found || found.record === null) {
    return { ok: false, reason: found.reason };
  }
  const ownerAccount = found.record.owner_account;
  if (typeof ownerAccount !== 'string' || ownerAccount.trim() === '') {
    return { ok: false, reason: 'registry record names no owner' };
  }
  if (!isConcordiumAccount(ownerAccount)) {
    return { ok: false, reason: 'registry record names a malformed owner account' };
  }
  // A record for a token that is not active names an owner that must no
  // longer be served: a revoked record's owner is refused here, so no
  // caller can serve paid skills for it. A record without a status
  // carries no evidence either way and is accepted as before. The
  // comparison is case-insensitive because the status is a word, not a
  // base58 address.
  if (
    typeof found.record.status === 'string'
    && found.record.status.trim() !== ''
    && found.record.status.trim().toLowerCase() !== 'active'
  ) {
    return { ok: false, reason: `registry record for token ${tokenId} is not active (status=${found.record.status})` };
  }
  return {
    ok: true,
    ownerAccount,
    agentWallet: typeof found.record.agent_wallet === 'string' ? found.record.agent_wallet : null,
    status: typeof found.record.status === 'string' ? found.record.status : null,
    // Per-token identity facts from the same record: the on-chain
    // metadata hash the served card must match, and the registered
    // card URI. Null when the record names none — the caller reports
    // that honestly instead of substituting another token's values.
    metadataHashHex: typeof found.record.metadata_hash_hex === 'string' ? found.record.metadata_hash_hex : null,
    agentUri: typeof found.record.agent_uri === 'string' ? found.record.agent_uri : null,
  };
}
