import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHistoryServer } from '../src/history.mjs';
import { createMonitor } from '../src/monitor.mjs';
import { createNotificationSettings } from '../src/notification-settings.mjs';

test('网页通知设置脱敏保存，监控即时切换服务器和主题', async t => {
  using directory = mkdtempDisposableSync(join(tmpdir(), 'notification-settings-'));
  const path = join(directory.path, 'settings.json');
  const env = { NTFY_TOPIC: 'old-topic', NTFY_TOKEN: 'old-token' };
  const notificationSettings = createNotificationSettings(path, env);
  const published = [];
  const monitor = createMonitor({
    databasePath: ':memory:',
    getNotificationSettings: () => notificationSettings.current,
    async fetchImpl(url, { headers, body }) {
      published.push({ url, token: headers.Authorization, topic: JSON.parse(body).topic });
      return new Response(null, { status: 200 });
    },
  });
  const server = createHistoryServer({ monitor, notificationSettings });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await monitor.close();
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const api = base + '/api/settings/notifications';
  const put = (settings, headers) => fetch(api, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(settings),
  });

  assert.equal((await fetch(base + '/settings/notifications')).status, 200);
  assert.deepEqual(await (await fetch(api)).json(), {
    enabled: true, serverUrl: 'https://ntfy.sh/', topic: 'old-topic', tokenConfigured: true,
  });
  assert.equal((await put({}, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await put({ enabled: true, serverUrl: 'file:///etc/passwd', topic: 'new-topic' })).status, 400);
  const desired = { enabled: true, serverUrl: 'https://ntfy.example/push/', topic: 'new-topic' };
  assert.deepEqual(await (await put(desired)).json(), { ...desired, tokenConfigured: false });
  assert.deepEqual(await (await put({ ...desired, token: 'test-token' })).json(), { ...desired, tokenConfigured: true });
  assert.deepEqual(await (await put(desired)).json(), { ...desired, tokenConfigured: true });

  const ingest = (roomId, channelId) => monitor.ingest({
    roomId, channelId, anchor: '合成主播', type: 'presence', active: true, at: Date.now(),
  });
  ingest('1001', '2001');
  await monitor.flush();
  assert.deepEqual(published, [{ url: desired.serverUrl, token: 'Bearer test-token', topic: desired.topic }]);

  const disabled = { ...desired, enabled: false };
  assert.deepEqual(await (await put({ ...disabled, token: '' })).json(), { ...disabled, tokenConfigured: false });
  assert.deepEqual(createNotificationSettings(path, env).status(), { ...disabled, tokenConfigured: false });
  ingest('1002', '2002');
  await monitor.flush();
  assert.equal(monitor.listSessions({ roomId: '1002' })[0].notificationStatus, 'skipped');
  assert.equal(published.length, 1);
});
