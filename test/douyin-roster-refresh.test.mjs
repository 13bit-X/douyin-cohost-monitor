import assert from 'node:assert/strict';
import test from 'node:test';
import { createRosterRefreshPolicy, MEMBER_FALLBACK_MS } from '../src/douyin-roster-refresh.mjs';
import { readHostRoster } from '../src/douyin-snapshot.mjs';
import { createMonitor } from '../src/monitor.mjs';

test('下一轮 PK 使用查询后的最新成员，聊天和比分推送不需要额外查询', async t => {
  const policy = createRosterRefreshPolicy();
  const roomId = '12345';
  const source = { liveRoomId: '123456', ownerId: '67890' };
  const channelId = '987654';
  const query = { liveRoomId: source.liveRoomId, channelId };
  const makeSnapshot = (...people) => readHostRoster({ status_code: 0, data: { user: [
    [source.ownerId, source.liveRoomId], ...people,
  ].map(([id, liveRoomId]) => ({ link_status: 2, user: { id_str: id, own_room: { room_ids_str: [liveRoomId] } },
    content: { linkmic_content: {} } })) } }, source, query);
  const monitor = createMonitor({ databasePath: ':memory:', rooms: [roomId], logger: {} });
  t.after(() => monitor.close());
  const pushToMonitor = (event, at) => monitor.ingest({ ...event, roomId, anchorId: source.ownerId, at: 1_800_000_000_000 + at });
  const original = ['23', '25'];
  const joined = ['24', '26'];
  const firstVersion = policy.hint(channelId, 'PK push', 0);
  const first = policy.take(channelId, 0);
  assert.equal(first.version, firstVersion);
  policy.finish(first, true, 100);
  const firstRoster = makeSnapshot(original);
  pushToMonitor({ ...firstRoster, type: 'presence' }, 100);
  pushToMonitor({ type: 'battle', channelId, battleId: '57', participants: firstRoster.participants }, 101);
  assert.deepEqual(monitor.listRooms()[0].peers.map(peer => peer.id), ['23']);
  assert.equal(policy.take(channelId, 1000, true), undefined);

  const secondVersion = policy.hint(channelId, 'PK push', 2500);
  const second = policy.take(channelId, 2500, true);
  assert.equal(second.version, secondVersion);
  assert.ok(second.version > first.version);
  const updated = makeSnapshot(original, joined);
  policy.finish(second, true, 2600);
  pushToMonitor({ ...updated, type: 'presence' }, 2600);
  pushToMonitor({ type: 'battle', channelId, battleId: '58', participants: updated.participants }, 2601);
  assert.deepEqual(monitor.listRooms()[0].peers.map(peer => peer.id).sort(), ['23', '24']);
  assert.equal(policy.take(channelId, 2600 + MEMBER_FALLBACK_MS - 1, true), undefined);
  const guard = policy.take(channelId, 2600 + MEMBER_FALLBACK_MS, true);
  assert.equal(guard.reason, 'active membership guard');
  policy.finish(guard, true, 10_700);
  const latest = makeSnapshot(joined);
  pushToMonitor({ ...latest, type: 'presence' }, 10_700);
  assert.deepEqual(monitor.listRooms()[0].peers.map(peer => peer.id), ['24']);
  assert.equal(policy.take(channelId, 60_000, false), undefined);
  assert.deepEqual(monitor.listSessions()[0].participants.map(person => person.id).sort(), ['23', '24', source.ownerId].sort());
});

test('合并突发名单信号，并保留在请求期间到达的新信号', () => {
  const policy = createRosterRefreshPolicy();
  const channel = '1';
  policy.hint(channel, 'first', 0);
  const first = policy.take(channel, 0);
  const newer = policy.hint(channel, 'new round', 200);
  policy.hint(channel, 'membership update', 220);
  assert.equal(policy.take(channel, 220), undefined);
  assert.equal(policy.finish(first, true, 240), true);
  assert.equal(policy.take(channel, 1799), undefined);
  const second = policy.take(channel, 1800);
  assert.equal(second.version, newer + 1);
  assert.equal(policy.finish(second, false, 1850), true);
  assert.equal(policy.take(channel, 5799), undefined);
  assert.equal(policy.take(channel, 5800).version, second.version);
});

test('可信的完整名单推送会延后兜底查询，下一轮 PK 仍会查名单', () => {
  const policy = createRosterRefreshPolicy();
  policy.confirmMembershipPush('1', 5000);
  assert.equal(policy.take('1', 12_999, true), undefined);
  const version = policy.hint('1', 'new PK round', 7000);
  assert.equal(policy.take('1', 7000, true).version, version);
});

test('普通连麦中途加入和离开的主播只更新卡片，同一场历史保留曾加入的主播', async t => {
  const sent = [];
  const monitor = createMonitor({ databasePath: ':memory:', rooms: ['12345'], logger: {},
    getNotificationSettings: () => ({ enabled: true, serverUrl: 'https://ntfy.example/', topic: 'roster-fixture' }),
    async fetchImpl(_url, request) { sent.push(JSON.parse(request.body)); return new Response(null, { status: 200 }); } });
  t.after(() => monitor.close());
  const channelId = '10001';
  const self = { id: '10', liveRoomId: '11', name: '合成主播甲' };
  const first = { id: '20', liveRoomId: '21', name: '合成主播乙' };
  const joined = { id: '30', liveRoomId: '31', name: '合成主播丙' };
  const baseAt = 1_800_000_000_000;
  const apply = (at, participants) => monitor.ingest({ type: 'presence', roomId: '12345', anchorId: self.id,
    active: true, channelId, participants, at: baseAt + at });
  apply(0, [self, first]);
  await monitor.flush();
  apply(8000, [self, first, joined]);
  await monitor.flush();
  assert.deepEqual(monitor.listRooms()[0].peers.map(peer => peer.id).sort(), ['20', '30']);
  apply(16_000, [self, joined]);
  await monitor.flush();
  assert.deepEqual(monitor.listRooms()[0].peers.map(peer => peer.id), ['30']);
  assert.equal(sent.length, 1);
  assert.equal(monitor.listSessions().length, 1);
  assert.deepEqual(monitor.listSessions()[0].participants.map(person => person.id).sort(), ['10', '20', '30']);
});

test('首份名单已有进行中的 PK 时，历史先登记为 PK 再更新当前名单', t => {
  const monitor = createMonitor({ databasePath: ':memory:', rooms: ['12345'], logger: {} });
  t.after(() => monitor.close());
  const event = { roomId: '12345', anchorId: '10', channelId: '111', at: 1_800_000_000_000,
    ongoing: true, participants: [{ id: '10' }, { id: '20' }] };
  monitor.ingest({ ...event, type: 'battle', battleId: '222', mode: 'PK' });
  monitor.ingest({ ...event, type: 'presence', active: true });
  assert.equal(monitor.listSessions()[0].kind, 'PK');
  assert.deepEqual(monitor.listRooms()[0].peers.map(person => person.id), ['20']);
});
