/**
 * TokenIdU64 wire-form decoder regression tests.
 *
 * A CIS-8004 TokenIdU64 is serialized as a length-prefixed byte string:
 * one byte 0x08 followed by the token id as 8 bytes little-endian
 * (9 bytes total). Reading those 9 bytes as a plain u64 LE folds the
 * 0x08 prefix into the number and returns a wrong id (token 1492
 * misreads as 381960). These tests pin the correct decoding and the
 * rejection of malformed input.
 */
import { eq, ok } from './helpers.mjs';
import { decodeTokenIdU64, decodeTokenIdU64Hex, encodeTokenIdU64 } from '../src/registry/tokenId.js';

const tests: Array<[string, () => void]> = [];
const test = (name: string, fn: () => void) => tests.push([name, fn]);

function throws(fn: () => unknown, label: string): void {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  ok(threw, `${label} throws`);
}

test('01. wire-form token 1492 decodes to 1492', () => {
  eq(decodeTokenIdU64Hex('08d405000000000000'), 1492n);
});

test('02. the 0x08 length prefix is not counted as part of the number', () => {
  // A plain u64 LE read of the same 9 bytes gives 381960. The decoder
  // must return 1492, never 381960.
  const decoded = decodeTokenIdU64Hex('08d405000000000000');
  eq(decoded, 1492n);
  ok(decoded !== 381960n, 'decoded value is not the misread 381960');
});

test('03. other token ids decode correctly', () => {
  eq(decodeTokenIdU64Hex('080000000000000000'), 0n);
  eq(decodeTokenIdU64Hex('080100000000000000'), 1n);
  eq(decodeTokenIdU64Hex('08ec03000000000000'), 1004n);
  eq(decodeTokenIdU64Hex('08d305000000000000'), 1491n);
  eq(decodeTokenIdU64Hex('08ffffffffffffffff'), 18446744073709551615n);
});

test('04. encode/decode round-trips', () => {
  for (const id of [0n, 1n, 1004n, 1491n, 1492n, 18446744073709551615n]) {
    const wire = encodeTokenIdU64(id);
    eq(wire.length, 9);
    eq(wire[0], 8);
    eq(decodeTokenIdU64(wire), id);
    eq(decodeTokenIdU64Hex(wire.toString('hex')), id);
  }
});

test('05. malformed input is rejected, never decoded into a fake id', () => {
  // Too short (8 bytes: the old buggy read would have "worked" on this).
  throws(() => decodeTokenIdU64Hex('d405000000000000'), '8-byte input');
  // Too long (10 bytes).
  throws(() => decodeTokenIdU64Hex('08d40500000000000000'), '10-byte input');
  // Empty.
  throws(() => decodeTokenIdU64Hex(''), 'empty input');
  // Wrong length prefix (7, 0, 9 instead of 8).
  throws(() => decodeTokenIdU64Hex('07d405000000000000'), 'prefix 7');
  throws(() => decodeTokenIdU64Hex('00d405000000000000'), 'prefix 0');
  throws(() => decodeTokenIdU64Hex('09d405000000000000'), 'prefix 9');
  // Odd-length hex.
  throws(() => decodeTokenIdU64Hex('08d40500000000000'), 'odd-length hex');
  // Negative encode.
  throws(() => encodeTokenIdU64(-1n), 'negative id encode');
  // Out-of-range encode (2^64).
  throws(() => encodeTokenIdU64(18446744073709551616n), 'overflow id encode');
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL ${name}`);
    console.error(err);
  }
}
console.log(`\nregistry-token-id-decode: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
