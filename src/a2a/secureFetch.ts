/**
 * SSRF-safe outbound fetch for remote Agent Cards.
 *
 * Rules enforced here (all denied by default):
 *   - http/https only, no credentials in the URL, no fragment tricks.
 *   - The resolved ADDRESS is what is checked, not the hostname: every DNS
 *     answer must be public (loopback, private, link-local, CGNAT, multicast,
 *     documentation, and reserved ranges are refused). A hostname that
 *     resolves to a private address is refused even if it looks public.
 *   - Redirects are refused outright (a 3xx is reported, never followed), so
 *     a public URL cannot bounce the fetch to an internal one.
 *   - The response is bounded in bytes and time; a slow or oversized body is
 *     aborted, never buffered without limit.
 *   - Content is returned as text only; it is DATA, never instructions.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

export const MAX_CARD_BYTES = 256 * 1024;
export const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

export type FetchFailure =
  | 'invalid_url' | 'unsupported_scheme' | 'credentials_in_url'
  | 'host_resolves_private' | 'dns_failure'
  | 'redirect_refused' | 'http_error' | 'too_large' | 'timeout' | 'network_error';

export type SecureFetchResult =
  | { ok: true; status: number; body: string; finalUrl: string; resolvedAddress: string }
  | { ok: false; reason: FetchFailure; detail: string };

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

/** True when the address is NOT a public unicast destination. */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const [a, b, c] = address.split('.').map(Number) as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;              // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;     // CGNAT
    if (a === 192 && b === 0 && c === 0) return true;      // IETF special registry
    if (a === 192 && b === 0 && c === 2) return true;      // documentation TEST-NET-1
    if (a === 198 && b === 51 && c === 100) return true;   // documentation TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true;    // documentation TEST-NET-3
    if (a === 192 && b === 88 && c === 99) return true;    // 6to4 relay anycast (deprecated)
    if (a === 198 && (b === 18 || b === 19)) return true;  // benchmarking
    if (a >= 224) return true;                             // multicast + reserved + broadcast
    return false;
  }
  if (family === 6) {
    const g = ipv6Groups(address);
    if (g === null) return true;
    const [g0, g1, g2, g3] = g as [number, number, number, number, ...number[]];
    if (g.every((x) => x === 0)) return true;                       // unspecified
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // loopback
    if ((g0 & 0xffc0) === 0xfe80) return true;                      // link-local fe80::/10
    if ((g0 & 0xfe00) === 0xfc00) return true;                      // unique local fc00::/7
    if ((g0 & 0xff00) === 0xff00) return true;                      // multicast ff00::/8
    if (g0 === 0x2001 && g1 === 0x0db8) return true;                // documentation 2001:db8::/32
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // discard-only 100::/64
    if (g0 === 0x5f00) return true;                                 // SRv6 SIDs 5f00::/16
    if (g0 === 0x2001 && g1 <= 0x01ff) return true;                 // IETF special 2001::/23 (Teredo, benchmarking, ORCHID, ...)
    // IPv4-mapped ::ffff:a.b.c.d (dotted or hex form): judge the embedded address.
    if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
      return isPrivateAddress(embeddedIpv4(g, 6));
    }
    // NAT64 well-known prefix 64:ff9b::/96 embeds the IPv4 destination.
    if (g0 === 0x0064 && g1 === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
      return isPrivateAddress(embeddedIpv4(g, 6));
    }
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true; // local-use NAT64 64:ff9b:1::/48
    // 6to4 2002::/16 embeds the IPv4 relay in the next 32 bits.
    if (g0 === 0x2002) return isPrivateAddress(embeddedIpv4(g, 1));
    return false;
  }
  return true;  // not an IP: refuse
}

/**
 * DNS lookup that always answers with the one address that was checked,
 * whatever hostname the connection layer asks about. Pinning the socket
 * this way closes the gap between the address check and the connect:
 * a hostname whose answers change between the two (rebinding) still
 * connects to the checked address, for https as well as http. TLS
 * servername and certificate verification still use the real hostname.
 */
export function pinnedLookup(address: string) {
  const family = isIP(address);
  return (
    _hostname: string,
    options: { all?: boolean } | undefined,
    callback: (err: Error | null, address: string | Array<{ address: string; family: number }>, family?: number) => void,
  ): void => {
    if (options?.all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
}

export interface SecureFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  /** Test seam: resolve a hostname without DNS. */
  resolve?: (hostname: string) => Promise<string[]>;
}

/** Fetch a remote document under the SSRF/size/timeout rules above. */
export async function secureFetchDocument(rawUrl: string, opts: SecureFetchOptions = {}): Promise<SecureFetchResult> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'invalid_url', detail: 'not a URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'unsupported_scheme', detail: url.protocol };
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, reason: 'credentials_in_url', detail: 'URL carries credentials' };
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = opts.resolve ? await opts.resolve(host) : (await lookup(host, { all: true })).map((r) => r.address);
    } catch (e) {
      return { ok: false, reason: 'dns_failure', detail: (e as Error).message };
    }
  }
  if (addresses.length === 0) return { ok: false, reason: 'dns_failure', detail: 'no address' };
  for (const address of addresses) {
    if (isPrivateAddress(address)) {
      return { ok: false, reason: 'host_resolves_private', detail: `${host} → ${address}` };
    }
  }
  const res = await fetchAddress(url, addresses[0]!, opts);
  return res;
}

async function fetchAddress(url: URL, address: string, opts: SecureFetchOptions): Promise<SecureFetchResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? MAX_CARD_BYTES;
  const isTls = url.protocol === 'https:';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // Connect to the CHECKED address for both schemes: the lookup pin
  // answers every resolution with that address, while the hostname
  // still drives the Host header, TLS SNI, and certificate checks.
  return new Promise<SecureFetchResult>((resolve) => {
    let settled = false;
    const done = (r: SecureFetchResult): void => {
      if (!settled) { settled = true; resolve(r); }
    };
    const req = (isTls ? httpsRequest : httpRequest)(
      {
        hostname: host,
        port: url.port === '' ? (isTls ? 443 : 80) : Number(url.port),
        path: url.pathname + url.search,
        method: 'GET',
        headers: { accept: 'application/json, application/jose+json, */*;q=0.5', host: url.host },
        lookup: pinnedLookup(address) as never,
        ...(isTls && isIP(host) === 0 ? { servername: host } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          done({ ok: false, reason: 'redirect_refused', detail: `${status} → ${res.headers.location ?? 'no location'}` });
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          done({ ok: false, reason: 'http_error', detail: `HTTP ${status}` });
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            req.destroy();
            done({ ok: false, reason: 'too_large', detail: `> ${maxBytes} bytes` });
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          done({ ok: true, status, body: Buffer.concat(chunks).toString('utf8'), finalUrl: url.toString(), resolvedAddress: address });
        });
        res.on('error', (e) => done({ ok: false, reason: 'network_error', detail: e.message }));
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      done({ ok: false, reason: 'timeout', detail: `> ${timeoutMs} ms` });
    });
    req.on('error', (e) => done({ ok: false, reason: 'network_error', detail: e.message }));
    req.end();
  });
}
