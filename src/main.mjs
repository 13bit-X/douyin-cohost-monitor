import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createMonitor } from './monitor.mjs';
import { createHistoryServer } from './history.mjs';
import { observeDouyinDirect } from './douyin-direct.mjs';
import { createCookieSettings } from './douyin-cookie-settings.mjs';
import { parseRoomInput } from './douyin-room.mjs';
import { createNotificationSettings } from './notification-settings.mjs';

function config(env, dryRun) {
  const rooms = [...new Set((env.DOUYIN_ROOMS ?? '').split(/[\s,]+/).filter(Boolean).map(entry => {
    const room = parseRoomInput(entry);
    if (!room?.roomId) throw new Error('DOUYIN_ROOMS 必须使用房间标识或 live.douyin.com 直播链接');
    return room.roomId;
  }))];
  const port = Number(env.PORT || 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 无效');
  const directory = resolve(env.DATA_DIR || 'data', ...(dryRun ? ['preview'] : []));
  mkdirSync(directory, { recursive: true });
  return {
    rooms, port,
    host: dryRun ? '127.0.0.1' : env.HOST?.trim() || '0.0.0.0',
    databasePath: resolve(directory, 'history.sqlite3'), cookiePath: resolve(directory, 'douyin-cookie.json'),
    notificationPath: resolve(directory, 'notification-settings.json'),
    workerPath: env.DOUYIN_COLLECTOR_PATH,
  };
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const settings = config(process.env, dryRun);
  const cookieSettings = createCookieSettings(settings.cookiePath, process.env.DOUYIN_COOKIE);
  const notificationSettings = createNotificationSettings(settings.notificationPath, process.env);
  if (process.env.DOUYIN_TRANSPORT?.trim() === 'browser') {
    console.warn('浏览器采集已移除，现使用 HTTP 和 WebSocket 直连。');
  }
  if (!cookieSettings.cookies.length) console.info('等待配置抖音 Cookie，历史网页仍可访问。');
  const measureLatency = !dryRun && process.env.DOUYIN_LATENCY_LOG === '1';
  const latencyRunId = measureLatency ? randomUUID() : undefined;
  const onTiming = measureLatency
    ? record => console.info(`douyin-latency ${JSON.stringify({ ...record, runId: latencyRunId })}`)
    : undefined;
  const monitor = createMonitor({
    ...settings,
    onTiming,
    getNotificationSettings: () => notificationSettings.current,
    ...(dryRun ? {
      async fetchImpl(_url, request) {
        console.info('本地预览模拟通知：%s', JSON.parse(request.body).title);
        return Response.json({ id: 'local-preview' });
      }
    } : {})
  });
  const shutdown = new AbortController();
  let collector;
  const server = createHistoryServer({
    monitor, signal: shutdown.signal, onMonitoringChanged: () => collector?.refresh(),
    resolveRoom: input => collector?.resolveRoom(input),
    cookieSettings, notificationSettings,
    replaceCookies: (cookies, save) => collector?.replaceCookies(cookies, save),
    getQueryBlockedUntil: () => collector?.getQueryBlockedUntil(),
  });
  let listening = false;
  let closing;
  let sending;
  let retry;
  let historyCleanup;

  function purgeHistory() {
    try {
      monitor.purgeRemovedRooms();
    } catch (error) {
      console.error('清理已删除主播的历史失败:', error.message);
    }
  }

  const flush = () => {
    if (sending || shutdown.signal.aborted) return;
    sending = Promise.resolve().then(() => monitor.flush())
      .catch(error => console.error('通知处理失败:', error.message))
      .finally(() => { sending = undefined; });
  };
  function close() {
    if (closing) return closing;
    closing = (async () => {
      shutdown.abort();
      clearInterval(retry);
      clearInterval(historyCleanup);
      const results = await Promise.allSettled([
        collector?.close(),
        listening ? new Promise(accept => server.close(accept)) : undefined,
        sending
      ]);
      for (const result of results) {
        if (result.status === 'rejected') console.error('关闭服务失败:', result.reason.message);
      }
      await monitor.close();
    })();
    return closing;
  }
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => { close().catch(error => console.error(error.message)); });
  }

  try {
    purgeHistory();
    historyCleanup = setInterval(purgeHistory, 60_000);
    await new Promise((accept, reject) => {
      server.once('error', reject);
      server.listen(settings.port, settings.host, () => {
        server.off('error', reject);
        listening = true;
        accept();
      });
    });
    retry = setInterval(flush, 1000);
    flush();
    collector = await observeDouyinDirect({
      roomIds: monitor.roomIds,
      isEnabled: monitor.isEnabled,
      getRoomEntry: monitor.getRoomEntry,
      onEntryState: monitor.setEntryState,
      clock: monitor.douyinClock,
      measureLatency,
      onTiming,
      earlyRosterProbe: !dryRun && process.env.DOUYIN_EARLY_ROSTER_PROBE === '1',
      workerPath: settings.workerPath,
      cookies: cookieSettings.cookies,
      signal: shutdown.signal,
      onFatal(error) {
        console.error(error.message);
        process.exitCode = 1;
        close().catch(failure => console.error(failure.message));
      },
      ingest(event) {
        if (shutdown.signal.aborted) return;
        monitor.ingest(event);
        flush();
      }
    });
    if (shutdown.signal.aborted) return;
    collector.refresh();
    if (measureLatency) onTiming({ stage: 'ready', mark: { at: Date.now(), mono: performance.now() } });
    if (dryRun) console.info('本地预览已启用，ntfy 通知使用模拟响应。');
    console.info('已配置 %d 个抖音直播间，采集方式 direct，历史网页端口 %d',
      [...monitor.roomIds()].length, settings.port);
  } catch (error) {
    await close();
    if (error.name !== 'AbortError') throw error;
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
