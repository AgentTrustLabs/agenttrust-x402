// Regression: the wallet extension's compatibility layer must never sign an
// EMPTY parameter for CIS-8004.register. It overwrites the Update payload
// message with Parameter.empty() and re-serializes from `parameters` + schema
// (concordium-browser-wallet wallet-api/compatibility.ts, shared/utils/
// payload-helpers.ts). This test reproduces that logic and asserts both the
// failure mode (message-only payload) and the fix (schema-driven parameters).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Parameter } from '@concordium/web-sdk';
import { serializeReceiveContractParameters } from '@concordium/rust-bindings';

const schemaHex = Buffer.from(readFileSync(new URL('../web/cis8004-schema.b64', import.meta.url), 'utf8'), 'base64').toString('hex');
const pack = JSON.parse(readFileSync('/tmp/register-params-1848.json', 'utf8'));
const expectedHex: string = pack.parameter_hex;
const cardHashHex = '1732147990b16ab5b3925b6bb26c0f48f3f007085aa3a2dc3642f1fb4536a2ed';
const parameters = {
  agent_uri: { Some: ['https://api.sabokun.my.id/agenttrust-staging-test/.well-known/agent-card.json'] },
  metadata_hash: { Some: [Array.from(Buffer.from(cardHashHex, 'hex'))] },
  external_reference: { None: [] },
  initial_metadata: [],
};

function extensionParameter(messageProvided: boolean, params: unknown, schema: string | undefined): string {
  // Mirror of parsePayload's Update branch.
  if (params === undefined || params === null || !schema) return Buffer.from(Parameter.empty().buffer).toString('hex');
  return serializeReceiveContractParameters(JSON.stringify(params), schema, 'CIS-8004', 'register', 0, true);
}

test('message-only payload signs an EMPTY parameter (the observed on-chain failure)', () => {
  const signed = extensionParameter(true, undefined, undefined);
  assert.equal(signed, '');
  assert.equal(createHash('sha256').update(Buffer.from(signed, 'hex')).digest('hex'), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

test('schema-driven parameters reproduce the approved parameter bytes', () => {
  const signed = extensionParameter(false, parameters, schemaHex);
  assert.equal(signed.length / 2, 120);
  assert.equal(signed, expectedHex);
  assert.equal(createHash('sha256').update(Buffer.from(signed, 'hex')).digest('hex'), '1bcdd636ece5dfa334bc334e2884750f14da423098ac548040295059c6c8922f');
});

test('wrong card hash is detected before signing', () => {
  const tampered = { ...parameters, metadata_hash: { Some: [Array.from(Buffer.from('00'.repeat(32), 'hex'))] } };
  const signed = extensionParameter(false, tampered, schemaHex);
  assert.notEqual(signed, expectedHex);
});
