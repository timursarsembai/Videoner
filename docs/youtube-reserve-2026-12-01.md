# YouTube partial refusal and reserve route, 2026-12-01

## Evidence

The reported video `VjVqwYTeYdE` returned the anti-bot sign-in response over
all three configured ISP proxies and directly, using the deployed yt-dlp.
The supported mweb client also failed on the first ISP. A disposable copy of
the existing account cookies was reported invalid; the source file was not
modified. Account cookies are not changed by this patch.

This is a partial refusal: control video `dQw4w9WgXcQ` returned 48 formats
on the first ISP. Therefore a failed video must not condemn the entire pool.
The current token provider responds to its ping endpoint. Its requests using
the Kazakhstan route fail DNS for kz-tunnel: they do not share a Docker network.

A checksum-verified official nightly 2026.11.24.232653 still received the bot
response for the reported video on the first ISP. In an isolated runtime with
that nightly and the existing Kazakhstan SOCKS route, plus an isolated token
provider attached to both networks, the reported video returned 54 formats.
A yt-dlp `--test --no-simulate` download of a low-resolution MP4 transferred
57,913 bytes and exited successfully in about 29 seconds. This is a bounded
media-access check, not a full download or a guarantee for every video.

## Candidate

- Pin yt-dlp to the tested nightly. This also removed the JavaScript signature
  errors observed for the control video in the older nightly.
- Give bgutil-provider access to kznet so its requests can use the same exit.
- After every available ISP refuses a YouTube request, try the existing
  REGION_PROXY_URL once. Normal ISP successes keep their current route.
- Remember a successful reserve route per video, for metadata/media affinity.
- Do not mark the ISP pool blocked globally when a different-country reserve
  succeeds. Preserve refusal handling for private/unavailable videos and every
  existing adult-content check. Other platforms keep their existing behavior.

No new proxy credentials, cookies, external services or public-facing strings.
The Kazakhstan tunnel now may carry full YouTube media for reserve requests;
its availability and bandwidth remain a dependency of those requests. The
existing YouTube concurrency cap still applies.

## Release

Owner approval is required for deployment. From the main checkout: preserve
server/bgutil images and container IDs, build server, drain active downloads,
recreate only bgutil-provider (network change) and server, then verify the
reported video through the normal application path. No migration, bot/web
build, Reddit or Threads deployment is needed. Roll back both the server image
and bgutil network configuration if verification fails.

Primary references: https://github.com/yt-dlp/yt-dlp/wiki/Extractors and
https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/tag/2026.11.24.232653 .

Validation completed: Prisma generate and TypeScript build checks passed;
45 Jest suites, 209/209 tests passed, including ISP exhaustion, bounded failed
reserve, private/unavailable refusal, download fallback and per-video affinity.
Compose configuration validation passed with the existing prod env file.
All runtime probes used temporary configs and disposable copies; temporary
proxy files and diagnostic containers were removed. Production was not deployed.

Pre-deployment review also moved final-refusal accounting after the reserve
selection: a successfully recovered request must not increment the counter
used by the all-proxies-failed alert. Both metadata and download tests assert
this. All 209 tests and type/Prisma checks passed again after that correction.
