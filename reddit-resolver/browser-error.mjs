const CATEGORIES = new Set(['timeout', 'closed', 'selector', 'network', 'other']);
export { CATEGORIES as BROWSER_ERROR_CATEGORIES };

// Read raw errors only to classify them. Never retain/log messages, URLs,
// stacks, proxy hosts or credentials, even when the error has a safe-looking name.
export function browserErrorCategory(error) {
  const text = String(error?.message || '');
  if (error?.name === 'TimeoutError' || /Timeout \d+ms exceeded|timed out/i.test(text)) return 'timeout';
  if (/Target.*closed|page.*closed|context.*closed|browser.*closed|crash/i.test(text)) return 'closed';
  if (/strict mode violation|not attached|not visible|not stable/i.test(text)) return 'selector';
  if (/net::ERR_|ECONN|ENOTFOUND|EAI_AGAIN/i.test(text)) return 'network';
  return 'other';
}
