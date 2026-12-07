import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { observeDouyinDirect } from '../src/douyin-direct.mjs';

const roomId = '123456';
const liveRoomId = '10001';
const channelId = '20001';
const hostId = '101';
const started = 1_800_000_000_000;
const cookie = [{ name: 'session', value: 'original' }];
const room = (status, active = true) => ({ status_code: 0, data: { data: [{
  id_str: liveRoomId, owner_user_id_str: hostId, status,
  owner: { nickname: '合成主播' }, linker_map: active ? { 1: channelId } : {},
}] } });
const roster = (...members) => ({ status_code: 0, data: { user: [[hostId, liveRoomId], ...members].map(([id, liveId, joinedAt]) => ({
  user: { id_str: id, own_room: { room_ids_str: [liveId] } }, link_status: 2,
  content: { linkmic_content: { join_channel_time: joinedAt } },
})) } });

function varint(value) {
  let current = BigInt(value);
  const output = [];
  while (current >= 128n) { output.push(Number(current & 127n) | 128); current >>= 7n; }
  return Buffer.from([...output, Number(current)]);
}
const integer = (field, value) => Buffer.concat([varint(field * 8), varint(value)]);
const bytes = (field, body) => Buffer.concat([varint(field * 8 + 2), varint(body.length), body]);

function battle(id, finish = false, scoreId = '202', score = 83) {
  const state = Buffer.concat([integer(2, id), integer(3, started), integer(4, 300), integer(6, channelId), integer(40, finish ? 2 : 1)]);
  const fields = [bytes(2, state)];
  if (finish) fields.push(bytes(4, Buffer.concat([integer(1, score), integer(2, scoreId)])));
  return { room: roomId, method: finish ? 'WebcastLinkMicBattleFinishMethod' : 'WebcastLinkMicBattleMethod',
    payload: Buffer.concat(fields).toString('base64') };
}

const linkSignal = (field, channel = channelId, source = liveRoomId) => ({
  room: roomId,
  method: 'WebcastLinkMessage',
  payload: Buffer.concat([
    bytes(1, integer(3, source)), integer(3, channel), bytes(field, integer(1, 123)),
  ]).toString('base64'),
});

function rosterWithBattle() {
  const payload = roster(['201', '10002', started + 500]);
  payload.data.user[0].content.linkmic_content.join_channel_time = started + 200;
  payload.data.battle_stats = { battle_settings: {
    battle_id: '30001', channel_id: channelId, start_time_ms: started + 700, duration: 300, finished: 0,
  } };
  return payload;
}

async function setup(t, { ids = [roomId], first = room(2), members = [['201', '10002']], cookies = cookie, roomEntry = null,
  onStart, logger = {}, measureLatency, clock, onTiming, earlyRosterProbe, mockRefreshInterval = false } = {}) {
  const apis = ['Date'];
  if (earlyRosterProbe) apis.push('setTimeout');
  if (mockRefreshInterval) apis.push('setInterval');
  t.mock.timers.enable({ apis, now: started });
  const events = [];
  const calls = [];
  const entryStates = [];
  let handlers;
  let nextProfile = first;
  let nextRoster = roster(...members);
  let enabled = true;
  let entry = roomEntry;
  const collector = await observeDouyinDirect({
    roomIds: ids, isEnabled: () => enabled, ingest: event => events.push(event), logger, cookies,
    measureLatency, clock, onTiming, earlyRosterProbe,
    getRoomEntry: () => entry, onEntryState: (id, state) => entryStates.push({ id, state }),
    startWorker: async input => {
      handlers = input;
      return {
        async call(action, args, options) {
          calls.push({ action, args });
          if (action === 'start') await onStart?.(args);
          const data = action === 'profile' ? await nextProfile :
            action === 'roster' || action === 'roster_probe' ? await nextRoster : {};
          return options?.withMetadata ? { data } : data;
        },
        async close() {},
      };
    },
  });
  t.after(() => collector.close());
  await setImmediate();
  const push = message => handlers.onPush({ generation: calls.findLast(call => call.action === 'start')?.args.generation,
    ...message });
  return { events, calls, entryStates, handlers: { ...handlers, onPush: push }, collector,
    setEntry: next => { entry = next; }, setProfile: next => { nextProfile = next; },
    setRoster: next => { nextRoster = next; }, setEnabled: next => { enabled = next; },
    async advance(ms) {
      t.mock.timers.tick(ms);
      await Promise.all(collector.refresh());
      await setImmediate();
    } };
}

test('采集器已启动但应答超时时沿用同一代号重试', async t => {
  let attempts = 0;
  const connections = [];
  const state = await setup(t, {
    logger: { info: (...args) => connections.push(args) },
    onStart() {
      if (++attempts === 1) throw new Error('模拟启动应答超时');
    },
  });
  await state.advance(30_001);
  const starts = state.calls.filter(call => call.action === 'start');
  assert.equal(starts.length, 2);
  assert.equal(starts[0].args.generation, starts[1].args.generation);
  state.handlers.onSocket({ room: roomId, connected: true, generation: starts[0].args.generation });
  assert.equal(connections.length, 1);
});

test('仅保留历史但身份未核实的旧监控不启动采集', async t => {
  const state = await setup(t, { roomEntry: { entryId: roomId, identityUnverified: true } });
  assert.deepEqual(state.calls.map(call => call.action), ['configure']);
});

test('唤醒后连接失败提示网络异常，后续有效响应清除提示', async t => {
  const warnings = [];
  const state = await setup(t, { first: room(4), logger: { warn: (...args) => warnings.push(args) } });
  const failure = Object.assign(new Error('模拟唤醒时连接异常'), { code: 'transport' });
  const pending = Promise.withResolvers();
  state.setProfile(pending.promise);
  t.mock.timers.tick(11 * 60 * 60_000);
  const wakeChecks = state.collector.refresh();
  t.mock.timers.tick(3000);
  pending.reject(failure);
  await Promise.all(wakeChecks);
  assert.deepEqual(state.entryStates.at(-1), { id: roomId, state: 'network_error' });
  assert.match(warnings[0][2], /原因=transport 耗时=\d+ms$/);

  for (const [index, delay] of [10_000, 30_000, 60_000, 120_000, 120_000].entries()) {
    await state.advance(delay - 1);
    assert.equal(state.calls.filter(call => call.action === 'profile').length, index + 2);
    await state.advance(1);
    assert.equal(state.calls.filter(call => call.action === 'profile').length, index + 3);
  }

  state.setProfile(room(4));
  await state.advance(120_000);
  assert.deepEqual(state.entryStates.at(-1), { id: roomId, state: null });
  state.setProfile(pending.promise);
  await state.advance(60_000);
  assert.deepEqual(state.entryStates.at(-1), { id: roomId, state: 'network_error' });
  state.setProfile(room(4));
  await state.advance(10_000);
  assert.deepEqual(state.entryStates.at(-1), { id: roomId, state: null });
});

test('未能定位到网络的失败提示暂时无法读取', async t => {
  const state = await setup(t, { first: room(4) });
  state.setProfile({ status_code: 1 });
  await state.advance(60_000);
  assert.deepEqual(state.entryStates.at(-1), { id: roomId, state: 'unavailable' });
  state.setProfile(Promise.reject(Object.assign(new Error('模拟采集超时'), { code: 'worker_timeout' })));
  await state.advance(10_000);
  assert.deepEqual(state.entryStates.at(-1), { id: roomId, state: 'unavailable' });
});

test('连麦名单重新可读后提前复查房间详情，避免继续等待退避', async t => {
  const state = await setup(t);
  const failure = Promise.withResolvers();
  state.setProfile(failure.promise);
  state.setRoster(failure.promise);
  t.mock.timers.tick(45_000);
  const duringOutage = state.collector.refresh();
  failure.reject(Object.assign(new Error('模拟断网'), { code: 'dns' }));
  await Promise.all(duringOutage);
  assert.deepEqual(state.entryStates.at(-1), { id: roomId, state: 'network_error' });
  const count = state.calls.filter(call => call.action === 'profile').length;
  state.setProfile(room(2));
  state.setRoster(roster(['201', '10002']));
  await state.advance(4000);
  await state.advance(1);
  assert.equal(state.calls.filter(call => call.action === 'profile').length, count + 1);
  assert.deepEqual(state.entryStates.at(-1), { id: roomId, state: null });
});

test('推送重连可提前复查一次，详情持续失败时继续退避', async t => {
  const state = await setup(t, { first: room(2, false) });
  state.setProfile(Promise.reject(Object.assign(new Error('模拟连接失败'), { code: 'transport' })));
  await state.advance(8000);
  const count = state.calls.filter(call => call.action === 'profile').length;
  state.handlers.onSocket({ room: roomId, connected: true, generation: 1 });
  await state.advance(1);
  assert.equal(state.calls.filter(call => call.action === 'profile').length, count + 1);
  state.handlers.onSocket({ room: roomId, connected: false, generation: 1 });
  state.handlers.onSocket({ room: roomId, connected: true, generation: 1 });
  await state.advance(29_999);
  assert.equal(state.calls.filter(call => call.action === 'profile').length, count + 1);
  state.setProfile(room(2, false));
  await state.advance(1);
  assert.deepEqual(state.entryStates.at(-1), { id: roomId, state: null });
});

test('抖音限流期间暂停其他房间的详情查询并遵守重试时间', async t => {
  const ids = [roomId, '123457', '123458'];
  const state = await setup(t, { ids, first: room(4) });
  const profileCount = () => state.calls.filter(call => call.action === 'profile').length;
  await state.advance(1000);
  const limited = Object.assign(new Error('模拟限流'), { httpStatus: 429, retryAfterMs: 150_000 });
  state.setProfile(Promise.reject(limited));
  await state.advance(59_000);
  const beforeRetry = profileCount();
  assert.equal(beforeRetry, 5);
  state.setProfile(room(4));
  await state.advance(1000);
  assert.equal(profileCount(), beforeRetry);
  await state.advance(148_999);
  assert.equal(profileCount(), beforeRetry);
  await state.advance(1);
  assert.equal(profileCount(), beforeRetry + 2);
  assert.equal(state.calls.filter(call => call.action === 'profile').at(-2).args.room, ids[2]);
});

test('唤醒后分批查询到期房间，限制请求并发并优先检查等待最久的房间', async t => {
  const ids = ['123456', '123457', '123458', '123459', '123460', '123461'];
  const state = await setup(t, { ids, first: room(4) });
  const profiles = () => state.calls.filter(call => call.action === 'profile').map(call => call.args.room);
  assert.deepEqual(profiles(), ids.slice(0, 2));
  await state.advance(1000);
  assert.deepEqual(profiles(), ids.slice(0, 4));
  await state.advance(1000);
  assert.deepEqual(profiles(), ids);

  const pending = Promise.withResolvers();
  state.setProfile(pending.promise);
  const wakeChecks = [];
  for (const elapsed of [11 * 60 * 60_000, 1000, 1000]) {
    t.mock.timers.tick(elapsed);
    wakeChecks.push(...state.collector.refresh());
  }
  assert.deepEqual(profiles().slice(ids.length), ids.slice(0, 4));
  pending.resolve(room(4));
  await Promise.all(wakeChecks);
  await state.advance(1000);
  assert.deepEqual(profiles().slice(ids.length), ids);
});

test('同一房间的详情和名单失败分别记录，短期重复失败合并', async t => {
  const warnings = [];
  const state = await setup(t, { logger: { warn: (...args) => warnings.push(args[2]) } });
  state.setProfile(Promise.reject(Object.assign(new Error('模拟连接异常'), { code: 'dns' })));
  state.setRoster(Promise.reject(Object.assign(new Error('模拟名单失败'), { code: 'http_status', httpStatus: 503 })));
  await state.advance(45_000);
  assert.equal(warnings.length, 2);
  assert.ok(warnings.some(message => /房间详情.*原因=dns 耗时=\d+ms$/.test(message)));
  assert.ok(warnings.some(message => /连麦名单.*原因=http_status 耗时=\d+ms HTTP=503$/.test(message)));
  await state.advance(10_000);
  assert.equal(warnings.length, 2);
});

test('名单限流同时暂停详情，推送重连安排复查但等候冷却结束', async t => {
  const state = await setup(t);
  const counts = () => ['profile', 'roster'].map(action => state.calls.filter(call => call.action === action).length);
  const offline = Object.assign(new Error('模拟断网'), { code: 'dns' });
  const limited = Object.assign(new Error('模拟限流'), { code: 'http_status', httpStatus: 429, retryAfterMs: 5000 });
  state.setProfile(Promise.reject(offline));
  state.setRoster(Promise.reject(offline));
  await state.advance(45_000);
  assert.equal(state.entryStates.at(-1).state, 'network_error');
  state.setRoster(Promise.reject(limited));
  await state.advance(4000);
  const before = counts();

  state.handlers.onSocket({ room: roomId, connected: true, generation: 1 });
  state.handlers.onPush(battle('30001'));
  state.setRoster(roster(['201', '10002']));
  state.setProfile(room(2));
  await state.advance(4999);
  assert.deepEqual(counts(), before);
  await state.advance(1);
  assert.deepEqual(counts(), before.map(count => count + 1));
  assert.equal(state.entryStates.at(-1).state, null);
});

test('详情限流同时暂停名单，缺少 Retry-After 时冷却两分钟', async t => {
  const state = await setup(t);
  const counts = () => ['profile', 'roster'].map(action => state.calls.filter(call => call.action === action).length);
  state.setProfile(Promise.reject(Object.assign(new Error('模拟限流'), { code: 'http_status', httpStatus: 429 })));
  await state.advance(45_000);
  const before = counts();
  state.handlers.onPush(battle('30001'));
  state.setProfile(room(2));
  await state.advance(119_999);
  assert.deepEqual(counts(), before);
  await state.advance(1);
  assert.deepEqual(counts(), before.map(count => count + 1));
});

test('并发已满时合并实时下播信号，释放后提前复查一次', async t => {
  const ids = ['123456', '123457', '123458', '123459', '123460'];
  const state = await setup(t, { ids });
  await state.advance(1000);
  await state.advance(9000);
  const target = ids.at(-1);
  const generation = state.calls.find(call => call.action === 'start' && call.args.room === target).args.generation;
  const profiles = () => state.calls.filter(call => call.action === 'profile').map(call => call.args.room);
  const pending = Promise.withResolvers();
  state.setProfile(pending.promise);
  t.mock.timers.tick(35_000);
  const first = state.collector.refresh();
  t.mock.timers.tick(1000);
  const second = state.collector.refresh();
  assert.deepEqual(profiles().slice(ids.length), ids.slice(0, 4));

  for (const method of ['WebcastControlMessage', 'WebcastControlMessage']) {
    state.handlers.onPush({ room: target, generation, method, payload: '' });
  }
  assert.equal(profiles().length, ids.length + 4);
  pending.resolve(room(2));
  await Promise.all([...first, ...second]);
  state.setProfile(room(2));
  await state.advance(1000);
  assert.deepEqual(profiles().slice(ids.length), ids);
  await state.advance(9000);
  assert.deepEqual(profiles().slice(ids.length), ids);
});

test('纯数据采集在同一频道的新一轮 PK 使用重新核实的主播名单', async t => {
  const state = await setup(t);
  assert.deepEqual(state.calls.map(call => call.action), ['configure', 'profile', 'start', 'roster']);
  await state.advance(2500);
  const fresh = Promise.withResolvers();
  state.setRoster(fresh.promise);
  state.handlers.onPush(battle('30001'));
  state.handlers.onPush(battle('30001'));
  assert.equal(state.calls.filter(call => call.action === 'roster').length, 2);
  assert.equal(state.events.some(event => event.type === 'battle'), false);
  fresh.resolve(roster(['201', '10002'], ['202', '10003', (started + 2000) / 1000]));
  await setImmediate();
  const event = state.events.find(event => event.type === 'battle');
  assert.deepEqual(event.participants.map(person => person.id), ['101', '201', '202']);
  assert.equal(Object.hasOwn(event, 'latency'), false);
  const presence = state.events.findLast(event => event.type === 'presence');
  assert.equal(presence.rosterAt, started + 2500);
  assert.equal(presence.participants.find(person => person.id === '202').joinedAt, started + 2000);
  await state.advance(8001);
  assert.equal(state.calls.filter(call => call.action === 'roster').length, 3);
});

test('PK 开场计时沿用核实名单的连麦开始时间和本机观测点', async t => {
  const timings = [];
  const state = await setup(t, {
    first: room(2, false), measureLatency: true, onTiming: record => timings.push(record),
    clock: { now: () => Date.now() + 100, estimate: at => ({ at: at + 100, latestAt: at + 600 }) },
  });
  await state.advance(2500);
  const request = Promise.withResolvers();
  state.setRoster(request.promise);
  state.handlers.onPush(battle('30001'));
  await state.advance(225);
  const response = roster(['201', '10002', started + 2000]);
  response.data.user[0].content.linkmic_content.join_channel_time = started + 1500;
  request.resolve(response);
  await setImmediate();

  const event = state.events.find(event => event.type === 'battle');
  const presence = state.events.findLast(event => event.type === 'presence');
  assert.equal(event.startedAt, started);
  assert.equal(event.latency, presence.latency);
  assert.equal(event.latency.source, 'pk-push');
  assert.equal(event.latency.sessionStartedAt, started + 2000);
  assert.equal(event.latency.ongoing, false);
  assert.deepEqual(event.latency.clock, { offsetMs: 100, uncertaintyMs: 500 });
  assert.equal(event.latency.discovered.at, started + 2500);
  assert.equal(event.latency.rosterStarted.at, started + 2500);
  assert.equal(event.latency.rosterFinished.at, started + 2725);
  assert.ok(event.latency.discovered.mono <= event.latency.rosterStarted.mono);
  assert.ok(event.latency.rosterStarted.mono <= event.latency.rosterFinished.mono);
  assert.deepEqual(timings, [{ stage: 'roster-result', roomId, channelId, reason: 'new PK round',
    status: 'active', rosterStarted: event.latency.rosterStarted, rosterFinished: event.latency.rosterFinished }]);
});

test('校时后名单缺少连麦开始时间时保留未知分类', async t => {
  const state = await setup(t, {
    measureLatency: true,
    clock: { now: () => Date.now() + 100, estimate: at => ({ at: at + 100, latestAt: at + 600 }) },
  });
  const opening = state.events.find(event => event.type === 'presence' && event.active);
  assert.equal(opening.latency.sessionStartedAt, undefined);
  assert.equal(opening.latency.ongoing, undefined);
});

test('开场诊断只关联同直播间同频道的早期信号，且沿用已有采集请求', async t => {
  const state = await setup(t, { first: room(2, false), measureLatency: true });
  await state.advance(1000);
  state.handlers.onPush(linkSignal(13, '20002'));
  state.handlers.onPush(linkSignal(13, channelId, '10002'));
  state.handlers.onPush(linkSignal(5));
  await state.advance(500);
  state.handlers.onPush(linkSignal(5));
  state.handlers.onPush(linkSignal(13));
  assert.equal(state.calls.filter(({ action }) => action === 'roster').length, 0);
  assert.equal(state.events.some(({ type }) => type === 'battle'), false);
  await state.advance(500);
  state.handlers.onPush(battle('30001'));
  await setImmediate();

  const { latency } = state.events.find(({ type }) => type === 'battle');
  assert.deepEqual(latency.earlierLinkSignals.map(({ kind, mark }) => [kind, mark.at]), [
    ['invite', started + 1000], ['roster-hint', started + 1500],
  ]);
  assert.ok(latency.earlierLinkSignals.every(({ mark }) => mark.mono < latency.discovered.mono));
  assert.equal(state.calls.filter(({ action }) => action === 'roster').length, 1);
});

test('只从同房间名单提示提前查名单，核实本轮 PK 后才发布且不会重复', async t => {
  const timings = [];
  const state = await setup(t, { first: room(2, false), earlyRosterProbe: true, measureLatency: true,
    onTiming: record => timings.push(record) });
  const probes = () => state.calls.filter(({ action }) => action === 'roster_probe');
  await state.advance(1000);
  state.handlers.onPush(linkSignal(13));
  assert.equal(probes().length, 0);
  state.handlers.onSocket({ room: roomId, connected: true, generation: 1 });
  state.handlers.onPush(linkSignal(5));
  state.handlers.onPush(linkSignal(99));
  state.handlers.onPush(linkSignal(13, channelId, '10002'));
  assert.equal(probes().length, 0);
  state.setRoster(rosterWithBattle());
  state.handlers.onPush(linkSignal(13));
  state.handlers.onPush(linkSignal(13));
  state.handlers.onPush(linkSignal(66, '20002'));
  state.handlers.onPush(linkSignal(66, channelId, '10002'));
  await state.advance(999);
  assert.equal(probes().length, 0);
  assert.ok(!state.events.some(({ type }) => type === 'battle'));
  await state.advance(1);
  assert.equal(probes().length, 1);
  const event = state.events.find(({ type }) => type === 'battle');
  assert.equal(event.latency.source, 'early-roster-hint');
  assert.equal(event.latency.discovered.at, started + 1000);
  assert.equal(event.latency.rosterStarted.at, started + 2000);
  assert.equal(event.battleId, '30001');
  assert.deepEqual(event.participants.map(({ id }) => id), [hostId, '201']);
  assert.equal(timings.at(-1).reason, 'early-roster-hint');
  assert.equal(timings.at(-1).status, 'active');
  state.handlers.onPush(battle('30001'));
  await setImmediate();
  assert.equal(state.events.filter(({ type }) => type === 'battle').length, 1);
  assert.equal(state.calls.filter(({ action }) => action === 'roster').length, 0);
});

test('提前查询遇到普通连麦或无名单时等待原有确认，并限制重复查询', async t => {
  const timings = [];
  const state = await setup(t, { first: room(2, false), earlyRosterProbe: true, measureLatency: true,
    onTiming: record => timings.push(record) });
  state.handlers.onSocket({ room: roomId, connected: true, generation: 1 });
  await state.advance(1000);
  state.handlers.onPush(linkSignal(13));
  await state.advance(1000);
  assert.equal(timings.at(-1).status, 'no-current-pk');
  state.setRoster(roster());
  state.handlers.onPush(linkSignal(13, '20002'));
  assert.equal(state.calls.filter(({ action }) => action === 'roster_probe').length, 1);
  await state.advance(10_000);
  state.handlers.onPush(linkSignal(13));
  await state.advance(1000);
  assert.equal(timings.at(-1).status, 'inactive');
  assert.ok(!state.events.some(({ active }) => active));
  state.setRoster(roster(['201', '10002']));
  state.handlers.onPush(battle('30001'));
  await setImmediate();
  assert.equal(state.events.find(({ type }) => type === 'battle').latency.source, 'pk-push');
});

test('原有 PK 名单查询优先于进行中的提前查询，忽略旧结果', async t => {
  const timings = [];
  const state = await setup(t, { first: room(2, false), earlyRosterProbe: true, measureLatency: true,
    onTiming: record => timings.push(record) });
  state.handlers.onSocket({ room: roomId, connected: true, generation: 1 });
  await state.advance(1000);
  const early = Promise.withResolvers();
  state.setRoster(early.promise);
  state.handlers.onPush(linkSignal(13));
  await state.advance(1000);
  assert.equal(state.calls.filter(({ action }) => action === 'roster_probe').length, 1);
  state.setRoster(roster(['202', '10003']));
  state.handlers.onPush(battle('30001'));
  await setImmediate();
  const event = state.events.find(({ type }) => type === 'battle');
  assert.equal(event.latency.source, 'pk-push');
  assert.deepEqual(event.participants.map(({ id }) => id), [hostId, '202']);
  early.resolve(rosterWithBattle());
  await setImmediate();
  assert.equal(timings.at(-1).status, 'superseded');
  assert.equal(state.events.filter(({ type }) => type === 'battle').length, 1);
});

test('断线和原有 PK 推送会取消等待中的提前名单查询', async t => {
  const state = await setup(t, { first: room(2, false), earlyRosterProbe: true });
  const sentProbes = () => state.calls.filter(({ action }) => action === 'roster_probe').length;
  await state.advance(1000);
  state.handlers.onSocket({ room: roomId, connected: true, generation: 1 });
  state.handlers.onPush(linkSignal(13));
  await state.advance(500);
  state.handlers.onSocket({ room: roomId, connected: false, generation: 1 });
  state.handlers.onSocket({ room: roomId, connected: true, generation: 1 });
  await state.advance(500);
  assert.equal(sentProbes(), 0);

  state.handlers.onPush(linkSignal(13));
  await state.advance(500);
  state.handlers.onPush(battle('30001'));
  await state.advance(500);
  assert.equal(sentProbes(), 0);
  assert.equal(state.calls.filter(({ action }) => action === 'roster').length, 1);
  assert.equal(state.events.find(({ type }) => type === 'battle').battleId, '30001');
});

test('未确认的频道收到结束推送后取消等待中的提前名单查询', async t => {
  const state = await setup(t, { first: room(2, false), earlyRosterProbe: true });
  await state.advance(1000);
  state.handlers.onSocket({ room: roomId, connected: true, generation: 1 });
  state.setRoster(rosterWithBattle());
  state.handlers.onPush(linkSignal(13));
  await state.advance(500);
  state.handlers.onPush(linkSignal(66));
  await state.advance(500);

  assert.ok(!state.calls.some(({ action }) => action === 'roster_probe'));
  assert.ok(!state.events.some(({ active, type }) => active || type === 'battle'));
});

test('未确认的频道收到结束推送后忽略在途的提前名单响应', async t => {
  const timings = [];
  const state = await setup(t, { first: room(2, false), earlyRosterProbe: true, measureLatency: true,
    onTiming: record => timings.push(record) });
  await state.advance(1000);
  state.handlers.onSocket({ room: roomId, connected: true, generation: 1 });
  const request = Promise.withResolvers();
  state.setRoster(request.promise);
  state.handlers.onPush(linkSignal(13));
  await state.advance(1000);
  assert.equal(state.calls.filter(({ action }) => action === 'roster_probe').length, 1);
  state.handlers.onPush(linkSignal(66));
  request.resolve(rosterWithBattle());
  await setImmediate();

  assert.equal(timings.at(-1).status, 'superseded');
  assert.ok(!state.events.some(({ active, type }) => active || type === 'battle'));
});

test('确认下播不建立推送连接，一分钟复查发现开播才建立，暂停即取消', async t => {
  const state = await setup(t, { first: room(4, false) });
  assert.deepEqual(state.calls.map(call => call.action), ['configure', 'profile', 'stop']);
  await state.advance(59_999);
  assert.equal(state.calls.filter(call => call.action === 'profile').length, 1);
  state.setProfile(room(2, false));
  await state.advance(1);
  assert.equal(state.calls.filter(call => call.action === 'start').length, 1);
  state.setEnabled(false);
  await state.advance(1000);
  assert.equal(state.calls.at(-1).action, 'stop');
});

test('Cookie 热切换失败时恢复旧采集会话', async t => {
  const state = await setup(t, { first: room(2, false) });
  await assert.rejects(state.collector.replaceCookies([{ name: 'session', value: 'synthetic' }], () => {
    throw new Error('write failure');
  }), /write failure/);
  assert.deepEqual(state.calls.filter(call => call.action === 'configure').map(call => call.args.cookie),
    ['session=original', 'session=synthetic', 'session=original']);
});

test('切换 Cookie 保留抖音限流截止时间，到期自动复查', async t => {
  const state = await setup(t, { first: room(4), mockRefreshInterval: true });
  const profiles = () => state.calls.filter(call => call.action === 'profile').length;
  const limited = Object.assign(new Error('模拟限流'), { httpStatus: 429, retryAfterMs: 10_000 });
  state.setProfile(Promise.reject(limited));
  t.mock.timers.tick(60_000);
  await setImmediate();
  const blockedUntil = started + 70_000;
  assert.equal(profiles(), 2);
  assert.equal(state.collector.getQueryBlockedUntil(), blockedUntil);
  state.setProfile(room(2, false));
  const next = [{ name: 'session', value: 'replacement' }];
  await state.collector.replaceCookies(next, () => {});
  assert.equal(state.calls.at(-1).args.cookie, 'session=replacement');
  assert.equal(state.collector.getQueryBlockedUntil(), blockedUntil);
  t.mock.timers.tick(9_999);
  await setImmediate();
  assert.equal(profiles(), 2);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(profiles(), 3);
  assert.equal(state.collector.getQueryBlockedUntil(), undefined);
  assert.equal(state.events.findLast(event => event.type === 'profile').broadcasting, true);
});

test('空 Cookie 时等待配置，保存后开始直连采集，清除后停止请求', async t => {
  const state = await setup(t, { first: room(2, false), cookies: [] });
  assert.deepEqual(state.calls.map(call => call.action), ['configure']);
  await state.collector.replaceCookies(cookie, () => {});
  await setImmediate();
  assert.deepEqual(state.calls.map(call => call.action), ['configure', 'configure', 'profile', 'start']);
  await state.collector.replaceCookies([], () => {});
  await state.advance(60_000);
  assert.deepEqual(state.calls.map(call => call.action), ['configure', 'configure', 'profile', 'start', 'configure']);
});

test('连麦结束推送到达后，较早发出的名单响应不能恢复旧连麦', async t => {
  const state = await setup(t);
  const request = Promise.withResolvers();
  state.setRoster(request.promise);
  await state.advance(8001);
  assert.equal(state.calls.filter(call => call.action === 'roster').length, 2);
  const common = bytes(1, Buffer.concat([integer(3, liveRoomId), integer(4, Date.now())]));
  const payload = Buffer.concat([common, integer(3, channelId), bytes(66, integer(4, '10002'))]);
  state.handlers.onPush({ room: roomId, method: 'WebcastLinkMessage', payload: payload.toString('base64') });
  assert.equal(state.events.findLast(event => event.type === 'presence').active, false);
  request.resolve(roster(['201', '10002']));
  await setImmediate();
  assert.equal(state.events.findLast(event => event.type === 'presence').active, false);
});

test('新一轮连麦名单尚未返回时，先保留结算再按最新成员入库', async t => {
  const state = await setup(t);
  await state.advance(2500);
  const fresh = Promise.withResolvers();
  state.setRoster(fresh.promise);
  state.handlers.onPush(battle('30001'));
  state.handlers.onPush(battle('30001', true, '201', 0));
  state.handlers.onPush(battle('30001', true));
  state.handlers.onPush(battle('30001', true));
  assert.equal(state.events.some(event => ['battle', 'settlement'].includes(event.type)), false);
  fresh.resolve(roster(['201', '10002'], ['202', '10003']));
  await setImmediate();
  const rounds = state.events.filter(event => ['battle', 'settlement'].includes(event.type));
  assert.deepEqual(rounds.map(event => event.type), ['battle', 'settlement', 'settlement']);
  assert.deepEqual(rounds[1].participants.map(person => person.id), ['101', '201', '202']);
  assert.deepEqual(rounds.slice(1).flatMap(event => event.scores.map(person => [person.id, person.score])), [['201', 0], ['202', 83]]);
});

test('已确认离开旧频道时，查询新名单失败也不会保留旧连麦', async t => {
  const state = await setup(t);
  const next = room(2);
  next.data.data[0].linker_map = { 1: '20002' };
  state.setProfile(next);
  state.setRoster({ status_code: 31001 });
  await state.advance(45_000);
  assert.equal(state.events.findLast(event => event.type === 'presence').active, false);
  const newCall = state.calls.find(call => call.action === 'roster' && call.args.channelId === '20002');
  assert.ok(newCall);
  const oldCount = state.calls.filter(call => call.action === 'roster' && call.args.channelId === channelId).length;
  await state.advance(12_000);
  assert.equal(state.calls.filter(call => call.action === 'roster' && call.args.channelId === channelId).length, oldCount);
});

test('入口返回其他房主时拒绝其资料和连麦，换成同一 UID 的入口后恢复', async t => {
  const unrelated = room(2);
  unrelated.data.data[0].owner_user_id_str = '102';
  const state = await setup(t, { first: unrelated, roomEntry: { entryId: 'previous', ownerId: hostId } });
  assert.deepEqual(state.events, []);
  assert.deepEqual(state.entryStates.at(-1), { id: roomId, state: 'mismatch' });
  assert.deepEqual(state.calls.map(call => call.action), ['configure', 'profile', 'stop']);
  assert.equal(state.calls[1].args.entryId, 'previous');

  state.setProfile(Promise.reject(Object.assign(new Error('模拟旧入口网络失败'), { code: 'transport' })));
  await state.advance(60_000);
  assert.deepEqual(state.entryStates.at(-1), { id: roomId, state: 'mismatch' });

  const noOwner = room(4, false);
  delete noOwner.data.data[0].owner_user_id_str;
  state.setProfile(noOwner);
  await state.advance(10_000);
  assert.deepEqual(state.events, []);
  assert.deepEqual(state.entryStates.at(-1), { id: roomId, state: 'mismatch' });

  state.setEntry({ entryId: 'replacement', ownerId: hostId });
  state.setProfile(room(2));
  await state.advance(1);
  assert.deepEqual(state.entryStates.at(-1), { id: roomId, state: null });
  const profile = state.events.find(event => event.type === 'profile');
  assert.equal(profile.roomId, roomId);
  assert.equal(profile.entryId, 'replacement');
  assert.equal(profile.anchorId, hostId);
  const start = state.calls.find(call => call.action === 'start');
  assert.equal(start.args.entryId, 'replacement');
  assert.equal(start.args.anchorId, hostId);
  assert.equal(start.args.liveId, liveRoomId);
});

test('换入口后拒绝旧连接推送和在途房间详情', async t => {
  const state = await setup(t, { roomEntry: { entryId: 'previous', ownerId: hostId } });
  const generation = state.calls.find(call => call.action === 'start').args.generation;
  const oldRequest = Promise.withResolvers();
  state.setProfile(oldRequest.promise);
  t.mock.timers.tick(45_000);
  const oldReads = state.collector.refresh();
  assert.equal(oldReads.length, 1);

  state.setEntry({ entryId: 'replacement', ownerId: hostId });
  state.setProfile(room(2));
  await state.advance(1);
  const freshGeneration = state.calls.findLast(call => call.action === 'start').args.generation;
  assert.notEqual(freshGeneration, generation);
  const count = state.calls.length;
  state.handlers.onPush({ ...battle('30001'), generation });
  assert.equal(state.calls.length, count);
  const oldProfile = room(2);
  oldProfile.data.data[0].owner.nickname = '过时昵称';
  oldRequest.resolve(oldProfile);
  await Promise.all(oldReads);
  assert.equal(state.events.some(event => event.anchor === '过时昵称'), false);
});

test('无房主 UID 的下播响应只更新直播状态', async t => {
  const offline = room(4, false);
  delete offline.data.data[0].owner_user_id_str;
  const state = await setup(t, { first: offline, roomEntry: { entryId: roomId, ownerId: hostId } });
  const profile = state.events.find(event => event.type === 'profile');
  assert.equal(profile.broadcasting, false);
  assert.equal(profile.anchor, undefined);
  assert.equal(profile.anchorId, undefined);
  assert.deepEqual(state.entryStates.at(-1), { id: roomId, state: null });
  assert.equal(state.calls.some(call => call.action === 'start'), false);
});
