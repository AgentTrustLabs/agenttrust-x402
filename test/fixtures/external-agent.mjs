/**
 * Independent external agent fixture (interop harness).
 *
 * This file deliberately imports NOTHING from the AgentTrust codebase. It is
 * a second, independent implementation of the documented wire formats:
 *   - a signed Agent Card (JWS JSON Serialization, EdDSA) served over HTTP,
 *   - challenge signing for the pairing handshake,
 *   - its own canonical-JSON implementation.
 * If AgentTrust can verify this agent, the formats interoperate; a shared
 * bug in a common library cannot hide here.
 *
 * Usage: node external-agent.mjs [port]
 * Endpoints:
 *   GET  /health          -> { kid, publicKeyPem, agentId }
 *   GET  /card            -> the signed Agent Card (application/json)
 *   POST /sign-challenge  -> { kid, signature } for { message }
 * The private key is generated at startup and never leaves this process.
 */
import { createServer } from 'node:http';
import { generateKeyPairSync, sign as edSign, createHash } from 'node:crypto';

const agentId = process.env.EXT_AGENT_ID ?? 'ext-agent-1';
const network = process.env.EXT_NETWORK ?? 'ccd:4221332d34e1694168c2a0c0b3fd0f27';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const kid = 'ed25519:' + createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16);

// Independent canonical JSON (sorted keys) — written from the format spec,
// not shared with the implementation under test.
function canon(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (typeof v === 'object') {
    const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}
const b64url = (s) => Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function buildCard(port) {
  const base = {
    name: 'Independent External Agent',
    description: 'A second implementation used only for interoperability checks.',
    version: '1.0.0',
    supportedInterfaces: [{ url: `http://127.0.0.1:${port}/a2a/agents/${agentId}`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [{ id: 'echo', name: 'Echo', description: 'Echoes text', tags: ['text'] }],
  };
  const cardHash = createHash('sha256').update(canon(base)).digest('hex');
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'EdDSA', kid, typ: 'JOSE', cty: 'agenttrust-card+json' };
  const payload = { agentId, network, cardHash, iat: now, exp: now + 3600 };
  const protectedB64 = b64url(canon(header));
  const payloadB64 = b64url(canon(payload));
  const signature = b64url(edSign(null, Buffer.from(`${protectedB64}.${payloadB64}`), privateKey));
  return { ...base, signatures: [{ protected: protectedB64, payload: payloadB64, signature }] };
}

const port = Number(process.argv[2] ?? 0);
const server = createServer((req, res) => {
  const send = (status, body, type = 'application/json') => {
    res.writeHead(status, { 'content-type': type });
    res.end(body);
  };
  if (req.method === 'GET' && req.url === '/health') {
    return send(200, JSON.stringify({ kid, publicKeyPem: pem, agentId }));
  }
  if (req.method === 'GET' && req.url === '/card') {
    return send(200, JSON.stringify(buildCard(port || server.address().port)));
  }
  if (req.method === 'POST' && req.url === '/sign-challenge') {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      try {
        const { message } = JSON.parse(data);
        if (typeof message !== 'string' || message === '') return send(400, JSON.stringify({ error: 'message_required' }));
        const signature = edSign(null, Buffer.from(message), privateKey).toString('base64');
        return send(200, JSON.stringify({ kid, signature }));
      } catch {
        return send(400, JSON.stringify({ error: 'bad_json' }));
      }
    });
    return;
  }
  return send(404, JSON.stringify({ error: 'not_found' }));
});

server.listen(port, '127.0.0.1', () => {
  console.log(`READY ${server.address().port} ${kid}`);
});
