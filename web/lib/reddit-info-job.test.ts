import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitForRedditInfo } from './reddit-info-job';

test('a slow metadata job completes through short polls without a long HTTP request', async () => {
  let elapsed = 0, calls = 0;
  const result = await waitForRedditInfo(async () => {
    calls++;
    return elapsed < 145000 ? { state: 'pending' as const } : { state: 'completed' as const, result: { id: 'post' } };
  }, { now: () => elapsed, wait: async ms => { elapsed += ms; } });
  assert.deepEqual(result, { id: 'post' });
  assert.ok(calls > 25 && calls < 40);
});

test('job failures preserve the adult-content message for existing translations', async () => {
  await assert.rejects(waitForRedditInfo(async () => ({ state: 'failed', message: 'Adult content: blocked', statusCode: 400 })),
    error => (error as { message: string }).message === 'Adult content: blocked');
});

test('polling stops when a job never finishes', async () => {
  let elapsed = 0;
  await assert.rejects(waitForRedditInfo(async () => ({ state: 'pending' }), {
    now: () => elapsed, wait: async ms => { elapsed += ms; },
  }), error => (error as { statusCode: number }).statusCode === 504);
  assert.equal(elapsed, 175000);
});

test('the initial request consumes the same deadline and the last poll gets only remaining time', async () => {
  let elapsed = 20000; const limits: number[] = [];
  await assert.rejects(waitForRedditInfo(async limit => { limits.push(limit); return { state: 'pending' }; }, {
    deadline: 175000, now: () => elapsed, wait: async ms => { elapsed += ms; },
  }), e => (e as { message: string }).message === 'Reddit request timed out');
  assert.equal(elapsed, 175000); assert.ok(limits.at(-1)! < 20000);
});

test('a poll that never returns is bounded by the overall deadline', async () => {
  await assert.rejects(waitForRedditInfo(() => new Promise(() => {}), {
    deadline: Date.now() + 20,
  }), e => (e as { statusCode: number }).statusCode === 504);
});

test('a temporary polling rate limit does not abandon the running job', async () => {
  let calls = 0, elapsed = 0;
  const result = await waitForRedditInfo(async () => {
    if (++calls === 1) throw { statusCode: 429 };
    return { state: 'completed', result: 'ready' };
  }, { now: () => elapsed, wait: async ms => { elapsed += ms; } });
  assert.equal(result, 'ready'); assert.equal(elapsed, 3000);
});
