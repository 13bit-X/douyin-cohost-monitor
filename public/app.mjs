import { readAvatar } from './douyin-avatar.mjs';

const roomFilter = document.querySelector('#room-filter');
const limitFilter = document.querySelector('#limit-filter');
const refreshButton = document.querySelector('#refresh');
const status = document.querySelector('#status');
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

function personName(name, avatarUrl, className) {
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

  person.append(avatar, element('span', 'person-text', name));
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
  const value = element('dd');
  value.append(content);
  item.append(element('dt', '', label), value);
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
  const anchor = personName(host.name, host.avatarUrl, 'session-anchor');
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

function renderRooms(rooms) {
  const options = rooms.map(room => [room.roomId, roomLabel(room)]);
  const key = JSON.stringify(options);
  if (renderedRoomOptions === key) return;
  renderedRoomOptions = key;
  const selected = roomFilter.value;
  roomFilter.replaceChildren(new Option('全部直播间', ''));
  for (const [id, text] of options) roomFilter.add(new Option(text, id));
  if (selected && !options.some(([id]) => id === selected)) {
    roomFilter.add(new Option('直播间 ' + selected, selected));
  }
  roomFilter.value = selected;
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
  sessionList.setAttribute('aria-busy', 'true');
  refreshButton.disabled = true;
  const params = new URLSearchParams({ limit: limitFilter.value });
  if (roomFilter.value) params.set('roomId', roomFilter.value);

  try {
    const [{ rooms }, { sessions }] = await Promise.all([
      getJson('./api/rooms', signal),
      getJson('./api/sessions?' + params, signal),
    ]);
    if (currentRequest !== request) return;
    renderRooms(rooms);
    renderSessions(sessions);
    status.classList.remove('status-error');
    status.textContent = '更新于 ' + clock.format(new Date());
  } catch (error) {
    if (currentRequest !== request || error.name === 'AbortError') return;
    status.classList.add('status-error');
    status.textContent = sessionList.childElementCount
      ? '刷新失败，当前显示上次读取的记录。'
      : '暂时无法读取记录，请稍后刷新。';
  } finally {
    if (currentRequest === request) {
      sessionList.setAttribute('aria-busy', 'false');
      refreshButton.disabled = false;
    }
  }
}

refreshButton.addEventListener('click', () => { void load(); });
roomFilter.addEventListener('change', () => { void load({ queryChanged: true }); });
limitFilter.addEventListener('change', () => { void load({ queryChanged: true }); });
setInterval(() => {
  if (document.visibilityState === 'visible' && !refreshButton.disabled) void load({ automatic: true });
}, 15000);
void load();
