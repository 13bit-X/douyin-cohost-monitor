import { chromium } from 'playwright';
import { readAvatar } from './douyin-avatar.mjs';
import { isRoomId, roomUrl } from './douyin-room.mjs';
import { decodeBattle, decodeFrame, decodeLinkMessage, decodeResponse } from './protocol.mjs';
import { douyinId, parseDouyinJson, readHostRoster, readRoomDetails, timestampMs } from './douyin-snapshot.mjs';

const DOUYIN_ORIGIN = 'https://live.douyin.com';
const ROOM_DETAILS = '/webcast/room/web/enter/';
const USER_PROFILE = '/aweme/v1/web/user/profile/other/';
const HOST_ROSTER = '/webcast/linkmic/list/';
const MESSAGE_FETCH = '/webcast/im/fetch/';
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

function firstParty(url) {
  return (url.protocol === 'https:' || url.protocol === 'wss:') &&
    (url.hostname === 'douyin.com' || url.hostname.endsWith('.douyin.com'));
}

async function resolveProfile(page, { profileUrl, secUid }) {
  const profileResponse = page.waitForResponse(async response => {
    const url = new URL(response.url());
    if (!firstParty(url) || url.pathname !== USER_PROFILE || !response.ok()) return false;
    try {
      return parseDouyinJson(await response.text()).user?.sec_uid === secUid;
    } catch {
      return false;
    }
  }, { timeout: 8000 }).then(async response => {
    const { user } = parseDouyinJson(await response.text());
    return {
      uid: user.uid, nickname: user.nickname, uniqueId: user.unique_id, shortId: user.short_id,
      avatar: readAvatar(user.avatar_thumb, user.avatar_medium, user.avatar_larger),
      liveStatus: user.live_status,
    };
  }).catch(() => null);
  const response = await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 10_000 });
  if (!response?.ok() || page.url() !== profileUrl) return null;
  const rendered = await page.evaluate(secUid => {
    // Read the profile rendered by Douyin when the page's profile request returns no JSON.
    const prefix = 'self.__pace_f.push(';
    for (const script of document.scripts) {
      const source = script.textContent.trim();
      if (!source.startsWith(prefix) || !source.endsWith(')') || !source.includes(secUid)) continue;
      try {
        const scriptData = JSON.parse(source.slice(prefix.length, -1))[1];
        if (typeof scriptData !== 'string') continue;
        for (const line of scriptData.split('\n')) {
          if (!line.includes(secUid)) continue;
          const row = JSON.parse(line.slice(line.indexOf(':') + 1));
          const user = row?.[3]?.user?.user;
          if (user?.secUid === secUid) {
            const { uid, nickname, uniqueId, shortId, avatarUrl, liveStatus } = user;
            return { uid, nickname, uniqueId, shortId, avatar: avatarUrl, liveStatus };
          }
        }
      } catch {
        // Other scripts or rows may contain unrelated data.
      }
    }
    return null;
  }, secUid);
  const user = rendered ?? await profileResponse;
  const roomId = [user?.uniqueId, user?.shortId].find(value => isRoomId(value) && value !== '0');
  const ownerId = douyinId(user?.uid);
  if (!roomId || !ownerId || !user.nickname?.trim()) return null;
  return {
    roomId, ownerId, anchor: user.nickname, avatarUrl: readAvatar(user.avatar),
    broadcasting: user.liveStatus === 0 ? false : undefined,
  };
}

async function resolveRoom(context, { roomId, profileUrl, secUid }) {
  const page = await context.newPage();
  try {
    if (profileUrl) return await resolveProfile(page, { profileUrl, secUid });
    const roomResponse = page.waitForResponse(async response => {
      const url = new URL(response.url());
      if (url.origin !== DOUYIN_ORIGIN || url.pathname !== ROOM_DETAILS ||
          url.searchParams.get('web_rid') !== roomId || !response.ok()) return false;
      try {
        const room = readRoomDetails(parseDouyinJson(await response.text()));
        return Boolean(room?.ownerId && room.name);
      } catch {
        return false;
      }
    }, { timeout: 7500 }).then(async response => {
      const room = readRoomDetails(parseDouyinJson(await response.text()));
      return { roomId, ownerId: room.ownerId, anchor: room.name, avatarUrl: room.avatarUrl, broadcasting: room.broadcasting };
    }).catch(() => null);
    const response = await page.goto(roomUrl(roomId), { waitUntil: 'domcontentloaded', timeout: 10_000 });
    if (!response?.ok() || new URL(page.url()).origin !== DOUYIN_ORIGIN) return null;
    if ((await page.title()).includes('验证码')) return { roomId, pending: true };
    const data = await page.waitForSelector('script[data-anchor-info]', { state: 'attached', timeout: 5000 })
      .then(node => node.getAttribute('data-anchor-info', { timeout: 1000 })).catch(() => null);
    const host = data ? parseDouyinJson(data) : null;
    if (!host) return await roomResponse;
    const liveOwnerId = douyinId(host.id_str ?? host.id);
    if (!liveOwnerId || !host.nickname?.trim()) return await roomResponse;
    return {
      roomId, ownerId: liveOwnerId, anchor: host.nickname,
      avatarUrl: readAvatar(host.avatar),
    };
  } finally {
    await page.close().catch(() => {});
  }
}

function createRoomObserver({ roomId, roomIdByLiveId, ingest, logger, clock, isEnabled }) {
  let details;
  let active;
  let disposed = false;
  let lastPresenceAt = 0;
  let watchStartedAt;
  const verified = new Map();
  const pending = new Map();
  let settlementSequence = 0;
  const undecided = new Map();
  const pendingPresence = new Map();
  const watching = () => !disposed && isEnabled(roomId);

  function publish(event) {
    if (!watching()) return;
    const participants = event.participants?.map(({ id, name, roomId: publicId, liveRoomId, avatarUrl }) => ({
      id, name, roomId: id === details?.ownerId ? roomId : roomIdByLiveId.get(liveRoomId) ?? publicId,
      liveRoomId,
      avatarUrl: avatarUrl ?? (id === details?.ownerId ? details?.avatarUrl : undefined)
    }));
    const own = participants?.find(person => person.id === details?.ownerId);
    ingest({
      ...event, roomId, anchor: details?.name || own?.name, anchorId: details?.ownerId,
      anchorAvatarUrl: details?.avatarUrl ?? own?.avatarUrl, participants
    });
  }

  function processRound(round, at) {
    const hostSession = verified.get(round.channelId);
    const roundAt = timestampMs(round.at, at) ?? at;
    const matchesRoom = !round.sourceRoomId || round.sourceRoomId === details?.liveRoomId;
    if (matchesRoom && hostSession && (round.type === 'settlement' || active === round.channelId)) {
      const participants = hostSession.participants.map(person => {
        const profile = round.participants?.find(candidate => candidate.id === person.id);
        return profile ? {
          ...person, name: person.name || profile.name, avatarUrl: person.avatarUrl ?? profile.avatarUrl
        } : person;
      });
      publish({
        ...round, at: round.type === 'battle' ? Math.max(roundAt, lastPresenceAt) : roundAt,
        participants,
        ongoing: round.startedAt ? round.startedAt < watchStartedAt : hostSession.ongoing
      });
    } else {
      const key = [round.sourceRoomId, round.type, round.channelId, round.battleId,
        round.type === 'settlement' ? ++settlementSequence : ''].join(':');
      pending.set(key, { round, at });
      if (pending.size > 40) pending.delete(pending.keys().next().value);
    }
  }

  function presence(snapshot, at) {
    if (at < lastPresenceAt) return;
    if (!snapshot.active) {
      if (active && snapshot.channelId && active !== snapshot.channelId) return;
      lastPresenceAt = at;
      active = undefined;
      publish({ type: 'presence', active: false, channelId: snapshot.channelId, at });
      return;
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
    lastPresenceAt = at;
    active = channelId;
    verified.set(channelId, { participants, ongoing, at });

    const waiting = [...pending.entries()].filter(([, { round }]) =>
      round.channelId === channelId && (!round.sourceRoomId || round.sourceRoomId === details.liveRoomId));
    for (const [key, entry] of waiting) {
      pending.delete(key);
      if (entry.round.type === 'battle') processRound(entry.round, entry.at);
    }
    if (snapshot.battle) processRound(snapshot.battle, at);
    publish({
      type: 'presence', active: true, channelId, at, participants, ongoing,
      startedAt: snapshot.startedAt, finishedBattleId: snapshot.finishedBattleId,
    });
    for (const [, entry] of waiting) {
      if (entry.round.type === 'settlement') processRound(entry.round, entry.at);
    }
  }

  function setDetails(next, at) {
    if (!next) return;
    const switched = details && details.liveRoomId !== next.liveRoomId;
    if (switched) {
      presence({ active: false, channelId: active }, at);
      verified.clear();
      for (const [key, { round }] of pending) {
        if (round.sourceRoomId !== next.liveRoomId) pending.delete(key);
      }
    }
    details = next;
    publish({ type: 'profile', at, broadcasting: next.broadcasting });
    roomIdByLiveId.set(details.liveRoomId, roomId);
    if (next.offline || next.channelIds?.length === 0) {
      presence({ active: false, channelId: active }, at);
    }
    for (const [key, entry] of undecided) {
      if (entry.query.liveRoomId !== details.liveRoomId) continue;
      undecided.delete(key);
      applyRoster(entry.payload, entry.query, switched ? Math.max(entry.at, at) : entry.at);
    }
    const delayed = pendingPresence.get(details.liveRoomId);
    if (delayed) {
      pendingPresence.delete(details.liveRoomId);
      if (delayed.ordinary.active || delayed.ordinary.channelId === active) {
        presence(delayed.ordinary, switched ? Math.max(delayed.at, at) : delayed.at);
      }
    }
  }

  function applyRoster(payload, query, at) {
    if (details?.liveRoomId === query.liveRoomId) {
      const snapshot = readHostRoster(payload, details, query, clock?.now(at) ?? at);
      if (snapshot) presence(snapshot, at);
      return;
    }
    if (query.liveRoomId && query.channelId) {
      undecided.set(query.liveRoomId + ':' + query.channelId, { payload, query, at });
      if (undecided.size > 5) undecided.delete(undecided.keys().next().value);
    }
  }

  function processMessages(messages, at) {
    for (const message of messages) {
      const ordinary = decodeLinkMessage(message);
      if (ordinary) {
        const eventAt = timestampMs(ordinary.at, at) ?? at;
        if (ordinary.sourceRoomId === details?.liveRoomId) {
          if (ordinary.active || ordinary.channelId === active) presence(ordinary, eventAt);
        } else {
          const last = pendingPresence.get(ordinary.sourceRoomId);
          if (!last || eventAt >= last.at) {
            pendingPresence.set(ordinary.sourceRoomId, { ordinary, at: eventAt });
            if (pendingPresence.size > 5) pendingPresence.delete(pendingPresence.keys().next().value);
          }
        }
      }
      const round = decodeBattle(message);
      if (round) processRound(round, at);
    }
  }

  let page;
  let opening;
  let lastRoomSignal = 0;
  let lastPushAt = 0;
  let rosterRequest;
  let nextRosterRefresh = 0;
  let disconnectedAt;
  let lastDiagnostic = 0;

  function diagnostic(stage, error, force = false) {
    const now = Date.now();
    if (!force && now - lastDiagnostic < 30_000) return;
    lastDiagnostic = now;
    logger.warn('直播间 %s %s: %s', roomId, stage, error.message);
  }

  function attach(tab) {
    tab.on('response', async response => {
      if (tab !== page || !watching() || !response.ok()) return;
      const url = new URL(response.url());
      if (!firstParty(url) || ![ROOM_DETAILS, HOST_ROSTER, MESSAGE_FETCH].includes(url.pathname)) return;
      const at = Date.now();
      try {
        if (clock && url.origin === DOUYIN_ORIGIN && !response.fromServiceWorker()) {
          const headers = response.headers();
          clock.sample(headers.date, headers.age, response.request().timing().startTime, at);
        }
        if (url.pathname === MESSAGE_FETCH) {
          const body = await response.body();
          if (tab !== page || !watching()) return;
          processMessages(decodeResponse(body), at);
        } else {
          const body = parseDouyinJson(await response.text());
          if (tab !== page || !watching()) return;
          if (url.pathname === ROOM_DETAILS) setDetails(readRoomDetails(body), at);
          else {
            const query = {
              channelId: douyinId(url.searchParams.get('channel_id')),
              liveRoomId: douyinId(url.searchParams.get('room_id'))
            };
            applyRoster(body, query, at);
            if (url.origin === DOUYIN_ORIGIN && query.channelId && query.liveRoomId &&
                Number(body?.status_code ?? 0) === 0 && Array.isArray(body?.data?.user)) {
              rosterRequest = { url: url.href, ...query };
            }
          }
        }
        lastRoomSignal = Math.max(lastRoomSignal, at);
      } catch (error) {
        if (tab !== page || !watching()) return;
        if (url.pathname === HOST_ROSTER) nextRosterRefresh = Date.now() + 30_000;
        diagnostic('读取直播数据失败', error);
      }
    });

    tab.on('websocket', socket => {
      if (tab !== page || !watching()) return;
      const url = new URL(socket.url());
      if (!firstParty(url) || !url.pathname.startsWith('/webcast/im/push/')) return;
      disconnectedAt = undefined;
      socket.on('framereceived', ({ payload }) => {
        if (tab !== page || !watching() || typeof payload === 'string') return;
        lastRoomSignal = Date.now();
        lastPushAt = lastRoomSignal;
        disconnectedAt = undefined;
        try {
          processMessages(decodeFrame(payload), lastRoomSignal);
        } catch (error) {
          diagnostic('解析推送失败', error);
        }
      });
      socket.on('close', () => { if (tab === page) disconnectedAt = Date.now(); });
    });
    tab.on('crash', () => { if (tab === page) disconnectedAt = Date.now() - 10_000; });
  }

  async function open(context) {
    const previous = page;
    const next = await context.newPage();
    if (!watching()) {
      await next.close().catch(() => {});
      return;
    }
    page = next;
    watchStartedAt = Date.now();
    lastRoomSignal = watchStartedAt;
    lastPushAt = 0;
    rosterRequest = undefined;
    nextRosterRefresh = watchStartedAt + 5000;
    disconnectedAt = undefined;
    undecided.clear();
    attach(next);
    await previous?.close().catch(() => {});
    if (!watching()) return;
    const response = await next.goto(roomUrl(roomId), { waitUntil: 'domcontentloaded', timeout: 18_000 });
    if (!watching()) return;
    if (!response?.ok()) throw new Error('网页返回 HTTP ' + (response?.status() ?? '?'));
    logger.info('直播间 %s 免登录页面已打开', roomId);
  }

  function refreshRoster(now) {
    if (!active || rosterRequest?.channelId !== active || rosterRequest.liveRoomId !== details?.liveRoomId ||
        now < nextRosterRefresh || now - lastPushAt < 8000) return;
    nextRosterRefresh = now + 5000;
    const tab = page;
    // Re-read only a roster URL the same guest tab has already fetched successfully.
    // The regular response handler reconciles its result with the monitored host and channel.
    void tab.evaluate(async endpoint => {
      const response = await fetch(endpoint, {
        cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(4000)
      });
      return response.ok;
    }, rosterRequest.url).then(ok => {
      if (!ok && tab === page) nextRosterRefresh = Date.now() + 30_000;
    }).catch(() => {
      if (tab === page) nextRosterRefresh = Date.now() + 30_000;
    });
  }

  function check(context) {
    if (!watching()) return;
    const now = Date.now();
    for (const [key, entry] of pending) if (now - entry.at > PENDING_MS) pending.delete(key);
    for (const [key, entry] of verified) {
      if (active !== key && now - entry.at > CHANNEL_HISTORY_MS) verified.delete(key);
    }
    const inactiveWithoutPush = !active && now - lastPushAt > 20_000 && now - watchStartedAt > 20_000;
    const stale = now - lastRoomSignal > (details?.offline ? 20_000 : 50_000) ||
      inactiveWithoutPush || now - watchStartedAt > 120_000;
    if (!opening && (!page || page.isClosed() || stale || (disconnectedAt && now - disconnectedAt > 8000))) {
      opening = open(context).catch(error => {
        if (!watching()) return;
        diagnostic('打开直播间失败', error);
        disconnectedAt = Date.now();
      }).finally(() => { opening = undefined; });
    }
    if (!opening && page && !page.isClosed()) refreshRoster(now);
    return opening;
  }

  function dispose() {
    disposed = true;
    const previous = page;
    page = undefined;
    void previous?.close().catch(() => {});
  }

  return { check, dispose };
}

export async function observeDouyin({
  roomIds, executablePath, cookies = [], ingest, signal, onFatal, logger = console, clock,
  isEnabled = () => true,
}) {
  signal?.throwIfAborted();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding']
  });
  let timer;
  let closing;
  function close() {
    if (closing) return closing;
    clearInterval(timer);
    signal?.removeEventListener('abort', stopOnAbort);
    closing = browser.close();
    return closing;
  }
  function stopOnAbort() { close().catch(error => logger.warn(error.message)); }
  signal?.addEventListener('abort', stopOnAbort, { once: true });
  browser.on('disconnected', () => { if (!closing) onFatal?.(new Error('Chromium 已断开')); });
  async function openContext(nextCookies) {
    const next = await browser.newContext({
      locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1280, height: 720 }
    });
    try {
      if (nextCookies.length) await next.addCookies(nextCookies);
      return next;
    } catch {
      await next.close().catch(() => {});
      signal?.throwIfAborted();
      throw new Error('Chromium 无法加载抖音 Cookie');
    }
  }
  try {
    signal?.throwIfAborted();
    let context = await openContext(cookies);
    const roomIdByLiveId = new Map();
    const rooms = new Map();
    const canWatch = roomId => !closing && !signal?.aborted && isEnabled(roomId);
    function check() {
      if (closing || signal?.aborted) return [];
      const opening = [];
      for (const roomId of typeof roomIds === 'function' ? roomIds() : roomIds) {
        let observer = rooms.get(roomId);
        if (!canWatch(roomId)) {
          observer?.dispose();
          rooms.delete(roomId);
          continue;
        }
        if (!observer) {
          observer = createRoomObserver({ roomId, roomIdByLiveId, ingest, logger, clock, isEnabled: canWatch });
          rooms.set(roomId, observer);
        }
        opening.push(observer.check(context));
      }
      return opening;
    }
    await Promise.all(check());
    signal?.throwIfAborted();
    timer = setInterval(check, 5000);
    return {
      close, refresh: check, resolveRoom: input => resolveRoom(context, input),
      async replaceCookies(nextCookies, save) {
        const next = await openContext(nextCookies);
        try {
          signal?.throwIfAborted();
          save();
        } catch (error) {
          await next.close().catch(() => {});
          throw error;
        }
        const previous = context;
        for (const observer of rooms.values()) observer.dispose();
        rooms.clear();
        roomIdByLiveId.clear();
        context = next;
        check();
        void previous.close().catch(() => {});
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
