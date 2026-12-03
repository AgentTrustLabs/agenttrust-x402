/**
 * AgentTrust identity + discovery for A2A.
 *
 * `discoverAgent` fetches a provider's A2A AgentCard AND looks up the
 * agent's AgentTrust record, so the caller can verify identity (agent id,
 * wallet address, provider) + capabilities (skills, paid/free) BEFORE
 * sending a task.
 *
 * Identity model (see agentCard.ts): the A2A card carries no DID, public
 * key, wallet address, or agent-id field. Identity is established by the
 * combination of:
 *   1. the AgentTrust wallet record (`agent_wallets`, read via `WalletStore`
 *      on the wallet DB — `wallets.db`, NOT the state DB): the wallet id,
 *      the on-chain account address,
 *      the signing public key, the deployment/recovery status — looked up
 *      by agent id;
 *   2. the CIS-8004 record for the reference agent (token 1004: owner
 *      account, Agent Card URI, metadata hash — `src/discovery/firstProvider.ts`);
 *   3. the card's `provider` (organization + url) and the endpoint URL in
 *      `supportedInterfaces[0].url` (per-agent sub-path routing);
 *   4. the transport (TLS in production).
 * The card carries no JWS `signatures[]` in this integration, so a client
 * must NOT treat the card as cryptographically authenticated on its own —
 * the `verified` flag below is true only when the card validates AND an
 * AgentTrust wallet record exists for the agent id parsed from the base URL.
 *
 * The agent id is parsed from the per-agent base path
 * (`/a2a/agents/<agentId>`). A base URL that does not carry an agent id
 * cannot be corroborated against the AgentTrust record (`verified: false`,
 * with the reason in `checks`).
 */

import { WalletStore, type WalletRecord } from '../pairing/walletStore.js';
import {
  AGENTTRUST_AGENT_URI,
  AGENTTRUST_OWNER_ACCOUNT,
  AGENTTRUST_TOKEN_ID,
} from '../discovery/firstProvider.js';
import { cardX402Extension, validateAgentCard } from './agentCard.js';
import { A2A_X402_EXTENSION_URI } from './x402Extension.js';
import { getA2ASkill } from './skills.js';
import type { AgentCard } from './types.js';
import { A2AClient } from './client.js';

export interface DiscoveredAgent {
  /** The provider's per-agent base URL. */
  baseUrl: string;
  /** Agent id parsed from the base path (null when the URL carries none). */
  agentId: string | null;
  /** The fetched + validated A2A AgentCard. */
  card: AgentCard;
  /** The AgentTrust wallet record for the agent (null when none exists). */
  wallet: WalletRecord | null;
  /** CIS-8004 facts for the reference agent (only when agentId is "1004"). */
  cis8004: {
    tokenId: number;
    agentUri: string;
    ownerAccount: string;
  } | null;
  /** Skills with their AgentTrust price (null = free). */
  skills: Array<{ id: string; name: string; paid: boolean; priceMicroCcd: string | null }>;
  /** The a2a-x402 extension declaration on the card. */
  x402Extension: { declared: boolean; required: boolean; uri: string | null };
  /**
   * True only when the card validates AND a wallet record exists for the
   * agent. That is all it means: it is not an owner match against the
   * CIS-8004 record, not a card signature check (the card carries none),
   * and not a provider-URL comparison. Callers must not treat it as
   * proof of who owns the agent.
   */
  verified: boolean;
  /** Human-readable check lines (each either passed or the reason it did not). */
  checks: string[];
}

export interface DiscoverAgentOptions {
  /** Per-agent base URL, e.g. "http://127.0.0.1:4020/a2a/agents/1004". */
  baseUrl: string;
  /** Path to the shared state DB (the pairing server's state DB). */
  stateDbPath: string;
  /**
   * Path to the wallet DB holding the agent_wallets table. The wallet
   * record is read from here; when omitted it falls back to stateDbPath
   * (single-DB deployments where the wallet table lives in the state DB).
   */
  walletDbPath?: string;
  /** Fetch implementation (defaults to the global fetch). Injected for tests. */
  fetchFn?: typeof fetch;
  /** Per-request timeout (ms). Default 30_000. */
  timeoutMs?: number;
}

/** Parse the agent id out of a per-agent base URL path (`/a2a/agents/<id>`). */
export function parseAgentIdFromBaseUrl(baseUrl: string): string | null {
  let path: string;
  try {
    path = new URL(baseUrl).pathname;
  } catch {
    return null;
  }
  const match = path.match(/^\/a2a\/agents\/([^/]+)\/?$/);
  return match ? decodeURIComponent(match[1] as string) : null;
}

/**
 * Discover a provider agent: fetch + validate its A2A card, then look up
 * its AgentTrust wallet record. Throws when the card cannot be fetched or
 * is invalid; returns `verified: false` (with reasons in `checks`) when
 * the AgentTrust record is missing.
 */
export async function discoverAgent(opts: DiscoverAgentOptions): Promise<DiscoveredAgent> {
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');
  const client = new A2AClient({ baseUrl, fetchFn: opts.fetchFn, timeoutMs: opts.timeoutMs });
  const card = await client.discoverCard();
  const problems = validateAgentCard(card);
  if (problems.length > 0) throw new Error(`agent card invalid: ${problems.join('; ')}`);

  const agentId = parseAgentIdFromBaseUrl(baseUrl);
  const checks: string[] = ['card: required fields present'];
  const extension = cardX402Extension(card);
  checks.push(
    extension.declared
      ? `x402 extension: declared (${extension.uri}, required=${extension.required})`
      : 'x402 extension: NOT declared',
  );

  let wallet: WalletRecord | null = null;
  if (agentId !== null) {
    // Wallet records live in the wallet DB (wallets.db), not the state DB
    // (whose agent_wallets table is empty in this deployment). Fall back to
    // stateDbPath only for single-DB deployments.
    const store = new WalletStore({ path: opts.walletDbPath ?? opts.stateDbPath });
    try {
      const all = store.listAll();
      wallet = all.find((w) => w.agentId === agentId) ?? null;
    } finally {
      store.close();
    }
    checks.push(
      wallet
        ? `agenttrust record: wallet ${wallet.walletId}, account ${wallet.accountAddress ?? 'no on-chain account yet'}, status ${wallet.status}, funding ${wallet.fundingStatus}`
        : `agenttrust record: no wallet found for agent ${agentId}`,
    );
    if (wallet?.accountAddress) {
      checks.push(`identity: on-chain account ${wallet.accountAddress}, signing key ${wallet.signingPublicKeyHex.slice(0, 16)}…`);
    }
  } else {
    checks.push('agenttrust record: base URL carries no agent id — cannot corroborate');
  }

  const skills = card.skills.map((s) => {
    // The price is not a card field (v1.0 defines none). For AgentTrust
    // agents the skill id matches the local registry, which carries the
    // authoritative price. For a foreign agent the price is unknown until
    // the server demands it — the description heuristic is only a hint,
    // and the definitive price is the payment-required response.
    const known = getA2ASkill(s.id);
    if (known) {
      return { id: s.id, name: s.name, paid: known.priceMicroCcd !== null, priceMicroCcd: known.priceMicroCcd };
    }
    const paid = /µCCD per call/i.test(s.description);
    return { id: s.id, name: s.name, paid, priceMicroCcd: paid ? null : null };
  });
  const verified = agentId !== null && wallet !== null;
  return {
    baseUrl,
    agentId,
    card,
    wallet,
    cis8004:
      agentId === String(AGENTTRUST_TOKEN_ID)
        ? { tokenId: AGENTTRUST_TOKEN_ID, agentUri: AGENTTRUST_AGENT_URI, ownerAccount: AGENTTRUST_OWNER_ACCOUNT }
        : null,
    skills,
    x402Extension: extension,
    verified,
    checks,
  };
}

/** The canonical a2a-x402 extension URI (re-exported for callers). */
export const A2A_X402_URI = A2A_X402_EXTENSION_URI;
