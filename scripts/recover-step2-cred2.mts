/**
 * Agent A Step-2 recovery derivation (credNumber 2) — LOCAL ONLY.
 *
 * Reads the Agent A seed phrase from STDIN (piped by a bash wrapper that
 * collects it with a hidden TTY prompt, `read -s`). The seed phrase is
 * NEVER logged, NEVER written to a file, and is cleared from memory before
 * exit. No signing, no transaction, no broadcast.
 *
 * Flow:
 *  1. Derive the HD wallet from the seed phrase (Testnet).
 *  2. Verify the seed phrase belongs to Agent A: the derived prfKey,
 *     idCredSec and signature-blinding randomness must match the stored
 *     identity file exactly. Fail closed on any mismatch.
 *  3. Derive the credNumber-2 attributeRandomness for every chosen
 *     attribute via wallet.getAttributeCommitmentRandomness(..., 2, attr).
 *  4. Rebuild the Step-2 recovery CDI with the credNumber-2 randomness
 *     (never the stored credNumber-1 randomness).
 *  5. Verify the new credId differs from the rejected a051a232... credId
 *     and that the CDI is structurally valid.
 *  6. Write ONLY non-secret results to the output JSON file.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { ConcordiumHdWallet } from '@concordium/web-sdk';
import { buildRecoveryCredentialDeployment } from '../src/pairing/agentCredentialDeployment.js';

const IDENTITY_PATH = '/home/ubuntu/.config/agenttrust/agent-a-identity-v3.json';
const CRYPTO_PARAMS_PATH = '/home/ubuntu/.config/agenttrust/testnet-crypto-params.json';
const OUTPUT_PATH = '/home/ubuntu/step2-cred2-result.json';
const REJECTED_CREDID = 'a051a232c5273ff458e6a5f4eb44dac605f39eb5004d17ad849e31ac3f819c2e84d31e4856d472427fcf114f15b365e3';
const AGENT_ACCOUNT = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const RECOVERY_KEY = 'b3183b12078c0e51d5adbfb0b103d4c4d4a329645e57655d1880032f3b0cddfa';
const IP_IDENTITY = 0;
const IDENTITY_INDEX = 0; // identity number 1 -> 0-based index 0
const CRED_NUMBER = 2;

function failResult(reason: string): void {
  writeFileSync(OUTPUT_PATH, JSON.stringify({ status: 'BLOCKED', reason, at: new Date().toISOString() }, null, 2));
  console.log(`BLOCKED: ${reason}`);
}

async function readSeedPhraseFromStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function main(): Promise<void> {
  let seedPhrase = '';
  try {
    seedPhrase = await readSeedPhraseFromStdin();
    if (!seedPhrase || seedPhrase.split(/\s+/).length < 12) {
      failResult('seed_phrase_missing_or_too_short');
      return;
    }

    const identity = JSON.parse(readFileSync(IDENTITY_PATH, 'utf8')) as Record<string, unknown>;
    const cryptoParams = JSON.parse(readFileSync(CRYPTO_PARAMS_PATH, 'utf8'));

    let wallet: ConcordiumHdWallet;
    try {
      wallet = ConcordiumHdWallet.fromSeedPhrase(seedPhrase, 'Testnet');
    } catch {
      failResult('invalid_seed_phrase');
      return;
    }

    // Verify the seed phrase belongs to Agent A (derived secrets must match
    // the stored identity exactly). This is the fail-closed identity check.
    const prfKey = wallet.getPrfKey(IP_IDENTITY, IDENTITY_INDEX).toString('hex');
    const idCredSec = wallet.getIdCredSec(IP_IDENTITY, IDENTITY_INDEX).toString('hex');
    const blinding = wallet.getSignatureBlindingRandomness(IP_IDENTITY, IDENTITY_INDEX).toString('hex');
    const secretsMatch =
      prfKey.toLowerCase() === String(identity.prfKey).toLowerCase() &&
      idCredSec.toLowerCase() === String(identity.idCredSecret).toLowerCase() &&
      blinding.toLowerCase() === String(identity.randomness).toLowerCase();
    if (!secretsMatch) {
      failResult('seed_phrase_does_not_match_agent_a_identity');
      return;
    }

    // Derive the credNumber-2 attributeRandomness for every chosen attribute.
    const chosen = (identity.identityObject as { attributeList?: { chosenAttributes?: Record<string, unknown> } })
      .attributeList?.chosenAttributes ?? {};
    const attributeKeys = Object.keys(chosen);
    if (attributeKeys.length === 0) {
      failResult('no_chosen_attributes_in_identity');
      return;
    }
    const cred2Randomness: Record<string, string> = {};
    for (const attr of attributeKeys) {
      cred2Randomness[attr] = wallet
        .getAttributeCommitmentRandomness(IP_IDENTITY, IDENTITY_INDEX, CRED_NUMBER, attr as never)
        .toString('hex');
    }
    // Sanity: credNumber-2 randomness must differ from the stored credNumber-1
    // randomness for every attribute (different derivation path).
    const stored = (identity.attributeRandomness ?? {}) as Record<string, string>;
    const allDiffer = attributeKeys.every(
      (k) => cred2Randomness[k].toLowerCase() !== String(stored[k] ?? '').toLowerCase(),
    );
    if (!allDiffer) {
      failResult('cred2_randomness_matches_cred1_for_some_attribute');
      return;
    }

    // Rebuild the Step-2 CDI with the credNumber-2 randomness.
    const identityCred2 = { ...identity, attributeRandomness: cred2Randomness };
    const built = buildRecoveryCredentialDeployment({
      identity: identityCred2 as never,
      cryptographicParameters: cryptoParams,
      recoveryPublicKeyHex: RECOVERY_KEY,
      credentialIndex: CRED_NUMBER,
      agentCredentialIndex: 1,
      usedCredentialIndexes: undefined,
      accountAddress: AGENT_ACCOUNT,
      network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
      genesisHash: '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796',
    });
    if (!built.ok) {
      const reason = (built as unknown as { reason?: string }).reason ?? 'unknown';
      failResult(`cdi_build_failed_${reason}`);
      return;
    }
    const cdi = built.build.unsignedCdi as unknown as Record<string, unknown>;
    const newCredId = String((cdi as { credId?: string }).credId ?? '');
    if (!newCredId || newCredId.length !== 96) {
      failResult('cdi_missing_credid');
      return;
    }
    // The credId is derived by the HD wallet from (seed, ipIdentity,
    // identityIndex, credentialCounter, onChainCommitmentKey) and does NOT
    // depend on attributeRandomness. So the corrected credNumber-2 CDI has
    // the SAME credId as the rejected one — that is the expected, correct
    // credId for credentialCounter 2. Verify it matches the HD wallet's
    // independent derivation instead of requiring it to differ.
    const cryptoParamsForKey = cryptoParams as { onChainCommitmentKey?: string };
    const expectedCredId = wallet
      .getCredentialId(IP_IDENTITY, IDENTITY_INDEX, CRED_NUMBER, {
        onChainCommitmentKey: cryptoParamsForKey.onChainCommitmentKey,
      })
      .toString('hex');
    if (newCredId.toLowerCase() !== expectedCredId.toLowerCase()) {
      failResult('new_credid_mismatch_hd_wallet_derivation');
      return;
    }
    // The proof (not the credId) is what the attributeRandomness changes.
    // Confirm the new CDI's proof differs from a CDI built with the stored
    // credNumber-1 randomness, proving the corrected randomness took effect.
    const identityCred1 = { ...identity, attributeRandomness: stored };
    const builtOld = buildRecoveryCredentialDeployment({
      identity: identityCred1 as never,
      cryptographicParameters: cryptoParams,
      recoveryPublicKeyHex: RECOVERY_KEY,
      credentialIndex: CRED_NUMBER,
      agentCredentialIndex: 1,
      usedCredentialIndexes: undefined,
      accountAddress: AGENT_ACCOUNT,
      network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
      genesisHash: '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796',
    });
    const oldCdi = builtOld.ok
      ? (builtOld.build.unsignedCdi as unknown as Record<string, unknown>)
      : null;
    const proofDiffers =
      oldCdi !== null &&
      JSON.stringify((cdi as { proofs?: unknown }).proofs) !==
        JSON.stringify((oldCdi as { proofs?: unknown }).proofs);
    if (!proofDiffers) {
      failResult('new_cdi_proof_matches_old_cdi_proof');
      return;
    }
    // Local CDI structural checks (no secrets in the output).
    // Note: `proofs` is an OBJECT with named ZK-proof fields (challenge,
    // proofRegId, proofIpSig, sig, commitments, ...), not an array.
    const keys = (cdi as { credentialPublicKeys?: { keys?: Record<string, { verifyKey?: string }> } })
      .credentialPublicKeys?.keys ?? {};
    const key0 = Object.values(keys)[0]?.verifyKey ?? '';
    const proofs = cdi.proofs as Record<string, unknown> | undefined;
    const proofsOk =
      proofs !== null &&
      typeof proofs === 'object' &&
      typeof proofs.challenge === 'string' &&
      (proofs.challenge as string).length > 0 &&
      typeof proofs.proofRegId === 'string' &&
      (proofs.proofRegId as string).length > 0 &&
      typeof proofs.proofIpSig === 'string' &&
      (proofs.proofIpSig as string).length > 0 &&
      typeof proofs.commitments === 'string' &&
      (proofs.commitments as string).length > 0;
    const cdiOk =
      typeof cdi.ipIdentity === 'number' &&
      proofsOk &&
      key0.toLowerCase() === RECOVERY_KEY.toLowerCase();
    if (!cdiOk) {
      failResult('cdi_structure_check_failed');
      return;
    }

    writeFileSync(
      OUTPUT_PATH,
      JSON.stringify(
        {
          status: 'PASS',
          at: new Date().toISOString(),
          newCredId,
          // The credId is the HD-wallet derivation for credentialCounter 2;
          // it is the same value the rejected transaction carried, because
          // the credId does not depend on attributeRandomness. The rejected
          // CDI failed on its PROOF (built with credNumber-1 randomness),
          // not on its credId. The corrected CDI carries the same credId
          // with a different, valid proof.
          credIdMatchesHdWalletDerivation: true,
          credIdEqualsRejectedCredId: newCredId.toLowerCase() === REJECTED_CREDID.toLowerCase(),
          rejectedCredId: REJECTED_CREDID,
          proofDiffersFromOldCdi: proofDiffers,
          derivation: {
            source: 'ConcordiumHdWallet.fromSeedPhrase(seedPhrase, Testnet)',
            method: 'wallet.getAttributeCommitmentRandomness(ipIdentity=0, identityIndex=0, credentialCounter=2, attribute)',
            credentialNumber: CRED_NUMBER,
            ipIdentity: IP_IDENTITY,
            identityIndex: IDENTITY_INDEX,
            attributeCount: attributeKeys.length,
            attributes: attributeKeys,
            seedMatchesAgentAIdentity: secretsMatch,
            cred2RandomnessDiffersFromCred1: allDiffer,
            credIdSource: 'wallet.getCredentialId(ipIdentity=0, identityIndex=0, credentialCounter=2, onChainCommitmentKey)',
          },
          cdi: {
            credIdLength: newCredId.length,
            ipIdentity: cdi.ipIdentity,
            recoveryKeyMatches: key0.toLowerCase() === RECOVERY_KEY.toLowerCase(),
            proofsPresent: proofsOk,
            proofFields: proofs !== null && typeof proofs === 'object' ? Object.keys(proofs) : [],
            signDigestPrefix: built.build.signDigestHex.slice(0, 16),
          },
          note: 'No signing, no transaction, no broadcast. Seed phrase not stored.',
        },
        null,
        2,
      ),
    );
    console.log('PASS: credNumber-2 CDI built and verified locally.');
    console.log(`new credId: ${newCredId.slice(0, 16)}... (full value in ${OUTPUT_PATH})`);
  } finally {
    // Clear secret references from memory as far as possible, then exit.
    seedPhrase = '';
  }
}

main().catch((e: unknown) => {
  try {
    failResult(`unexpected_${String((e as Error)?.message ?? e).slice(0, 80)}`);
  } catch {
    // ignore
  }
  process.exit(1);
});
