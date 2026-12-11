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
import { isPrivateAddress } from '../net/addressPolicy.js';

export { isPrivateAddress };

export const MAX_CARD_BYTES = 256 * 1024;
export const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

export type FetchFailure =
  | 'invalid_url' | 'unsupported_scheme' | 'credentials_in_url'
  | 'host_resolves_private' | 'dns_failure'
  | 'redirect_refused' | 'http_error' | 'too_large' | 'timeout' | 'network_error';

export type SecureFetchResult =
  | { ok: true; status: number; body: string; finalUrl: string; resolvedAddress: string }
  | { ok: false; reason: FetchFailure; detail: string };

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
