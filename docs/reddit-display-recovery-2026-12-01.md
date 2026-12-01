# Reddit virtual display recovery, 2026-12-01

## Observed failure

The production resolver returned `REDDIT_UNAVAILABLE` at `browser-start` before
navigation. A headed Chromium launch without any proxy reproduced the failure:
`Missing X server or $DISPLAY`. No Xvfb process existed and connecting to its
`/tmp/.X11-unix/X99` socket returned `ECONNREFUSED`. Display lock/socket files
predated the November 27 container restart. HTTP health still returned 200.

This establishes a missing virtual display as the immediate launch failure.
It does not establish why the original Xvfb exited: its stderr and exit status
were not monitored. Proxy availability and subsequent Reddit challenges are
separate checks; this change does not claim to solve them.

Diagnostic Xvfb launches were temporary and stopped afterwards. In particular,
a diagnostic start/stop on :99 cleaned up that display's residual files;
production was not restarted and its code was not changed.

## Change

Use Xvfb `-displayfd` to choose an available screen and wait for its readiness
notification before starting HTTP. Pass that actual display to Chromium.
Do not remove display locks manually or assume a fixed delay is sufficient.

Startup failure is bounded to 30 seconds and exits with status 1. Unexpected
Xvfb exit after readiness also terminates the resolver with status 1, allowing
its existing `restart: unless-stopped` policy to recover it. Log only fixed
error codes; no raw browser/proxy errors. Health depends on display readiness.
Models, browser flags, proxy configuration, media retrieval, adult-content
checks, resource limits and other services are unchanged.

## Validation and release

Run all resolver unit tests in the existing runtime image with its installed
dependencies. Also exercise the actual Xvfb/Chromium binaries in a disposable,
network-disabled container: initial startup, an abrupt container stop/start
with residual display files, and killing Xvfb while HTTP is running.

Deploy only after owner approval, from the main checkout, replacing only
reddit-resolver. Preserve the previous image for rollback. After deployment,
verify display readiness and perform one controlled metadata request through
the existing proxy; a successful browser start alone does not prove a download.

## Production result, December 1

Deployed from main after explicit owner approval, including the CPU-only
installer fix `ONNXRUNTIME_NODE_INSTALL_CUDA=skip`: the optional ONNX CUDA
release download returned 404 during the first build. Existing inference uses
CPU explicitly. The successful image passed all 52 resolver tests again.

Only reddit-resolver was recreated. Server, bot and web container IDs stayed
unchanged. Resolver limits remained 1 CPU and 1900 MiB; health passed with zero
restarts. The existing deploy script stalled in its cache-size query, before
any changes. Deployment continued with the same secrets helper and Compose
build/up commands under the shared build lock, using the bounded builder.

The controlled r/ipad metadata request now reached browser-ready, navigation
and ten challenge rounds. It ended after 204 seconds with
`REDDIT_CHALLENGE_TIMEOUT`, with zero OOM kills and zero memory-limit events.
Thus browser startup is repaired, but this request did not recover successful
Reddit downloading. Proxy access worked far enough to load the page and images;
this does not establish that the proxy's reputation or all routes are healthy.

Rollback image: `videoner-reddit-resolver:rollback-display-20261201`.
Private deployment logs and a resolver-only rollback script are under
`/home/aksak/backups/videoner/reddit-display-20261201/`. Rolling back would
restore the previous unmonitored virtual-display behavior.
