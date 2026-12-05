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
const roster = (...members) => ({ status_code: 0, data: { user: [[hostId, liveRoomId], ...members].map(([id, liveId]) => ({
  user: { id_str: id, own_room: { room_ids_str: [liveId] } }, link_status: 2, content: { linkmic_content: {} },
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

async function setup(t, { first = room(2), members = [['201', '10002']], cookies = cookie } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: started });
  const events = [];
  const calls = [];
  let handlers;
  let nextProfile = first;
  let nextRoster = roster(...members);
  let enabled = true;
  const collector = await observeDouyinDirect({
    roomIds: [roomId], isEnabled: () => enabled, ingest: event => events.push(event), logger: {}, cookies,
    startWorker: async input => {
      handlers = input;
      return {
        async call(action, args, options) {
          calls.push({ action, args });
          const data = action === 'profile' ? nextProfile : action === 'roster' ? await nextRoster : {};
          return options?.withMetadata ? { data } : data;
        },
        async close() {},
      };
    },
  });
  t.after(() => collector.close());
  await setImmediate();
  return { events, calls, handlers, collector, setProfile: next => { nextProfile = next; },
    setRoster: next => { nextRoster = next; }, setEnabled: next => { enabled = next; },
    async advance(ms) {
      t.mock.timers.tick(ms);
      await Promise.all(collector.refresh());
      await setImmediate();
    } };
}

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
  fresh.resolve(roster(['201', '10002'], ['202', '10003']));
  await setImmediate();
  const event = state.events.find(event => event.type === 'battle');
  assert.deepEqual(event.participants.map(person => person.id), ['101', '201', '202']);
  await state.advance(8001);
  assert.equal(state.calls.filter(call => call.action === 'roster').length, 3);
});

test('确认下播不建立推送连接，五分钟复查后开播才建立，暂停即取消', async t => {
  const state = await setup(t, { first: room(4, false) });
  assert.deepEqual(state.calls.map(call => call.action), ['configure', 'profile', 'stop']);
  await state.advance(299_999);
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
