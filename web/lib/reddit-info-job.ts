type Job<T> = { state: 'pending' | 'completed' | 'failed'; result?: T; message?: string; statusCode?: number };

export const REDDIT_INFO_WAIT_MS = 175000;
const timeoutError = () => ({ message: 'Reddit request timed out', statusCode: 504 });

export async function waitForRedditInfo<T>(poll: (timeoutMs: number) => Promise<Job<T>>, {
  now = Date.now, wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
  deadline = now() + REDDIT_INFO_WAIT_MS,
} = {}): Promise<T> {
  const started = now();
  let transientErrors = 0;
  while (now() < deadline) {
    let job: Job<T>;
    try {
      const remaining = Math.min(20000, deadline - now());
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        job = await Promise.race([poll(remaining), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(timeoutError()), remaining);
        })]);
      } finally { clearTimeout(timer); }
      if (now() >= deadline) throw timeoutError();
      transientErrors = 0;
    } catch (error) {
      const status = (error as { statusCode?: number })?.statusCode;
      if (++transientErrors <= 3 && (status === 429 || status === undefined || status >= 500)) {
        await wait(Math.max(0, Math.min(3000 * transientErrors, deadline - now())));
        continue;
      }
      throw error;
    }
    if (job.state === 'completed' && job.result !== undefined) return job.result;
    if (job.state === 'failed') throw { message: job.message || 'Reddit server access unavailable', statusCode: job.statusCode || 400 };
    await wait(Math.min(now() - started < 30000 ? 3000 : 6000, deadline - now()));
  }
  throw timeoutError();
}
