// Independent, read-only collector. No credential/configuration files or Matter storage are read.
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { request, defaultSocket } from '../src/rpc.mjs';
import { formatJournalLine } from '../src/diagnostics.mjs';

export const COMMAND_TIMEOUT_MS = 2000;
export const CONTROL_TIMEOUT_MS = 5000;
export const SNAPSHOT_TIMEOUT_MS = 25000;
const number = value => Number.isFinite(Number(value)) ? Number(value) : null;
const pick = (value, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
const result = data => ({ status: 'ok', data });
const iso = value => value === null || (typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value));
const finite = value => typeof value === 'number' && Number.isFinite(value);
const bool = value => typeof value === 'boolean';
const errors = [null, 'configuration_error', 'authentication_error', 'rate_limited', 'provider_error',
  'invalid_response', 'timeout', 'network_error', 'daily_limit', 'storage_error'];
export function selectSensorStatus(status) {
  const fields = { mode: value => ['weather', 'simulated'].includes(value), online: bool, commissioned: bool,
    matterValue: value => value === null || finite(value), lastAttemptAt: iso, lastSuccessAt: iso, providerTimestamp: iso,
    readingAgeSeconds: value => value === null || finite(value), stale: bool, inFlight: bool, fetchingPaused: bool,
    lastError: value => errors.includes(value), nextAttemptAt: iso, requestsInLast24Hours: finite, requestLimit: finite };
  const selected = {};
  for (const [key, valid] of Object.entries(fields)) if (valid(status[key])) selected[key] = status[key];
  if (status.diagnostics) {
    selected.diagnostics = {};
    for (const [key, valid] of Object.entries({ sessionCount: finite, subscriptionCount: finite, processUptimeSeconds: finite,
      lastLifecycleEventAt: iso, lastSessionEventAt: iso })) {
      if (valid(status.diagnostics[key])) selected.diagnostics[key] = status.diagnostics[key];
    }
  }
  return selected;
}
function category(error) {
  if (error?.code === 'ENOENT') return 'unavailable';
  if (error?.code === 'EACCES' || error?.code === 'EPERM') return 'permission_denied';
  if (error?.code === 'ETIMEDOUT' || error?.killed) return 'timeout';
  return 'error';
}
export function runCommand(command, args, { timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 131072,
      encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

export async function collectSnapshot({ networkInterface = process.env.OTM_INTERFACE ?? 'wlan0',
  socketPath = process.env.OTM_SOCKET_PATH ?? defaultSocket, port = Number(process.env.OTM_PORT ?? 5540),
  run = runCommand, read = filename => fs.readFile(filename, 'utf8'), statfs = filename => fs.statfs(filename),
  control = () => request(socketPath, { op: 'status' }, { timeoutMs: CONTROL_TIMEOUT_MS }),
  now = Date.now, uptime = () => process.uptime(), deadlineMs = SNAPSHOT_TIMEOUT_MS } = {}) {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,14}$/.test(networkInterface) ||
      !Number.isInteger(port) || port < 1024 || port > 65535 || !path.isAbsolute(socketPath)) {
    throw new Error('Invalid diagnostics selection');
  }
  const started = performance.now();
  const record = { event: 'diagnostics.snapshot', severity: 'info', timestamp: new Date(now()).toISOString(),
    processUptimeSeconds: uptime(), sequence: 1, interface: networkInterface, checks: {} };
  const checks = {
    sensor: async () => {
      const status = await control();
      return selectSensorStatus(status);
    },
    service: async () => {
      const text = await run('systemctl', ['show', 'outdoor-matter-sensor.service', '--no-pager',
        '--property=ActiveState,SubState,MainPID,NRestarts,Result,ExecMainCode,ExecMainStatus']);
      const values = Object.fromEntries(text.trim().split('\n').map(line => line.split('=')));
      return pick(values, ['ActiveState', 'SubState', 'MainPID', 'NRestarts', 'Result', 'ExecMainCode', 'ExecMainStatus']);
    },
    wifi: async () => {
      const text = await run('/usr/sbin/iw', ['dev', networkInterface, 'link']);
      // SSID, BSSID and peer identities are deliberately not recorded.
      return { connected: /^Connected to /m.test(text), signalDbm: number(text.match(/signal:\s+(-?[\d.]+)/)?.[1]),
        frequencyMhz: number(text.match(/freq:\s+([\d.]+)/)?.[1]) };
    },
    wifiPowerSave: async () => {
      const text = await run('/usr/sbin/iw', ['dev', networkInterface, 'get', 'power_save']);
      const match = text.match(/Power save:\s+(on|off)/);
      if (!match) throw new Error('Unrecognized power state');
      return { enabled: match[1] === 'on' };
    },
    interface: async () => {
      const [link] = JSON.parse(await run('ip', ['-j', '-s', 'link', 'show', 'dev', networkInterface]));
      const stats = link.stats64 ?? link.stats;
      return { state: link.operstate, flags: link.flags,
        rx: stats ? pick(stats.rx, ['bytes', 'packets', 'errors', 'dropped']) : null,
        tx: stats ? pick(stats.tx, ['bytes', 'packets', 'errors', 'dropped']) : null };
    },
    addresses: async () => {
      const [link] = JSON.parse(await run('ip', ['-j', 'address', 'show', 'dev', networkInterface]));
      return link.addr_info.map(item => pick(item, ['family', 'local', 'prefixlen', 'scope', 'valid_life_time', 'preferred_life_time']));
    },
    ipv4Routes: async () => routes(await run('ip', ['-j', '-4', 'route', 'show', 'dev', networkInterface])),
    ipv6Routes: async () => routes(await run('ip', ['-j', '-6', 'route', 'show', 'dev', networkInterface])),
    multicast: async () => {
      const text = await run('ip', ['maddr', 'show', 'dev', networkInterface]);
      return { ipv4Mdns: /\binet\s+224\.0\.0\.251\b/.test(text), ipv6Mdns: /\binet6\s+ff02::fb\b/i.test(text) };
    },
    sockets: async () => {
      const text = await run('ss', ['-H', '-lun']);
      const addresses = text.trim().split('\n').map(line => line.trim().split(/\s+/)[3] ?? '');
      return { matterPortBound: addresses.some(address => address.endsWith(`:${port}`)),
        mdnsPortBound: addresses.some(address => address.endsWith(':5353')) };
    },
    temperature: async () => {
      const millidegrees = number((await read('/sys/class/thermal/thermal_zone0/temp')).trim());
      if (millidegrees === null) throw new Error('Unrecognized temperature');
      return { celsius: millidegrees / 1000 };
    },
    throttling: async () => {
      const text = await run('vcgencmd', ['get_throttled']);
      const match = text.match(/^throttled=(0x[\da-f]+)\s*$/i);
      if (!match) throw new Error('Unrecognized throttling state');
      return { flags: match[1] };
    },
    memory: async () => {
      const text = await read('/proc/meminfo');
      return Object.fromEntries(['MemTotal', 'MemAvailable', 'SwapTotal', 'SwapFree'].map(key =>
        [`${key}KiB`, number(text.match(new RegExp(`^${key}:\\s+(\\d+)`, 'm'))?.[1])]));
    },
    disk: async () => { const s = await statfs('/'); return { availableBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize }; },
    uptime: async () => ({ seconds: number((await read('/proc/uptime')).split(' ')[0]) }),
    clock: async () => {
      const properties = ['NTPSynchronized', 'NTP', 'Timezone'];
      const text = await run('timedatectl', ['show', ...properties.map(property => `--property=${property}`)]);
      const clock = pick(Object.fromEntries(text.trim().split('\n').map(line => line.split('='))), properties);
      if (!['yes', 'no'].includes(clock.NTPSynchronized) || !['yes', 'no'].includes(clock.NTP) ||
          typeof clock.Timezone !== 'string' || !clock.Timezone.trim()) {
        throw new Error('Incomplete or invalid clock status');
      }
      return clock;
    },
  };
  let timer;
  let finished = false;
  const tasks = Object.entries(checks).map(async ([name, check]) => {
    let value;
    try { value = result(await check()); } catch (error) { value = { status: category(error) }; }
    if (!finished) record.checks[name] = value;
  });
  await Promise.race([Promise.all(tasks), new Promise(resolve => { timer = setTimeout(resolve, deadlineMs); })]);
  clearTimeout(timer);
  finished = true;
  for (const name of Object.keys(checks)) if (!record.checks[name]) record.checks[name] = { status: 'timeout' };
  record.durationMs = Math.round(performance.now() - started);
  if (Object.values(record.checks).some(check => check.status !== 'ok')) record.severity = 'warn';
  return record;
}

function routes(text) {
  return JSON.parse(text).map(item => pick(item, ['dst', 'gateway', 'dev', 'protocol', 'scope', 'prefsrc', 'metric', 'expires']));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const record = await collectSnapshot();
    process.stdout.write(formatJournalLine(`${JSON.stringify(record)}\n`, record.severity), () => process.exit(0));
  } catch {
    process.stderr.write(formatJournalLine(`${JSON.stringify({ event: 'diagnostics.failed', severity: 'error',
      timestamp: new Date().toISOString(), sequence: 1, processUptimeSeconds: process.uptime(), category: 'configuration_error' })}\n`, 'error'),
    () => process.exit(1));
  }
}
