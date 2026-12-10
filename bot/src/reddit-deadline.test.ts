import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, friendlyError } from './helpers.js';
import { LANGS, redditTimeout } from './i18n.js';

test('Reddit timeout is translated in all bot languages without blaming private or adult posts', () => {
  for (const code of LANGS) {
    assert.ok(redditTimeout[code]);
    assert.equal(friendlyError('Reddit request timed out', code), redditTimeout[code]);
  }
});

test('Reddit deadline also covers a response body that never completes', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url, init) => ({
    json: () => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    }), ok: true, status: 200,
  })) as typeof fetch;
  try {
    await assert.rejects(api('/info', { url: 'https://www.reddit.com/comments/abc123/' }, { timeoutMs: 20 }), /Reddit request timed out/);
  } finally { globalThis.fetch = original; }
});
