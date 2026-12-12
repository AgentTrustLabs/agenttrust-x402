/**
 * Credential failure limiter — regression tests.
 *
 * Failure keys are chosen by the caller (the runtime id in the presented
 * credential), so the key store must stay bounded under key rotation
 * without ever evicting a live failure window: evicting an active counter
 * would hand back the guesses the limiter exists to refuse.
 */
import { CredentialFailureLimiter } from '../src/pairing/runtimeAuth.js';
import { eq, ok, notOk } from './helpers.mjs';

const tests: Array<[string, () => void | Promise<void>]> = [];
const test = (name: string, fn: () => void | Promise<void>) => tests.push([name, fn]);

test('key rotation cannot grow the store past its bound', () => {
  const limiter = new CredentialFailureLimiter(10, 60_000, () => 1_000, 64);
  for (let i = 0; i < 100_000; i++) limiter.recordFailure(`rt:attacker-${i}`);
  ok(limiter.size <= 64, `store stays bounded (size ${limiter.size})`);
});

test('a live failure window is never evicted by key rotation', () => {
  const limiter = new CredentialFailureLimiter(3, 60_000, () => 1_000, 64);
  limiter.recordFailure('sign:rt_victim');
  limiter.recordFailure('sign:rt_victim');
  limiter.recordFailure('sign:rt_victim');
  ok(limiter.isLimited('sign:rt_victim'), 'victim key is limited before the flood');
  for (let i = 0; i < 100_000; i++) limiter.recordFailure(`sign:rt_flood-${i}`);
  ok(limiter.isLimited('sign:rt_victim'), 'victim key is still limited after the flood');
  ok(limiter.size <= 64, `store stays bounded (size ${limiter.size})`);
});

test('new keys fail closed while the store is full of live windows', () => {
  const limiter = new CredentialFailureLimiter(10, 60_000, () => 1_000, 4);
  for (let i = 0; i < 4; i++) limiter.recordFailure(`rt:key-${i}`);
  ok(limiter.isLimited('rt:brand-new'), 'a new key is refused rather than evicting a live window');
  notOk(limiter.isLimited('rt:key-0'), 'an existing key below the failure cap is not limited');
});

test('expired windows are swept and new keys are admitted again', () => {
  let now = 1_000;
  const limiter = new CredentialFailureLimiter(10, 60_000, () => now, 4);
  for (let i = 0; i < 4; i++) limiter.recordFailure(`rt:key-${i}`);
  ok(limiter.isLimited('rt:brand-new'), 'full store refuses a new key');
  now += 61_000;
  notOk(limiter.isLimited('rt:brand-new'), 'after expiry a new key is admitted');
  limiter.recordFailure('rt:brand-new');
  notOk(limiter.isLimited('rt:brand-new'), 'one failure does not limit the new key');
  ok(limiter.size <= 4, `store stays bounded (size ${limiter.size})`);
});

test('an expired window restarts its count instead of accumulating', () => {
  let now = 1_000;
  const limiter = new CredentialFailureLimiter(3, 60_000, () => now, 64);
  limiter.recordFailure('rt:key');
  limiter.recordFailure('rt:key');
  now += 61_000;
  limiter.recordFailure('rt:key');
  notOk(limiter.isLimited('rt:key'), 'count restarted after expiry');
});

test('concurrent failures against one key all count', async () => {
  const limiter = new CredentialFailureLimiter(10, 60_000, () => 1_000, 64);
  await Promise.all(
    Array.from({ length: 10 }, async () => {
      await Promise.resolve();
      limiter.recordFailure('sign:rt_target');
    }),
  );
  ok(limiter.isLimited('sign:rt_target'), 'ten concurrent failures limit the key');
});

test('a legitimate key below the cap keeps working during a flood', () => {
  const limiter = new CredentialFailureLimiter(10, 60_000, () => 1_000, 64);
  limiter.recordFailure('rt:legit');
  for (let i = 0; i < 100_000; i++) limiter.recordFailure(`rt:flood-${i}`);
  notOk(limiter.isLimited('rt:legit'), 'existing legitimate key is not limited');
  limiter.reset('rt:legit');
  // The freed slot is taken by the next flood key. After a success the
  // legitimate key has left the store; while the store stays full of
  // live flood windows a returning key is refused until those windows
  // expire. That bounded refusal is the accepted cost of never evicting
  // a live window.
  limiter.recordFailure('rt:flood-refill');
  ok(limiter.isLimited('rt:legit'), 'returning key waits for flood windows to expire');
});

test('the default bound is finite', () => {
  const limiter = new CredentialFailureLimiter();
  for (let i = 0; i < 20_000; i++) limiter.recordFailure(`rt:key-${i}`);
  ok(limiter.size <= 4096, `default store stays bounded (size ${limiter.size})`);
});

let passed = 0;
let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}`);
    console.log(`     ${e instanceof Error ? e.message : e}`);
  }
}
console.log(`\ncredential-failure-limiter: ${passed}/${passed + failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
