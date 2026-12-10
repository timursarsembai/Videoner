export const RESOLVE_BUDGET_MS = 150000;
export const CLEANUP_BUDGET_MS = 5000;

export function assertDeadline(deadline) {
  if (Date.now() >= deadline) throw new Error('REDDIT_CHALLENGE_TIMEOUT');
}

// Expiry rejects the caller, cancels browser/model work and keeps the resolver
// unavailable until that work actually settles. A stuck native/browser process
// is recovered by the HTTP supervisor rather than silently overlapping jobs.
export function withDeadline(operation, { ms, expire, onStuck, onDrain, cleanupMs = CLEANUP_BUDGET_MS }) {
  let timer, watchdog, expired = false;
  const work = Promise.resolve().then(operation);
  const finish = () => { clearTimeout(timer); clearTimeout(watchdog); if (expired) onDrain(); };
  work.then(finish, finish);
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      watchdog = setTimeout(onStuck, cleanupMs);
      try { expire(); } catch { /* Cancellation must not leak a raw error. */ }
      reject(new Error('REDDIT_CHALLENGE_TIMEOUT'));
    }, ms);
  });
  return Promise.race([work, timeout]);
}
