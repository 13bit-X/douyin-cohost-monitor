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
  assert.deepEqual(session.participants[1], { id: '2', name: '合成主播乙' });
  assert.deepEqual(session.rounds.map(({ battleId }) => battleId), ['3001']);
  assert.equal(monitor.listSessions().length, 1);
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
    initial.monitor.ingest(event('presence', { active: true, ongoing: true }));
    initial.monitor.ingest(event('battle', { battleId: '3001', at: ORIGIN + 10, startedAt: ORIGIN + 5 }));
    await initial.monitor.flush();
    assert.equal(initial.messages[0].body.title, '连麦已在进行');
    assert.equal(initial.monitor.listSessions()[0].startedAt, null);
    await initial.monitor.close();

    const restarted = open();
    try {
      restarted.monitor.ingest(event('presence', { active: true, ongoing: true, at: ORIGIN + 20 }));
      await restarted.monitor.flush();
      assert.equal(restarted.messages.length, 0);
      assert.equal(restarted.monitor.listSessions().length, 1);
      assert.equal(restarted.monitor.listSessions()[0].notificationStatus, 'sent');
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
