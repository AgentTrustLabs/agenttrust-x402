/**
 * Agent signing service child process.
 *
 * A real separate OS process that owns the Unix socket and holds the agent
 * wallets' Ed25519 keys in a `FileWalletKeyStore` (0o700 directory, 0o600
 * key files). The pairing server never holds key material — it talks to
 * this process through `AgentSigningServiceClient` (see
 * `src/pairing/agentSigningService.ts`).
 *
 * Peer UID is enforced via SO_PEERCRED (`scripts/authz-peercred`): only the
 * configured UID may connect. Sign requests additionally require a
 * single-use HMAC authorization minted by the pairing server.
 *
 * The authorization secret is NOT key material (it is the HMAC key for
 * authorizations), but it must still be protected: supply it via the
 * process environment, never in the repository, never on a command line.
 *
 * Usage: npx tsx scripts/agent-signing-service.mts <socket-path> <network> <allowed-uid> <key-root>
 * Env:   AGENT_SIGNING_SECRET=<64+ hex chars>  (required)
 *
 * The key root is created 0o700 by the store when missing. Back up the
 * whole key root with permissions preserved (`cp -a`); never print, log,
 * or paste a key file's contents.
 */

import { createAgentSigningService } from '../src/pairing/agentSigningService.js';
import { FileWalletKeyStore } from '../src/pairing/walletSigner.js';
import { chmodSync } from 'node:fs';

const [socketPath, network, allowedUidRaw, keyRoot] = process.argv.slice(2);
if (!socketPath || !network || !allowedUidRaw || !keyRoot) {
  console.error('usage: agent-signing-service.mts <socket-path> <network> <allowed-uid> <key-root>');
  process.exit(2);
}
const allowedUid = Number(allowedUidRaw);
if (!Number.isInteger(allowedUid) || allowedUid <= 0) {
  console.error('refusing to start: allowed-uid must be a positive integer');
  process.exit(2);
}

const secret = process.env['AGENT_SIGNING_SECRET'];
if (!secret || !/^[0-9a-fA-F]{64,}$/.test(secret)) {
  console.error('refusing to start: AGENT_SIGNING_SECRET (64+ hex chars) is required');
  process.exit(2);
}

const keyStore = new FileWalletKeyStore(keyRoot);
const svc = createAgentSigningService({
  keyStore,
  network,
  allowedUid,
  authorizationSecret: secret,
});

await svc.listen(socketPath);
try {
  chmodSync(socketPath, 0o660);
} catch {
  /* non-fatal */
}
console.log(`agent signing service listening pid=${process.pid} uid=${process.getuid?.() ?? '?'} socket=${socketPath} keys=${keyRoot}`);

const shutdown = async () => {
  try {
    await svc.close();
  } finally {
    process.exit(0);
  }
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// Healthy until killed.
await new Promise(() => {});
