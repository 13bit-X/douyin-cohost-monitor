import { timestampMs } from './douyin-snapshot.mjs';

const DOUYIN_ORIGIN = 'https://live.douyin.com';
const CHANNEL_HISTORY_MS = 10 * 60 * 1000;
const PENDING_MS = 60 * 1000;

export function parseDouyinCookies(header) {
  const value = header?.trim().replace(/^cookie:\s*/i, '');
  if (!value) return [];
  if (/[\r\n]/.test(header)) throw new Error('DOUYIN_COOKIE 必须是单行 Cookie 请求头');

  const cookies = [];
  const names = new Set();
  const cookiePair = /^([!#$%&'*+\-.^_`|~\dA-Za-z]+)=(.*)$/;
  const cookieValue = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/;
  for (const entry of value.split(';')) {
    const pair = entry.trim();
    if (!pair) continue;
    const [, name, raw] = cookiePair.exec(pair) ?? [];
    if (!name || names.has(name) || !cookieValue.test(raw.replace(/^"(.*)"$/, '$1'))) {
      throw new Error('DOUYIN_COOKIE 格式无效或包含重名 Cookie');
    }
    names.add(name);
    cookies.push({ name, value: raw, url: DOUYIN_ORIGIN });
  }
  return cookies;
}

export function createRoomObserver({ roomId, entryId, roomIdByLiveId, ingest, isEnabled, clock }) {
  let details;
  let active;
  let disposed = false;
  let lastPresenceAt = 0;
  const watchStartedAt = Date.now();
  const verified = new Map();
  const pending = new Map();
  let settlementSequence = 0;
  const pendingPresence = new Map();
  const watching = () => !disposed && isEnabled(roomId);

  function publish(event) {
    if (!watching()) return;
    const participants = event.participants?.map(({ id, name, roomId: publicId, liveRoomId, avatarUrl, joinedAt, linkStatus }) => ({
      id, name, roomId: id === details?.ownerId ? roomId : roomIdByLiveId.get(liveRoomId) ?? publicId,
      liveRoomId,
      ...(joinedAt == null ? {} : { joinedAt }),
      ...(linkStatus == null ? {} : { linkStatus }),
      avatarUrl: avatarUrl ?? (id === details?.ownerId ? details?.avatarUrl : undefined)
    }));
    const own = participants?.find(person => person.id === details?.ownerId);
    ingest({
      ...event, roomId, ...(entryId ? { entryId } : {}), anchor: details?.name || own?.name, anchorId: details?.ownerId,
      anchorAvatarUrl: details?.avatarUrl ?? own?.avatarUrl, participants
    });
  }

  function processRound(round, at, waitForRoster = false) {
    const hostSession = verified.get(round.channelId);
    const roundAt = timestampMs(round.at, at) ?? at;
    const matchesRoom = !round.sourceRoomId || round.sourceRoomId === details?.liveRoomId;
    if (!waitForRoster && matchesRoom && hostSession && (round.type === 'settlement' || active === round.channelId)) {
      const participants = hostSession.participants.map(person => {
        const profile = round.participants?.find(candidate => candidate.id === person.id);
        return profile ? {
          ...person, name: person.name || profile.name, avatarUrl: person.avatarUrl ?? profile.avatarUrl
        } : person;
      });
      publish({
        ...round, at: round.type === 'battle' ? Math.max(roundAt, lastPresenceAt) : roundAt,
        participants,
        ...(round.type === 'battle' && hostSession.latency && { latency: hostSession.latency }),
        ongoing: round.startedAt ? round.startedAt < watchStartedAt : hostSession.ongoing
      });
    } else {
      const key = [round.sourceRoomId, round.type, round.channelId, round.battleId,
        round.type === 'settlement' ? ++settlementSequence : ''].join(':');
      pending.set(key, { round, at });
      if (pending.size > 40) pending.delete(pending.keys().next().value);
    }
  }

  function presenceLatency(snapshot, evidence) {
    const measuredAt = (evidence.rosterFinished ?? evidence.discovered).at;
    const estimate = clock?.estimate(measuredAt);
    const sessionStartedAt = timestampMs(snapshot.startedAt, estimate?.at ?? measuredAt);
    if (!estimate) return { ...evidence, sessionStartedAt };
    const offsetMs = estimate.at - measuredAt;
    const uncertaintyMs = estimate.latestAt - estimate.at;
    const watchStartedUpstream = watchStartedAt + offsetMs;
    const ongoing = sessionStartedAt < watchStartedUpstream - uncertaintyMs ? true
      : sessionStartedAt > watchStartedUpstream + uncertaintyMs ? false : undefined;
    return { ...evidence, sessionStartedAt, ongoing, clock: { offsetMs, uncertaintyMs } };
  }

  function presence(snapshot, at, rosterTime = clock ? clock.estimate(at) : { at }, evidence) {
    if (at < lastPresenceAt) return;
    if (!snapshot.active) {
      if (active && snapshot.channelId && active !== snapshot.channelId) return;
      lastPresenceAt = at;
      active = undefined;
      publish({ type: 'presence', active: false, channelId: snapshot.channelId, at, rosterAt: rosterTime?.at ?? null });
      return true;
    }
    const participants = snapshot.participants;
    const own = participants.find(person => person.liveRoomId === details?.liveRoomId &&
      person.id === details?.ownerId);
    if (details?.offline || !own ||
        !participants.some(person => person.liveRoomId && person.liveRoomId !== own.liveRoomId)) return;
    const { channelId } = snapshot;
    const ongoing = snapshot.startedAt
      ? snapshot.startedAt < watchStartedAt
      : active === channelId ? verified.get(channelId).ongoing : lastPresenceAt === 0;
    const latency = evidence && presenceLatency(snapshot, evidence);
    lastPresenceAt = at;
    active = channelId;
    verified.set(channelId, { participants, ongoing, at, latency });

    const waiting = [...pending.entries()].filter(([, { round }]) =>
      round.channelId === channelId && (!round.sourceRoomId || round.sourceRoomId === details.liveRoomId));
    for (const [key, entry] of waiting) {
      pending.delete(key);
      if (entry.round.type === 'battle') processRound(entry.round, entry.at);
    }
    if (snapshot.battle) processRound(snapshot.battle, at);
    publish({
      type: 'presence', active: true, channelId, at, rosterAt: rosterTime?.at ?? null, participants, ongoing,
      rosterLatestAt: rosterTime?.latestAt,
      startedAt: snapshot.startedAt, finishedBattleId: snapshot.finishedBattleId,
      ...(latency && { latency }),
    });
    for (const [, entry] of waiting) {
      if (entry.round.type === 'settlement') processRound(entry.round, entry.at);
    }
    return true;
  }

  function setDetails(next, at) {
    if (!next) return;
    const switched = details && details.liveRoomId !== next.liveRoomId;
    if (switched) {
      presence({ active: false, channelId: active }, at);
      if (roomIdByLiveId.get(details.liveRoomId) === roomId) roomIdByLiveId.delete(details.liveRoomId);
      verified.clear();
      for (const [key, { round }] of pending) {
        if (round.sourceRoomId !== next.liveRoomId) pending.delete(key);
      }
    }
    details = next;
    publish({ type: 'profile', at, broadcasting: next.broadcasting });
    if (!next.offline && next.ownerId) roomIdByLiveId.set(next.liveRoomId, roomId);
    else if (roomIdByLiveId.get(next.liveRoomId) === roomId) roomIdByLiveId.delete(next.liveRoomId);
    if (next.offline || next.channelIds?.length === 0) {
      presence({ active: false, channelId: active }, at);
    }
    const delayed = pendingPresence.get(details.liveRoomId);
    if (delayed) {
      pendingPresence.delete(details.liveRoomId);
      if (delayed.ordinary.active || delayed.ordinary.channelId === active) {
        presence(delayed.ordinary, switched ? Math.max(delayed.at, at) : delayed.at, delayed.rosterTime, delayed.evidence);
      }
    }
  }

  function processLink(ordinary, at, evidence) {
    const estimate = clock ? clock.estimate(at) : { at };
    const adjustedAt = estimate?.at ?? at;
    const upstreamAt = timestampMs(ordinary.at, adjustedAt);
    const rosterTime = upstreamAt == null ? estimate ?? null : { at: upstreamAt };
    // Compare push and HTTP observation times in the same local clock used for presence ordering.
    const eventAt = upstreamAt == null ? at : at + upstreamAt - adjustedAt;
    if (ordinary.sourceRoomId === details?.liveRoomId) {
      if (ordinary.active || ordinary.channelId === active) return presence(ordinary, eventAt, rosterTime, evidence);
    } else {
      const last = pendingPresence.get(ordinary.sourceRoomId);
      if (!last || eventAt >= last.at) {
        pendingPresence.set(ordinary.sourceRoomId, { ordinary, at: eventAt, rosterTime, evidence });
        if (pendingPresence.size > 5) pendingPresence.delete(pendingPresence.keys().next().value);
      }
    }
  }

  function expire(now) {
    for (const [key, entry] of pending) if (now - entry.at > PENDING_MS) pending.delete(key);
    for (const [key, entry] of verified) {
      if (active !== key && now - entry.at > CHANNEL_HISTORY_MS) verified.delete(key);
    }
  }

  function dispose() {
    disposed = true;
    if (details && roomIdByLiveId.get(details.liveRoomId) === roomId) roomIdByLiveId.delete(details.liveRoomId);
  }

  return { dispose, expire, setDetails, presence, processLink, processRound, activeChannel: () => active };
}
