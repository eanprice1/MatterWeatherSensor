# Diagnostic logging

The application writes one JSON object per event to stdout/stderr, which the
service sends to journald. When systemd supplies `JOURNAL_STREAM`, application
and monitor records carry native priority prefixes (`<6>` info, `<4>` warning,
`<3>` error). Journald removes these prefixes and assigns the matching priority,
so `journalctl -p warning` includes application and monitor warnings/errors.
Keep systemd's default `SyslogLevelPrefix=yes`. Standalone CLI output without
`JOURNAL_STREAM` stays plain JSON for private captures.

Events include severity, UTC time, process uptime and
a per-process sequence number. Journald also records boot ID, service invocation
and monotonic time. SDK warnings can still appear as plain text; SDK verbosity
has not been increased. Failed/blocked application log output is best effort and
does not block weather operation; the next successful event after a detected
failure reports dropped events. Both synchronous and asynchronous write failures
are counted. If a record carrying previous losses also fails, those losses are
carried forward again. A successful write callback confirms delivery to the
stream, not journald's eventual persistence to disk.

## Application events and status

- `service.*`: startup (package/runtime version and interface), readiness,
  shutdown, and categorized failures. Startup failures identify the stage rather
  than printing raw exceptions. Runtime exceptions are categorized and exit
  through the existing shutdown/restart path.
- `weather.request_started` / `weather.request_finished`: each actual weather
  request, its outcome/duration, safe error category, retry time and quota use.
  A reservation that cannot be saved is not an HTTP request; it logs a storage
  failure instead. A process killed mid-request can leave a start without finish.
- Other `weather.*` events record configuration availability, fetching pauses,
  storage failures, mode/freshness transitions and local publication results.
  Publication success means the local Matter attribute was accepted, not that a
  controller received it. Initial publication selects the startup cache before
  the Matter server starts. Fresh weather need not change the temperature value.
- `matter.*`: online/offline, commissioning-state transitions, sessions
  opened/closed, and subscription changes. Only aggregate counts are logged.

`sensorctl status` retains its existing fields and adds `diagnostics`:
`sessionCount`, `subscriptionCount`, `processUptimeSeconds`,
`lastLifecycleEventAt`, and `lastSessionEventAt`. Event times reset to null each
process start until the corresponding event is observed. Session state/counts
come from the pinned Matter.js API; no pairing-state format changes are needed.

**Local online state and subscriptions do not prove Google Home delivery.** A
zero count can be normal during startup/reconnection. SDK session snapshot
interaction timestamps are not used as a live last-contact indicator.

Application diagnostic fields are allowlisted. They exclude configuration,
coordinates, API keys, URLs, onboarding data, peer/fabric identities and raw
exceptions. This does not make the entire system journal safe to publish: other
services can log hostnames, network identifiers and other private information.

## Optional independent monitor

`scripts/health-snapshot.mjs` performs read-only checks and writes a JSON
`diagnostics.snapshot` event. It uses the same account as the sensor so it can
read its private control socket, but it loads no weather credentials. It never
changes mode, fetches weather, restarts services, or changes networking.

The optional timer runs 60 seconds after boot and once per minute thereafter,
using monotonic scheduling. It has no dependency on the sensor being active.
The fresh installer does not install or enable it automatically.

Each snapshot includes sensor status/diagnostics, service PID/restarts/exit
status, Wi-Fi signal/frequency/power saving, interface counters, IP addresses and
routes, mDNS group membership, UDP listener presence, temperature, throttling,
memory, disk space, system uptime and clock synchronization. Addresses/routes
are private runtime diagnostics. SSIDs, BSSIDs and raw command output are omitted.

Each check has `status: ok` with selected `data`, or an explicit `unavailable`,
`permission_denied`, `timeout`, or `error`. A missing tool affects its checks
only. The clock check requires NTP-enabled status, synchronization status and a
nonempty timezone; empty or incomplete output is an error. `status: ok` means
the observation was collected, so inspect `NTPSynchronized` itself to determine
whether the clock is synchronized. Sensor control has an absolute five-second deadline; utilities have
two-second timeouts. Collection returns partial results after 25 seconds, and
systemd bounds the oneshot service to 30 seconds. Timer-triggered runs do not
overlap. Socket/group presence does not verify multicast delivery or identify
which process owns a listener.

### Install after reviewing and publishing the code

Use an existing non-root account and interface; replace the selections below.
Do not install placeholder-filled unit templates. Run commands individually,
stopping on any error. Back up any existing monitor units before replacing them.

```sh
cd /opt/outdoor-matter-sensor
diagnostic_units=$(mktemp -d)
runtime/bin/node scripts/render-service.mjs --diagnostics \
  --user YOUR_EXISTING_USER --interface YOUR_INTERFACE \
  --output "$diagnostic_units/outdoor-matter-sensor-diagnostics.service" \
  --verify-output "$diagnostic_units/verify.service"
cp systemd/outdoor-matter-sensor-diagnostics.timer "$diagnostic_units/"
systemd-analyze verify "$diagnostic_units/verify.service"
systemd-analyze verify "$diagnostic_units/outdoor-matter-sensor-diagnostics.service" \
  "$diagnostic_units/outdoor-matter-sensor-diagnostics.timer"
sudo install -m 0644 "$diagnostic_units/outdoor-matter-sensor-diagnostics.service" /etc/systemd/system/
sudo install -m 0644 "$diagnostic_units/outdoor-matter-sensor-diagnostics.timer" /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now outdoor-matter-sensor-diagnostics.timer
```

`OTM_INTERFACE`, `OTM_SOCKET_PATH` and `OTM_PORT` are supported by the monitor
with the same defaults as the sensor. Set matching values in a monitor drop-in
if the sensor uses non-default paths or ports. The template supplies standard
OS utility search paths and uses `/usr/sbin/iw`. Required checks use existing
Linux tools (`ip`, `ss`, `systemctl`, `timedatectl`, `iw`, `vcgencmd`) and `/proc`/
`/sys`; tools/hardware absent on other hosts are reported as unavailable.

Host journal retention is a separate administrative setting. No public installer
or monitor unit changes global journald configuration. Persistent host logging
should be configured with bounded disk use before relying on previous-boot logs.

## Capture before restarting

Run as the service account, with existing journal access. Create the capture
outside the checkout; the files are private and must be reviewed before sharing.
The default window below is 24 hours; adjust it to include the outage.

```sh
umask 077
capture_dir=$(mktemp -d "$HOME/weather-incident.XXXXXXXX")
date --iso-8601=seconds > "$capture_dir/captured-at.txt"
cat /proc/uptime > "$capture_dir/uptime.txt"
/opt/outdoor-matter-sensor/bin/sensorctl status > "$capture_dir/status.json" 2> "$capture_dir/status-error.txt"
/opt/outdoor-matter-sensor/runtime/bin/node /opt/outdoor-matter-sensor/scripts/health-snapshot.mjs > "$capture_dir/snapshot.json"
journalctl --list-boots --no-pager > "$capture_dir/boots.txt"
journalctl --since '24 hours ago' --no-pager -o json \
  -u outdoor-matter-sensor.service -u outdoor-matter-sensor-diagnostics.service \
  -u NetworkManager.service -u wpa_supplicant.service -u avahi-daemon.service \
  -u systemd-timesyncd.service -u systemd-journald.service > "$capture_dir/services.jsonl"
journalctl --since '24 hours ago' --no-pager -o json _TRANSPORT=kernel > "$capture_dir/kernel.jsonl"
journalctl --since '24 hours ago' --no-pager -o json -p warning > "$capture_dir/system-warnings.jsonl"
```

Use JSON journal exports to preserve `__REALTIME_TIMESTAMP`,
`__MONOTONIC_TIMESTAMP`, `_BOOT_ID` and service metadata. Early-boot wall-clock
timestamps can be wrong until time synchronization. Do not use `journalctl -k`
alone for a multi-boot capture: that option defaults to the current boot.

After capture, inspect events by UTC/local time and boot ID. Compare weather
outcomes, local session/subscription counts and independent snapshots against
the time Google Home showed offline. A blank interval can indicate a stopped
host, a failed collector/journal, or unavailable storage; it is not a diagnosis
by itself. A hang may leave socket timeouts while other host checks still work.

Do not attach configuration, environment dumps, Matter storage, identity files
or private state backups to an incident report. Local logging cannot survive
SD-card failure, and abrupt power loss can lose buffered entries.
