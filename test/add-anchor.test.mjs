import assert from 'node:assert/strict';
import { mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { verifyRoomPage } from '../src/douyin-room-verification.mjs';
import { parseRoomInput } from '../src/douyin-room.mjs';
import { createHistoryServer } from '../src/history.mjs';
import { createMonitor } from '../src/monitor.mjs';

const roomId = 'Test_anchor.8';
const secUid = 'MS4_Synthetic-Profile';
const profileUrl = 'https://www.douyin.com/user/' + secUid;

test('解析抖音号、直播间链接和主播主页', () => {
  assert.deepEqual(parseRoomInput('  ' + roomId + '  '), { roomId });
  assert.deepEqual(parseRoomInput('https://live.douyin.com/' + roomId + '/?from=share'), { roomId });
  assert.deepEqual(parseRoomInput(profileUrl + '?from_tab_name=main&vid=123'), { secUid, profileUrl });
  assert.deepEqual(parseRoomInput('123456789012345678901234'), { roomId: '123456789012345678901234' });
  assert.deepEqual(parseRoomInput('Aa1234567890_bc.'), { roomId: 'Aa1234567890_bc.' });
  for (const invalid of ['.', '..', 'a-b', 'Aa1234567890_ab.c', 'https://live.douyin.com/%2froom',
    'https://live.douyin.com.evil.test/' + roomId, 'https://www.douyin.com/video/123']) {
    assert.equal(parseRoomInput(invalid), null, invalid);
  }
});

test('网页添加主播后可筛选历史、暂停并在重启后保留', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'douyin-add-anchor-'));
  const settings = { databasePath: join(directory, 'history.sqlite3'), rooms: ['12345'] };
  const anchor = '合成主播';
  const resolvedInputs = [];
  const resolveRoom = async input => {
    resolvedInputs.push(input);
    if (input.roomId === roomId || input.secUid === secUid) {
      return { roomId, anchor, ownerId: '34567', broadcasting: true };
    }
    if (input.roomId === '54321') return { roomId: '54321', anchor, ownerId: '34567' };
    if (input.roomId === 'NewEntry') return { roomId: 'NewEntry', anchor: '改名后的主播', ownerId: '34567' };
    if (input.roomId === 'OtherEntry') return { roomId: 'OtherEntry', anchor, ownerId: '98765' };
    if (input.roomId === 'Awaiting_1') return { roomId: input.roomId, pending: true };
    if (input.profileUrl) return verifyRoomPage(input, {
      fetchImpl: async () => new Response('<title>抖音</title>', { headers: { 'Content-Type': 'text/html' } }),
    });
    return null;
  };
  let monitor = createMonitor(settings);
  let refreshes = 0;
  const server = createHistoryServer({ monitor, resolveRoom, onMonitoringChanged: () => { refreshes += 1; } });
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const request = (path, method, body, site = 'same-origin') => fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': site },
      body: JSON.stringify(body),
    });
    const add = (input, site) => request('/api/rooms', 'POST', { input }, site);
    assert.equal((await add(roomId, 'cross-site')).status, 403);
    assert.equal((await add('bad-id')).status, 400);
    assert.deepEqual(resolvedInputs, []);
    assert.equal((await add('Missing')).status, 422);
    const unavailable = await add(profileUrl + '-Unavailable');
    assert.equal(unavailable.status, 422);
    assert.match((await unavailable.json()).error, /在抖音查看主播的抖音号或直播间链接后添加/);
    assert.equal(refreshes, 0);

    const created = await add(profileUrl + '?vid=123');
    assert.equal(created.status, 201);
    assert.deepEqual(await created.json(), { roomId, anchor });
    assert.deepEqual(resolvedInputs.at(-1), { secUid, profileUrl });
    assert.equal(refreshes, 1);

    for (const input of ['https://live.douyin.com/' + roomId, '54321']) {
      const duplicate = await add(input);
      assert.equal(duplicate.status, 200);
      assert.deepEqual(await duplicate.json(), { roomId, anchor, duplicate: true });
    }

    const { rooms } = await fetch(base + '/api/rooms').then(response => response.json());
    assert.deepEqual(rooms.map(room => room.roomId), ['12345', roomId]);
    assert.equal(rooms[1].anchor, anchor);

    monitor.ingest({ type: 'presence', roomId, anchor, active: true, channelId: '78213' });
    const { sessions } = await fetch(base + '/api/sessions?' + new URLSearchParams({ roomId }))
      .then(response => response.json());
    assert.deepEqual(sessions[0].rooms, [{ roomId, anchor, ownerId: '34567' }]);
    const update = await request('/api/rooms/' + encodeURIComponent(roomId) + '/monitoring', 'PUT', { enabled: false });
    assert.deepEqual(await update.json(), { enabled: false });
    assert.equal(monitor.isEnabled(roomId), false);

    const entryPath = '/api/rooms/' + encodeURIComponent(roomId) + '/entry';
    const changeEntry = (input, site) => request(entryPath, 'PUT', { input }, site);
    assert.equal((await changeEntry('NewEntry', 'cross-site')).status, 403);
    assert.equal((await changeEntry('OtherEntry')).status, 409);
    assert.equal((await changeEntry('Awaiting_1')).status, 422);
    assert.equal((await request('/api/rooms/12345/entry', 'PUT', { input: 'OtherEntry' })).status, 409);
    assert.equal(monitor.getRoomEntry(roomId).entryId, roomId);
    const replaced = await changeEntry('https://live.douyin.com/NewEntry?anchor_id=98765');
    assert.equal(replaced.status, 200);
    assert.deepEqual(await replaced.json(), { roomId, entryId: 'NewEntry', anchor: '改名后的主播' });
    assert.equal(monitor.isEnabled(roomId), false);
    assert.equal((await add('NewEntry')).status, 200);
    assert.equal((await add('OtherEntry')).status, 201);

    const pending = await add('Awaiting_1');
    assert.equal(pending.status, 201);
    assert.deepEqual(await pending.json(), { roomId: 'Awaiting_1', anchor: '', pending: true });

    await monitor.close();
    monitor = createMonitor({ ...settings, rooms: [...settings.rooms, 'NewEntry'] });
    const restored = monitor.listRooms().find(room => room.roomId === roomId);
    assert.equal(restored?.anchor, '改名后的主播');
    assert.equal(restored.entryId, 'NewEntry');
    assert.equal(restored.ownerId, '34567');
    assert.equal(restored.enabled, false);
    assert.equal(monitor.listSessions({ roomId }).length, 1);
    assert.equal(monitor.listRooms().some(room => room.roomId === 'NewEntry'), false);
    assert.equal(monitor.listRooms().find(room => room.roomId === 'Awaiting_1')?.active, null);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await monitor.close();
    for (const filename of await readdir(directory)) await unlink(join(directory, filename));
    await rmdir(directory);
  }
});
