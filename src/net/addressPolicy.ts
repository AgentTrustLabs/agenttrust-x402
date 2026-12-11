/**
 * Canonical destination-address policy for outbound requests to
 * untrusted endpoints (registered agent cards, external agent
 * endpoints).
 *
 * One classifier, shared by every outbound path, so the paths cannot
 * drift apart: an address one path refuses is refused by all of them.
 *
 * The address is judged in parsed form, never by string shape. Forms
 * that embed an IPv4 destination — IPv4-mapped (`::ffff:0:0/96`),
 * NAT64 well-known prefix (`64:ff9b::/96`), and 6to4 (`2002::/16`) —
 * are judged by the embedded IPv4 address, in dotted, hex,
 * compressed, and expanded spellings alike: `::ffff:127.0.0.1`,
 * `::ffff:7f00:1`, and `0:0:0:0:0:ffff:7f00:0001` are the same
 * loopback destination and are all refused.
 *
 * Only public unicast destinations are allowed. Everything else is
 * refused: loopback, private, link-local, unique-local, CGNAT,
 * benchmarking, documentation (TEST-NET and the IPv6 documentation
 * prefixes), discard-only, multicast, reserved, unspecified, and
 * special-purpose ranges. IPv6 destinations must additionally fall
 * inside the global unicast block `2000::/3` (transition forms above
 * excepted, judged by their embedded IPv4). Anything that does not
 * parse as a canonical IP literal is refused rather than guessed.
 */

import { isIP } from 'node:net';

export interface AddressClassification {
  prohibited: boolean;
  reason?: string;
}

const allow: AddressClassification = { prohibited: false };
const refuse = (reason: string): AddressClassification => ({ prohibited: true, reason });

/** Parse an IPv6 address into its eight 16-bit groups, or null. */
function ipv6Groups(address: string): number[] | null {
  let rest = address.toLowerCase();
  // An embedded dotted-quad tail counts as two groups.
  const v4 = rest.match(/(\d+\.\d+\.\d+\.\d+)$/);
  let tail: number[] = [];
  if (v4) {
    if (isIP(v4[1]!) !== 4) return null;
    const [a, b, c, d] = v4[1]!.split('.').map(Number) as [number, number, number, number];
    tail = [(a << 8) | b, (c << 8) | d];
    rest = rest.slice(0, rest.length - v4[1]!.length).replace(/:$/, '');
    if (rest === '') rest = '::';
  }
  const halves = rest.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (part === '') return [];
    const groups = part.split(':').map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
    return groups.some((g) => Number.isNaN(g)) ? null : groups;
  };
  const head = parse(halves[0]!);
  if (head === null) return null;
  if (halves.length === 1) {
    const groups = [...head, ...tail];
    return groups.length === 8 ? groups : null;
  }
  const after = parse(halves[1]!);
  if (after === null) return null;
  const missing = 8 - head.length - after.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...Array.from({ length: missing }, () => 0), ...after, ...tail];
}

function embeddedIpv4(groups: number[], at: number): string {
  const hi = groups[at]!;
  const lo = groups[at + 1]!;
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

function classifyIpv4(address: string): AddressClassification {
  const [a, b, c] = address.split('.').map(Number) as [number, number, number, number];
  if (a === 0) return refuse('unspecified/software 0.0.0.0/8');
  if (a === 10) return refuse('private 10.0.0.0/8');
  if (a === 127) return refuse('loopback 127.0.0.0/8');
  if (a === 169 && b === 254) return refuse('link-local 169.254.0.0/16 (cloud metadata)');
  if (a === 172 && b >= 16 && b <= 31) return refuse('private 172.16.0.0/12');
  if (a === 192 && b === 168) return refuse('private 192.168.0.0/16');
  if (a === 100 && b >= 64 && b <= 127) return refuse('CGNAT 100.64.0.0/10');
  if (a === 192 && b === 0 && c === 0) return refuse('IETF special-purpose 192.0.0.0/24');
  if (a === 192 && b === 0 && c === 2) return refuse('documentation TEST-NET-1 192.0.2.0/24');
  if (a === 198 && b === 51 && c === 100) return refuse('documentation TEST-NET-2 198.51.100.0/24');
  if (a === 203 && b === 0 && c === 113) return refuse('documentation TEST-NET-3 203.0.113.0/24');
  if (a === 192 && b === 88 && c === 99) return refuse('6to4 relay anycast 192.88.99.0/24 (deprecated)');
  if (a === 198 && (b === 18 || b === 19)) return refuse('benchmarking 198.18.0.0/15');
  if (a >= 224 && a <= 239) return refuse('multicast 224.0.0.0/4');
  if (a >= 240) return refuse('reserved 240.0.0.0/4');
  return allow;
}

function classifyEmbedded(groups: number[], at: number, form: string): AddressClassification {
  const embedded = embeddedIpv4(groups, at);
  const embeddedClassification = classifyIpv4(embedded);
  if (!embeddedClassification.prohibited) return allow;
  return refuse(`${form} embedding ${embedded}: ${embeddedClassification.reason}`);
}

function classifyIpv6(address: string): AddressClassification {
  const g = ipv6Groups(address);
  if (g === null) return refuse(`unparseable IPv6 address ${address}`);
  const [g0, g1, g2, g3] = g as [number, number, number, number, ...number[]];

  // Transition forms embedding an IPv4 destination: judge the embedded
  // address. The embedding prefix itself is never a free pass.
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return classifyEmbedded(g, 6, 'IPv4-mapped IPv6');
  }
  if (g0 === 0x0064 && g1 === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
    return classifyEmbedded(g, 6, 'NAT64 64:ff9b::/96');
  }
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
    return refuse('local-use NAT64 64:ff9b:1::/48');
  }
  if (g0 === 0x2002) {
    return classifyEmbedded(g, 1, '6to4 2002::/16');
  }

  // Named special-purpose ranges, for a reason that says what matched.
  if (g.every((x) => x === 0)) return refuse('unspecified ::/128');
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return refuse('loopback ::1/128');
  if (g.slice(0, 6).every((x) => x === 0)) return refuse('IPv4-compatible ::/96 (deprecated)');
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return refuse('discard-only 100::/64');
  if ((g0 & 0xfe00) === 0xfc00) return refuse('unique-local fc00::/7');
  if ((g0 & 0xffc0) === 0xfe80) return refuse('link-local fe80::/10');
  if ((g0 & 0xffc0) === 0xfec0) return refuse('site-local fec0::/10 (deprecated)');
  if ((g0 & 0xff00) === 0xff00) return refuse('multicast ff00::/8');
  if (g0 === 0x5f00) return refuse('SRv6 SIDs 5f00::/16');
  if (g0 === 0x2001 && g1 === 0x0db8) return refuse('documentation 2001:db8::/32');
  if (g0 === 0x3fff && (g1 & 0xf000) === 0) return refuse('documentation 3fff::/20');
  if (g0 === 0x2001 && g1 <= 0x01ff) {
    return refuse('IETF special-purpose 2001::/23 (Teredo, benchmarking, ORCHID, ...)');
  }

  // Anything outside the global unicast block is not a public
  // destination, allocated or not.
  if ((g0 & 0xe000) !== 0x2000) return refuse('outside global unicast 2000::/3');
  return allow;
}

/**
 * Is an IP literal a destination an outbound request must not contact?
 * Bracketed IPv6 (`[::1]`, as it appears in a URL hostname) is accepted
 * as input. Non-literals and non-canonical spellings are refused.
 */
export function classifyAddress(raw: string): AddressClassification {
  let ip = raw.trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  const family = isIP(ip);
  if (family === 4) return classifyIpv4(ip);
  if (family === 6) return classifyIpv6(ip);
  return refuse(`unrecognised address ${raw}`);
}

/** True when the address is NOT a public unicast destination. */
export function isPrivateAddress(address: string): boolean {
  return classifyAddress(address).prohibited;
}
