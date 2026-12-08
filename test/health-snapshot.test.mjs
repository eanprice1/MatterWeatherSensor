import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { collectSnapshot, runCommand, selectSensorStatus, COMMAND_TIMEOUT_MS, CONTROL_TIMEOUT_MS, SNAPSHOT_TIMEOUT_MS } from '../scripts/health-snapshot.mjs';
import { request } from '../src/rpc.mjs';

test('monitor CLI preserves standalone JSON and supplies native warning/error priorities to journald', { timeout: 20000 }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'otm-monitor-cli-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  async function run(env) {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../scripts/health-snapshot.mjs', import.meta.url))], {
      env: { ...process.env, OTM_SOCKET_PATH: path.join(directory, 'absent'), OTM_INTERFACE: 'eth0', OTM_PORT: '5559', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    const [code] = await once(child, 'close');
    return { code, stdout, stderr };
  }
  const plain = await run({ JOURNAL_STREAM: '' });
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal(JSON.parse(plain.stdout).event, 'diagnostics.snapshot');
  const journal = await run({ JOURNAL_STREAM: 'test-stream' });
  assert.equal(journal.code, 0, journal.stderr);
  assert.match(journal.stdout, /^<4>/);
  assert.equal(JSON.parse(journal.stdout.slice(3)).severity, 'warn');
  const failed = await run({ JOURNAL_STREAM: 'test-stream', OTM_INTERFACE: 'bad\ninterface' });
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /^<3>/);
  assert.equal(JSON.parse(failed.stderr.slice(3)).event, 'diagnostics.failed');
});

function fixture(overrides = {}) {
  return { networkInterface: 'eth0', socketPath: '/tmp/example.sock', port: 5559,
    now: () => 0, uptime: () => 12,
    control: async () => ({ mode: 'weather', online: true, commissioned: true, diagnostics: { sessionCount: 1, subscriptionCount: 2 } }),
    run: async (command, args) => {
      if (command === 'systemctl') return 'ActiveState=active\nSubState=running\nMainPID=42\nNRestarts=0\n';
      if (command === '/usr/sbin/iw') return args.includes('power_save') ? 'Power save: on\n' : 'Connected to aa:bb\n\tSSID: private\n\tfreq: 5785\n\tsignal: -61 dBm\n';
      if (command === 'ip') {
        if (args.includes('link')) return JSON.stringify([{ operstate: 'UP', flags: ['UP'], stats64: { rx: { errors: 0 }, tx: { errors: 0 } } }]);
        if (args.includes('address')) return JSON.stringify([{ addr_info: [{ family: 'inet6', local: 'fe80::1', scope: 'link', secret: 'private' }] }]);
        if (args.includes('route')) return JSON.stringify([{ dst: 'default', gateway: 'fe80::2', dev: 'eth0' }]);
        return 'inet 224.0.0.251\ninet6 ff02::fb\n';
      }
      if (command === 'ss') return 'UNCONN 0 0 [::]:5559 [::]:*\nUNCONN 0 0 0.0.0.0:5353 0.0.0.0:*\n';
      if (command === 'vcgencmd') return 'throttled=0x0\n';
      if (command === 'timedatectl') {
        const values = { NTPSynchronized: 'yes', NTP: 'yes', Timezone: 'Etc/UTC' };
        // timedatectl treats each --property value as a single property name;
        // the former comma-separated name selected nothing and exited successfully.
        return args.filter(arg => arg.startsWith('--property='))
          .map(arg => arg.slice('--property='.length)).filter(key => Object.hasOwn(values, key))
          .map(key => `${key}=${values[key]}\n`).join('');
      }
      throw new Error('Unexpected command');
    },
    read: async filename => filename.includes('thermal') ? '37000\n' : filename === '/proc/uptime' ? '1234.5 4000\n' :
      'MemTotal: 4096 kB\nMemAvailable: 2048 kB\nSwapTotal: 1024 kB\nSwapFree: 1024 kB\n',
    statfs: async () => ({ bavail: 10, blocks: 20, bsize: 4096 }), ...overrides };
}

test('snapshot selects useful network/system/sensor fields and never copies raw output or credentials', async () => {
  const snapshot = await collectSnapshot(fixture());
  assert.equal(snapshot.severity, 'info');
  assert.equal(snapshot.checks.sensor.data.diagnostics.subscriptionCount, 2);
  assert.equal(snapshot.checks.wifi.data.signalDbm, -61);
  assert.equal(snapshot.checks.wifiPowerSave.data.enabled, true);
  assert.equal(snapshot.checks.sockets.data.matterPortBound, true);
  assert.equal(snapshot.checks.multicast.data.ipv6Mdns, true);
  assert.equal(snapshot.checks.temperature.data.celsius, 37);
  assert.equal(snapshot.checks.memory.data.MemAvailableKiB, 2048);
  assert.equal(snapshot.checks.uptime.data.seconds, 1234.5);
  assert.doesNotMatch(JSON.stringify(snapshot), /private|SSID|aa:bb|secret/);
  const selected = selectSensorStatus({ mode: 'weather', apiKey: 'private', lastError: 'appid=private', lastAttemptAt: 'MT:private',
    diagnostics: { sessionCount: 2, lastSessionEventAt: 'private', fabric: 'private' } });
  assert.deepEqual(selected, { mode: 'weather', diagnostics: { sessionCount: 2 } });
});

test('clock query selects each property separately and records the complete result', async () => {
  const snapshot = await collectSnapshot(fixture());
  assert.deepEqual(snapshot.checks.clock, { status: 'ok', data: {
    NTPSynchronized: 'yes', NTP: 'yes', Timezone: 'Etc/UTC',
  } });
});

test('empty, partial or invalid clock output is an error while other checks remain available', async () => {
  const settings = fixture();
  for (const output of ['', 'NTPSynchronized=yes\nNTP=yes\n', 'Timezone=Etc/UTC\n',
    'NTPSynchronized=private-invalid-value\nNTP=yes\nTimezone=Etc/UTC\n',
    'NTPSynchronized=yes\nNTP=private-invalid-value\nTimezone=Etc/UTC\n',
    'NTPSynchronized=yes\nNTP=yes\nTimezone=  \n']) {
    const snapshot = await collectSnapshot({ ...settings,
      run: (command, args) => command === 'timedatectl' ? Promise.resolve(output) : settings.run(command, args),
    });
    assert.deepEqual(snapshot.checks.clock, { status: 'error' });
    assert.equal(snapshot.severity, 'warn');
    assert.equal(snapshot.checks.sensor.status, 'ok');
    assert.equal(snapshot.checks.memory.status, 'ok');
    assert.doesNotMatch(JSON.stringify(snapshot), /private-invalid-value/);
  }
});

test('disabled NTP and an unsynchronized clock are recorded as valid observations', async () => {
  const settings = fixture();
  const snapshot = await collectSnapshot({ ...settings,
    run: (command, args) => command === 'timedatectl' ? Promise.resolve('NTPSynchronized=no\nNTP=no\nTimezone=Etc/UTC\n') : settings.run(command, args),
  });
  assert.deepEqual(snapshot.checks.clock, { status: 'ok', data: {
    NTPSynchronized: 'no', NTP: 'no', Timezone: 'Etc/UTC',
  } });
});

test('partial failures, absent tools and stalled sensor do not prevent independent health checks', async () => {
  const settings = fixture();
  const snapshot = await collectSnapshot({ ...settings,
    control: async () => { throw Object.assign(new Error('secret URL'), { code: 'ETIMEDOUT' }); },
    run: async (command, args) => {
      if (command === '/usr/sbin/iw') throw Object.assign(new Error('private'), { code: 'ENOENT' });
      if (command === 'ip' && args.includes('-6')) throw Object.assign(new Error('private'), { code: 'EPERM' });
      return settings.run(command, args);
    } });
  assert.equal(snapshot.checks.sensor.status, 'timeout');
  assert.equal(snapshot.checks.wifi.status, 'unavailable');
  assert.equal(snapshot.checks.ipv6Routes.status, 'permission_denied');
  assert.equal(snapshot.checks.memory.status, 'ok');
  assert.equal(snapshot.checks.service.status, 'ok');
  assert.equal(snapshot.severity, 'warn');
  assert.doesNotMatch(JSON.stringify(snapshot), /private|secret/);
});

test('snapshot has a whole-run deadline and rejects invalid selections before running tools', async () => {
  assert.equal(COMMAND_TIMEOUT_MS, 2000);
  assert.equal(CONTROL_TIMEOUT_MS, 5000);
  assert.equal(SNAPSHOT_TIMEOUT_MS, 25000);
  const snapshot = await collectSnapshot(fixture({ deadlineMs: 20, control: () => new Promise(() => {}) }));
  assert.equal(snapshot.checks.sensor.status, 'timeout');
  assert.equal(snapshot.checks.service.status, 'ok');
  await assert.rejects(collectSnapshot(fixture({ networkInterface: 'bad\ncommand' })), /Invalid/);
  await assert.rejects(collectSnapshot(fixture({ port: 0 })), /Invalid/);
});

test('utility timeout kills the child and errors do not expose output', async () => {
  await assert.rejects(runCommand(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 30 }),
    error => error.killed === true);
});

test('control timeout bounds even a peer that drip-feeds an incomplete response', { timeout: 5000 }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'otm-rpc-'));
  const socketPath = path.join(directory, 's');
  const peers = new Set();
  const server = net.createServer(socket => {
    peers.add(socket);
    socket.on('error', () => {});
    const timer = setInterval(() => socket.write(' '), 5);
    socket.on('close', () => { peers.delete(socket); clearInterval(timer); });
  });
  t.after(async () => {
    for (const peer of peers) peer.destroy();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  await assert.rejects(request(socketPath, { op: 'status' }, { timeoutMs: 60 }), error => error.code === 'ETIMEDOUT');
});
