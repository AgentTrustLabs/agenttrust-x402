/**
 * CIS-8004 / CIS-2 TokenIdU64 wire-form codec.
 *
 * A TokenIdU64 is serialized as a length-prefixed byte string (CIS-8004
 * spec, "AgentTokenId"): one byte with value 8 (the length of a u64),
 * followed by the token id as 8 bytes little-endian. Total: 9 bytes.
 *
 *   wire form: 08 <id: 8 bytes LE>
 *
 * Reading the 9 bytes as a plain u64 LE (Buffer.readBigUInt64LE at offset
 * 0) folds the 0x08 length prefix into the number and returns a wrong id:
 * token 1492, wire form 08d405000000000000, misreads as 381960. Always
 * decode through this module.
 */

/** Decode a TokenIdU64 from its 9-byte wire form. Throws on malformed input. */
export function decodeTokenIdU64(bytes: Uint8Array): bigint {
  const buf = Buffer.from(bytes);
  if (buf.length !== 9) {
    throw new Error(`malformed TokenIdU64: expected 9 bytes, got ${buf.length}`);
  }
  if (buf[0] !== 8) {
    throw new Error(`malformed TokenIdU64: length prefix must be 8, got ${buf[0]}`);
  }
  return buf.subarray(1).readBigUInt64LE();
}

/** Encode a token id as its 9-byte TokenIdU64 wire form. */
export function encodeTokenIdU64(id: bigint): Buffer {
  if (id < 0n) {
    throw new Error(`invalid token id: ${id}`);
  }
  const out = Buffer.alloc(9);
  out[0] = 8;
  out.writeBigUInt64LE(id, 1);
  return out;
}

/** Decode a TokenIdU64 from its hex wire form (e.g. a dry-run returnValue). */
export function decodeTokenIdU64Hex(hex: string): bigint {
  if (hex.length % 2 !== 0) {
    throw new Error(`malformed TokenIdU64 hex: odd length ${hex.length}`);
  }
  return decodeTokenIdU64(Buffer.from(hex, 'hex'));
}
