import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { decodeBattle, decodeFrame, decodeLinkMessage, decodeResponse, describeUnconfirmedLinkMessage } from '../src/protocol.mjs';

function varint(input) {
  let value = BigInt(input);
  const bytes = [];
  while (value >= 128n) {
    bytes.push(Number(value & 127n) | 128);
    value >>= 7n;
  }
  return Buffer.from([...bytes, Number(value)]);
}

function integer(field, value) {
  return Buffer.concat([varint(field * 8), varint(value)]);
}

function bytes(field, value) {
  const body = Buffer.from(value);
  return Buffer.concat([varint(field * 8 + 2), varint(body.length), body]);
}

function payload(...fields) {
  return Buffer.concat(fields);
}

const firstRoom = '7012345678901234567';
const secondRoom = '7012345678901234568';
const channel = '7112345678901234567';
const battleId = '7212345678901234567';
const startedAt = 1_750_000_000_000;
const common = bytes(1, payload(integer(3, firstRoom), integer(4, startedAt)));
const approvedAvatar = 'https://p3.douyinpic.com/avatar/host.png';

function settings(status) {
  return bytes(2, payload(
    integer(2, battleId), integer(3, startedAt), integer(4, 300), integer(6, channel), integer(40, status),
  ));
}

function message(method, data) {
  return bytes(1, payload(bytes(1, method), bytes(2, data)));
}

test('reads the compressed and uncompressed webcast message envelopes', () => {
  const data = payload(common, settings(1));
  const response = message('LinkMicBattleMethod', data);
  const compressed = payload(bytes(6, 'gzip'), bytes(7, 'pb'), bytes(8, gzipSync(response)));
  const uncompressed = payload(bytes(6, 'none'), bytes(7, 'pb'), bytes(8, response));
  const expected = [{ method: 'LinkMicBattleMethod', payload: data }];
  assert.deepEqual(decodeFrame(new Uint8Array(compressed)), expected);
  assert.deepEqual(decodeFrame(uncompressed), expected);
  assert.deepEqual(decodeResponse(response), expected);
  assert.deepEqual(decodeFrame(payload(bytes(7, 'hb'), bytes(8, response))), []);
  assert.deepEqual(decodeFrame(compressed.subarray(0, compressed.length - 1)), []);
  assert.deepEqual(decodeResponse(payload(bytes(1, Buffer.from([0xff])), response)), expected);
});

test('accepts an actual PK start and ignores duplicate status types and live scores', () => {
  const result = decodeBattle({
    method: 'WebcastLinkMicBattleMethod',
    payload: payload(common, settings(1)),
  });
  assert.deepEqual(result, {
    type: 'battle', channelId: channel, battleId, mode: 'PK',
    sourceRoomId: firstRoom, at: startedAt, startedAt, endsAt: startedAt + 300000,
  });
  assert.equal(decodeBattle({ method: 'LinkMicBattleMethod', payload: settings(2) }), null);
  assert.equal(decodeBattle({ method: 'LinkMicMethod', payload: integer(2, 202) }), null);
});

test('settlement preserves numeric zero, separates unavailable scores and retains team totals', () => {
  const user = (id, name, team, avatar) => payload(
    integer(1, id),
    bytes(2, payload(
      bytes(1, payload(integer(1, id), bytes(2, name), bytes(3, avatar))),
      integer(10, team),
    )),
  );
  const result = decodeBattle({
    method: 'LinkMicBattleFinishMethod',
    payload: payload(
      common, settings(2),
      bytes(12, user(11, '主播甲', 5, bytes(1, approvedAvatar))),
      bytes(12, user(22, '主播乙', 6, Buffer.from([0xff]))),
      bytes(4, payload(integer(1, 0), integer(2, 11), integer(19, '9100000000000000'))),
      bytes(4, payload(bytes(8, '22'), bytes(15, '未显示'))),
    ),
  });
  assert.equal(result.type, 'settlement');
  assert.deepEqual(result.scores, [
    { id: '11', name: '主播甲', avatarUrl: approvedAvatar, team: '5', score: 0, teamScore: '9100000000000000' },
    { id: '22', name: '主播乙', team: '6', score: null },
  ]);
});

function rosterMember(id, name, publicRoomId, mode = 2, ...userFields) {
  return payload(
    bytes(1, payload(integer(1, id), bytes(3, name), bytes(67, publicRoomId), ...userFields)),
    integer(4, 2),
    bytes(11, bytes(mode, integer(6, startedAt))),
  );
}

function roomEntry(roomId, anchorId, ...roster) {
  const users = roster.map((entry) => bytes(1, entry));
  return bytes(5, payload(integer(1, roomId), bytes(2, payload(integer(3, anchorId), ...users))));
}

function rosterMessage(...rooms) {
  return {
    method: 'WebcastLinkMessage',
    payload: payload(common, integer(3, channel), bytes(13, payload(...rooms))),
  };
}

test('requires proven linked anchors in separate live rooms', () => {
  const firstAnchor = rosterMember(11, '主播甲', '111');
  const secondAnchor = rosterMember(22, '主播乙', '222');
  const audience = rosterMember(33, '观众', '333', 3);
  const first = roomEntry(firstRoom, 11, firstAnchor, audience);
  const second = roomEntry(secondRoom, 22, secondAnchor);
  const update = decodeLinkMessage(rosterMessage(first, second));
  assert.deepEqual(update, {
    type: 'presence', channelId: channel, sourceRoomId: firstRoom, at: startedAt, active: true,
    participants: [
      { id: '11', liveRoomId: firstRoom, name: '主播甲', roomId: '111', linkStatus: 2, joinedAt: startedAt },
      { id: '22', liveRoomId: secondRoom, name: '主播乙', roomId: '222', linkStatus: 2, joinedAt: startedAt },
    ],
  });
  assert.equal(decodeLinkMessage(rosterMessage(first)), null);
  assert.equal(decodeLinkMessage(rosterMessage(first, roomEntry(secondRoom, 22))), null);
  assert.equal(decodeLinkMessage(rosterMessage(first, roomEntry(secondRoom, 33, audience))), null);
  assert.equal(decodeLinkMessage({ method: 'WebcastLinkMicMethod', payload: integer(2, 202) }), null);
});

test('does not produce a presence event from an invitation', () => {
  const invite = payload(common, integer(3, channel), bytes(5, integer(1, 123)));
  const finish = payload(common, integer(3, channel), bytes(66, integer(4, secondRoom)));
  assert.equal(decodeLinkMessage({ method: 'LinkMessage', payload: invite }), null);
  assert.deepEqual(decodeLinkMessage({ method: 'LinkMessage', payload: finish }), {
    type: 'presence', channelId: channel, sourceRoomId: firstRoom, at: startedAt,
    active: false, participants: [],
  });
});

test('describes unconfirmed signal branches without exposing their contents', () => {
  const signal = (...fields) => ({ method: 'LinkMessage', payload: payload(common, integer(3, channel), ...fields) });
  const partial = rosterMessage(roomEntry(firstRoom, 11, rosterMember(11, '主播甲', '111')));
  for (const [frame, kind] of [
    [signal(bytes(5, integer(1, 123))), 'invite'],
    [partial, 'roster-hint'],
    [signal(bytes(19, integer(1, 123))), 'unknown'],
  ]) {
    assert.equal(decodeLinkMessage(frame), null);
    assert.deepEqual(describeUnconfirmedLinkMessage(frame), { channelId: channel, sourceRoomId: firstRoom, kind });
  }
  assert.equal(describeUnconfirmedLinkMessage({ method: 'LinkMessage', payload: integer(3, channel) }), null);
});

test('decodes all nine broadcasters through the frame envelope and tolerates broken thumbnails', () => {
  const rooms = Array.from({ length: 9 }, (_, index) => {
    const roomId = (BigInt(firstRoom) + BigInt(index)).toString();
    const thumb = index === 1
      ? Buffer.from([0xff])
      : payload(bytes(1, 'https://p3.douyinpic.com.example.test/invalid.png'), bytes(1, approvedAvatar));
    const fallback = index === 1 ? bytes(10, bytes(1, approvedAvatar)) : Buffer.alloc(0);
    return roomEntry(roomId, index + 10, rosterMember(index + 10, '主播' + index,
      String(index + 100), 2, bytes(9, thumb), fallback));
  });
  const audience = roomEntry('7012345678901234999', 999,
    rosterMember(999, '观众', '999', 3, bytes(9, bytes(1, approvedAvatar))));
  const input = rosterMessage(...rooms, audience);
  const frame = payload(bytes(6, 'gzip'), bytes(7, 'pb'), bytes(8, gzipSync(message(input.method, input.payload))));
  const [decoded] = decodeFrame(frame);
  const update = decodeLinkMessage(decoded);
  assert.equal(update.participants.length, 9);
  assert.deepEqual(update.participants.map(({ id }) => id), ['10', '11', '12', '13', '14', '15', '16', '17', '18']);
  assert.ok(update.participants.every(({ name, avatarUrl }) => name && avatarUrl === approvedAvatar));
});
