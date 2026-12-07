import assert from 'node:assert/strict';
import { mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createMonitor, ROOM_HISTORY_RETENTION_DAYS } from '../src/monitor.mjs';
import { createHistoryServer } from '../src/history.mjs';

const ORIGIN = 1_800_000_000_000;

function event(type, extra = {}) {
  return { type, roomId: '1001', anchor: '合成主播甲', channelId: '2001', at: ORIGIN, ...extra };
}

function setup(t, extra = {}) {
  const messages = [];
  const monitor = createMonitor({
    databasePath: ':memory:',
    getNotificationSettings: () => ({ enabled: true, serverUrl: 'https://ntfy.sh/', topic: 'synthetic_fixture', token: 'synthetic-token' }),
    fetchImpl: async (url, options) => {
      messages.push({ url, ...options, body: JSON.parse(options.body) });
      return new Response(null, { status: 200 });
    },
    logger: {},
    ...extra,
  });
  t.after(() => monitor.close());
  return { monitor, messages };
}

test('删除状态跨重启保留，重新添加取消清理，到期只移除该房间独有的历史', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'douyin-removed-room-test-'));
  const open = () => createMonitor({ databasePath: join(dir, 'monitor.sqlite'), rooms: ['1001', '1002'] });
  let monitor = open();
  t.after(async () => {
    await monitor.close();
    for (const filename of await readdir(dir)) await unlink(join(dir, filename));
    await rmdir(dir);
  });

  const now = Date.now();
  monitor.ingest(event('profile', { anchorId: '301', at: now - 30 }));
  monitor.ingest(event('profile', { roomId: '1002', anchorId: '302', at: now - 30 }));
  monitor.ingest(event('battle', { battleId: '3001', at: now - 20 }));
  monitor.ingest(event('presence', { active: true, channelId: '2002', at: now - 10 }));
  monitor.ingest(event('presence', { roomId: '1002', active: true, channelId: '2002', at: now - 10 }));
  monitor.setEnabled('1001', false);
  const due = now + ROOM_HISTORY_RETENTION_DAYS * 86_400_000;
  assert.equal(Date.parse(monitor.removeRoom('1001', now)), due);
  assert.equal(monitor.removeRoom('1001', now + 1), null);
  monitor.ingest(event('presence', { active: true, channelId: '2003', at: now + 1 }));
  await monitor.close();

  monitor = open();
  assert.deepEqual([...monitor.roomIds()], ['1002']);
  assert.equal(monitor.isEnabled('1001'), false);
  assert.deepEqual(monitor.listRemovedHistoryRooms().map(room => ({ ...room })), [{ roomId: '1001', anchor: '合成主播甲' }]);
  monitor.purgeRemovedRooms(due - 1);
  assert.equal(monitor.listSessions({ roomId: '1001' }).length, 2);

  assert.equal(monitor.addRoom({ roomId: '1003', ownerId: '301' }).roomId, '1001');
  assert.equal(monitor.isEnabled('1001'), true);
  monitor.purgeRemovedRooms(due);
  assert.equal(monitor.listSessions({ roomId: '1001' }).length, 2);

  monitor.removeRoom('1001', now + 1);
  monitor.purgeRemovedRooms(due + 1);
  assert.deepEqual(monitor.listRemovedHistoryRooms(), []);
  assert.deepEqual(monitor.listSessions({ roomId: '1001' }), []);
  const [shared] = monitor.listSessions();
  assert.equal(shared.channelId, '2002');
  assert.deepEqual(shared.rooms.map(room => room.roomId), ['1002']);
  assert.equal(shared.endedAt, null);

  await monitor.close();
  monitor = open();
  assert.deepEqual([...monitor.roomIds()], ['1002']);
  assert.equal(monitor.isEnabled('1001'), false);
  monitor.addRoom({ roomId: '1001', ownerId: '301' });
  assert.equal(monitor.isEnabled('1001'), true);
  assert.deepEqual(monitor.listSessions({ roomId: '1001' }), []);
});

test('同一主播连麦从两个房间观察到时共享历史和首条通知', async (t) => {
  const { monitor, messages } = setup(t);
  monitor.ingest(event('presence', {
    active: true,
    participants: [{ id: '1', name: '合成主播甲' }, { id: '2', liveRoomId: '7715724465316825999' }],
  }));
  monitor.ingest(event('presence', { roomId: '1002', anchor: '合成主播乙', active: true, participants: [{ id: '2', name: '合成主播乙' }] }));
  monitor.ingest(event('battle', { battleId: '3001', at: ORIGIN + 100 }));
  await Promise.all([monitor.flush(), monitor.flush()]);

  assert.equal(messages.length, 1);
  assert.equal(messages[0].url, 'https://ntfy.sh/');
  assert.equal(messages[0].headers.Authorization, 'Bearer synthetic-token');
  assert.equal(messages[0].body.title, '普通连麦开始');
  assert.equal(messages[0].body.click, 'https://live.douyin.com/1001');
  assert.equal(messages[0].body.actions, undefined);
  const [session] = monitor.listSessions({ roomId: '1002' });
  assert.equal(session.notificationStatus, 'sent');
  assert.equal(session.rooms.length, 2);
  assert.deepEqual(session.participants[1], { id: '2', name: '合成主播乙', roomId: '1002', liveRoomId: '7715724465316825999' });
  assert.deepEqual(session.rounds.map(({ battleId }) => battleId), ['3001']);
  assert.equal(monitor.listSessions().length, 1);
});

test('开场计时关联名单确认和 ntfy 限流重试，独立于 PK 开始时间', async t => {
  let now = ORIGIN + 1000;
  let attempts = 0;
  t.mock.method(Date, 'now', () => now);
  const records = [];
  const { monitor } = setup(t, {
    onTiming: record => records.push(record),
    fetchImpl: async () => new Response(null, ++attempts === 1
      ? { status: 429, headers: { 'Retry-After': '1' } } : { status: 200 }),
  });
  const latency = { source: 'pk-push', sessionStartedAt: ORIGIN - 1000, ongoing: false };
  monitor.ingest(event('battle', { battleId: '3001', startedAt: ORIGIN - 500, latency }));
  await monitor.flush();
  now += 1000;
  await monitor.flush();

  const [committed] = records;
  assert.equal(committed.startedAt, latency.sessionStartedAt);
  assert.equal(committed.ongoing, false);
  assert.equal(committed.mark.at, ORIGIN + 1000);
  assert.deepEqual(records.map(record => [record.stage, record.status, record.httpStatus]), [
    ['opening-committed', 'pending', undefined],
    ['ntfy-request', undefined, undefined],
    ['ntfy-result', 'pending', 429],
    ['ntfy-request', undefined, undefined],
    ['ntfy-result', 'sent', 200],
  ]);
  assert.ok(records.every(record => record.channelId === '2001' && record.kind === 'PK' &&
    record.sessionId === committed.sessionId && record.notificationId === committed.notificationId &&
    record.firstSeenAt === ORIGIN));
  assert.ok(records.every((record, index) => index === 0 || record.mark.mono >= records[index - 1].mark.mono));

  monitor.ingest(event('battle', { at: now, channelId: '2002', battleId: '3002', startedAt: now - 500 }));
  assert.equal(records.at(-1).startedAt, null);
  assert.equal(records.at(-1).ongoing, null);
});

test('重启后跳过已结束的待发开场，保留历史及仍在进行的重试', async t => {
  let now = ORIGIN;
  t.mock.method(Date, 'now', () => now);
  const dir = await mkdtemp(join(tmpdir(), 'douyin-ended-opening-'));
  const requests = [];
  const records = [];
  let run = 1;
  const open = () => createMonitor({
    databasePath: join(dir, 'monitor.sqlite'),
    rooms: ['1001', '1002', '1003'],
    getNotificationSettings: () => ({ enabled: true, serverUrl: 'https://ntfy.sh/', topic: 'synthetic_fixture' }),
    fetchImpl: async (_url, { body }) => {
      requests.push(JSON.parse(body).click);
      return new Response(null, requests.length <= 2
        ? { status: 429, headers: { 'Retry-After': '21600' } } : { status: 200 });
    },
    onTiming: record => records.push({ ...record, run }),
    logger: {},
  });
  let monitor = open();
  t.after(async () => {
    await monitor.close();
    for (const name of await readdir(dir)) await unlink(join(dir, name));
    await rmdir(dir);
  });
  monitor.ingest(event('profile', { roomId: '1002', anchorId: '302' }));
  monitor.ingest(event('presence', { active: true }));
  monitor.ingest(event('presence', { active: true, roomId: '1002', channelId: '2002' }));
  await monitor.flush();
  assert.equal(requests.length, 2);

  now += 1000;
  monitor.ingest(event('presence', { active: false, at: now }));
  monitor.ingest(event('presence', { active: true, roomId: '1003', channelId: '2003', at: now }));
  monitor.ingest(event('presence', { active: false, roomId: '1003', channelId: '2003', at: now + 1 }));
  await monitor.close();
  run++;
  monitor = open();
  await monitor.flush();

  const session = channelId => monitor.listSessions().find(item => item.channelId === channelId);
  assert.equal(session('2001').endedAt, new Date(now).toISOString());
  assert.equal(session('2001').notificationStatus, 'skipped');
  assert.equal(session('2003').notificationStatus, 'skipped');
  assert.equal(session('2002').notificationStatus, 'pending');
  assert.equal(requests.length, 2);
  const skipped = records.filter(record => record.stage === 'opening-skipped');
  const identity = ({ notificationId, sessionId, channelId, firstSeenAt }) =>
    `${notificationId}/${sessionId}/${channelId}/${firstSeenAt}`;
  assert.deepEqual(skipped.map(record => record.channelId).sort(), ['2001', '2003']);
  assert.ok(skipped.every(record => record.status === 'skipped' && record.run === 2 &&
    records.some(opening => opening.stage === 'opening-committed' && opening.run === 1 &&
      identity(opening) === identity(record))));

  now = ORIGIN + 21_600_000;
  await monitor.flush();
  assert.deepEqual(requests, ['https://live.douyin.com/1001', 'https://live.douyin.com/1002', 'https://live.douyin.com/1002']);
  assert.equal(session('2002').notificationStatus, 'sent');
  assert.equal(monitor.listSessions().length, 3);
  const lastResult = records.at(-1);
  assert.equal(lastResult.stage, 'ntfy-result');
  assert.equal(lastResult.status, 'sent');
  assert.equal(lastResult.run, 2);
  assert.equal(identity(lastResult), identity(records.find(record =>
    record.channelId === '2002' && record.stage === 'opening-committed')));
});

test('重启时记录发送中断的开场通知为未知且不会重发', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'douyin-interrupted-opening-'));
  const databasePath = join(dir, 'monitor.sqlite');
  const records = [];
  const open = () => setup(t, { databasePath, rooms: ['1001'], onTiming: record => records.push(record) });
  let state = open();
  t.after(async () => {
    await state.monitor.close();
    for (const name of await readdir(dir)) await unlink(join(dir, name));
    await rmdir(dir);
  });
  state.monitor.ingest(event('profile', { anchorId: '301' }));
  state.monitor.ingest(event('presence', { active: true }));
  await state.monitor.close();

  const interrupted = new DatabaseSync(databasePath);
  try {
    interrupted.exec("UPDATE notifications SET status = 'sending'");
  } finally {
    interrupted.close();
  }
  state = open();
  const [commit, recovery] = records;
  assert.equal(recovery.stage, 'ntfy-result');
  assert.equal(recovery.status, 'unknown');
  assert.equal(recovery.httpStatus, null);
  for (const key of ['sessionId', 'notificationId', 'channelId', 'kind', 'firstSeenAt']) {
    assert.equal(recovery[key], commit[key]);
  }
  await state.monitor.flush();
  assert.equal(state.monitor.listSessions()[0].notificationStatus, 'unknown');
  assert.equal(state.messages.length, 0);
});

test('九人连麦保存全部主播头像且在首条通知列出八位对方主播', async (t) => {
  const { monitor, messages } = setup(t);
  const avatarUrl = 'https://p3-webcast.douyinpic.com/img/fixture/avatar.png';
  const liveRoomId = '7715724465316825998';
  const peers = Array.from({ length: 8 }, (_, index) => ({
    id: String(index + 2), name: `对方主播${index + 1}`, roomId: String(1002 + index), avatarUrl,
  }));
  monitor.ingest(event('presence', {
    active: true,
    anchorId: '1',
    anchorAvatarUrl: avatarUrl,
    participants: [{ id: '1', name: '原始名单中的本房主播', liveRoomId }, ...peers],
  }));
  await monitor.flush();
  monitor.ingest(event('presence', {
    active: true,
    anchorId: '1',
    at: ORIGIN + 10,
    participants: [{ id: '2', name: peers[0].name, avatarUrl: 'https://example.com/other.png' }],
  }));
  await monitor.flush();

  assert.equal(messages.length, 1);
  assert.equal(messages[0].body.message,
    `「合成主播甲」与${peers.map(({ name }) => `「${name}」`).join('、')}开始普通连麦。`);
  assert.equal(messages[0].body.click, `snssdk1128://webcast_room?id=${liveRoomId}`);
  assert.deepEqual(messages[0].body.actions,
    [{ action: 'view', label: '打开网页版', url: 'https://live.douyin.com/1001' }]);
  assert.deepEqual(monitor.listSessions()[0].participants, [
    { id: '1', name: '合成主播甲', roomId: '1001', liveRoomId, avatarUrl }, ...peers,
  ]);
});

test('直接 PK 和进行中提醒为缺少昵称的主播使用带引号的标识', async (t) => {
  const { monitor, messages } = setup(t);
  const participants = [{ roomId: '1001' }, { id: '2', roomId: '1002' }, { id: '3' }];
  monitor.ingest(event('battle', { anchor: '', battleId: '3001', participants }));
  await monitor.flush();
  monitor.ingest(event('presence', {
    ongoing: true, active: true, channelId: '2002', at: ORIGIN + 10,
    participants: [{ id: '1', name: '合成主播甲' }, { id: '4', name: '合成主播丁' }],
  }));
  await monitor.flush();

  assert.deepEqual(messages.map(message => message.body.message), [
    '「直播间 1001」与「直播间 1002」、「主播 3」开始PK。',
    '「合成主播甲」与「合成主播丁」的普通连麦已在进行。',
  ]);
});

test('各轮结算独立保留，重复结算保留已确认的零分', async (t) => {
  const { monitor, messages } = setup(t);
  monitor.ingest(event('battle', { battleId: '3001' }));
  monitor.ingest(event('settlement', { battleId: '3001', at: ORIGIN + 10, scores: [{ id: '1', score: 0 }, { id: '2', score: null }] }));
  monitor.ingest(event('settlement', { battleId: '3001', at: ORIGIN + 12, scores: [{ id: '1', score: null }, { id: '2', score: '9007199254740999' }] }));
  monitor.ingest(event('battle', { battleId: '3002', mode: '比拼', at: ORIGIN + 20 }));
  monitor.ingest(event('settlement', { battleId: '3002', mode: '比拼', at: ORIGIN + 30 }));
  await monitor.flush();

  assert.equal(messages.length, 1);
  assert.equal(messages[0].body.title, 'PK开始');
  const [{ rounds }] = monitor.listSessions();
  assert.deepEqual(rounds.map(({ mode, scores }) => [mode, scores]), [
    ['PK', [{ id: '1', score: 0 }, { id: '2', score: '9007199254740999' }]],
    ['比拼', []],
  ]);
});

test('启动时进行中的连麦持久保存且重启后不会重复通知', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'douyin-monitor-test-'));
  const databasePath = join(dir, 'monitor.sqlite');
  const open = () => setup(t, { databasePath, rooms: ['1001', '1002'] });
  const initial = open();
  try {
    const legacyParticipant = { id: '2', name: '合成主播乙' };
    initial.monitor.ingest(event('profile', { anchorId: '1' }));
    initial.monitor.ingest(event('presence', { active: true, ongoing: true, participants: [legacyParticipant] }));
    initial.monitor.ingest(event('battle', { battleId: '3001', at: ORIGIN + 10, startedAt: ORIGIN + 5 }));
    await initial.monitor.flush();
    assert.equal(initial.messages[0].body.title, '连麦已在进行');
    assert.equal(initial.monitor.listSessions()[0].startedAt, null);
    initial.monitor.setEnabled('1002', false);
    initial.monitor.setMonitoringEnabled(false);
    await initial.monitor.close();

    const restarted = open();
    try {
      assert.equal(restarted.monitor.listRooms()[1].enabled, false);
      assert.equal(restarted.monitor.isMonitoringEnabled(), false);
      assert.equal(restarted.monitor.isEnabled('1001'), false);
      assert.deepEqual(restarted.monitor.listRooms()[0], {
        roomId: '1001',
        entryId: '1001',
        ownerId: '1',
        entryState: null,
        anchor: '合成主播甲',
        avatarUrl: null,
        enabled: true,
        active: null,
        offline: false,
        live: false,
        channelId: null,
        lastSeenAt: new Date(ORIGIN + 10).toISOString(),
        peers: [],
        mode: null,
        timer: null,
      });
      assert.deepEqual(restarted.monitor.listSessions()[0].participants, [legacyParticipant]);
      restarted.monitor.setMonitoringEnabled(true);
      assert.equal(restarted.monitor.isEnabled('1001'), true);
      assert.equal(restarted.monitor.isEnabled('1002'), false);
      const avatarUrl = 'https://p3-webcast.douyinpic.com/img/fixture/avatar.png';
      restarted.monitor.ingest(event('presence', {
        active: true, ongoing: true, at: ORIGIN + 20, participants: [{ id: '2', avatarUrl }],
      }));
      assert.equal(restarted.monitor.listRooms()[0].active, true);
      await restarted.monitor.flush();
      assert.equal(restarted.messages.length, 0);
      assert.equal(restarted.monitor.listSessions().length, 1);
      assert.equal(restarted.monitor.listSessions()[0].notificationStatus, 'sent');
      assert.deepEqual(restarted.monitor.listSessions()[0].participants, [{ ...legacyParticipant, avatarUrl }]);
    } finally {
      await restarted.monitor.close();
    }
  } finally {
    await initial.monitor.close();
    for (const filename of await readdir(dir)) await unlink(join(dir, filename));
    await rmdir(dir);
  }
});

test('更换入口保留同场历史，拒绝旧入口和不同主播的事件', async t => {
  const { monitor, messages } = setup(t, { rooms: ['1001'] });
  monitor.ingest(event('profile', { anchorId: '301', entryId: '1001', broadcasting: true }));
  monitor.ingest(event('presence', { anchorId: '301', entryId: '1001', active: true }));
  await monitor.flush();
  assert.equal(messages.length, 1);

  monitor.ingest(event('profile', { anchorId: '401', anchor: '另一位主播', entryId: '1001', at: ORIGIN + 1 }));
  assert.equal(monitor.listRooms()[0].entryState, 'mismatch');
  assert.equal(monitor.listRooms()[0].anchor, '合成主播甲');
  assert.equal(monitor.getRoomEntry('1001').ownerId, '301');
  const mismatched = monitor.listSessions()[0];
  assert.equal(mismatched.rooms[0].entryId, null);
  assert.equal(mismatched.participants.find(person => person.id === '301').entryId, null);
  assert.deepEqual(monitor.updateRoomEntry('1001', { roomId: '5555', ownerId: '301' }),
    { roomId: '1001', entryId: '5555', anchor: '合成主播甲' });
  const updated = monitor.listSessions()[0];
  assert.equal(updated.rooms[0].entryId, '5555');
  assert.equal(updated.participants.find(person => person.id === '301').entryId, '5555');

  monitor.ingest(event('presence', { anchorId: '301', entryId: '1001', active: true, channelId: '2002', at: ORIGIN + 2 }));
  monitor.ingest(event('presence', { anchorId: '301', entryId: '5555', active: true, at: ORIGIN + 3 }));
  await monitor.flush();
  assert.equal(messages.length, 1);
  assert.deepEqual(monitor.listSessions({ roomId: '1001' }).map(row => row.channelId), ['2001']);

  monitor.ingest(event('presence', { anchorId: '301', entryId: '5555', active: true, channelId: '2003', at: ORIGIN + 4 }));
  await monitor.flush();
  assert.equal(messages[1].body.click, 'https://live.douyin.com/5555');
});

test('从其他房间采集的旧入口通过主播 UID 链接到当前入口', async t => {
  const { monitor } = setup(t, { rooms: ['1001', '1002'] });
  monitor.ingest(event('profile', { anchorId: '301' }));
  monitor.updateRoomEntry('1001', { roomId: '5555', ownerId: '301' });
  monitor.ingest(event('presence', { anchorId: '301', active: true }));
  monitor.ingest(event('presence', {
    roomId: '1002', anchorId: '302', anchor: '合成主播乙', active: true, at: ORIGIN + 1,
    participants: [
      { id: '301', name: '合成主播甲', roomId: '5555', liveRoomId: '888888' },
      { id: '303', name: '合成主播丙', roomId: '1001', liveRoomId: '999999' },
    ],
  }));
  const entryForPeer = () => monitor.listSessions()[0].participants.find(person => person.id === '301');
  assert.equal(entryForPeer().roomId, '5555');
  assert.equal(entryForPeer().entryId ?? entryForPeer().roomId, '5555');
  assert.equal(monitor.listSessions()[0].rooms.find(room => room.roomId === '1001').ownerId, '301');
  assert.equal(monitor.listSessions()[0].participants.find(person => person.id === '303').entryId, null);

  monitor.updateRoomEntry('1001', { roomId: '6666', ownerId: '301' });
  assert.equal(entryForPeer().entryId, '6666');

  monitor.setEntryState('1001', 'mismatch');
  assert.equal(entryForPeer().entryId, null);
});

test('旧监控从历史恢复已知 UID，连续换入口并重启后仍保留原设置', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'douyin-entry-migration-'));
  const databasePath = join(dir, 'monitor.sqlite');
  const open = roomId => createMonitor({ databasePath, rooms: [roomId, '1002'] });
  let monitor = open('1001');
  t.after(async () => {
    await monitor.close();
    for (const filename of await readdir(dir)) await unlink(join(dir, filename));
    await rmdir(dir);
  });
  monitor.ingest(event('profile', { anchorId: '301' }));
  monitor.ingest(event('presence', { anchorId: '301', active: true }));
  await monitor.close();
  using db = new DatabaseSync(databasePath);
  db.exec('DELETE FROM room_owners');
  monitor = open('1001');
  assert.equal(monitor.getRoomEntry('1001').ownerId, '301');
  monitor.ingest(event('profile', { anchorId: '401' }));
  assert.equal(monitor.listRooms()[0].entryState, 'mismatch');
  monitor.setEnabled('1001', false);
  assert.equal(monitor.updateRoomEntry('1001', { roomId: '5555', ownerId: '301' }).entryId, '5555');
  await monitor.close();
  monitor = open('5555');
  assert.equal(monitor.updateRoomEntry('1001', { roomId: '6666', ownerId: '301' }).entryId, '6666');
  monitor.ingest(event('profile', { roomId: '1002', anchorId: '302' }));
  assert.equal(monitor.updateRoomEntry('1002', { roomId: '5555', ownerId: '302' }).entryId, '5555');
  await monitor.close();
  monitor = open('5555');
  assert.deepEqual([...monitor.roomIds()], ['1001', '1002']);
  assert.equal(monitor.isEnabled('1001'), false);
  assert.equal(monitor.listSessions({ roomId: '1001' }).length, 1);
  assert.equal(monitor.getRoomEntry('1001').entryId, '6666');
  assert.equal(monitor.getRoomEntry('1002').entryId, '5555');

  monitor.ingest(event('presence', { roomId: '1002', active: true, channelId: '2003',
    participants: [{ id: '401', roomId: '1001', name: '另一位主播' }] }));
  assert.equal(monitor.listRooms().find(row => row.roomId === '1002').peers[0].entryId, undefined);
});

test('旧历史无法核实身份时，相同入口也要新建监控', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'douyin-unverified-history-'));
  const settings = { databasePath: join(dir, 'monitor.sqlite'), rooms: ['1001'] };
  let monitor = createMonitor(settings);
  t.after(async () => {
    await monitor.close();
    for (const filename of await readdir(dir)) await unlink(join(dir, filename));
    await rmdir(dir);
  });
  monitor.ingest(event('presence', { active: true, anchorId: '301' }));
  monitor.ingest(event('presence', { active: true, anchorId: '302', channelId: '2002', at: ORIGIN + 1 }));
  await monitor.close();
  monitor = createMonitor(settings);
  assert.equal(monitor.getRoomEntry('1001').identityUnverified, true);
  monitor.ingest(event('profile', { anchorId: '303', anchor: '新主播' }));
  const added = monitor.addRoom({ roomId: '1001', ownerId: '303', anchor: '新主播' });
  assert.notEqual(added.roomId, '1001');
  assert.equal(monitor.getRoomEntry('1001').ownerId, null);
  assert.equal(monitor.getRoomEntry(added.roomId).entryId, '1001');
  assert.equal(monitor.listSessions({ roomId: '1001' }).length, 2);
  assert.equal(monitor.listSessions({ roomId: '1001' }).every(session => session.endedAt), true);
  assert.equal(monitor.listSessions({ roomId: added.roomId }).length, 0);
});

test('更换入口会更新限流重试中的通知网页链接', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: ORIGIN });
  const sent = [];
  const { monitor } = setup(t, {
    rooms: ['1001'],
    async fetchImpl(_url, { body }) {
      sent.push(JSON.parse(body));
      return sent.length === 1 ? new Response(null, { status: 429, headers: { 'Retry-After': '1' } })
        : new Response(null, { status: 200 });
    },
  });
  monitor.ingest(event('profile', { anchorId: '301' }));
  monitor.ingest(event('presence', { anchorId: '301', active: true,
    participants: [{ id: '301', liveRoomId: '9001' }] }));
  await monitor.flush();
  assert.equal(sent[0].actions[0].url, 'https://live.douyin.com/1001');
  monitor.updateRoomEntry('1001', { roomId: '5555', ownerId: '301' });
  t.mock.timers.tick(1000);
  await monitor.flush();
  assert.equal(sent[1].actions[0].url, 'https://live.douyin.com/5555');
  assert.equal(sent[1].click, sent[0].click);
});

test('连麦历史翻页保留直播间筛选，同一时间的记录不会漏读', async t => {
  const { monitor } = setup(t, { rooms: ['1001', '1002'] });
  const server = createHistoryServer({ monitor });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/sessions?';
  const getPage = async (params) => {
    const response = await fetch(endpoint + new URLSearchParams(params));
    assert.equal(response.status, 200);
    return response.json();
  };
  const record = (roomId, channelId, at = ORIGIN) =>
    monitor.ingest(event('settlement', { roomId, channelId, at, startedAt: at - 100, battleId: channelId }));
  record('1001', '2001');
  record('1002', '2002');
  record('1001', '2003');
  record('1001', '2004');

  const filter = { roomId: '1001', limit: '2' };
  const first = await getPage(filter);
  assert.deepEqual(first.sessions.map(session => session.channelId), ['2004', '2003']);
  assert.ok(first.nextCursor);
  record('1001', '2005', ORIGIN + 1000);
  const second = await getPage({ ...filter, before: first.nextCursor });
  assert.deepEqual(second.sessions.map(session => session.channelId), ['2001']);
  assert.equal(second.nextCursor, null);
  assert.equal((await getPage(filter)).sessions[0].channelId, '2005');
  assert.equal((await fetch(endpoint + 'before=invalid')).status, 400);
});

test('实时订阅收到已写入的主播状态与连麦记录，重连可读取最新状态', async t => {
  const { monitor } = setup(t, { rooms: ['1001'] });
  const shutdown = new AbortController();
  const server = createHistoryServer({ monitor, signal: shutdown.signal });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  t.after(() => {
    shutdown.abort();
    return new Promise(resolve => server.close(resolve));
  });

  async function subscribe() {
    const response = await fetch(base + '/api/events', { signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/event-stream/);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    return {
      reader,
      async next() {
        while (!buffer.includes('\n\n')) {
          const { done, value } = await reader.read();
          if (done) return null;
          buffer += value;
        }
        const end = buffer.indexOf('\n\n');
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        return frame.match(/^event: (.+)$/m)?.[1];
      },
    };
  }

  const rooms = async () => (await (await fetch(base + '/api/rooms')).json()).rooms;
  const sessions = async () => (await (await fetch(base + '/api/sessions?roomId=1001')).json()).sessions;
  const first = await subscribe();
  assert.equal(await first.next(), 'ready');
  monitor.ingest(event('profile', { broadcasting: true }));
  assert.equal(await first.next(), 'update');
  assert.equal((await rooms())[0].live, true);
  monitor.ingest(event('presence', { active: true, at: ORIGIN + 1 }));
  assert.equal(await first.next(), 'update');
  assert.equal((await rooms())[0].active, true);
  assert.equal((await sessions())[0].channelId, '2001');

  await first.reader.cancel();
  monitor.ingest(event('presence', { active: false, at: ORIGIN + 2 }));
  const second = await subscribe();
  assert.equal(await second.next(), 'ready');
  assert.equal((await rooms())[0].active, false);
  assert.ok((await sessions())[0].endedAt);
  shutdown.abort();
  assert.equal(await second.next(), null);
});

test('直播观察仅更新时间时不刷新网页，状态、名单和比分变化仍会刷新', t => {
  const { monitor } = setup(t, { rooms: ['1001'] });
  let updates = 0;
  t.after(monitor.subscribeDashboard(() => { updates++; }));

  monitor.ingest(event('profile', { broadcasting: true }));
  monitor.ingest(event('presence', { active: false, at: ORIGIN + 1 }));
  assert.equal(updates, 2);
  for (let offset = 2; offset <= 11; offset++) {
    monitor.ingest(event('presence', { active: false, at: ORIGIN + offset }));
  }
  assert.equal(updates, 2);
  assert.equal(monitor.listRooms()[0].lastSeenAt, new Date(ORIGIN + 11).toISOString());

  const participants = [{ id: '1', name: '合成对手' }];
  monitor.ingest(event('presence', { active: true, participants, at: ORIGIN + 12 }));
  monitor.ingest(event('presence', { active: true, participants, at: ORIGIN + 13 }));
  assert.equal(updates, 3);
  monitor.ingest(event('presence', {
    active: true, participants: [...participants, { id: '2', name: '新加入的合成主播' }], at: ORIGIN + 14,
  }));
  assert.equal(updates, 4);

  const round = { battleId: '3001', startedAt: ORIGIN + 15, endsAt: ORIGIN + 1000 };
  monitor.ingest(event('battle', { ...round, at: ORIGIN + 15 }));
  monitor.ingest(event('battle', { ...round, at: ORIGIN + 16 }));
  assert.equal(updates, 5);
  const settle = score => event('settlement', { ...round, at: ORIGIN + 17, scores: [{ id: '1', score }] });
  monitor.ingest(settle(10));
  monitor.ingest(settle(10));
  monitor.ingest(settle(20));
  assert.equal(updates, 7);
  monitor.ingest(event('presence', { active: false, at: ORIGIN + 18 }));
  monitor.ingest(event('presence', { active: false, at: ORIGIN + 19 }));
  monitor.ingest(event('profile', { broadcasting: false, at: ORIGIN + 20 }));
  assert.equal(updates, 9);
  assert.equal(monitor.listRooms()[0].offline, true);
});

test('网页支持单房间和全局暂停，恢复时保留房间设置和原会话', async (t) => {
  const { monitor, messages } = setup(t, { rooms: ['1001', '1002'] });
  const server = createHistoryServer({ monitor });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const put = (roomId, enabled, site = 'same-origin') => fetch(base + '/api/rooms/' + roomId + '/monitoring', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': site },
    body: JSON.stringify({ enabled }),
  });
  monitor.ingest(event('presence', { active: true }));
  await monitor.flush();
  assert.equal((await put('1001', false, 'cross-site')).status, 403);
  assert.equal((await put('1001', 'false')).status, 400);
  assert.equal((await put('1234', false)).status, 404);
  assert.deepEqual(await (await put('1001', false)).json(), { enabled: false });
  assert.deepEqual(await (await put('1001', false)).json(), { enabled: false });
  monitor.ingest(event('presence', { active: true, channelId: '2002', at: ORIGIN + 1 }));
  monitor.ingest(event('presence', { roomId: '1002', active: false, at: ORIGIN + 1 }));
  await monitor.flush();

  const { rooms } = await fetch(base + '/api/rooms').then(response => response.json());
  assert.deepEqual(rooms.map(({ enabled, active }) => [enabled, active]), [[false, null], [true, false]]);
  assert.equal(monitor.listSessions().length, 1);
  assert.equal(messages.length, 1);
  assert.deepEqual(await (await put('1001', true)).json(), { enabled: true });
  monitor.ingest(event('presence', { active: true, at: ORIGIN + 2 }));
  await monitor.flush();
  assert.equal(monitor.listRooms()[0].active, true);
  assert.equal(monitor.listSessions().length, 1);
  assert.equal(messages.length, 1);

  const putAll = enabled => fetch(base + '/api/monitoring', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }),
  }).then(response => response.json());
  await put('1002', false);
  assert.deepEqual(await putAll(false), { enabled: false });
  const paused = await fetch(base + '/api/rooms').then(response => response.json());
  assert.equal(paused.monitoringEnabled, false);
  assert.deepEqual(paused.rooms.map(({ enabled, active }) => [enabled, active]), [[true, null], [false, null]]);
  monitor.ingest(event('presence', { active: true, channelId: '2003', at: ORIGIN + 3 }));
  await monitor.flush();
  assert.equal(monitor.listSessions().length, 1);
  assert.equal(messages.length, 1);
  assert.deepEqual(await putAll(true), { enabled: true });
  assert.equal(monitor.isEnabled('1001'), true);
  assert.equal(monitor.isEnabled('1002'), false);
});

test('断开一个观察房间保留其他房间的活跃状态，结束后可开始下一场', async (t) => {
  const { monitor, messages } = setup(t, { rooms: ['1001', '1002', '1003'] });
  assert.deepEqual(monitor.listRooms().map(({ roomId, active }) => [roomId, active]), [
    ['1001', null], ['1002', null], ['1003', null],
  ]);
  monitor.ingest(event('presence', { active: true }));
  monitor.ingest(event('presence', { roomId: '1002', active: true }));
  monitor.ingest(event('presence', { active: false, at: ORIGIN + 10 }));
  assert.deepEqual(monitor.listRooms().map(room => room.active), [false, true, null]);
  assert.equal(monitor.listSessions()[0].endedAt, null);
  monitor.ingest(event('presence', { roomId: '1002', active: false, at: ORIGIN + 20 }));
  assert.equal(monitor.listSessions()[0].endedAt, new Date(ORIGIN + 20).toISOString());
  monitor.ingest(event('presence', { active: true, at: ORIGIN + 15 }));
  assert.equal(monitor.listSessions().length, 1);
  monitor.ingest(event('presence', { active: true, at: ORIGIN + 30 }));
  await monitor.flush();
  assert.deepEqual(monitor.listSessions().map(session => session.notificationStatus), ['sent', 'skipped']);
  assert.equal(messages.length, 1);
});

test('只收到历史结算时保存比分且不补发开始提醒', async (t) => {
  const { monitor, messages } = setup(t);
  monitor.ingest(event('settlement', { battleId: '3001', startedAt: ORIGIN - 100, scores: [{ id: '1', score: 10 }] }));
  await monitor.flush();
  const [session] = monitor.listSessions();
  assert.equal(session.notificationStatus, 'skipped');
  assert.equal(session.endedAt, new Date(ORIGIN).toISOString());
  assert.equal(session.rounds[0].scores[0].score, 10);
  assert.equal(messages.length, 0);
});

test('主播卡片使用当前名单和服务器计时，结算后回到连麦正计时', (t) => {
  const { monitor } = setup(t, { rooms: ['1001', '1002'] });
  const avatarUrl = 'https://p3.douyinpic.com/avatar/anchor.png';
  const host = { id: '1', name: '合成主播甲', roomId: '1001' };
  const firstPeer = { id: '2', name: '合成主播乙' };
  const newPeer = { id: '3', name: '合成主播丙', liveRoomId: '7715724465316825999', avatarUrl };

  monitor.ingest(event('profile', { anchorAvatarUrl: avatarUrl }));
  assert.equal(monitor.listRooms()[0].avatarUrl, avatarUrl);
  assert.equal(monitor.listRooms()[0].active, null);
  monitor.ingest(event('presence', { active: true, anchorId: '1', participants: [host, firstPeer] }));
  assert.equal(monitor.listRooms()[0].timer, null);

  const startedAt = ORIGIN - 1000;
  monitor.ingest(event('presence', { active: true, at: ORIGIN + 1, startedAt, anchorId: '1', participants: [host, newPeer] }));
  assert.deepEqual(monitor.listRooms()[0].peers, [newPeer]);
  assert.deepEqual(monitor.listRooms()[0].timer, { direction: 'up', target: startedAt });

  const battle = { battleId: '3001', startedAt: ORIGIN + 2, endsAt: ORIGIN + 300002, at: ORIGIN + 3 };
  monitor.ingest(event('battle', battle));
  assert.equal(monitor.listRooms()[0].mode, 'PK');
  assert.deepEqual(monitor.listRooms()[0].timer, { direction: 'down', target: battle.endsAt });
  monitor.ingest(event('settlement', { ...battle, at: ORIGIN + 4 }));
  monitor.ingest(event('battle', { ...battle, at: ORIGIN + 5 }));
  assert.equal(monitor.listRooms()[0].mode, null);
  assert.deepEqual(monitor.listRooms()[0].timer, { direction: 'up', target: startedAt });

  monitor.ingest(event('battle', { battleId: '3002', mode: '比拼', startedAt: ORIGIN + 6, at: ORIGIN + 7 }));
  assert.equal(monitor.listRooms()[0].mode, '比拼');
  assert.deepEqual(monitor.listRooms()[0].timer, { direction: 'up', target: ORIGIN + 6 });
  monitor.ingest(event('presence', { active: false, at: ORIGIN + 8 }));
  assert.equal(monitor.listRooms()[0].timer, null);
  assert.deepEqual(monitor.listRooms()[0].peers, []);
  assert.equal(monitor.listRooms()[0].avatarUrl, avatarUrl);
});

test('PK 计时以抖音响应时钟校准，系统时间快 11 秒时不会提前结束', (t) => {
  const { monitor } = setup(t, { rooms: ['1001'] });
  const clock = monitor.douyinClock;
  const receivedAt = ORIGIN + 11_000;
  const httpsDate = new Date(ORIGIN).toUTCString();
  clock.sample(httpsDate, null, receivedAt - 40, receivedAt);
  assert.equal(clock.now(receivedAt), ORIGIN + 520);

  const endsAt = ORIGIN + 5000;
  monitor.ingest(event('battle', { battleId: '3001', at: receivedAt, startedAt: ORIGIN - 175_000, endsAt }));
  assert.equal(monitor.listRooms(receivedAt)[0].mode, null);
  assert.deepEqual(monitor.listRooms(clock.now(receivedAt))[0].timer, { direction: 'down', target: endsAt });

  clock.sample(new Date(ORIGIN - 30_000).toUTCString(), '30', receivedAt, receivedAt + 40);
  assert.equal(clock.now(receivedAt + 40), ORIGIN + 560);
  assert.equal(clock.now(receivedAt + 301_000), receivedAt + 301_000);
});

test('主播卡片优先使用房间资料头像，也可从历史读取同一直播间的头像', (t) => {
  const { monitor } = setup(t, { rooms: ['1001'] });
  const historical = 'https://p3.douyinpic.com/avatar/old.png';
  const profile = 'https://p3.douyinpic.com/avatar/new.png';
  monitor.ingest(event('presence', {
    active: true, participants: [{ id: '1', roomId: '1001', avatarUrl: historical }],
  }));
  assert.equal(monitor.listRooms()[0].avatarUrl, historical);
  monitor.ingest(event('profile', { at: ORIGIN + 1, anchorAvatarUrl: profile }));
  assert.equal(monitor.listRooms()[0].avatarUrl, profile);
});

test('主播卡片区分已下播、等待观测和开播后未连麦', (t) => {
  const { monitor } = setup(t, { rooms: ['1001'] });
  const room = () => monitor.listRooms()[0];
  assert.equal(room().active, null);
  assert.equal(room().offline, false);
  assert.equal(room().live, false);
  monitor.ingest(event('profile', { broadcasting: false }));
  monitor.ingest(event('presence', { active: false }));
  monitor.ingest(event('profile', { broadcasting: true, at: ORIGIN - 1 }));
  assert.equal(room().active, false);
  assert.equal(room().offline, true);
  monitor.ingest(event('profile', { broadcasting: true, at: ORIGIN + 1 }));
  assert.equal(room().offline, false);
  assert.equal(room().active, null);
  monitor.ingest(event('presence', { active: false, at: ORIGIN + 1 }));
  assert.equal(room().active, false);
  assert.equal(room().live, true);
});

test('发送结果未知时保留状态，后续刷新不发送第二条通知', async (t) => {
  let attempts = 0;
  const { monitor } = setup(t, {
    fetchImpl: async () => {
      attempts++;
      throw Error('synthetic response loss');
    },
  });
  monitor.ingest(event('presence', { active: true }));
  await monitor.flush();
  await monitor.flush();
  assert.equal(attempts, 1);
  assert.equal(monitor.listSessions()[0].notificationStatus, 'unknown');
});

test('只提醒当前名单确认的中途加入，同批合发并忽略回补、乱序和 PK 事件', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: ORIGIN });
  const { monitor, messages } = setup(t);
  const host = { id: '1', name: '合成主播甲', liveRoomId: '9001' };
  const peer = { id: '2', name: '合成主播乙' };
  const guest = { id: '3', name: '合成主播丙' };
  const otherGuest = { id: '4', name: '合成主播丁' };
  const recovered = { id: '5', name: '回补主播', joinedAt: ORIGIN - 1000 };
  const stale = { id: '6', name: '旧名单主播', joinedAt: ORIGIN + 1000 };
  const returned = { id: '7', name: '首次没有入场时间的主播' };
  const uncalibrated = { id: '8', name: '未校时时已看到的主播' };
  const presence = (seconds, members, extra = {}) => monitor.ingest(event('presence', {
    at: ORIGIN + seconds * 1000, active: true, anchorId: '1', participants: [host, ...members], ...extra,
  }));
  const joined = [guest, otherGuest].map(person => ({ ...person, joinedAt: ORIGIN + 2000 }));
  presence(0, [peer]);
  presence(1, [peer, { name: guest.name }]);
  presence(2, [peer, guest, recovered, returned]);
  monitor.ingest(event('battle', { at: ORIGIN + 3000, battleId: '3001', participants: [host, peer, ...joined] }));
  monitor.ingest(event('settlement', {
    at: ORIGIN + 4000, battleId: '3001', participants: [host, peer, ...joined],
    scores: [{ id: guest.id, team: '2', score: 50 }],
  }));
  await monitor.flush();
  assert.deepEqual(messages.map(m => m.body.title), ['普通连麦开始']);

  presence(5, [peer, recovered, ...joined]);
  presence(3, [peer, stale], { roomId: '1002', anchorId: '2', anchor: peer.name });
  presence(6, [peer, uncalibrated], { rosterAt: null });
  presence(7, [peer, { ...joined[0], name: '已改名', joinedAt: ORIGIN + 6500 }, joined[1],
    { ...recovered, joinedAt: ORIGIN + 6500 }, { ...returned, joinedAt: ORIGIN + 6500 },
    { ...uncalibrated, joinedAt: ORIGIN + 6500 }]);
  t.mock.timers.tick(3999);
  await monitor.flush();
  assert.equal(messages.length, 1);
  t.mock.timers.tick(1);
  await Promise.all([monitor.flush(), monitor.flush()]);
  assert.deepEqual(messages.map(m => m.body.title), ['普通连麦开始', '主播加入连麦']);
  assert.equal(messages[1].body.message, '「合成主播丙」、「合成主播丁」加入了「合成主播甲」的连麦。');
  assert.equal(messages[1].body.click, 'snssdk1128://webcast_room?id=9001');
  assert.deepEqual(messages[1].body.actions, [{ action: 'view', label: '打开网页版', url: 'https://live.douyin.com/1001' }]);
  const [session] = monitor.listSessions();
  assert.equal(session.notificationStatus, 'sent');
  assert.equal(session.rounds[0].scores[0].score, 50);
});

test('从新加入主播的房间率先确认时，提醒仍描述同一场连麦', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: ORIGIN });
  const { monitor, messages } = setup(t);
  const host = { id: '1', name: '甲' };
  const peer = { id: '2', name: '乙' };
  const guest = { id: '3', name: '丙', joinedAt: ORIGIN + 1000 };
  monitor.ingest(event('presence', { active: true, anchorId: host.id, participants: [host, peer] }));
  monitor.ingest(event('presence', { active: true, roomId: '1003', anchor: guest.name, anchorId: guest.id,
    at: ORIGIN + 2000, participants: [host, peer, guest] }));
  monitor.ingest(event('presence', { active: true, anchorId: host.id,
    at: ORIGIN + 3000, participants: [host, peer, guest] }));
  t.mock.timers.tick(4000);
  await monitor.flush();
  assert.deepEqual(messages.map(m => m.body.title), ['普通连麦开始', '主播加入连麦']);
  assert.equal(messages[1].body.message, '「丙」加入了当前连麦。');
});

test('不同直播间确认的同场加入共用固定四秒窗口，到期时开启下一批', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: ORIGIN });
  const { monitor, messages } = setup(t);
  const host = { id: '1', name: '甲' };
  const peer = { id: '2', name: '乙' };
  const first = { id: '3', name: '丙', joinedAt: ORIGIN + 1000 };
  const second = { id: '4', name: '丁', joinedAt: ORIGIN + 4000 };
  const next = { id: '5', name: '戊', joinedAt: ORIGIN + 5000 };
  const show = (roomId, anchor, ...members) => monitor.ingest(event('presence', {
    roomId, anchorId: anchor.id, anchor: anchor.name, at: Date.now(), active: true,
    participants: [host, peer, ...members],
  }));

  show('1001', host);
  await monitor.flush();
  t.mock.timers.tick(1000);
  show('1001', host, first);
  t.mock.timers.tick(3000);
  show('1002', peer, first, second);
  t.mock.timers.tick(999);
  await monitor.flush();
  assert.equal(messages.length, 1);

  t.mock.timers.tick(1);
  show('1001', host, first, second, next);
  await monitor.flush();
  assert.equal(messages.length, 2);
  assert.match(messages[1].body.message, /「丙」、「丁」加入了/);
  assert.doesNotMatch(messages[1].body.message, /「戊」/);

  t.mock.timers.tick(4000);
  await monitor.flush();
  assert.equal(messages.length, 3);
  assert.match(messages[2].body.message, /^「戊」加入了/);
  assert.equal(monitor.listSessions().length, 1);
});

test('发送前用最新可信名单排除离场主播，无人在场或连麦结束时跳过通知', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: ORIGIN });
  const { monitor, messages } = setup(t);
  const host = { id: '1', name: '甲' };
  const peer = { id: '2', name: '乙' };
  const first = { id: '3', name: '丙', joinedAt: ORIGIN + 1000 };
  const second = { id: '4', name: '丁', joinedAt: ORIGIN + 1000 };
  const shortStay = { id: '5', name: '戊', joinedAt: ORIGIN + 6000 };
  const ended = { id: '6', name: '己', joinedAt: ORIGIN + 11_000 };
  const show = (...members) => monitor.ingest(event('presence', {
    anchorId: host.id, at: Date.now(), active: true, participants: [host, peer, ...members],
  }));

  show();
  await monitor.flush();
  t.mock.timers.tick(1000);
  show(first, second);
  t.mock.timers.tick(3000);
  show(first);
  t.mock.timers.tick(1000);
  await monitor.flush();
  assert.equal(messages.length, 2);
  assert.match(messages[1].body.message, /^「丙」加入了/);
  assert.doesNotMatch(messages[1].body.message, /「丁」/);

  t.mock.timers.tick(1000);
  show(first, shortStay);
  t.mock.timers.tick(3000);
  show(first);
  t.mock.timers.tick(1000);
  await monitor.flush();
  assert.equal(messages.length, 2);

  t.mock.timers.tick(1000);
  show(first, ended);
  t.mock.timers.tick(3000);
  monitor.ingest(event('presence', { active: false, at: Date.now() }));
  t.mock.timers.tick(1000);
  await monitor.flush();
  assert.equal(messages.length, 2);
});

test('首个确认房间的主播已离场时，通知使用仍在场的监控房间', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: ORIGIN });
  const { monitor, messages } = setup(t);
  const host = { id: '1', name: '甲', liveRoomId: '9001' };
  const peer = { id: '2', name: '乙' };
  const first = { id: '3', name: '丙', joinedAt: ORIGIN + 1000, liveRoomId: '9003' };
  const second = { id: '4', name: '丁', joinedAt: ORIGIN + 2000 };
  const show = (roomId, anchor, at, rosterAt, ...members) => monitor.ingest(event('presence', {
    roomId, anchorId: anchor.id, anchor: anchor.name, at: ORIGIN + at, rosterAt: ORIGIN + rosterAt, active: true,
    participants: [host, peer, ...members],
  }));

  monitor.ingest(event('profile', { roomId: '1003', anchorId: first.id }));
  show('1001', host, 0, 0);
  await monitor.flush();
  t.mock.timers.tick(1500);
  show('1003', first, 1400, 1000, first);
  t.mock.timers.tick(1000);
  show('1001', host, 2200, 2000, first, second);
  t.mock.timers.tick(1000);
  monitor.ingest(event('presence', { roomId: '1003', active: false, at: ORIGIN + 2100, rosterAt: ORIGIN + 2200 }));
  t.mock.timers.tick(2000);
  await monitor.flush();

  assert.equal(messages.length, 2);
  assert.equal(messages[1].body.message, '「丁」加入了当前连麦。');
  assert.equal(messages[1].body.click, 'snssdk1128://webcast_room?id=9001');
  assert.equal(messages[1].body.actions[0].url, 'https://live.douyin.com/1001');
});

test('跨房间时钟估计变化时按上游时间采用最新名单', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: ORIGIN });
  const { monitor, messages } = setup(t);
  const host = { id: '1', name: '甲' };
  const peer = { id: '2', name: '乙' };
  const guest = { id: '3', name: '丙', joinedAt: ORIGIN + 900 };
  const show = (roomId, anchorId, at, rosterAt, ...members) => monitor.ingest(event('presence', {
    roomId, anchorId, at: ORIGIN + at, rosterAt: ORIGIN + rosterAt,
    active: true, participants: [host, peer, ...members],
  }));

  show('1001', host.id, 0, 0);
  await monitor.flush();
  t.mock.timers.tick(2300);
  show('1001', host.id, 2200, 1000, guest);
  t.mock.timers.tick(200);
  show('1002', peer.id, 2100, 1250);
  t.mock.timers.tick(3800);
  await monitor.flush();

  assert.equal(messages.length, 1);
});

test('恢复监控后等待重新确认名单再处理待发加入通知', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: ORIGIN });
  const { monitor, messages } = setup(t);
  const host = { id: '1', name: '甲' };
  const peer = { id: '2', name: '乙' };
  const guest = { id: '3', name: '丙', joinedAt: ORIGIN + 1000 };
  const show = (...members) => monitor.ingest(event('presence', {
    anchorId: host.id, at: Date.now(), active: true, participants: [host, peer, ...members],
  }));

  show();
  await monitor.flush();
  t.mock.timers.tick(1000);
  show(guest);
  monitor.setMonitoringEnabled(false);
  t.mock.timers.tick(10_000);
  monitor.setMonitoringEnabled(true);
  await monitor.flush();
  assert.equal(messages.length, 1);

  show();
  await monitor.flush();
  assert.equal(messages.length, 1);
});

test('HTTP 429 后再次按在场名单筛选，重试期间确认的主播另起一批', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: ORIGIN });
  const attempts = [];
  const { monitor } = setup(t, {
    async fetchImpl(_url, { body }) {
      attempts.push(JSON.parse(body));
      if (attempts.length === 2) return new Response(null, { status: 429, headers: { 'Retry-After': '10' } });
      return new Response(null, { status: 200 });
    },
  });
  const host = { id: '1', name: '甲' };
  const peer = { id: '2', name: '乙' };
  const first = { id: '3', name: '丙', joinedAt: ORIGIN + 1000 };
  const second = { id: '4', name: '丁', joinedAt: ORIGIN + 1000 };
  const next = { id: '5', name: '戊', joinedAt: ORIGIN + 6000 };
  const show = (...members) => monitor.ingest(event('presence', {
    anchorId: host.id, at: Date.now(), active: true, participants: [host, peer, ...members],
  }));

  show();
  await monitor.flush();
  t.mock.timers.tick(1000);
  show(first, second);
  t.mock.timers.tick(4000);
  await monitor.flush();
  assert.equal(attempts.length, 2);
  assert.match(attempts[1].message, /^「丙」、「丁」加入了/);

  t.mock.timers.tick(1000);
  show(second, next);
  t.mock.timers.tick(4000);
  await monitor.flush();
  assert.equal(attempts.length, 3);
  assert.match(attempts[2].message, /^「戊」加入了/);

  t.mock.timers.tick(5000);
  await monitor.flush();
  assert.equal(attempts.length, 4);
  assert.match(attempts[3].message, /^「丁」加入了/);
  assert.doesNotMatch(attempts[3].message, /「丙」|「戊」/);
});

test('旧通知表迁移保留开场投递状态，加入队列和 UID 去重在重启后继续生效', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: ORIGIN });
  const dir = await mkdtemp(join(tmpdir(), 'douyin-join-test-'));
  const databasePath = join(dir, 'monitor.sqlite');
  const open = () => setup(t, { databasePath, rooms: ['1001'] });
  let state = open();
  t.after(async () => {
    await state.monitor.close();
    for (const filename of await readdir(dir)) await unlink(join(dir, filename));
    await rmdir(dir);
  });
  const host = { id: '1', name: '合成主播甲' };
  const peer = { id: '2', name: '合成主播乙' };
  const present = (seconds, members) => state.monitor.ingest(event('presence', {
    at: ORIGIN + seconds * 1000, active: true, anchorId: host.id, participants: [host, peer, ...members],
  }));
  state.monitor.ingest(event('profile', { anchorId: host.id }));
  present(0, []);
  await state.monitor.flush();
  await state.monitor.close();

  const legacy = new DatabaseSync(databasePath);
  try {
    legacy.exec(`DROP TABLE notification_rosters;
      DROP TABLE notification_members;
      ALTER TABLE notifications RENAME TO new_notifications;
      CREATE TABLE notifications (
        session_id INTEGER PRIMARY KEY REFERENCES sessions(id),
        status TEXT NOT NULL, payload TEXT NOT NULL, available_at INTEGER NOT NULL
      );
      INSERT INTO notifications SELECT session_id, status, payload, available_at FROM new_notifications;
      DROP TABLE new_notifications;
      CREATE INDEX notifications_pending ON notifications(status, available_at);`);
  } finally {
    legacy.close();
  }

  state = open();
  const baselineGuest = { id: '3', name: '升级时已在场', joinedAt: ORIGIN + 1000 };
  const guest = { id: '4', name: '升级后加入', joinedAt: ORIGIN + 3000 };
  present(2, [baselineGuest]);
  await state.monitor.flush();
  assert.equal(state.messages.length, 0);
  present(4, [baselineGuest, guest]);
  await state.monitor.close();

  state = open();
  t.mock.timers.tick(4000);
  await state.monitor.flush();
  assert.equal(state.messages.length, 0);

  present(5, [baselineGuest, guest]);
  await state.monitor.flush();
  assert.deepEqual(state.messages.map(m => m.body.title), ['主播加入连麦']);
  assert.match(state.messages[0].body.message, /升级后加入/);
  assert.equal(state.monitor.listSessions()[0].notificationStatus, 'sent');

  present(6, []);
  present(7, [{ ...guest, joinedAt: ORIGIN + 6500 }]);
  t.mock.timers.tick(4000);
  await state.monitor.flush();
  assert.equal(state.messages.length, 1);

  await state.monitor.close();
  const interim = new DatabaseSync(databasePath);
  try {
    interim.exec('ALTER TABLE notification_members DROP COLUMN first_seen_at');
  } finally {
    interim.close();
  }
  state = open();
  present(8, [{ id: '5', name: '校时前基线不用于补发', joinedAt: ORIGIN + 7000 }]);
  await state.monitor.flush();
  assert.equal(state.messages.length, 0);
});
