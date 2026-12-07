import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe } from 'node:diagnostics_channel';
import { performance } from 'node:perf_hooks';

const context = new AsyncLocalStorage();
const requests = new WeakMap();
const sockets = new WeakMap();
const connections = new WeakMap();
let subscribed = false;

function connectionKey({ host, hostname, protocol, port }) {
  return JSON.stringify([host, hostname, protocol, port]);
}

function beginConnection({ connector, connectParams }) {
  let pending = connections.get(connector);
  if (!pending) connections.set(connector, pending = new Map());
  const key = connectionKey(connectParams);
  const attempt = pending.get(key);
  // Undici identifies the connector, not an individual connection attempt.
  if (attempt) {
    attempt.active++;
    attempt.started = undefined;
  } else {
    pending.set(key, { active: 1, started: performance.now() });
  }
}

function finishConnection({ connector, connectParams, socket }) {
  const pending = connections.get(connector);
  const key = connectionKey(connectParams);
  const attempt = pending?.get(key);
  if (attempt && --attempt.active === 0) pending.delete(key);
  if (socket) {
    const connectMs = duration(attempt?.started, performance.now());
    sockets.set(socket, { used: false, connectMs });
  }
}

function duration(started, finished) {
  return finished >= started ? Math.round((finished - started) * 10) / 10 : undefined;
}

function subscribeOnce() {
  if (subscribed) return;
  subscribed = true;
  subscribe('undici:client:beforeConnect', beginConnection);
  subscribe('undici:client:connected', finishConnection);
  subscribe('undici:client:connectError', finishConnection);
  subscribe('undici:request:create', ({ request }) => {
    const timing = context.getStore();
    if (timing && timing.origin === request.origin && request.method === 'POST') {
      const sample = { created: performance.now() };
      requests.set(request, sample);
      timing.samples.push(sample);
    }
  });
  subscribe('undici:client:sendHeaders', ({ request, socket }) => {
    if (!socket) return;
    const sample = requests.get(request);
    const state = sockets.get(socket);
    if (sample) {
      sample.sentHeaders = performance.now();
      sample.sentBody = undefined;
      sample.receivedHeaders = undefined;
      sample.connection = state ? (state.used ? 'reused' : 'new') : 'unknown';
      sample.connectMs = state && !state.used ? state.connectMs : undefined;
    }
    sockets.set(socket, { used: true });
  });
  subscribe('undici:request:bodySent', ({ request }) => {
    const sample = requests.get(request);
    if (sample) sample.sentBody = performance.now();
  });
  subscribe('undici:request:headers', ({ request, response }) => {
    const sample = requests.get(request);
    if (sample && response.statusCode >= 200) sample.receivedHeaders = performance.now();
  });
}

export function createNtfyTiming(url) {
  let origin;
  try {
    origin = new URL(url).origin;
  } catch {
    return undefined;
  }
  subscribeOnce();
  const timing = { origin, samples: [] };
  return {
    run: fetchRequest => context.run(timing, fetchRequest),
    result() {
      if (timing.samples.length !== 1) return undefined;
      const [sample] = timing.samples;
      return {
        connection: sample.connection ?? 'unknown',
        socketWaitMs: duration(sample.created, sample.sentHeaders),
        connectMs: sample.connectMs,
        responseHeadersMs: duration(sample.sentBody, sample.receivedHeaders),
      };
    },
  };
}
