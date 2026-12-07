/**
 * Wallet lifecycle status: pure evaluation of the six creation stages.
 *
 * Fixture data only — no chain, no vault, no store, no network.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/wallet-lifecycle-status.test.mts
 */

import { eq, ok, notOk } from './helpers.mjs';
import {
  evaluateWalletLifecycle,
  type WalletLifecycleInput,
} from '../src/pairing/walletLifecycleStatus.js';

const PUBKEY = '1f330fc2d3858b82274015342eb59584c71350ba4d479cb5c015da6f2a39995d';

function base(overrides: Partial<WalletLifecycleInput> = {}): WalletLifecycleInput {
  return {
    signingPublicKeyHex: PUBKEY,
    accountAddress: '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E',
    status: 'active',
    fundingStatus: 'funded',
    deploymentStatus: 'step2_deployed',
    recoveryCredentialStatus: 'verified',
    provisioningState: 'confirmed',
    balanceMicroCcd: '18119091738',
    vaultKeyPresent: true,
    ...overrides,
  };
}

function stageMet(input: WalletLifecycleInput, id: string): boolean {
  const found = evaluateWalletLifecycle(input).stages.find((s) => s.id === id);
  return found?.met ?? false;
}

eq(evaluateWalletLifecycle(base()).ready, true, 'fully provisioned wallet is ready');
eq(evaluateWalletLifecycle(base()).firstUnmet, null, 'fully provisioned wallet has no unmet stage');
eq(
  evaluateWalletLifecycle(base()).stages.filter((s) => s.met).length,
  6,
  'fully provisioned wallet meets all six stages',
);

const fresh = evaluateWalletLifecycle(base({
  accountAddress: null,
  status: 'provisioned',
  fundingStatus: 'unfunded',
  deploymentStatus: 'not_deployed',
  recoveryCredentialStatus: 'not_installed',
  provisioningState: 'not_started',
  balanceMicroCcd: null,
  vaultKeyPresent: false,
}));
eq(stageMet(base({ vaultKeyPresent: false }), 'KEYPAIR_CREATED'), true, 'keypair stage needs only the record public key');
eq(fresh.firstUnmet, 'VAULT_STORED', 'fresh wallet stops at the vault stage');
ok(fresh.stages.find((s) => s.id === 'KEYPAIR_CREATED')?.met, 'fresh wallet has its keypair');
notOk(fresh.stages.find((s) => s.id === 'ACCOUNT_PROVISIONED')?.met, 'fresh wallet has no account yet');
notOk(fresh.ready, 'fresh wallet is not ready');

const deployedUnfunded = base({
  provisioningState: 'confirmed',
  balanceMicroCcd: '0',
  fundingStatus: 'unfunded',
});
ok(stageMet(deployedUnfunded, 'ON_CHAIN'), 'confirmed provisioning counts as on chain');
notOk(stageMet(deployedUnfunded, 'FUNDED'), 'live zero balance beats the record funding status');
notOk(evaluateWalletLifecycle(deployedUnfunded).ready, 'unfunded wallet is not ready');
eq(evaluateWalletLifecycle(deployedUnfunded).firstUnmet, 'FUNDED', 'unfunded wallet stops at the funding stage');

const recordFunded = base({ balanceMicroCcd: null, fundingStatus: 'funded' });
ok(stageMet(recordFunded, 'FUNDED'), 'record funding status is used when no live balance is supplied');
const recordUnfunded = base({ balanceMicroCcd: null, fundingStatus: 'unfunded' });
notOk(stageMet(recordUnfunded, 'FUNDED'), 'record unfunded status is not funded');

const step1 = base({ deploymentStatus: 'step1_deployed', provisioningState: 'prepared' });
ok(stageMet(step1, 'ON_CHAIN'), 'step1 deployment status counts as on chain even before recovery');

const revoked = base({ status: 'revoked' });
ok(stageMet(revoked, 'ON_CHAIN'), 'revoked wallet keeps its on-chain stage');
ok(stageMet(revoked, 'FUNDED'), 'revoked wallet keeps its funding stage');
notOk(stageMet(revoked, 'TRANSACTION_READY'), 'revoked wallet is never transaction-ready');
eq(evaluateWalletLifecycle(revoked).firstUnmet, 'TRANSACTION_READY', 'revoked wallet stops at the ready stage');

const noKey = base({ signingPublicKeyHex: null, vaultKeyPresent: false });
notOk(stageMet(noKey, 'KEYPAIR_CREATED'), 'record without a public key has no keypair stage');
eq(evaluateWalletLifecycle(noKey).firstUnmet, 'KEYPAIR_CREATED', 'missing keypair is the first unmet stage');

const badKey = base({ signingPublicKeyHex: 'not-a-key' });
notOk(stageMet(badKey, 'KEYPAIR_CREATED'), 'malformed public key does not count as a keypair');

const noRecovery = base({ recoveryCredentialStatus: 'not_installed' });
notOk(stageMet(noRecovery, 'TRANSACTION_READY'), 'wallet without a verified recovery credential is not ready');

console.log('wallet-lifecycle-status: all checks passed');
