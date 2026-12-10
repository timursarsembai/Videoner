# Reddit deadlines and diagnostics, December 10, 2026

## Evidence and limits of diagnosis

The deployed resolver source matched the inspected checkout. Four failures
showed different paths, not a confirmed single proxy failure:

- 2080c992e884: seven rounds, two rejected answers; final submission at 130 s,
  then no post or visible next challenge until the 202 s deadline.
- 7ab202bfc9a4: final submission at 98 s, followed by waiting until 206 s.
- ece7cc24d609: retry at 136 s, first detector operation at 158 s, leaving
  about 42 s of the original 200 s budget. CPU quota was one core; 267 memory
  max events occurred during the request, without OOM. That supports resource
  pressure but does not measure its exact contribution to inference latency.
- bf1bdd618ad6: second browser/navigation succeeded; a raw exception after
  waiting-widget was replaced by REDDIT_UNAVAILABLE. Its exact original
  exception was not retained and cannot be reconstructed from this trace.

The available December 7–10 trace sample contained 3 successes in 7 attempts.
It is not a representative reliability estimate. No new live proxy requests
were used to diagnose historical failures.

## Candidate behavior

- One 150 s resolver budget includes all sessions, retries and crossposts.
  A timer cancels browser/model work, rejects late results, and prevents an
  expired result from entering the metadata cache.
- No visible challenge/post after clicking for 25 s produces a bounded stalled
  state. The existing limit of one retry remains; a retry still requires at
  least 60 s left in the original budget.
- Cancellation retains a drain gate until work settles. If browser/native work
  remains stuck for 5 s, the dedicated resolver exits 1 so its existing Docker
  restart policy recovers it. The main API has no new resolver dependency.
- Browser closure is itself bounded. A browser returned by a late launch is
  closed rather than retained. Adult/private refusal behavior stays separate.
- Browser errors are classified as timeout, closed, selector, network or other.
  Only allowlisted categories are logged; never raw messages/stacks/addresses.
  A checkbox-click-start event distinguishes waiting from an actual click error.
- Split-grid/classify load only their needed tile module. Heavy detector imports
  remain lazy. Model weights, prediction settings and thresholds are unchanged.
- Plugin HTTP wait: 165 s. Bot/client metadata deadline: 175 s. The website's
  initial job-creation request and its polling share one deadline; individual
  polls and backoff sleeps are bounded by the remaining time. The bot keeps
  its timer active through the Reddit response body as well as response headers.
- Resolver/transport timeouts propagate as `Reddit request timed out`, recording
  TIMEOUT rather than SERVER_BLOCKED. Adult filtering runs before user-facing
  error mapping. The dedicated timeout text is present in all 46 languages.

No API integration, cookie/proxy-secret changes, memory/CPU limit changes,
blog publication or deployment is included.

## Validation

The offline classifier check used the same deployed runtime and cached model
weights with a fixed synthetic image. Old/new result SHA-256 digests matched:
`fa091c71b5d9eef30b3e85b00ed00efdab14a3e31711c1b398706faf4a1af799`.
Split/classify total was 2506 ms before and 1238 ms after in one local run.
This modest cold-start microbenchmark does not establish a CAPTCHA success rate.

An isolated network-disabled HTTP container exercised adult refusal, a hanging
resolution, a subsequent busy request, and the real supervisor exit after
cleanup timeout. It preserved adult refusal, returned timeout promptly with an
accelerated test budget, and exited 1 for recovery. Production was untouched.

The pre-existing transcription test also failed on unchanged main: twenty
setImmediate turns could finish before filesystem cleanup completed, asserting
before the asynchronous job settled. Only its test wait was made I/O-aware;
transcription implementation was not changed.

## Owner-approved release and acceptance plan

Deployment requires a fresh explicit owner approval. Before deployment verify
that no other deployment owns the shared build lock; preserve previous images
and create service-specific rollback instructions. Deploy only from the main
checkout. Build/verify API and resolver, drain downloads before replacing API,
then bot and web separately, monitoring host memory (stop at 500 MiB available).
No schema migration is required by these changes. Reload nginx after API
replacement as the standard deployment script does.

After deployment, test at least 10 different public, accessible, non-adult
posts, with 30–60 s pauses and no metadata-cache hits. Include sound/silent
video, different DASH layouts, and crossposts. Record metadata success and
actual media success separately, expected audio, elapsed time and error code.
Report N/10 and all failures, including the supplied iPad post. Confirm failure
responses stay within 175 s and safe diagnostic categories contain no secrets.
Do not claim restored stability from one successful post. If verification
fails, use the saved images to roll back the affected services; do not remove
production volumes or expose credentials.

Final checks: 58/58 resolver tests; Prisma generate, server build type check and
213/213 server tests; bot type check and 92/92 tests; website type check and
27/27 tests across root and nested test files; 9/9 Python plugin tests.
Both translation maps contain all 46 supported languages. Source diff checks
passed. These are pre-deployment checks, not a live Reddit success-rate sample.
