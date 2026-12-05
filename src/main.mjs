import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createMonitor } from './monitor.mjs';
import { createHistoryServer } from './history.mjs';
import { observeDouyin } from './douyin.mjs';
import { observeDouyinDirect } from './douyin-direct.mjs';
import { observeDouyinAuto } from './douyin-transport.mjs';
import { createCookieSettings } from './douyin-cookie-settings.mjs';
import { parseRoomInput } from './douyin-room.mjs';

const defaults = '926248861661,812195156626,114687942812';

function config(env, dryRun) {
  const rooms = [...new Set((env.DOUYIN_ROOMS || defaults).trim().split(/[\s,]+/).map(entry => {
    const room = parseRoomInput(entry);
    if (!room?.roomId) throw new Error('DOUYIN_ROOMS 必须使用房间标识或 live.douyin.com 直播链接');
    return room.roomId;
  }))];
  const ntfyTopic = dryRun ? 'local-preview' : env.NTFY_TOPIC?.trim();
  if (!ntfyTopic || !/^[a-zA-Z0-9_-]{1,64}$/.test(ntfyTopic)) {
    throw new Error('请设置有效的 NTFY_TOPIC（1 至 64 个字母、数字、下划线或连字符）');
  }
  const port = Number(env.PORT || 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 无效');
  const transport = env.DOUYIN_TRANSPORT?.trim() || 'auto';
  if (!['auto', 'direct', 'browser'].includes(transport)) throw new Error('DOUYIN_TRANSPORT 必须是 auto、direct 或 browser');
  const directory = resolve(env.DATA_DIR || 'data', ...(dryRun ? ['preview'] : []));
  mkdirSync(directory, { recursive: true });
  return {
    rooms, ntfyTopic, ntfyToken: dryRun ? undefined : env.NTFY_TOKEN?.trim(), port,
    host: dryRun ? '127.0.0.1' : env.HOST?.trim() || '0.0.0.0',
    databasePath: resolve(directory, 'history.sqlite3'), cookiePath: resolve(directory, 'douyin-cookie.json'),
    executablePath: env.CHROMIUM_EXECUTABLE_PATH, workerPath: env.DOUYIN_COLLECTOR_PATH, transport,
  };
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const settings = config(process.env, dryRun);
  const cookieSettings = createCookieSettings(settings.cookiePath, process.env.DOUYIN_COOKIE);
  const monitor = createMonitor({
    ...settings,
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
    monitor, onMonitoringChanged: () => collector?.refresh(),
    resolveRoom: input => collector?.resolveRoom(input),
    cookieSettings,
    replaceCookies: (cookies, save) => collector?.replaceCookies(cookies, save),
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
    const observe = { auto: observeDouyinAuto, browser: observeDouyin, direct: observeDouyinDirect }[settings.transport];
    collector = await observe({
      roomIds: monitor.roomIds,
      isEnabled: monitor.isEnabled,
      clock: monitor.douyinClock,
      executablePath: settings.executablePath,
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
    if (dryRun) console.info('本地预览已启用，ntfy 通知使用模拟响应。');
    console.info('监控 %d 个抖音直播间，采集方式 %s，历史网页端口 %d',
      [...monitor.roomIds()].length, collector.mode ?? settings.transport, settings.port);
  } catch (error) {
    await close();
    if (error.name !== 'AbortError') throw error;
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
