/**
 * Wallet-centric multi-agent discovery — server-side implementation.
 *
 * The pairing-server counterpart of `web/discovery.mjs` (the browser
 * reference implementation). Same response contract (see
 * docs/wallet-centric-discovery.md §5), same sources, same invariants:
 *
 *   S1  Agent Registry indexer REST — enumeration by owner.
 *   S2  Registry badge-check REST — per-token verification. The token
 *       address comes from the agent's own published Agent Card badge
 *       extension (`ccd:<genesis>/cis-2:<token_address>`); the indexer
 *       never carries it, and it is never guessed.
 *   S4  Operator role table — ONLY 1004/1500 are known (mirrors
 *       services/facilitator/src/identity/roleBinding.ts). Every other
 *       token classifies operator as UNKNOWN, never inferred.
 *
 * Differences from the browser module, by design:
 *   - Authorization enrichment is caller-supplied: `discoverAgentsForOwner`
 *     accepts an optional `checkAuthorization` callback (the pairing
 *     server passes one bound to its owner-authorization store — Phase 4
 *     G1). Without a checker every agent reports `authorization:
 *     'unknown'` and the response carries `authorizationEnriched: false`;
 *     with one, `authorizationEnriched` is true only when at least one
 *     per-agent check actually resolved (R-M03) — never a hardcoded claim.
 *   - No signature, no session: GET /api/discovery is read-only and
 *     requires no pairing session. It reads only public registry data.
 *
 * The two implementations are contract-tested against identical fixtures
 * (test/fixtures/wallet-discovery-fixtures.mjs) by
 * test/wallet-discovery-server.test.mts, which asserts field-for-field
 * equality with the browser module for every shared scenario.
 */

export const INDEXER_BASE_URL = 'https://agent-registry-indexer.concordium.com';
export const BADGE_CHECK_BASE_URL = 'https://agent-registry-mcp.concordium.com';
export const TESTNET_CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
export const MAINNET_CAIP2 = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
export const DISCOVERY_NETWORKS = ['testnet', 'mainnet'] as const;
export type DiscoveryNetwork = (typeof DISCOVERY_NETWORKS)[number];

export const DEFAULT_INDEXER_TIMEOUT_MS = 10_000;
export const DEFAULT_BADGE_CHECK_TIMEOUT_MS = 8_000;
export const DEFAULT_CARD_TIMEOUT_MS = 5_000;
export const DEFAULT_BADGE_CHECK_LIMIT = 20;
export const INDEXER_PAGE_LIMIT = 500;
/** Max concurrent per-token fetches in one discovery run (R-M01). */
export const DEFAULT_DISCOVERY_CONCURRENCY = 10;

/**
 * Run `fn` over `items` with at most `limit` in flight; results keep input
 * order. A rejection from one item is captured as `{ ok: false, error }`,
 * so one slow or failing token never aborts the run.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<Array<{ ok: true; value: R } | { ok: false; error: unknown }>> {
  const results: Array<{ ok: true; value: R } | { ok: false; error: unknown }> = new Array(items.length);
  let next = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = new Array(workerCount).fill(null).map(async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      try {
        results[i] = { ok: true, value: await fn(items[i]!, i) };
      } catch (err) {
        results[i] = { ok: false, error: err };
      }
    }
  });
  await Promise.all(workers);
  return results;
}

/** Verified operator bindings (S4). ONLY 1004/1500 are known. */
export const OPERATOR_BY_TOKEN_ID: Record<number, string> = {
  1004: '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf',
  1500: '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf',
};

const ACCOUNT_RE = /^[1-9A-HJ-NP-Za-km-z]{50}$/;

export function isValidAccountAddress(value: unknown): value is string {
  return typeof value === 'string' && ACCOUNT_RE.test(value);
}

export function networkNameForCaip2(caip2: string | null | undefined): DiscoveryNetwork | null {
  if (caip2 === TESTNET_CAIP2) return 'testnet';
  if (caip2 === MAINNET_CAIP2) return 'mainnet';
  return null;
}

export function indexerAgentsUrl(owner: string, network: string, limit: number, offset: number): string {
  const q = new URLSearchParams({ network, owner, limit: String(limit), offset: String(offset) });
  return `${INDEXER_BASE_URL}/agents?${q.toString()}`;
}

export function badgeCheckUrl(tokenAddress: string): string {
  return `${BADGE_CHECK_BASE_URL}/v1/badge-check/${encodeURIComponent(tokenAddress)}`;
}

export type AuthorizationVerdict = 'authorized' | 'not_authorized' | 'pending' | 'unknown' | 'unavailable';
export type VerificationVerdict = 'verified' | 'rejected' | 'unverified';

export interface DiscoveredAgent {
  tokenId: number;
  tokenAddress: string | null;
  ownerAccount: string | null;
  operatorAccount: string | null;
  operatorKnown: boolean;
  agentUri: string | null;
  agentWallet: string | null;
  status: string;
  metadataHashHex: string | null;
  registeredAt: string | null;
  lastEventBlock: number | null;
  sources: string[];
  verification: VerificationVerdict;
  badgeValid: boolean | null;
  name: string | null;
  /** R-M02: true when the agent's own card carries a badge extension with
   * a token address, false when the card was fetched and has none
   * (verification is then structurally impossible), null when the card
   * could not be read. */
  hasBadgeExtension: boolean | null;
  network: string;
  relationship: { isOwner: boolean; isOperator: boolean; authorization: AuthorizationVerdict };
}

export interface DiscoveryResult {
  ok: true;
  network: string;
  caip2: string | null;
  owner: string;
  agents: DiscoveredAgent[];
  /** R-L06: badge-only rows (a badge-check for a token the indexer never
   * listed for this owner) — NOT part of the owner-indexed `agents` list,
   * returned separately so nothing is silently dropped. */
  badgeOnly: DiscoveredAgent[];
  partial: boolean;
  truncated: boolean;
  unavailable: string[];
  authorizationEnriched: boolean;
  discoveredAt: string;
}

export interface WalletDiscoveryOptions {
  owner: string;
  network: string;
  caip2?: string | null;
  fetchImpl?: typeof fetch;
  badgeCheckLimit?: number;
  timeoutMs?: number;
  badgeCheckTimeoutMs?: number;
  cardTimeoutMs?: number;
  fetchCardNames?: boolean;
  /** Max concurrent per-token fetches (R-M01). Default 10. */
  concurrency?: number;
  /**
   * Overall bound in ms (R-M01): once the deadline passes no new per-token
   * work starts and the run returns the partial results gathered so far
   * with 'overall-timeout' in `unavailable`. Undefined = no overall bound.
   */
  overallTimeoutMs?: number;
  /**
   * Per-agent authorization check, supplied by the caller (the pairing
   * server binds it to its owner-authorization store). Must return
   * 'authorized' / 'not_authorized' for a resolved check, 'unavailable'
   * when the check itself failed. A throwing checker is treated as
   * 'unavailable' for that agent. Absent → every agent is 'unknown' and
   * `authorizationEnriched` is false.
   */
  checkAuthorization?: (owner: string, tokenId: number) => Promise<AuthorizationVerdict>;
}

type FetchFn = (url: string, init?: Record<string, unknown>) => Promise<{ status: number; json(): Promise<unknown> }>;

async function fetchJsonBounded(
  fetchImpl: FetchFn,
  url: string,
  timeoutMs: number,
): Promise<{ status: number; body: unknown }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal });
    if (!res || typeof res.status !== 'number') throw new Error('discovery_bad_response');
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { status: res.status, body };
  } catch (err) {
    if (err && (err as Error).name === 'AbortError') throw new Error('request_timeout');
    if (err && (err as Error).message === 'discovery_bad_response') throw err;
    throw new Error('discovery_unavailable');
  } finally {
    clearTimeout(timer);
  }
}

interface IndexerRecord {
  token_id: number;
  owner_account: string;
  agent_uri: string;
  metadata_hash_hex: string;
  agent_wallet?: string;
  token_address?: string;
  status: string;
  registered_at?: string;
  last_event_block?: number;
}

function isIndexerRecord(r: unknown): r is IndexerRecord {
  return (
    !!r &&
    typeof r === 'object' &&
    Number.isInteger((r as IndexerRecord).token_id) &&
    typeof (r as IndexerRecord).owner_account === 'string' &&
    typeof (r as IndexerRecord).agent_uri === 'string' &&
    typeof (r as IndexerRecord).metadata_hash_hex === 'string' &&
    typeof (r as IndexerRecord).status === 'string'
  );
}

export async function fetchAgentsByOwner(
  fetchImpl: FetchFn,
  opts: { owner: string; network: string; timeoutMs?: number },
): Promise<{ records: IndexerRecord[]; total: number; truncated: boolean }> {
  const { owner, network, timeoutMs = DEFAULT_INDEXER_TIMEOUT_MS } = opts;
  if (!isValidAccountAddress(owner)) throw new Error('invalid_owner_account');
  if (!(DISCOVERY_NETWORKS as readonly string[]).includes(network)) throw new Error('invalid_network');
  const records: IndexerRecord[] = [];
  let total: number | null = null;
  let offset = 0;
  for (;;) {
    const { status, body } = await fetchJsonBounded(fetchImpl, indexerAgentsUrl(owner, network, INDEXER_PAGE_LIMIT, offset), timeoutMs);
    if (status !== 200 || !body || typeof body !== 'object' || !Array.isArray((body as { agents?: unknown }).agents)) {
      throw new Error('discovery_unavailable');
    }
    const agents = (body as { agents: unknown[]; total?: unknown }).agents;
    total = typeof (body as { total?: unknown }).total === 'number' ? ((body as { total: number }).total as number) : agents.length;
    for (const r of agents) {
      if (isIndexerRecord(r)) records.push(r);
    }
    offset += agents.length;
    if (agents.length === 0 || records.length >= total || records.length >= INDEXER_PAGE_LIMIT) break;
  }
  return { records, total: total ?? records.length, truncated: records.length < (total ?? 0) };
}

export async function fetchBadgeCheck(
  fetchImpl: FetchFn,
  tokenAddress: string,
  timeoutMs = DEFAULT_BADGE_CHECK_TIMEOUT_MS,
): Promise<Record<string, unknown> | null> {
  if (typeof tokenAddress !== 'string' || tokenAddress.length === 0) return null;
  try {
    const { status, body } = await fetchJsonBounded(fetchImpl, badgeCheckUrl(tokenAddress), timeoutMs);
    if (status !== 200 || !body || typeof body !== 'object') return null;
    return body as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function tokenAddressFromCard(card: unknown): string | null {
  if (!card || typeof card !== 'object') return null;
  const caps = (card as { capabilities?: unknown }).capabilities;
  const extensions =
    caps && typeof caps === 'object' && Array.isArray((caps as { extensions?: unknown }).extensions)
      ? ((caps as { extensions: unknown[] }).extensions as unknown[])
      : [];
  for (const ext of extensions) {
    const params = ext && typeof ext === 'object' ? (ext as { params?: unknown }).params : null;
    const raw = params && typeof params === 'object' && typeof (params as { tokenAddress?: unknown }).tokenAddress === 'string'
      ? ((params as { tokenAddress: string }).tokenAddress as string)
      : null;
    if (!raw) continue;
    const m = /^ccd:[0-9a-f]+\/cis-2:([A-Za-z0-9]+)$/.exec(raw);
    if (m) return m[1]!;
  }
  return null;
}

export function isPublicHttpsUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host === '[::1]' || host === '::1') return false;
  if (/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(host)) return false;
  if (/^(0\.0\.0\.0|255\.255\.255\.255)$/.test(host)) return false;
  return host.includes('.');
}

export async function fetchCardInfo(
  fetchImpl: FetchFn,
  agentUri: string,
  timeoutMs = DEFAULT_CARD_TIMEOUT_MS,
): Promise<{ name: string | null; tokenAddress: string | null } | null> {
  if (!isPublicHttpsUrl(agentUri)) return null;
  try {
    const { status, body } = await fetchJsonBounded(fetchImpl, agentUri, timeoutMs);
    if (status !== 200 || !body || typeof body !== 'object') return null;
    const name =
      typeof (body as { name?: unknown }).name === 'string' && ((body as { name: string }).name as string).length > 0
        ? ((body as { name: string }).name as string)
        : null;
    return { name, tokenAddress: tokenAddressFromCard(body) };
  } catch {
    return null;
  }
}

type BadgeBody = Record<string, unknown>;

export function mergeDiscoveryRecords(args: {
  network: string;
  records: IndexerRecord[];
  badgeByToken?: Record<number, BadgeBody | null>;
  cardInfoByToken?: Record<number, { name: string | null; tokenAddress: string | null } | null>;
}): Omit<DiscoveredAgent, 'relationship'>[] {
  const { network, records, badgeByToken = {}, cardInfoByToken = {} } = args;
  const byId = new Map<number, Omit<DiscoveredAgent, 'relationship'>>();
  const put = (tokenId: number, patch: Partial<Omit<DiscoveredAgent, 'relationship'>>): void => {
    const prev = byId.get(tokenId);
    byId.set(tokenId, prev ? { ...prev, ...patch } : (patch as Omit<DiscoveredAgent, 'relationship'>));
  };
  for (const r of records ?? []) {
    if (!Number.isInteger(r.token_id)) continue;
    put(r.token_id, {
      tokenId: r.token_id,
      tokenAddress: typeof r.token_address === 'string' ? r.token_address : null,
      ownerAccount: r.owner_account,
      operatorAccount: null,
      operatorKnown: false,
      agentUri: r.agent_uri,
      agentWallet: typeof r.agent_wallet === 'string' ? r.agent_wallet : null,
      status: r.status,
      metadataHashHex: r.metadata_hash_hex,
      registeredAt: typeof r.registered_at === 'string' ? r.registered_at : null,
      lastEventBlock: typeof r.last_event_block === 'number' ? r.last_event_block : null,
      sources: ['registry-indexer'],
      verification: 'unverified',
      badgeValid: null,
      name: null,
      hasBadgeExtension: null,
      network,
    });
  }
  for (const [tokenIdKey, badge] of Object.entries(badgeByToken)) {
    const tokenId = Number(tokenIdKey);
    if (!Number.isInteger(tokenId)) continue;
    if (!badge || typeof badge !== 'object') continue;
    const base = byId.get(tokenId);
    const onChain = badge.on_chain && typeof badge.on_chain === 'object' ? (badge.on_chain as Record<string, unknown>) : {};
    const checks = badge.checks && typeof badge.checks === 'object' ? (badge.checks as Record<string, unknown>) : {};
    const verified = badge.badge_valid === true && checks.hash_matches_on_chain === true;
    const tokenAddress =
      typeof badge.token_address === 'string' ? (badge.token_address as string) : base ? base.tokenAddress : null;
    put(tokenId, {
      ...(base ?? {
        tokenId,
        operatorAccount: null,
        operatorKnown: false,
        agentUri: typeof badge.agent_uri === 'string' ? (badge.agent_uri as string) : null,
        agentWallet: null,
        registeredAt: null,
        lastEventBlock: null,
        name: null,
        hasBadgeExtension: null,
        network,
      }),
      tokenAddress,
      ownerAccount:
        typeof onChain.owner_account === 'string'
          ? (onChain.owner_account as string)
          : typeof badge.owner_account === 'string'
            ? (badge.owner_account as string)
            : base
              ? base.ownerAccount
              : null,
      status:
        typeof onChain.status === 'string'
          ? (onChain.status as string)
          : base
            ? base.status
            : typeof badge.status === 'string'
              ? (badge.status as string)
              : 'Unknown',
      metadataHashHex:
        typeof onChain.metadata_hash_hex === 'string'
          ? (onChain.metadata_hash_hex as string)
          : base
            ? base.metadataHashHex
            : null,
      sources: [...new Set([...(base ? base.sources : []), 'badge-check'])],
      verification: verified ? 'verified' : badge.badge_valid === false ? 'rejected' : 'unverified',
      badgeValid: badge.badge_valid === true ? true : badge.badge_valid === false ? false : null,
    });
  }
  for (const [tokenIdKey, info] of Object.entries(cardInfoByToken)) {
    const tokenId = Number(tokenIdKey);
    if (!Number.isInteger(tokenId) || !byId.has(tokenId)) continue;
    if (!info || typeof info !== 'object') continue;
    if (typeof info.name === 'string' && info.name.length > 0) byId.get(tokenId)!.name = info.name;
    if (typeof info.tokenAddress === 'string' && info.tokenAddress.length > 0) {
      byId.get(tokenId)!.tokenAddress = info.tokenAddress;
      byId.get(tokenId)!.hasBadgeExtension = true;
    } else {
      byId.get(tokenId)!.hasBadgeExtension = false;
    }
  }
  return [...byId.values()].sort((a, b) => a.tokenId - b.tokenId);
}

export function classifyAgent(
  agent: Omit<DiscoveredAgent, 'relationship'>,
  owner: string,
  authorization: AuthorizationVerdict = 'unknown',
): DiscoveredAgent {
  const operatorAccount = Object.prototype.hasOwnProperty.call(OPERATOR_BY_TOKEN_ID, agent.tokenId)
    ? OPERATOR_BY_TOKEN_ID[agent.tokenId]!
    : null;
  const operatorKnown = operatorAccount !== null;
  return {
    ...agent,
    operatorAccount,
    operatorKnown,
    relationship: {
      isOwner: agent.ownerAccount === owner,
      isOperator: operatorKnown && operatorAccount === owner,
      authorization,
    },
  };
}

/**
 * Split classified agents into the owner-indexed list and the badge-only
 * list (R-L06). A row is owner-indexed only when the indexer listed it for
 * this owner (`sources` includes 'registry-indexer'); a badge-only row goes
 * to `badgeOnly` — shown separately, never silently dropped.
 */
export function splitDiscoveryLists(allAgents: DiscoveredAgent[]): {
  agents: DiscoveredAgent[];
  badgeOnly: DiscoveredAgent[];
} {
  return {
    agents: allAgents.filter((a) => a.sources.includes('registry-indexer')),
    badgeOnly: allAgents.filter((a) => !a.sources.includes('registry-indexer')),
  };
}

/**
 * Full discovery run for one wallet. Throws Error('invalid_owner_account')
 * / Error('invalid_network') on bad input and Error('discovery_unavailable')
 * when enumeration itself fails. Per-token failures never throw.
 */
export async function discoverAgentsForOwner(
  fetchImpl: FetchFn,
  opts: WalletDiscoveryOptions,
): Promise<DiscoveryResult> {
  const {
    owner,
    network,
    caip2 = null,
    badgeCheckLimit = DEFAULT_BADGE_CHECK_LIMIT,
    timeoutMs = DEFAULT_INDEXER_TIMEOUT_MS,
    badgeCheckTimeoutMs = DEFAULT_BADGE_CHECK_TIMEOUT_MS,
    cardTimeoutMs = DEFAULT_CARD_TIMEOUT_MS,
    fetchCardNames = true,
    checkAuthorization,
    concurrency = DEFAULT_DISCOVERY_CONCURRENCY,
    overallTimeoutMs,
  } = opts;
  if (!isValidAccountAddress(owner)) throw new Error('invalid_owner_account');
  if (!(DISCOVERY_NETWORKS as readonly string[]).includes(network)) throw new Error('invalid_network');

  const { records, truncated } = await fetchAgentsByOwner(fetchImpl, { owner, network, timeoutMs });
  const unavailable: string[] = [];
  const badgeByToken: Record<number, BadgeBody | null> = {};
  const cardInfoByToken: Record<number, { name: string | null; tokenAddress: string | null } | null> = {};
  let badgeUnavailable = false;
  let cardUnavailable = false;
  let overallTimedOut = false;
  const deadline =
    typeof overallTimeoutMs === 'number' && overallTimeoutMs > 0 ? Date.now() + overallTimeoutMs : null;
  const pastDeadline = (): boolean => {
    if (deadline !== null && Date.now() >= deadline) {
      overallTimedOut = true;
      return true;
    }
    return false;
  };
  // R-M01: cards are fetched in parallel (bounded concurrency), not one
  // after another — the 237-agent owner was sequential before this.
  if (fetchCardNames) {
    const cardResults = await mapWithConcurrency(records, concurrency, async (r) => {
      if (pastDeadline()) return null;
      return fetchCardInfo(fetchImpl, r.agent_uri, cardTimeoutMs);
    });
    cardResults.forEach(({ ok, value }, i) => {
      if (ok && value) cardInfoByToken[records[i]!.token_id] = value;
      else cardUnavailable = true;
    });
  }
  const checkable = records.slice(0, badgeCheckLimit);
  const badgeTruncated = records.length > badgeCheckLimit;
  const badgeResults = await mapWithConcurrency(checkable, concurrency, async (r) => {
    if (pastDeadline()) return null;
    const tokenAddress = cardInfoByToken[r.token_id]?.tokenAddress ?? r.token_address ?? null;
    if (typeof tokenAddress !== 'string' || tokenAddress.length === 0) return null;
    return fetchBadgeCheck(fetchImpl, tokenAddress, badgeCheckTimeoutMs);
  });
  badgeResults.forEach(({ ok, value }, i) => {
    if (ok && value) badgeByToken[checkable[i]!.token_id] = value;
    else badgeUnavailable = true;
  });
  if (badgeUnavailable) unavailable.push('badge-check');
  if (cardUnavailable) unavailable.push('card');
  if (badgeTruncated) unavailable.push('badge-check-limit');
  if (overallTimedOut) unavailable.push('overall-timeout');

  const merged = mergeDiscoveryRecords({ network, records, badgeByToken, cardInfoByToken });
  // Authorization enrichment (G1): only when the caller supplied a checker.
  // A resolved verdict (authorized / not_authorized) counts toward the
  // enriched flag; 'unknown' / 'unavailable' do not. A throwing checker
  // fails that agent only, never the run. R-M01: checks run in parallel.
  let authorizationEnriched = false;
  const classifiedResults = await mapWithConcurrency(merged, concurrency, async (agent) => {
    let authorization: AuthorizationVerdict = 'unknown';
    if (checkAuthorization) {
      try {
        authorization = await checkAuthorization(owner, agent.tokenId);
      } catch {
        authorization = 'unavailable';
      }
      if (authorization === 'authorized' || authorization === 'not_authorized') {
        authorizationEnriched = true;
      }
    }
    return classifyAgent(agent, owner, authorization);
  });
  const allAgents = classifiedResults.filter((r) => r.ok).map((r) => (r as { ok: true; value: DiscoveredAgent }).value);
  const { agents, badgeOnly } = splitDiscoveryLists(allAgents);
  const partial = unavailable.length > 0 || truncated || badgeTruncated;
  return {
    ok: true,
    network,
    caip2,
    owner,
    agents,
    badgeOnly,
    partial,
    truncated: truncated || badgeTruncated,
    unavailable,
    authorizationEnriched,
    discoveredAt: new Date().toISOString(),
  };
}
