import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDouyinJson, readHostRoster, readRoomDetails } from '../src/douyin-snapshot.mjs';

test('recognizes an ended room even when Douyin omits the owner', () => {
  const response = { status_code: 0, data: { data: [{ id_str: '123456', status: 4 }] } };
  assert.equal(readRoomDetails(response)?.offline, true);
  assert.equal(readRoomDetails({ ...response, status_code: 1 }), null);
  response.data.data[0].status = 2;
  assert.equal(readRoomDetails(response), null);
  response.data.data[0].owner_user_id_str = '234567';
  assert.equal(readRoomDetails(response)?.broadcasting, true);
});
import { readAvatar } from '../src/douyin-avatar.mjs';

const at = Date.UTC(2026, 11, 5, 12);
const channelId = '7832345678901234001';
const liveRoomId = '7832345678901234011';
const otherLiveId = '7832345678901234021';
const anchorId = '7832345678901234101';
const room = { liveRoomId, ownerId: anchorId };
const query = { liveRoomId, channelId };

function host(id, roomId, joinOffset, content = {}) {
  return {
    link_status: 2,
    user: { id_str: id, nickname: '样例主播', own_room: { room_ids_str: [roomId] } },
    content: {
      linkmic_content: { join_channel_time: (at - joinOffset) / 1000 },
      ...content
    }
  };
}

test('keeps large numeric IDs exact when decoding real-browser response text', () => {
  const payload = parseDouyinJson('{"data":{"data":[{"id":' + liveRoomId +
    ',"owner":{"id":' + anchorId + '},"status":3,"linker_map":{"7":' + channelId + '}}]}}');
  assert.deepEqual(readRoomDetails(payload), {
    liveRoomId, ownerId: anchorId, name: undefined, offline: true, broadcasting: false, channelIds: [channelId]
  });
});

test('uses the guest-visible owner ID when the primary owner ID is empty', () => {
  const result = readRoomDetails({ data: { data: [{
    id_str: liveRoomId, owner_user_id_str: '', owner: { id_str: anchorId }, status: 2
  }] } });
  assert.equal(result.ownerId, anchorId);
});

test('requires the monitored host and a connected host in a different live room', () => {
  const owner = host(anchorId, liveRoomId, 17000);
  const peer = host('7832345678901234102', otherLiveId, 7000);
  peer.user.web_rid = '123456789012';
  const sameRoom = host('7832345678901234103', liveRoomId, 3000);
  const preparing = { ...host('7832345678901234104', otherLiveId, 3000), link_status: 1 };
  const result = readHostRoster({ data: { user: [sameRoom, preparing, peer, owner] } }, room, query, at);
  assert.equal(result.active, true);
  assert.equal(result.startedAt, at - 7000);
  assert.deepEqual(result.participants.map(item => item.id), [anchorId, peer.user.id_str]);
  assert.equal(result.participants[1].roomId, peer.user.web_rid);
});

test('keeps the monitored broadcaster and all eight peers, with their avatars', () => {
  const users = Array.from({ length: 9 }, (_, index) => {
    const userId = index === 0 ? anchorId : String(BigInt(anchorId) + BigInt(index));
    const roomId = index === 0 ? liveRoomId : String(BigInt(otherLiveId) + BigInt(index));
    const entry = host(userId, roomId, 3000);
    entry.user.avatar_thumb = { url_list: ['https://p3.douyinpic.com/example/' + index + '.webp'] };
    return entry;
  });
  const result = readHostRoster({ data: { user: users } }, room, query, at);
  assert.equal(result.participants.length, 9);
  assert.equal(new Set(result.participants.map(person => person.liveRoomId)).size, 9);
  assert.deepEqual(result.participants.map(person => person.avatarUrl),
    users.map(entry => entry.user.avatar_thumb.url_list[0]));
});

test('only uses HTTPS avatars hosted on approved Douyin domains', () => {
  const url = 'https://p3.douyinpic.com/example/a.webp';
  assert.equal(readAvatar({
    url_list: ['http://p3.douyinpic.com/example/a.webp', 'https://douyinpic.com.example.org/a.webp', url]
  }), url);
  assert.equal(readAvatar('https://127.0.0.1/avatar', 'data:image/png;base64,x'), undefined);
});

test('excludes an audience interaction even when guest has their own room ID', () => {
  const owner = host(anchorId, liveRoomId, 7500);
  const audience = host('7832345678901234102', otherLiveId, 2500, { linkmic_audience_content: {} });
  assert.equal(readHostRoster({ data: { user: [owner, audience] } }, room, query, at), null);
});

test('distinguishes a verified empty roster from unavailable and mismatched responses', () => {
  assert.deepEqual(readHostRoster({ data: { user: [] } }, room, query, at), { active: false, channelId });
  assert.equal(readHostRoster({ status_code: 1, data: { user: [] } }, room, query, at), null);
  assert.equal(readHostRoster({ data: {} }, room, query, at), null);
  assert.equal(readHostRoster({ data: { user: [] } }, room, { ...query, liveRoomId: otherLiveId }, at), null);
});

test('initializes a live PK round without treating its provisional scores as settlement', () => {
  const user = [host(anchorId, liveRoomId, 17000), host('7832345678901234102', otherLiveId, 7000)];
  const battle_settings = { channel_id: channelId, battle_id: '7832345678901234201', start_time_ms: at - 5000, duration: 300, finished: 0 };
  const battle_stats = { battle_settings, battle_scores: [{ score: 123 }] };
  const result = readHostRoster({ data: { user, battle_stats } }, room, query, at);
  assert.equal(result.battle.mode, 'PK');
  assert.equal(result.battle.startedAt, at - 5000);
  assert.equal(result.battle.endsAt, at + 295000);
  assert.equal(result.battle.scores, undefined);
  const expired = readHostRoster({ data: { user, battle_stats } }, room, query, at + 310000);
  assert.equal(expired.battle, undefined);
  assert.equal(expired.finishedBattleId, battle_settings.battle_id);
});
