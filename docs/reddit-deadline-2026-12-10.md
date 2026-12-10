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

## Post-deployment acceptance: 2026-12-10 UTC

Owner-approved release `5be6ecc` was deployed from the main checkout to API,
resolver, bot and website. Previous service images and service-specific rollback
instructions were saved privately. No schema migration was needed.

Ten different candidate public posts were tested sequentially between 10:47 and
11:18 UTC, with 35-second pauses, alternating synchronous API requests and the
website-style asynchronous job flow. None used cached metadata. Their actual
media eligibility could not be established because no post metadata was obtained.

**Metadata: 0/10. Complete media downloads: 0/10. Downloading is not restored.**

| Post | Request mode | Observed seconds | Resolver result |
| --- | --- | ---: | --- |
| 1xxc74w | sync | 153.3 | REDDIT_CHALLENGE_TIMEOUT |
| 1x8ihpa | async | 158.3 | REDDIT_CHALLENGE_TIMEOUT |
| 1xxg5y3 | sync | 153.5 | REDDIT_CHALLENGE_TIMEOUT |
| 1uxot5b | async | 159.7 | REDDIT_CHALLENGE_TIMEOUT |
| 1un1bkl | sync | 154.7 | REDDIT_CHALLENGE_TIMEOUT |
| 1uhhn20 | async | 155.0 | REDDIT_CHALLENGE_TIMEOUT |
| 1uq6q71 | sync | 136.8 | REDDIT_NETWORK_BLOCKED |
| 1ujf7fd | async | 153.6 | REDDIT_CHALLENGE_TIMEOUT |
| 1usdv0m | sync | 62.2 | REDDIT_NETWORK_BLOCKED |
| 1egl14d | async | 159.8 | REDDIT_CHALLENGE_TIMEOUT |

Eight requests exhausted the 150-second resolver budget; two encountered
`REDDIT_NETWORK_BLOCKED`. End-to-end observed failures took 62.2–159.9 seconds,
below the 175-second client limit and the requested three-minute ceiling.
Both request modes returned handled errors. No request reached media acquisition,
so sound, DASH layouts, crosspost resolution, CDN download and public file delivery
remain unverified in this live sample.

Browser startup succeeded in every case (one initial network error recovered on
retry). Challenge rounds and verification submissions occurred, but access to the
post was never obtained. The supplied iPad case spent approximately 55 seconds
in heavy detection and submitted its final verification around second 144; the
shared budget expired at second 150. This identifies where time went, but does
not prove that adding CPU or extending the deadline would make verification pass.
The two network-blocked responses do not establish that the proxy itself failed.

One resolver recovery event, `REDDIT_CLEANUP_TIMEOUT`, caused its supervised restart
after the fourth case. It recovered to healthy and served subsequent attempts.
Its container reports one restart and no OOM kill; API, bot and website report
zero restarts and retained the deployed images. The main API remained running.

At the final check the website returned HTTP 200 inside its container. A direct
public request from this host received HTTP 403, so external website accessibility
is not certified by that check. No public media URL was available to test.

The release delivers bounded waiting, error classification and recovery, not a
working Reddit download path. It remains deployed because this sample establishes
continued access failure, not a regression against a contemporaneous old-image
baseline. No further rollout or resource change was performed. Previous images
remain available for an owner-directed rollback. Follow-up should distinguish
access rejection from inference cost before proposing another change; do not
promise that proxy rotation, more CPU or longer waits will restore access.

Private acceptance checkpoints, full structured traces and deployment logs are
stored outside Git. Only public post identifiers and aggregate diagnostics are
recorded here.


## Follow-up diagnostic candidate (not deployed)

The ten-case traces show CPU quota throttling, no memory-limit events and no OOM
kills. Retained heavy-detection durations range from 16.9 to 54.9 seconds. Some
older steps were evicted by the existing 32-step trace bound, so those durations
are not a complete distribution. CPU throttled time is a cgroup counter, not an
additive wall-time breakdown or proof that extra CPUs would restore access.

The browser routing policy already enforces a 240-request ceiling per page.
Previous traces did not record whether that ceiling was reached, making it
impossible to distinguish intentional local request aborts from other failures.
A diagnostic candidate now records bounded per-page numeric counters for routed
requests, ceiling aborts, policy aborts, HTTP 403/429 by fixed host group and
request failures initiated by our filter versus other browser failures. Other
failures can include cancellation or navigation, not just remote/proxy faults.
No URLs, headers, raw errors or bodies are retained. Up to eight snapshots survive
the rolling stage window and remain available on a deadline failure.

Page refusal events and retry reasons use the existing error-code allowlist.
They identify whether refusal came from the main page or CAPTCHA frame without
logging the page text. Host-group HTTP denials can be unrelated subresources;
they alone do not prove that the main post was blocked.

Routing decisions, ceiling, deadlines, model weights, proxy settings and adult
filtering are unchanged. Only the resolver candidate is changed. All 63 resolver
tests passed in a network-disabled temporary container using the deployed image
and candidate source mounts. These tests cover routing equivalence, the ceiling,
separation of local aborts, bounded snapshots, and secret exclusion.


An isolated diagnostic attempt on the supplied iPad post at 20:43 UTC failed
with `REDDIT_NETWORK_BLOCKED` after 135.2 seconds. It routed 26 requests: zero
ceiling aborts, two normal policy aborts, one Reddit-host HTTP 403, zero
challenge-host HTTP 403/429, and one other request failure. The main page then
matched the existing network-security refusal detector after verification was
submitted. This rules out the local 240-request ceiling in this attempt; it
does not identify whether reputation, browser signals, or verification quality
caused the remote decision. A 403 from a Reddit host alone cannot identify the
originating infrastructure or establish that a proxy transport is defective.

This one-off container used the production image plus diagnostic source mounts,
1 CPU and 1900 MiB RAM. Swap was disabled for the temporary container, unlike
production's 3800 MiB total memory-plus-swap allowance. It recorded 667 memory
limit events and no OOM kills. Its 60.4-second heavy-detection time must therefore
not be treated as a like-for-like production performance measurement. No running
production service was replaced, and this eleventh attempt is separate from the
ten-case acceptance sample above. The result remains unsuccessful.


A separate offline YOLOS detector microbenchmark used the same deployed image,
450×450 synthetic image, 1900 MiB RAM and the production 3800 MiB total
memory-plus-swap allowance. Each CPU setting used a fresh container and two runs:

| CPU quota | First detection | Second detection |
| --- | ---: | ---: |
| 1 CPU | 40.858 s | 27.891 s |
| 2 CPUs | 35.893 s | 19.912 s |

Two CPUs reduced these timings by about 12% and 29%, respectively, not twofold.
All outputs were identical empty detections, so this measures execution cost,
not model quality, challenge accuracy or successful access. No runtime resource
limits were changed. It is not evidence that more CPUs alone will restore Reddit.


A second isolated iPad attempt used 2 CPUs and the production memory/swap
allowances. It failed after 54.3 seconds, with a network-security refusal on
both the initial GB session and the US retry. Each session produced one
Reddit-host HTTP 403 after a verification submission. Request counts were 24
and 25; neither reached the local ceiling. Only fast 9-tile classification was
needed (0.78 s and 0.70 s); heavy detection did not run. Memory-limit events and
OOM kills were zero. This demonstrates that slow heavy detection is not the
only obstacle, and CPU increases alone do not guarantee access. Submission is
not evidence of an accepted challenge; the traces do not expose Reddit's reason
for the security decision. These two isolated attempts are not a controlled
CPU-success comparison because proxy sessions and challenges differ.

Sticky-address checks made three small external IP-observation requests per
fresh GB/US session, with connection-close headers and two hostnames. All three
observations agreed within each session. No addresses were printed or persisted.
This sample does not show rotating addresses, but cannot prove what exit address
Reddit saw or exclude later proxy changes.

Current ISP routes were also checked because the old refusal predates recent
YouTube proxy replacements. One public JSON metadata request for the supplied
post was attempted directly and through each of three current HTTP ISP proxies.
All four returned HTTP 403; none returned verifiable post metadata. No media was
requested, no cookies were used and proxy configurations were not changed.

The diagnostic candidate was reviewed, all 63 resolver tests passed, and the 22
resolver/diagnostic/network tests passed again after tightening retry-reason
allowlisting. There is no validated access-restoration fix to deploy. Keep this
candidate on the feature branch; do not replace production merely to claim a
fix. The next actionable external check is whether the residential provider can
offer a route usable for public Reddit access; a purchase or provider change is
not justified as a guaranteed fix by these results. If access remains denied,
the present server-side path cannot be represented as reliably working.
