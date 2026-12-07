/**
 * External agent discovery — verified read-only listing of agents
 * registered by OTHER operators.
 *
 * A candidate is returned ONLY when every check below passes:
 *   1. `search_agents` names it (registry MCP, read-only);
 *   2. `agent_of` for its token id reports status `Active`;
 *   3. `verifyAgent` (the existing cross-agent pipeline) returns
 *      TRUSTED for the `agent_of` record — that re-derives the card
 *      fetch, the SHA-256 over the exact served bytes, the badge
 *      owner, the status and the contract references from the
 *      registry record, locally;
 *   4. the card bytes are re-fetched here and their SHA-256 is
 *      compared against `metadata_hash_hex` again, explicitly;
 *   5. the card's Concordium badge extension names the registry
 *      owner (`params.owner.account` is `<caip2>:<owner>`);
 *   6. the card's A2A service endpoint is a public `https:` URL —
 *      a loopback, private, or non-https endpoint excludes the
 *      candidate with a reason, it is never returned.
 *
 * `x402Support` is a reported fact from the card, not a gate: an
 * agent without it is listed with `x402Support: false`.
 *
 * Fail-closed: a registry that cannot be read is an error, never an
 * empty list. Per-candidate failures are exclusions with reasons,
 * never silent drops. Results are cached 30 s per (query, limit,
 * cursor); the cache holds verified views only.
 *
 * Nothing here signs, broadcasts, or fetches anything except the
 * registry MCP and the candidate's own published card URL.
 */

import { createHash } from 'node:crypto';
import { TESTNET } from '../core/types.js';
import { TESTNET_CIS8004, TESTNET_CIS8 } from './verify.js';
import {
  verifyAgent,
  fetchCardBytes,
  validateCard,
  localSha256,
  isProhibitedAddress,
  BADGE_EXTENSION_URI,
  type RegistryRecord,
} from '../verify/crossAgent.js';

/** The registry client surface this module needs (AgentRegistryMcp satisfies it). */
export interface ExternalDiscoveryMcp {
  callToolRaw<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T>;
}

export type ExternalDiscoveryFetch = Parameters<typeof verifyAgent>[0]['fetchImpl'];

export interface ExternalDiscoveryDeps {
  mcp: ExternalDiscoveryMcp;
  /** CAIP-2 network. Default Testnet. */
  network?: string;
  /** Injected card fetch (tests). Omit in production: the pinned transport is used. */
  fetchImpl?: ExternalDiscoveryFetch;
  /** Clock (ms). Defaults to Date.now. */
  now?: () => number;
}

export interface ExternalAgentView {
  tokenId: number;
  ownerAccount: string;
  agentWallet: string | null;
  agentUri: string;
  name: string;
  description: string;
  skills: string[];
  endpoint: string;
  x402Support: boolean;
  verifiedAt: string;
}

export interface ExternalDiscoveryExcluded {
  tokenId: number | null;
  reason: string;
}

export type ExternalDiscoveryResult =
  | {
      ok: true;
      query: string;
      agents: ExternalAgentView[];
      excluded: ExternalDiscoveryExcluded[];
      nextCursor: string | null;
      totalCandidates: number;
    }
  | {
      ok: false;
      error: 'registry_unavailable' | 'invalid_query' | 'invalid_limit' | 'invalid_cursor' | 'cursor_out_of_range';
      reason: string;
    };

export interface ExternalDiscovery {
  search(args: { q: string; limit?: number; cursor?: string }): Promise<ExternalDiscoveryResult>;
}

/** Bound on one card fetch (the same default `verifyAgent` uses). */
export const EXTERNAL_DISCOVERY_CARD_TIMEOUT_MS = 10_000;
/** Cache lifetime for one verified page. */
export const EXTERNAL_DISCOVERY_CACHE_MS = 30_000;
/** Largest page the registry can return in one `search_agents` call. */
export const EXTERNAL_DISCOVERY_MAX_LIMIT = 25;

export function encodeCursor(offset: number): string {
  return Buffer.from(String(offset), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): number | null {
  let text: string;
  try {
    text = Buffer.from(cursor, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Is an A2A endpoint URL a public https URL? A loopback, private, or
 * otherwise prohibited IP literal, a localhost hostname, or any
 * non-https scheme is refused with a reason. A DNS hostname is
 * returned as published — the caller pins the destination when it
 * connects; this listing never fetches the endpoint.
 */
export function publicHttpsEndpoint(endpoint: unknown): { ok: true; url: string } | { ok: false; reason: string } {
  if (typeof endpoint !== 'string' || endpoint.length === 0) return { ok: false, reason: 'no_public_a2a_endpoint: missing endpoint' };
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return { ok: false, reason: 'no_public_a2a_endpoint: not a URL' };
  }
  if (url.protocol !== 'https:') return { ok: false, reason: `no_public_a2a_endpoint: scheme ${url.protocol} is not https` };
  const host = url.hostname.toLowerCase();
  if (host === '' || host === 'localhost') return { ok: false, reason: 'no_public_a2a_endpoint: localhost host' };
  // IP literals are checked against the prohibited ranges (loopback,
  // private, link-local, CGNAT, multicast, unspecified).
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  const v6 = host.includes(':');
  if (v4 || v6) {
    const check = isProhibitedAddress(host);
    if (check.prohibited) return { ok: false, reason: `no_public_a2a_endpoint: ${check.reason ?? 'prohibited address'}` };
  }
  return { ok: true, url: endpoint };
}

export function createExternalDiscovery(deps: ExternalDiscoveryDeps): ExternalDiscovery {
  const network = deps.network ?? TESTNET.caip2;
  const now = deps.now ?? (() => Date.now());
  const cache = new Map<string, { at: number; value: ExternalDiscoveryResult }>();

  async function search(args: { q: string; limit?: number; cursor?: string }): Promise<ExternalDiscoveryResult> {
    const q = typeof args.q === 'string' ? args.q : '';
    if (q.length > 200) {
      return { ok: false, error: 'invalid_query', reason: 'q must be a string of at most 200 chars (empty browses the registry)' };
    }
    const limit = args.limit ?? 10;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > EXTERNAL_DISCOVERY_MAX_LIMIT) {
      return { ok: false, error: 'invalid_limit', reason: `limit must be an integer 1..${EXTERNAL_DISCOVERY_MAX_LIMIT}` };
    }
    let offset = 0;
    if (args.cursor !== undefined) {
      const decoded = decodeCursor(args.cursor);
      if (decoded === null) return { ok: false, error: 'invalid_cursor', reason: 'cursor is not a valid offset' };
      offset = decoded;
    }
    if (offset + limit > EXTERNAL_DISCOVERY_MAX_LIMIT) {
      return { ok: false, error: 'cursor_out_of_range', reason: `offset ${offset} + limit ${limit} exceeds the registry window of ${EXTERNAL_DISCOVERY_MAX_LIMIT}` };
    }

    const cacheKey = `${q}\n${limit}\n${offset}`;
    const cached = cache.get(cacheKey);
    if (cached && now() - cached.at < EXTERNAL_DISCOVERY_CACHE_MS) return cached.value;

    let payload: { agents?: unknown[]; total?: unknown; count?: unknown };
    try {
      payload = await deps.mcp.callToolRaw<{ agents?: unknown[]; total?: unknown; count?: unknown }>('search_agents', {
        q,
        limit: offset + limit,
      });
    } catch (e) {
      return { ok: false, error: 'registry_unavailable', reason: `registry search_agents failed: ${(e as Error)?.message ?? String(e)}` };
    }
    const candidates = Array.isArray(payload.agents) ? payload.agents : [];
    const total = typeof payload.total === 'number' ? payload.total : candidates.length;
    const verifiedAt = new Date(now()).toISOString();

    const agents: ExternalAgentView[] = [];
    const excluded: ExternalDiscoveryExcluded[] = [];
    const page = candidates.slice(offset, offset + limit);
    for (const raw of page) {
      const record = raw as Partial<RegistryRecord> | null;
      const tokenId = record !== null && typeof record === 'object' ? Number(record.token_id) : NaN;
      if (!Number.isSafeInteger(tokenId)) {
        excluded.push({ tokenId: null, reason: 'invalid_token_id' });
        continue;
      }
      // 2. agent_of must report Active for this token.
      let live: RegistryRecord;
      try {
        live = await deps.mcp.callToolRaw<RegistryRecord>('agent_of', { token_id: tokenId });
      } catch (e) {
        excluded.push({ tokenId, reason: `agent_of_unavailable: ${(e as Error)?.message ?? String(e)}`.slice(0, 160) });
        continue;
      }
      if (live.status !== 'Active') {
        excluded.push({ tokenId, reason: `record_not_active: status ${String(live.status)}` });
        continue;
      }
      if (!live.agent_uri || !live.owner_account) {
        excluded.push({ tokenId, reason: 'record_incomplete: missing agent_uri or owner_account' });
        continue;
      }
      // 3. Full cross-agent verification against the live record.
      let verdict: Awaited<ReturnType<typeof verifyAgent>>;
      try {
        verdict = await verifyAgent({
          expect: {
            network,
            cis8004: TESTNET_CIS8004,
            cis8: TESTNET_CIS8,
            tokenId,
            ownerAccount: live.owner_account,
          },
          discoveryPayload: { agents: [live] },
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
          cardTimeoutMs: EXTERNAL_DISCOVERY_CARD_TIMEOUT_MS,
        });
      } catch (e) {
        excluded.push({ tokenId, reason: `verification_unavailable: ${(e as Error)?.message ?? String(e)}`.slice(0, 160) });
        continue;
      }
      if (verdict.trust_decision !== 'TRUSTED') {
        const failed = verdict.failed_requirements.join(', ') || 'unestablished evidence';
        excluded.push({ tokenId, reason: `verification_${verdict.trust_decision.toLowerCase()}: ${failed}`.slice(0, 200) });
        continue;
      }
      // 4. Re-fetch the card bytes and compare the hash explicitly.
      const fetched = await fetchCardBytes(live.agent_uri, deps.fetchImpl, { timeoutMs: EXTERNAL_DISCOVERY_CARD_TIMEOUT_MS });
      if (!fetched.ok || !fetched.bytes) {
        excluded.push({ tokenId, reason: `card_unavailable: ${fetched.error ?? `HTTP ${fetched.status}`}`.slice(0, 160) });
        continue;
      }
      const local = localSha256(fetched.bytes);
      const onChain = String(live.metadata_hash_hex ?? '').toLowerCase().replace(/^0x/, '');
      if (local.hex.toLowerCase() !== onChain) {
        excluded.push({ tokenId, reason: 'hash_mismatch: card SHA-256 does not equal metadata_hash_hex' });
        continue;
      }
      const cardCheck = validateCard(fetched.bytes);
      if (!cardCheck.ok || !cardCheck.json) {
        excluded.push({ tokenId, reason: `card_invalid: ${cardCheck.errors.join('; ')}`.slice(0, 200) });
        continue;
      }
      const card = cardCheck.json as Record<string, any>;
      // 5. The badge extension must name the registry owner.
      const badge = (Array.isArray(card.capabilities?.extensions) ? card.capabilities.extensions : []).find(
        (e: any) => e?.uri === BADGE_EXTENSION_URI,
      );
      const badgeOwner = badge?.params?.owner?.account as string | undefined;
      if (badgeOwner !== `${network}:${live.owner_account}`) {
        excluded.push({ tokenId, reason: 'badge_owner_mismatch: card badge owner does not equal the registry owner' });
        continue;
      }
      // 6. A public https A2A endpoint, or the candidate is not listed.
      const a2a = (Array.isArray(card.services) ? card.services : []).find(
        (s: any) => typeof s?.name === 'string' && s.name.toLowerCase() === 'a2a',
      );
      const endpoint = publicHttpsEndpoint(a2a?.endpoint);
      if (!endpoint.ok) {
        excluded.push({ tokenId, reason: endpoint.reason });
        continue;
      }
      const skills = (Array.isArray(card.skills) ? card.skills : [])
        .map((s: any) => (typeof s?.id === 'string' ? s.id : null))
        .filter((s: string | null): s is string => s !== null);
      agents.push({
        tokenId,
        ownerAccount: live.owner_account,
        agentWallet: typeof live.agent_wallet === 'string' ? live.agent_wallet : null,
        agentUri: live.agent_uri,
        name: typeof card.name === 'string' ? card.name : '',
        description: typeof card.description === 'string' ? card.description : '',
        skills,
        endpoint: endpoint.url,
        x402Support: card.x402Support === true,
        verifiedAt,
      });
    }

    const value: ExternalDiscoveryResult = {
      ok: true,
      query: q,
      agents,
      excluded,
      nextCursor: offset + limit < total ? encodeCursor(offset + limit) : null,
      totalCandidates: total,
    };
    cache.set(cacheKey, { at: now(), value });
    return value;
  }

  return { search };
}

/** SHA-256 helper re-exported for fixture-integrity checks. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(Buffer.from(bytes)).digest('hex');
}
