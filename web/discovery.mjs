/**
 * Wallet-centric multi-agent discovery (browser reference implementation).
 *
 * Pure module: no DOM, no global fetch — the caller injects `fetchImpl`.
 * Shared by the website (imported by prototype-v5-6.html) and by the
 * regression suite (test/wallet-discovery.test.mjs runs this file with
 * plain node).
 *
 * Sources (verified 2026-11-29, see docs/wallet-centric-discovery.md):
 *   S1  Agent Registry indexer REST — enumeration by owner:
 *       GET https://agent-registry-indexer.concordium.com/agents
 *           ?network=<testnet|mainnet>&owner=<account>&limit=500
 *       Param traps: the param is `owner` (not `owner_account` — the wrong
 *       name is silently ignored and returns unfiltered results); `network`
 *       must be passed explicitly (default is devnet on the indexer).
 *   S2  Registry badge-check REST — per-token verification:
 *       GET https://agent-registry-mcp.concordium.com/v1/badge-check/<token_address>
 *       14 checks + badge_valid + on-chain owner/status/metadata hash.
 *       The token address is NOT in the indexer record: it is resolved
 *       from the agent's own published Agent Card, whose Concordium badge
 *       extension carries `params.tokenAddress` in the form
 *       `ccd:<genesis>/cis-2:<token_address>` (verified live for 1004;
 *       the badge-check's own `verifyUrl` carries the same address).
 *       A card without the badge extension yields no token address, so
 *       that token stays `unverified` — honestly, never guessed.
 *       Both registry hosts return `access-control-allow-origin: *`, so the
 *       browser can call them directly; the staging /api/discovery proxy is
 *       still the primary path (single same-origin call + authorization).
 *   S3  Pairing GET /api/owner/authorization — authorization per
 *       (account, agentId), supplied by the caller as `checkAuthorization`.
 *   S4  Operator role table below — the ONLY verified operator bindings
 *       (services/facilitator/src/identity/roleBinding.ts). Every other
 *       token classifies operator as UNKNOWN, honestly, never inferred.
 *
 * Scope: agents registered in the official CIS-8004 contract on the
 * selected network. NOT "all Concordium agents".
 *
 * Invariants:
 *   - Read-only. No signature is ever requested for discovery.
 *   - No hardcoded agent list: 1004/1500 appear only in the operator table
 *     (S4) and in test fixtures, never as a discovery allowlist.
 *   - Owner / operator / authorization are SEPARATE fields, never conflated.
 *   - A discovered agent with no relationship to the wallet is still shown,
 *     with its honest status. Discovery never grants authorization and never
 *     treats a discovered agent as owned.
 *   - A failed per-token badge-check (or card fetch, or authorization check)
 *     marks that token `unverified` / `unavailable` and flags the page
 *     partial — it never fails the whole discovery or hides other agents.
 *   - Only a failed indexer enumeration fails the whole discovery
 *     (Error('discovery_unavailable')): without enumeration there is
 *     nothing to show, and showing nothing must be labelled unavailable,
 *     never empty.
 */

export const INDEXER_BASE_URL = 'https://agent-registry-indexer.concordium.com';
export const BADGE_CHECK_BASE_URL = 'https://agent-registry-mcp.concordium.com';

/** CAIP-2 for Concordium Testnet (the only network whose CAIP-2 is pinned here). */
export const TESTNET_CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
/** CAIP-2 for Concordium Mainnet (from src/pairing/walletSession.ts GENESIS_TO_CAIP2). */
export const MAINNET_CAIP2 = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';

/** Networks the indexer accepts. */
export const DISCOVERY_NETWORKS = ['testnet', 'mainnet'];

/** Bound on one indexer page fetch. */
export const DEFAULT_INDEXER_TIMEOUT_MS = 10_000;
/** Bound on one badge-check fetch. */
export const DEFAULT_BADGE_CHECK_TIMEOUT_MS = 8_000;
/** Bound on one Agent Card fetch (display name only, best-effort). */
export const DEFAULT_CARD_TIMEOUT_MS = 5_000;
/** Max tokens badge-checked per discovery run; the rest stay unverified. */
export const DEFAULT_BADGE_CHECK_LIMIT = 20;
/** Max agents enumerated per discovery run (indexer page size). */
export const INDEXER_PAGE_LIMIT = 500;
/** Max concurrent per-token fetches in one discovery run (R-M01). */
export const DEFAULT_DISCOVERY_CONCURRENCY = 10;

/**
 * Run `fn` over `items` with at most `limit` in flight; results keep input
 * order. A rejection from one item is captured as `{ ok: false, error }`,
 * so one slow or failing token never aborts the run (R-M01: the 237-agent
 * owner used to fetch cards + badge-checks strictly sequentially).
 */
export async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = new Array(workerCount).fill(null).map(async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      try {
        results[i] = { ok: true, value: await fn(items[i], i) };
      } catch (err) {
        results[i] = { ok: false, error: err };
      }
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Verified operator bindings (S4). ONLY 1004/1500 are known. Any token id
 * not in this table has operator UNKNOWN — the classifier must never infer
 * an operator from owner, agentWallet, payTo, sponsor, or anything else.
 */
export const OPERATOR_BY_TOKEN_ID = {
  1004: '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf',
  1500: '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf',
};

/** Concordium account addresses are 50-char base58. */
const ACCOUNT_RE = /^[1-9A-HJ-NP-Za-km-z]{50}$/;

export function isValidAccountAddress(value) {
  return typeof value === 'string' && ACCOUNT_RE.test(value);
}

/**
 * Map a wallet CAIP-2 network id to the indexer network name. Only the
 * pinned Testnet/Mainnet CAIP-2 ids are known here; anything else is
 * unknown (the caller must pass an explicit network name instead of
 * guessing).
 */
export function networkNameForCaip2(caip2) {
  if (caip2 === TESTNET_CAIP2) return 'testnet';
  if (caip2 === MAINNET_CAIP2) return 'mainnet';
  return null;
}

export function indexerAgentsUrl(owner, network, limit, offset) {
  const q = new URLSearchParams({
    network,
    owner,
    limit: String(limit),
    offset: String(offset),
  });
  return `${INDEXER_BASE_URL}/agents?${q.toString()}`;
}

export function badgeCheckUrl(tokenAddress) {
  return `${BADGE_CHECK_BASE_URL}/v1/badge-check/${encodeURIComponent(tokenAddress)}`;
}

async function fetchJsonBounded(fetchImpl, url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal });
    if (!res || typeof res.status !== 'number') throw new Error('discovery_bad_response');
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { status: res.status, body };
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('request_timeout');
    if (err && err.message === 'discovery_bad_response') throw err;
    throw new Error('discovery_unavailable');
  } finally {
    clearTimeout(timer);
  }
}

function isIndexerRecord(r) {
  return (
    r &&
    typeof r === 'object' &&
    Number.isInteger(r.token_id) &&
    typeof r.owner_account === 'string' &&
    typeof r.agent_uri === 'string' &&
    typeof r.metadata_hash_hex === 'string' &&
    typeof r.status === 'string'
  );
}

/**
 * Enumerate the owner's agents from the indexer (S1), following offset
 * pagination until the reported total is reached or the page cap is hit.
 * Returns { records, total, truncated }. Throws
 * Error('discovery_unavailable') when the indexer cannot be read at all
 * (network failure, non-200, malformed body) — the caller must render the
 * discovery-unavailable state, never an empty list.
 */
export async function fetchAgentsByOwner(fetchImpl, { owner, network, timeoutMs = DEFAULT_INDEXER_TIMEOUT_MS }) {
  if (!isValidAccountAddress(owner)) throw new Error('invalid_owner_account');
  if (!DISCOVERY_NETWORKS.includes(network)) throw new Error('invalid_network');
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;
  const records = [];
  let total = null;
  let offset = 0;
  for (;;) {
    const { status, body } = await fetchJsonBounded(
      doFetch,
      indexerAgentsUrl(owner, network, INDEXER_PAGE_LIMIT, offset),
      timeoutMs,
    );
    if (status !== 200 || !body || !Array.isArray(body.agents)) {
      throw new Error('discovery_unavailable');
    }
    total = typeof body.total === 'number' ? body.total : body.agents.length;
    for (const r of body.agents) {
      if (isIndexerRecord(r)) records.push(r);
    }
    offset += body.agents.length;
    if (body.agents.length === 0 || records.length >= total || records.length >= INDEXER_PAGE_LIMIT) break;
  }
  return { records, total: total ?? records.length, truncated: records.length < (total ?? 0) };
}

/**
 * Per-token verification (S2). Returns the parsed badge-check body, or
 * null when the check is unavailable for this token (non-200, network
 * failure, timeout, malformed body). Null is per-token unavailability —
 * never a page failure, never a rejection.
 */
export async function fetchBadgeCheck(fetchImpl, tokenAddress, timeoutMs = DEFAULT_BADGE_CHECK_TIMEOUT_MS) {
  if (typeof tokenAddress !== 'string' || tokenAddress.length === 0) return null;
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;
  try {
    const { status, body } = await fetchJsonBounded(doFetch, badgeCheckUrl(tokenAddress), timeoutMs);
    if (status !== 200 || !body || typeof body !== 'object') return null;
    return body;
  } catch {
    return null;
  }
}

/**
 * A card URL is fetchable only over public https. Registry records are
 * agent-supplied data: a card URL pointing at a loopback or private host
 * (or plain http) is never fetched — the token stays unverified instead
 * of turning discovery into a server-side request forgery.
 */
export function isPublicHttpsUrl(value) {
  if (typeof value !== 'string') return false;
  let u;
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

/**
 * Parse a Concordium badge-extension token address out of an Agent Card.
 * The extension params carry `tokenAddress` as
 * `ccd:<genesis>/cis-2:<token_address>`. Returns the bare token address,
 * or null when the card has no badge extension with a well-formed value.
 * The token address is public registry data published by the agent itself;
 * it is never guessed or derived from the token id.
 */
export function tokenAddressFromCard(card) {
  if (!card || typeof card !== 'object') return null;
  const caps = card.capabilities;
  const extensions = caps && Array.isArray(caps.extensions) ? caps.extensions : [];
  for (const ext of extensions) {
    const params = ext && typeof ext === 'object' ? ext.params : null;
    const raw = params && typeof params.tokenAddress === 'string' ? params.tokenAddress : null;
    if (!raw) continue;
    const m = /^ccd:[0-9a-f]+\/cis-2:([A-Za-z0-9]+)$/.exec(raw);
    if (m) return m[1];
  }
  return null;
}

/**
 * Best-effort read of the agent's own published Agent Card.
 * Returns `{ name, tokenAddress }` (each null when absent) or null when
 * the card cannot be fetched. The name is display-only; the token address
 * is what unlocks the per-token badge-check (S2). A null result never
 * affects ownership or authorization — only verification stays
 * `unverified` for that token.
 */
export async function fetchCardInfo(fetchImpl, agentUri, timeoutMs = DEFAULT_CARD_TIMEOUT_MS) {
  if (!isPublicHttpsUrl(agentUri)) return null;
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;
  try {
    const { status, body } = await fetchJsonBounded(doFetch, agentUri, timeoutMs);
    if (status !== 200 || !body || typeof body !== 'object') return null;
    return {
      name: typeof body.name === 'string' && body.name.length > 0 ? body.name : null,
      tokenAddress: tokenAddressFromCard(body),
    };
  } catch {
    return null;
  }
}

/**
 * Merge indexer records with per-token badge-check results into one record
 * per (network, tokenId). Badge-check wins for owner/status/metadata hash
 * (it re-reads on-chain); the indexer wins for registeredAt /
 * lastEventBlock / agentWallet; `sources` is the union. A badge-check for a
 * token the indexer did not return is still included (sources
 * ['badge-check'] only) — enumeration and verification are independent
 * evidence and neither is silently dropped.
 *
 * `badgeByToken` maps tokenId → badge-check body (or null when unavailable).
 * `cardInfoByToken` maps tokenId → `{ name, tokenAddress }` from the
 * agent's own card (or null). Neither map is required to cover every token.
 * A card-supplied token address fills `tokenAddress` when the indexer
 * record has none (the indexer never carries it).
 */
export function mergeDiscoveryRecords({ network, records, badgeByToken = {}, cardInfoByToken = {} }) {
  const byId = new Map();
  const put = (tokenId, patch) => {
    const prev = byId.get(tokenId);
    byId.set(tokenId, prev ? { ...prev, ...patch } : patch);
  };
  for (const r of records || []) {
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
      // R-M02: null until the agent's own card is read — true when the card
      // carries a badge extension with a token address, false when the card
      // was fetched and has none (verification is then structurally
      // impossible for that agent), null when the card could not be read.
      hasBadgeExtension: null,
      network,
    });
  }
  for (const [tokenIdKey, badge] of Object.entries(badgeByToken)) {
    const tokenId = Number(tokenIdKey);
    if (!Number.isInteger(tokenId)) continue;
    const base = byId.get(tokenId);
    if (!badge || typeof badge !== 'object') {
      // Unavailable badge-check: the token stays unverified; sources unchanged.
      continue;
    }
    const onChain = badge.on_chain && typeof badge.on_chain === 'object' ? badge.on_chain : {};
    const checks = badge.checks && typeof badge.checks === 'object' ? badge.checks : {};
    const verified = badge.badge_valid === true && checks.hash_matches_on_chain === true;
    const tokenAddress =
      typeof badge.token_address === 'string'
        ? badge.token_address
        : base
          ? base.tokenAddress
          : null;
    put(tokenId, {
      ...(base ?? {
        tokenId,
        operatorAccount: null,
        operatorKnown: false,
        agentUri: typeof badge.agent_uri === 'string' ? badge.agent_uri : null,
        agentWallet: null,
        registeredAt: null,
        lastEventBlock: null,
        name: null,
        network,
      }),
      tokenAddress,
      ownerAccount:
        typeof onChain.owner_account === 'string'
          ? onChain.owner_account
          : typeof badge.owner_account === 'string'
            ? badge.owner_account
            : base
              ? base.ownerAccount
              : null,
      status:
        typeof onChain.status === 'string'
          ? onChain.status
          : base
            ? base.status
            : typeof badge.status === 'string'
              ? badge.status
              : 'Unknown',
      metadataHashHex:
        typeof onChain.metadata_hash_hex === 'string'
          ? onChain.metadata_hash_hex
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
    if (typeof info.name === 'string' && info.name.length > 0) {
      byId.get(tokenId).name = info.name;
    }
    if (typeof info.tokenAddress === 'string' && info.tokenAddress.length > 0) {
      byId.get(tokenId).tokenAddress = info.tokenAddress;
      byId.get(tokenId).hasBadgeExtension = true;
    } else {
      byId.get(tokenId).hasBadgeExtension = false;
    }
  }
  return [...byId.values()].sort((a, b) => a.tokenId - b.tokenId);
}

/**
 * Classify one merged agent record against the connected wallet.
 *
 * Separate fields, never conflated:
 *   - ownerAccount is on-chain (registry); isOwner compares it to the wallet.
 *   - operatorAccount comes ONLY from the verified role table (S4);
 *     operatorKnown is false for every token outside that table.
 *   - authorization comes ONLY from `checkAuthorization` (S3) when the
 *     caller supplies it; without it the value is 'unknown', never guessed.
 *     A throwing checker yields 'unavailable', never 'not_authorized'.
 *
 * `checkAuthorization(account, tokenId)` must resolve to one of
 * 'authorized' | 'not_authorized' | 'pending' | 'unknown' | 'unavailable'.
 * Any other value is treated as 'unknown'.
 */
export async function classifyAgent(agent, { owner, checkAuthorization }) {
  const operatorAccount = Object.prototype.hasOwnProperty.call(OPERATOR_BY_TOKEN_ID, agent.tokenId)
    ? OPERATOR_BY_TOKEN_ID[agent.tokenId]
    : null;
  const operatorKnown = operatorAccount !== null;
  let authorization = 'unknown';
  if (typeof checkAuthorization === 'function') {
    try {
      const value = await checkAuthorization(owner, agent.tokenId);
      authorization = ['authorized', 'not_authorized', 'pending', 'unknown', 'unavailable'].includes(value)
        ? value
        : 'unknown';
    } catch {
      authorization = 'unavailable';
    }
  }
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
 * this owner (`sources` includes 'registry-indexer'); a badge-only row (a
 * badge-check for a token the indexer never returned for this owner) goes
 * to `badgeOnly` — shown separately, never silently dropped, never
 * presented as owner-indexed.
 */
export function splitDiscoveryLists(allAgents) {
  return {
    agents: allAgents.filter((a) => a.sources.includes('registry-indexer')),
    badgeOnly: allAgents.filter((a) => !a.sources.includes('registry-indexer')),
  };
}

/**
 * Full discovery run for one wallet: enumerate (S1) → verify per token
 * (S2) → classify (S3/S4). Returns the response contract from
 * docs/wallet-centric-discovery.md §5.
 *
 * Throws Error('invalid_owner_account') / Error('invalid_network') on bad
 * input, Error('discovery_unavailable') when enumeration itself fails.
 * Per-token failures never throw: they set `partial: true` and list the
 * failed source in `unavailable`.
 */
export async function discoverAgents(fetchImpl, opts = {}) {
  const {
    owner,
    network,
    caip2 = null,
    checkAuthorization,
    badgeCheckLimit = DEFAULT_BADGE_CHECK_LIMIT,
    timeoutMs = DEFAULT_INDEXER_TIMEOUT_MS,
    badgeCheckTimeoutMs = DEFAULT_BADGE_CHECK_TIMEOUT_MS,
    cardTimeoutMs = DEFAULT_CARD_TIMEOUT_MS,
    fetchCardNames = true,
    concurrency = DEFAULT_DISCOVERY_CONCURRENCY,
    // Overall bound (R-M01): once the deadline passes no new per-token work
    // starts and the run returns the partial results gathered so far with
    // 'overall-timeout' in `unavailable`, instead of failing the whole run.
    // Undefined = no overall bound (per-fetch timeouts still apply).
    overallTimeoutMs,
  } = opts;
  if (!isValidAccountAddress(owner)) throw new Error('invalid_owner_account');
  if (!DISCOVERY_NETWORKS.includes(network)) throw new Error('invalid_network');
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;

  const { records, truncated } = await fetchAgentsByOwner(doFetch, { owner, network, timeoutMs });
  const unavailable = [];
  const badgeByToken = {};
  const cardInfoByToken = {};
  let badgeUnavailable = false;
  let cardUnavailable = false;
  let overallTimedOut = false;
  const deadline =
    typeof overallTimeoutMs === 'number' && overallTimeoutMs > 0 ? Date.now() + overallTimeoutMs : null;
  const pastDeadline = () => {
    if (deadline !== null && Date.now() >= deadline) {
      overallTimedOut = true;
      return true;
    }
    return false;
  };
  // The card is fetched FIRST: its badge extension is the only source of
  // the token address the badge-check needs (the indexer never carries
  // it). A card that cannot be fetched leaves that token unverified.
  // R-M01: cards are fetched in parallel (bounded concurrency), not one
  // after another — the 237-agent owner was sequential before this.
  if (fetchCardNames) {
    const cardResults = await mapWithConcurrency(records, concurrency, async (r) => {
      if (pastDeadline()) return null;
      return fetchCardInfo(doFetch, r.agent_uri, cardTimeoutMs);
    });
    cardResults.forEach(({ ok, value }, i) => {
      if (ok && value) cardInfoByToken[records[i].token_id] = value;
      else cardUnavailable = true;
    });
  }
  const checkable = records.slice(0, badgeCheckLimit);
  const badgeTruncated = records.length > badgeCheckLimit;
  const badgeResults = await mapWithConcurrency(checkable, concurrency, async (r) => {
    if (pastDeadline()) return null;
    const tokenAddress = cardInfoByToken[r.token_id]?.tokenAddress ?? r.token_address ?? null;
    if (typeof tokenAddress !== 'string' || tokenAddress.length === 0) return null;
    return fetchBadgeCheck(doFetch, tokenAddress, badgeCheckTimeoutMs);
  });
  badgeResults.forEach(({ ok, value }, i) => {
    if (ok && value) badgeByToken[checkable[i].token_id] = value;
    else badgeUnavailable = true;
  });
  if (badgeUnavailable) unavailable.push('badge-check');
  if (cardUnavailable) unavailable.push('card');
  if (badgeTruncated) unavailable.push('badge-check-limit');
  if (overallTimedOut) unavailable.push('overall-timeout');

  const merged = mergeDiscoveryRecords({ network, records, badgeByToken, cardInfoByToken });
  // R-M03: `authorizationEnriched` reflects actual resolutions — true only
  // when at least one per-agent check resolved (authorized/not_authorized),
  // never merely "a checker was supplied".
  let authorizationEnriched = false;
  const classifiedResults = await mapWithConcurrency(merged, concurrency, async (agent) => {
    const classified = await classifyAgent(agent, { owner, checkAuthorization });
    if (
      classified.relationship.authorization === 'authorized' ||
      classified.relationship.authorization === 'not_authorized'
    ) {
      authorizationEnriched = true;
    }
    return classified;
  });
  const allAgents = classifiedResults.filter((r) => r.ok).map((r) => r.value);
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
