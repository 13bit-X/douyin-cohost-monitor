import assert from 'node:assert/strict';
import test from 'node:test';
import { createRosterRefreshPolicy, MEMBER_FALLBACK_MS } from '../src/douyin-roster-refresh.mjs';
import { readHostRoster } from '../src/douyin-snapshot.mjs';
import { createRoomObserver } from '../src/douyin.mjs';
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

test('本机时钟偏快时仍按先后接收 HTTP 名单和上游时间的加入推送', () => {
  const observed = [];
  const observer = createRoomObserver({ roomId: '12345', roomIdByLiveId: new Map(), isEnabled: () => true,
    clock: { estimate: at => ({ at: at - 11_000 }) }, ingest: event => observed.push(event) });
  const baseAt = 1_800_000_000_000;
  const host = { id: '10', liveRoomId: '11' };
  const peer = { id: '20', liveRoomId: '21' };
  const guest = { id: '30', liveRoomId: '31', joinedAt: baseAt + 3000 };
  observer.setDetails({ ownerId: host.id, liveRoomId: host.liveRoomId, broadcasting: true }, baseAt + 11_000);
  const snapshot = { active: true, channelId: '10001', participants: [host, peer] };
  assert.equal(observer.presence(snapshot, baseAt + 11_000), true);
  const push = { ...snapshot, sourceRoomId: host.liveRoomId, participants: [host, peer, guest] };
  assert.equal(observer.processLink({ ...push, at: baseAt + 4000 }, baseAt + 16_000), true);
  assert.equal(observer.processLink({ ...push, at: baseAt - 1000 }, baseAt + 17_000), undefined);
  const presence = observed.filter(event => event.type === 'presence');
  assert.deepEqual(presence.map(event => event.rosterAt), [baseAt, baseAt + 4000]);
  assert.equal(presence[1].participants.at(-1).joinedAt, guest.joinedAt);
});

test('首次名单尚未校时，时钟校准后的开场回补与待连接成员均不触发提醒', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const sent = [];
  const monitor = createMonitor({ databasePath: ':memory:', logger: {},
    getNotificationSettings: () => ({ enabled: true, serverUrl: 'https://ntfy.example/', topic: 'roster-fixture' }),
    async fetchImpl(_url, request) { sent.push(JSON.parse(request.body)); return new Response(null, { status: 200 }); } });
  t.after(() => monitor.close());
  const observer = createRoomObserver({ roomId: '12345', roomIdByLiveId: new Map(), isEnabled: () => true,
    clock: monitor.douyinClock, ingest: monitor.ingest });
  const baseAt = 1_800_000_000_000;
  const host = { id: '10', liveRoomId: '11' };
  const peer = { id: '20', liveRoomId: '21' };
  const recovered = { id: '30', liveRoomId: '31', joinedAt: baseAt - 5000 };
  const guest = { id: '40', liveRoomId: '41', joinedAt: baseAt + 7000 };
  const ambiguous = { id: '50', liveRoomId: '51', joinedAt: baseAt + 5100 };
  const show = (at, ...people) => observer.presence({ active: true, channelId: '10001',
    participants: [host, peer, ...people] }, at);
  observer.setDetails({ ownerId: host.id, liveRoomId: host.liveRoomId, broadcasting: true }, baseAt - 10_000);
  show(baseAt - 10_000);
  show(baseAt - 8000, { ...guest, linkStatus: 1 });
  monitor.douyinClock.sample(new Date(baseAt + 4000).toUTCString(), '0', baseAt - 6000, baseAt - 5000);
  show(baseAt - 5000, recovered);
  show(baseAt - 2000, recovered, ambiguous, { ...guest, linkStatus: 1 });
  await monitor.flush();
  assert.equal(sent.length, 1);
  show(baseAt - 1000, recovered, { ...guest, linkStatus: 2 });
  t.mock.timers.tick(4000);
  await monitor.flush();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].title, '主播加入连麦');
  assert.match(sent[1].message, /主播 40/);
});

test('入场时间未知时只更新卡片和历史，后续确认中途加入再提醒', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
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
  apply(17_000, [self, { ...joined, joinedAt: baseAt + 6500 }]);
  t.mock.timers.tick(4000);
  await monitor.flush();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].title, '主播加入连麦');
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
