/**
 * Outbound document fetch guard: special-purpose address ranges are
 * refused, and the connection lookup is pinned to the address that was
 * checked so a second resolution cannot substitute another one.
 */

import { eq, ok } from './helpers.mjs';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => { tests.push([name, fn]); };

test('01. documentation and reserved IPv4 ranges are refused', async () => {
  const { isPrivateAddress } = await import('../src/a2a/secureFetch.js');
  for (const addr of ['192.0.2.1', '198.51.100.1', '203.0.113.1', '192.88.99.1', '10.0.0.1', '127.0.0.1', '169.254.1.1']) {
    eq(isPrivateAddress(addr), true, addr + ' refused');
  }
  eq(isPrivateAddress('8.8.8.8'), false, 'public IPv4 allowed');
});

test('02. special-purpose IPv6 ranges and embedded private IPv4 are refused', async () => {
  const { isPrivateAddress } = await import('../src/a2a/secureFetch.js');
  for (const addr of [
    '2001:db8::1', '::ffff:7f00:1', '::ffff:a00:1', '::ffff:127.0.0.1',
    '64:ff9b::a00:1', '64:ff9b:1::1', '100::1', 'fe80::1', 'fd00::1',
    'ff02::1', '::1', '2002:0a00:0001::1',
  ]) {
    eq(isPrivateAddress(addr), true, addr + ' refused');
  }
  eq(isPrivateAddress('2606:4700:4700::1111'), false, 'public IPv6 allowed');
  eq(isPrivateAddress('::ffff:808:808'), false, 'mapped public IPv4 allowed');
});

test('03. the connection lookup always returns the checked address', async () => {
  const mod = await import('../src/a2a/secureFetch.js') as Record<string, any>;
  eq(typeof mod.pinnedLookup, 'function', 'pinned lookup exists');
  const lookup = mod.pinnedLookup('93.184.216.34');
  const single = await new Promise<any>((resolve, reject) => {
    lookup('rebinding.example', {}, (err: Error | null, address: string, family: number) =>
      err ? reject(err) : resolve({ address, family }));
  });
  eq(single.address, '93.184.216.34', 'checked address returned for any hostname');
  eq(single.family, 4, 'family reported');
  const all = await new Promise<any>((resolve, reject) => {
    lookup('rebinding.example', { all: true }, (err: Error | null, addresses: unknown) =>
      err ? reject(err) : resolve(addresses));
  });
  eq(JSON.stringify(all), JSON.stringify([{ address: '93.184.216.34', family: 4 }]), 'all form returns the checked address');
  ok(true, 'lookup pinned');
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log('ok   ' + name); }
  catch (e) { failed++; console.error('FAIL ' + name + ': ' + (e instanceof Error ? e.message : String(e))); }
}
console.log(`secure-fetch: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
