import { browserErrorCategory } from './browser-error.mjs';

export const NETWORK_COUNTERS = ['requests', 'localLimit', 'localPolicy',
  'redditDenied', 'challengeDenied', 'otherDenied', 'otherFailed', 'localFailed'];

// Request objects are weakly held; no URL, header, response body or raw error
// is retained. The existing routing policy and 240-request ceiling are unchanged.
export class PageNetworkTrace {
  constructor({ page, slot, onEvent }) {
    this.slot = slot; this.onEvent = onEvent;
    this.state = Object.fromEntries(NETWORK_COUNTERS.map(key => [key, 0]));
    this.local = new WeakSet();
    page.on?.('response', response => {
      try {
        const status = response.status();
        if (status !== 403 && status !== 429) return;
        const host = new URL(response.url()).hostname;
        const group = host === 'www.reddit.com' ? 'redditDenied'
          : /(^|\.)(google\.com|gstatic\.com|recaptcha\.net)$/.test(host) ? 'challengeDenied' : 'otherDenied';
        this.bump(group);
      } catch { /* Observability cannot interrupt a request. */ }
    });
    page.on?.('requestfailed', request => {
      try {
        this.bump(this.local.has(request) ? 'localFailed' : 'otherFailed');
        if (!this.local.has(request)) {
          onEvent({ stage: 'network-failure', category: browserErrorCategory({ message: request.failure()?.errorText }) });
        }
      } catch { /* Never log the original failure. */ }
    });
  }

  bump(key) {
    this.state[key] = Math.min(1000000, this.state[key] + 1);
    try { this.onEvent({ stage: 'network-state', slot: this.slot, ...this.state }); } catch { /* Diagnostics only. */ }
  }

  route(route, page) {
    const request = route.request(), host = new URL(request.url()).hostname;
    const main = request.isNavigationRequest() && request.frame() === page.mainFrame();
    const type = request.resourceType();
    const challengeImage = /(^|\.)(google\.com|gstatic\.com|recaptcha\.net)$/.test(host);
    this.bump('requests');
    const limit = this.state.requests > 240;
    const policy = (main && host !== 'www.reddit.com') || type === 'media' || type === 'font' ||
      host === 'v.redd.it' || (type === 'image' && !challengeImage);
    if (limit || policy) {
      this.local.add(request);
      this.bump(limit ? 'localLimit' : 'localPolicy');
      return route.abort();
    }
    return route.continue();
  }
}
