import { gunzipSync } from 'node:zlib';
import { readAvatar } from './douyin-avatar.mjs';

const MAX_FRAME_SIZE = 16 * 1024 * 1024;
const MAX_FIELD_KEY = 0xffff_ffffn;
const MAX_INT32 = 0x7fff_ffffn;
const MIN_TIMESTAMP = 946_684_800_000;

function asBuffer(value) {
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  return null;
}

function readFields(buffer) {
  const fields = new Map();
  let offset = 0;

  function readVarint() {
    let value = 0n;
    for (let index = 0; index < 10 && offset < buffer.length; index += 1) {
      const byte = buffer[offset++];
      if (index === 9 && byte > 1) break;
      value |= BigInt(byte & 0x7f) << BigInt(index * 7);
      if (byte < 0x80) return value;
    }
    throw new Error('Invalid protobuf varint');
  }

  function readBytes(size) {
    if (size > buffer.length - offset) throw new Error('Truncated protobuf field');
    const value = buffer.subarray(offset, offset + size);
    offset += size;
    return value;
  }

  const readValue = {
    0: readVarint,
    1: () => readBytes(8),
    2: () => readBytes(Number(readVarint())),
    5: () => readBytes(4),
  };

  while (offset < buffer.length) {
    const key = readVarint();
    if (key < 8n || key > MAX_FIELD_KEY) throw new Error('Invalid protobuf field number');
    const field = Number(key >> 3n);
    const wireType = Number(key & 7n);
    const read = readValue[wireType];
    if (!read) throw new Error('Unsupported protobuf wire type');

    const value = read();
    const values = fields.get(field) ?? [];
    values.push({ wireType, value });
    fields.set(field, values);
  }
  return fields;
}

function lastField(fields, field, wireType) {
  return fields?.get(field)?.findLast((entry) => entry.wireType === wireType)?.value;
}

function submessages(fields, field) {
  return (fields?.get(field) ?? [])
    .filter((entry) => entry.wireType === 2)
    .map((entry) => readFields(entry.value));
}

function uint(fields, field) {
  return lastField(fields, field, 0);
}

function str(fields, field) {
  return lastField(fields, field, 2)?.toString('utf8') || undefined;
}

function message(fields, field) {
  const bytes = lastField(fields, field, 2);
  return bytes && readFields(bytes);
}

function avatarImage(user, field) {
  try {
    const urls = message(user, field)?.get(1);
    if (!urls) return undefined;
    return {
      url_list: urls
        .filter((entry) => entry.wireType === 2)
        .map((entry) => entry.value.toString('utf8')),
    };
  } catch {
    // A broken optional thumbnail must not discard the participant.
    return undefined;
  }
}

function id(fields, numericField, stringField) {
  const value = str(fields, stringField);
  if (value && /^[1-9][0-9]*$/.test(value)) return value;
  const numeric = uint(fields, numericField);
  return numeric ? numeric.toString() : undefined;
}

function epochTime(value) {
  if (value === undefined) return undefined;
  const number = Number(value);
  const ms = number < 100_000_000_000 ? number * 1000 : number;
  return ms >= MIN_TIMESTAMP && ms <= 8_640_000_000_000_000 ? ms : undefined;
}

function scoreNumber(value) {
  if (value === undefined) return null;
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
}

export function decodeResponse(input) {
  const buffer = asBuffer(input);
  if (!buffer?.length || buffer.length > MAX_FRAME_SIZE) return [];

  let entries;
  try {
    entries = readFields(buffer).get(1) ?? [];
  } catch {
    return [];
  }

  const messages = [];
  for (const entry of entries) {
    if (entry.wireType !== 2) continue;
    try {
      const fields = readFields(entry.value);
      const method = str(fields, 1);
      const payload = lastField(fields, 2, 2);
      if (method && /^[A-Za-z][A-Za-z0-9_]{0,127}$/.test(method) && payload) {
        messages.push({ method, payload });
      }
    } catch {
      // An invalid Message can be skipped while retaining other entries in the batch.
    }
  }
  return messages;
}

export function decodeFrame(input) {
  const buffer = asBuffer(input);
  if (!buffer?.length || buffer.length > MAX_FRAME_SIZE) return [];

  try {
    const frame = readFields(buffer);
    const encoding = str(frame, 6);
    const kind = str(frame, 7);
    const data = lastField(frame, 8, 2);
    if (!data?.length || kind === 'ack' || kind === 'hb') return [];
    if (encoding === 'gzip' || (data[0] === 0x1f && data[1] === 0x8b)) {
      return decodeResponse(gunzipSync(data, { maxOutputLength: MAX_FRAME_SIZE }));
    }
    return !encoding || encoding === 'none' ? decodeResponse(data) : [];
  } catch {
    return [];
  }
}

function roomMeta(fields) {
  const common = message(fields, 1);
  const sourceRoomId = id(common, 3, 27);
  const at = epochTime(uint(common, 4));
  return {
    ...(sourceRoomId ? { sourceRoomId } : {}),
    ...(at === undefined ? {} : { at }),
  };
}

function battleParticipants(fields, field) {
  const participants = new Map();
  for (const entry of submessages(fields, field)) {
    const info = message(entry, 2);
    const user = message(info, 1);
    const userId = id(user, 1, 5) ?? id(entry, 1);
    if (!userId) continue;
    const name = str(user, 2);
    const avatarUrl = readAvatar(avatarImage(user, 3));
    const team = id(info, 10);
    participants.set(userId, {
      id: userId,
      ...(name ? { name } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
      ...(team ? { team } : {}),
    });
  }
  return participants;
}

function settlementScores(fields, participants) {
  const scores = [];
  for (const entry of submessages(fields, 4)) {
    const userId = id(entry, 2, 8);
    if (!userId) continue;
    const value = uint(entry, 1);
    const score = value !== undefined && value <= MAX_INT32 ? scoreNumber(value) : null;
    const teamScore = scoreNumber(uint(entry, 19));
    const info = participants.get(userId) ?? { id: userId };
    participants.set(userId, info);
    scores.push({ ...info, score, ...(teamScore === null ? {} : { teamScore }) });
  }
  return scores;
}

export function decodeBattle({ method: name, payload } = {}) {
  const method = typeof name === 'string' ? name.replace(/^Webcast/, '') : undefined;
  const isSettlement = method === 'LinkMicBattleFinishMethod';
  if (!isSettlement && method !== 'LinkMicBattleMethod') return null;
  const buffer = asBuffer(payload);
  if (!buffer?.length || buffer.length > MAX_FRAME_SIZE) return null;

  try {
    const fields = readFields(buffer);
    const settings = message(fields, 2);
    const battleId = id(settings, 2);
    const channelId = id(settings, 6);
    if (!channelId || !battleId || (!isSettlement && uint(settings, 40) !== 1n)) {
      return null;
    }

    const startedAt = epochTime(uint(settings, 3));
    const duration = Number(uint(settings, 4));
    const endsAt = startedAt && duration > 0 ? startedAt + duration * 1000 : undefined;
    const participants = battleParticipants(fields, isSettlement ? 12 : 6);
    const scores = isSettlement ? settlementScores(fields, participants) : undefined;
    return {
      type: isSettlement ? 'settlement' : 'battle',
      channelId,
      battleId,
      mode: 'PK',
      ...roomMeta(fields),
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(!isSettlement && Number.isSafeInteger(endsAt) ? { endsAt } : {}),
      ...(participants.size ? { participants: [...participants.values()] } : {}),
      ...(scores ? { scores } : {}),
    };
  } catch {
    return null;
  }
}

// Each branch lists the actual linked-user field and its per-room content map.
const roomRosterBranches = new Map([
  [9, { users: 1, rooms: 8 }],
  [10, { users: 2, rooms: 6 }],
  [13, { users: 1, rooms: 5 }],
  [40, { users: 4, rooms: 6 }],
  [46, { users: 6, rooms: 3 }],
]);

function roomAnchors(branch, { users, rooms }) {
  const commonRoster = submessages(branch, users);
  const anchors = [];
  for (const item of submessages(branch, rooms)) {
    const liveRoomId = id(item, 1);
    const room = message(item, 2);
    const anchorId = id(room, 3);
    if (!liveRoomId || !anchorId) continue;

    const linked = [...submessages(room, 1), ...commonRoster].find((entry) =>
      id(message(entry, 1), 1, 1028) === anchorId);
    if (!linked || message(message(linked, 11), 3)) continue;
    const user = message(linked, 1);
    const name = str(user, 3);
    const avatarUrl = readAvatar(avatarImage(user, 9), avatarImage(user, 10), avatarImage(user, 11));
    const roomId = id(user, undefined, 67);
    const linkStatus = uint(linked, 4);
    const joinedAt = epochTime(uint(message(message(linked, 11), 2), 6));
    anchors.push({
      id: anchorId,
      liveRoomId,
      ...(name ? { name } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
      ...(roomId ? { roomId } : {}),
      ...(linkStatus === undefined ? {} : { linkStatus: Number(linkStatus) }),
      ...(joinedAt === undefined ? {} : { joinedAt }),
    });
  }
  return anchors;
}

export function decodeLinkMessage({ method, payload } = {}) {
  if (method !== 'WebcastLinkMessage' && method !== 'LinkMessage') return null;
  const buffer = asBuffer(payload);
  if (!buffer?.length || buffer.length > MAX_FRAME_SIZE) return null;

  try {
    const fields = readFields(buffer);
    const channelId = id(fields, 3);
    const meta = roomMeta(fields);
    if (!channelId || !meta.sourceRoomId) return null;
    const details = { type: 'presence', channelId, ...meta };

    // Apply closure only to a previously confirmed cross-room channel.
    if (message(fields, 66)) return { ...details, active: false, participants: [] };

    for (const [branchField, roster] of roomRosterBranches) {
      const branch = message(fields, branchField);
      if (!branch) continue;
      const participants = roomAnchors(branch, roster);
      if (!participants.some((entry) => entry.liveRoomId === meta.sourceRoomId)) continue;
      if (new Set(participants.map((entry) => entry.liveRoomId)).size < 2) continue;
      if (new Set(participants.map((entry) => entry.id)).size < 2) continue;
      const startedAt = epochTime(uint(message(fields, 201), 6));
      return {
        ...details,
        active: true,
        participants,
        ...(startedAt === undefined ? {} : { startedAt }),
      };
    }
    return null;
  } catch {
    return null;
  }
}

// Describe a frame rejected by decodeLinkMessage for timing only.
export function describeUnconfirmedLinkMessage({ method, payload }) {
  if (method !== 'WebcastLinkMessage' && method !== 'LinkMessage') return null;
  const buffer = asBuffer(payload);
  if (!buffer?.length || buffer.length > MAX_FRAME_SIZE) return null;

  try {
    const fields = readFields(buffer);
    const channelId = id(fields, 3);
    const { sourceRoomId } = roomMeta(fields);
    if (!channelId || !sourceRoomId) return null;
    const kind = message(fields, 5) ? 'invite'
      : [...roomRosterBranches.keys()].some(field => message(fields, field)) ? 'roster-hint' : 'unknown';
    return { channelId, sourceRoomId, kind };
  } catch {
    return null;
  }
}
