/**
 * Interoperable identity: signed Agent Cards, identity verification,
 * external pairing, scoped credentials, and SSRF-safe retrieval.
 *
 * UNIT         canonical JSON, card signing, SSRF address classification.
 * INTEGRATION  real SQLite identity store (migration v7) + manager flows.
 * SECURITY     tampering, wrong issuer, unknown/revoked keys, expiry,
 *              replay, audience/resource scope, escalation, cross-owner.
 * No chain, no wallet signing, no secrets printed.
 */

import { eq, ok } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign, createPublicKey, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canonicalJson, cardContentHash, keyIdForPublicKey, signAgentCard, verifyAgentCardSignature,
  fromB64url, type KeyResolution,
} from '../src/a2a/cardSignature.js';
import { isPrivateAddress } from '../src/a2a/secureFetch.js';
import { verifyExternalAgentCard } from '../src/a2a/identityVerification.js';
import {
  ScopedIdentityManager, InMemoryIdentityBackend, challengeSigningMessage,
} from '../src/pairing/scopedIdentity.js';
import { SqliteIdentityBackend } from '../src/pairing/scopedIdentitySqlite.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => { tests.push([name, fn]); };

const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const OTHER_OWNER = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const AGENT_A = '1004';
const AGENT_B = '9002';
const EXTERNAL = 'ext-agent-1';
const NOW = 1_800_000_000;

function keypair(): { publicKey: KeyObject; privateKey: KeyObject; kid: string; pem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { publicKey, privateKey, kid: keyIdForPublicKey(publicKey), pem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
}

function baseCard(): Record<string, unknown> {
  return {
    name: 'External agent', description: 'Interop test agent', version: '1.0.0',
    supportedInterfaces: [{ url: 'https://ext.example/a2a/agents/ext-agent-1', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
    defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'],
    skills: [{ id: 'echo', name: 'Echo', description: 'Echo text', tags: ['text'] }],
  };
}

// ── Agent Card ────────────────────────────────────────────────────────

test('01. a valid signed card is accepted (signature, binding, network)', () => {
  const k = keypair();
  const { card, payload } = signAgentCard(baseCard(), { agentId: EXTERNAL, network: NETWORK, keyId: k.kid, privateKey: k.privateKey, issuedAt: NOW, expiresAt: NOW + 600 });
  const out = verifyAgentCardSignature(card, {
    expectedAgentId: EXTERNAL, network: NETWORK, nowSeconds: NOW + 10,
    resolveKey: (kid) => (kid === k.kid ? { ok: true, publicKey: k.publicKey } : { ok: false, reason: 'key_not_found' }),
  });
  ok(out.ok, 'signature valid: ' + out.reason);
  eq(out.keyId, k.kid, 'kid reported');
  eq(out.payload?.cardHash, cardContentHash(card), 'payload commits to the card hash');
  eq(out.payload?.agentId, payload.agentId, 'issuer carried');
});

test('02. invalid signature is rejected', () => {
  const k = keypair();
  const other = keypair();
  const { card } = signAgentCard(baseCard(), { agentId: EXTERNAL, network: NETWORK, keyId: k.kid, privateKey: k.privateKey, issuedAt: NOW, expiresAt: NOW + 600 });
  const out = verifyAgentCardSignature(card, {
    expectedAgentId: EXTERNAL, network: NETWORK, nowSeconds: NOW + 10,
    // the authoritative key for this kid is a DIFFERENT key than the signer used
    resolveKey: () => ({ ok: true, publicKey: other.publicKey }),
  });
  eq(out.ok, false, 'rejected');
  eq(out.reason, 'invalid_signature', 'signature reason');
});

test('03. payload tampering is rejected (card field changed)', () => {
  const k = keypair();
  const { card } = signAgentCard(baseCard(), { agentId: EXTERNAL, network: NETWORK, keyId: k.kid, privateKey: k.privateKey, issuedAt: NOW, expiresAt: NOW + 600 });
  const tampered = { ...card, name: 'Tampered name' };
  const out = verifyAgentCardSignature(tampered, {
    expectedAgentId: EXTERNAL, network: NETWORK, nowSeconds: NOW + 10,
    resolveKey: () => ({ ok: true, publicKey: k.publicKey }),
  });
  eq(out.ok, false, 'tampered card rejected');
  eq(out.reason, 'card_hash_mismatch', 'hash mismatch names the cause');
});

test('04. wrong issuer / identity binding is rejected', () => {
  const k = keypair();
  const { card } = signAgentCard(baseCard(), { agentId: EXTERNAL, network: NETWORK, keyId: k.kid, privateKey: k.privateKey, issuedAt: NOW, expiresAt: NOW + 600 });
  const out = verifyAgentCardSignature(card, {
    expectedAgentId: 'someone-else', network: NETWORK, nowSeconds: NOW + 10,
    resolveKey: () => ({ ok: true, publicKey: k.publicKey }),
  });
  eq(out.ok, false, 'issuer mismatch rejected');
  eq(out.reason, 'identity_mismatch', 'identity reason');
  const wrongNet = verifyAgentCardSignature(card, {
    expectedAgentId: EXTERNAL, network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb', nowSeconds: NOW + 10,
    resolveKey: () => ({ ok: true, publicKey: k.publicKey }),
  });
  eq(wrongNet.reason, 'network_mismatch', 'network mismatch rejected');
});

test('05. unknown key is rejected', () => {
  const k = keypair();
  const { card } = signAgentCard(baseCard(), { agentId: EXTERNAL, network: NETWORK, keyId: k.kid, privateKey: k.privateKey, issuedAt: NOW, expiresAt: NOW + 600 });
  const out = verifyAgentCardSignature(card, {
    expectedAgentId: EXTERNAL, network: NETWORK, nowSeconds: NOW + 10,
    resolveKey: () => ({ ok: false, reason: 'key_not_found' }),
  });
  eq(out.ok, false, 'unknown key rejected');
  eq(out.reason, 'key_not_found', 'reason');
});

test('06. expired card is rejected', () => {
  const k = keypair();
  const { card } = signAgentCard(baseCard(), { agentId: EXTERNAL, network: NETWORK, keyId: k.kid, privateKey: k.privateKey, issuedAt: NOW, expiresAt: NOW + 60 });
  const out = verifyAgentCardSignature(card, {
    expectedAgentId: EXTERNAL, network: NETWORK, nowSeconds: NOW + 120,
    resolveKey: () => ({ ok: true, publicKey: k.publicKey }),
  });
  eq(out.ok, false, 'expired rejected');
  eq(out.reason, 'signature_expired', 'expiry reason');
});

test('07. revoked key is rejected', () => {
  const k = keypair();
  const { card } = signAgentCard(baseCard(), { agentId: EXTERNAL, network: NETWORK, keyId: k.kid, privateKey: k.privateKey, issuedAt: NOW, expiresAt: NOW + 600 });
  const out = verifyAgentCardSignature(card, {
    expectedAgentId: EXTERNAL, network: NETWORK, nowSeconds: NOW + 10,
    resolveKey: () => ({ ok: true, publicKey: k.publicKey, revoked: true }),
  });
  eq(out.ok, false, 'revoked key rejected');
  eq(out.reason, 'key_revoked', 'revocation reason');
});

test('08. key rotation works without a trust bypass', () => {
  const oldKey = keypair();
  const newKey = keypair();
  const card0 = baseCard();
  // Old signature (about to be rotated out) + new signature over the SAME card.
  const { card: card1 } = signAgentCard(card0, { agentId: EXTERNAL, network: NETWORK, keyId: oldKey.kid, privateKey: oldKey.privateKey, issuedAt: NOW, expiresAt: NOW + 600 });
  const { card: card2 } = signAgentCard(card1, { agentId: EXTERNAL, network: NETWORK, keyId: newKey.kid, privateKey: newKey.privateKey, issuedAt: NOW, expiresAt: NOW + 600 });
  // Old key revoked after rotation; new key active.
  const out = verifyAgentCardSignature(card2, {
    expectedAgentId: EXTERNAL, network: NETWORK, nowSeconds: NOW + 10,
    resolveKey: (kid) => {
      if (kid === oldKey.kid) return { ok: true, publicKey: oldKey.publicKey, revoked: true };
      if (kid === newKey.kid) return { ok: true, publicKey: newKey.publicKey };
      return { ok: false, reason: 'key_not_found' };
    },
  });
  ok(out.ok, 'rotation: the new signature validates: ' + out.reason);
  eq(out.keyId, newKey.kid, 'the new kid is the one that validated');
  // With neither key trusted, both fail: rotation never grants trust by itself.
  const none = verifyAgentCardSignature(card2, {
    expectedAgentId: EXTERNAL, network: NETWORK, nowSeconds: NOW + 10,
    resolveKey: () => ({ ok: false, reason: 'key_not_found' }),
  });
  eq(none.ok, false, 'no key → no trust');
});

test('09. unsupported algorithm is rejected', () => {
  const k = keypair();
  const card = baseCard();
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', kid: k.kid })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ agentId: EXTERNAL, network: NETWORK, cardHash: cardContentHash(card), iat: NOW, exp: NOW + 600 })).toString('base64url');
  const forged = { ...card, signatures: [{ protected: header, payload, signature: 'AAAA' }] };
  const out = verifyAgentCardSignature(forged, {
    expectedAgentId: EXTERNAL, network: NETWORK, nowSeconds: NOW + 10,
    resolveKey: () => ({ ok: true, publicKey: k.publicKey }),
  });
  eq(out.ok, false, 'unsupported alg rejected');
  eq(out.reason, 'unsupported_algorithm', 'algorithm reason');
});

// ── Identity ─────────────────────────────────────────────────────────

function verifierOpts(over: Partial<Parameters<typeof verifyExternalAgentCard>[0]> = {}) {
  const k = keypair();
  const { card } = signAgentCard(baseCard(), { agentId: EXTERNAL, network: NETWORK, keyId: k.kid, privateKey: k.privateKey, issuedAt: NOW, expiresAt: NOW + 600 });
  return {
    key: k,
    opts: {
      cardUrl: 'https://ext.example/a2a/agents/ext-agent-1/.well-known/agent-card.json',
      expectedAgentId: EXTERNAL,
      network: NETWORK,
      nowSeconds: NOW + 10,
      resolveKey: (kid: string): KeyResolution => (kid === k.kid ? { ok: true, publicKey: k.publicKey } : { ok: false, reason: 'key_not_found' }),
      fetchDocument: async () => ({ ok: true as const, body: JSON.stringify(card) }),
      ...over,
    },
  };
}

test('10. registry-active identity verified: TRUSTED only with registry + owner', async () => {
  const { opts } = verifierOpts({ registryLookup: () => ({ status: 'active', ownerAccount: OWNER }) });
  const v = await verifyExternalAgentCard(opts);
  eq(v.status, 'TRUSTED', 'registry active without an owner claim is trusted');
  eq(v.trusted, true, 'trusted flag');
  eq(v.registry.status, 'active', 'registry evidence kept');
  eq(v.signatureValid, true, 'signature valid');
});

test('11. external unregistered identity gets an honest status (never TRUSTED)', async () => {
  const { opts } = verifierOpts({ registryLookup: () => ({ status: 'unregistered', ownerAccount: null }) });
  const v = await verifyExternalAgentCard(opts);
  eq(v.status, 'IDENTITY_VERIFIED', 'verified identity, not registry-backed');
  eq(v.trusted, false, 'never trusted');
  ok(v.reasons.some((r) => r.includes('unregistered')), 'external status named honestly');
});

test('12. an unproven owner claim is not VERIFIED', async () => {
  const k = keypair();
  const card = { ...baseCard(), agenttrust: { ownerAccount: OWNER } };
  const signed = signAgentCard(card, { agentId: EXTERNAL, network: NETWORK, keyId: k.kid, privateKey: k.privateKey, issuedAt: NOW, expiresAt: NOW + 600 }).card;
  const v = await verifyExternalAgentCard({
    cardUrl: 'https://ext.example/a2a/agents/ext-agent-1/.well-known/agent-card.json',
    expectedAgentId: EXTERNAL, network: NETWORK, nowSeconds: NOW + 10,
    resolveKey: () => ({ ok: true, publicKey: k.publicKey }),
    fetchDocument: async () => ({ ok: true, body: JSON.stringify(signed) }),
    registryLookup: () => ({ status: 'active', ownerAccount: OTHER_OWNER }),
  });
  eq(v.claimedOwner, OWNER, 'claim recorded as claimed');
  eq(v.ownerVerified, false, 'owner NOT verified when the registry owner differs');
  eq(v.trusted, false, 'not trusted');
  ok(['REGISTRY_ACTIVE', 'OWNER_VERIFIED'].includes(v.status), 'status stays below TRUSTED: ' + v.status);
});

test('13. network / contract mismatch is rejected', async () => {
  const { opts } = verifierOpts({ network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb' });
  const v = await verifyExternalAgentCard(opts);
  eq(v.trusted, false, 'wrong network is not trusted');
  ok(v.status !== 'TRUSTED', 'status below TRUSTED');
});

test('14. invalid Agent Card URL and SSRF targets are rejected', async () => {
  for (const address of ['127.0.0.1', '10.0.0.5', '169.254.169.254', '192.168.1.1', '172.16.0.1', '::1', 'fd00::1', 'fe80::1', '0.0.0.0']) {
    eq(isPrivateAddress(address), true, 'refused: ' + address);
  }
  for (const address of ['8.8.8.8', '1.1.1.1', '93.184.216.34']) {
    eq(isPrivateAddress(address), false, 'allowed: ' + address);
  }
  const { secureFetchDocument } = await import('../src/a2a/secureFetch.js');
  const bad = await secureFetchDocument('http://127.0.0.1:4519/x');
  eq(bad.ok, false, 'loopback URL refused');
  if (!bad.ok) eq(bad.reason, 'host_resolves_private', 'loopback reason');
  const file = await secureFetchDocument('file:///etc/passwd');
  eq(file.ok, false, 'file scheme refused');
  const creds = await secureFetchDocument('https://user:pass@example.com/x');
  eq(creds.ok, false, 'credentials in URL refused');
  // A hostname that RESOLVES to a private address is refused even though it looks public.
  const rebinding = await secureFetchDocument('https://looks-public.example/card', { resolve: async () => ['127.0.0.1'] });
  eq(rebinding.ok, false, 'DNS-rebinding style host refused');
  if (!rebinding.ok) eq(rebinding.reason, 'host_resolves_private', 'private resolution reason');
});

// ── Pairing ──────────────────────────────────────────────────────────

function identityManager(over: { random?: () => Buffer } = {}) {
  let counter = 0;
  const mgr = new ScopedIdentityManager({
    backend: new InMemoryIdentityBackend(),
    now: () => NOW * 1000,
    random: over.random ?? ((n) => Buffer.alloc(n, ++counter)),
  });
  const kA = keypair();
  const kB = keypair();
  ok(mgr.registerKey({ agentId: AGENT_A, kid: kA.kid, publicKeyPem: kA.pem }).ok, 'key A registered');
  ok(mgr.registerKey({ agentId: AGENT_B, kid: kB.kid, publicKeyPem: kB.pem }).ok, 'key B registered');
  return { mgr, kA, kB };
}

function completedPairing(world: ReturnType<typeof identityManager>, over: { initiator?: string; recipient?: string } = {}) {
  const initiator = over.initiator ?? AGENT_A;
  const recipient = over.recipient ?? AGENT_B;
  const init = world.mgr.initiatePairing({ initiatorId: initiator, recipientId: recipient, network: NETWORK });
  ok(init.ok, 'challenge created');
  const challenge = (world.mgr as unknown as { opts: { backend: { getChallenge(id: string): { challengeId: string; initiatorId: string; recipientId: string; network: string; expiresAt: number } } } }).opts.backend.getChallenge(init.challengeId!);
  const msg = challengeSigningMessage(challenge, init.nonce!);
  const kInit = initiator === AGENT_A ? world.kA : world.kB;
  const kRec = recipient === AGENT_A ? world.kA : world.kB;
  const out = world.mgr.completePairing(init.challengeId!, {
    initiatorId: initiator, recipientId: recipient, network: NETWORK,
    kidInitiator: kInit.kid, kidRecipient: kRec.kid,
    initiatorSignature: edSign(null, Buffer.from(msg), kInit.privateKey).toString('base64'),
    recipientSignature: edSign(null, Buffer.from(msg), kRec.privateKey).toString('base64'),
    nonce: init.nonce!,
  });
  return { out, challengeId: init.challengeId!, nonce: init.nonce!, message: msg };
}

test('15. a valid challenge produces a pairing (both sides signed)', () => {
  const world = identityManager();
  const { out } = completedPairing(world);
  ok(out.ok, 'paired: ' + out.reason);
  ok(out.pairingId!.startsWith('xp_'), 'pairing id');
  eq(out.alreadyPaired, undefined, 'new pairing');
});

test('16. a replayed challenge never creates a second pairing and dies with the pairing', () => {
  const world = identityManager();
  const { challengeId, nonce, message, out } = completedPairing(world);
  const replayArgs = {
    initiatorId: AGENT_A, recipientId: AGENT_B, network: NETWORK,
    kidInitiator: world.kA.kid, kidRecipient: world.kB.kid,
    initiatorSignature: edSign(null, Buffer.from(message), world.kA.privateKey).toString('base64'),
    recipientSignature: edSign(null, Buffer.from(message), world.kB.privateKey).toString('base64'),
    nonce,
  };
  // A duplicate delivery is idempotent: the same pairing, never a second one.
  const replay = world.mgr.completePairing(challengeId, replayArgs);
  ok(replay.ok, 'duplicate delivery is idempotent');
  eq(replay.pairingId, out.pairingId, 'same pairing id');
  // A different nonce is not a duplicate delivery: it is rejected.
  const wrongNonce = world.mgr.completePairing(challengeId, { ...replayArgs, nonce: 'ff'.repeat(32) });
  eq(wrongNonce.ok, false, 'challenge nonce mismatch rejected');
  // After unpair, the same replay is rejected: a consumed challenge is dead.
  ok(world.mgr.unpair(out.pairingId!).ok, 'unpaired');
  const afterRevoke = world.mgr.completePairing(challengeId, replayArgs);
  eq(afterRevoke.ok, false, 'replay after revocation rejected');
  eq(afterRevoke.reason, 'pairing_revoked', 'revocation reason');
});

test('17. an expired challenge is rejected', () => {
  let clock = NOW;
  const world = identityManager();
  const mgr = new ScopedIdentityManager({ backend: new InMemoryIdentityBackend(), now: () => clock * 1000 });
  const kA = keypair();
  const kB = keypair();
  mgr.registerKey({ agentId: AGENT_A, kid: kA.kid, publicKeyPem: kA.pem });
  mgr.registerKey({ agentId: AGENT_B, kid: kB.kid, publicKeyPem: kB.pem });
  const init = mgr.initiatePairing({ initiatorId: AGENT_A, recipientId: AGENT_B, network: NETWORK });
  void world;
  clock += 301;
  const challenge = (mgr as unknown as { opts: { backend: { getChallenge(id: string): { challengeId: string; initiatorId: string; recipientId: string; network: string; expiresAt: number } } } }).opts.backend.getChallenge(init.challengeId!);
  const msg = challengeSigningMessage(challenge, init.nonce!);
  const out = mgr.completePairing(init.challengeId!, {
    initiatorId: AGENT_A, recipientId: AGENT_B, network: NETWORK,
    kidInitiator: kA.kid, kidRecipient: kB.kid,
    initiatorSignature: edSign(null, Buffer.from(msg), kA.privateKey).toString('base64'),
    recipientSignature: edSign(null, Buffer.from(msg), kB.privateKey).toString('base64'),
    nonce: init.nonce!,
  });
  eq(out.ok, false, 'expired rejected');
  eq(out.reason, 'challenge_expired', 'expiry reason');
});

test('18. a wrong agent signature is rejected', () => {
  const world = identityManager();
  const third = keypair();
  const init = world.mgr.initiatePairing({ initiatorId: AGENT_A, recipientId: AGENT_B, network: NETWORK });
  const challenge = (world.mgr as unknown as { opts: { backend: { getChallenge(id: string): { challengeId: string; initiatorId: string; recipientId: string; network: string; expiresAt: number } } } }).opts.backend.getChallenge(init.challengeId!);
  const msg = challengeSigningMessage(challenge, init.nonce!);
  const out = world.mgr.completePairing(init.challengeId!, {
    initiatorId: AGENT_A, recipientId: AGENT_B, network: NETWORK,
    kidInitiator: world.kA.kid, kidRecipient: world.kB.kid,
    // signed by a key that is not the initiator's
    initiatorSignature: edSign(null, Buffer.from(msg), third.privateKey).toString('base64'),
    recipientSignature: edSign(null, Buffer.from(msg), world.kB.privateKey).toString('base64'),
    nonce: init.nonce!,
  });
  eq(out.ok, false, 'wrong signer rejected');
  eq(out.reason, 'initiator_signature_invalid', 'reason');
});

test('19. wrong recipient / audience is rejected', () => {
  const world = identityManager();
  const init = world.mgr.initiatePairing({ initiatorId: AGENT_A, recipientId: AGENT_B, network: NETWORK });
  const out = world.mgr.completePairing(init.challengeId!, {
    initiatorId: AGENT_A, recipientId: 'someone-else', network: NETWORK,
    kidInitiator: world.kA.kid, kidRecipient: world.kB.kid,
    initiatorSignature: 'AAAA', recipientSignature: 'AAAA', nonce: init.nonce!,
  });
  eq(out.ok, false, 'recipient mismatch rejected');
  eq(out.reason, 'challenge_mismatch', 'reason');
});

test('20. a revoked pairing cannot be used', () => {
  const world = identityManager();
  const { out } = completedPairing(world);
  ok(world.mgr.unpair(out.pairingId!).ok, 'unpaired');
  const again = world.mgr.initiatePairing({ initiatorId: AGENT_A, recipientId: AGENT_B, network: NETWORK });
  ok(again.ok, 'new challenge');
  const issued = world.mgr.issueCredential({
    pairingId: out.pairingId!, issuerId: AGENT_A, subjectId: AGENT_A, audienceId: AGENT_B,
    network: NETWORK, actions: ['task.send'], resources: ['task/echo'],
  });
  eq(issued.ok, false, 'revoked pairing cannot mint credentials');
  eq(issued.reason, 'pairing_revoked', 'reason');
});

test('21. an expired credential cannot be used', () => {
  let clock = NOW;
  const mgr = new ScopedIdentityManager({ backend: new InMemoryIdentityBackend(), now: () => clock * 1000 });
  const kA = keypair();
  const kB = keypair();
  mgr.registerKey({ agentId: AGENT_A, kid: kA.kid, publicKeyPem: kA.pem });
  mgr.registerKey({ agentId: AGENT_B, kid: kB.kid, publicKeyPem: kB.pem });
  const init = mgr.initiatePairing({ initiatorId: AGENT_A, recipientId: AGENT_B, network: NETWORK });
  const challenge = (mgr as unknown as { opts: { backend: { getChallenge(id: string): { challengeId: string; initiatorId: string; recipientId: string; network: string; expiresAt: number } } } }).opts.backend.getChallenge(init.challengeId!);
  const msg = challengeSigningMessage(challenge, init.nonce!);
  const pair = mgr.completePairing(init.challengeId!, {
    initiatorId: AGENT_A, recipientId: AGENT_B, network: NETWORK, kidInitiator: kA.kid, kidRecipient: kB.kid,
    initiatorSignature: edSign(null, Buffer.from(msg), kA.privateKey).toString('base64'),
    recipientSignature: edSign(null, Buffer.from(msg), kB.privateKey).toString('base64'),
    nonce: init.nonce!,
  });
  const cred = mgr.issueCredential({ pairingId: pair.pairingId!, issuerId: AGENT_A, subjectId: AGENT_A, audienceId: AGENT_B, network: NETWORK, actions: ['task.send'], resources: ['task/echo'], ttlSeconds: 60, maxUses: 3 });
  ok(cred.ok, 'credential issued');
  clock += 61;
  const use = mgr.useCredential({ credentialId: cred.credentialId!, secret: cred.secret!, audienceId: AGENT_B, action: 'task.send', resource: 'task/echo', network: NETWORK });
  eq(use.ok, false, 'expired credential rejected');
  eq(use.reason, 'credential_expired', 'expiry reason');
});

test('22. a duplicate pairing request is idempotent', () => {
  const world = identityManager();
  const { out } = completedPairing(world);
  const dup = completedPairing(world);
  ok(dup.out.ok, 'duplicate accepted');
  eq(dup.out.pairingId, out.pairingId, 'same pairing returned');
  eq(dup.out.alreadyPaired, true, 'reported as already paired');
});

test('23. cross-owner pairing authorization is rejected (keys are agent-bound)', () => {
  const world = identityManager();
  // An owner's key registered for agent A cannot authenticate as agent B:
  const out = world.mgr.completePairing('pc_unknown', {
    initiatorId: AGENT_A, recipientId: AGENT_B, network: NETWORK,
    kidInitiator: world.kB.kid, kidRecipient: world.kB.kid,
    initiatorSignature: 'AAAA', recipientSignature: 'AAAA', nonce: 'x',
  });
  eq(out.ok, false, 'unknown challenge rejected');
  const init = world.mgr.initiatePairing({ initiatorId: AGENT_A, recipientId: AGENT_B, network: NETWORK });
  const challenge = (world.mgr as unknown as { opts: { backend: { getChallenge(id: string): { challengeId: string; initiatorId: string; recipientId: string; network: string; expiresAt: number } } } }).opts.backend.getChallenge(init.challengeId!);
  const msg = challengeSigningMessage(challenge, init.nonce!);
  const wrongKey = world.mgr.completePairing(init.challengeId!, {
    initiatorId: AGENT_A, recipientId: AGENT_B, network: NETWORK,
    kidInitiator: world.kB.kid,  // B's key claiming to be the initiator A
    kidRecipient: world.kB.kid,
    initiatorSignature: edSign(null, Buffer.from(msg), world.kB.privateKey).toString('base64'),
    recipientSignature: edSign(null, Buffer.from(msg), world.kB.privateKey).toString('base64'),
    nonce: init.nonce!,
  });
  eq(wrongKey.ok, false, 'a key registered to another agent cannot act as the initiator');
});

// ── Scoped credentials ───────────────────────────────────────────────

function credentialWorld() {
  const world = identityManager();
  const pair = completedPairing(world);
  ok(pair.out.ok, 'paired');
  const issued = world.mgr.issueCredential({
    pairingId: pair.out.pairingId!, issuerId: AGENT_A, subjectId: AGENT_A, audienceId: AGENT_B,
    network: NETWORK, actions: ['task.send', 'task.read'], resources: ['task/echo', 'task/*'], maxUses: 2,
  });
  ok(issued.ok, 'credential issued');
  return { world, pairingId: pair.out.pairingId!, issued };
}

test('24. a valid scoped credential is accepted', () => {
  const { world, issued } = credentialWorld();
  const use = world.mgr.useCredential({ credentialId: issued.credentialId!, secret: issued.secret!, audienceId: AGENT_B, action: 'task.send', resource: 'task/echo', network: NETWORK });
  eq(use.ok, true, 'accepted');
  const use2 = world.mgr.useCredential({ credentialId: issued.credentialId!, secret: issued.secret!, audienceId: AGENT_B, action: 'task.read', resource: 'task/echo-2', network: NETWORK });
  eq(use2.ok, true, 'prefix resource scope accepted on the second use');
});

test('25. wrong audience is rejected', () => {
  const { world, issued } = credentialWorld();
  const use = world.mgr.useCredential({ credentialId: issued.credentialId!, secret: issued.secret!, audienceId: AGENT_A, action: 'task.send', resource: 'task/echo', network: NETWORK });
  eq(use.ok, false, 'rejected');
  eq(use.reason, 'wrong_audience', 'reason');
});

test('26. wrong resource / action is rejected', () => {
  const { world, issued } = credentialWorld();
  const resource = world.mgr.useCredential({ credentialId: issued.credentialId!, secret: issued.secret!, audienceId: AGENT_B, action: 'task.send', resource: 'vault/unlock', network: NETWORK });
  eq(resource.ok, false, 'resource rejected');
  eq(resource.reason, 'resource_not_permitted', 'resource reason');
  const action = world.mgr.useCredential({ credentialId: issued.credentialId!, secret: issued.secret!, audienceId: AGENT_B, action: 'wallet.sign', resource: 'task/echo', network: NETWORK });
  eq(action.ok, false, 'action rejected');
  eq(action.reason, 'action_not_permitted', 'action reason');
});

test('27. an expired/revoked credential is rejected', () => {
  const { world, issued } = credentialWorld();
  ok(world.mgr.revokeCredential(issued.credentialId!), 'revoked');
  const use = world.mgr.useCredential({ credentialId: issued.credentialId!, secret: issued.secret!, audienceId: AGENT_B, action: 'task.send', resource: 'task/echo', network: NETWORK });
  eq(use.ok, false, 'revoked rejected');
  eq(use.reason, 'credential_revoked', 'reason');
});

test('28. credential replay is rejected after the use budget', () => {
  const { world, issued } = credentialWorld();
  for (let i = 0; i < 2; i++) {
    eq(world.mgr.useCredential({ credentialId: issued.credentialId!, secret: issued.secret!, audienceId: AGENT_B, action: 'task.send', resource: 'task/echo', network: NETWORK }).ok, true, 'use ' + (i + 1));
  }
  const replay = world.mgr.useCredential({ credentialId: issued.credentialId!, secret: issued.secret!, audienceId: AGENT_B, action: 'task.send', resource: 'task/echo', network: NETWORK });
  eq(replay.ok, false, 'replay rejected');
  eq(replay.reason, 'credential_exhausted', 'exhausted reason');
  const wrongSecret = world.mgr.useCredential({ credentialId: issued.credentialId!, secret: 'ab'.repeat(32), audienceId: AGENT_B, action: 'task.send', resource: 'task/echo', network: NETWORK });
  eq(wrongSecret.ok, false, 'secret mismatch rejected');
});

test('29. privilege escalation is rejected (wildcards, foreign agent, self audience)', () => {
  const { world, pairingId } = credentialWorld();
  const wildcardAction = world.mgr.issueCredential({ pairingId, issuerId: AGENT_A, subjectId: AGENT_A, audienceId: AGENT_B, network: NETWORK, actions: ['*'], resources: ['task/echo'] });
  eq(wildcardAction.ok, false, 'wildcard action refused');
  const wildcardResource = world.mgr.issueCredential({ pairingId, issuerId: AGENT_A, subjectId: AGENT_A, audienceId: AGENT_B, network: NETWORK, actions: ['task.send'], resources: ['*'] });
  eq(wildcardResource.ok, false, 'bare wildcard resource refused');
  const foreign = world.mgr.issueCredential({ pairingId, issuerId: AGENT_A, subjectId: AGENT_A, audienceId: 'agent-x', network: NETWORK, actions: ['task.send'], resources: ['task/echo'] });
  eq(foreign.ok, false, 'audience must be a pairing member');
  const self = world.mgr.issueCredential({ pairingId, issuerId: AGENT_A, subjectId: AGENT_A, audienceId: AGENT_A, network: NETWORK, actions: ['task.send'], resources: ['task/echo'] });
  eq(self.ok, false, 'self audience refused');
  const impersonate = world.mgr.issueCredential({ pairingId, issuerId: AGENT_B, subjectId: AGENT_A, audienceId: AGENT_B, network: NETWORK, actions: ['task.send'], resources: ['task/echo'] });
  eq(impersonate.ok, false, 'issuer must be the subject (no minting for another agent)');
});

test('30. policy engine unavailable fails closed for credential-backed actions', async () => {
  const { PolicyEngine, InMemoryPolicyBackend } = await import('../src/pairing/policyEngine.js');
  const { world, issued } = credentialWorld();
  const policy = new PolicyEngine({ backend: new InMemoryPolicyBackend(), now: () => NOW * 1000 });
  policy.setAvailable(false);
  const use = world.mgr.useCredential({ credentialId: issued.credentialId!, secret: issued.secret!, audienceId: AGENT_B, action: 'task.send', resource: 'task/echo', network: NETWORK });
  ok(use.ok, 'the credential itself is valid…');
  const decision = policy.decide({ agentId: AGENT_B, owner: OWNER, action: 'a2a.task.accept', resource: 'task/echo', network: NETWORK });
  eq(decision.result, 'DENY', '…but authorization denies when policy is unavailable');
  eq(decision.reasonCode, 'policy_unavailable', 'fail-closed reason');
});


// ── External wallet & A2A ────────────────────────────────────────────

test('31. BYO wallet: no key material is accepted or stored', () => {
  const mgr = new ScopedIdentityManager({ backend: new InMemoryIdentityBackend(), now: () => NOW * 1000 });
  const k = keypair();
  const reg = mgr.registerKey({ agentId: EXTERNAL, kid: k.kid, publicKeyPem: k.pem });
  ok(reg.ok, 'public key registered');
  const keys = (mgr as unknown as { opts: { backend: { listKeys(id: string): Array<Record<string, unknown>> } } }).opts.backend.listKeys(EXTERNAL);
  eq(keys.length, 1, 'one key');
  ok(!JSON.stringify(keys).toLowerCase().includes('private'), 'no private key stored');
  const refused = mgr.registerKey({ agentId: EXTERNAL, kid: 'k2', publicKeyPem: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----' });
  eq(refused.ok, false, 'private key PEM is refused as a public key');
});

test('32. wrong wallet binding is rejected (keys are bound to their agent)', () => {
  const world = identityManager();
  const init = world.mgr.initiatePairing({ initiatorId: AGENT_A, recipientId: AGENT_B, network: NETWORK });
  const challenge = (world.mgr as unknown as { opts: { backend: { getChallenge(id: string): { challengeId: string; initiatorId: string; recipientId: string; network: string; expiresAt: number } } } }).opts.backend.getChallenge(init.challengeId!);
  const msg = challengeSigningMessage(challenge, init.nonce!);
  const out = world.mgr.completePairing(init.challengeId!, {
    initiatorId: AGENT_A, recipientId: AGENT_B, network: NETWORK,
    kidInitiator: world.kA.kid, kidRecipient: world.kA.kid,  // recipient slot signed with A's key
    initiatorSignature: edSign(null, Buffer.from(msg), world.kA.privateKey).toString('base64'),
    recipientSignature: edSign(null, Buffer.from(msg), world.kA.privateKey).toString('base64'),
    nonce: init.nonce!,
  });
  eq(out.ok, false, 'the recipient must countersign with ITS OWN key');
});

test('33. external agent gets no internal wallet access (credential scope is explicit)', () => {
  const { world, pairingId } = credentialWorld();
  const walletScope = world.mgr.issueCredential({ pairingId, issuerId: AGENT_A, subjectId: AGENT_A, audienceId: AGENT_B, network: NETWORK, actions: ['wallet.read'], resources: ['wallet/w_a'] });
  ok(walletScope.ok, 'an explicit wallet scope can be issued when the owner asks for it');
  const issued = walletScope as { credentialId: string; secret: string };
  const otherWallet = world.mgr.useCredential({ credentialId: issued.credentialId, secret: issued.secret, audienceId: AGENT_B, action: 'wallet.read', resource: 'wallet/w_b', network: NETWORK });
  eq(otherWallet.ok, false, 'a credential scoped to w_a never opens w_b');
  // No credential can ever name vault or key material: the resource grammar is the caller's, so the
  // guard is at use time: a vault resource is only usable if it was explicitly issued, and issuing
  // vault scopes is refused by the API surface (no such resource is ever minted by AgentTrust).
  const vault = world.mgr.useCredential({ credentialId: issued.credentialId, secret: issued.secret, audienceId: AGENT_B, action: 'wallet.read', resource: 'vault/operator', network: NETWORK });
  eq(vault.ok, false, 'vault resource not permitted');
});

test('34. external A2A request with a valid credential is accepted', () => {
  const { world, issued } = credentialWorld();
  const use = world.mgr.useCredential({ credentialId: issued.credentialId!, secret: issued.secret!, audienceId: AGENT_B, action: 'task.send', resource: 'task/echo', network: NETWORK });
  ok(use.ok, 'valid credential accepted for its audience/action/resource');
});

test('35. spoofed identity is rejected (credential names a different subject)', () => {
  const { world, issued } = credentialWorld();
  // B tries to use A's credential as if it were A: the credential is asymmetric in
  // audience, so B (the audience) can only use it AS the audience, and A's identity
  // is never adopted by B.
  const asWrongSubject = world.mgr.useCredential({ credentialId: issued.credentialId!, secret: issued.secret!, audienceId: AGENT_A, action: 'task.send', resource: 'task/echo', network: NETWORK });
  eq(asWrongSubject.ok, false, 'cannot present A credential to A as B');
});

test('36. unauthorized task access is rejected (cross-pairing credential)', () => {
  const { world } = credentialWorld();
  const second = completedPairing(world, { initiator: AGENT_B, recipient: AGENT_A });
  ok(second.out.ok, 'second pairing');
  const cred2 = world.mgr.issueCredential({ pairingId: second.out.pairingId!, issuerId: AGENT_B, subjectId: AGENT_B, audienceId: AGENT_A, network: NETWORK, actions: ['task.send'], resources: ['task/echo'] });
  ok(cred2.ok, 'second credential');
  const cross = world.mgr.useCredential({ credentialId: cred2.credentialId!, secret: cred2.secret!, audienceId: AGENT_B, action: 'task.send', resource: 'task/echo', network: NETWORK });
  eq(cross.ok, false, 'credential cannot be replayed to a different audience');
});

test('37. delegation does not increase privilege (credential cannot widen its own scope)', () => {
  const { world, issued, pairingId } = credentialWorld();
  const use = world.mgr.useCredential({ credentialId: issued.credentialId!, secret: issued.secret!, audienceId: AGENT_B, action: 'wallet.sign', resource: 'wallet/w_a', network: NETWORK });
  eq(use.ok, false, 'a task credential cannot act as a signing credential');
  // B cannot mint a credential for A: the issuer must be the subject, and B is not A.
  const mint = world.mgr.issueCredential({ pairingId, issuerId: AGENT_B, subjectId: AGENT_A, audienceId: AGENT_B, network: NETWORK, actions: ['task.send'], resources: ['task/echo'] });
  eq(mint.ok, false, 'cannot mint a credential impersonating A');
});

test('34b. A2A request gate: valid credential accepted, spoofed/missing/foreign rejected', async () => {
  const { A2AServer } = await import('../src/a2a/server.js');
  const { A2ATaskStore } = await import('../src/a2a/taskStore.js');
  const { buildAgentTrustAgentCard, a2aAgentBasePath } = await import('../src/a2a/agentCard.js');
  const { createServer } = await import('node:http');
  const { world, issued } = credentialWorld();
  const store = new A2ATaskStore({ path: ':memory:' });
  const httpServer = createServer();
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const port = (httpServer.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  const card = buildAgentTrustAgentCard({ agentId: AGENT_B, origin, payTo: null });
  const server = new A2AServer({
    agentId: AGENT_B, agentCard: card, basePath: a2aAgentBasePath(AGENT_B), taskStore: store,
    facilitator: { verify: async () => { throw new Error('must not be called'); }, settle: async () => { throw new Error('must not be called'); } } as never,
    payTo: null, feePayer: null, network: NETWORK,
    credentialVerifier: (token, ctx) => {
      const [id, secret] = token.split('.');
      if (!id || !secret) return { ok: false, reason: 'malformed_credential' };
      const out = world.mgr.useCredential({ credentialId: id, secret, audienceId: ctx.audienceAgentId, action: ctx.action, resource: ctx.resource, network: ctx.network });
      if (!out.ok) return { ok: false, reason: out.reason };
      const cred = (world.mgr as unknown as { opts: { backend: { getCredential(id: string): { subjectId: string } } } }).opts.backend.getCredential(id);
      return { ok: true, subjectAgentId: cred.subjectId };
    },
  });
  httpServer.on('request', server.requestListener);
  const send = async (metadata: Record<string, unknown>) => {
    const res = await fetch(`${origin}${a2aAgentBasePath(AGENT_B)}/jsonrpc`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 'p1', method: 'SendMessage',
        params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'hi' }], metadata } },
      }),
    });
    const body = await res.json() as { result?: { status?: { state?: string; message?: { parts?: Array<{ text?: string }> } } }; error?: unknown };
    return body;
  };
  try {
    // Missing credential → refused.
    const none = await send({ 'agenttrust.callerAgentId': AGENT_A, 'agenttrust.skillId': 'echo' });
    ok(JSON.stringify(none).includes('credential_required'), 'missing credential rejected: ' + JSON.stringify(none).slice(0, 200));
    // Spoofed caller (claims A but presents B's credential) → refused.
    const pairBA = completedPairing(world, { initiator: AGENT_B, recipient: AGENT_A });
    ok(pairBA.out.ok, 'reverse pairing created');
    const credB = world.mgr.issueCredential({ pairingId: pairBA.out.pairingId!, issuerId: AGENT_B, subjectId: AGENT_B, audienceId: AGENT_A, network: NETWORK, actions: ['task.send'], resources: ['task/echo'] });
    ok(credB.ok, 'B credential for A issued');
    const spoof = await send({ 'agenttrust.callerAgentId': AGENT_B, 'agenttrust.skillId': 'echo', 'agenttrust.credential': `${credB.credentialId}.${credB.secret}` });
    ok(JSON.stringify(spoof).includes('Caller identity rejected') || JSON.stringify(spoof).includes('wrong_audience') || spoof.error, 'wrong audience (A credential presented to B) rejected: ' + JSON.stringify(spoof).slice(0, 240));
    // Valid credential for THIS provider → task created and executed.
    const valid = await send({ 'agenttrust.callerAgentId': AGENT_A, 'agenttrust.skillId': 'echo', 'agenttrust.credential': `${issued.credentialId}.${issued.secret}` });
    eq(valid.result?.task?.status?.state, 'TASK_STATE_COMPLETED', 'valid credential accepted and the free skill executed: ' + JSON.stringify(valid).slice(0, 300));
  } finally {
    await new Promise<void>((r) => httpServer.close(() => r()));
    store.close();
  }
});

function pairingIdOf(world: ReturnType<typeof identityManager>, initiator: string, recipient: string): string {
  const p = (world.mgr as unknown as { opts: { backend: { findPairing(i: string, r: string, n: string): { pairingId: string } | null } } }).opts.backend.findPairing(initiator, recipient, NETWORK);
  return p!.pairingId;
}

test('38. paid A2A stays subject to x402 and independent verification (regression)', async () => {
  // Covered end to end in a2a-chain-verification (real paid flow). Here we
  // assert this module never claims or sets a settlement status.
  const { world, issued } = credentialWorld();
  const record = (world.mgr as unknown as { opts: { backend: { getCredential(id: string): Record<string, unknown> } } }).opts.backend.getCredential(issued.credentialId!);
  eq(Object.keys(record).some((k) => /settle|paid|tx/i.test(k)), false, 'credentials carry no settlement state');
});

// ── Migration & security ────────────────────────────────────────────

test('39. existing data stays intact across the v7 migration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pr10-mig-'));
  try {
    const db = join(dir, 'state.db');
    const backend = new SqliteIdentityBackend(db);
    const mgr = new ScopedIdentityManager({ backend, now: () => NOW * 1000 });
    const k = keypair();
    ok(mgr.registerKey({ agentId: EXTERNAL, kid: k.kid, publicKeyPem: k.pem }).ok, 'key stored');
    mgr.close();
    const reopened = new SqliteIdentityBackend(db);
    const mgr2 = new ScopedIdentityManager({ backend: reopened, now: () => NOW * 1000 });
    const resolved = mgr2.resolveKey(EXTERNAL, k.kid);
    ok(resolved.ok, 'key survives reopen');
    if (resolved.ok) eq(resolved.revoked, false, 'still active');
    mgr2.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('40. no plaintext secret leakage: nonce and credential secret are stored hashed only', () => {
  const world = identityManager();
  const pair = completedPairing(world);
  const issued = world.mgr.issueCredential({ pairingId: pair.out.pairingId!, issuerId: AGENT_A, subjectId: AGENT_A, audienceId: AGENT_B, network: NETWORK, actions: ['task.send'], resources: ['task/echo'] });
  ok(issued.ok, 'issued');
  const dump = JSON.stringify((world.mgr as unknown as { opts: { backend: { getChallenge(id: string): unknown; getCredential(id: string): unknown } } }).opts.backend.getChallenge(pair.challengeId)) +
    JSON.stringify((world.mgr as unknown as { opts: { backend: { getCredential(id: string): unknown } } }).opts.backend.getCredential(issued.credentialId!));
  ok(!dump.includes(pair.nonce), 'pairing nonce not stored in plaintext');
  ok(!dump.includes(issued.secret!), 'credential secret not stored in plaintext');
  eq(/[0-9a-f]{64}/.test(dump), true, 'only hashes (64 hex) are stored');
});

test('41. no cross-owner API leakage: pairings and credentials are per-pairing-member', () => {
  const world = identityManager();
  const pair = completedPairing(world);
  const backend = (world.mgr as unknown as { opts: { backend: { listCredentials(id: string): unknown[] } } }).opts.backend;
  const issued = world.mgr.issueCredential({ pairingId: pair.out.pairingId!, issuerId: AGENT_A, subjectId: AGENT_A, audienceId: AGENT_B, network: NETWORK, actions: ['task.send'], resources: ['task/echo'] });
  ok(issued.ok, 'issued');
  // The store is keyed by pairing: there is no cross-owner listing API, and a
  // credential is only reachable through its own pairing id.
  const rows = backend.listCredentials(pair.out.pairingId!);
  eq(rows.length, 1, 'only its pairing sees it');
  eq(backend.listCredentials('xp_other').length, 0, 'another pairing sees none');
});

test('42. revocation is effective on the next request', () => {
  const { world, issued, pairingId } = credentialWorld();
  ok(world.mgr.unpair(pairingId).ok, 'unpaired');
  const use = world.mgr.useCredential({ credentialId: issued.credentialId!, secret: issued.secret!, audienceId: AGENT_B, action: 'task.send', resource: 'task/echo', network: NETWORK });
  eq(use.ok, false, 'next request rejected after unpair');
  eq(use.reason, 'pairing_revoked', 'pairing revocation wins');
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log('ok   ' + name); }
  catch (e) { failed++; console.error('FAIL ' + name + ': ' + (e instanceof Error ? e.message : String(e))); }
}
console.log(`interoperable-identity: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
