import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { DOUYIN_AVATAR_DOMAINS } from './douyin-avatar.mjs';

const assets = new Map([
  ['/', ['../public/index.html', 'text/html; charset=utf-8']],
  ['/app.css', ['../public/app.css', 'text/css; charset=utf-8']],
  ['/app.mjs', ['../public/app.mjs', 'text/javascript; charset=utf-8']],
  ['/douyin-avatar.mjs', ['./douyin-avatar.mjs', 'text/javascript; charset=utf-8']],
]);

const imageSources = DOUYIN_AVATAR_DOMAINS
  .flatMap(domain => ['https://' + domain, 'https://*.' + domain])
  .join(' ');

const responseHeaders = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src " + imageSources + "; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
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

  if (roomId && !/^\d{1,32}$/.test(roomId)) return { error: '直播间 ID 应为数字' };
  if (!/^\d+$/.test(rawLimit) || !Number.isInteger(limit) || limit < 1 || limit > 200) {
    return { error: '每页记录数应介于 1 和 200 之间' };
  }
  return { roomId, limit };
}

async function updateMonitoring(request, response, saveEnabled, onMonitoringChanged) {
  const source = request.headers['sec-fetch-site'];
  if (source && source !== 'same-origin' && source !== 'none') {
    sendJson(response, request.method, 403, { error: '请通过监控页修改开关' });
    return;
  }
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    sendJson(response, request.method, 415, { error: '开关设置需要使用 JSON' });
    return;
  }
  let body = '';
  request.setEncoding('utf8');
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    body += chunk;
    if (body.length > 256) {
      request.resume();
      sendJson(response, request.method, 413, { error: '开关设置内容过长' });
      return;
    }
  }
  let enabled;
  try {
    enabled = JSON.parse(body)?.enabled;
  } catch {
    // The type check below also covers invalid JSON.
  }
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

export function createHistoryServer({ monitor, logger = console, onMonitoringChanged }) {
  const staticFiles = new Map(Array.from(assets, ([route, [filename, mime]]) => [
    route,
    { mime, body: readFileSync(new URL(filename, import.meta.url)) },
  ]));

  return createServer(async (request, response) => {
    const { method } = request;

    let url;
    try {
      url = new URL(request.url, 'http://localhost');
    } catch {
      sendJson(response, method, 400, { error: '请求地址无效' });
      return;
    }

    try {
      const roomMonitoring = /^\/api\/rooms\/(\d{1,32})\/monitoring$/.exec(url.pathname);
      const allMonitoring = url.pathname === '/api/monitoring';
      const monitoring = allMonitoring || roomMonitoring;
      if (monitoring && method === 'PUT') {
        const saveEnabled = allMonitoring ? monitor.setMonitoringEnabled
          : enabled => monitor.setEnabled(roomMonitoring[1], enabled);
        await updateMonitoring(request, response, saveEnabled, onMonitoringChanged);
        return;
      }
      if (monitoring || (method !== 'GET' && method !== 'HEAD')) {
        const allow = monitoring ? 'PUT' : 'GET, HEAD';
        sendJson(response, method, 405, { error: '此地址不支持该请求方法' }, { Allow: allow });
        return;
      }
      const file = staticFiles.get(url.pathname);
      if (file) {
        send(response, method, 200, file.mime, file.body);
      } else if (url.pathname === '/healthz') {
        sendJson(response, method, 200, { status: 'ok' });
      } else if (url.pathname === '/api/rooms') {
        const sampledAt = monitor.douyinClock.now();
        sendJson(response, method, 200, {
          rooms: monitor.listRooms(sampledAt), sampledAt, monitoringEnabled: monitor.isMonitoringEnabled(),
        });
      } else if (url.pathname === '/api/sessions') {
        const query = sessionQuery(url.searchParams);
        if (query.error) {
          sendJson(response, method, 400, { error: query.error });
        } else {
          sendJson(response, method, 200, { sessions: monitor.listSessions(query), limit: query.limit });
        }
      } else {
        sendJson(response, method, 404, { error: '页面不存在' });
      }
    } catch (error) {
      logger.error?.('处理监控请求失败', error);
      sendJson(response, method, 500, { error: '暂时无法处理监控请求' });
    }
  });
}
