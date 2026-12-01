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
