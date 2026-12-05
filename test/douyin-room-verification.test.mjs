import assert from 'node:assert/strict';
import test from 'node:test';
import { observeDouyinDirect } from '../src/douyin-direct.mjs';
import { RoomVerificationError, verifyRoomPage } from '../src/douyin-room-verification.mjs';
import { parseRoomInput } from '../src/douyin-room.mjs';

const secUid = 'MS4wLjABAAAAsynthetic';
const profile = parseRoomInput('https://www.douyin.com/user/' + secUid + '?from_tab_name=main');
const roomId = 'Test.Anchor';
const avatarUrl = 'https://p3.douyinpic.com/avatar/test.png';
const cookies = [{ name: 'session', value: 'synthetic' }];
const html = body => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });

test('主页链接通过文档内嵌资料核实主播，且不发送直播间 Cookie', async () => {
  const unrelated = JSON.stringify([0, 0, 0, { user: { user: { secUid: secUid + 'different' } } }]);
  const record = '[0,0,0,{"user":{"user":{"secUid":"' + secUid + '","uid":1234567890123456789,' +
    '"uniqueId":"0","shortId":"' + roomId + '","nickname":"合成主播","avatarUrl":"' + avatarUrl + '","liveStatus":0}}}]';
  const data = `1:${unrelated}\n2:non-JSON ${secUid}\n3:${record}\n`;
  const result = await verifyRoomPage(profile, { cookies, async fetchImpl(url, options) {
    assert.equal(url, profile.profileUrl);
    assert.equal(options.headers.cookie, undefined);
    assert.equal(options.redirect, 'manual');
    return html(`<script nonce="test">self.__pace_f.push(${JSON.stringify([1, data])});</script>`);
  } });
  assert.deepEqual(result, { roomId, ownerId: '1234567890123456789', anchor: '合成主播', avatarUrl, broadcasting: false });
});

test('从直播间文档核实抖音号，并保留验证码页面的等待观测行为', async () => {
  const host = `{&quot;id_str&quot;:&quot;101&quot;,&quot;nickname&quot;:&quot;合成 &amp; 测试&quot;,&quot;avatar&quot;:&quot;${avatarUrl}&quot;}`;
  const result = await verifyRoomPage({ roomId }, { cookies, async fetchImpl(url, options) {
    assert.equal(url, 'https://live.douyin.com/' + roomId);
    assert.equal(options.headers.cookie, 'session=synthetic');
    assert.equal(options.redirect, 'manual');
    return html(`<script data-anchor-info="${host}"></script>`);
  } });
  assert.deepEqual(result, { roomId, ownerId: '101', anchor: '合成 & 测试', avatarUrl });
  assert.deepEqual(await verifyRoomPage({ roomId }, {
    fetchImpl: async () => html('<title>抖音验证码</title>'),
  }), { roomId, pending: true });
});

test('未识别到主播资料或遇到重定向时提供对应的添加指引', async () => {
  await assert.rejects(verifyRoomPage(profile, {
    fetchImpl: async () => html('<title>抖音</title>'),
  }), { constructor: RoomVerificationError, message: /抖音号或直播间链接/ });
  await assert.rejects(verifyRoomPage({ roomId }, {
    fetchImpl: async () => Response.redirect('https://example.invalid/'),
  }), { constructor: RoomVerificationError, message: /Cookie 设置/ });
});

test('先查房间详情并清理临时会话，资料缺失时才请求网页', async t => {
  const calls = [];
  let roomDetails = { status_code: 0, data: { data: [{
    id_str: '102', status: 2, owner: { id_str: '101', nickname: '合成主播', avatar_thumb: avatarUrl },
  }] } };
  const collector = await observeDouyinDirect({ roomIds: [], cookies, ingest() {},
    async startWorker() {
      return {
        async call(action, args) {
          calls.push([action, args]);
          if (action === 'profile') return roomDetails;
        },
        async close() {},
      };
    },
    async fetchImpl() {
      assert.equal(roomDetails, null);
      calls.push(['fetch']);
      return html('<title>验证码</title>');
    },
  });
  t.after(() => collector.close());
  assert.deepEqual(await collector.resolveRoom({ roomId }), {
    roomId, ownerId: '101', anchor: '合成主播', avatarUrl, broadcasting: true,
  });
  assert.deepEqual(calls, [['configure', { cookie: 'session=synthetic' }], ['profile', { room: roomId }],
    ['stop', { room: roomId }]]);
  roomDetails = null;
  assert.deepEqual(await collector.resolveRoom({ roomId }), { roomId, pending: true });
  assert.deepEqual(calls.slice(-3), [['profile', { room: roomId }], ['stop', { room: roomId }], ['fetch']]);
});
