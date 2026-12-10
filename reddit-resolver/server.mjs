import http from 'node:http';
import { startDisplay } from './display.mjs';
import { RedditResolver } from './resolver.mjs';
import { resolverEvent, traceResolution } from './diagnostics.mjs';

// Never serve requests while the browser's display is unavailable. Docker's
// restart policy restores the whole process if Xvfb dies after startup.
const xvfb = await startDisplay({ onLost: () => {
  console.error(JSON.stringify({ event: 'display-lost', code: 'REDDIT_DISPLAY_UNAVAILABLE' }));
  process.exit(1);
} }).catch(() => {
  console.error(JSON.stringify({ event: 'display-start-failed', code: 'REDDIT_DISPLAY_UNAVAILABLE' }));
  process.exit(1);
});
const display = xvfb.display;
const resolver = new RedditResolver({ display, onEvent: resolverEvent, onStuck: () => {
  console.error(JSON.stringify({ event: 'resolver-recovery', code: 'REDDIT_CLEANUP_TIMEOUT' }));
  process.exit(1);
} });
const reply = (res, status, data) => {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
};
const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') return reply(res, xvfb.isReady() ? 200 : 503, { ok: xvfb.isReady() });
  if (req.method !== 'POST' || req.url !== '/resolve') return reply(res, 404, { ok: false });
  let body = '';
  try {
    for await (const chunk of req) {
      body += chunk;
      if (Buffer.byteLength(body) > 4096) return reply(res, 413, { ok: false, code: 'REDDIT_INVALID_URL' });
    }
    const input = JSON.parse(body);
    if (typeof input.url !== 'string' || input.url.length > 2048) throw new Error('REDDIT_INVALID_URL');
    const media = await traceResolution(() => resolver.resolve(input.url));
    reply(res, 200, { ok: true, media });
  } catch (error) {
    // Never log raw browser errors: authenticated proxy URLs may occur there.
    const code = /^REDDIT_[A-Z_]+$/.test(error?.message || '') ? error.message : 'REDDIT_UNAVAILABLE';
    console.warn(JSON.stringify({ event: 'resolve-failed', code }));
    reply(res, code === 'REDDIT_INVALID_URL' ? 400 : 200, { ok: false, code });
  }
});
server.requestTimeout = 240000;
server.listen(Number(process.env.PORT || 4418), '0.0.0.0');
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
  server.close(); await resolver.shutdown(); xvfb.stop(); process.exit(0);
});
