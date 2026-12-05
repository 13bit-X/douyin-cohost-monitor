import { DatabaseSync } from 'node:sqlite';
import { readAvatar } from './douyin-avatar.mjs';

const NTFY_URL = 'https://ntfy.sh/';
const MAX_HISTORY_ROWS = 500;
const MAX_CONCURRENT_NOTIFICATIONS = 3;

const asId = (value) => value == null ? '' : String(value).trim();
const asName = (value) => typeof value === 'string' ? value.trim() : '';
const asIso = (value) => value == null ? null : new Date(value).toISOString();

function asTime(value) {
  const time = typeof value === 'number' ? value : Date.parse(value ?? '');
  return Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? Math.trunc(time) : null;
}

function samePerson(first, second) {
  if (first.id && second.id) return first.id === second.id;
  if (first.roomId && second.roomId) return first.roomId === second.roomId;
  return Boolean(first.name && first.name === second.name);
}

function mergeParticipants(previous, updates) {
  for (const item of updates ?? []) {
    const person = { id: asId(item?.id), name: asName(item?.name), roomId: asId(item?.roomId) };
    for (const key of Object.keys(person)) if (!person[key]) delete person[key];
    if (!Object.keys(person).length) continue;
    const avatarUrl = readAvatar(item?.avatarUrl);
    if (avatarUrl) person.avatarUrl = avatarUrl;
    const index = previous.findIndex((known) => samePerson(known, person));
    if (index === -1) previous.push(person);
    else previous[index] = { ...previous[index], ...person };
  }
  return previous;
}

function isSourceAnchor(event, person) {
  if (event.anchorId && person.id) return person.id === event.anchorId;
  if (person.roomId) return person.roomId === event.roomId;
  return Boolean(event.anchor && person.name === event.anchor);
}

function sessionParticipants(event, previous = []) {
  const participants = mergeParticipants(previous, event.participants);
  const source = participants.find(person => isSourceAnchor(event, person));
  if (!source && !event.anchorId && !event.anchorAvatarUrl) return participants;
  return mergeParticipants(participants, [{
    id: event.anchorId || source?.id,
    name: event.anchor || source?.name,
    roomId: event.roomId,
    avatarUrl: event.anchorAvatarUrl || source?.avatarUrl,
  }]);
}

function broadcasterName(person) {
  if (person.name) return `「${person.name}」`;
  if (person.roomId) return `「直播间 ${person.roomId}」`;
  return `「主播 ${person.id}」`;
}

function notificationMessage(event, kind) {
  const participants = sessionParticipants(event);
  const source = participants.find(person => isSourceAnchor(event, person));
  const anchor = broadcasterName({ name: event.anchor || source?.name, roomId: event.roomId });
  const counterparts = participants.filter(person => !isSourceAnchor(event, person)).map(broadcasterName);
  const subject = counterparts.length ? `${anchor}与${counterparts.join('、')}` : anchor;
  return event.ongoing ? `${subject}的${kind}已在进行。` : `${subject}开始${kind}。`;
}

function mergeScores(previous, updates) {
  const numeric = value => (typeof value === 'number' && Number.isFinite(value))
    || (typeof value === 'string' && /^-?\d+$/.test(value));
  for (const item of updates ?? []) {
    const score = numeric(item?.score) ? item.score : null;
    const entry = { id: asId(item?.id), name: asName(item?.name), team: asId(item?.team) };
    for (const key of Object.keys(entry)) if (!entry[key]) delete entry[key];
    if (!Object.keys(entry).length) continue;
    if (numeric(item.teamScore)) entry.teamScore = item.teamScore;
    const index = previous.findIndex((known) => entry.id || entry.name
      ? samePerson(known, entry)
      : !known.id && !known.name && known.team === entry.team);
    if (index === -1) previous.push({ ...entry, score });
    else previous[index] = { ...previous[index], ...entry, score: score ?? previous[index].score };
  }
  return previous;
}

function createSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY,
      channel_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      started_at INTEGER,
      first_seen_at INTEGER NOT NULL,
      ended_at INTEGER,
      participants TEXT NOT NULL DEFAULT '[]'
    );
    CREATE UNIQUE INDEX IF NOT EXISTS active_sessions_channel
      ON sessions(channel_id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS sessions_history ON sessions(first_seen_at DESC, id DESC);
    CREATE TABLE IF NOT EXISTS room_status (
      room_id TEXT PRIMARY KEY,
      anchor TEXT NOT NULL,
      session_id INTEGER REFERENCES sessions(id),
      last_seen_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS room_status_session ON room_status(session_id);
    CREATE TABLE IF NOT EXISTS session_rooms (
      session_id INTEGER NOT NULL REFERENCES sessions(id),
      room_id TEXT NOT NULL,
      anchor TEXT NOT NULL,
      PRIMARY KEY(session_id, room_id)
    );
    CREATE INDEX IF NOT EXISTS session_rooms_room ON session_rooms(room_id, session_id);
    CREATE TABLE IF NOT EXISTS rounds (
      session_id INTEGER NOT NULL REFERENCES sessions(id),
      channel_id TEXT NOT NULL,
      battle_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      started_at INTEGER,
      settled_at INTEGER,
      first_seen_at INTEGER NOT NULL,
      scores TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY(channel_id, mode, battle_id)
    );
    CREATE INDEX IF NOT EXISTS rounds_session ON rounds(session_id);
    CREATE TABLE IF NOT EXISTS notifications (
      session_id INTEGER PRIMARY KEY REFERENCES sessions(id),
      status TEXT NOT NULL,
      payload TEXT NOT NULL,
      available_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS notifications_pending ON notifications(status, available_at);
    UPDATE notifications SET status = 'unknown' WHERE status = 'sending';
  `);
}

export function createMonitor({ databasePath, ntfyTopic, ntfyToken, fetchImpl = fetch, logger = console }) {
  const topic = asId(ntfyTopic);
  if (topic && !/^[a-zA-Z0-9_-]{1,64}$/.test(topic)) throw new Error('NTFY_TOPIC 格式无效');
  const db = new DatabaseSync(databasePath);
  createSchema(db);
  const queries = {
    roomStatus: db.prepare(`SELECT rs.*, s.channel_id FROM room_status rs
      LEFT JOIN sessions s ON s.id = rs.session_id WHERE rs.room_id = ?`),
    setRoomStatus: db.prepare(`INSERT INTO room_status VALUES (?, ?, ?, ?)
      ON CONFLICT(room_id) DO UPDATE SET anchor = excluded.anchor,
      session_id = excluded.session_id, last_seen_at = excluded.last_seen_at`),
    attachRoom: db.prepare(`INSERT INTO session_rooms VALUES (?, ?, ?)
      ON CONFLICT(session_id, room_id) DO UPDATE SET anchor = excluded.anchor
      WHERE excluded.anchor != ''`),
    session: db.prepare('SELECT * FROM sessions WHERE id = ?'),
    activeSession: db.prepare('SELECT * FROM sessions WHERE channel_id = ? AND ended_at IS NULL'),
    historicalSession: db.prepare(`SELECT * FROM sessions WHERE channel_id = ? AND ended_at >= ?
      AND COALESCE(started_at, first_seen_at) <= ? ORDER BY ended_at, id LIMIT 1`),
    addSession: db.prepare(`INSERT INTO sessions(channel_id, kind, started_at, first_seen_at, ended_at)
      VALUES (?, ?, ?, ?, ?) RETURNING *`),
    updateSession: db.prepare('UPDATE sessions SET participants = ?, started_at = ? WHERE id = ?'),
    endSession: db.prepare(`UPDATE sessions SET ended_at = MAX(first_seen_at, ?) WHERE id = ?
      AND ended_at IS NULL AND NOT EXISTS (SELECT 1 FROM room_status WHERE session_id = ?)`),
    round: db.prepare('SELECT * FROM rounds WHERE channel_id = ? AND mode = ? AND battle_id = ?'),
    upsertRound: db.prepare(`INSERT INTO rounds VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(channel_id, mode, battle_id) DO UPDATE SET
      started_at = excluded.started_at, settled_at = excluded.settled_at, scores = excluded.scores`),
    enqueue: db.prepare('INSERT INTO notifications VALUES (?, ?, ?, ?)'),
    ready: db.prepare(`SELECT session_id, payload FROM notifications WHERE status = 'pending' AND available_at <= ?
      ORDER BY available_at, session_id LIMIT 1`),
    claim: db.prepare("UPDATE notifications SET status = 'sending' WHERE session_id = ? AND status = 'pending'"),
    finish: db.prepare('UPDATE notifications SET status = ?, available_at = ? WHERE session_id = ?'),
    histories: db.prepare(`SELECT s.*, n.status AS notification_status FROM sessions s
      JOIN notifications n ON n.session_id = s.id WHERE (? = '' OR EXISTS (
        SELECT 1 FROM session_rooms r WHERE r.session_id = s.id AND r.room_id = ?
      )) ORDER BY first_seen_at DESC, s.id DESC LIMIT ?`),
    historyRooms: db.prepare('SELECT room_id AS roomId, anchor FROM session_rooms WHERE session_id = ? ORDER BY room_id'),
    historyRounds: db.prepare(`SELECT * FROM rounds WHERE session_id = ?
      ORDER BY COALESCE(started_at, first_seen_at), first_seen_at, battle_id`),
    rooms: db.prepare(`SELECT rs.room_id, rs.anchor, rs.last_seen_at, s.channel_id FROM room_status rs
      LEFT JOIN sessions s ON s.id = rs.session_id ORDER BY rs.room_id`),
  };
  const publications = new Set();
  let closed = false;

  function setRoom(event, previous, sessionId) {
    queries.setRoomStatus.run(event.roomId, event.anchor || previous?.anchor || '', sessionId, event.at);
    if (previous?.session_id != null && previous.session_id !== sessionId) {
      queries.endSession.run(event.at, previous.session_id, previous.session_id);
    }
  }

  function recordRoom(session, event, previous, bind) {
    const anchor = event.anchor || previous?.anchor || '';
    const participants = sessionParticipants(event, JSON.parse(session.participants));
    let startedAt = session.started_at;
    if (event.startedAt != null && (event.type === 'presence' || session.kind !== '普通连麦')) {
      startedAt = Math.min(startedAt ?? event.startedAt, event.startedAt);
    }
    queries.updateSession.run(JSON.stringify(participants), startedAt, session.id);
    queries.attachRoom.run(session.id, event.roomId, anchor);
    if (bind) setRoom(event, previous, session.id);
  }

  function addSession(event, kind, endedAt = null) {
    const startedAt = event.startedAt ?? (event.ongoing || endedAt != null ? null : event.at);
    const session = queries.addSession.get(event.channelId, kind, startedAt, event.at, endedAt);
    const title = event.ongoing ? '连麦已在进行' : `${kind}开始`;
    const payload = JSON.stringify({
      topic,
      title,
      message: notificationMessage(event, kind),
      click: `https://live.douyin.com/${encodeURIComponent(event.roomId)}`,
    });
    queries.enqueue.run(session.id, topic && endedAt == null ? 'pending' : 'skipped', payload, Date.now());
    return session;
  }

  function ingestPresence(event, previous) {
    if (event.at < (previous?.last_seen_at ?? -Infinity)) return;
    if (event.active === false) {
      if (!event.channelId || !previous?.channel_id || event.channelId === previous.channel_id) {
        setRoom(event, previous, null);
      }
      return;
    }
    if (event.active !== true || !event.channelId) return;
    if (queries.historicalSession.get(event.channelId, event.at, event.at)) return;
    const session = queries.activeSession.get(event.channelId) ?? addSession(event, '普通连麦');
    recordRoom(session, event, previous, true);
  }

  function ingestRound(event, previous) {
    if (!event.battleId || !event.channelId) return;
    const mode = event.mode === '比拼' ? '比拼' : 'PK';
    const settlement = event.type === 'settlement';
    const existing = queries.round.get(event.channelId, mode, event.battleId);
    const anchorTime = event.startedAt ?? event.at;
    let session = existing ? queries.session.get(existing.session_id) : undefined;
    session ??= queries.historicalSession.get(event.channelId, anchorTime, anchorTime);
    session ??= queries.activeSession.get(event.channelId);
    const fresh = event.at >= (previous?.last_seen_at ?? -Infinity);
    if (!session && (!fresh || settlement)) session = addSession(event, mode, event.at);
    session ??= addSession(event, mode);
    recordRoom(session, event, previous, fresh && !settlement && session.ended_at == null);
    const startedAt = existing?.started_at ?? event.startedAt ?? (settlement || event.ongoing ? null : event.at);
    const settledAt = existing?.settled_at ?? (settlement ? event.at : null);
    const scores = mergeScores(JSON.parse(existing?.scores ?? '[]'), settlement ? event.scores : undefined);
    queries.upsertRound.run(
      session.id, event.channelId, event.battleId, mode, startedAt, settledAt, event.at, JSON.stringify(scores),
    );
  }

  function ingest(input) {
    if (closed || !input || !['presence', 'battle', 'settlement'].includes(input.type)) return;
    const event = {
      ...input,
      roomId: asId(input.roomId),
      anchor: asName(input.anchor),
      anchorId: asId(input.anchorId),
      anchorAvatarUrl: readAvatar(input.anchorAvatarUrl),
      at: asTime(input.at ?? Date.now()),
      startedAt: asTime(input.startedAt),
      channelId: asId(input.channelId),
      battleId: asId(input.battleId),
    };
    if (!event.roomId || event.at == null) return;
    db.exec('BEGIN IMMEDIATE');
    try {
      const previous = queries.roomStatus.get(event.roomId);
      event.anchor ||= previous?.anchor ?? '';
      if (event.type === 'presence') ingestPresence(event, previous);
      else ingestRound(event, previous);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  async function publish(notification) {
    const headers = { 'Content-Type': 'application/json' };
    if (ntfyToken) headers.Authorization = `Bearer ${ntfyToken}`;
    try {
      const response = await fetchImpl(NTFY_URL, {
        method: 'POST', headers, body: notification.payload,
        redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      if (response.body) void response.body.cancel().catch(() => {});
      if (response.ok) return { status: 'sent', at: Date.now() };
      logger.warn?.(`ntfy 返回 HTTP ${response.status}，通知记录 ${notification.session_id}`);
      if (response.status === 429) {
        const header = response.headers.get('Retry-After');
        const retryAt = header && /^\d+$/.test(header) ? Date.now() + Number(header) * 1000 : asTime(header);
        return { status: 'pending', at: Math.max(Date.now() + 1000, retryAt ?? Date.now() + 60000) };
      }
      return { status: response.status >= 500 || response.status === 408 ? 'unknown' : 'failed', at: Date.now() };
    } catch {
      logger.warn?.(`ntfy 发送结果未知，通知记录 ${notification.session_id}`);
      return { status: 'unknown', at: Date.now() };
    }
  }

  function flush() {
    if (!topic || closed) return Promise.resolve();
    let next;
    while (publications.size < MAX_CONCURRENT_NOTIFICATIONS && (next = queries.ready.get(Date.now()))) {
      if (queries.claim.run(next.session_id).changes === 0) continue;
      const { session_id: sessionId } = next;
      const request = publish(next).then((result) => {
        queries.finish.run(result.status, result.at, sessionId);
      }).finally(() => { publications.delete(request); });
      publications.add(request);
    }
    return Promise.all(publications).then(() => {
      if (!closed && queries.ready.get(Date.now())) return flush();
    });
  }

  function listSessions({ roomId, limit } = {}) {
    const id = asId(roomId);
    const size = Math.max(1, Math.min(MAX_HISTORY_ROWS, Number.parseInt(limit, 10) || 100));
    return queries.histories.all(id, id, size).map((session) => ({
      id: session.id,
      channelId: session.channel_id,
      kind: session.kind,
      startedAt: asIso(session.started_at),
      firstSeenAt: asIso(session.first_seen_at),
      endedAt: asIso(session.ended_at),
      rooms: queries.historyRooms.all(session.id).map((room) => ({ ...room })),
      participants: JSON.parse(session.participants),
      rounds: queries.historyRounds.all(session.id).map((round) => ({
        battleId: round.battle_id,
        mode: round.mode,
        startedAt: asIso(round.started_at),
        settledAt: asIso(round.settled_at),
        scores: JSON.parse(round.scores),
      })),
      notificationStatus: session.notification_status,
    }));
  }

  function listRooms() {
    return queries.rooms.all().map((room) => ({
      roomId: room.room_id,
      anchor: room.anchor,
      active: room.channel_id != null,
      channelId: room.channel_id ?? null,
      lastSeenAt: asIso(room.last_seen_at),
    }));
  }

  async function close() {
    if (closed) return;
    closed = true;
    try {
      await Promise.allSettled(publications);
    } finally {
      db.close();
    }
  }

  return { ingest, flush, listSessions, listRooms, close };
}
