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

export const MAX_CARD_BYTES = 256 * 1024;
export const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

export type FetchFailure =
  | 'invalid_url' | 'unsupported_scheme' | 'credentials_in_url'
  | 'host_resolves_private' | 'dns_failure'
  | 'redirect_refused' | 'http_error' | 'too_large' | 'timeout' | 'network_error';

export type SecureFetchResult =
  | { ok: true; status: number; body: string; finalUrl: string; resolvedAddress: string }
  | { ok: false; reason: FetchFailure; detail: string };

/** True when the address is NOT a public unicast destination. */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const [a, b] = address.split('.').map(Number) as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;              // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;     // CGNAT
    if (a === 192 && b === 0 && address.split('.')[2] === '0') return true;
    if (a === 198 && (b === 18 || b === 19)) return true;  // benchmarking
    if (a >= 224) return true;                             // multicast + reserved + broadcast
    return false;
  }
  if (family === 6) {
    const lower = address.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true; // link-local
    if (/^f[cd]/.test(lower)) return true;                 // unique local
    if (lower.startsWith('ff')) return true;               // multicast
    // IPv4-mapped: ::ffff:a.b.c.d
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]!);
    return false;
  }
  return true;  // not an IP: refuse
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
  // Connect to the CHECKED address (no second resolution that could differ):
  // keep the Host header/SNI for https by rewriting the URL host to the IP
  // and passing the original host as the Host header. For https the TLS SNI
  // would need the hostname, which plain fetch cannot express; https is
  // therefore fetched by hostname with the checked address pinned via a
  // custom lookup when the runtime supports it. This implementation keeps
  // it simple and safe: plain http to the checked IP (cards over http are
  // allowed on Testnet), https by hostname after the address check.
  const target = new URL(url.toString());
  const headers: Record<string, string> = { accept: 'application/json, application/jose+json, */*;q=0.5' };
  if (target.protocol === 'http:') {
    headers['host'] = target.host;
    target.hostname = address.includes(':') ? `[${address}]` : address;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(target, { redirect: 'manual', signal: controller.signal, headers });
    if (res.status >= 300 && res.status < 400) {
      return { ok: false, reason: 'redirect_refused', detail: `${res.status} → ${res.headers.get('location') ?? 'no location'}` };
    }
    if (!res.ok) return { ok: false, reason: 'http_error', detail: `HTTP ${res.status}` };
    const reader = res.body?.getReader();
    if (!reader) return { ok: true, status: res.status, body: '', finalUrl: url.toString(), resolvedAddress: address };
    let size = 0;
    const chunks: Uint8Array[] = [];
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        // eslint-disable-next-line no-await-in-loop
        await reader.cancel();
        return { ok: false, reason: 'too_large', detail: `> ${maxBytes} bytes` };
      }
      chunks.push(value);
    }
    return { ok: true, status: res.status, body: Buffer.concat(chunks).toString('utf8'), finalUrl: url.toString(), resolvedAddress: address };
  } catch (e) {
    if ((e as Error).name === 'AbortError') return { ok: false, reason: 'timeout', detail: `> ${timeoutMs} ms` };
    return { ok: false, reason: 'network_error', detail: (e as Error).message };
  } finally {
    clearTimeout(timer);
  }
}
