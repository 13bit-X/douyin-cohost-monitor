import { readAvatar } from './douyin-avatar.mjs';
import { isRoomId, roomUrl } from './douyin-room.mjs';

const roomFilter = document.querySelector('#room-filter');
const limitFilter = document.querySelector('#limit-filter');
const refreshButton = document.querySelector('#refresh');
const addAnchorButton = document.querySelector('#add-anchor');
const anchorDialog = document.querySelector('#anchor-dialog');
const anchorForm = document.querySelector('#anchor-form');
const anchorInput = document.querySelector('#anchor-input');
const anchorSubmit = document.querySelector('#anchor-submit');
const anchorCancel = document.querySelector('#anchor-cancel');
const anchorFormError = document.querySelector('#anchor-form-error');
const anchorAddResult = document.querySelector('#anchor-add-result');
const cookieButton = document.querySelector('#cookie-settings');
const cookieDialog = document.querySelector('#cookie-dialog');
const cookieForm = document.querySelector('#cookie-form');
const cookieInput = document.querySelector('#cookie-input');
const cookieStatus = document.querySelector('#cookie-status');
const cookieRequired = document.querySelector('#cookie-required');
const cookieError = document.querySelector('#cookie-form-error');
const cookieClear = document.querySelector('#cookie-clear');
const cookieClose = document.querySelector('#cookie-close');
const cookieSubmit = document.querySelector('#cookie-submit');
const cookiePath = './api/settings/douyin-cookie';
const monitoringSwitch = document.querySelector('#monitoring-switch');
const monitoringError = document.querySelector('#monitoring-error');
const removeDialog = document.querySelector('#remove-anchor-dialog');
const removeForm = document.querySelector('#remove-anchor-form');
const removeDescription = document.querySelector('#remove-anchor-description');
const removeCancel = document.querySelector('#remove-anchor-cancel');
const removeSubmit = document.querySelector('#remove-anchor-submit');
const removeError = document.querySelector('#remove-anchor-error');
const status = document.querySelector('#status');
const anchorList = document.querySelector('#anchor-list');
const sessionList = document.querySelector('#session-list');
const total = document.querySelector('#total-sessions');
const active = document.querySelector('#active-sessions');
const settled = document.querySelector('#settled-rounds');

const timestamp = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  dateStyle: 'medium',
  timeStyle: 'medium',
  hourCycle: 'h23',
});
const clock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  timeStyle: 'medium',
  hourCycle: 'h23',
});
const notificationLabels = {
  pending: '待发送', sending: '发送中', sent: '已发送', failed: '发送失败',
  unknown: '待确认', skipped: '未发送',
};

let currentRequest;
let renderedSessions;
let renderedRoomOptions;
let renderedAnchors;
let timerClock;
let anchorRooms = [];
let monitoringEnabled;
let monitoringPending = false;
let historyRetentionDays;
let cookieConfigured;
let cookieRead;
const monitoringRequests = new Set();
const monitoringErrors = new Set();

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function timeNode(value, fallback = '未获取') {
  if (value == null) return document.createTextNode(fallback);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return document.createTextNode(fallback);
  const node = element('time', '', timestamp.format(date));
  node.dateTime = date.toISOString();
  return node;
}

function roomLabel(room) {
  return room?.anchor || (room?.roomId ? '直播间 ' + room.roomId : '主播待识别');
}

function primaryRoom(session) {
  return session.rooms.find(room => room.roomId === roomFilter.value) || session.rooms[0];
}

function uniquePersonByName(participants, name) {
  if (!name) return undefined;
  const matches = participants.filter(person => person.name === name);
  return matches.length === 1 ? matches[0] : undefined;
}

function personForRoom(participants, room) {
  if (!room) return undefined;
  const identified = participants.find(person => person.roomId && person.roomId === room.roomId);
  if (identified) return identified;
  const legacy = uniquePersonByName(participants, room.anchor);
  return legacy && !legacy.roomId ? legacy : undefined;
}

function personForScore(participants, score) {
  const identified = participants.find(person => score.id && person.id === score.id);
  if (identified) return identified;
  const legacy = uniquePersonByName(participants, score.name);
  return legacy && (!score.id || !legacy.id) ? legacy : undefined;
}

function personName(name, avatarUrl, { className, roomId, liveRoomId } = {}) {
  const person = element('span', className ? 'person-name ' + className : 'person-name');
  const avatar = element('span', 'person-avatar');
  const placeholder = element('span', 'avatar-placeholder', Array.from(name.trim())[0] || '·');
  avatar.setAttribute('aria-hidden', 'true');
  avatar.append(placeholder);

  const source = readAvatar(avatarUrl);
  if (source) {
    const image = element('img');
    image.alt = '';
    image.width = image.height = 24;
    image.loading = 'lazy';
    image.decoding = 'async';
    image.referrerPolicy = 'no-referrer';
    image.addEventListener('load', () => {
      image.classList.add('avatar-loaded');
      placeholder.hidden = true;
    }, { once: true });
    image.addEventListener('error', () => image.remove(), { once: true });
    image.src = source;
    avatar.append(image);
  }

  const url = isRoomId(roomId) ? roomUrl(roomId)
    : /^[1-9]\d{0,24}$/.test(liveRoomId ?? '')
      ? 'https://webcast.amemv.com/douyin/webcast/reflow/' + liveRoomId : null;
  const label = element(url ? 'a' : 'span', 'person-text', name);
  if (url) {
    label.href = url;
    label.target = '_blank';
    label.rel = 'noopener noreferrer';
  }
  person.append(avatar, label);
  return person;
}

function showPeople(session) {
  const primary = primaryRoom(session);
  const participants = session.participants;
  const hostPerson = personForRoom(participants, primary);
  const host = {
    name: primary?.anchor || hostPerson?.name || roomLabel(primary),
    avatarUrl: hostPerson?.avatarUrl,
  };

  const listed = new Set(hostPerson ? [hostPerson] : []);
  const peers = [];
  for (const room of session.rooms) {
    if (room === primary) continue;
    const person = personForRoom(participants, room);
    if (person) listed.add(person);
    peers.push({ name: room.anchor || person?.name || roomLabel(room), avatarUrl: person?.avatarUrl });
  }
  for (const person of participants) {
    if (listed.has(person)) continue;
    if (person.roomId && session.rooms.some(room => room.roomId === person.roomId)) continue;
    peers.push({
      name: person.name || roomLabel(person),
      avatarUrl: person.avatarUrl,
    });
  }
  return { host, peers };
}

function fact(container, label, content) {
  const item = element('div');
  const term = element('dt');
  const value = element('dd');
  term.append(label);
  value.append(content);
  item.append(term, value);
  container.append(item);
}

function roundCard(round, index, endedAt, participants) {
  const card = element('li', 'round-card');
  card.append(element('h3', '', '第 ' + (index + 1) + ' 轮 · ' + round.mode));
  const timing = element('p', 'round-meta');
  if (round.settledAt) {
    timing.append('结算 ', timeNode(round.settledAt));
  } else if (round.startedAt) {
    timing.append('开始 ', timeNode(round.startedAt));
  }
  if (timing.childNodes.length) card.append(timing);
  if (!round.scores.length) {
    const closed = round.settledAt || endedAt;
    card.append(element('p', 'round-note', closed ? '结算分数未获取' : '等待结算'));
    return card;
  }

  const scores = element('ul', 'scores');
  for (const [scoreIndex, score] of round.scores.entries()) {
    const item = element('li', 'score');
    const person = personForScore(participants, score);
    const nickname = score.name || person?.name;
    const name = nickname || (score.team != null ? '队伍 ' + score.team : '参与方 ' + (scoreIndex + 1));
    const label = nickname && score.team != null ? name + ' · 队伍 ' + score.team : name;
    const missing = score.score == null;
    const value = missing ? '未获取' : String(score.score);
    const summary = score.teamScore == null ? value : value + ' · 队伍 ' + score.teamScore;
    item.append(
      nickname ? personName(label, person?.avatarUrl) : element('span', '', label),
      element('span', missing && score.teamScore == null ? 'score-value score-value-missing' : 'score-value', summary),
    );
    scores.append(item);
  }
  card.append(scores);
  return card;
}

function sessionCard(session, open) {
  const { host, peers } = showPeople(session);
  const details = element('details', 'session');
  details.dataset.sessionId = session.id;
  details.open = open;

  const summary = element('summary');
  const anchor = personName(host.name, host.avatarUrl, { className: 'session-anchor' });
  const partners = element('span', 'session-partner');
  if (peers.length) {
    partners.append(element('span', 'session-partner-label', '与'));
    for (const peer of peers) partners.append(personName(peer.name, peer.avatarUrl));
  } else {
    partners.append('对方待识别');
  }
  const chips = element('span', 'session-tags');
  chips.append(
    element('span', session.endedAt ? 'chip' : 'chip chip-active', session.endedAt ? '已结束' : '进行中'),
    element('span', session.kind === '普通连麦' ? 'chip' : 'chip chip-pk', session.kind),
  );
  const date = element('span', 'session-date');
  date.append(
    timeNode(session.startedAt || session.firstSeenAt),
    element('span', '', session.startedAt ? '开始时间' : '首次发现'),
  );
  summary.append(anchor, chips, date, partners);

  const detail = element('div', 'session-detail');
  const facts = element('dl', 'session-facts');
  fact(facts, '开始时间', timeNode(session.startedAt));
  fact(facts, '首次发现', timeNode(session.firstSeenAt));
  fact(facts, '结束时间', timeNode(session.endedAt, '进行中'));
  fact(facts, '通知', notificationLabels[session.notificationStatus] || '未获取');
  detail.append(facts);

  if (session.rounds.length) {
    const rounds = element('ol', 'round-list');
    session.rounds.forEach((round, index) => rounds.append(roundCard(round, index, session.endedAt, session.participants)));
    detail.append(element('h2', 'round-heading', '逐轮结算'), rounds);
  }
  details.append(summary, detail);
  return details;
}

function renderRooms(rooms, removedRooms) {
  const options = [
    ...rooms.map(room => [room.roomId, roomLabel(room)]),
    ...removedRooms.map(room => [room.roomId, roomLabel(room) + '（已删除）']),
  ];
  const key = JSON.stringify(options);
  if (renderedRoomOptions === key) return;
  renderedRoomOptions = key;
  const selected = roomFilter.value;
  roomFilter.replaceChildren(new Option('全部直播间', ''));
  for (const [id, text] of options) roomFilter.add(new Option(text, id));
  if (options.some(([id]) => id === selected)) roomFilter.value = selected;
}

function anchorCard(room) {
  const enabled = room.enabled !== false;
  const paused = monitoringEnabled === false || !enabled;
  const watching = !paused && cookieRequired.hidden;
  const card = element('article', 'anchor-card');
  const name = element('h2', 'anchor-name');
  const identity = personName(roomLabel(room), room.avatarUrl, { roomId: room.roomId });
  if (watching && room.live) {
    const avatar = identity.firstElementChild;
    const frame = element('span', 'live-avatar');
    avatar.replaceWith(frame);
    frame.append(avatar, element('span', 'live-avatar-label', '直播'));
  }
  name.append(identity);
  let badge;
  if (!watching) {
    badge = element('span', 'chip anchor-state', paused ? '已暂停' : '等待 Cookie');
  } else if (room.active) {
    badge = element('span', 'chip anchor-state ' + (room.mode ? 'chip-pk' : 'chip-active'),
      room.mode ? room.mode + '中' : '连麦中');
  } else {
    badge = element('span', 'chip anchor-state', room.offline ? '未开播' : room.active === false ? '未连麦' : '等待观测');
  }
  const header = element('div', 'anchor-header');
  header.append(name, badge);
  card.append(header);

  if (watching && room.active) {
    const details = element('dl', 'anchor-details');
    const peers = element('ul', 'anchor-peers');
    for (const peer of room.peers ?? []) {
      const item = element('li');
      const name = peer.name || (peer.roomId ? roomLabel(peer) : '主播 ' + peer.id);
      item.append(personName(name, peer.avatarUrl, { roomId: peer.roomId, liveRoomId: peer.liveRoomId }));
      peers.append(item);
    }
    fact(details, '连麦对象', peers.childElementCount ? peers : '等待识别');
    if (room.timer) {
      const countdown = room.timer.direction === 'down';
      const direction = element('span', countdown ? 'timer-direction timer-down' : 'timer-direction timer-up');
      const arrow = element('span', '', countdown ? '↓' : '↑');
      arrow.setAttribute('aria-hidden', 'true');
      direction.append(arrow, countdown ? '倒计时' : '正计时');
      const timer = element('span', 'anchor-timer', '—');
      timer.dataset.target = room.timer.target;
      timer.dataset.direction = room.timer.direction;
      timer.setAttribute('role', 'timer');
      fact(details, direction, timer);
    } else {
      fact(details, '计时', '未获取');
    }
    card.append(details);
  }

  const footer = element('div', 'anchor-footer');
  const monitor = element('button', 'anchor-switch');
  monitor.type = 'button';
  monitor.dataset.roomId = room.roomId;
  monitor.dataset.anchorControl = 'monitoring';
  monitor.setAttribute('role', 'switch');
  monitor.setAttribute('aria-label', roomLabel(room) + '的监控');
  monitor.setAttribute('aria-checked', String(enabled));
  if (monitoringRequests.has(room.roomId)) monitor.setAttribute('aria-disabled', 'true');
  const track = element('span', 'anchor-switch-track');
  track.setAttribute('aria-hidden', 'true');
  monitor.append(track, '监控');

  const history = element('button', 'anchor-history', '查看历史');
  history.type = 'button';
  history.dataset.roomId = room.roomId;
  history.dataset.anchorControl = 'history';
  history.setAttribute('aria-label', '查看' + roomLabel(room) + '的连麦历史');
  const remove = element('button', 'anchor-remove', '删除');
  remove.type = 'button';
  remove.dataset.roomId = room.roomId;
  remove.dataset.anchorControl = 'remove';
  remove.setAttribute('aria-label', '删除' + roomLabel(room) + '的监控');
  remove.setAttribute('aria-haspopup', 'dialog');
  footer.append(monitor, history, remove);
  card.append(footer);
  if (monitoringErrors.has(room.roomId)) {
    const error = element('p', 'anchor-switch-error', '监控设置保存失败，请重试。');
    error.setAttribute('role', 'alert');
    card.append(error);
  }
  return card;
}

function renderAnchors(rooms) {
  anchorRooms = rooms;
  const key = JSON.stringify([
    monitoringEnabled,
    cookieRequired.hidden,
    rooms.map(({ lastSeenAt, ...room }) => room),
    [...monitoringRequests],
    [...monitoringErrors],
  ]);
  if (renderedAnchors === key) return;
  renderedAnchors = key;
  const focused = anchorList.contains(document.activeElement) && document.activeElement.dataset;
  const cards = rooms.map(anchorCard);
  anchorList.replaceChildren(...(cards.length ? cards : [element('p', 'empty', '暂无监控主播。')]));
  if (focused?.anchorControl) {
    [...anchorList.querySelectorAll('button[data-anchor-control]')].find(button =>
      button.dataset.roomId === focused.roomId && button.dataset.anchorControl === focused.anchorControl)
      ?.focus({ preventScroll: true });
  }
}

function renderMonitoringSwitch() {
  monitoringSwitch.disabled = monitoringEnabled === undefined;
  monitoringSwitch.setAttribute('aria-checked', String(monitoringEnabled === true));
  monitoringSwitch.setAttribute('aria-busy', String(monitoringPending));
  if (monitoringPending) monitoringSwitch.setAttribute('aria-disabled', 'true');
  else monitoringSwitch.removeAttribute('aria-disabled');
}

async function saveMonitoring(path, enabled) {
  const response = await fetch(new URL(path, import.meta.url), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const result = await response.json();
  if (typeof result.enabled !== 'boolean') throw new Error('监控状态无效');
  return result.enabled;
}

function withoutLiveData(room) {
  return { ...room, active: null, live: false, offline: false };
}

async function toggleMasterMonitoring() {
  if (monitoringEnabled === undefined || monitoringPending) return;
  monitoringPending = true;
  monitoringError.hidden = true;
  renderMonitoringSwitch();
  try {
    monitoringEnabled = await saveMonitoring('./api/monitoring', !monitoringEnabled);
    renderAnchors(anchorRooms.map(withoutLiveData));
  } catch {
    monitoringError.hidden = false;
    return;
  } finally {
    monitoringPending = false;
    renderMonitoringSwitch();
  }
  void load();
}

async function toggleMonitoring(roomId) {
  const room = anchorRooms.find(entry => entry.roomId === roomId);
  if (!room || monitoringRequests.has(roomId)) return;
  monitoringRequests.add(roomId);
  monitoringErrors.delete(roomId);
  renderAnchors(anchorRooms);
  try {
    const enabled = await saveMonitoring('./api/rooms/' + encodeURIComponent(roomId) + '/monitoring', room.enabled === false);
    anchorRooms = anchorRooms.map(entry => entry.roomId === roomId
      ? { ...withoutLiveData(entry), enabled }
      : entry);
  } catch {
    monitoringErrors.add(roomId);
    return;
  } finally {
    monitoringRequests.delete(roomId);
    renderAnchors(anchorRooms);
  }
  void load();
}

function openRemoveDialog(roomId) {
  const room = anchorRooms.find(entry => entry.roomId === roomId);
  if (!room) return;
  removeForm.dataset.roomId = roomId;
  removeDescription.textContent = `删除「${roomLabel(room)}」后会立即停止监控。历史保留 ${historyRetentionDays} 天，期间重新添加可保留原有记录。`;
  removeError.textContent = '';
  removeDialog.showModal();
}

removeCancel.addEventListener('click', () => removeDialog.close());
removeDialog.addEventListener('cancel', event => {
  if (removeSubmit.disabled) event.preventDefault();
});
removeForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (removeSubmit.disabled) return;
  const { roomId } = removeForm.dataset;
  removeSubmit.disabled = removeCancel.disabled = true;
  removeError.textContent = '';
  try {
    const response = await fetch(new URL('./api/rooms/' + encodeURIComponent(roomId), import.meta.url), {
      method: 'DELETE',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok && response.status !== 404) throw new Error('HTTP ' + response.status);
    removeDialog.close();
    monitoringErrors.delete(roomId);
    renderAnchors(anchorRooms.filter(room => room.roomId !== roomId));
    document.querySelector('#add-anchor').focus({ preventScroll: true });
    void load();
  } catch {
    removeError.textContent = '删除失败，请重试。';
  } finally {
    removeSubmit.disabled = removeCancel.disabled = false;
  }
});

function updateTimers() {
  if (!timerClock) return;
  const now = timerClock.sampledAt + (performance.now() - timerClock.receivedAt);
  for (const timer of anchorList.querySelectorAll('[data-target]')) {
    const target = Number(timer.dataset.target);
    const seconds = Math.max(0, timer.dataset.direction === 'down'
      ? Math.ceil((target - now) / 1000)
      : Math.floor((now - target) / 1000));
    const value = String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
    if (timer.textContent !== value) timer.textContent = value;
  }
}

function renderSessions(sessions) {
  const key = JSON.stringify([roomFilter.value, sessions]);
  if (renderedSessions === key) return;
  renderedSessions = key;

  total.textContent = sessions.length;
  active.textContent = sessions.filter(session => !session.endedAt).length;
  settled.textContent = sessions.reduce(
    (sum, session) => sum + session.rounds.filter(round => round.settledAt).length, 0,
  );
  if (!sessions.length) {
    sessionList.replaceChildren(element(
      'p', 'empty', roomFilter.value ? '这个直播间暂无连麦记录。' : '暂无连麦记录。检测到连麦后会自动更新。',
    ));
    return;
  }

  const open = new Set([...sessionList.querySelectorAll('details[open]')].map(node => node.dataset.sessionId));
  const focused = document.activeElement?.closest('details')?.dataset.sessionId;
  const entries = sessions.map(session => sessionCard(session, open.has(String(session.id))));
  sessionList.replaceChildren(...entries);
  entries.find(entry => entry.dataset.sessionId === focused)?.querySelector('summary').focus({ preventScroll: true });
}

async function getJson(path, signal) {
  const response = await fetch(new URL(path, import.meta.url), { signal });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.json();
}

function showCookieStatus(configured) {
  cookieConfigured = configured;
  cookieStatus.textContent = configured ? '已配置 Cookie' : '等待配置 Cookie，直播采集已暂停';
  cookieClear.disabled = !configured;
}

async function saveCookie(cookie) {
  if (cookieSubmit.disabled) return;
  cookieRead?.abort();
  cookieError.textContent = '';
  cookieInput.readOnly = cookieClose.disabled = cookieClear.disabled = cookieSubmit.disabled = true;
  cookieSubmit.textContent = '正在应用…';
  try {
    const response = await fetch(new URL(cookiePath, import.meta.url), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cookie }),
      signal: AbortSignal.timeout(15_000),
    });
    const result = await response.json();
    if (!response.ok) {
      cookieError.textContent = result.error || '无法保存 Cookie，请重试。';
      return;
    }
    cookieForm.reset();
    showCookieStatus(result.configured);
    if (result.configured) cookieStatus.textContent = '已保存 Cookie，采集会话已更新。';
    void load();
  } catch {
    cookieError.textContent = '无法确认 Cookie 是否已保存，请重新打开设置查看状态。';
  } finally {
    cookieInput.readOnly = cookieClose.disabled = cookieSubmit.disabled = false;
    cookieClear.disabled = !cookieConfigured;
    cookieSubmit.textContent = '保存';
  }
}

async function load({ queryChanged = false, automatic = false } = {}) {
  currentRequest?.abort();
  const request = new AbortController();
  currentRequest = request;
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  status.setAttribute('aria-live', automatic ? 'off' : 'polite');
  if (queryChanged) {
    renderedSessions = undefined;
    sessionList.replaceChildren();
    total.textContent = active.textContent = settled.textContent = '—';
    status.textContent = '正在加载记录…';
  }
  anchorList.setAttribute('aria-busy', 'true');
  sessionList.setAttribute('aria-busy', 'true');
  refreshButton.disabled = true;
  const params = new URLSearchParams({ limit: limitFilter.value });
  if (roomFilter.value) params.set('roomId', roomFilter.value);

  try {
    const [roomData, { sessions }] = await Promise.all([
      getJson('./api/rooms', signal).then(data => ({ ...data, receivedAt: performance.now() })),
      getJson('./api/sessions?' + params, signal),
    ]);
    if (currentRequest !== request) return;
    const { rooms, removedHistoryRooms, sampledAt, receivedAt, monitoringEnabled: masterEnabled } = roomData;
    historyRetentionDays = roomData.historyRetentionDays;
    monitoringEnabled = masterEnabled !== false;
    cookieRequired.hidden = roomData.douyinCookieConfigured !== false;
    renderMonitoringSwitch();
    renderRooms(rooms, removedHistoryRooms);
    renderAnchors(rooms);
    if (Number.isFinite(sampledAt)) timerClock = { sampledAt, receivedAt };
    updateTimers();
    if (roomFilter.value !== (params.get('roomId') ?? '')) {
      void load({ queryChanged: true });
      return;
    }
    renderSessions(sessions);
    status.classList.remove('status-error');
    status.textContent = '更新于 ' + clock.format(new Date());
  } catch (error) {
    if (currentRequest !== request || error.name === 'AbortError') return;
    status.classList.add('status-error');
    status.textContent = renderedAnchors !== undefined
      ? '刷新失败，主播卡片显示上次读取的状态。'
      : '暂时无法读取主播状态和记录，请稍后刷新。';
  } finally {
    if (currentRequest === request) {
      anchorList.setAttribute('aria-busy', 'false');
      sessionList.setAttribute('aria-busy', 'false');
      refreshButton.disabled = false;
    }
  }
}

refreshButton.addEventListener('click', () => { void load(); });
cookieButton.addEventListener('click', async () => {
  cookieConfigured = undefined;
  cookieClear.disabled = true;
  cookieStatus.textContent = '正在读取设置…';
  cookieError.textContent = '';
  cookieDialog.showModal();
  const request = new AbortController();
  cookieRead = request;
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
    const { configured } = await getJson(cookiePath, signal);
    if (!request.signal.aborted) showCookieStatus(configured);
  } catch {
    if (!request.signal.aborted) cookieStatus.textContent = '暂时无法读取配置状态。';
  }
});
cookieForm.addEventListener('submit', event => {
  event.preventDefault();
  const value = cookieInput.value.trim();
  if (value) void saveCookie(value);
  else {
    cookieError.textContent = '请粘贴 Cookie 值。';
    cookieInput.focus();
  }
});
cookieClear.addEventListener('click', () => { void saveCookie(''); });
cookieClose.addEventListener('click', () => cookieDialog.close());
cookieDialog.addEventListener('cancel', event => {
  if (cookieSubmit.disabled) event.preventDefault();
});
cookieDialog.addEventListener('close', () => {
  cookieRead?.abort();
  cookieForm.reset();
});
addAnchorButton.addEventListener('click', () => {
  anchorForm.reset();
  anchorFormError.textContent = '';
  anchorAddResult.textContent = '';
  anchorDialog.showModal();
});
anchorCancel.addEventListener('click', () => anchorDialog.close());
anchorDialog.addEventListener('cancel', event => {
  if (anchorSubmit.disabled) event.preventDefault();
});
anchorForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (anchorSubmit.disabled) return;

  const input = anchorInput.value.trim();
  if (!input) {
    anchorFormError.textContent = '请输入抖音号、主播主页或直播间链接。';
    anchorInput.focus();
    return;
  }

  anchorFormError.textContent = '';
  anchorInput.readOnly = anchorCancel.disabled = anchorSubmit.disabled = true;
  anchorSubmit.textContent = '正在添加…';
  try {
    const response = await fetch(new URL('./api/rooms', import.meta.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input }),
      signal: AbortSignal.timeout(40_000),
    });
    const result = await response.json();
    if (!response.ok) {
      anchorFormError.textContent = result.error || '暂时无法添加主播，请重试。';
      return;
    }
    const name = result.anchor || result.roomId;
    anchorDialog.close();
    anchorAddResult.textContent = result.duplicate ? name + '已在监控列表中。'
      : result.pending ? '已添加 ' + name + '，等待抖音返回主播资料。' : '已添加 ' + name + '。';
    void load();
  } catch {
    anchorFormError.textContent = '暂时无法添加主播，请重试。';
  } finally {
    anchorInput.readOnly = anchorCancel.disabled = anchorSubmit.disabled = false;
    anchorSubmit.textContent = '添加';
    if (anchorDialog.open) anchorInput.focus();
  }
});
monitoringSwitch.addEventListener('click', () => { void toggleMasterMonitoring(); });
anchorList.addEventListener('click', event => {
  const control = event.target.closest('button[data-anchor-control]');
  if (!control) return;
  const { roomId, anchorControl } = control.dataset;
  if (anchorControl === 'monitoring') {
    void toggleMonitoring(roomId);
    return;
  }
  if (anchorControl === 'remove') {
    openRemoveDialog(roomId);
    return;
  }
  if (roomFilter.value !== roomId) {
    roomFilter.value = roomId;
    void load({ queryChanged: true });
  }
  roomFilter.focus();
});
roomFilter.addEventListener('change', () => { void load({ queryChanged: true }); });
limitFilter.addEventListener('change', () => { void load({ queryChanged: true }); });
setInterval(updateTimers, 250);
setInterval(() => {
  if (document.visibilityState === 'visible' && !refreshButton.disabled) void load({ automatic: true });
}, 15000);
void load();
