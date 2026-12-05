import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { chromium } from 'playwright';
import { observeDouyin } from '../src/douyin.mjs';

const roomId = '123456';
const liveRoomId = '12345';
const rosterUrl = 'https://live.douyin.com/webcast/linkmic/list/?room_id=12345&channel_id=555';
const messageUrl = 'https://live.douyin.com/webcast/im/fetch/';
// PushFrame field 8 wraps a WebcastResponse with one syntactically valid Message.
const messageFrame = Buffer.from([0x42, 7, 0x0a, 5, 0x0a, 1, 0x41, 0x12, 0]);

async function observe(t) {
  const pages = [];
  const events = [];
  const warnings = [];
  const requests = [];
  const playback = [];
  const resourceSessions = [];
  let failOpen = false;
  const browser = new EventEmitter();
  browser.close = async () => {};
  browser.newContext = async () => ({
    async newCDPSession() {
      const session = new EventEmitter();
      session.commands = [];
      session.send = async (method, params) => { session.commands.push({ method, params }); };
      resourceSessions.push(session);
      return session;
    },
    async newPage() {
      const page = new EventEmitter();
      let closed = false;
      page.close = async () => { closed = true; };
      page.isClosed = () => closed;
      page.evaluate = async (_fetch, endpoint) => {
        if (typeof endpoint === 'boolean') {
          playback.push(endpoint);
          return endpoint;
        }
        requests.push(endpoint);
        return true;
      };
      page.goto = async () => {
        if (failOpen) throw new Error('合成导航错误');
        return { ok: () => true };
      };
      pages.push(page);
      return page;
    }
  });
  t.mock.method(chromium, 'launch', async () => browser);
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const observer = await observeDouyin({
    roomIds: [roomId],
    ingest: event => events.push(event),
    logger: { info() {}, warn: (...args) => warnings.push(args) },
  });
  t.after(() => observer.close());

  const advance = async milliseconds => {
    t.mock.timers.tick(milliseconds);
    await Promise.all(observer.refresh());
  };
  const report = async (url, payload) => {
    const response = {
      ok: () => true,
      url: () => url,
      text: async () => JSON.stringify(payload),
      body: async () => payload,
    };
    await Promise.all(pages.at(-1).listeners('response').map(handle => handle(response)));
  };
  const reportStatus = (status, linkerMap = {}) => report(
    'https://live.douyin.com/webcast/room/web/enter/?web_rid=' + roomId,
    { data: { data: [{ id_str: liveRoomId, owner_user_id_str: '123', status, linker_map: linkerMap }] } },
  );
  return { advance, events, pages, playback, report, reportStatus, requests, resourceSessions, warnings,
    failNavigation: value => { failOpen = value; } };
}

test('采集页拦截图片、字体和静态播放器视频，保留直播流和数据接口', async t => {
  const { resourceSessions } = await observe(t);
  const [session] = resourceSessions;
  assert.equal(session.commands[0].method, 'Fetch.enable');
  assert.ok(session.commands[0].params.patterns.some(pattern => pattern.resourceType === 'Image'));
  assert.ok(session.commands[0].params.patterns.some(pattern => pattern.resourceType === 'Media' && pattern.urlPattern));

  const pause = (requestId, resourceType, url) => {
    session.emit('Fetch.requestPaused', { requestId, resourceType, request: { url } });
  };
  pause('static-video', 'Media', 'https://lf-douyin-pc-web.douyinstatic.com/obj/douyin-pc-web/intro.mp4?v=1');
  pause('native-live', 'Media', 'https://example.test/play.mp4?id=123');
  pause('stream-fetch', 'Fetch', 'https://example.test/live.flv?quality=low');
  pause('cover', 'Image', 'https://example.test/image');
  pause('font', 'Font', 'https://example.test/font.otf');
  pause('room-api', 'Fetch', 'https://live.douyin.com/webcast/room/web/enter/?video=movie.flv');
  assert.deepEqual(session.commands.slice(1).map(command => [command.method, command.params.requestId]), [
    ['Fetch.failRequest', 'static-video'],
    ['Fetch.continueRequest', 'native-live'],
    ['Fetch.continueRequest', 'stream-fetch'],
    ['Fetch.failRequest', 'cover'],
    ['Fetch.failRequest', 'font'],
    ['Fetch.continueRequest', 'room-api'],
  ]);
});

test('确认下播后关闭页面，按五分钟复查，确认开播后恢复在播检查', async t => {
  const { advance, events, pages, reportStatus, requests, warnings, failNavigation } = await observe(t);
  await reportStatus(4);
  assert.equal(events.find(event => event.type === 'profile')?.broadcasting, false);
  assert.equal(pages[0].isClosed(), true);
  await advance(299_999);
  assert.equal(pages.length, 1);

  failNavigation(true);
  await advance(1);
  assert.equal(pages.length, 2);
  assert.equal(pages[1].isClosed(), true);
  assert.equal(warnings.length, 1);
  await advance(299_999);
  assert.equal(pages.length, 2);

  failNavigation(false);
  await advance(1);
  assert.equal(pages.length, 3);
  await reportStatus(0);
  await advance(20_000);
  assert.equal(pages[2].isClosed(), true);
  assert.equal(pages.length, 3);
  assert.deepEqual(events.filter(event => event.type === 'profile').map(event => event.broadcasting), [false]);

  await advance(280_000);
  assert.equal(pages.length, 4);
  await reportStatus(2);
  assert.equal(events.findLast(event => event.type === 'profile')?.broadcasting, true);
  assert.equal(pages[3].isClosed(), false);

  const socket = new EventEmitter();
  socket.url = () => 'wss://live.douyin.com/webcast/im/push/';
  pages[3].emit('websocket', socket);
  for (let frame = 0; frame < 9; frame++) {
    socket.emit('framereceived', { payload: messageFrame });
    await advance(15_000);
  }
  assert.equal(pages.length, 4);
  assert.equal(pages[3].isClosed(), false);

  socket.emit('framereceived', { payload: messageFrame });
  socket.emit('close');
  await advance(8000);
  assert.equal(pages.length, 4);
  await advance(1);
  assert.equal(pages.length, 5);
  assert.equal(pages[3].isClosed(), true);

  await advance(59_999);
  assert.equal(pages.length, 5);
  await advance(1);
  assert.equal(pages.length, 6);
  assert.deepEqual(requests, []);
});

test('持续在播时首份同房名单尚未连麦，会在原页面补查并确认跨房主播', async t => {
  const { advance, events, pages, report, reportStatus, requests } = await observe(t);
  const host = (id, liveId, status = 2) => ({
    user: { id_str: id, own_room: { room_ids_str: [liveId] } },
    link_status: status,
    content: { linkmic_content: {} },
  });
  await reportStatus(2);
  const socket = new EventEmitter();
  socket.url = () => 'wss://live.douyin.com/webcast/im/push/';
  pages[0].emit('websocket', socket);
  await advance(30_000);
  socket.emit('framereceived', { payload: messageFrame });
  await report(rosterUrl.replace('room_id=12345', 'room_id=99999'), { status_code: 0, data: { user: [] } });
  await advance(5000);
  assert.deepEqual(requests, []);

  const owner = host('123', liveRoomId);
  await report(rosterUrl, { status_code: 0, data: { user: [owner, host('456', '99999', 1)] } });
  assert.equal(events.some(event => event.active), false);
  await advance(4999);
  assert.deepEqual(requests, []);
  await advance(1);
  assert.deepEqual(requests, [rosterUrl]);
  await report(rosterUrl, { status_code: 0, data: { user: [owner, host('456', '99999')] } });
  assert.deepEqual(events.findLast(event => event.type === 'presence').participants.map(person => person.id), ['123', '456']);
  assert.equal(pages.length, 1);
});

test('有效跨房名单到达后暂停视频，信号不足或连麦结束时恢复播放', async t => {
  const { advance, events, pages, playback, report, reportStatus, requests } = await observe(t);
  const roster = { status_code: 0, data: { user: [['123', liveRoomId], ['456', '99999']].map(([id, liveId]) => ({
    user: { id_str: id, own_room: { room_ids_str: [liveId] } },
    link_status: 2,
    content: { linkmic_content: {} },
  })) } };
  await reportStatus(2, { 1: '555' });
  await advance(5000);
  assert.deepEqual(playback, []);

  await report(rosterUrl, roster);
  await advance(5000);
  assert.deepEqual(playback, [true]);
  assert.deepEqual(requests, [rosterUrl]);
  await advance(15_000);
  assert.deepEqual(playback, [true, false]);

  await report(rosterUrl, roster);
  await advance(5000);
  assert.deepEqual(playback, [true, false, true]);
  await report(rosterUrl, { status_code: 0, data: { user: [] } });
  await advance(5000);
  assert.deepEqual(playback, [true, false, true, false]);
  assert.equal(events.findLast(event => event.type === 'presence')?.active, false);
  assert.equal(pages.length, 1);
});

test('空消息不维持在播页面，首份空名单的补查次数有限', async t => {
  const { advance, pages, report, reportStatus, requests } = await observe(t);
  await reportStatus(2, { 1: '555' });
  const emptyRoster = { status_code: 0, data: { user: [] } };
  await report(rosterUrl, emptyRoster);
  for (let tick = 1; tick < 12; tick++) {
    await report(messageUrl, Buffer.alloc(0));
    await advance(5000);
    if (tick <= 3) await report(rosterUrl, emptyRoster);
  }
  assert.deepEqual(requests, [rosterUrl, rosterUrl, rosterUrl]);
  assert.equal(pages.length, 1);
  await advance(5000);
  assert.equal(pages.length, 2);
});
