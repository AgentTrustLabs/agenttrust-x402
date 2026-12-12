/**
 * Destination address policy for outbound card fetches and external
 * agent POSTs.
 *
 * A hostname is only as safe as the addresses it resolves to, and an
 * address literal is only as safe as its parsed form: IPv4-mapped,
 * NAT64, and 6to4 forms embed an IPv4 destination that must be judged
 * as that destination, in dotted, hex, compressed, and expanded
 * spellings alike. Special-purpose ranges (loopback, private,
 * link-local, unique-local, CGNAT, benchmarking, documentation,
 * discard, multicast, reserved, unspecified) are refused, one refused
 * answer refuses the whole DNS answer set, and the connection is
 * pinned to the validated addresses so a later answer cannot
 * substitute another destination.
 *
 * The transport assertions observe the destination actually contacted:
 * a local catching server records every connection, and a CONNECT
 * proxy fixture records the exact target it was asked to tunnel to.
 * A refused destination must produce zero connections at both.
 */

import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, ok } from './helpers.mjs';
import {
  checkAgentUri,
  fetchCardBytes,
  httpGetPinned,
  isProhibitedAddress,
  postJsonPinned,
  resolveCardDestination,
} from '../src/verify/crossAgent.js';
import { isPrivateAddress, secureFetchDocument } from '../src/a2a/secureFetch.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const REFUSED = [
  // IPv4-mapped IPv6, every spelling of an embedded non-public IPv4.
  '::ffff:127.0.0.1',
  '::ffff:7f00:1',
  '0:0:0:0:0:ffff:127.0.0.1',
  '0:0:0:0:0:ffff:7f00:0001',
  '::ffff:10.0.0.1',
  '::ffff:a00:1',
  '::ffff:169.254.169.254',
  '::ffff:a9fe:a9fe',
  '::ffff:c0a8:101',
  // IPv4-compatible form.
  '::127.0.0.1',
  '::7f00:1',
  // Plain IPv4 special-purpose ranges.
  '127.0.0.1',
  '127.53.0.9',
  '10.1.2.3',
  '172.16.5.4',
  '172.31.255.1',
  '192.168.0.9',
  '169.254.169.254',
  '100.64.0.7',
  '0.0.0.0',
  '0.1.2.3',
  '192.0.0.1',
  '192.0.2.1',
  '198.51.100.1',
  '203.0.113.1',
  '192.88.99.1',
  '198.18.0.1',
  '198.19.255.1',
  '224.0.0.1',
  '240.0.0.1',
  '255.255.255.255',
  // Plain IPv6 special-purpose ranges.
  '::',
  '::1',
  'fd00::1',
  'fc12:3456::1',
  'fe80::1',
  'febf::1',
  'fec0::1',
  'ff02::1',
  '2001:db8::1',
  '3fff::1',
  '100::1',
  '100::dead:beef',
  '2001::1',
  '2001:2::1',
  '2001:20::1',
  '5f00::1',
  // Transition forms embedding a non-public IPv4.
  '64:ff9b::7f00:1',
  '64:ff9b::127.0.0.1',
  '64:ff9b::a9fe:a9fe',
  '64:ff9b:1::7f00:1',
  '64:ff9b:1::1',
  '2002:7f00:1::1',
  '2002:0a00:0001::1',
  '2002:a9fe:a9fe::1',
  // Not a canonical IP literal at all: refused, never guessed.
  'not-an-ip',
  '0177.0.0.1',
  '0x7f000001',
  '127.1',
  'fe80::1%eth0',
  '',
];

const PUBLIC = [
  '93.184.216.34',
  '8.8.8.8',
  '1.1.1.1',
  '172.32.0.1',
  '192.169.0.1',
  '100.128.0.1',
  '198.20.0.1',
  '223.255.255.1',
  '2606:4700:4700::1111',
  '2001:4860:4860::8888',
  '2801::1',
  '::ffff:808:808',
  '::ffff:8.8.8.8',
  '64:ff9b::808:808',
  '2002:0808:0808::1',
];

function lookupOf(addresses: string[]) {
  const calls: string[] = [];
  return {
    calls,
    lookup: async (hostname: string) => {
      calls.push(hostname);
      return addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    },
  };
}

/** CONNECT proxy fixture: records every tunnel target, serves one card. */
async function proxyFixture() {
  const targets: string[] = [];
  const hosts: string[] = [];
  let connections = 0;
  const server = createNetServer((socket: Socket) => {
    connections++;
    let buf = Buffer.alloc(0);
    let tunnelled = false;
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) return;
      const head = buf.subarray(0, end).toString('utf8');
      buf = buf.subarray(end + 4);
      if (!tunnelled) {
        tunnelled = true;
        const line = head.split('\r\n')[0] ?? '';
        targets.push(line.replace(/^CONNECT\s+/i, '').replace(/\s+HTTP\/.*$/i, ''));
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (buf.length === 0) return;
        // fall through: the request head is already buffered
        const reqHead = buf.toString('utf8');
        const hostLine = reqHead.split('\r\n').find((l) => /^host:/i.test(l));
        if (hostLine) hosts.push(hostLine.replace(/^host:\s*/i, ''));
        const body = '{"ok":true}';
        socket.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`);
        return;
      }
      const hostLine = head.split('\r\n').find((l) => /^host:/i.test(l));
      if (hostLine) hosts.push(hostLine.replace(/^host:\s*/i, ''));
      const body = '{"ok":true}';
      socket.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`);
    });
    socket.on('error', () => { /* fixture teardown */ });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    targets,
    hosts,
    get connections() { return connections; },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Local HTTP catching server: records every connection it receives. */
async function catchingHttp() {
  let connections = 0;
  const server = createHttpServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  server.on('connection', () => { connections++; });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    get connections() { return connections; },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Local HTTPS catching server with a certificate for agent.example. */
async function catchingHttps() {
  const dir = mkdtempSync(join(tmpdir(), 'address-policy-'));
  execSync(
    `openssl req -x509 -newkey rsa:2048 -keyout ${dir}/key.pem -out ${dir}/cert.pem -days 1 -nodes -subj "/CN=agent.example" -addext "subjectAltName=DNS:agent.example"`,
    { stdio: 'pipe' },
  );
  const key = readFileSync(join(dir, 'key.pem'), 'utf8');
  const certPem = readFileSync(join(dir, 'cert.pem'), 'utf8');
  let connections = 0;
  const server = createHttpsServer({ key, cert: certPem }, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  server.on('connection', () => { connections++; });
  server.on('tlsClientError', () => { /* a refused handshake still counts as a connection */ });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    certPem,
    get connections() { return connections; },
    close: () => new Promise<void>((resolve) => {
      server.close(() => { rmSync(dir, { recursive: true, force: true }); resolve(); });
    }),
  };
}

test('01. both address classifiers refuse every special-purpose form', () => {
  for (const address of REFUSED) {
    eq(isProhibitedAddress(address).prohibited, true, `cross-agent classifier refuses ${JSON.stringify(address)}`);
    eq(isPrivateAddress(address), true, `document-fetch classifier refuses ${JSON.stringify(address)}`);
  }
});

test('02. both address classifiers allow public destinations', () => {
  for (const address of PUBLIC) {
    eq(isProhibitedAddress(address).prohibited, false, `cross-agent classifier allows ${address}`);
    eq(isPrivateAddress(address), false, `document-fetch classifier allows ${address}`);
  }
});

test('03. the two classifiers never disagree', () => {
  for (const address of [...REFUSED, ...PUBLIC]) {
    eq(
      isProhibitedAddress(address).prohibited,
      isPrivateAddress(address),
      `classifiers agree on ${JSON.stringify(address)}`,
    );
  }
});

test('04. card URI literals in embedded and special-purpose forms are refused', () => {
  for (const url of [
    'https://[::ffff:127.0.0.1]/card.json',
    'https://[::ffff:7f00:1]/card.json',
    'https://[0:0:0:0:0:ffff:7f00:0001]/card.json',
    'https://[64:ff9b::a9fe:a9fe]/card.json',
    'https://[2002:7f00:1::1]/card.json',
    'https://192.0.2.1/card.json',
    'https://198.51.100.1/card.json',
    'https://203.0.113.1/card.json',
    'https://[2001:db8::1]/card.json',
    'https://[3fff::1]/card.json',
    'https://[100::1]/card.json',
    'https://[::]/card.json',
    'https://0.0.0.0/card.json',
    'https://[ff02::1]/card.json',
    'https://localhost./card.json',
    'https://service.internal./card.json',
  ]) {
    eq(checkAgentUri(url).ok, false, `${url} refused`);
  }
  eq(checkAgentUri('https://93.184.216.34/card.json').ok, true, 'public IPv4 literal allowed');
  eq(checkAgentUri('https://[2606:4700:4700::1111]/card.json').ok, true, 'public IPv6 literal allowed');
});

test('05. card fetch: a refused DNS answer never reaches the transport', async () => {
  for (const address of REFUSED.filter((a) => a !== '')) {
    const proxy = await proxyFixture();
    try {
      const res = await fetchCardBytes('http://cards.example:8443/card.json', undefined, {
        lookup: lookupOf([address]).lookup,
        proxy: proxy.url,
        timeoutMs: 3000,
      });
      eq(res.ok, false, `card fetch refused for DNS answer ${address}`);
      eq(res.failure, 'permanent', `refusal is permanent for ${address}, got ${res.failure}: ${res.error}`);
      eq(proxy.connections, 0, `no connection attempted toward ${address}`);
    } finally {
      await proxy.close();
    }
  }
});

test('06. card fetch: refused literal destinations never reach a catching server', async () => {
  const catching = await catchingHttp();
  try {
    for (const host of [
      '[::ffff:127.0.0.1]',
      '[::ffff:7f00:1]',
      '[0:0:0:0:0:ffff:127.0.0.1]',
      '[64:ff9b::7f00:1]',
      '[2002:7f00:1::1]',
      '192.0.2.1',
      '[2001:db8::1]',
      '[100::1]',
      '0.0.0.0',
      '[::]',
    ]) {
      const before = catching.connections;
      const res = await fetchCardBytes(`http://${host}:${catching.port}/card.json`, undefined, { timeoutMs: 1500 });
      eq(res.ok, false, `literal ${host} refused`);
      eq(res.failure, 'permanent', `literal ${host} refusal is permanent, got ${res.failure}: ${res.error}`);
      eq(catching.connections, before, `catching server saw no connection for ${host}`);
    }
  } finally {
    await catching.close();
  }
});

test('07. card fetch: a mixed DNS answer set is refused whole', async () => {
  for (const answers of [
    ['93.184.216.34', '::ffff:7f00:1'],
    ['::ffff:7f00:1', '93.184.216.34'],
    ['2606:4700:4700::1111', '64:ff9b::a9fe:a9fe'],
    ['93.184.216.34', '192.0.2.1'],
  ]) {
    const proxy = await proxyFixture();
    try {
      const res = await fetchCardBytes('http://cards.example:8443/card.json', undefined, {
        lookup: lookupOf(answers).lookup,
        proxy: proxy.url,
        timeoutMs: 3000,
      });
      eq(res.ok, false, `mixed answers ${answers.join(', ')} refused`);
      eq(proxy.connections, 0, 'no connection attempted for a mixed answer set');
    } finally {
      await proxy.close();
    }
  }
});

test('08. card fetch: the connection is pinned to the validated public address', async () => {
  const proxy = await proxyFixture();
  try {
    let calls = 0;
    const rebinding = async () => {
      calls++;
      // A second resolution would substitute loopback; it must never happen.
      return calls === 1
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '127.0.0.1', family: 4 }];
    };
    const res = await fetchCardBytes('http://cards.example:8443/card.json', undefined, {
      lookup: rebinding,
      proxy: proxy.url,
      timeoutMs: 3000,
    });
    eq(res.ok, true, `public destination retrieved, got: ${res.error}`);
    eq(calls, 1, 'exactly one resolution: validation and connection share it');
    eq(proxy.targets[0], '93.184.216.34:8443', 'tunnel target is the validated address, not a re-resolved one');
    eq(proxy.hosts[0], 'cards.example:8443', 'Host header keeps the original hostname');
  } finally {
    await proxy.close();
  }
});

test('09. card fetch: public IPv6 destinations connect to the validated address', async () => {
  const proxy = await proxyFixture();
  try {
    const res = await fetchCardBytes('http://cards.example:8443/card.json', undefined, {
      lookup: lookupOf(['2606:4700:4700::1111']).lookup,
      proxy: proxy.url,
      timeoutMs: 3000,
    });
    eq(res.ok, true, `public IPv6 destination retrieved, got: ${res.error}`);
    eq(proxy.targets[0], '[2606:4700:4700::1111]:8443', 'tunnel target is the validated IPv6 address');
  } finally {
    await proxy.close();
  }
});

test('10. external POST: a refused DNS answer never reaches the transport', async () => {
  const catching = await catchingHttps();
  try {
    for (const address of [
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '0:0:0:0:0:ffff:7f00:0001',
      '127.0.0.1',
      '10.1.2.3',
      '169.254.169.254',
      '::1',
      'fd00::1',
      'fe80::1',
      '64:ff9b::7f00:1',
      '64:ff9b::a9fe:a9fe',
      '2002:7f00:1::1',
      '192.0.2.1',
      '2001:db8::1',
      '100::1',
      '240.0.0.1',
      '::',
    ]) {
      const before = catching.connections;
      const res = await postJsonPinned(`https://agent.example:${catching.port}/a2a`, '{"jsonrpc":"2.0"}', {
        lookup: lookupOf([address]).lookup,
        ca: catching.certPem,
        timeoutMs: 1500,
      });
      eq(res.ok, false, `POST refused for DNS answer ${address}`);
      eq(res.failure, 'permanent', `POST refusal is permanent for ${address}, got ${res.failure}: ${res.error}`);
      eq(catching.connections, before, `catching server saw no POST connection for ${address}`);
    }
  } finally {
    await catching.close();
  }
});

test('11. external POST: refused literals and mixed answers never connect', async () => {
  const catching = await catchingHttps();
  try {
    for (const url of [
      `https://[::ffff:127.0.0.1]:${catching.port}/a2a`,
      `https://[::ffff:7f00:1]:${catching.port}/a2a`,
      `https://[0:0:0:0:0:ffff:7f00:0001]:${catching.port}/a2a`,
      `https://[64:ff9b::7f00:1]:${catching.port}/a2a`,
      `https://192.0.2.1:${catching.port}/a2a`,
    ]) {
      const before = catching.connections;
      const res = await postJsonPinned(url, '{"jsonrpc":"2.0"}', { ca: catching.certPem, timeoutMs: 1500 });
      eq(res.ok, false, `POST literal ${url} refused`);
      eq(res.failure, 'permanent', `POST literal refusal is permanent, got ${res.failure}: ${res.error}`);
      eq(catching.connections, before, `catching server saw no POST connection for ${url}`);
    }
    const before = catching.connections;
    const mixed = await postJsonPinned(`https://agent.example:${catching.port}/a2a`, '{"jsonrpc":"2.0"}', {
      lookup: lookupOf(['93.184.216.34', '::ffff:7f00:1']).lookup,
      ca: catching.certPem,
      timeoutMs: 1500,
    });
    eq(mixed.ok, false, 'mixed DNS answers refused for POST');
    eq(catching.connections, before, 'no POST connection for a mixed answer set');
  } finally {
    await catching.close();
  }
});

test('12. external POST: one resolution only, a substituted answer cannot rebind', async () => {
  const catching = await catchingHttps();
  try {
    let calls = 0;
    const rebinding = async () => {
      calls++;
      return calls === 1
        ? [{ address: '::ffff:7f00:1', family: 6 }]
        : [{ address: '93.184.216.34', family: 4 }];
    };
    const res = await postJsonPinned(`https://agent.example:${catching.port}/a2a`, '{"jsonrpc":"2.0"}', {
      lookup: rebinding,
      ca: catching.certPem,
      timeoutMs: 1500,
    });
    eq(res.ok, false, 'the refused first answer decides the outcome');
    eq(calls, 1, 'exactly one resolution occurred');
    eq(catching.connections, 0, 'catching server saw no connection');
  } finally {
    await catching.close();
  }
});

test('13. document fetch: an embedded-loopback answer never connects', async () => {
  const catching = await catchingHttp();
  try {
    for (const address of ['::ffff:7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::1', '192.0.2.1']) {
      const before = catching.connections;
      const res = await secureFetchDocument(`http://cards.example:${catching.port}/card.json`, {
        resolve: async () => [address],
        timeoutMs: 1500,
      });
      eq(res.ok, false, `document fetch refused for ${address}`);
      if (!res.ok) eq(res.reason, 'host_resolves_private', `refusal reason for ${address}`);
      eq(catching.connections, before, `catching server saw no connection for ${address}`);
    }
  } finally {
    await catching.close();
  }
});

test('14. destination resolution normalises the address family from the address itself', async () => {
  const dest = await resolveCardDestination('https://cards.example/card.json', async () => [
    { address: '93.184.216.34', family: 6 },
    { address: '2606:4700:4700::1111', family: 4 },
  ]);
  eq(dest.ok, true, 'public answers accepted');
  if (dest.ok) {
    eq(dest.addresses[0]!.family, 4, 'IPv4 answer carries family 4');
    eq(dest.addresses[1]!.family, 6, 'IPv6 answer carries family 6');
  }
  const garbage = await resolveCardDestination('https://cards.example/card.json', async () => [
    { address: '0177.0.0.1', family: 4 },
  ]);
  eq(garbage.ok, false, 'a non-canonical address answer is refused');
  ok(true, 'family normalisation checked');
});

test('15. pinned GET refuses the same answers without a proxy in between', async () => {
  const catching = await catchingHttp();
  try {
    for (const address of ['::ffff:7f00:1', '::ffff:127.0.0.1', '64:ff9b::7f00:1']) {
      const before = catching.connections;
      const res = await httpGetPinned(`http://cards.example:${catching.port}/card.json`, {
        lookup: lookupOf([address]).lookup,
        timeoutMs: 1500,
      });
      eq(res.ok, false, `pinned GET refused for ${address}`);
      eq(res.failure, 'permanent', `pinned GET refusal is permanent for ${address}`);
      eq(catching.connections, before, `catching server saw no connection for ${address}`);
    }
  } finally {
    await catching.close();
  }
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log('ok   ' + name);
  } catch (e) {
    failed++;
    console.error('FAIL ' + name + ': ' + (e instanceof Error ? e.message : String(e)));
  }
}
console.log(`address-policy: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
