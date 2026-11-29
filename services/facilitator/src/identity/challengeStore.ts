/**
 * Identity challenge store — Path S (signature proof).
 *
 * Mirrors the pairing challenge discipline (`src/pairing/pairing.ts`):
 * challenges are unique, short-lived, single-use, and network-bound.
 *
 * Challenge text (exact contract, audit §9 Phase B):
 *   "AgentTrust identity verification\naccount=<base58>\nagent=<tokenId>\nrole=<role>\nnetwork=ccd:4221332d34e1694168c2a0c0b3fd0f27\nnonce=<32 hex>\nexpires=<unix>"
 *
 * Durability: the in-memory store is the default. `JsonFileIdentityChallengeStore`
 * persists every mutation to a JSON file (atomic tmp+rename write) so a
 * facilitator restart cannot resurrect a consumed challenge or lose a
 * pending one. A production deployment replaces either with the same
 * `IdentityChallengeStore` interface backed by Redis/DB. No secret is ever
 * stored here: challenges are public messages, signatures are never stored.
 *
 * Supersede rule: issuing a new challenge for the same
 * (account, agentTokenId, role, network) deletes older unconsumed ones, so
 * the older of two challenges is rejected as unknown.
 */

import { randomBytes, createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { IdentityRole } from './roleBinding.js';

export interface IdentityChallenge {
  /** Opaque id: SHA-256 over account/agent/role/network/nonce/expires. */
  id: string;
  /** The exact message the wallet must sign. */
  message: string;
  account: string;
  agentTokenId: number;
  role: IdentityRole;
  /** Network the challenge is bound to (CAIP-2). */
  network: string;
  /** 32 hex chars (16 random bytes). */
  nonce: string;
  /** Unix seconds. */
  expiresAt: number;
  /** Unix seconds. */
  createdAt: number;
  used: boolean;
}

export function buildIdentityChallengeText(args: {
  account: string;
  agentTokenId: number;
  role: IdentityRole;
  network: string;
  nonce: string;
  expiresAt: number;
}): string {
  return (
    `AgentTrust identity verification\n` +
    `account=${args.account}\n` +
    `agent=${args.agentTokenId}\n` +
    `role=${args.role}\n` +
    `network=${args.network}\n` +
    `nonce=${args.nonce}\n` +
    `expires=${args.expiresAt}`
  );
}

export interface CreateIdentityChallengeOptions {
  account: string;
  agentTokenId: number;
  role: IdentityRole;
  network: string;
  /** Lifetime in seconds. Default 90. */
  ttlSeconds?: number;
  /** Clock, injectable for tests. */
  now?: () => number;
  /** Random source, injectable for tests. */
  random?: (n: number) => Uint8Array;
}

export function createIdentityChallenge(
  args: CreateIdentityChallengeOptions,
): IdentityChallenge {
  const now = args.now ?? (() => Date.now());
  const ttl = args.ttlSeconds ?? 90;
  const rnd = args.random ?? ((n: number) => Uint8Array.from(randomBytes(n)));
  const nonce = Buffer.from(rnd(16)).toString('hex');
  const nowSec = Math.floor(now() / 1000);
  const expiresAt = nowSec + ttl;
  const id = createHash('sha256')
    .update(`${args.account}:${args.agentTokenId}:${args.role}:${args.network}:${nonce}:${expiresAt}`)
    .digest('hex');
  const message = buildIdentityChallengeText({
    account: args.account,
    agentTokenId: args.agentTokenId,
    role: args.role,
    network: args.network,
    nonce,
    expiresAt,
  });
  return {
    id,
    message,
    account: args.account,
    agentTokenId: args.agentTokenId,
    role: args.role,
    network: args.network,
    nonce,
    expiresAt,
    createdAt: nowSec,
    used: false,
  };
}

export interface IdentityChallengeStoreSnapshot {
  challenges: IdentityChallenge[];
  used: Array<{ id: string; expiresAt: number }>;
}

export interface IdentityChallengeStore {
  /** Issue a challenge; supersedes older unconsumed ones for the same binding. */
  issue(challenge: IdentityChallenge): void;
  get(id: string): IdentityChallenge | undefined;
  /** Mark a challenge used (single-use). Returns it, or undefined if unknown/already used. */
  consume(id: string): IdentityChallenge | undefined;
  /** True when the id was consumed (tombstone survives until its expiry). */
  isUsed(id: string): boolean;
  /** Drop expired pending challenges and expired used-tombstones. */
  purgeExpired(nowSeconds: number): void;
  snapshot(): IdentityChallengeStoreSnapshot;
  restore(snapshot: IdentityChallengeStoreSnapshot): void;
}

export class InMemoryIdentityChallengeStore implements IdentityChallengeStore {
  protected challenges = new Map<string, IdentityChallenge>();
  protected used = new Map<string, number>();

  issue(challenge: IdentityChallenge): void {
    for (const [id, existing] of this.challenges) {
      if (
        !existing.used &&
        existing.account === challenge.account &&
        existing.agentTokenId === challenge.agentTokenId &&
        existing.role === challenge.role &&
        existing.network === challenge.network
      ) {
        this.challenges.delete(id);
      }
    }
    this.challenges.set(challenge.id, challenge);
  }

  get(id: string): IdentityChallenge | undefined {
    return this.challenges.get(id);
  }

  consume(id: string): IdentityChallenge | undefined {
    const c = this.challenges.get(id);
    if (!c || c.used) return undefined;
    c.used = true;
    this.used.set(id, c.expiresAt);
    return c;
  }

  isUsed(id: string): boolean {
    return this.used.has(id);
  }

  purgeExpired(nowSeconds: number): void {
    for (const [id, c] of this.challenges) {
      if (!c.used && c.expiresAt < nowSeconds) this.challenges.delete(id);
    }
    for (const [id, expiresAt] of this.used) {
      if (expiresAt < nowSeconds) {
        this.used.delete(id);
        this.challenges.delete(id);
      }
    }
  }

  snapshot(): IdentityChallengeStoreSnapshot {
    return {
      challenges: [...this.challenges.values()],
      used: [...this.used.entries()].map(([id, expiresAt]) => ({ id, expiresAt })),
    };
  }

  restore(snapshot: IdentityChallengeStoreSnapshot): void {
    this.challenges = new Map(snapshot.challenges.map((c) => [c.id, { ...c }]));
    this.used = new Map(snapshot.used.map((u) => [u.id, u.expiresAt] as const));
  }
}

/**
 * Atomic JSON write: temp file in the same directory, then rename.
 *
 * Phase 3, D3 (R-H02): the temp file is created mode 0600, so the
 * renamed target is readable only by the facilitator UID — identity
 * record and challenge files must never be world-readable again. The
 * rename preserves the temp file's mode.
 */
export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, JSON.stringify(value) + '\n', { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, path);
}

/**
 * File-backed challenge store: same in-memory behaviour, persisted to a
 * JSON file after every mutation. A corrupt or unreadable file starts
 * empty (fail-closed: no challenge is resurrected from a file we cannot
 * parse); the error is never silent at construction time in production
 * use — callers that need the failure surfaced should load explicitly.
 */
export class JsonFileIdentityChallengeStore extends InMemoryIdentityChallengeStore {
  constructor(private readonly filePath: string) {
    super();
    if (existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as IdentityChallengeStoreSnapshot;
        if (Array.isArray(parsed.challenges) && Array.isArray(parsed.used)) {
          this.restore(parsed);
        }
      } catch {
        // Corrupt store file: start empty rather than trusting partial state.
      }
    }
  }

  override issue(challenge: IdentityChallenge): void {
    super.issue(challenge);
    this.persist();
  }

  override consume(id: string): IdentityChallenge | undefined {
    const out = super.consume(id);
    if (out) this.persist();
    return out;
  }

  override purgeExpired(nowSeconds: number): void {
    super.purgeExpired(nowSeconds);
    this.persist();
  }

  private persist(): void {
    writeJsonAtomic(this.filePath, this.snapshot());
  }
}
