import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import manifest from '../package.json' with { type: 'json' };
import { DOUYIN_AVATAR_DOMAINS } from './douyin-avatar.mjs';
import { parseDouyinCookies } from './douyin.mjs';
import { isRoomId, parseRoomInput } from './douyin-room.mjs';
import { RoomVerificationError } from './douyin-room-verification.mjs';
import { ROOM_HISTORY_RETENTION_DAYS } from './monitor.mjs';
import { NotificationSettingsError } from './notification-settings.mjs';

const assets = new Map([
  ['/', ['../public/index.html', 'text/html; charset=utf-8']],
  ['/app.css', ['../public/app.css', 'text/css; charset=utf-8']],
  ['/theme.js', ['../public/theme.js', 'text/javascript; charset=utf-8']],
  ['/logo.png', ['../public/logo.png', 'image/png']],
  ['/app.mjs', ['../public/app.mjs', 'text/javascript; charset=utf-8']],
  ['/settings/notifications', ['../public/notification-settings.html', 'text/html; charset=utf-8']],
  ['/notification-settings.mjs', ['../public/notification-settings.mjs', 'text/javascript; charset=utf-8']],
  ['/douyin-avatar.mjs', ['./douyin-avatar.mjs', 'text/javascript; charset=utf-8']],
  ['/douyin-room.mjs', ['./douyin-room.mjs', 'text/javascript; charset=utf-8']],
]);

const imageSources = DOUYIN_AVATAR_DOMAINS
  .flatMap(domain => ['https://' + domain, 'https://*.' + domain])
  .join(' ');

const responseHeaders = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' " + imageSources + "; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

function send(response, method, status, type, body, extraHeaders) {
  response.writeHead(status, {
    ...responseHeaders,
    ...extraHeaders,
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(body),
  });
  response.end(method === 'HEAD' ? undefined : body);
}

function sendJson(response, method, status, result, extraHeaders) {
  send(response, method, status, 'application/json; charset=utf-8', JSON.stringify(result), extraHeaders);
}

function sessionQuery(params) {
  const roomId = params.get('roomId') || undefined;
  const rawLimit = params.get('limit') ?? '50';
  const limit = Number(rawLimit);

  if (roomId && !isRoomId(roomId)) return { error: '直播间标识无效' };
  if (!/^\d+$/.test(rawLimit) || !Number.isInteger(limit) || limit < 1 || limit > 200) {
    return { error: '每页记录数应介于 1 和 200 之间' };
  }
  const cursor = params.get('before');
  if (cursor === null) return { roomId, limit };
  const match = /^(-?\d{1,16}):([1-9]\d{0,15})$/.exec(cursor);
  const at = Number(match?.[1]);
  const id = Number(match?.[2]);
  if (!Number.isSafeInteger(at) || !Number.isSafeInteger(id)) return { error: '分页位置无效' };
  return { roomId, limit, before: { at, id } };
}

function allowSettingsRequest(request, response) {
  const source = request.headers['sec-fetch-site'];
  if (source && source !== 'same-origin' && source !== 'none') {
    sendJson(response, request.method, 403, { error: '请通过监控页提交设置' });
    return false;
  }
  return true;
}

async function readJson(request, response, limit) {
  if (!allowSettingsRequest(request, response)) return;
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    sendJson(response, request.method, 415, { error: '请使用 JSON 提交设置' });
    return;
  }
  let body = '';
  request.setEncoding('utf8');
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    body += chunk;
    if (body.length > limit) {
      request.resume();
      sendJson(response, request.method, 413, { error: '提交内容过长' });
      return;
    }
  }
  try {
    return { value: JSON.parse(body) };
  } catch {
    sendJson(response, request.method, 400, { error: '提交内容不是有效的 JSON' });
  }
}

async function updateMonitoring(request, response, saveEnabled, onMonitoringChanged) {
  const body = await readJson(request, response, 256);
  if (!body) return;
  const enabled = body.value?.enabled;
  if (typeof enabled !== 'boolean') {
    sendJson(response, request.method, 400, { error: '请选择开启或暂停监控' });
    return;
  }
  const updated = saveEnabled(enabled);
  if (updated === null) {
    sendJson(response, request.method, 404, { error: '这个直播间未配置监控' });
    return;
  }
  onMonitoringChanged?.();
  sendJson(response, request.method, 200, { enabled: updated });
}

async function saveRoom(request, response, { monitor, logger, onMonitoringChanged, resolveRoom }, roomId) {
  const body = await readJson(request, response, 4096);
  if (!body) return;
  const input = parseRoomInput(body.value?.input);
  if (!input) {
    sendJson(response, request.method, 400, { error: '请输入有效的抖音号、主播主页或直播间链接' });
    return;
  }
  let room;
  try {
    room = await resolveRoom?.(input);
  } catch (error) {
    if (error instanceof RoomVerificationError) {
      sendJson(response, request.method, 422, { error: error.message });
      return;
    }
    logger.warn?.('解析抖音主播失败:', error.message);
    sendJson(response, request.method, 502, { error: '抖音暂时无法访问，请稍后重试' });
    return;
  }
  if (room === undefined) {
    sendJson(response, request.method, 503, { error: '采集器尚未就绪，请稍后重试' });
    return;
  }
  if (!room) {
    sendJson(response, request.method, 422, { error: '未能核实主播直播间，请检查地址或尝试输入抖音号' });
    return;
  }
  const result = roomId ? monitor.updateRoomEntry(roomId, room) : monitor.addRoom(room);
  if (result.error) {
    sendJson(response, request.method, result.status ?? 409, { error: result.error });
    return;
  }
  if (!result.duplicate) onMonitoringChanged?.();
  sendJson(response, request.method, roomId || result.duplicate ? 200 : 201, result);
}

export function createHistoryServer({
  monitor, logger = console, onMonitoringChanged, resolveRoom, cookieSettings, replaceCookies, notificationSettings,
  signal, getQueryBlockedUntil,
}) {
  const staticFiles = new Map(Array.from(assets, ([route, [filename, mime]]) => {
    const file = readFileSync(new URL(filename, import.meta.url));
    const body = route === '/' ? file.toString('utf8').replace('{{version}}', () => manifest.version) : file;
    return [route, { mime, body }];
  }));
  let savingCookie = false;
  const eventStreams = new Set();
  let stopDashboardEvents;
  let heartbeat;

  function broadcast(frame) {
    for (const stream of eventStreams) {
      if (stream.destroyed || stream.writableEnded) continue;
      if (stream.writableNeedDrain) stream.destroy();
      else stream.write(frame);
    }
  }

  function openEventStream(response) {
    if (signal?.aborted) {
      response.writeHead(503, responseHeaders).end();
      return;
    }
    response.writeHead(200, {
      ...responseHeaders,
      'Cache-Control': 'no-store, no-transform',
      'Content-Type': 'text/event-stream; charset=utf-8',
      'X-Accel-Buffering': 'no',
    });
    eventStreams.add(response);
    response.once('close', () => {
      eventStreams.delete(response);
      if (eventStreams.size) return;
      stopDashboardEvents?.();
      stopDashboardEvents = undefined;
      clearInterval(heartbeat);
    });
    if (eventStreams.size === 1) {
      stopDashboardEvents = monitor.subscribeDashboard(() => broadcast('event: update\ndata: {}\n\n'));
      heartbeat = setInterval(() => broadcast(': keep-alive\n\n'), 15_000);
      heartbeat.unref();
    }
    response.write('retry: 1000\nevent: ready\ndata: {}\n\n');
  }

  function closeEventStreams() {
    for (const stream of eventStreams) stream.end();
  }
  signal?.addEventListener('abort', closeEventStreams, { once: true });

  function cookieStatus() {
    const status = cookieSettings.status();
    const queryBlockedUntil = status.configured ? getQueryBlockedUntil?.() : undefined;
    return { ...status, queryBlockedUntil };
  }

  async function updateCookie(request, response) {
    const body = await readJson(request, response, 32_800);
    if (!body) return;
    const header = body.value?.cookie;
    if (typeof header !== 'string' || header.length > 16_384) {
      sendJson(response, request.method, 400, { error: '请输入有效的 Cookie 请求头' });
      return;
    }
    let cookies;
    try {
      cookies = parseDouyinCookies(header);
    } catch {
      sendJson(response, request.method, 400, { error: 'Cookie 必须为单行请求头，请检查格式或重名项' });
      return;
    }
    if (header.trim() && !cookies.length) {
      sendJson(response, request.method, 400, { error: '未找到可保存的 Cookie' });
      return;
    }
    if (savingCookie) {
      sendJson(response, request.method, 409, { error: '正在应用另一项 Cookie 设置，请稍后重试' });
      return;
    }
    savingCookie = true;
    try {
      const update = replaceCookies?.(cookies, () => cookieSettings.save(header.trim(), cookies));
      if (!update) {
        sendJson(response, request.method, 503, { error: '采集器尚未就绪，请稍后重试' });
        return;
      }
      await update;
      sendJson(response, request.method, 200, cookieStatus());
    } catch {
      sendJson(response, request.method, 500, { error: '无法保存或应用 Cookie，请检查格式后重试' });
    } finally {
      savingCookie = false;
    }
  }

  const server = createServer(async (request, response) => {
    const { method } = request;

    let url;
    try {
      url = new URL(request.url, 'http://localhost');
    } catch {
      sendJson(response, method, 400, { error: '请求地址无效' });
      return;
    }

    try {
      if (url.pathname === '/api/events') {
        if (method === 'GET') openEventStream(response);
        else sendJson(response, method, 405, { error: '此地址不支持该请求方法' }, { Allow: 'GET' });
        return;
      }
      if (url.pathname === '/api/settings/notifications' && notificationSettings) {
        if (method === 'PUT') {
          const body = await readJson(request, response, 16_384);
          if (!body) return;
          try {
            sendJson(response, method, 200, notificationSettings.save(body.value));
          } catch (error) {
            if (!(error instanceof NotificationSettingsError)) throw error;
            sendJson(response, method, 400, { error: error.message });
          }
        } else if (method === 'GET' || method === 'HEAD') {
          sendJson(response, method, 200, notificationSettings.status());
        } else {
          sendJson(response, method, 405, { error: '此地址不支持该请求方法' }, { Allow: 'GET, HEAD, PUT' });
        }
        return;
      }
      if (url.pathname === '/api/settings/douyin-cookie' && cookieSettings) {
        if (method === 'PUT') await updateCookie(request, response);
        else if (method === 'GET' || method === 'HEAD') sendJson(response, method, 200, cookieStatus());
        else sendJson(response, method, 405, { error: '此地址不支持该请求方法' }, { Allow: 'GET, HEAD, PUT' });
        return;
      }
      const monitoringPath = /^\/api\/rooms\/([^/]+)\/monitoring$/.exec(url.pathname);
      const roomMonitoring = monitoringPath && isRoomId(monitoringPath[1]) ? monitoringPath[1] : undefined;
      const allMonitoring = url.pathname === '/api/monitoring';
      const monitoring = allMonitoring || roomMonitoring;
      const rooms = url.pathname === '/api/rooms';
      const roomPath = /^\/api\/rooms\/([^/]+)$/.exec(url.pathname);
      const entryPath = /^\/api\/rooms\/([^/]+)\/entry$/.exec(url.pathname);
      if (entryPath && method === 'PUT') {
        const roomId = entryPath[1];
        if (!isRoomId(roomId)) {
          sendJson(response, method, 400, { error: '监控记录标识无效' });
          return;
        }
        await saveRoom(request, response, { monitor, logger, onMonitoringChanged, resolveRoom }, roomId);
        return;
      }
      if (roomPath && method === 'DELETE') {
        const roomId = roomPath[1];
        if (!isRoomId(roomId)) {
          sendJson(response, method, 400, { error: '直播间标识无效' });
          return;
        }
        if (!allowSettingsRequest(request, response)) return;
        const purgeAt = monitor.removeRoom(roomId);
        if (!purgeAt) {
          sendJson(response, method, 404, { error: '这个直播间未配置监控' });
          return;
        }
        onMonitoringChanged?.();
        sendJson(response, method, 200, { roomId, purgeAt });
        return;
      }
      if (rooms && method === 'POST') {
        await saveRoom(request, response, { monitor, logger, onMonitoringChanged, resolveRoom });
        return;
      }
      if (monitoring && method === 'PUT') {
        const saveEnabled = allMonitoring ? monitor.setMonitoringEnabled
          : enabled => monitor.setEnabled(roomMonitoring, enabled);
        await updateMonitoring(request, response, saveEnabled, onMonitoringChanged);
        return;
      }
      if (roomPath || entryPath || monitoring || (method !== 'GET' && method !== 'HEAD')) {
        const allow = roomPath ? 'DELETE' : entryPath || monitoring ? 'PUT' : rooms ? 'GET, HEAD, POST' : 'GET, HEAD';
        sendJson(response, method, 405, { error: '此地址不支持该请求方法' }, { Allow: allow });
        return;
      }
      const file = staticFiles.get(url.pathname);
      if (file) {
        send(response, method, 200, file.mime, file.body);
      } else if (url.pathname === '/healthz') {
        sendJson(response, method, 200, { status: 'ok' });
      } else if (rooms) {
        const sampledAt = monitor.douyinClock.now();
        sendJson(response, method, 200, {
          rooms: monitor.listRooms(sampledAt), sampledAt, monitoringEnabled: monitor.isMonitoringEnabled(),
          douyinCookieConfigured: cookieSettings?.status().configured,
          removedHistoryRooms: monitor.listRemovedHistoryRooms(), historyRetentionDays: ROOM_HISTORY_RETENTION_DAYS,
        });
      } else if (url.pathname === '/api/sessions') {
        const query = sessionQuery(url.searchParams);
        if (query.error) {
          sendJson(response, method, 400, { error: query.error });
        } else {
          const { limit } = query;
          const sessions = monitor.listSessions({ ...query, limit: limit + 1 });
          let nextCursor = null;
          if (sessions.length > limit) {
            sessions.pop();
            const last = sessions.at(-1);
            nextCursor = Date.parse(last.firstSeenAt) + ':' + last.id;
          }
          sendJson(response, method, 200, { sessions, limit, nextCursor });
        }
      } else {
        sendJson(response, method, 404, { error: '页面不存在' });
      }
    } catch (error) {
      logger.error?.('处理监控请求失败', error);
      sendJson(response, method, 500, { error: '暂时无法处理监控请求' });
    }
  });
  server.once('close', () => signal?.removeEventListener('abort', closeEventStreams));
  return server;
}
