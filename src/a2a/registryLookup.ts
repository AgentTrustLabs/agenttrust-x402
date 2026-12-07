/**
 * Authoritative CIS-8004 registry lookup with an explicit, expiring cache.
 *
 * Rules:
 *   - The registry record is read through the injected reader (production:
 *     the Agent Registry MCP `agent_of` tool; tests: a fixture). Nothing here
 *     ever invents a record.
 *   - A lookup that cannot complete is UNAVAILABLE, never ACTIVE. A failed
 *     refresh never serves the stale entry as active: the entry is returned
 *     with `stale: true` and status UNKNOWN so a revocation can never be
 *     hidden by an old cache row.
 *   - Cached entries carry source, timestamp, and expiry; entries are only
 *     served while fresh.
 *   - The contract/network identity is checked on every record: a record
 *     that names another registry contract or network is refused.
 */
import { createHash } from 'node:crypto';

export const REGISTRY_CACHE_TTL_SECONDS = 60;

export const CIS8004_CONTRACT = '12802.0';
export const TESTNET_CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';

export interface RegistryAgentRecord {
  token_id: number | string;
  owner_account: string;
  agent_uri: string | null;
  metadata_hash_hex: string | null;
  status: string;
  /** Registry contract identity, when the source reports it. */
  contract?: string | null;
  /** CAIP-2 network identity, when the source reports it. */
  network?: string | null;
}

export type RegistryLookupStatus = 'active' | 'revoked' | 'not_found' | 'unavailable';

export interface RegistryLookup {
  status: RegistryLookupStatus;
  record: RegistryAgentRecord | null;
  ownerAccount: string | null;
  /** True when the answer came from an expired cache row (never trusted as active). */
  stale: boolean;
  /** True when the answer came from a fresh cache row. */
  cached: boolean;
  source: string;
  fetchedAt: number;
  reason: string;
}

export interface RegistryCacheEntry {
  tokenId: string;
  record: RegistryAgentRecord | null;
  fetchedAt: number;
  expiresAt: number;
  source: string;
}

export interface RegistryCacheBackend {
  get(tokenId: string): RegistryCacheEntry | null;
  put(entry: RegistryCacheEntry): void;
}

export class InMemoryRegistryCache implements RegistryCacheBackend {
  private readonly rows = new Map<string, RegistryCacheEntry>();
  get(tokenId: string): RegistryCacheEntry | null {
    const r = this.rows.get(tokenId);
    return r ? { ...r } : null;
  }
  put(entry: RegistryCacheEntry): void {
    this.rows.set(entry.tokenId, { ...entry });
  }
}

export interface RegistryLookupOptions {
  /** Authoritative reader: returns the raw record or null when the token does not exist. Throws when unavailable. */
  readAgent: (tokenId: number) => Promise<RegistryAgentRecord | null>;
  cache?: RegistryCacheBackend;
  nowSeconds?: () => number;
  ttlSeconds?: number;
  source?: string;
  /** Registry contract this deployment must see (defaults to the Testnet CIS-8004 contract). */
  expectedContract?: string;
  /** Network this deployment must see (defaults to Concordium Testnet). */
  expectedNetwork?: string;
}

export class RegistryLookupService {
  private readonly cache: RegistryCacheBackend;
  private readonly now: () => number;
  private readonly ttl: number;
  private readonly source: string;
  private readonly expectedContract: string;
  private readonly expectedNetwork: string;

  constructor(private readonly opts: RegistryLookupOptions) {
    this.cache = opts.cache ?? new InMemoryRegistryCache();
    this.now = opts.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.ttl = opts.ttlSeconds ?? REGISTRY_CACHE_TTL_SECONDS;
    this.source = opts.source ?? 'agent registry MCP agent_of (CIS-8004)';
    this.expectedContract = opts.expectedContract ?? CIS8004_CONTRACT;
    this.expectedNetwork = opts.expectedNetwork ?? TESTNET_CAIP2;
  }

  /**
   * Look up one token. Never throws; every failure is an explicit status.
   */
  async lookup(agentId: string): Promise<RegistryLookup> {
    const tokenIdNum = Number(agentId);
    const now = this.now();
    if (!Number.isSafeInteger(tokenIdNum) || tokenIdNum < 1 || tokenIdNum > 0xffffffff) {
      return this.result('not_found', null, false, false, now, 'agent id is not a CIS-8004 token id');
    }
    const cached = this.cache.get(String(tokenIdNum));
    if (cached && cached.expiresAt > now) {
      const record = cached.record;
      const status = this.statusOf(record);
      return this.result(status, record, false, true, cached.fetchedAt, status === 'active' ? 'fresh cache' : `fresh cache: ${status}`);
    }
    let record: RegistryAgentRecord | null;
    try {
      record = await this.opts.readAgent(tokenIdNum);
    } catch (e) {
      // Refresh failed. A stale row may be shown for context but NEVER as active.
      return this.result('unavailable', null, cached !== null, false, now, `registry lookup failed: ${(e as Error)?.message ?? e}`);
    }
    if (record === null) {
      this.cache.put({ tokenId: String(tokenIdNum), record: null, fetchedAt: now, expiresAt: now + this.ttl, source: this.source });
      return this.result('not_found', null, false, false, now, 'token does not exist on the registry');
    }
    const contractProblem = this.contractProblem(record);
    if (contractProblem !== null) {
      // Never cache or trust a record that names the wrong contract/network.
      return this.result('unavailable', null, false, false, now, contractProblem);
    }
    this.cache.put({ tokenId: String(tokenIdNum), record, fetchedAt: now, expiresAt: now + this.ttl, source: this.source });
    const status = this.statusOf(record);
    return this.result(status, record, false, false, now, status === 'active' ? 'registry record active' : `registry record ${status}`);
  }

  /** Compare a verified Agent Card hash against the registry metadata hash. */
  static metadataHashMatches(record: RegistryAgentRecord | null, cardHashHex: string | null): boolean | null {
    if (!record || cardHashHex === null) return null;
    if (record.metadata_hash_hex === null) return null;
    return record.metadata_hash_hex.toLowerCase() === cardHashHex.toLowerCase();
  }

  private contractProblem(record: RegistryAgentRecord): string | null {
    if (record.contract != null && record.contract !== this.expectedContract) {
      return `registry contract mismatch: record says ${record.contract}, expected ${this.expectedContract}`;
    }
    if (record.network != null && record.network !== this.expectedNetwork) {
      return `registry network mismatch: record says ${record.network}, expected ${this.expectedNetwork}`;
    }
    return null;
  }

  private statusOf(record: RegistryAgentRecord | null): RegistryLookupStatus {
    if (!record) return 'not_found';
    if (record.status === 'Active') return 'active';
    if (record.status === 'Revoked') return 'revoked';
    // An unknown status string is never treated as active.
    return 'unavailable';
  }

  private result(status: RegistryLookupStatus, record: RegistryAgentRecord | null, stale: boolean, cached: boolean, fetchedAt: number, reason: string): RegistryLookup {
    return {
      status, record,
      ownerAccount: status === 'active' && record ? record.owner_account : null,
      stale, cached, source: this.source, fetchedAt, reason,
    };
  }
}

/** Stable hash of a card document (for metadata comparisons). */
export function cardMetadataHash(card: Record<string, unknown>): string {
  const { signatures: _ignored, ...rest } = card;
  return createHash('sha256').update(JSON.stringify(rest)).digest('hex');
}
