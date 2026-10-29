import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createLogger, emitDiagnostic, observeMatter, formatJournalLine } from '../src/diagnostics.mjs';

test('journal priorities match JSON severity while standalone output stays plain JSON', () => {
  for (const [severity, priority] of [['info', 6], ['warn', 4], ['error', 3]]) {
    const line = `${JSON.stringify({ severity })}\n`;
    assert.equal(formatJournalLine(line, severity, true), `<${priority}>${line}`);
    assert.equal(formatJournalLine(line, severity, false), line);
  }
});

test('default stream sink emits native journal priorities on stdout and stderr', { timeout: 10000 }, async t => {
  const module = new URL('../src/diagnostics.mjs', import.meta.url).href;
  const script = `import {createLogger} from ${JSON.stringify(module)};
    const log=createLogger();
    log('service.ready');
    log('weather.fetching_paused',{category:'network_error'},'warn');
    log('service.runtime_failed',{},'error');`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, JOURNAL_STREAM: 'test-stream' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, stderr);
  assert.match(stdout, /^<6>\{"event":"service.ready"/);
  const lines = stderr.trim().split('\n');
  assert.match(lines[0], /^<4>/);
  assert.match(lines[1], /^<3>/);
  assert.equal(JSON.parse(lines[0].slice(3)).severity, 'warn');
  assert.equal(JSON.parse(lines[1].slice(3)).severity, 'error');
});

test('structured events allow only validated fields and never serialize secret objects', () => {
  const lines = [];
  const log = createLogger({ sink: line => lines.push(line), now: () => 0, uptime: () => 12 });
  const secret = 'MT:private appid=private passcode=12345678901';
  log('weather.request_finished', { outcome: 'failure', category: secret, durationMs: 10,
    nextAttemptAt: secret, url: secret, error: new Error(secret), configuration: { apiKey: secret } }, 'warn');
  log('service.startup_failed', { stage: 'matter_start', error: new Error(secret) }, 'error');
  log('service.starting', { version: secret, runtime: 'v24.22.0', interface: secret });
  log(secret, { secret });
  assert.equal(lines.length, 3);
  assert.doesNotMatch(lines.join(''), /private|passcode|12345678901|appid|MT:/);
  const record = JSON.parse(lines[0]);
  assert.equal(record.sequence, 1);
  assert.equal(record.timestamp, '1970-01-01T00:00:00.000Z');
  assert.equal(record.processUptimeSeconds, 12);
  assert.equal(record.durationMs, 10);
  assert.equal(record.severity, 'warn');
  assert.equal(JSON.parse(lines[1]).stage, 'matter_start');
});

test('failed sinks never throw and report drops when output recovers', async () => {
  let failed = true;
  let record;
  const log = createLogger({ sink: line => { if (failed) throw new Error('private'); record = JSON.parse(line); } });
  assert.doesNotThrow(() => log('service.ready'));
  failed = false;
  log('service.ready');
  assert.equal(record.droppedEvents, 1);
  assert.equal(record.sequence, 2);
  assert.doesNotThrow(() => emitDiagnostic(() => { throw new Error('private'); }, 'service.ready'));
  emitDiagnostic(async () => { throw new Error('private'); }, 'service.ready');
  const asyncLog = createLogger({ sink: async () => { throw new Error('private'); } });
  asyncLog('service.ready');
  await new Promise(resolve => setImmediate(resolve));
});

test('asynchronous failures preserve dropped-event counts across further failed writes', async () => {
  const delivered = [];
  let calls = 0;
  const log = createLogger({ sink: async line => {
    if (++calls <= 2) throw new Error('private');
    delivered.push(JSON.parse(line));
  } });
  log('service.ready');
  await new Promise(resolve => setImmediate(resolve));
  log('service.ready'); // This attempt also fails while carrying the previous loss.
  await new Promise(resolve => setImmediate(resolve));
  log('service.ready');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(delivered[0].droppedEvents, 2);
  log('service.ready');
  assert.equal(delivered[1].droppedEvents, undefined);
});

test('broken stdout is counted when the next record succeeds on stderr', { timeout: 10000 }, async t => {
  const module = new URL('../src/diagnostics.mjs', import.meta.url).href;
  const script = `import {createLogger} from ${JSON.stringify(module)};
    const log=createLogger();
    log('service.ready');
    await new Promise(resolve=>process.stdout.once('error',resolve));
    await new Promise(resolve=>setImmediate(resolve));
    log('weather.fetching_paused',{category:'network_error'},'warn');`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, JOURNAL_STREAM: '' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  child.stdout.destroy();
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, stderr);
  const record = JSON.parse(stderr);
  assert.equal(record.sequence, 2);
  assert.equal(record.droppedEvents, 1);
});

class Observable {
  listeners = new Set();
  on(fn) { this.listeners.add(fn); }
  off(fn) { this.listeners.delete(fn); }
  emit(value) { for (const fn of this.listeners) fn(value); }
}

test('Matter observers track aggregates and event times without retaining peer data; cleanup is idempotent', () => {
  const events = [];
  const log = createLogger({ sink: line => events.push(JSON.parse(line)) });
  const lifecycle = Object.fromEntries(['online', 'goingOffline', 'offline', 'commissioned', 'decommissioned']
    .map(name => [name, new Observable()]));
  const sessionEvents = Object.fromEntries(['opened', 'closed', 'subscriptionsChanged'].map(name => [name, new Observable()]));
  const node = { lifecycle, events: { sessions: sessionEvents }, state: { sessions: { sessions: {} } } };
  let clock = 0;
  const observer = observeMatter(node, log, { now: () => clock, uptime: () => 12 });
  assert.deepEqual(observer.status(), { sessionCount: 0, subscriptionCount: 0, processUptimeSeconds: 12,
    lastLifecycleEventAt: null, lastSessionEventAt: null });
  lifecycle.online.emit({ passcode: 'private' });
  node.state.sessions.sessions[1] = { numberOfActiveSubscriptions: 2, peerNodeId: 'private', lastInteractionTimestamp: 42 };
  sessionEvents.opened.emit(node.state.sessions.sessions[1]);
  clock = 1000;
  node.state.sessions.sessions[1].numberOfActiveSubscriptions = 3;
  sessionEvents.subscriptionsChanged.emit(node.state.sessions.sessions[1]);
  assert.equal(observer.status().subscriptionCount, 3);
  assert.equal(observer.status().lastSessionEventAt, '1970-01-01T00:00:01.000Z');
  delete node.state.sessions.sessions[1];
  sessionEvents.closed.emit({ peerNodeId: 'private' });
  for (const name of ['commissioned', 'decommissioned', 'goingOffline', 'offline']) lifecycle[name].emit();
  assert.equal(observer.status().sessionCount, 0);
  assert.doesNotMatch(JSON.stringify(events), /private|peerNodeId|lastInteractionTimestamp/);
  const count = events.length;
  observer.close();
  observer.close();
  lifecycle.online.emit();
  sessionEvents.opened.emit();
  assert.equal(events.length, count);
  assert.ok([...Object.values(lifecycle), ...Object.values(sessionEvents)].every(event => event.listeners.size === 0));
});
