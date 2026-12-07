import { readAvatar } from './douyin-avatar.mjs';
import { isRoomId, roomUrl } from './douyin-room.mjs';

const roomFilter = document.querySelector('#room-filter');
const limitFilter = document.querySelector('#limit-filter');
const pagination = document.querySelector('#history-pagination');
const previousPage = document.querySelector('#history-prev');
const nextPage = document.querySelector('#history-next');
const pageLabel = document.querySelector('#history-page');
const historyFilterStatus = document.querySelector('#history-filter-status');
const refreshButton = document.querySelector('#refresh');
const addAnchorButton = document.querySelector('#add-anchor');
const anchorDialog = document.querySelector('#anchor-dialog');
const anchorForm = document.querySelector('#anchor-form');
const anchorDialogTitle = document.querySelector('#anchor-dialog-title');
const anchorEntryHint = document.querySelector('#anchor-entry-hint');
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
const currentAnchors = document.querySelector('#current-anchors');
const offlineAnchors = document.querySelector('#offline-anchors');
const offlineSummary = document.querySelector('#offline-anchors-summary');
const offlineCards = document.querySelector('#offline-anchor-cards');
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
const calendarDate = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  dateStyle: 'medium',
});
const scoreFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 20 });
const entryProblems = {
  mismatch: ['房主不符', '入口已指向其他主播。'],
  unverified: ['身份待核实', '暂时无法核实这个入口的主播身份。'],
  network_error: ['网络异常', '网络连接异常，正在重试。'],
  unavailable: ['读取失败', '暂时无法读取直播间，正在重试。'],
};

let currentRequest;
let renderedSessions;
let appliedFilters = { roomId: roomFilter.value, limit: limitFilter.value };
let pageCursors = [''];
let nextCursor;
let renderedRoomOptions;
let renderedAnchors;
let timerClock;
let pkExpiresAt = Infinity;
let anchorRooms = [];
let editingAnchor;
let monitoringEnabled;
let monitoringPending = false;
let historyRetentionDays;
let cookieConfigured;
let cookieRead;
let cookieQueryBlockedUntil;
let cookieStatusMessage;
let refreshPending = false;
let refreshTimer;
let reconciliationTimer;
let liveEvents;
let reconnectTimer;
let liveConnected = false;
let reconnecting = false;
let connectionGeneration = 0;
const monitoringRequests = new Set();
const monitoringErrors = new Set();
const cardKeys = new WeakMap();

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function updateCard(current, key, create) {
  if (current && cardKeys.get(current) === key) return current;
  const card = create();
  cardKeys.set(card, key);
  return card;
}

function renderCards(list, cards) {
  const retained = new Set(cards);
  for (const child of [...list.children]) {
    if (!retained.has(child)) child.remove();
  }
  let next = list.firstElementChild;
  for (const card of cards) {
    if (card === next) next = card.nextElementSibling;
    else list.insertBefore(card, next);
  }
}

function timeNode(value, format = timestamp) {
  if (value == null) return document.createTextNode('未获取');
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return document.createTextNode('未获取');
  const node = element('time', '', format.format(date));
  node.dateTime = date.toISOString();
  return node;
}

function roomLabel(room) {
  const entryId = room?.entryId ?? room?.roomId;
  return room?.anchor || (entryId ? '直播间 ' + entryId : '主播待识别');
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
  const identified = participants.find(person => room.ownerId
    ? person.id === room.ownerId : person.roomId && person.roomId === room.roomId);
  if (identified) return identified;
  const legacy = uniquePersonByName(participants, room.anchor);
  return legacy && !legacy.roomId && (!room.ownerId || !legacy.id) ? legacy : undefined;
}

function personForScore(participants, score) {
  const identified = participants.find(person => score.id && person.id === score.id);
  if (identified) return identified;
  const legacy = uniquePersonByName(participants, score.name);
  return legacy && (!score.id || !legacy.id) ? legacy : undefined;
}

const fullNamePopover = element('div', 'full-name-popover');
fullNamePopover.popover = 'auto';
document.body.append(fullNamePopover);
let fullNameSource;
window.addEventListener('scroll', positionFullName, { passive: true });
window.addEventListener('resize', positionFullName);

function revealFullName(label) {
  if (fullNamePopover.matches(':popover-open')) fullNamePopover.hidePopover();
  fullNameSource = label;
  fullNamePopover.textContent = label.textContent;
  fullNamePopover.showPopover({ source: label });
}

function positionFullName() {
  if (!fullNamePopover.matches(':popover-open')) return;
  const bounds = fullNameSource.getBoundingClientRect();
  if (!fullNameSource.isConnected || bounds.bottom <= 0 || bounds.top >= window.innerHeight) {
    fullNamePopover.hidePopover();
    return;
  }
  const left = Math.min(bounds.left, document.documentElement.clientWidth - fullNamePopover.offsetWidth - 8);
  const top = bounds.bottom + fullNamePopover.offsetHeight + 8 > window.innerHeight
    ? bounds.top - fullNamePopover.offsetHeight - 4 : bounds.bottom + 4;
  fullNamePopover.style.left = Math.max(8, left) + 'px';
  fullNamePopover.style.top = Math.max(8, top) + 'px';
}

function personName(name, avatarUrl, { className, roomId, liveRoomId, history = false } = {}) {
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
  const label = element(url ? 'a' : history ? 'button' : 'span', 'person-text', name);
  if (history) label.title = name;
  if (url) {
    label.href = url;
    label.target = '_blank';
    label.rel = 'noopener noreferrer';
  } else if (history) {
    label.type = 'button';
    label.addEventListener('click', (event) => {
      event.preventDefault();
      revealFullName(label);
      positionFullName();
    });
  }
  person.append(avatar, label);
  return person;
}

function historyRoomName(room, person) {
  const verifiedParticipant = room?.ownerId && room.ownerId === person?.id;
  return {
    name: room?.anchor || person?.name || roomLabel(room),
    avatarUrl: person?.avatarUrl,
    roomId: publicRoomId(room),
    liveRoomId: room?.entryId === null && !verifiedParticipant ? undefined : person?.liveRoomId,
  };
}

function showPeople(session) {
  const primary = primaryRoom(session);
  const participants = session.participants;
  const hostPerson = personForRoom(participants, primary);
  const host = historyRoomName(primary, hostPerson);
  const listed = new Set(hostPerson ? [hostPerson] : []);
  const peers = [];
  for (const room of session.rooms) {
    if (room === primary) continue;
    const person = personForRoom(participants, room);
    if (person) listed.add(person);
    peers.push(historyRoomName(room, person));
  }
  for (const person of participants) {
    if (listed.has(person)) continue;
    peers.push({
      name: person.name || roomLabel(person),
      avatarUrl: person.avatarUrl,
      roomId: publicRoomId(person),
      liveRoomId: person.liveRoomId,
    });
  }
  return { host, peers, primary, hostPerson };
}

function publicRoomId(person) {
  return person?.entryId === null ? undefined : person?.entryId ?? person?.roomId;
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

function compareScores(left, right) {
  const a = typeof left === 'string' ? BigInt(left) : left;
  const b = typeof right === 'string' ? BigInt(right) : right;
  if (a > b) return 1;
  if (a < b) return -1;
  return 0;
}

function scoreList(entries, participants, { grouped = false, ranked = false } = {}) {
  const list = element(ranked ? 'ol' : 'ul', 'scores');
  let previousScore;
  let rank = 0;
  for (const [position, [index, score]] of entries.entries()) {
    const person = personForScore(participants, score);
    const linkedPerson = score.id && person?.id === score.id ? person : undefined;
    const nickname = score.name || person?.name;
    const name = nickname || '参与方 ' + (index + 1);
    const missing = score.score == null;
    const value = missing ? '未获取' : scoreFormat.format(score.score);
    const showTeamScore = !grouped && score.teamScore != null;
    const summary = showTeamScore ? value + ' · 队伍 ' + scoreFormat.format(score.teamScore) : value;
    const item = element('li', 'score');
    const personLabel = element('span', 'score-person');
    if (ranked) {
      if (!missing && (previousScore == null || compareScores(previousScore, score.score) !== 0)) rank = position + 1;
      if (!missing) previousScore = score.score;
      personLabel.append(element('span', 'score-rank', missing ? '' : rank + '.'));
    }
    personLabel.append(personName(name, score.avatarUrl || person?.avatarUrl, {
      history: true,
      roomId: publicRoomId(linkedPerson),
      liveRoomId: linkedPerson?.liveRoomId,
    }));
    const points = element('span', missing && !showTeamScore ? 'score-value score-value-missing' : 'score-value', summary);
    points.title = summary;
    item.append(personLabel, points);
    list.append(item);
  }
  return list;
}

function roundScores(scores, participants, host) {
  const teams = new Map();
  const unassigned = [];
  for (const entry of scores.entries()) {
    const [, score] = entry;
    if (score.team == null) {
      unassigned.push(entry);
      continue;
    }
    if (!teams.has(score.team)) teams.set(score.team, []);
    teams.get(score.team).push(entry);
  }
  if (!teams.size) {
    unassigned.sort(([, a], [, b]) => {
      if (a.score == null) return b.score == null ? 0 : 1;
      return b.score == null ? -1 : compareScores(b.score, a.score);
    });
    return scoreList(unassigned, participants, { ranked: true });
  }

  const identified = scores.find(score => host.id && score.id === host.id);
  const byName = uniquePersonByName(scores, host.name);
  const hostScore = identified ?? (byName && (!host.id || !byName.id) ? byName : undefined);
  const hostTeam = hostScore?.team;
  const orderedTeams = Array.from(teams, ([team, entries]) => {
    const totals = entries.map(([, score]) => score.teamScore).filter(total => total != null);
    const [total] = totals;
    const conflict = totals.some(other => compareScores(total, other) !== 0);
    return { team, entries, total, conflict };
  }).sort((a, b) => Number(b.team === hostTeam) - Number(a.team === hostTeam)
    || String(a.team).localeCompare(String(b.team), 'zh-CN', { numeric: true }));

  let winningTotal;
  let tied = false;
  if (!unassigned.length && orderedTeams.length > 1 && orderedTeams.every(team => team.total != null && !team.conflict)) {
    winningTotal = orderedTeams.reduce((best, { total }) => compareScores(total, best) > 0 ? total : best, orderedTeams[0].total);
    tied = orderedTeams.filter(({ total }) => compareScores(total, winningTotal) === 0).length > 1;
  }

  const groups = element('div', 'score-groups');
  for (const [index, { team, entries, total, conflict }] of orderedTeams.entries()) {
    const group = element('section', 'score-team');
    const header = element('div', 'score-team-header');
    const heading = element('h4', '', '队伍 ' + (hostTeam == null ? team : index + 1));
    if (winningTotal != null) {
      const won = compareScores(total, winningTotal) === 0;
      const label = won ? (tied ? '平' : '胜') : '负';
      const outcome = element('span', 'score-outcome', label);
      outcome.dataset.result = label;
      heading.append(' ', outcome);
    }
    header.append(heading);
    const tally = element('span', 'score-team-total');
    const confirmed = !conflict && total != null;
    const value = confirmed ? scoreFormat.format(total) : conflict ? '待确认' : '未获取';
    tally.append('总分 ', element('strong', confirmed ? 'score-value' : 'score-value score-value-missing', value));
    header.append(tally);
    group.append(header, scoreList(entries, participants, { grouped: true }));
    groups.append(group);
  }
  if (unassigned.length) {
    const group = element('section', 'score-team score-team-unassigned');
    const header = element('div', 'score-team-header');
    header.append(element('h4', '', '队伍未识别'));
    group.append(header, scoreList(unassigned, participants));
    groups.append(group);
  }
  return groups;
}

function roundKind(round) {
  if (round.mode !== 'PK') return round.mode;
  if (round.scores.some(score => score.team != null)) return '组队 PK';
  if (round.scores.length > 2) return '多人 PK';
  return round.scores.length === 2 ? '双人 PK' : 'PK';
}

function durationLabel(milliseconds) {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return minutes ? minutes + ' 分 ' + String(remainder).padStart(2, '0') + ' 秒' : remainder + ' 秒';
}

function roundCard(round, index, kind, endedAt, participants, host) {
  const card = element('li', 'history-round');
  card.append(element('h3', '', '第 ' + (index + 1) + ' 轮 · ' + kind));
  const timing = element('p', 'round-meta');
  if (round.settledAt) {
    timing.append(timeNode(round.settledAt, clock), ' 结算');
    if (round.startedAt) timing.append(' · ', durationLabel(Date.parse(round.settledAt) - Date.parse(round.startedAt)));
  } else if (round.startedAt) {
    timing.append(timeNode(round.startedAt, clock), ' 开始');
  }
  if (timing.childNodes.length) card.append(timing);
  if (!round.scores.length) {
    const note = round.settledAt ? '结算比分未获取' : endedAt ? '结算未采集' : '等待结算';
    card.append(element('p', 'round-note', note));
    return card;
  }

  card.append(roundScores(round.scores, participants, host));
  return card;
}

function sessionTiming(session) {
  const start = session.startedAt || session.firstSeenAt;
  const date = element('span', 'session-date');
  if (!session.startedAt) date.append('首次发现 ');
  date.append(timeNode(start));
  if (session.endedAt) {
    const sameDate = calendarDate.format(new Date(start)) === calendarDate.format(new Date(session.endedAt));
    date.append('–', timeNode(session.endedAt, sameDate ? clock : timestamp));
  }
  const startTime = Date.parse(start);
  if (Number.isFinite(startTime)) {
    const elapsed = element('span', '', durationLabel((session.endedAt ? Date.parse(session.endedAt) : Date.now()) - startTime));
    if (!session.endedAt) elapsed.dataset.sessionStart = startTime;
    date.append(' · ', session.startedAt ? '' : '已观测 ', elapsed);
  }
  return date;
}

function sessionCard(session, open) {
  const { host, peers, primary, hostPerson } = showPeople(session);
  const kinds = session.rounds.map(roundKind);
  const hasRounds = kinds.length > 0;
  const entry = element(hasRounds ? 'details' : 'article', 'session');
  entry.dataset.sessionId = session.id;
  if (hasRounds) entry.open = open;

  const summary = element(hasRounds ? 'summary' : 'header', 'session-summary');
  const people = element('span', 'session-people');
  people.append(personName(host.name, host.avatarUrl, { ...host, className: 'session-anchor', history: true }));
  for (const peer of peers) people.append(personName(peer.name, peer.avatarUrl, { ...peer, history: true }));
  if (!peers.length) people.append(element('span', 'session-unknown', '对方待识别'));

  const chips = element('span', 'session-tags');
  if (!session.endedAt) chips.append(element('span', 'chip chip-active', '进行中'));
  const hasSpecificPK = kinds.some(kind => kind !== 'PK' && kind.endsWith(' PK'));
  for (const kind of new Set(hasRounds ? kinds : [session.kind])) {
    if (kind !== 'PK' || !hasSpecificPK) {
      chips.append(element('span', kind === '普通连麦' ? 'chip' : 'chip chip-pk', kind));
    }
  }
  summary.append(people, chips, sessionTiming(session));
  entry.append(summary);
  if (hasRounds) {
    const rounds = element('ol', 'round-list');
    rounds.setAttribute('aria-label', '逐轮比分');
    const hostIdentity = { id: hostPerson?.id, name: hostPerson?.name || primary?.anchor };
    session.rounds.forEach((round, index) =>
      rounds.append(roundCard(round, index, kinds[index], session.endedAt, session.participants, hostIdentity)));
    entry.append(rounds);
  }
  return entry;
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

function anchorCard(room, actionsOpen) {
  const enabled = room.enabled !== false;
  const paused = monitoringEnabled === false || !enabled;
  const watching = !paused && cookieRequired.hidden;
  const entryProblem = entryProblems[room.entryState];
  const retrying = room.entryState === 'unavailable' || room.entryState === 'network_error';
  const lastStatusKnown = room.live || room.active || room.offline;
  const entryBlocksStatus = entryProblem && (!retrying || !lastStatusKnown);
  const card = element('article', 'anchor-card');
  card.dataset.roomId = room.roomId;
  const live = watching && !entryBlocksStatus && (room.live || room.active);
  const offline = watching && !entryBlocksStatus && room.offline;
  card.dataset.broadcast = live ? 'live' : offline ? 'offline' : 'unknown';
  const name = element('h2', 'anchor-name');
  const entryId = room.entryState === 'mismatch' || room.identityUnverified ? undefined : room.entryId ?? room.roomId;
  const identity = personName(roomLabel(room), room.avatarUrl, { roomId: entryId });
  if (watching && !entryBlocksStatus && room.live) {
    const avatar = identity.firstElementChild;
    const frame = element('span', 'live-avatar');
    avatar.replaceWith(frame);
    frame.append(avatar, element('span', 'live-avatar-label', '直播'));
  }
  name.append(identity);
  let badge;
  if (!watching) {
    badge = element('span', 'chip anchor-state', paused ? '已暂停' : '等待 Cookie');
  } else if (entryBlocksStatus) {
    badge = element('span', 'chip anchor-state anchor-entry-state', entryProblem[0]);
  } else if (room.active) {
    badge = element('span', 'chip anchor-state ' + (room.mode ? 'chip-pk' : 'chip-active'),
      room.mode ? room.mode + '中' : '连麦中');
  } else {
    badge = element('span', 'chip anchor-state', room.offline ? '未开播' : room.active === false ? '未连麦' : '等待观测');
  }
  const header = element('div', 'anchor-header');
  header.append(name, badge);
  card.append(header);
  const problem = entryProblem && (!retrying || watching) && element('p', 'anchor-entry-problem', room.identityUnverified
    ? '旧历史无法核实主播身份，保留供查看。请通过「添加主播」新建监控。'
    : entryProblem[1] + (retrying && lastStatusKnown ? '上次确认的直播状态可能已过期。' : ''));
  if (problem) card.append(problem);

  if (watching && !entryBlocksStatus && room.active) {
    const details = element('dl', 'anchor-details');
    const peers = element('ul', 'anchor-peers');
    for (const peer of room.peers ?? []) {
      const item = element('li');
      const name = peer.name || (peer.roomId ? roomLabel(peer) : '主播 ' + peer.id);
      item.append(personName(name, peer.avatarUrl, { roomId: publicRoomId(peer), liveRoomId: peer.liveRoomId }));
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
  const edit = element('button', 'anchor-entry', '更换入口');
  edit.type = 'button';
  edit.dataset.roomId = room.roomId;
  edit.dataset.anchorControl = 'entry';
  edit.setAttribute('aria-label', '更换入口，' + roomLabel(room));
  edit.setAttribute('aria-haspopup', 'dialog');
  const remove = element('button', 'anchor-remove', '删除');
  remove.type = 'button';
  remove.dataset.roomId = room.roomId;
  remove.dataset.anchorControl = 'remove';
  remove.setAttribute('aria-label', '删除' + roomLabel(room) + '的监控');
  remove.setAttribute('aria-haspopup', 'dialog');
  const actions = element('details', 'anchor-actions');
  actions.open = actionsOpen;
  actions.dataset.roomId = room.roomId;
  const more = element('summary', 'anchor-more', '更多');
  more.dataset.roomId = room.roomId;
  more.dataset.anchorControl = 'more';
  more.setAttribute('aria-label', roomLabel(room) + '的更多操作');
  const options = element('div', 'anchor-action-options');
  if (room.entryState === 'mismatch') problem.append(' ', edit);
  else if (!room.identityUnverified) options.append(edit);
  options.append(remove);
  actions.append(more, options);
  footer.append(monitor, history, actions);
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
  const activeControl = document.activeElement;
  const focusedCard = activeControl?.closest('.anchor-card');
  const firstOfflineRoom = offlineCards.firstElementChild?.dataset.roomId;
  const currentCards = new Map([...anchorList.querySelectorAll('.anchor-card')].map(card => [card.dataset.roomId, card]));
  const cards = rooms.map(({ lastSeenAt, ...room }) => {
    const current = currentCards.get(room.roomId);
    const key = JSON.stringify([monitoringEnabled, cookieRequired.hidden, room,
      monitoringRequests.has(room.roomId), monitoringErrors.has(room.roomId)]);
    return updateCard(current, key, () => anchorCard(room, current?.querySelector('.anchor-actions')?.open));
  });
  const { live = [], offline = [], unknown = [] } = Object.groupBy(cards, card => card.dataset.broadcast);
  renderCards(currentAnchors, cards.length ? [...live, ...unknown] : [element('p', 'empty', '暂无监控主播。')]);
  renderCards(offlineCards, offline);
  offlineAnchors.hidden = !offline.length;
  offlineSummary.textContent = '未开播（' + offline.length + '）';
  if (activeControl === offlineSummary && offlineAnchors.hidden) {
    (findAnchorControl(firstOfflineRoom, 'more') ?? addAnchorButton).focus({ preventScroll: true });
  }
  if (focusedCard && (document.activeElement !== activeControl || !activeControl.getClientRects().length)) {
    const roomId = focusedCard.dataset.roomId;
    const replacement = cards.find(card => card.dataset.roomId === roomId);
    if (replacement?.dataset.broadcast === 'offline' && !offlineAnchors.open) {
      offlineSummary.focus({ preventScroll: true });
      return;
    }
    if (activeControl.dataset.anchorControl) {
      focusAnchorControl(roomId, activeControl.dataset.anchorControl);
    } else if (activeControl.matches('a.person-text')) {
      const selector = activeControl.closest('.anchor-name') ? '.anchor-name a' : '.anchor-peers a';
      const link = replacement && [...replacement.querySelectorAll(selector)].find(link => link.href === activeControl.href);
      (link ?? replacement?.querySelector('.anchor-name a') ?? findAnchorControl(roomId, 'more'))?.focus({ preventScroll: true });
    }
  }
}

function findAnchorControl(roomId, action) {
  return [...anchorList.querySelectorAll('[data-anchor-control]')].find(control =>
    control.dataset.roomId === roomId && control.dataset.anchorControl === action);
}

function focusAnchorControl(roomId, action) {
  const control = findAnchorControl(roomId, action);
  if (!offlineAnchors.open && control && offlineCards.contains(control)) {
    offlineSummary.focus({ preventScroll: true });
    return;
  }
  const target = control?.getClientRects().length ? control : findAnchorControl(roomId, 'more');
  (target ?? addAnchorButton).focus({ preventScroll: true });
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
removeDialog.addEventListener('close', () => {
  focusAnchorControl(removeForm.dataset.roomId, 'more');
});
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
  if (cookieDialog.open && cookieQueryBlockedUntil !== undefined && Date.now() >= cookieQueryBlockedUntil) {
    cookieQueryBlockedUntil = undefined;
    cookieStatus.textContent = cookieStatusMessage;
  }
  if (!timerClock) return;
  const now = timerClock.sampledAt + (performance.now() - timerClock.receivedAt);
  if (now >= pkExpiresAt) {
    pkExpiresAt = Infinity;
    scheduleRefresh();
  }
  for (const timer of anchorList.querySelectorAll('[data-target]')) {
    const target = Number(timer.dataset.target);
    const seconds = Math.max(0, timer.dataset.direction === 'down'
      ? Math.ceil((target - now) / 1000)
      : Math.floor((now - target) / 1000));
    const value = String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
    if (timer.textContent !== value) timer.textContent = value;
  }
  for (const timer of sessionList.querySelectorAll('[data-session-start]')) {
    const value = durationLabel(now - Number(timer.dataset.sessionStart));
    if (timer.textContent !== value) timer.textContent = value;
  }
}

function renderPagination(loading = false) {
  pagination.hidden = pageCursors.length === 1 && !nextCursor;
  previousPage.disabled = loading || pageCursors.length === 1;
  nextPage.disabled = loading || !nextCursor;
  const label = '第 ' + pageCursors.length + ' 页';
  if (pageLabel.textContent !== label) pageLabel.textContent = label;
}

function matchingHistoryName(entry, replacement, label) {
  const index = [...entry.querySelectorAll('.person-text')].indexOf(label);
  const names = [...replacement.querySelectorAll('.person-text')];
  return names[index]?.textContent === label.textContent && names[index].getClientRects().length ? names[index]
    : names.find(name => name.textContent === label.textContent && name.getClientRects().length);
}

function renderSessions(sessions) {
  const key = JSON.stringify([roomFilter.value, pageCursors.length, sessions]);
  if (renderedSessions === key) return;
  renderedSessions = key;

  total.textContent = sessions.length;
  active.textContent = sessions.filter(session => !session.endedAt).length;
  settled.textContent = sessions.reduce(
    (sum, session) => sum + session.rounds.filter(round => round.settledAt).length, 0,
  );
  if (!sessions.length) {
    const message = pageCursors.length > 1 ? '本页暂无连麦记录。'
      : roomFilter.value ? '这个直播间暂无连麦记录。' : '暂无连麦记录。检测到连麦后会自动更新。';
    sessionList.replaceChildren(element('p', 'empty', message));
    return;
  }

  const currentCards = new Map([...sessionList.children].map(card => [card.dataset.sessionId, card]));
  const activeControl = document.activeElement;
  const focusedEntry = activeControl?.closest('.session');
  const popoverEntry = fullNamePopover.matches(':popover-open') ? fullNameSource.closest('.session') : null;
  const entries = sessions.map(({ channelId, notificationStatus, ...session }) => {
    const current = currentCards.get(String(session.id));
    return updateCard(current, JSON.stringify([roomFilter.value, session]), () => sessionCard(session, current?.open));
  });
  const replacement = entries.find(entry => entry.dataset.sessionId === focusedEntry?.dataset.sessionId);
  const popoverReplacement = entries.find(entry => entry.dataset.sessionId === popoverEntry?.dataset.sessionId);
  const restoreName = popoverEntry && popoverReplacement !== popoverEntry;
  if (restoreName) fullNamePopover.hidePopover();
  renderCards(sessionList, entries);
  updateTimers();
  if (replacement && document.activeElement !== activeControl) {
    const name = activeControl.matches('.person-text') && matchingHistoryName(focusedEntry, replacement, activeControl);
    (name || replacement.querySelector('summary, .person-text'))?.focus({ preventScroll: true });
  }
  if (restoreName && popoverReplacement) {
    const label = matchingHistoryName(popoverEntry, popoverReplacement, fullNameSource);
    if (label?.matches('button')) revealFullName(label);
  }
}

function visibleCard(list, ids, key) {
  const bounds = list.getBoundingClientRect();
  if (bounds.top >= 0 || bounds.bottom <= 0) return;
  const nextIds = new Set(ids.map(String));
  for (const card of list.children) {
    const id = card.dataset[key];
    if (!nextIds.has(id)) continue;
    const { top, bottom } = card.getBoundingClientRect();
    if (bottom > 0 && top < window.innerHeight) return { list, key, id, top };
  }
}

function restoreReadingPosition(position) {
  if (!position) return;
  const card = [...position.list.children].find(card => card.dataset[position.key] === position.id);
  if (!card?.getClientRects().length) return;
  const offset = card.getBoundingClientRect().top - position.top;
  if (Math.abs(offset) >= 1) window.scrollBy({ top: offset, behavior: 'instant' });
}

async function getJson(path, signal) {
  const response = await fetch(new URL(path, import.meta.url), { signal });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.json();
}

function showCookieStatus({ configured, queryBlockedUntil }, saved = false) {
  cookieConfigured = configured;
  cookieStatusMessage = configured
    ? (saved ? '已保存 Cookie，采集会话已更新。' : '已配置 Cookie。')
    : '等待配置 Cookie，直播采集已暂停';
  cookieQueryBlockedUntil = configured && queryBlockedUntil > Date.now() ? queryBlockedUntil : undefined;
  cookieStatus.textContent = cookieQueryBlockedUntil === undefined ? cookieStatusMessage :
    `${cookieStatusMessage} 抖音查询限流至 ${timestamp.format(cookieQueryBlockedUntil)}，到期自动复查。`;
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
    showCookieStatus(result, true);
    void load();
  } catch {
    cookieError.textContent = '无法确认 Cookie 是否已保存，请重新打开设置查看状态。';
  } finally {
    cookieInput.readOnly = cookieClose.disabled = cookieSubmit.disabled = false;
    cookieClear.disabled = !cookieConfigured;
    cookieSubmit.textContent = '保存';
  }
}

function scheduleRefresh(delay = 100) {
  refreshPending = true;
  if (currentRequest || refreshTimer !== undefined || document.hidden) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    if (refreshPending && !currentRequest && !document.hidden) void load({ automatic: true });
  }, delay);
}

function connectLiveUpdates() {
  if (liveEvents || document.hidden) return;
  const events = liveEvents = new EventSource(new URL('./api/events', import.meta.url));
  events.addEventListener('ready', () => {
    if (liveEvents !== events) return;
    liveConnected = true;
    connectionGeneration++;
    scheduleRefresh();
  });
  events.addEventListener('update', () => {
    if (liveEvents === events) scheduleRefresh();
  });
  events.addEventListener('error', () => {
    if (liveEvents !== events) return;
    liveConnected = false;
    if (!reconnecting) {
      reconnecting = true;
      status.setAttribute('aria-live', 'polite');
      status.classList.add('status-error');
      status.textContent = '连接中断，正在重连…';
    }
    if (events.readyState === EventSource.CLOSED) {
      // EventSource retries transport failures, but some HTTP failures close the stream.
      disconnectLiveUpdates();
      reconnectTimer = setTimeout(connectLiveUpdates, 2000);
    }
  });
}

function disconnectLiveUpdates() {
  clearTimeout(reconnectTimer);
  liveEvents?.close();
  liveEvents = undefined;
  liveConnected = false;
}

async function load({ automatic = false, cursors } = {}) {
  clearTimeout(refreshTimer);
  clearTimeout(reconciliationTimer);
  refreshTimer = undefined;
  refreshPending = false;
  currentRequest?.abort();
  const request = new AbortController();
  currentRequest = request;
  const generation = connectionGeneration;
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  status.setAttribute('aria-live', automatic && !reconnecting ? 'off' : 'polite');
  const filters = { roomId: roomFilter.value, limit: limitFilter.value };
  const filtersChanged = filters.roomId !== appliedFilters.roomId || filters.limit !== appliedFilters.limit;
  cursors = filtersChanged ? [''] : cursors ?? pageCursors;
  if (filtersChanged || !automatic) {
    historyFilterStatus.classList.remove('status-error');
    historyFilterStatus.textContent = filtersChanged ? '正在加载筛选结果…' : '';
  }
  anchorList.setAttribute('aria-busy', 'true');
  sessionList.setAttribute('aria-busy', 'true');
  if (!automatic) refreshButton.disabled = true;
  renderPagination(!automatic);
  const params = new URLSearchParams({ limit: filters.limit });
  if (filters.roomId) params.set('roomId', filters.roomId);
  const before = cursors.at(-1);
  if (before) params.set('before', before);
  let pageLoadFailed = false;
  let retryRefresh = false;
  let readingPosition;

  try {
    const [roomData, sessionData] = await Promise.all([
      getJson('./api/rooms', signal).then(data => ({ ...data, receivedAt: performance.now() })),
      getJson('./api/sessions?' + params, signal),
    ]);
    if (currentRequest !== request) return;
    const { rooms, removedHistoryRooms, sampledAt, receivedAt, monitoringEnabled: masterEnabled } = roomData;
    if (automatic) {
      const roomIds = rooms.map(room => room.roomId);
      readingPosition = visibleCard(sessionList, sessionData.sessions.map(session => session.id), 'sessionId')
        ?? visibleCard(currentAnchors, roomIds, 'roomId')
        ?? (offlineAnchors.open ? visibleCard(offlineCards, roomIds, 'roomId') : undefined);
    }
    historyRetentionDays = roomData.historyRetentionDays;
    monitoringEnabled = masterEnabled !== false;
    cookieRequired.hidden = roomData.douyinCookieConfigured !== false;
    renderMonitoringSwitch();
    renderRooms(rooms, removedHistoryRooms);
    renderAnchors(rooms);
    if (Number.isFinite(sampledAt)) timerClock = { sampledAt, receivedAt };
    // The room API keeps a PK active through the three seconds after its countdown.
    pkExpiresAt = rooms.reduce((earliest, room) => room.timer?.direction === 'down'
      ? Math.min(earliest, room.timer.target + 3001) : earliest, Infinity);
    updateTimers();
    if (roomFilter.value !== filters.roomId) {
      if (readingPosition && anchorList.contains(readingPosition.list)) restoreReadingPosition(readingPosition);
      void load({ automatic });
      return;
    }
    appliedFilters = filters;
    pageCursors = cursors;
    nextCursor = sessionData.nextCursor;
    renderSessions(sessionData.sessions);
    if (filtersChanged) historyFilterStatus.textContent = '';
    if (liveConnected && generation === connectionGeneration) reconnecting = false;
    if (!reconnecting) {
      status.classList.remove('status-error');
      status.textContent = '更新于 ' + clock.format(new Date());
    }
  } catch (error) {
    if (currentRequest !== request || error.name === 'AbortError') return;
    if (filtersChanged) {
      if ([...roomFilter.options].some(option => option.value === appliedFilters.roomId)) {
        roomFilter.value = appliedFilters.roomId;
      }
      limitFilter.value = appliedFilters.limit;
      historyFilterStatus.classList.add('status-error');
      historyFilterStatus.textContent = renderedSessions === undefined
        ? '筛选失败，请重试。' : '筛选失败，仍显示上次加载的记录。';
    }
    pageLoadFailed = !filtersChanged && cursors !== pageCursors;
    retryRefresh = automatic || reconnecting;
    if (!reconnecting) {
      status.classList.add('status-error');
      status.textContent = renderedSessions !== undefined
        ? '加载失败，继续显示上次读取的主播状态和记录。'
        : '暂时无法读取主播状态和记录，请稍后刷新。';
    }
  } finally {
    if (currentRequest === request) {
      currentRequest = undefined;
      anchorList.setAttribute('aria-busy', 'false');
      sessionList.setAttribute('aria-busy', 'false');
      refreshButton.disabled = false;
      renderPagination();
      if (pageLoadFailed) pageLabel.textContent += ' · 加载失败';
      restoreReadingPosition(readingPosition);
      positionFullName();
      // Reconcile settings and other changes that are outside the live stream.
      reconciliationTimer = setTimeout(scheduleRefresh, 15_000);
      if (refreshPending) scheduleRefresh();
      else if (retryRefresh && liveConnected) scheduleRefresh(2000);
    }
  }
}

refreshButton.addEventListener('click', () => { void load(); });
cookieButton.addEventListener('click', async () => {
  cookieConfigured = undefined;
  cookieQueryBlockedUntil = undefined;
  cookieClear.disabled = true;
  cookieStatus.textContent = '正在读取设置…';
  cookieError.textContent = '';
  cookieDialog.showModal();
  const request = new AbortController();
  cookieRead = request;
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
    const result = await getJson(cookiePath, signal);
    if (!request.signal.aborted) showCookieStatus(result);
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
function openAnchorDialog(room) {
  editingAnchor = room;
  anchorForm.reset();
  anchorFormError.textContent = '';
  anchorAddResult.textContent = '';
  anchorDialogTitle.textContent = room ? '更换采集入口' : '添加主播';
  anchorEntryHint.textContent = room
    ? '「' + roomLabel(room) + '」当前使用入口 ' + (room.entryId ?? room.roomId) + '。'
    : '';
  anchorEntryHint.hidden = !room;
  anchorSubmit.textContent = room ? '验证并保存' : '添加';
  anchorDialog.showModal();
}

addAnchorButton.addEventListener('click', () => openAnchorDialog());
anchorCancel.addEventListener('click', () => anchorDialog.close());
anchorDialog.addEventListener('close', () => {
  if (!editingAnchor) return;
  const { roomId, entryState } = editingAnchor;
  focusAnchorControl(roomId, entryState === 'mismatch' ? 'entry' : 'more');
});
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
  const room = editingAnchor;
  const failure = room ? '暂时无法更换入口，请重试。' : '暂时无法添加主播，请重试。';
  const path = room ? './api/rooms/' + encodeURIComponent(room.roomId) + '/entry' : './api/rooms';
  anchorSubmit.textContent = room ? '正在验证…' : '正在添加…';
  try {
    const response = await fetch(new URL(path, import.meta.url), {
      method: room ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input }),
      signal: AbortSignal.timeout(40_000),
    });
    const result = await response.json();
    if (!response.ok) {
      anchorFormError.textContent = result.error || failure;
      return;
    }
    const name = result.anchor || result.roomId;
    anchorDialog.close();
    anchorAddResult.textContent = room ? '已更换「' + name + '」的采集入口。'
      : result.duplicate ? name + '已在监控列表中。'
      : result.pending ? '已添加 ' + name + '，等待抖音返回主播资料。' : '已添加 ' + name + '。';
    void load();
  } catch {
    anchorFormError.textContent = failure;
  } finally {
    anchorInput.readOnly = anchorCancel.disabled = anchorSubmit.disabled = false;
    anchorSubmit.textContent = room ? '验证并保存' : '添加';
    if (anchorDialog.open) anchorInput.focus();
  }
});
monitoringSwitch.addEventListener('click', () => { void toggleMasterMonitoring(); });
document.addEventListener('click', event => {
  for (const actions of anchorList.querySelectorAll('.anchor-actions[open]')) {
    if (!actions.contains(event.target)) actions.open = false;
  }
});
anchorList.addEventListener('keydown', event => {
  const actions = event.target.closest('.anchor-actions[open]');
  if (event.key !== 'Escape' || !actions) return;
  event.preventDefault();
  actions.open = false;
  actions.querySelector('summary').focus();
});
anchorList.addEventListener('click', event => {
  const control = event.target.closest('button[data-anchor-control]');
  if (!control) return;
  const { roomId, anchorControl } = control.dataset;
  if (anchorControl === 'monitoring') {
    void toggleMonitoring(roomId);
    return;
  }
  const actions = control.closest('.anchor-actions');
  if (actions) {
    actions.open = false;
    actions.querySelector('summary').focus({ preventScroll: true });
  }
  if (anchorControl === 'remove') {
    openRemoveDialog(roomId);
    return;
  }
  if (anchorControl === 'entry') {
    const room = anchorRooms.find(anchor => anchor.roomId === roomId);
    if (room) openAnchorDialog(room);
    return;
  }
  if (roomFilter.value !== roomId) {
    roomFilter.value = roomId;
    void load();
  }
  roomFilter.focus();
});
roomFilter.addEventListener('change', () => { void load(); });
limitFilter.addEventListener('change', () => { void load(); });
previousPage.addEventListener('click', () => { void load({ cursors: pageCursors.slice(0, -1) }); });
nextPage.addEventListener('click', () => { void load({ cursors: [...pageCursors, nextCursor] }); });
setInterval(updateTimers, 250);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    // Background tabs should release their HTTP/1.1 connection slots for the active tab.
    disconnectLiveUpdates();
    return;
  }
  connectLiveUpdates();
  updateTimers();
  if (refreshPending) scheduleRefresh();
});
window.addEventListener('pagehide', disconnectLiveUpdates);
window.addEventListener('pageshow', connectLiveUpdates);
connectLiveUpdates();
void load();
