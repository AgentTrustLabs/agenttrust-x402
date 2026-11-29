/**
 * Shared wallet-discovery fixtures.
 *
 * Canonical payloads used by BOTH implementations' contract tests so the
 * browser module (web/discovery.mjs, tested by
 * test/wallet-discovery.test.mjs) and the pairing-server route
 * (src/discovery/walletDiscovery.ts, tested by
 * test/wallet-discovery-server.test.mts) are asserted against identical
 * inputs. Plain .mjs so both runners can import it.
 *
 * Values are grounded in live Testnet reads (2026-11-29):
 *   - indexer GET /agents?network=testnet&owner=3o2g… → only 1500
 *   - indexer GET /agents?network=testnet&owner=4dWn… → only 1004
 *   - badge-check JyP9Y3DNsuL1NMnVnq4JE → 1500, badge_valid true,
 *     card_sha256 1502a11c… == indexer metadata_hash_hex
 *   - badge-check JyP9YLib1wYgFmztkcKJL → 1004, badge_valid true,
 *     card_sha256 3f614404… == indexer metadata_hash_hex
 *   - card https://api.sabokun.my.id/agenttrust/.well-known/agent-card.json
 *     → name "AgentTrust Gateway", badge tokenAddress JyP9YLib1wYgFmztkcKJL
 *   - card .../agent-card-b.json → name "AgentTrust A2A Text Utility Agent",
 *     badge tokenAddress JyP9Y3DNsuL1NMnVnq4JE
 *
 * Tokens 9999 and 7777 are SYNTHETIC (never registered): 9999 has a
 * card-less agent_uri (card fetch fails, no token address, stays
 * unverified); 7777 has a well-formed card + badge so the "new agent with
 * no frontend change" case is exercised end to end.
 */

export const OWNER_3O2G = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
export const OWNER_4DWN = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
export const OPERATOR_3O2G = OWNER_3O2G;
export const OLD_PAY_TO = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
export const SPONSOR = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';

export const CARD_URL_1004 = 'https://api.sabokun.my.id/agenttrust/.well-known/agent-card.json';
export const CARD_URL_1500 = 'https://api.sabokun.my.id/agenttrust/.well-known/agent-card-b.json';
export const CARD_URL_9999 = 'https://example.invalid/agents/9999/.well-known/agent-card.json';
export const CARD_URL_7777 = 'https://example.test/agents/7777/.well-known/agent-card.json';

export const TOKEN_ADDRESS_1004 = 'JyP9YLib1wYgFmztkcKJL';
export const TOKEN_ADDRESS_1500 = 'JyP9Y3DNsuL1NMnVnq4JE';
export const TOKEN_ADDRESS_7777 = 'JyP9Y7xample7777TokenAddr';

export const INDEXER_RECORD_1500 = {
  network: 'testnet',
  token_id: 1500,
  owner_account: OWNER_3O2G,
  agent_uri: CARD_URL_1500,
  metadata_hash_hex: '1502a11c6f0cb65591f34b1b13e7685e4b793a62cc407c727291cff955358581',
  agent_wallet: '4jaNVVejGDeKv9N5zTks1Xt64o2jbt1ZPBEamNiajuhjT5xXHe',
  status: 'Active',
  registered_at: '2026-11-25T05:12:01.593+00:00',
  last_event_block: 51265467,
};

export const INDEXER_RECORD_1004 = {
  network: 'testnet',
  token_id: 1004,
  owner_account: OWNER_4DWN,
  agent_uri: CARD_URL_1004,
  metadata_hash_hex: '3f6144046d843b7bae1b071f279e26c4dc0c4711a30b925220c1dbf94aeab564',
  agent_wallet: OWNER_4DWN,
  status: 'Active',
  registered_at: '2026-11-04T23:40:17.188+00:00',
  last_event_block: 50390177,
};

/** Synthetic: registered for 3o2g…, card unreachable, no badge available. */
export const INDEXER_RECORD_9999 = {
  network: 'testnet',
  token_id: 9999,
  owner_account: OWNER_3O2G,
  agent_uri: CARD_URL_9999,
  metadata_hash_hex: 'aa'.repeat(32),
  agent_wallet: OWNER_3O2G,
  status: 'Active',
  registered_at: '2026-11-29T00:00:00.000+00:00',
  last_event_block: 51270000,
};

/** Synthetic brand-new agent: valid card + badge, unknown to any frontend list. */
export const INDEXER_RECORD_7777 = {
  network: 'testnet',
  token_id: 7777,
  owner_account: OWNER_3O2G,
  agent_uri: CARD_URL_7777,
  metadata_hash_hex: 'bb'.repeat(32),
  agent_wallet: OWNER_3O2G,
  status: 'Active',
  registered_at: '2026-11-29T00:00:00.000+00:00',
  last_event_block: 51270001,
};

export const BADGE_CHECK_1500 = {
  token_id: 1500,
  token_address: TOKEN_ADDRESS_1500,
  agent_uri: CARD_URL_1500,
  http_status: 200,
  card_sha256: '1502a11c6f0cb65591f34b1b13e7685e4b793a62cc407c727291cff955358581',
  on_chain: {
    owner_account: OWNER_3O2G,
    status: 'Active',
    agent_uri: CARD_URL_1500,
    metadata_hash_hex: '1502a11c6f0cb65591f34b1b13e7685e4b793a62cc407c727291cff955358581',
  },
  checks: {
    on_chain_agent_found: true,
    status_active: true,
    has_agent_uri: true,
    card_fetched: true,
    hash_matches_on_chain: true,
    badge_present: true,
    badge_embedding: 'extension',
    badge_well_formed: true,
    token_address_matches: true,
    owner_matches: true,
    contracts_match: true,
    verify_present: true,
    extension_conformant: true,
    verification_present: true,
    verify_url_matches: true,
  },
  badge_valid: true,
  issues: [],
  network: 'testnet',
};

export const BADGE_CHECK_1004 = {
  token_id: 1004,
  token_address: TOKEN_ADDRESS_1004,
  agent_uri: CARD_URL_1004,
  http_status: 200,
  card_sha256: '3f6144046d843b7bae1b071f279e26c4dc0c4711a30b925220c1dbf94aeab564',
  on_chain: {
    owner_account: OWNER_4DWN,
    status: 'Active',
    agent_uri: CARD_URL_1004,
    metadata_hash_hex: '3f6144046d843b7bae1b071f279e26c4dc0c4711a30b925220c1dbf94aeab564',
  },
  checks: {
    on_chain_agent_found: true,
    status_active: true,
    has_agent_uri: true,
    card_fetched: true,
    hash_matches_on_chain: true,
    badge_present: true,
    badge_embedding: 'extension',
    badge_well_formed: true,
    token_address_matches: true,
    owner_matches: true,
    contracts_match: true,
    verify_present: true,
    extension_conformant: true,
    verification_present: true,
    verify_url_matches: true,
  },
  badge_valid: true,
  issues: [],
  network: 'testnet',
};

export const BADGE_CHECK_7777 = {
  token_id: 7777,
  token_address: TOKEN_ADDRESS_7777,
  agent_uri: CARD_URL_7777,
  http_status: 200,
  card_sha256: 'bb'.repeat(32),
  on_chain: {
    owner_account: OWNER_3O2G,
    status: 'Active',
    agent_uri: CARD_URL_7777,
    metadata_hash_hex: 'bb'.repeat(32),
  },
  checks: {
    on_chain_agent_found: true,
    status_active: true,
    has_agent_uri: true,
    card_fetched: true,
    hash_matches_on_chain: true,
    badge_present: true,
    badge_embedding: 'extension',
    badge_well_formed: true,
    token_address_matches: true,
    owner_matches: true,
    contracts_match: true,
    verify_present: true,
    extension_conformant: true,
    verification_present: true,
    verify_url_matches: true,
  },
  badge_valid: true,
  issues: [],
  network: 'testnet',
};

/** Minimal card bodies: name + badge extension tokenAddress only. */
export const CARD_1004 = {
  name: 'AgentTrust Gateway',
  capabilities: {
    extensions: [
      {
        uri: 'https://docs.concordium.com/a2a-extensions/concordium-badge/v1',
        params: { tokenAddress: `ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:${TOKEN_ADDRESS_1004}` },
      },
    ],
  },
};

export const CARD_1500 = {
  name: 'AgentTrust A2A Text Utility Agent',
  capabilities: {
    extensions: [
      {
        uri: 'https://docs.concordium.com/a2a-extensions/concordium-badge/v1',
        params: { tokenAddress: `ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:${TOKEN_ADDRESS_1500}` },
      },
    ],
  },
};

export const CARD_7777 = {
  name: 'Brand New Agent',
  capabilities: {
    extensions: [
      {
        uri: 'https://docs.concordium.com/a2a-extensions/concordium-badge/v1',
        params: { tokenAddress: `ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:${TOKEN_ADDRESS_7777}` },
      },
    ],
  },
};

/** Card with a name but NO badge extension: token address stays unknown. */
export const CARD_NO_BADGE = {
  name: 'Unbadged Agent',
  capabilities: { extensions: [] },
};

/**
 * Build a mock fetch that serves the canonical fixtures.
 *
 * `scenario` selects the indexer owner mapping:
 *   - 'live': 3o2g… → [1500], 4dWn… → [1004], anyone else → []
 *   - 'multi': 3o2g… → [1500, 9999]
 *   - 'new-agent': 3o2g… → [1500, 7777]
 *   - 'empty': everyone → []
 *   - 'duplicate': 3o2g… → [1500, 1500]
 * `overrides` may set `indexerThrows` (whole discovery unavailable),
 * `badgeFailsFor` (Set of token addresses whose badge-check returns 502),
 * `cardFailsFor` (Set of card URLs whose fetch throws).
 * The mock records every URL it was called with on `mock.calls`.
 */
export function buildMockFetch(scenario = 'live', overrides = {}) {
  const calls = [];
  const byOwner = {
    live: { [OWNER_3O2G]: [INDEXER_RECORD_1500], [OWNER_4DWN]: [INDEXER_RECORD_1004] },
    multi: { [OWNER_3O2G]: [INDEXER_RECORD_1500, INDEXER_RECORD_9999], [OWNER_4DWN]: [INDEXER_RECORD_1004] },
    'new-agent': { [OWNER_3O2G]: [INDEXER_RECORD_1500, INDEXER_RECORD_7777], [OWNER_4DWN]: [INDEXER_RECORD_1004] },
    empty: {},
    duplicate: { [OWNER_3O2G]: [INDEXER_RECORD_1500, INDEXER_RECORD_1500], [OWNER_4DWN]: [INDEXER_RECORD_1004] },
  }[scenario];
  const badges = {
    [TOKEN_ADDRESS_1500]: BADGE_CHECK_1500,
    [TOKEN_ADDRESS_1004]: BADGE_CHECK_1004,
    [TOKEN_ADDRESS_7777]: BADGE_CHECK_7777,
  };
  const cards = {
    [CARD_URL_1004]: CARD_1004,
    [CARD_URL_1500]: CARD_1500,
    [CARD_URL_7777]: CARD_7777,
  };
  const json = (status, body) => ({
    status,
    json: async () => body,
  });
  const mock = async (url) => {
    calls.push(String(url));
    const u = String(url);
    if (u.startsWith('https://agent-registry-indexer.concordium.com/agents')) {
      if (overrides.indexerThrows) throw new Error('mock network down');
      const parsed = new URL(u);
      const owner = parsed.searchParams.get('owner');
      const offset = Number(parsed.searchParams.get('offset') || '0');
      const all = byOwner[owner] ?? [];
      const page = offset === 0 ? all : [];
      return json(200, { network: 'testnet', count: page.length, total: all.length, agents: page });
    }
    if (u.startsWith('https://agent-registry-mcp.concordium.com/v1/badge-check/')) {
      const addr = decodeURIComponent(u.split('/').pop());
      if (overrides.badgeFailsFor && overrides.badgeFailsFor.has(addr)) return json(502, { error: 'mock badge down' });
      const badge = badges[addr];
      return badge ? json(200, badge) : json(404, { error: 'not found' });
    }
    if (cards[u]) {
      if (overrides.cardFailsFor && overrides.cardFailsFor.has(u)) throw new Error('mock card down');
      return json(200, cards[u]);
    }
    throw new Error(`mock fetch: unexpected URL ${u}`);
  };
  mock.calls = calls;
  return mock;
}

/** Authorization checker stub: map (account, tokenId) → verdict. */
export function buildAuthChecker(map = {}) {
  return async (account, tokenId) => {
    const key = `${account}:${tokenId}`;
    if (key in map) return map[key];
    return 'not_authorized';
  };
}
