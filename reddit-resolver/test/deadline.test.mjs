import test, { mock } from 'node:test';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { withDeadline } from '../deadline.mjs';
import { RedditResolver } from '../resolver.mjs';
import { browserErrorCategory } from '../browser-error.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a budget expiry returns promptly, cancels work and drains its late result', async () => {
  let release, cancelled = 0, drained = 0;
  const pending = withDeadline(() => new Promise(resolve => { release = resolve; }), {
    ms: 20, expire: () => { cancelled++; }, onDrain: () => { drained++; },
    onStuck: () => assert.fail('work should drain before recovery'),
  });
  await assert.rejects(pending, /REDDIT_CHALLENGE_TIMEOUT/);
  assert.equal(cancelled, 1); assert.equal(drained, 0);
  release('late'); await wait(5);
  assert.equal(drained, 1);
});

test('expired resolver work cannot populate cache or overlap the next request', async () => {
  const resolver = new RedditResolver({ budgetMs: 20 });
  let release, cancelled = 0;
  resolver.inference.fail = () => { cancelled++; };
  resolver.resolvePost = () => new Promise(resolve => { release = resolve; });
  await assert.rejects(resolver.resolve('https://www.reddit.com/comments/abc123/'), /CHALLENGE_TIMEOUT/);
  assert.equal(cancelled, 1); assert.equal(resolver.draining, true);
  resolver.cooldownUntil = 0;
  await assert.rejects(resolver.resolve('https://www.reddit.com/comments/abc124/'), /BUSY/);
  release({ id: 'abc123' }); await wait(5);
  assert.equal(resolver.cache.size, 0); assert.equal(resolver.draining, false);
  assert.equal(resolver.inference.leases, 0); await resolver.shutdown();
});

test('browser errors are classified without retaining their sensitive text', () => {
  const secret = 'http://user:password@private-host.test:12';
  for (const [message, category] of [
    [`Timeout 5000ms exceeded ${secret}`, 'timeout'], [`Target page, context or browser has been closed ${secret}`, 'closed'],
    [`strict mode violation ${secret}`, 'selector'], [`net::ERR_PROXY_CONNECTION_FAILED ${secret}`, 'network'],
    [secret, 'other'],
  ]) assert.equal(browserErrorCategory(new Error(message)), category);
});

test('work stuck after cancellation triggers bounded supervisor recovery', async () => {
  let release, recovered = 0;
  const pending = withDeadline(() => new Promise(resolve => { release = resolve; }), {
    ms: 10, cleanupMs: 20, expire: () => {}, onDrain: () => {}, onStuck: () => { recovered++; },
  });
  await assert.rejects(pending, /CHALLENGE_TIMEOUT/);
  await wait(35); assert.equal(recovered, 1);
  release(); await wait(5);
});

test('a browser launched after expiry is closed rather than retained or cached', async () => {
  let closed = 0;
  mock.method(chromium, 'launch', async () => {
    await wait(70);
    return { close: async () => { closed++; } };
  });
  const resolver = new RedditResolver({ budgetMs: 20, proxy: 'http://unit:unit@example.invalid:1' });
  try {
    await assert.rejects(resolver.resolve('https://www.reddit.com/comments/abc123/'), /CHALLENGE_TIMEOUT/);
    await wait(100);
    assert.equal(closed, 1); assert.equal(resolver.browser, null);
    assert.equal(resolver.draining, false); assert.equal(resolver.cache.size, 0);
  } finally { mock.restoreAll(); await resolver.shutdown(); }
});
