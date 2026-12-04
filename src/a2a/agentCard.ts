/**
 * AgentTrust A2A AgentCard (v1.0) — construction + validation.
 *
 * Identity model (A2A v1.0 §4.4.1, §8.4): the card carries NO DID, public
 * key, wallet address, or agent-ID field. Identity is established by:
 *   1. the AgentTrust record — the agent wallet row (`agent_wallets`: the
 *      wallet id, the on-chain account address, the signing public key,
 *      the deployment/recovery status) looked up by agent id, plus the
 *      CIS-8004 token 1004 record for the reference agent;
 *   2. the card's `provider` (organization + url) and the endpoint URL in
 *      `supportedInterfaces[0].url` (per-agent sub-path routing);
 *   3. the transport (TLS in production; loopback in tests).
 * The card carries NO JWS `signatures[]` in this integration — signature
 * verification is a SHOULD in the spec, and card signing is a documented
 * future hardening step, not a silent claim. Clients must not treat the
 * unsigned card as cryptographically authenticated; they corroborate it
 * with the AgentTrust record via `discoverAgent` (see discovery.ts).
 *
 * Discovery URL: the card is served at a PER-AGENT base URL that does NOT
 * clobber the CIS-8004 card. The CIS-8004 card lives at the root
 * `GET /.well-known/agent-card.json` (served by the x402 resource server,
 * `AGENT_CARD_PATH`). The A2A card lives at
 * `GET /a2a/agents/<agentId>/.well-known/agent-card.json`, and the
 * JSON-RPC endpoint advertised in `supportedInterfaces[0].url` is
 * `POST /a2a/agents/<agentId>/jsonrpc`. The SDK-style discovery
 * (`createFromUrl`) fetches `{base}/.well-known/agent-card.json` where
 * `base` is the per-agent base URL, e.g. `http://127.0.0.1:4020/a2a/agents/1004`.
 */

import type { AgentCard, AgentSkill } from './types.js';
import { A2A_VERSION } from './types.js';
import { A2A_X402_EXTENSION_URI } from './x402Extension.js';
import { A2A_SKILLS, isPaidSkill } from './skills.js';

/** Per-agent A2A base path (under the server root). */
export function a2aAgentBasePath(agentId: string): string {
  return `/a2a/agents/${agentId}`;
}

/** Exact discovery URL for the card, given the server origin + agent id. */
export function a2aAgentCardUrl(origin: string, agentId: string): string {
  return `${origin.replace(/\/+$/, '')}${a2aAgentBasePath(agentId)}/.well-known/agent-card.json`;
}

/** Exact JSON-RPC endpoint URL, given the server origin + agent id. */
export function a2aAgentJsonRpcUrl(origin: string, agentId: string): string {
  return `${origin.replace(/\/+$/, '')}${a2aAgentBasePath(agentId)}/jsonrpc`;
}

export interface BuildAgentTrustAgentCardOptions {
  /** Agent id, e.g. "1004". Also the routing key in the base path. */
  agentId: string;
  /** Server origin, e.g. "http://127.0.0.1:4020" (no trailing slash). */
  origin: string;
  /** On-chain account that receives paid-skill payments. Null = no paid skills. */
  payTo: string | null;
  /** Agent version string (the AGENT version, not the protocol version). */
  version?: string;
  /** Provider organization shown on the card. */
  providerOrganization?: string;
  /** Provider URL shown on the card. */
  providerUrl?: string;
}

/**
 * Build the v1.0 AgentCard for an AgentTrust agent. The paid skill is
 * included ONLY when `payTo` is a real on-chain account — a paid skill with
 * nowhere to pay is never advertised. The a2a-x402 extension is declared
 * with `required: true` (the extension spec's recommendation) whenever a
 * paid skill is present; with only free skills the extension is still
 * declared (required: true) so a client that understands x402 can use the
 * paid skill the moment one is enabled — the extension declaration does
 * not force payment for free skills.
 */
export function buildAgentTrustAgentCard(opts: BuildAgentTrustAgentCardOptions): AgentCard {
  const agentId = opts.agentId;
  const origin = opts.origin.replace(/\/+$/, '');
  const jsonRpcUrl = a2aAgentJsonRpcUrl(origin, agentId);
  // A paid skill is advertised only when there is somewhere to pay
  // (see the filter below); the description must say the same thing
  // the skill list says, not promise paid skills that are not there.
  const advertisedSkillDefs = A2A_SKILLS.filter((s) => opts.payTo !== null || !isPaidSkill(s));
  const hasPaidSkill = advertisedSkillDefs.some(isPaidSkill);
  const skills: AgentSkill[] = advertisedSkillDefs.map((s) => ({
    id: s.id,
    name: s.name,
    description: s.description,
    tags: [...s.tags],
  }));
  return {
    name: `AgentTrust Agent #${agentId}`,
    description: hasPaidSkill
      ? 'AgentTrust autonomous agent on Concordium Testnet: executes text skills over A2A v1.0; paid skills settle via x402 (exact scheme, CCD) from the calling agent\'s dedicated wallet.'
      : 'AgentTrust autonomous agent on Concordium Testnet: executes free text skills over A2A v1.0; no paid skill is registered at the moment.',
    supportedInterfaces: [
      { url: jsonRpcUrl, protocolBinding: 'JSONRPC', protocolVersion: A2A_VERSION },
    ],
    provider: {
      organization: opts.providerOrganization ?? 'AgentTrust',
      url: opts.providerUrl ?? 'https://api.sabokun.my.id/agenttrust',
    },
    version: opts.version ?? '1.0.0',
    capabilities: {
      streaming: true,
      pushNotifications: false,
      extendedAgentCard: false,
      extensions: [
        {
          uri: A2A_X402_EXTENSION_URI,
          description: 'Supports payments using the x402 protocol for on-chain settlement.',
          required: true,
        },
      ],
    },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain', 'application/json'],
    skills,
  };
}

/**
 * Validate an AgentCard against the v1.0 required fields. Returns the list
 * of problems (empty = valid). Used by the client before trusting a card
 * and by the server at startup before serving its own card.
 */
export function validateAgentCard(card: unknown): string[] {
  const problems: string[] = [];
  if (!card || typeof card !== 'object' || Array.isArray(card)) return ['card is not an object'];
  const c = card as Record<string, unknown>;
  if (typeof c['name'] !== 'string' || c['name'].length === 0) problems.push('name is missing or empty');
  if (typeof c['description'] !== 'string' || c['description'].length === 0) problems.push('description is missing or empty');
  if (typeof c['version'] !== 'string' || c['version'].length === 0) problems.push('version is missing or empty');
  const ifaces = c['supportedInterfaces'];
  if (!Array.isArray(ifaces) || ifaces.length === 0) {
    problems.push('supportedInterfaces is missing or empty');
  } else {
    const first = ifaces[0] as Record<string, unknown>;
    if (typeof first['url'] !== 'string' || first['url'].length === 0) problems.push('supportedInterfaces[0].url is missing or empty');
    if (typeof first['protocolBinding'] !== 'string' || first['protocolBinding'].length === 0) problems.push('supportedInterfaces[0].protocolBinding is missing or empty');
    if (typeof first['protocolVersion'] !== 'string' || first['protocolVersion'].length === 0) problems.push('supportedInterfaces[0].protocolVersion is missing or empty');
    if ('url' in c) problems.push('top-level url is present (removed in v1.0 — use supportedInterfaces[0].url)');
  }
  const caps = c['capabilities'];
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) {
    problems.push('capabilities is missing or not an object');
  }
  if (!Array.isArray(c['defaultInputModes']) || c['defaultInputModes'].length === 0) problems.push('defaultInputModes is missing or empty');
  if (!Array.isArray(c['defaultOutputModes']) || c['defaultOutputModes'].length === 0) problems.push('defaultOutputModes is missing or empty');
  const skills = c['skills'];
  if (!Array.isArray(skills) || skills.length === 0) {
    problems.push('skills is missing or empty');
  } else {
    skills.forEach((s, i) => {
      if (!s || typeof s !== 'object') {
        problems.push(`skills[${i}] is not an object`);
        return;
      }
      const sk = s as Record<string, unknown>;
      if (typeof sk['id'] !== 'string' || sk['id'].length === 0) problems.push(`skills[${i}].id is missing or empty`);
      if (typeof sk['name'] !== 'string' || sk['name'].length === 0) problems.push(`skills[${i}].name is missing or empty`);
      if (typeof sk['description'] !== 'string' || sk['description'].length === 0) problems.push(`skills[${i}].description is missing or empty`);
      if (!Array.isArray(sk['tags'])) problems.push(`skills[${i}].tags is missing or not an array`);
    });
  }
  return problems;
}

/** Does the card declare the a2a-x402 extension (and is it required)? */
export function cardX402Extension(card: AgentCard): { declared: boolean; required: boolean; uri: string | null } {
  const ext = (card.capabilities.extensions ?? []).find((e) => e.uri === A2A_X402_EXTENSION_URI);
  if (!ext) return { declared: false, required: false, uri: null };
  return { declared: true, required: ext.required === true, uri: ext.uri };
}
