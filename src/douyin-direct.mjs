import { createRoomObserver } from './douyin.mjs';
import { createRosterRefreshPolicy } from './douyin-roster-refresh.mjs';
import { verifyRoomPage } from './douyin-room-verification.mjs';
import { readHostRoster, readRoomDetails } from './douyin-snapshot.mjs';
import { startDouyinWorker } from './douyin-worker.mjs';
import { decodeBattle, decodeLinkMessage, describeUnconfirmedLinkMessage } from './protocol.mjs';

const OFFLINE_INTERVAL = 60_000;
const IDLE_INTERVAL = 8000;
const ACTIVE_INTERVAL = 45_000;
const PROFILE_RETRY_DELAYS = [10_000, 30_000, 60_000, 120_000];
const HTTP_RATE_LIMIT_DELAY = 120_000;
const MAX_PROFILE_CONCURRENCY = 4;
const MAX_PROFILE_STARTS_PER_SECOND = 2;
const ROUND_TIMEOUT = 14_000;
const LINK_SIGNAL_MAX_AGE = 14_000;
const LINK_SIGNAL_MAX_CHANNELS = 16;
const EARLY_ROSTER_DELAY = 1000;
const EARLY_ROSTER_COOLDOWN = 10_000;
const EARLY_ROSTER_START_INTERVAL = 1000;
const NETWORK_FAILURES = new Set(['dns', 'connect', 'tls', 'proxy_http', 'transport', 'request_timeout']);

export async function observeDouyinDirect({
  roomIds, isEnabled = () => true, ingest, clock, cookies = [], workerPath,
  signal, onFatal, logger = console, startWorker = startDouyinWorker, fetchImpl,
  getRoomEntry = () => null, onEntryState = () => {}, measureLatency = false, onTiming, earlyRosterProbe = false,
}) {
  signal?.throwIfAborted();
  const rooms = new Map();
  const networkRetryRooms = new Set();
  const roomIdByLiveId = new Map();
  const verifications = new Map();
  let currentCookies = cookies;
  let closing;
  let replacing = false;
  let timer;
  let nextSocketGeneration = 0;
  let profilesInFlight = 0;
  let profileWindowStarted = 0;
  let profilesStartedInWindow = 0;
  let queriesBlockedUntil = 0;
  let earlyRosterInFlight = false;
  let lastEarlyRosterAt = -Infinity;

  const entryFor = id => getRoomEntry(id)?.entryId ?? id;

  const timingMark = at => measureLatency ? { at: at ?? Date.now(), mono: performance.now() } : undefined;

  function discovery(state, source, mark, channelId) {
    if (!mark) return;
    const signals = state.linkSignals?.get(channelId);
    const earlierLinkSignals = signals ? [...signals].filter(([, earlier]) =>
      earlier.mono < mark.mono && mark.mono - earlier.mono <= LINK_SIGNAL_MAX_AGE)
      .map(([kind, mark]) => ({ kind, mark })) : [];
    return { source, discovered: mark, connected: state.connected === true,
      ...(earlierLinkSignals.length && { earlierLinkSignals }) };
  }

  function rememberLinkSignal(state, cue, mark) {
    state.linkSignals ??= new Map();
    let signals = state.linkSignals.get(cue.channelId);
    if (!signals) {
      signals = new Map();
      state.linkSignals.set(cue.channelId, signals);
      if (state.linkSignals.size > LINK_SIGNAL_MAX_CHANNELS) state.linkSignals.delete(state.linkSignals.keys().next().value);
    }
    const earlier = signals.get(cue.kind);
    if (!earlier || mark.mono - earlier.mono > LINK_SIGNAL_MAX_AGE) signals.set(cue.kind, mark);
  }

  function watching(state) {
    return !closing && !replacing && !signal?.aborted && rooms.get(state.id) === state &&
      isEnabled(state.id) && entryFor(state.id) === state.entryId;
  }

  function setEntryState(state, value) {
    state.entryState = value;
    if (value === 'network_error') networkRetryRooms.add(state);
    else networkRetryRooms.delete(state);
    onEntryState(state.id, value);
  }

  function checkAfterNetworkRecovery(now) {
    for (const state of networkRetryRooms) {
      if (!watching(state) || state.probing || state.recoveryRetryUsed || state.retryProfileAt <= now) continue;
      state.recoveryRetryUsed = true;
      state.retryProfileAt = now;
    }
  }

  function report(state, stage, key = 'lastWarning') {
    const now = Date.now();
    if (!watching(state) || now - (state[key] ?? -Infinity) < 30_000) return;
    state[key] = now;
    logger.warn?.('直播间 %s %s', state.id, stage);
  }

  function reportQuery(state, operation, started, reason, httpStatus, businessStatus) {
    const elapsed = Math.round(performance.now() - started);
    const [label, key] = operation === 'profile' ? ['房间详情', 'lastProfileWarning'] : ['连麦名单', 'lastRosterWarning'];
    report(state, `纯数据${label}查询失败，原因=${reason} 耗时=${elapsed}ms` +
      (httpStatus ? ` HTTP=${httpStatus}` : '') +
      (Number.isSafeInteger(businessStatus) ? ` 业务状态=${businessStatus}` : ''), key);
  }

  function applyRateLimit(error, now) {
    if (error?.httpStatus !== 429) return;
    const delay = error.retryAfterMs ?? HTTP_RATE_LIMIT_DELAY;
    queriesBlockedUntil = Math.max(queriesBlockedUntil, now + delay);
    return delay;
  }

  function applyClock(result, startedAt) {
    if (result?.date) clock?.sample(result.date, result.age, startedAt, Date.now());
  }

  function rememberRound(state, round) {
    const key = round.channelId + ':' + round.battleId;
    state.rounds.add(key);
    state.pendingRounds.delete(key);
    if (state.rounds.size > 40) state.rounds.delete(state.rounds.values().next().value);
  }

  function reportRosterTiming(state, channelId, reason, status, rosterStarted, rosterFinished) {
    if (!rosterStarted || !onTiming) return;
    try {
      onTiming({ stage: 'roster-result', roomId: state.id, channelId, reason, status, rosterStarted,
        rosterFinished: rosterFinished ?? timingMark() });
    } catch {
      report(state, '记录连麦名单计时失败');
    }
  }

  function cancelEarlyRoster(state, channelId) {
    const scheduled = state.scheduledEarlyRoster;
    if (scheduled && (channelId === undefined || scheduled.channelId === channelId)) {
      clearTimeout(scheduled.timer);
      state.scheduledEarlyRoster = undefined;
    }
    const attempt = state.earlyRosterAttempt;
    if (attempt && (channelId === undefined || attempt.channelId === channelId)) {
      state.earlyRosterAttempt = undefined;
    }
  }

  async function readRoster(state, channelId) {
    if (!watching(state) || !state.details?.ownerId || state.details.offline) return;
    const at = Date.now();
    if (at < queriesBlockedUntil) return;
    const ticket = state.policy.take(channelId, at, state.observer.activeChannel() === channelId);
    if (!ticket) return;
    cancelEarlyRoster(state);
    const { liveRoomId, ownerId } = state.details;
    const revision = state.membershipRevision;
    let snapshot;
    const started = performance.now();
    const rosterStarted = timingMark();
    const rosterDiscovery = ticket.latency ?? discovery(state, 'roster-fallback', rosterStarted, channelId);
    let rosterFinished;
    let rosterStatus = 'error';
    try {
      const result = await worker.call('roster', {
        room: state.id, entryId: state.entryId, liveId: liveRoomId, channelId, anchorId: ownerId,
      },
        { withMetadata: true });
      rosterFinished = timingMark();
      rosterStatus = 'superseded';
      if (!watching(state) || state.details?.liveRoomId !== liveRoomId || state.details.ownerId !== ownerId ||
        state.details.offline) return;
      applyClock(result, at);
      if (state.membershipRevision !== revision) return;
      snapshot = readHostRoster(result.data, state.details, { channelId, liveRoomId }, clock?.now() ?? Date.now());
      rosterStatus = snapshot ? (snapshot.active ? 'active' : 'inactive') : 'invalid';
      if (!snapshot) {
        reportQuery(state, 'roster', started, 'invalid_roster', undefined, result.data?.status_code);
        return;
      }
      const sampledAt = Date.now();
      checkAfterNetworkRecovery(sampledAt);
      const latency = rosterDiscovery && { ...rosterDiscovery, rosterStarted, rosterFinished };
      const settlements = [];
      if (snapshot.active) {
        for (const { round, version, receivedAt, settlements: pendingSettlements } of state.pendingRounds.values()) {
          if (round.channelId !== channelId || version > ticket.version || sampledAt - receivedAt > ROUND_TIMEOUT) continue;
          state.observer.processRound(round, receivedAt, true);
          settlements.push(...pendingSettlements);
          rememberRound(state, round);
        }
        if (snapshot.battle) rememberRound(state, snapshot.battle);
      }
      if (state.observer.presence(snapshot, sampledAt, undefined, latency)) state.membershipRevision++;
      for (const { round, at } of settlements) state.observer.processRound(round, at);
    } catch (error) {
      if (watching(state)) applyRateLimit(error, Date.now());
      reportQuery(state, 'roster', started, error?.code ?? 'roster_error', error?.httpStatus);
    } finally {
      state.policy.finish(ticket, Boolean(snapshot), Date.now());
      reportRosterTiming(state, channelId, ticket.reason, rosterStatus, rosterStarted, rosterFinished);
    }
  }

  function canReadEarlyRoster(state, at) {
    return watching(state) && state.connected && state.details?.broadcasting === true && state.details.ownerId &&
      !state.probing && !state.observer.activeChannel() && !state.pendingRounds.size && !earlyRosterInFlight &&
      at >= queriesBlockedUntil && at - lastEarlyRosterAt >= EARLY_ROSTER_START_INTERVAL &&
      at - (state.lastEarlyRosterAt ?? -Infinity) >= EARLY_ROSTER_COOLDOWN;
  }

  function scheduleEarlyRoster(state, channelId, at, received) {
    if (state.scheduledEarlyRoster || !canReadEarlyRoster(state, at)) return;
    const generation = state.socketGeneration;
    const revision = state.membershipRevision;
    const timer = setTimeout(() => {
      if (state.scheduledEarlyRoster?.timer !== timer) return;
      state.scheduledEarlyRoster = undefined;
      const now = Date.now();
      if (now - at > LINK_SIGNAL_MAX_AGE || state.socketGeneration !== generation ||
        state.membershipRevision !== revision || !canReadEarlyRoster(state, now)) return;
      void readEarlyRoster(state, channelId, now, received);
    }, EARLY_ROSTER_DELAY);
    state.scheduledEarlyRoster = { channelId, timer };
  }

  async function readEarlyRoster(state, channelId, at, received) {
    const { liveRoomId, ownerId } = state.details;
    const generation = state.socketGeneration;
    const revision = state.membershipRevision;
    const attempt = { channelId };
    state.earlyRosterAttempt = attempt;
    state.lastEarlyRosterAt = lastEarlyRosterAt = at;
    earlyRosterInFlight = true;
    const rosterStarted = timingMark();
    const rosterDiscovery = discovery(state, 'early-roster-hint', received, channelId);
    let rosterFinished;
    let status = 'error';
    try {
      const result = await worker.call('roster_probe', {
        room: state.id, entryId: state.entryId, liveId: liveRoomId, channelId, anchorId: ownerId,
      }, { withMetadata: true });
      rosterFinished = timingMark();
      status = 'superseded';
      if (!watching(state) || state.earlyRosterAttempt !== attempt || !state.connected || state.probing ||
        state.socketGeneration !== generation || state.membershipRevision !== revision || state.pendingRounds.size ||
        state.details?.liveRoomId !== liveRoomId || state.details.ownerId !== ownerId ||
        state.details.broadcasting !== true || state.observer.activeChannel()) return;
      applyClock(result, at);
      const sampledAt = Date.now();
      const upstreamAt = clock?.now() ?? sampledAt;
      const snapshot = readHostRoster(result.data, state.details, { channelId, liveRoomId }, upstreamAt);
      status = snapshot ? (snapshot.active ? 'no-current-pk' : 'inactive') : 'invalid';
      if (!snapshot?.battle || upstreamAt - snapshot.battle.startedAt > LINK_SIGNAL_MAX_AGE) return;
      const latency = rosterDiscovery && { ...rosterDiscovery, rosterStarted, rosterFinished };
      if (!state.observer.presence(snapshot, sampledAt, undefined, latency)) return;
      state.membershipRevision++;
      state.policy.confirmMembership(channelId, sampledAt);
      rememberRound(state, snapshot.battle);
      status = 'active';
    } catch (error) {
      if (watching(state) && applyRateLimit(error, Date.now()) !== undefined) status = 'rate-limited';
      else if (error?.code === 'request_canceled') status = 'superseded';
      else if (error?.code === 'request_timeout') status = 'timeout';
    } finally {
      if (state.earlyRosterAttempt === attempt) state.earlyRosterAttempt = undefined;
      earlyRosterInFlight = false;
      reportRosterTiming(state, channelId, 'early-roster-hint', status, rosterStarted, rosterFinished);
    }
  }

  function hintRoster(state, channelId, reason, latency) {
    const version = state.policy.hint(channelId, reason, Date.now(), latency);
    void readRoster(state, channelId);
    return version;
  }

  function onPush({ room, generation, method, payload }) {
    const state = rooms.get(room);
    if (!state || !watching(state) || !state.socketGeneration || state.socketGeneration !== generation ||
      state.details?.broadcasting !== true) return;
    const at = Date.now();
    const received = timingMark(at);
    try {
      const message = { method, payload: Buffer.from(payload, 'base64') };
      const ordinary = decodeLinkMessage(message);
      if (ordinary) {
        if (!ordinary.active && ordinary.sourceRoomId === state.details.liveRoomId) {
          state.linkSignals?.delete(ordinary.channelId);
          cancelEarlyRoster(state, ordinary.channelId);
        }
        if (state.observer.processLink(ordinary, at, discovery(state, 'link-push', received, ordinary.channelId))) {
          cancelEarlyRoster(state);
          state.membershipRevision++;
          if (ordinary.active) state.policy.confirmMembership(ordinary.channelId, at);
        }
      } else if (/^(?:Webcast)?LinkMessage$/.test(method)) {
        const cue = received || earlyRosterProbe ? describeUnconfirmedLinkMessage(message) : null;
        const fromSameRoom = cue?.sourceRoomId === state.details.liveRoomId;
        if (received && fromSameRoom) rememberLinkSignal(state, cue, received);
        if (at - (state.lastMembershipHint ?? 0) >= 4000) {
          state.lastMembershipHint = at;
          const channel = state.observer.activeChannel();
          if (channel) hintRoster(state, channel, 'membership update', discovery(state, 'membership-hint', received, channel));
          else requestProfile(state, at);
        }
        if (earlyRosterProbe && fromSameRoom && cue.kind === 'roster-hint') {
          scheduleEarlyRoster(state, cue.channelId, at, received);
        }
      }
      const round = decodeBattle(message);
      if (round && (!round.sourceRoomId || round.sourceRoomId === state.details?.liveRoomId)) {
        const key = round.channelId + ':' + round.battleId;
        if (round.type === 'settlement') {
          const pending = state.pendingRounds.get(key);
          if (!pending) state.observer.processRound(round, at);
          else {
            const scoreKey = JSON.stringify(round.scores ?? []);
            if (!pending.settlements.some(item => item.scoreKey === scoreKey) && pending.settlements.length < 32) {
              pending.settlements.push({ round, at, scoreKey });
            }
          }
        } else {
          if (!state.rounds.has(key) && !state.pendingRounds.has(key)) {
            cancelEarlyRoster(state);
            const version = state.policy.hint(round.channelId, 'new PK round', at, discovery(state, 'pk-push', received, round.channelId));
            state.pendingRounds.set(key, { round, version, receivedAt: at, settlements: [] });
            if (state.pendingRounds.size > 16) state.pendingRounds.delete(state.pendingRounds.keys().next().value);
            void readRoster(state, round.channelId);
          }
        }
      }
      if (method === 'WebcastControlMessage') requestProfile(state, at);
    } catch {
      report(state, '读取实时推送失败');
    }
  }

  function onSocket({ room, generation, connected }) {
    const state = rooms.get(room);
    if (!state || !watching(state) || !state.socketGeneration || state.socketGeneration !== generation ||
      state.details?.broadcasting !== true) return;
    if (connected && !state.connected) {
      logger.info?.('直播间 %s 已建立纯数据推送连接', room);
      checkAfterNetworkRecovery(Date.now());
    }
    if (!connected) {
      state.linkSignals?.clear();
      cancelEarlyRoster(state);
    }
    state.connected = connected;
  }

  const worker = await startWorker({ workerPath, onPush, onSocket, onFatal, signal, logger });

  function startListening(state, now) {
    if (!watching(state) || state.details?.broadcasting !== true || !state.details.ownerId || state.startRequested ||
      now - (state.lastStart ?? 0) < 30_000) return;
    state.lastStart = now;
    const generation = state.socketGeneration ??= ++nextSocketGeneration;
    state.startRequested = true;
    void worker.call('start', {
      room: state.id, entryId: state.entryId, generation, liveId: state.details.liveRoomId,
      anchorId: state.details.ownerId,
    }).catch(() => {
      if (state.socketGeneration === generation) state.startRequested = false;
      report(state, '推送连接启动失败，稍后重试');
    });
  }

  function stopListening(state) {
    state.connected = false;
    state.socketGeneration = undefined;
    state.startRequested = false;
    state.lastStart = undefined;
    state.linkSignals?.clear();
    cancelEarlyRoster(state);
    return worker.call('stop', { room: state.id }).catch(() => {});
  }

  function createObserver(state) {
    return createRoomObserver({ roomId: state.id, entryId: state.entryId, ingest, roomIdByLiveId, clock,
      isEnabled: () => watching(state) });
  }

  function takeProfileSlot(now) {
    if (now < queriesBlockedUntil || profilesInFlight >= MAX_PROFILE_CONCURRENCY) return false;
    if (now < profileWindowStarted || now - profileWindowStarted >= 1000) {
      profileWindowStarted = now;
      profilesStartedInWindow = 0;
    }
    if (profilesStartedInWindow >= MAX_PROFILE_STARTS_PER_SECOND) return false;
    profilesStartedInWindow++;
    profilesInFlight++;
    return true;
  }

  function profileFailed(state, error) {
    const now = Date.now();
    const delay = applyRateLimit(error, now);
    if (delay !== undefined) {
      state.retryProfileAt = now + Math.max(delay, PROFILE_RETRY_DELAYS[0]);
    } else {
      const step = state.profileRetryStep ?? 0;
      state.retryProfileAt = now + PROFILE_RETRY_DELAYS[step];
      state.profileRetryStep = Math.min(step + 1, PROFILE_RETRY_DELAYS.length - 1);
    }
    if (state.entryState !== 'mismatch') {
      const networkFailure = error?.httpStatus !== 429 && NETWORK_FAILURES.has(error?.code);
      setEntryState(state, networkFailure ? 'network_error' : 'unavailable');
    }
  }

  function profileDueAt(state) {
    if (state.retryProfileAt !== undefined) return state.retryProfileAt;
    if (state.pendingProfileAt !== undefined) {
      return Math.max(state.pendingProfileAt, (state.lastProfile ?? -Infinity) + IDLE_INTERVAL);
    }
    const interval = state.details?.offline || state.entryState === 'mismatch' ? OFFLINE_INTERVAL
      : state.observer.activeChannel() ? ACTIVE_INTERVAL : IDLE_INTERVAL;
    return state.lastProfile === undefined ? 0 : state.lastProfile + interval;
  }

  function requestProfile(state, now) {
    state.pendingProfileAt ??= now;
    void readProfile(state);
  }

  async function readProfile(state) {
    const now = Date.now();
    if (!watching(state) || state.probing || now < profileDueAt(state) || !takeProfileSlot(now)) return;
    state.pendingProfileAt = undefined;
    cancelEarlyRoster(state);
    const revision = state.membershipRevision;
    state.lastProfile = now;
    state.probing = true;
    const started = performance.now();
    try {
      const result = await worker.call('profile', { room: state.id, entryId: state.entryId }, { withMetadata: true });
      const discovered = timingMark();
      if (!watching(state)) return;
      applyClock(result, now);
      let details = readRoomDetails(result.data);
      if (!details) {
        profileFailed(state);
        reportQuery(state, 'profile', started, 'invalid_room_details', undefined, result.data?.status_code);
        return;
      }
      state.retryProfileAt = undefined;
      state.profileRetryStep = 0;
      state.recoveryRetryUsed = false;
      checkAfterNetworkRecovery(Date.now());
      const expectedOwnerId = getRoomEntry(state.id)?.ownerId ?? state.verifiedOwnerId;
      if (expectedOwnerId && details.ownerId && details.ownerId !== expectedOwnerId) {
        if (state.entryState !== 'mismatch') {
          state.details = undefined;
          state.policy.clear();
          state.pendingRounds.clear();
          state.rounds.clear();
          state.membershipRevision++;
          state.observer.dispose();
          state.observer = createObserver(state);
          setEntryState(state, 'mismatch');
          await stopListening(state);
        }
        return;
      }
      if (details.ownerId) {
        state.verifiedOwnerId = details.ownerId;
        setEntryState(state, null);
      } else {
        if (state.entryState === 'mismatch') return;
        setEntryState(state, expectedOwnerId ? null : 'unverified');
        // A room may return offline status without an owner. Its nickname and avatar are unverified.
        details = { liveRoomId: details.liveRoomId, broadcasting: false, offline: true };
      }
      const previous = state.details;
      const previousChannel = state.observer.activeChannel();
      const missingChannel = previousChannel && details.channelIds && !details.channelIds.includes(previousChannel);
      if (state.membershipRevision !== revision && previous &&
        (details.offline || missingChannel || details.channelIds?.length === 0 || previous.liveRoomId !== details.liveRoomId)) {
        if (state.observer.activeChannel()) state.lastProfile = Date.now() - ACTIVE_INTERVAL + IDLE_INTERVAL;
        return;
      }
      if (previous && previous.liveRoomId !== details.liveRoomId) {
        state.details = undefined;
        state.policy.clear();
        state.pendingRounds.clear();
        state.rounds.clear();
        state.membershipRevision++;
        await stopListening(state);
        if (!watching(state)) return;
      }
      state.details = details;
      if (details.offline || missingChannel || details.channelIds?.length === 0) state.membershipRevision++;
      state.observer.setDetails(details, Date.now());
      if (missingChannel) {
        state.policy.forget(previousChannel);
        if (state.observer.activeChannel() === previousChannel) {
          state.observer.presence({ active: false, channelId: previousChannel }, Date.now());
        }
      }
      if (details.offline) {
        if (!previous?.offline) await stopListening(state);
        state.policy.clear();
        state.pendingRounds.clear();
        return;
      }
      startListening(state, Date.now());
      for (const channel of (details.channelIds ?? []).slice(0, 3)) {
        if (channel !== state.observer.activeChannel()) {
          hintRoster(state, channel, 'room details', discovery(state, 'room-details', discovered, channel));
        }
      }
    } catch (error) {
      if (watching(state)) profileFailed(state, error);
      reportQuery(state, 'profile', started, error?.code ?? 'profile_error', error?.httpStatus);
    } finally {
      state.probing = false;
      profilesInFlight--;
    }
  }

  function refresh() {
    if (closing || replacing || signal?.aborted) return [];
    const now = Date.now();
    const knownRooms = typeof roomIds === 'function' ? roomIds() : roomIds;
    const enabled = new Set(currentCookies.length
      ? [...knownRooms].filter(id => isEnabled(id) && !getRoomEntry(id)?.identityUnverified) : []);
    for (const [id, state] of rooms) {
      if (enabled.has(id) && entryFor(id) === state.entryId) continue;
      rooms.delete(id);
      networkRetryRooms.delete(state);
      state.observer.dispose();
      void stopListening(state);
    }
    const due = [];
    for (const id of enabled) {
      let state = rooms.get(id);
      if (!state) {
        state = { id, entryId: entryFor(id), policy: createRosterRefreshPolicy(), pendingRounds: new Map(), rounds: new Set(),
          membershipRevision: 0 };
        state.observer = createObserver(state);
        rooms.set(id, state);
      }
      state.observer.expire(now);
      for (const [key, item] of state.pendingRounds) if (now - item.receivedAt > ROUND_TIMEOUT) {
        state.pendingRounds.delete(key);
        for (const { round, at } of item.settlements) state.observer.processRound(round, at);
      }
      if (!state.probing && now >= profileDueAt(state)) due.push(state);
      startListening(state, now);
      for (const channel of state.policy.channels()) void readRoster(state, channel);
    }
    return due.sort((a, b) => profileDueAt(a) - profileDueAt(b)).map(readProfile);
  }

  function resetRooms() {
    for (const state of rooms.values()) {
      cancelEarlyRoster(state);
      state.observer.dispose();
    }
    rooms.clear();
    networkRetryRooms.clear();
    roomIdByLiveId.clear();
  }

  function close() {
    if (closing) return closing;
    clearInterval(timer);
    signal?.removeEventListener('abort', abort);
    resetRooms();
    closing = worker.close();
    return closing;
  }
  const abort = () => { void close().catch(() => {}); };

  function configure(nextCookies) {
    return worker.call('configure', { cookie: nextCookies.map(({ name, value }) => name + '=' + value).join('; ') });
  }

  async function verify(input) {
    const { roomId } = input;
    if (roomId && currentCookies.length) {
      try {
        const details = readRoomDetails(await worker.call('verify', { room: roomId }));
        if (details?.ownerId && typeof details.name === 'string' && details.name.trim()) {
          return { roomId, anchor: details.name, ownerId: details.ownerId,
            avatarUrl: details.avatarUrl, broadcasting: details.broadcasting };
        }
      } catch {
        // A room page may still include the host identity when the endpoint does not.
      }
    }
    return verifyRoomPage(input, { cookies: currentCookies, fetchImpl, signal });
  }

  try {
    await configure(currentCookies);
    signal?.throwIfAborted();
    signal?.addEventListener('abort', abort, { once: true });
    await Promise.all(refresh());
    signal?.throwIfAborted();
    timer = setInterval(refresh, 1000);
    return {
      close, refresh,
      getQueryBlockedUntil() {
        return currentCookies.length && queriesBlockedUntil > Date.now() ? queriesBlockedUntil : undefined;
      },
      resolveRoom(input) {
        const key = input.roomId ?? input.profileUrl;
        if (verifications.has(key)) return verifications.get(key);
        const request = verify(input).finally(() => verifications.delete(key));
        verifications.set(key, request);
        return request;
      },
      async replaceCookies(nextCookies, save) {
        replacing = true;
        try {
          await configure(nextCookies);
          signal?.throwIfAborted();
          save();
          currentCookies = nextCookies;
        } catch (error) {
          if (!signal?.aborted) {
            await configure(currentCookies).catch(() => onFatal?.(new Error('恢复原抖音 Cookie 采集会话失败')));
          }
          throw error;
        } finally {
          resetRooms();
          replacing = false;
          refresh();
        }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
