import { spawn } from 'node:child_process';

// Let Xvfb choose an unused display; fixed display locks survive container restarts.
// The displayfd notification is written only after the X server is ready.
export function startDisplay({ launch = spawn, timeoutMs = 30000, onLost = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    let child, ready = false, stopped = false, value = '', timer;
    const stop = () => { stopped = true; child?.kill(); };
    const failed = () => {
      clearTimeout(timer);
      if (stopped) return;
      if (ready) { stopped = true; onLost(); }
      else { stop(); reject(new Error('REDDIT_DISPLAY_UNAVAILABLE')); }
    };
    try {
      child = launch('Xvfb', ['-displayfd', '3', '-screen', '0', '1280x900x24', '-nolisten', 'tcp'],
        { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
      timer = setTimeout(failed, timeoutMs);
      child.once('error', failed);
      child.once('exit', failed);
      child.stdio[3].on('error', failed);
      child.stdio[3].on('data', chunk => {
        if (ready || stopped) return;
        value += chunk.toString();
        if (value.length > 32) return failed();
        if (!value.includes('\n')) return;
        if (!/^\d+\n$/.test(value)) return failed();
        clearTimeout(timer);
        ready = true;
        resolve({ display: `:${Number(value.trim())}`, isReady: () => ready && !stopped, stop });
      });
    } catch { failed(); }
  });
}
