# Validation and supported environment

The application targets Linux ARM64 with systemd, Node.js 24.22.0 and npm 11.19.1. Native Windows is not a supported service platform.

## October 28 clock collector correction — staged follow-up

The clock check used a comma-separated `timedatectl --property` value, which
selected no fields on the deployed system while exiting successfully. The fix
requests each property separately and requires `NTPSynchronized` and `NTP` to be
`yes`/`no`, plus a nonempty `Timezone`. Empty, partial or invalid output now yields
`checks.clock.status=error` and a warning snapshot, without copying raw output.
Disabled NTP or an unsynchronized clock remains a valid reported observation.

All **43 tests** passed in the isolated Linux x86-64 container with Node.js
24.22.0 and the unchanged nine pinned runtime libraries. The clock fixture now
models actual property selection so the former comma-separated query cannot
silently pass. Regression cases cover complete data, empty/partial/malformed
output, and disabled/unsynchronized values while other checks continue working.

A read-only preview of the corrected collector was also run on the Pi through
SSH stdin, using its existing runtime/modules. It returned all three clock
fields and healthy results for the other fifteen checks. No installed file,
configuration, timer or service was changed. Publication and a Git pull remain
required before scheduled snapshots use this correction.

## October 28 diagnostic logging validation — local only

The initial logging implementation passed **all 40 tests** (including three nested
category cases) in an isolated Debian Bookworm Linux x86-64 container using
Node.js 24.22.0, npm 11.19.1 and the unchanged pinned dependencies. Dependencies
were installed with `npm ci --ignore-scripts --omit=dev --omit=optional`.
No Pi connection, deployment, service restart or live weather request was used.

New coverage includes allowlisted structured records, secret-bearing exceptions,
failed logging callbacks, Matter aggregate event observers and cleanup, additive
status fields, safe startup failure logs, weather outcomes/recovery/pauses,
publication and storage failures, HTTP success followed by state-save failure,
partial monitoring results, absent utilities, collector deadlines, child-process
timeouts and an absolute control deadline against a drip-feeding socket peer.
Regression tests also cover native journal severity prefixes on application and
monitor output, plain standalone JSON, a real broken stdout pipe followed by
successful stderr output, and asynchronous failures of records that were already
carrying a dropped-event count.
The original real Matter server/identity/restart test also passed with temporary
state and port 5559 on the container's `eth0` interface.

The real monitor CLI was additionally run with an absent sensor socket inside
the container. It emitted a valid partial snapshot, with independent interface,
address, route, multicast, socket, memory, disk and uptime checks still working.
No production credentials or pairing-state files were mounted into the container.

A real journald instance was started inside the disposable container. Application
and monitor output was sent through `systemd-cat` with `JOURNAL_STREAM` set for
the test. JSON journal exports confirmed info/warning/error priorities 6/4/3,
prefix removal from `MESSAGE`, and inclusion of application and monitor warnings
in `journalctl -p warning`. This checks the journal protocol and filtering, not
Pi deployment or reboot persistence.

Rendered monitor service/timer units passed `systemd-analyze verify` (systemd
252.39 in the container; the Pi uses 257) using a
container test account and paths. The household unit copies were compared with
the public rendered templates. Dependency verification still reported exactly
nine approved libraries; installer shell syntax and refusal of diagnostics mode
by the fresh sensor installer were checked. No new runtime dependency is added.

These are local application/template checks, not a booted-systemd test or ARM64
deployment acceptance. Persistent journal activation, seven-day retention under
actual load, hardening on the Pi, timer startup after reboot, Google Home
reconnection and previous-boot journal survival remain pending deployment.
The local preparation stages changes only; it does not commit or publish them.

## Completed Linux validation

On October 22, 2026, revision `d72ee7ec1ec29791a3f7815d538725ae43b01902` passed **all 18 tests** on a Raspberry Pi running Debian 13 ARM64 with the pinned runtime and dependencies:

- Device metadata defaults/overrides, service account/interface validation, template rendering and argument validation.
- An isolated real Matter server: live reading changes, credential-output protection, invalid commands, persistent identity, restart/crash recovery and corrupt-state rejection.
- Fahrenheit conversion, negative temperatures, rounding, invalid values and unavailable/null measurements.
- Mocked weather responses, freshness/expiry, mode isolation, cached startup, restart scheduling, retries, authentication pause, rate limiting, durable quota accounting, concurrent-request prevention, timeouts and error redaction.

The tests ran as an existing non-root service account with temporary state/socket paths, a separate Matter port and no production credential environment. Weather tests used synthetic location/credentials and mocked HTTP responses; they made no real weather or geocoding requests.

Actual Linux account/interface selection and systemd unit verification also passed. This preflight discovered and corrected a quoted WorkingDirectory path in the verification helper before deployment. An existing paired installation was then updated, preserving its identity, service hardening, schedule and accounting. A subsequent naturally scheduled weather fetch succeeded, and a separately authorized simulated reading was confirmed in Google Home before weather mode was restored.

These checks validate the application and an existing-deployment update. **The complete fresh installer on a clean host, including the newly included automation-documentation payload, has not been executed end to end.** No CI workflow is included. Clean-host installation/removal and a full power-cycle acceptance test remain separate checks; do not describe them as completed.

## Local checks and privacy review

The local Windows environment uses an existing Node.js 20.11.0 installation for portable checks, not as the supported production runtime. Seven selected configuration/temperature tests passed during deployment preparation. Syntax, pinned-lockfile, documentation-link and sanitized automation-copy checks are separate from Linux installation validation.

On October 22, 2026, reviewed the 40 candidate public files and all 33 unique historical file blobs reachable from the two published commits. No credentials, household device/recipient selections, private network addresses, precise deployment coordinates, onboarding codes or live Matter state were found in that content. Public project attribution and repository URLs remain intentional. Git commit metadata includes the configured author identity/email; the review does not remove or rewrite it. Pattern scans and manual review cannot guarantee that every possible secret format is detected; review each future change before publication.

Real configuration, credentials, state, private keys, archives, logs and local dependency/runtime artifacts are excluded by `.gitignore`. Explicitly named fictional configuration examples remain included. An ignore rule does not remove an already tracked file or erase history.

A Windows baseline of the original temperature/weather tests passed 6 of 13 cases; seven persistence cases failed because Windows returns EPERM for directory fsync. The production durable-write implementation intentionally retains directory syncing for request accounting. Do not remove that protection to make Windows tests pass.

## Checks to run on an isolated Linux host

After staging the pinned runtime/dependencies:

```sh
runtime/bin/node scripts/verify-dependencies.mjs
runtime/bin/node --test test/*.test.mjs
```

The integration test uses temporary state/socket paths and Matter port 5559. Set `OTM_INTERFACE` to an existing interface on the test host and confirm the test port is free. It advertises an uncommissioned test sensor; do not pair it or point it at production state. All weather tests use mocked responses and synthetic credentials. No automated test needs an OpenWeather subscription/key.

Fresh-install acceptance must separately confirm refusal of missing/invalid account/interface selections and existing destinations, rendered unit ownership/permissions, service startup, commissioning, weather credential delivery and removal preserving identity. Null/recovery behavior in a smart-home app and thermostat automation behavior are manual deployment checks, not established by mocked HTTP tests.

`scripts/check-service.mjs` is an invasive installation diagnostic, excluded from `npm test`. It changes simulated readings and restarts/kills the installed service. It refuses commissioned devices and weather mode. Use it only on a disposable uncommissioned installation, never on a production device.
