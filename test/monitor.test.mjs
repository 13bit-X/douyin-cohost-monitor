import assert from 'node:assert/strict';
import { mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMonitor } from '../src/monitor.mjs';

const ORIGIN = 1_800_000_000_000;

function event(type, extra = {}) {
  return { type, roomId: '1001', anchor: '合成主播甲', channelId: '2001', at: ORIGIN, ...extra };
}

function setup(t, extra = {}) {
  const messages = [];
  const monitor = createMonitor({
    databasePath: ':memory:',
    ntfyTopic: 'synthetic_fixture',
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

test('同一主播连麦从两个房间观察到时共享历史和首条通知', async (t) => {
  const { monitor, messages } = setup(t, { ntfyToken: 'synthetic-token' });
  monitor.ingest(event('presence', { active: true, participants: [{ id: '1', name: '合成主播甲' }, { id: '2' }] }));
  monitor.ingest(event('presence', { roomId: '1002', anchor: '合成主播乙', active: true, participants: [{ id: '2', name: '合成主播乙' }] }));
  monitor.ingest(event('battle', { battleId: '3001', at: ORIGIN + 100 }));
  await Promise.all([monitor.flush(), monitor.flush()]);

  assert.equal(messages.length, 1);
  assert.equal(messages[0].url, 'https://ntfy.sh/');
  assert.equal(messages[0].headers.Authorization, 'Bearer synthetic-token');
  assert.equal(messages[0].body.title, '普通连麦开始');
  assert.equal(messages[0].body.click, 'https://live.douyin.com/1001');
  const [session] = monitor.listSessions({ roomId: '1002' });
  assert.equal(session.notificationStatus, 'sent');
  assert.equal(session.rooms.length, 2);
  assert.deepEqual(session.participants[1], { id: '2', name: '合成主播乙', roomId: '1002' });
  assert.deepEqual(session.rounds.map(({ battleId }) => battleId), ['3001']);
  assert.equal(monitor.listSessions().length, 1);
});

test('九人连麦保存全部主播头像且在首条通知列出八位对方主播', async (t) => {
  const { monitor, messages } = setup(t);
  const avatarUrl = 'https://p3-webcast.douyinpic.com/img/fixture/avatar.png';
  const peers = Array.from({ length: 8 }, (_, index) => ({
    id: String(index + 2), name: `对方主播${index + 1}`, roomId: String(1002 + index), avatarUrl,
  }));
  monitor.ingest(event('presence', {
    active: true,
    anchorId: '1',
    anchorAvatarUrl: avatarUrl,
    participants: [{ id: '1', name: '原始名单中的本房主播' }, ...peers],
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
  assert.deepEqual(monitor.listSessions()[0].participants, [
    { id: '1', name: '合成主播甲', roomId: '1001', avatarUrl }, ...peers,
  ]);
});

test('直接 PK 和进行中提醒为缺少昵称的主播使用带引号的标识', async (t) => {
  const { monitor, messages } = setup(t);
  const participants = [{ roomId: '1001' }, { id: '2', roomId: '1002' }, { id: '3' }];
  monitor.ingest(event('battle', { anchor: '', battleId: '3001', participants }));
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
  const open = () => setup(t, { databasePath });
  const initial = open();
  try {
    const legacyParticipant = { id: '2', name: '合成主播乙' };
    initial.monitor.ingest(event('presence', { active: true, ongoing: true, participants: [legacyParticipant] }));
    initial.monitor.ingest(event('battle', { battleId: '3001', at: ORIGIN + 10, startedAt: ORIGIN + 5 }));
    await initial.monitor.flush();
    assert.equal(initial.messages[0].body.title, '连麦已在进行');
    assert.equal(initial.monitor.listSessions()[0].startedAt, null);
    await initial.monitor.close();

    const restarted = open();
    try {
      assert.deepEqual(restarted.monitor.listSessions()[0].participants, [legacyParticipant]);
      const avatarUrl = 'https://p3-webcast.douyinpic.com/img/fixture/avatar.png';
      restarted.monitor.ingest(event('presence', {
        active: true, ongoing: true, at: ORIGIN + 20, participants: [{ id: '2', avatarUrl }],
      }));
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

test('断开一个观察房间保留其他房间的活跃状态，结束后可开始下一场', async (t) => {
  const { monitor, messages } = setup(t);
  monitor.ingest(event('presence', { active: true }));
  monitor.ingest(event('presence', { roomId: '1002', active: true }));
  monitor.ingest(event('presence', { active: false, at: ORIGIN + 10 }));
  assert.equal(monitor.listSessions()[0].endedAt, null);
  monitor.ingest(event('presence', { roomId: '1002', active: false, at: ORIGIN + 20 }));
  assert.equal(monitor.listSessions()[0].endedAt, new Date(ORIGIN + 20).toISOString());
  monitor.ingest(event('presence', { active: true, at: ORIGIN + 15 }));
  assert.equal(monitor.listSessions().length, 1);
  monitor.ingest(event('presence', { active: true, at: ORIGIN + 30 }));
  await monitor.flush();
  assert.equal(monitor.listSessions().length, 2);
  assert.equal(messages.length, 2);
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
