// Application events contain only explicitly selected scalar fields, never SDK/error objects.
const nonnegative = value => Number.isFinite(value) && value >= 0;
const boolean = value => typeof value === 'boolean';
const timestamp = value => value === null || (typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value));
const oneOf = values => value => values.includes(value);
const errorCategory = oneOf(['configuration_error', 'authentication_error', 'rate_limited', 'provider_error',
  'invalid_response', 'timeout', 'network_error', 'daily_limit', 'storage_error', 'publication_error']);
const counts = { sessionCount: nonnegative, subscriptionCount: nonnegative };
const schedule = { nextAttemptAt: timestamp, requestsInLast24Hours: nonnegative, requestLimit: nonnegative };
const definitions = {
  'service.starting': { version: value => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value),
    runtime: value => typeof value === 'string' && /^v\d+\.\d+\.\d+$/.test(value),
    interface: value => typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,14}$/.test(value) },
  'service.ready': {}, 'service.stopping': {}, 'service.stopped': {}, 'service.shutdown_failed': {},
  'service.runtime_failed': {},
  'service.startup_failed': { stage: oneOf(['configuration', 'interface', 'state', 'weather', 'matter_create', 'matter_start', 'control']) },
  'weather.configuration_unavailable': {},
  'weather.request_started': schedule,
  'weather.request_finished': { ...schedule, outcome: oneOf(['success', 'failure', 'aborted']),
    durationMs: nonnegative, category: errorCategory, failures: nonnegative, recovered: boolean, statePersisted: boolean },
  'weather.fetching_paused': { ...schedule, category: errorCategory },
  'weather.fetching_resumed': { category: errorCategory },
  'weather.storage_failed': { category: errorCategory },
  'weather.freshness_changed': { stale: boolean },
  'weather.mode_changed': { mode: oneOf(['weather', 'simulated']) },
  'weather.publication_succeeded': { unavailable: boolean, mode: oneOf(['weather', 'simulated']) },
  'weather.publication_failed': { category: errorCategory },
  'matter.online': counts, 'matter.going_offline': counts, 'matter.offline': counts,
  'matter.commissioned': counts, 'matter.decommissioned': counts,
  'matter.session_opened': counts, 'matter.session_closed': counts, 'matter.subscriptions_changed': counts,
};

let streamErrorsHandled = false;
// systemd supplies JOURNAL_STREAM for journal-connected service output. Ordinary
// CLI output stays plain JSON, including manually redirected incident snapshots.
export function formatJournalLine(line, severity, journal = Boolean(process.env.JOURNAL_STREAM)) {
  return journal ? `<${{ info: 6, warn: 4, error: 3 }[severity] ?? 6}>${line}` : line;
}

function streamSink(line, severity) {
  if (!streamErrorsHandled) {
    process.stdout.on('error', () => {});
    process.stderr.on('error', () => {});
    streamErrorsHandled = true;
  }
  const stream = severity === 'error' || severity === 'warn' ? process.stderr : process.stdout;
  if (stream.destroyed || stream.writableLength > 65536) throw new Error('Log output unavailable');
  return new Promise((resolve, reject) => {
    stream.write(formatJournalLine(line, severity), error => error ? reject(error) : resolve());
  });
}

export function createLogger({ sink = streamSink, now = Date.now, uptime = () => process.uptime() } = {}) {
  let sequence = 0;
  let dropped = 0;
  return (event, fields = {}, severity = 'info') => {
    let carriedDrops = 0;
    try {
      const definition = definitions[event];
      if (!definition || !['info', 'warn', 'error'].includes(severity)) return;
      const record = { event, severity, timestamp: new Date(now()).toISOString(),
        processUptimeSeconds: uptime(), sequence: ++sequence };
      for (const [key, validate] of Object.entries(definition)) {
        if (Object.hasOwn(fields, key) && validate(fields[key])) record[key] = fields[key];
      }
      carriedDrops = dropped;
      if (carriedDrops) record.droppedEvents = carriedDrops;
      dropped = 0;
      const pending = sink(`${JSON.stringify(record)}\n`, severity);
      // If this record was carrying earlier losses, those losses still need to
      // be reported when its asynchronous write fails too.
      pending?.catch?.(() => { dropped += carriedDrops + 1; });
    } catch { dropped += carriedDrops + 1; }
  };
}

// Observability must never change the weather engine's queue or its failure behavior.
export function emitDiagnostic(emit, event, fields = {}, severity = 'info') {
  try { const pending = emit?.(event, fields, severity); pending?.catch?.(() => {}); } catch { /* best effort */ }
}

export function observeMatter(node, emit, { now = Date.now, uptime = () => process.uptime() } = {}) {
  let lastLifecycleEventAt = null;
  let lastSessionEventAt = null;
  const remove = [];
  function counts() {
    const sessions = Object.values(node.state.sessions.sessions);
    return { sessionCount: sessions.length,
      subscriptionCount: sessions.reduce((sum, session) => sum + session.numberOfActiveSubscriptions, 0) };
  }
  function listen(observable, event, lifecycle) {
    const listener = () => {
      try {
        const at = new Date(now()).toISOString();
        if (lifecycle) lastLifecycleEventAt = at;
        else lastSessionEventAt = at;
        emitDiagnostic(emit, event, counts());
      } catch { /* A diagnostic callback must not fail an SDK transition. */ }
    };
    observable.on(listener);
    remove.push(() => observable.off(listener));
  }
  for (const [property, event] of [['online', 'online'], ['goingOffline', 'going_offline'],
    ['offline', 'offline'], ['commissioned', 'commissioned'], ['decommissioned', 'decommissioned']]) {
    listen(node.lifecycle[property], `matter.${event}`, true);
  }
  for (const [property, event] of [['opened', 'session_opened'], ['closed', 'session_closed'],
    ['subscriptionsChanged', 'subscriptions_changed']]) {
    listen(node.events.sessions[property], `matter.${event}`, false);
  }
  return {
    status: () => ({ ...counts(), processUptimeSeconds: uptime(), lastLifecycleEventAt, lastSessionEventAt }),
    close: () => { for (const dispose of remove.splice(0)) { try { dispose(); } catch { /* best effort */ } } },
  };
}
