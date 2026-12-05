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
const OFFLINE_RECHECK_MS = 5 * 60 * 1000;
const OFFLINE_PROBE_WINDOW_MS = 20_000;
const LIVE_SIGNAL_TIMEOUT_MS = 60_000;
const PLAYBACK_SIGNAL_TIMEOUT_MS = 20_000;
const ROSTER_REFRESH_MS = 5000;
const ROSTER_RETRY_WINDOW_MS = 20_000;
const UNUSED_COLLECTION_RESOURCES = ['Image', 'Font'];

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

async function limitCollectionResources(context, page) {
  const session = await context.newCDPSession(page);
  session.on('Fetch.requestPaused', ({ requestId, request, resourceType }) => {
    const url = new URL(request.url);
    // The HTML player loads a bundled MP4 separately from the live stream.
    // Blocking the live stream itself prevents the page from fetching the cohost roster.
    const block = UNUSED_COLLECTION_RESOURCES.includes(resourceType) ||
      (resourceType === 'Media' && url.hostname.endsWith('.douyinstatic.com') &&
        url.pathname.startsWith('/obj/douyin-pc-web/') && url.pathname.endsWith('.mp4'));
    void (block ? session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
      : session.send('Fetch.continueRequest', { requestId })).catch(() => {});
  });
  await session.send('Fetch.enable', {
    patterns: [
      ...UNUSED_COLLECTION_RESOURCES.map(resourceType => ({ resourceType })),
      { resourceType: 'Media', urlPattern: 'https://*.douyinstatic.com/obj/douyin-pc-web/*.mp4*' },
    ],
  });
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

export async function resolveRoomInBrowser(input, { cookies = [], executablePath } = {}) {
  const browser = await chromium.launch({ headless: true, executablePath, args: ['--mute-audio'] });
  try {
    const context = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai' });
    if (cookies.length) await context.addCookies(cookies);
    return await resolveRoom(context, input);
  } finally {
    await browser.close();
  }
}

export function createRoomObserver({ roomId, roomIdByLiveId, ingest, logger, clock, isEnabled }) {
  let details;
  let active;
  let disposed = false;
  let lastPresenceAt = 0;
  let watchStartedAt = Date.now();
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
    return true;
  }

  function setDetails(next, at) {
    if (!next || (nextOfflineProbeAt !== undefined && next.broadcasting === undefined)) return;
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
    if (next.offline) {
      nextOfflineProbeAt = at + OFFLINE_RECHECK_MS;
      closePage();
    } else if (next.broadcasting) {
      nextOfflineProbeAt = undefined;
    }
  }

  function applyRoster(payload, query, at) {
    if (details?.liveRoomId === query.liveRoomId) {
      const snapshot = readHostRoster(payload, details, query, clock?.now(at) ?? at);
      if (snapshot) presence(snapshot, at);
      if (snapshot?.active && active === query.channelId && at === lastPresenceAt) {
        lastActiveRosterAt = at;
      }
      return;
    }
    if (query.liveRoomId && query.channelId) {
      undecided.set(query.liveRoomId + ':' + query.channelId, { payload, query, at });
      if (undecided.size > 5) undecided.delete(undecided.keys().next().value);
    }
  }

  function processLink(ordinary, at) {
    const eventAt = timestampMs(ordinary.at, at) ?? at;
    if (ordinary.sourceRoomId === details?.liveRoomId) {
      if (ordinary.active || ordinary.channelId === active) return presence(ordinary, eventAt);
    } else {
      const last = pendingPresence.get(ordinary.sourceRoomId);
      if (!last || eventAt >= last.at) {
        pendingPresence.set(ordinary.sourceRoomId, { ordinary, at: eventAt });
        if (pendingPresence.size > 5) pendingPresence.delete(pendingPresence.keys().next().value);
      }
    }
  }

  function processMessages(messages, at) {
    if (messages.length) lastMessageAt = Math.max(lastMessageAt, at);
    for (const message of messages) {
      const ordinary = decodeLinkMessage(message);
      if (ordinary) processLink(ordinary, at);
      const round = decodeBattle(message);
      if (round) processRound(round, at);
    }
  }

  function expire(now) {
    for (const [key, entry] of pending) if (now - entry.at > PENDING_MS) pending.delete(key);
    for (const [key, entry] of verified) {
      if (active !== key && now - entry.at > CHANNEL_HISTORY_MS) verified.delete(key);
    }
  }

  let page;
  let opening;
  let playbackPaused = false;
  let changingPlayback;
  let lastMessageAt = 0;
  let lastPushAt = 0;
  let lastActiveRosterAt = 0;
  const rosterRequests = new Map();
  let nextRosterRefresh = 0;
  let disconnectedAt;
  let lastDiagnostic = 0;
  let nextOfflineProbeAt;

  function closePage() {
    const previous = page;
    page = undefined;
    void previous?.close().catch(() => {});
  }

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
          if (url.pathname === ROOM_DETAILS) {
            setDetails(readRoomDetails(body), at);
          } else {
            const query = {
              channelId: douyinId(url.searchParams.get('channel_id')),
              liveRoomId: douyinId(url.searchParams.get('room_id'))
            };
            applyRoster(body, query, at);
            if (url.origin === DOUYIN_ORIGIN && query.channelId && query.liveRoomId &&
                Number(body?.status_code ?? 0) === 0 && Array.isArray(body?.data?.user)) {
              const key = query.liveRoomId + ':' + query.channelId;
              const firstAt = rosterRequests.get(key)?.firstAt ?? at;
              rosterRequests.delete(key);
              rosterRequests.set(key, { url: url.href, ...query, firstAt });
              if (rosterRequests.size > 8) rosterRequests.delete(rosterRequests.keys().next().value);
            } else if (rosterRequests.has(query.liveRoomId + ':' + query.channelId)) {
              nextRosterRefresh = Date.now() + 30_000;
            }
          }
        }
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
        disconnectedAt = undefined;
        try {
          const messages = decodeFrame(payload);
          const at = Date.now();
          if (messages.length) lastPushAt = at;
          processMessages(messages, at);
        } catch (error) {
          diagnostic('解析推送失败', error);
        }
      });
      socket.on('close', () => { if (tab === page) disconnectedAt = Date.now(); });
    });
    tab.on('crash', () => { if (tab === page) disconnectedAt = Date.now() - 10_000; });
  }

  async function open(context, reason) {
    const previous = page;
    const next = await context.newPage();
    if (!watching()) {
      await next.close().catch(() => {});
      return;
    }
    page = next;
    playbackPaused = false;
    changingPlayback = undefined;
    watchStartedAt = Date.now();
    lastMessageAt = 0;
    lastPushAt = 0;
    lastActiveRosterAt = 0;
    rosterRequests.clear();
    nextRosterRefresh = watchStartedAt + ROSTER_REFRESH_MS;
    disconnectedAt = undefined;
    undecided.clear();
    attach(next);
    await previous?.close().catch(() => {});
    if (!watching()) return;
    await limitCollectionResources(context, next).catch(error => {
      if (next === page && watching()) diagnostic('启用采集资源过滤失败', error);
    });
    if (next !== page || !watching()) return;
    const response = await next.goto(roomUrl(roomId), { waitUntil: 'domcontentloaded', timeout: 18_000 })
      .catch(error => {
        if (next === page) throw error;
      });
    if (next !== page || !watching()) return;
    if (!response?.ok()) throw new Error('网页返回 HTTP ' + (response?.status() ?? '?'));
    logger.info('直播间 %s 采集页已打开（%s）', roomId, reason);
  }

  function refreshRoster(now) {
    if (!details || details.offline || now < nextRosterRefresh || (active && now - lastPushAt < 8000)) return;
    const rosterRequest = [...rosterRequests.values()].reverse().find(request =>
      request.liveRoomId === details.liveRoomId && (active
        ? request.channelId === active
        : now - request.firstAt >= ROSTER_REFRESH_MS && now - request.firstAt < ROSTER_RETRY_WINDOW_MS));
    if (!rosterRequest) return;
    nextRosterRefresh = now + ROSTER_REFRESH_MS;
    const tab = page;
    // A newly observed roster may list hosts that are still connecting.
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

  function updatePlayback(now) {
    const pause = Boolean(active && lastActiveRosterAt &&
      now - Math.max(lastActiveRosterAt, lastMessageAt) < PLAYBACK_SIGNAL_TIMEOUT_MS);
    if (pause === playbackPaused || changingPlayback) return;
    const tab = page;
    changingPlayback = tab.evaluate(async pauseVideo => {
      const marker = 'data-collection-paused';
      const videos = [...document.querySelectorAll('video')];
      if (pauseVideo) {
        for (const video of videos) {
          if (video.paused || video.ended) continue;
          video.pause();
          video.setAttribute(marker, '');
        }
      } else {
        await Promise.allSettled(videos.filter(video => video.hasAttribute(marker)).map(async video => {
          await video.play();
          video.removeAttribute(marker);
        }));
      }
      return videos.some(video => video.hasAttribute(marker));
    }, pause).then(paused => {
      if (tab === page) playbackPaused = paused;
    }).catch(error => {
      if (tab === page && watching()) diagnostic('切换采集页视频播放失败', error);
    }).finally(() => {
      if (tab === page) changingPlayback = undefined;
    });
  }

  function check(context) {
    if (!watching()) return;
    const now = Date.now();
    if (nextOfflineProbeAt !== undefined) {
      if (opening) return opening;
      if (page && (page.isClosed() || now - watchStartedAt >= OFFLINE_PROBE_WINDOW_MS)) closePage();
      if (page || now < nextOfflineProbeAt) return;
      nextOfflineProbeAt = now + OFFLINE_RECHECK_MS;
    }
    expire(now);
    let reason;
    if (!page || page.isClosed()) {
      reason = nextOfflineProbeAt === undefined ? '启动或页面关闭' : '下播复查';
    } else if (disconnectedAt && now - disconnectedAt > 8000) {
      reason = '连接中断';
    } else if (now - Math.max(watchStartedAt, lastMessageAt, lastActiveRosterAt) >= LIVE_SIGNAL_TIMEOUT_MS) {
      reason = '直播消息和有效连麦名单超时';
    }
    if (!opening && reason) {
      opening = open(context, reason).catch(error => {
        if (!watching()) return;
        diagnostic('打开直播间失败', error);
        if (nextOfflineProbeAt !== undefined) closePage();
        else disconnectedAt = Date.now();
      }).finally(() => { opening = undefined; });
    }
    if (!opening && page && !page.isClosed()) {
      updatePlayback(now);
      refreshRoster(now);
    }
    return opening;
  }

  function dispose() {
    disposed = true;
    if (details && roomIdByLiveId.get(details.liveRoomId) === roomId) roomIdByLiveId.delete(details.liveRoomId);
    closePage();
  }

  return { check, dispose, expire, setDetails, presence, processLink, processRound, activeChannel: () => active };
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
      const knownRooms = typeof roomIds === 'function' ? roomIds() : roomIds;
      const enabled = new Set([...knownRooms].filter(canWatch));
      for (const [roomId, observer] of rooms) {
        if (enabled.has(roomId)) continue;
        observer.dispose();
        rooms.delete(roomId);
      }
      for (const roomId of enabled) {
        let observer = rooms.get(roomId);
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
