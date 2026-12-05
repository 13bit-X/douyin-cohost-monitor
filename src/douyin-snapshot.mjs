import { readAvatar } from './douyin-avatar.mjs';
import { isRoomId } from './douyin-room.mjs';

// JSON.parse source text preserves Douyin's 64-bit numeric IDs exactly.
export function parseDouyinJson(text) {
  return JSON.parse(text, (_key, value, context) =>
    typeof value === 'number' && /^\d{16,}$/.test(context?.source ?? '') ? context.source : value
  );
}

export function douyinId(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return undefined;
  const string = String(value ?? '');
  return /^[1-9]\d{0,24}$/.test(string) ? string : undefined;
}

export function timestampMs(value, at = Date.now()) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 1_000_000_000) return undefined;
  const milliseconds = number < 10_000_000_000 ? number * 1000 : number;
  return milliseconds >= 1_000_000_000_000 && milliseconds <= at + 3000
    ? milliseconds : undefined;
}

export function readRoomDetails(payload) {
  const body = payload?.data;
  const room = body?.data?.[0];
  const liveRoomId = douyinId(room?.id_str) ?? douyinId(room?.id) ?? douyinId(body?.enter_room_id);
  const ownerId = douyinId(room?.owner_user_id_str) ?? douyinId(room?.owner?.id_str) ??
    douyinId(room?.owner_user_id) ?? douyinId(room?.owner?.id);
  const status = Number(room?.status);
  const offline = status === 3 || status === 4;
  if (!room || !liveRoomId || (!ownerId && !offline) || Number(payload.status_code ?? 0) !== 0) return null;
  const channelMap = room.linker_map;
  const avatarUrl = readAvatar(room.owner?.avatar_thumb, room.owner?.avatar_medium, room.owner?.avatar_large);
  return {
    liveRoomId,
    ownerId,
    name: room.owner?.nickname,
    ...(avatarUrl ? { avatarUrl } : {}),
    offline,
    broadcasting: status === 2 ? true : offline ? false : undefined,
    channelIds: channelMap && typeof channelMap === 'object'
      ? Object.values(channelMap).map(douyinId).filter(Boolean) : null
  };
}

function readHost(entry, room, at) {
  const user = entry?.user;
  const cohost = entry?.content?.linkmic_content;
  const id = douyinId(user?.id_str) ?? douyinId(user?.id);
  if (!id || entry?.link_status !== 2 || !cohost ||
      entry.content.linkmic_audience_content || entry.content.audience_linkmic_content) return null;
  const ownerRooms = [
    ...(user.own_room?.room_ids_str ?? []),
    ...(user.own_room?.room_ids ?? [])
  ].map(douyinId).filter(Boolean);
  const owner = id === room.ownerId;
  const liveRoomId = owner ? room.liveRoomId : ownerRooms.find(value => value !== room.liveRoomId);
  if (!liveRoomId || (!owner && ownerRooms.includes(room.liveRoomId))) return null;
  const avatarUrl = readAvatar(user.avatar_thumb, user.avatar_medium, user.avatar_large,
    owner ? room.avatarUrl : undefined);
  const publicId = douyinId(user.web_rid) ?? user.web_rid;
  const roomId = publicId !== '0' && isRoomId(publicId) ? publicId : undefined;
  return {
    id, name: user.nickname, liveRoomId, joinedAt: timestampMs(cohost.join_channel_time, at),
    ...(roomId ? { roomId } : {}),
    ...(avatarUrl ? { avatarUrl } : {})
  };
}

export function readHostRoster(payload, room, query, at = Date.now()) {
  const data = payload?.data;
  const channelId = douyinId(query.channelId);
  if (!room || !channelId || douyinId(query.liveRoomId) !== room.liveRoomId ||
      Number(payload?.status_code ?? 0) !== 0 || !Array.isArray(data?.user)) return null;

  const hosts = data.user.map(entry => readHost(entry, room, at)).filter(Boolean);
  const owner = hosts.find(host => host.id === room.ownerId);
  const peers = hosts.filter(host => host.id !== room.ownerId);
  if (!owner || !peers.length) {
    return data.user.length === 0 || (owner && data.user.length === 1)
      ? { active: false, channelId } : null;
  }
  const peerJoinTimes = peers.map(host => host.joinedAt).filter(Boolean);
  const startedAt = owner.joinedAt && peerJoinTimes.length
    ? Math.max(owner.joinedAt, Math.min(...peerJoinTimes)) : undefined;
  const battle = data.battle_stats;
  const settings = battle?.battle_settings;
  const battleId = douyinId(settings?.battle_id ?? battle?.battle_id);
  const battleChannel = douyinId(settings?.channel_id ?? battle?.channel_id);
  const battleStartedAt = timestampMs(settings?.start_time_ms, at);
  const duration = Number(settings?.duration);
  const end = battleStartedAt && duration > 0 ? battleStartedAt + duration * 1000 : undefined;
  const battleEndsAt = Number.isSafeInteger(end) ? end : undefined;
  const hasActiveBattle = battleId && battleChannel === channelId && Number(settings?.finished) === 0 &&
    battleStartedAt && (!battleEndsAt || at <= battleEndsAt + 3000);
  const finishedBattle = battleId && battleChannel === channelId &&
    (Number(settings?.finished) === 1 || (battleEndsAt && at > battleEndsAt + 3000));
  return {
    active: true,
    channelId,
    participants: [owner, ...peers],
    startedAt,
    battle: hasActiveBattle
      ? { type: 'battle', channelId, battleId, mode: 'PK', startedAt: battleStartedAt, endsAt: battleEndsAt }
      : undefined,
    ...(finishedBattle ? { finishedBattleId: battleId } : {}),
  };
}
