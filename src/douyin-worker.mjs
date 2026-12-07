import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseDouyinJson } from './douyin-snapshot.mjs';

const PROTOCOL_VERSION = 1;
const START_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;
const SHUTDOWN_TIMEOUT_MS = 1500;
// An 8 MiB protobuf payload grows after base64 encoding and JSON framing.
const MAX_LINE_BYTES = 12 * 1024 * 1024;
const MAX_PENDING = 256;
const CREDENTIAL_ENV_KEYS = new Set(['DOUYIN_COOKIE', 'DOUYIN_COOKIES', 'DY_COOKIES', 'NTFY_TOKEN', 'AUDIT_ROOM_COOKIE']);
const WORKER_FAILURES = new Set([
  'request_queue', 'request_timeout', 'request_canceled', 'dns', 'tls', 'connect', 'proxy_http', 'transport',
  'http_status', 'response_too_large', 'invalid_json',
]);

export async function startDouyinWorker({ workerPath, workerArgs = [], onPush, onSocket, onFatal, signal, logger = console } = {}) {
  signal?.throwIfAborted();
  const executable = workerPath || resolve('data/bin', process.platform === 'win32' ? 'douyin-collector.exe' : 'douyin-collector');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !CREDENTIAL_ENV_KEYS.has(key.toUpperCase())));
  const child = spawn(executable, workerArgs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
  const ready = Promise.withResolvers();
  const exited = Promise.withResolvers();
  const pending = new Map();
  let nextId = 0;
  let started = false;
  let stopping = false;
  let closed = false;
  let closing;
  let lineParts = [];
  let lineBytes = 0;

  function rejectPending(error) {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    pending.clear();
  }

  function fail(error) {
    if (stopping) return;
    stopping = true;
    lineParts = [];
    ready.reject(error);
    rejectPending(error);
    if (!closed) child.kill();
    if (started && !signal?.aborted) {
      void Promise.resolve().then(() => onFatal?.(error)).catch(() => logger.warn('纯数据采集器退出处理失败'));
    }
  }

  function dispatch(line) {
    let message;
    try {
      message = parseDouyinJson(line);
    } catch {
      fail(new Error('纯数据采集器返回了无效消息'));
      return;
    }
    if (message?.kind === 'ready' && !started) {
      if (message.protocol !== PROTOCOL_VERSION) {
        fail(new Error('纯数据采集器版本不匹配，请使用当前代码重新构建采集器'));
        return;
      }
      started = true;
      ready.resolve();
      return;
    }
    if (message?.kind === 'result') {
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) {
        const error = new Error('纯数据采集请求失败');
        error.code = WORKER_FAILURES.has(message.failure) ? message.failure : 'worker_error';
        if (Number.isInteger(message.httpStatus) && message.httpStatus >= 100 && message.httpStatus <= 599) {
          error.httpStatus = message.httpStatus;
        }
        if (error.httpStatus === 429 && Number.isSafeInteger(message.retryAfterMs) && message.retryAfterMs >= 0) {
          error.retryAfterMs = message.retryAfterMs;
        }
        request.reject(error);
      } else {
        const { data, date, age } = message;
        request.resolve(request.withMetadata ? { data, date, age } : data);
      }
      return;
    }
    const handle = message?.kind === 'push' ? onPush : message?.kind === 'socket' ? onSocket : undefined;
    if (handle) {
      void Promise.resolve().then(() => {
        if (!stopping) return handle(message);
      }).catch(() => logger.warn('处理纯数据采集消息失败'));
    }
  }

  function receive(chunk) {
    for (let from = 0; from < chunk.length && !stopping;) {
      const boundary = chunk.indexOf(0x0a, from);
      const part = chunk.subarray(from, boundary < 0 ? chunk.length : boundary);
      lineBytes += part.length;
      if (lineBytes > MAX_LINE_BYTES) {
        fail(new Error('纯数据采集器返回的消息过长'));
        return;
      }
      if (part.length) lineParts.push(part);
      if (boundary < 0) return;
      const line = Buffer.concat(lineParts, lineBytes).toString('utf8').trimEnd();
      lineParts = [];
      lineBytes = 0;
      if (line) dispatch(line);
      from = boundary + 1;
    }
  }

  child.stdout.on('data', receive);
  child.stdout.on('error', () => fail(new Error('读取纯数据采集器输出失败')));
  child.stderr.resume();
  child.stdin.on('error', () => fail(new Error('无法写入纯数据采集器')));
  child.once('error', error => {
    fail(new Error(error.code === 'ENOENT' ? '找不到纯数据采集器，请先运行 npm run build:collector' : '无法启动纯数据采集器'));
  });
  child.once('close', (code, exitSignal) => {
    closed = true;
    exited.resolve();
    fail(new Error(`纯数据采集器已退出（${code ?? exitSignal ?? '未知原因'}）`));
  });

  function call(action, args = {}, { withMetadata = false } = {}) {
    if (stopping) return Promise.reject(new Error('纯数据采集器已停止'));
    if (pending.size >= MAX_PENDING) return Promise.reject(new Error('纯数据采集请求过多'));
    const id = ++nextId;
    let packet;
    try {
      packet = JSON.stringify({ ...args, id, action }) + '\n';
    } catch {
      return Promise.reject(new Error('纯数据采集请求无效'));
    }
    return new Promise((resolveRequest, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        const error = new Error('纯数据采集请求超时');
        error.code = 'worker_timeout';
        reject(error);
      }, REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve: resolveRequest, reject, timer, withMetadata });
      child.stdin.write(packet, error => {
        if (error) fail(new Error('无法写入纯数据采集器'));
      });
    });
  }

  function close() {
    if (closing) return closing;
    const error = new Error('纯数据采集器已停止');
    stopping = true;
    ready.reject(error);
    rejectPending(error);
    signal?.removeEventListener('abort', close);
    closing = (async () => {
      if (closed) return;
      child.stdin.end();
      await Promise.race([exited.promise, delay(SHUTDOWN_TIMEOUT_MS, undefined, { ref: false })]);
      if (closed) return;
      child.kill();
      await Promise.race([exited.promise, delay(SHUTDOWN_TIMEOUT_MS, undefined, { ref: false })]);
    })();
    return closing;
  }

  const startupTimer = setTimeout(() => fail(new Error('等待纯数据采集器启动超时')), START_TIMEOUT_MS);
  signal?.addEventListener('abort', close, { once: true });
  if (signal?.aborted) void close();
  try {
    await ready.promise;
    signal?.throwIfAborted();
    return { call, close };
  } catch (error) {
    await close();
    throw error;
  } finally {
    clearTimeout(startupTimer);
  }
}
