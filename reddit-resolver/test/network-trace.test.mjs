import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PageNetworkTrace } from '../network-trace.mjs';
import { ResolveTrace } from '../diagnostics.mjs';

function fixture() {
  const page = new EventEmitter(), frame = {};
  page.mainFrame = () => frame;
  const trace = new ResolveTrace();
  const network = new PageNetworkTrace({ page, slot: 1, onEvent: e => trace.record(e) });
  const request = (url, type = 'script', main = false) => ({
    url: () => url, resourceType: () => type, isNavigationRequest: () => main,
    frame: () => frame, failure: () => ({ errorText: 'net::ERR_CONNECTION_RESET https://user:secret@private.invalid' }),
  });
  const route = request => network.route({ request: () => request, abort: () => 'abort', continue: () => 'continue' }, page);
  return { page, trace, network, request, route };
}

test('diagnostics preserve existing routing decisions and distinguish local aborts', () => {
  const f = fixture();
  for (const [url, type, main, expected] of [
    ['https://www.reddit.com/comments/abc123/', 'document', true, 'continue'],
    ['https://elsewhere.invalid/', 'document', true, 'abort'],
    ['https://v.redd.it/example/DASH_720.mp4', 'fetch', false, 'abort'],
    ['https://www.redditstatic.com/font.woff', 'font', false, 'abort'],
    ['https://i.redd.it/example.png', 'image', false, 'abort'],
    ['https://www.google.com/image', 'image', false, 'continue'],
    ['https://www.google.com.evil.invalid/image', 'image', false, 'abort'],
    ['https://www.gstatic.com/script.js', 'script', false, 'continue'],
    ['https://www.recaptcha.net/image', 'image', false, 'continue'],
    ['https://www.reddit.com/video', 'media', false, 'abort'],
  ]) {
    const r = f.request(url, type, main);
    assert.equal(f.route(r), expected);
    if (expected === 'abort') f.page.emit('requestfailed', r);
  }
  assert.equal(f.network.state.localPolicy, 6);
  assert.equal(f.network.state.localFailed, 6);
  assert.equal(f.network.state.otherFailed, 0);
});

test('240-request ceiling is unchanged and separately observable', () => {
  const f = fixture();
  for (let i = 0; i < 240; i++) assert.equal(f.route(f.request('https://www.reddit.com/script')), 'continue');
  assert.equal(f.route(f.request('https://www.reddit.com/script')), 'abort');
  assert.equal(f.network.state.localLimit, 1);
  assert.equal(f.network.state.localPolicy, 0);
  assert.equal(f.trace.finish().network[0].requests, 241);
});

test('remote status and failure diagnostics never retain URLs or raw errors', () => {
  const f = fixture();
  for (const [url, status] of [
    ['https://www.reddit.com/?token=secret', 403],
    ['https://www.google.com/?token=secret', 429],
    ['https://other.invalid/?token=secret', 403],
    ['https://www.reddit.com/?token=secret', 200],
  ]) f.page.emit('response', { url: () => url, status: () => status });
  f.page.emit('requestfailed', f.request('https://user:secret@private.invalid/'));
  const result = f.trace.finish();
  assert.equal(result.network[0].redditDenied, 1);
  assert.equal(result.network[0].challengeDenied, 1);
  assert.equal(result.network[0].otherDenied, 1);
  assert.equal(result.network[0].otherFailed, 1);
  assert.equal(result.stages.at(-1).category, 'network');
  assert.doesNotMatch(JSON.stringify(result), /secret|private\.invalid|token|https:/);
});

test('network snapshots stay bounded, survive stage eviction and reject unknown fields', () => {
  const trace = new ResolveTrace();
  for (let slot = 1; slot <= 100; slot++) trace.record({ stage: 'network-state', slot,
    requests: 240, localLimit: -1, redditDenied: 'secret', raw: 'secret' });
  for (let i = 0; i < 100; i++) trace.record({ stage: i % 2 ? 'detect-start' : 'detect-done' });
  const result = trace.finish();
  assert.equal(result.network.length, 8);
  assert.equal(result.network[0].requests, 240);
  assert.equal(result.network[0].localLimit, undefined);
  assert.equal(result.network[0].redditDenied, undefined);
  assert.doesNotMatch(JSON.stringify(result), /secret|raw/);
  assert.equal(result.stages.length, 32);
});

test('refusal and retry reasons are allowlisted instead of copying arbitrary messages', () => {
  const trace = new ResolveTrace();
  trace.record({ stage: 'page-refusal', reason: 'REDDIT_NETWORK_BLOCKED', text: 'secret' });
  trace.record({ stage: 'proxy-session-retry', reason: 'secret' });
  const result = trace.finish();
  assert.equal(result.stages[0].reason, 'REDDIT_NETWORK_BLOCKED');
  assert.equal(result.stages[1].reason, undefined);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
});
