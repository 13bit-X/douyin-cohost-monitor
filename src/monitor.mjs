import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readAvatar } from './douyin-avatar.mjs';
import { roomUrl } from './douyin-room.mjs';
import { douyinId } from './douyin-snapshot.mjs';
import { createNtfyTiming } from './ntfy-timing.mjs';

const MAX_HISTORY_ROWS = 500;
const MAX_CONCURRENT_NOTIFICATIONS = 3;
const JOIN_NOTIFICATION_WINDOW_MS = 4000;
const CLOCK_SAMPLE_MAX_AGE = 5 * 60_000;
export const ROOM_HISTORY_RETENTION_DAYS = 30;

const CLEAR_CURRENT_NOTIFICATION_ROSTERS = `UPDATE notification_rosters
  SET current_members = NULL, current_observed_at = NULL, current_roster_at = NULL
  WHERE current_members IS NOT NULL AND session_id IN (SELECT id FROM sessions WHERE ended_at IS NULL)`;
const OPENING_TIMING_COLUMNS = `id AS notificationId, session_id AS sessionId,
  (SELECT s.channel_id FROM sessions s WHERE s.id = notifications.session_id) AS channelId,
  (SELECT s.first_seen_at FROM sessions s WHERE s.id = notifications.session_id) AS firstSeenAt,
  (SELECT s.kind FROM sessions s WHERE s.id = notifications.session_id) AS kind`;

const asId = (value) => value == null ? '' : String(value).trim();
const asName = (value) => typeof value === 'string' ? value.trim() : '';
const asIso = (value) => value == null ? null : new Date(value).toISOString();

function asTime(value) {
  const time = typeof value === 'number' ? value : Date.parse(value ?? '');
  return Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? Math.trunc(time) : null;
}

function createDouyinClock() {
  let offset = 0;
  let observedAt = -Infinity;
  let uncertainty = 0;
  function estimate(at) {
    if (at >= observedAt - 2000 && at - observedAt <= CLOCK_SAMPLE_MAX_AGE) {
      return { at: at + offset, latestAt: at + offset + uncertainty };
    }
  }
  return {
    sample(dateHeader, ageHeader, sentAt, receivedAt) {
      const upstreamDate = Date.parse(dateHeader);
      const roundTrip = receivedAt - sentAt;
      if (!Number.isFinite(upstreamDate) || Number(ageHeader ?? 0) !== 0 ||
          !(roundTrip >= 0 && roundTrip <= 2000) || receivedAt < observedAt) return;
      // The HTTP date has one-second precision. Estimate the response clock at receipt.
      const difference = upstreamDate + 500 + roundTrip / 2 - receivedAt;
      if (Math.abs(difference) > CLOCK_SAMPLE_MAX_AGE) return;
      observedAt = receivedAt;
      offset = Math.round(difference);
      uncertainty = Math.ceil(500 + roundTrip / 2);
    },
    estimate,
    now: (at = Date.now()) => estimate(at)?.at ?? at,
  };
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
    const liveRoomId = asId(item?.liveRoomId);
    if (liveRoomId) person.liveRoomId = liveRoomId;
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

function notificationLinks(event, source) {
  const entryId = event.entryId || event.roomId;
  const webUrl = entryId ? roomUrl(entryId) : null;
  const liveRoomId = douyinId(source?.liveRoomId);
  if (!liveRoomId) return webUrl ? { click: webUrl } : {};
  return {
    click: `snssdk1128://webcast_room?id=${liveRoomId}`,
    ...(webUrl ? { actions: [{ action: 'view', label: '打开网页版', url: webUrl }] } : {}),
  };
}

function notificationPayload(event, kind) {
  const participants = sessionParticipants(event);
  const source = participants.find(person => isSourceAnchor(event, person));
  const anchor = broadcasterName({ name: event.anchor || source?.name, roomId: event.roomId });
  const counterparts = participants.filter(person => !isSourceAnchor(event, person)).map(broadcasterName);
  const subject = counterparts.length ? `${anchor}与${counterparts.join('、')}` : anchor;
  return {
    title: event.ongoing ? '连麦已在进行' : `${kind}开始`,
    message: event.ongoing ? `${subject}的${kind}已在进行。` : `${subject}开始${kind}。`,
    ...notificationLinks(event, source),
  };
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

function createSchema(db, measureTiming) {
  const notifications = `CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY,
    session_id INTEGER NOT NULL REFERENCES sessions(id),
    kind TEXT NOT NULL CHECK (kind IN ('opening', 'join')),
    status TEXT NOT NULL,
    payload TEXT NOT NULL,
    available_at INTEGER NOT NULL
  )`;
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
    CREATE TABLE IF NOT EXISTS paused_rooms (
      room_id TEXT PRIMARY KEY
    );
    CREATE TABLE IF NOT EXISTS added_rooms (
      room_id TEXT PRIMARY KEY
    );
    CREATE TABLE IF NOT EXISTS removed_rooms (
      room_id TEXT PRIMARY KEY,
      purge_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS removed_rooms_due ON removed_rooms(purge_at) WHERE purge_at IS NOT NULL;
    CREATE TABLE IF NOT EXISTS room_owners (
      room_id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS room_owners_owner ON room_owners(owner_id);
    CREATE TABLE IF NOT EXISTS room_entries (
      room_id TEXT PRIMARY KEY,
      entry_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS room_config_entries (
      entry_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS monitoring_control (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
    );
    CREATE TABLE IF NOT EXISTS room_profiles (
      room_id TEXT PRIMARY KEY,
      anchor TEXT NOT NULL,
      avatar_url TEXT,
      observed_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS session_rooms (
      session_id INTEGER NOT NULL REFERENCES sessions(id),
      room_id TEXT NOT NULL,
      anchor TEXT NOT NULL,
      PRIMARY KEY(session_id, room_id)
    );
    CREATE INDEX IF NOT EXISTS session_rooms_room ON session_rooms(room_id, session_id);
    INSERT OR IGNORE INTO room_owners
      SELECT r.room_id, MIN(person.value ->> '$.id')
      FROM session_rooms r JOIN sessions s ON s.id = r.session_id, json_each(s.participants) person
      WHERE NOT EXISTS (SELECT 1 FROM room_owners o WHERE o.room_id = r.room_id)
        AND person.value ->> '$.roomId' = r.room_id
        AND typeof(person.value ->> '$.id') = 'text'
        AND (person.value ->> '$.id') GLOB '[1-9]*'
        AND (person.value ->> '$.id') NOT GLOB '*[^0-9]*'
        AND length(person.value ->> '$.id') <= 25
      GROUP BY r.room_id HAVING COUNT(DISTINCT person.value ->> '$.id') = 1;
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
    CREATE TABLE IF NOT EXISTS notification_rosters (
      session_id INTEGER PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      baseline_at INTEGER NOT NULL,
      last_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notification_members (
      session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      uid TEXT NOT NULL,
      first_seen_at INTEGER,
      PRIMARY KEY(session_id, uid)
    );
  `);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(notifications);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('notifications') WHERE name = 'kind'").get()) {
      db.exec(`ALTER TABLE notifications RENAME TO opening_notifications;
        ${notifications};
        INSERT INTO notifications (session_id, kind, status, payload, available_at)
          SELECT session_id, 'opening', status, payload, available_at FROM opening_notifications;
        DROP TABLE opening_notifications;
        INSERT OR IGNORE INTO notification_members(session_id, uid)
          SELECT s.id, person.value ->> '$.id'
          FROM sessions s, json_each(s.participants) person
          WHERE s.ended_at IS NULL AND typeof(person.value ->> '$.id') = 'text'
            AND (person.value ->> '$.id') GLOB '[1-9]*'
            AND (person.value ->> '$.id') NOT GLOB '*[^0-9]*'
            AND length(person.value ->> '$.id') <= 25;`);
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('notification_members') WHERE name = 'first_seen_at'").get()) {
      db.exec(`ALTER TABLE notification_members ADD COLUMN first_seen_at INTEGER;
        DELETE FROM notification_rosters;`);
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('notification_rosters') WHERE name = 'current_members'").get()) {
      db.exec(`ALTER TABLE notification_rosters ADD COLUMN current_members TEXT;
        ALTER TABLE notification_rosters ADD COLUMN current_observed_at INTEGER;`);
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('notification_rosters') WHERE name = 'current_roster_at'").get()) {
      db.exec('ALTER TABLE notification_rosters ADD COLUMN current_roster_at INTEGER');
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('notifications') WHERE name = 'join_deadline'").get()) {
      db.exec(`ALTER TABLE notifications ADD COLUMN join_deadline INTEGER;
        ALTER TABLE notifications ADD COLUMN join_candidates TEXT;
        UPDATE notifications SET status = 'skipped' WHERE kind = 'join' AND status = 'pending';`);
    }
    const interruptedOpenings = measureTiming ? db.prepare(`UPDATE notifications SET status = 'unknown'
      WHERE status = 'sending' AND kind = 'opening' RETURNING ${OPENING_TIMING_COLUMNS}`).all() : [];
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS notifications_opening ON notifications(session_id) WHERE kind = 'opening';
      CREATE INDEX IF NOT EXISTS notifications_session ON notifications(session_id);
      CREATE INDEX IF NOT EXISTS notifications_pending ON notifications(status, available_at);
      UPDATE notifications SET status = 'unknown' WHERE status = 'sending';
      ${CLEAR_CURRENT_NOTIFICATION_ROSTERS};
      COMMIT;`);
    return interruptedOpenings;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function createMonitor({
  databasePath, rooms: configuredRooms, getNotificationSettings = () => ({ enabled: false }),
  fetchImpl = fetch, logger = console, onTiming,
}) {
  const db = new DatabaseSync(databasePath);
  const douyinClock = createDouyinClock();
  const dashboardListeners = new Set();

  function subscribeDashboard(listener) {
    dashboardListeners.add(listener);
    return () => dashboardListeners.delete(listener);
  }

  function dashboardChanged() {
    for (const listener of dashboardListeners) listener();
  }

  function reportTiming(record, mark = { at: Date.now(), mono: performance.now() }) {
    try {
      onTiming({ ...record, mark });
    } catch {
      logger.warn?.('记录连麦耗时失败');
    }
  }

  for (const opening of createSchema(db, Boolean(onTiming))) {
    reportTiming({ ...opening, stage: 'ntfy-result', status: 'unknown', httpStatus: null });
  }
  // Upstream time orders calibrated observations across rooms. Use local time when either lacks it.
  const newerRosterObservation = `CASE
    WHEN current_roster_at IS NOT NULL AND :rosterAt IS NOT NULL AND current_roster_at != :rosterAt
      THEN current_roster_at < :rosterAt
    ELSE current_observed_at IS NULL OR current_observed_at <= :at END`;
  const queries = {
    addedRooms: db.prepare('SELECT room_id FROM added_rooms ORDER BY rowid'),
    addRoom: db.prepare('INSERT OR IGNORE INTO added_rooms VALUES (?)'),
    deleteAddedRoom: db.prepare('DELETE FROM added_rooms WHERE room_id = ?'),
    removedRooms: db.prepare('SELECT room_id FROM removed_rooms'),
    removeRoom: db.prepare('INSERT INTO removed_rooms VALUES (?, ?)'),
    restoreRoom: db.prepare('DELETE FROM removed_rooms WHERE room_id = ?'),
    dueRooms: db.prepare('SELECT room_id FROM removed_rooms WHERE purge_at <= ?'),
    markPurged: db.prepare('UPDATE removed_rooms SET purge_at = NULL WHERE room_id = ?'),
    removedHistoryRooms: db.prepare(`SELECT r.room_id AS roomId, COALESCE(NULLIF(p.anchor, ''), (
        SELECT s.anchor FROM session_rooms s WHERE s.room_id = r.room_id AND s.anchor != ''
        ORDER BY s.session_id DESC LIMIT 1
      )) AS anchor
      FROM removed_rooms r LEFT JOIN room_profiles p USING (room_id)
      WHERE r.purge_at IS NOT NULL AND EXISTS (SELECT 1 FROM session_rooms s WHERE s.room_id = r.room_id)
      ORDER BY r.purge_at DESC, r.room_id`),
    deleteRoomHistory: db.prepare('DELETE FROM session_rooms WHERE room_id = ?'),
    hasRoomHistory: db.prepare('SELECT 1 FROM session_rooms WHERE room_id = ? LIMIT 1'),
    unverifiedHistory: db.prepare(`SELECT DISTINCT r.room_id FROM session_rooms r
      WHERE NOT EXISTS (SELECT 1 FROM room_owners o WHERE o.room_id = r.room_id)`),
    deleteRoomOwner: db.prepare('DELETE FROM room_owners WHERE room_id = ?'),
    deleteRoomProfile: db.prepare('DELETE FROM room_profiles WHERE room_id = ?'),
    deleteRoomStatus: db.prepare('DELETE FROM room_status WHERE room_id = ?'),
    skipRoomNotifications: db.prepare(`UPDATE notifications SET status = 'skipped' WHERE status = 'pending'
      AND session_id IN (SELECT r.session_id FROM session_rooms r WHERE r.room_id = ? AND NOT EXISTS (
        SELECT 1 FROM session_rooms other LEFT JOIN removed_rooms removed ON removed.room_id = other.room_id
        WHERE other.session_id = r.session_id AND other.room_id != r.room_id AND removed.room_id IS NULL
      ))`),
    roomsByOwner: db.prepare('SELECT room_id FROM room_owners WHERE owner_id = ?'),
    owner: db.prepare('SELECT owner_id FROM room_owners WHERE room_id = ?'),
    setOwner: db.prepare('INSERT OR IGNORE INTO room_owners VALUES (?, ?)'),
    entries: db.prepare('SELECT room_id, entry_id FROM room_entries'),
    setEntry: db.prepare(`INSERT INTO room_entries VALUES (?, ?)
      ON CONFLICT(room_id) DO UPDATE SET entry_id = excluded.entry_id`),
    configEntry: db.prepare('SELECT room_id FROM room_config_entries WHERE entry_id = ?'),
    addConfigEntry: db.prepare('INSERT OR IGNORE INTO room_config_entries VALUES (?, ?)'),
    monitoring: db.prepare('SELECT enabled FROM monitoring_control WHERE id = 1'),
    setMonitoring: db.prepare(`INSERT INTO monitoring_control VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled`),
    pausedRooms: db.prepare('SELECT room_id FROM paused_rooms'),
    pauseRoom: db.prepare('INSERT OR IGNORE INTO paused_rooms VALUES (?)'),
    resumeRoom: db.prepare('DELETE FROM paused_rooms WHERE room_id = ?'),
    roomStatus: db.prepare(`SELECT rs.*, s.channel_id FROM room_status rs
      LEFT JOIN sessions s ON s.id = rs.session_id WHERE rs.room_id = ?`),
    setRoomStatus: db.prepare(`INSERT INTO room_status VALUES (?, ?, ?, ?)
      ON CONFLICT(room_id) DO UPDATE SET anchor = excluded.anchor,
      session_id = excluded.session_id, last_seen_at = excluded.last_seen_at`),
    setProfile: db.prepare(`INSERT INTO room_profiles VALUES (?, ?, ?, ?)
      ON CONFLICT(room_id) DO UPDATE SET
        anchor = COALESCE(NULLIF(excluded.anchor, ''), room_profiles.anchor),
        avatar_url = COALESCE(excluded.avatar_url, room_profiles.avatar_url),
        observed_at = excluded.observed_at
      WHERE excluded.observed_at >= room_profiles.observed_at`),
    profiles: db.prepare('SELECT room_id, anchor, avatar_url FROM room_profiles'),
    profile: db.prepare('SELECT anchor, avatar_url FROM room_profiles WHERE room_id = ?'),
    attachRoom: db.prepare(`INSERT INTO session_rooms VALUES (?, ?, ?)
      ON CONFLICT(session_id, room_id) DO UPDATE SET anchor = excluded.anchor
      WHERE excluded.anchor != '' AND excluded.anchor IS NOT session_rooms.anchor`),
    session: db.prepare('SELECT * FROM sessions WHERE id = ?'),
    sessionActiveRooms: db.prepare(`SELECT r.room_id, o.owner_id FROM room_status r
      LEFT JOIN room_owners o USING (room_id) WHERE r.session_id = ? ORDER BY r.room_id`),
    activeSession: db.prepare('SELECT * FROM sessions WHERE channel_id = ? AND ended_at IS NULL'),
    historicalSession: db.prepare(`SELECT * FROM sessions WHERE channel_id = ? AND ended_at >= ?
      AND COALESCE(started_at, first_seen_at) <= ? ORDER BY ended_at, id LIMIT 1`),
    addSession: db.prepare(`INSERT INTO sessions(channel_id, kind, started_at, first_seen_at, ended_at)
      VALUES (?, ?, ?, ?, ?) RETURNING *`),
    updateSession: db.prepare(`UPDATE sessions SET participants = :participants, started_at = :startedAt WHERE id = :id
      AND (participants IS NOT :participants OR started_at IS NOT :startedAt)`),
    endSession: db.prepare(`UPDATE sessions SET ended_at = MAX(first_seen_at, ?) WHERE id = ?
      AND ended_at IS NULL AND NOT EXISTS (SELECT 1 FROM room_status WHERE session_id = ?)`),
    round: db.prepare('SELECT * FROM rounds WHERE channel_id = ? AND mode = ? AND battle_id = ?'),
    upsertRound: db.prepare(`INSERT INTO rounds VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(channel_id, mode, battle_id) DO UPDATE SET
      started_at = excluded.started_at, settled_at = excluded.settled_at, scores = excluded.scores
      WHERE rounds.started_at IS NOT excluded.started_at OR rounds.settled_at IS NOT excluded.settled_at
        OR rounds.scores IS NOT excluded.scores`),
    notificationRoster: db.prepare('SELECT baseline_at, last_at, current_roster_at FROM notification_rosters WHERE session_id = ?'),
    saveNotificationRoster: db.prepare(`INSERT INTO notification_rosters(session_id, baseline_at, last_at)
      VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET last_at = excluded.last_at`),
    saveCurrentNotificationRoster: db.prepare(`UPDATE notification_rosters
      SET current_members = :members, current_observed_at = :at, current_roster_at = :rosterAt
      WHERE session_id = :sessionId AND ${newerRosterObservation}`),
    removeCurrentNotificationMember: db.prepare(`UPDATE notification_rosters
      SET current_members = (SELECT json_group_array(value) FROM json_each(current_members) WHERE value != :uid),
        current_observed_at = :at, current_roster_at = :rosterAt
      WHERE session_id = :sessionId AND current_members IS NOT NULL AND ${newerRosterObservation}`),
    notificationMember: db.prepare('SELECT first_seen_at FROM notification_members WHERE session_id = ? AND uid = ?'),
    observeNotificationMember: db.prepare('INSERT OR IGNORE INTO notification_members VALUES (?, ?, ?)'),
    resolveNotificationMember: db.prepare(`INSERT INTO notification_members(session_id, uid) VALUES (?, ?)
      ON CONFLICT(session_id, uid) DO UPDATE SET first_seen_at = NULL`),
    enqueue: db.prepare('INSERT INTO notifications (session_id, kind, status, payload, available_at) VALUES (?, ?, ?, ?, ?)'),
    enqueueJoin: db.prepare(`INSERT INTO notifications (session_id, kind, status, payload, available_at, join_deadline, join_candidates)
      VALUES (?, 'join', 'pending', ?, ?, ?, ?)`),
    openJoinBatch: db.prepare(`SELECT id, join_candidates FROM notifications
      WHERE session_id = ? AND join_deadline > ? AND status = 'pending' ORDER BY id DESC LIMIT 1`),
    updateJoinBatch: db.prepare('UPDATE notifications SET join_candidates = ? WHERE id = ?'),
    skipEndedOpenings: db.prepare(`UPDATE notifications SET status = 'skipped'
      WHERE status = 'pending' AND kind = 'opening' AND EXISTS (
        SELECT 1 FROM sessions s WHERE s.id = notifications.session_id AND s.ended_at IS NOT NULL
      )${onTiming ? ` RETURNING ${OPENING_TIMING_COLUMNS}` : ''}`),
    ready: db.prepare(`SELECT n.id, n.session_id, n.payload, n.join_candidates, n.kind AS notification_kind,
      r.current_members, s.ended_at, s.kind, s.channel_id, s.first_seen_at
      FROM notifications n JOIN sessions s ON s.id = n.session_id
      LEFT JOIN notification_rosters r ON r.session_id = s.id
      WHERE n.status = 'pending' AND n.available_at <= ?
        AND (n.kind <> 'opening' OR s.ended_at IS NULL)
        AND (n.kind = 'opening' OR r.current_members IS NOT NULL OR s.ended_at IS NOT NULL)
      ORDER BY n.available_at, n.id LIMIT 1`),
    claim: db.prepare("UPDATE notifications SET status = 'sending', join_deadline = NULL WHERE id = ? AND status = 'pending'"),
    finish: db.prepare('UPDATE notifications SET status = ?, available_at = ? WHERE id = ?'),
    replaceNotificationUrl: db.prepare(`UPDATE notifications
      SET payload = CASE WHEN json_extract(payload, '$.click') = :oldUrl
        THEN json_set(payload, '$.click', :newUrl) ELSE json_set(payload, '$.actions[0].url', :newUrl) END
      WHERE status IN ('pending', 'sending')
        AND session_id IN (SELECT session_id FROM session_rooms WHERE room_id = :roomId)
        AND (json_extract(payload, '$.click') = :oldUrl OR json_extract(payload, '$.actions[0].url') = :oldUrl)`),
    histories: db.prepare(`SELECT s.*, n.status AS notification_status FROM sessions s
      JOIN notifications n ON n.session_id = s.id AND n.kind = 'opening' WHERE (? = '' OR EXISTS (
        SELECT 1 FROM session_rooms r WHERE r.session_id = s.id AND r.room_id = ?
      )) AND (s.first_seen_at, s.id) < (?, ?) ORDER BY s.first_seen_at DESC, s.id DESC LIMIT ?`),
    historyRooms: db.prepare(`SELECT r.room_id AS roomId, r.anchor, o.owner_id AS ownerId
      FROM session_rooms r LEFT JOIN room_owners o USING (room_id) WHERE r.session_id = ? ORDER BY r.room_id`),
    historyRounds: db.prepare(`SELECT * FROM rounds WHERE session_id = ?
      ORDER BY COALESCE(started_at, first_seen_at), first_seen_at, battle_id`),
    historicalAvatar: db.prepare(`SELECT person.value ->> '$.avatarUrl' AS avatar_url
      FROM session_rooms r JOIN sessions s ON s.id = r.session_id, json_each(s.participants) person
      WHERE r.room_id = ? AND person.value ->> '$.roomId' = r.room_id
        AND person.value ->> '$.avatarUrl' IS NOT NULL
      ORDER BY s.first_seen_at DESC, s.id DESC LIMIT 1`),
    rooms: db.prepare('SELECT room_id, anchor, last_seen_at FROM room_status ORDER BY room_id'),
  };
  const publications = new Set();
  const liveRooms = new Map();
  const liveBattles = new Map();
  const historicalAvatars = new Map();
  const availability = new Map();
  const entryStates = new Map();
  const entries = new Map(queries.entries.all().map(row => [row.room_id, row.entry_id]));
  const unverifiedHistory = new Set(queries.unverifiedHistory.all().map(row => row.room_id));
  const pausedRooms = new Set(queries.pausedRooms.all().map(room => room.room_id));
  const removedIds = new Set(queries.removedRooms.all().map(room => room.room_id));
  const addedIds = queries.addedRooms.all().map(room => room.room_id);
  const currentEntries = new Map();
  for (const [roomId, entryId] of entries) {
    if (!currentEntries.has(entryId) || !removedIds.has(roomId)) currentEntries.set(entryId, roomId);
  }
  const configuredIds = new Set([...addedIds, ...(configuredRooms ?? []).map(entryId => {
    const existing = queries.configEntry.get(entryId);
    if (existing) return existing.room_id;
    const roomId = addedIds.includes(entryId) && !entries.has(entryId)
      ? entryId : currentEntries.get(entryId) ?? entryId;
    queries.addConfigEntry.run(entryId, roomId);
    return roomId;
  })].filter(id => !removedIds.has(id)));
  let monitoringEnabled = queries.monitoring.get()?.enabled !== 0;
  let closed = false;

  const unverifiedSessions = [...unverifiedHistory].map(id => queries.roomStatus.get(id))
    .filter(room => room?.session_id != null);
  if (unverifiedSessions.length) {
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const room of unverifiedSessions) {
        setRoom({ roomId: room.room_id, at: room.last_seen_at }, room, null);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function getRoomEntry(roomId) {
    return {
      entryId: entries.get(roomId) ?? roomId,
      ownerId: queries.owner.get(roomId)?.owner_id ?? null,
      ...(unverifiedHistory.has(roomId) ? { identityUnverified: true } : {}),
    };
  }

  function configuredEntry(entryId) {
    return [...configuredIds].find(id => !unverifiedHistory.has(id) && (entries.get(id) ?? id) === entryId);
  }

  function setEntryState(roomId, state) {
    if (!configuredIds.has(roomId)) return;
    const previous = entryStates.get(roomId);
    if (state) entryStates.set(roomId, state);
    else entryStates.delete(roomId);
    if (state === 'mismatch') {
      liveRooms.delete(roomId);
      availability.delete(roomId);
    }
    if (previous !== entryStates.get(roomId)) dashboardChanged();
  }

  function addRoom({ roomId: entryId, anchor, ownerId, avatarUrl, broadcasting, pending }) {
    const at = Date.now();
    purgeRemovedRooms(at);
    const knownRooms = ownerId ? queries.roomsByOwner.all(ownerId) : [];
    const current = configuredEntry(entryId);
    const sameOwner = knownRooms.find(room => configuredIds.has(room.room_id))?.room_id;
    const existing = sameOwner ?? current;
    const currentOwner = current && getRoomEntry(current).ownerId;
    if (!existing && !ownerId && [...unverifiedHistory].some(id => (entries.get(id) ?? id) === entryId)) {
      return { status: 422, error: '暂时无法核实新监控的主播 UID，请稍后重试' };
    }
    if (current && ((sameOwner && sameOwner !== current) || (ownerId && currentOwner && currentOwner !== ownerId))) {
      return { error: '此入口已用于另一位主播，请先更新原监控的采集入口' };
    }
    const removed = knownRooms.find(room => removedIds.has(room.room_id))?.room_id ??
      (removedIds.has(entryId) && !queries.hasRoomHistory.get(entryId) && !getRoomEntry(entryId).ownerId
        ? entryId : undefined);
    let roomId = existing ?? removed ?? entryId;
    if (!existing && !removed) {
      while (configuredIds.has(roomId) || removedIds.has(roomId) || entries.has(roomId) ||
             queries.owner.get(roomId) || queries.hasRoomHistory.get(roomId)) {
        roomId = randomUUID().replaceAll('-', '').slice(0, 16);
      }
    }
    const previousEntry = getRoomEntry(roomId).entryId;
    const bindEntry = !existing && previousEntry !== entryId;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!existing) queries.addRoom.run(roomId);
      if (removedIds.has(roomId)) queries.restoreRoom.run(roomId);
      if (ownerId) queries.setOwner.run(roomId, ownerId);
      if (bindEntry) queries.setEntry.run(roomId, entryId);
      if (anchor) queries.setProfile.run(roomId, anchor, readAvatar(avatarUrl) ?? null, at);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (bindEntry) entries.set(roomId, entryId);
    removedIds.delete(roomId);
    configuredIds.add(roomId);
    if (!availability.has(roomId) && isEnabled(roomId) && typeof broadcasting === 'boolean') {
      setAvailability({ roomId, at }, broadcasting);
    }
    if (existing) return { roomId, anchor: anchor || queries.profile.get(roomId)?.anchor || '', duplicate: true };
    return { roomId, anchor: anchor ?? '', ...(pending ? { pending: true } : {}) };
  }

  function updateRoomEntry(roomId, { roomId: entryId, ownerId, anchor, avatarUrl, broadcasting }) {
    if (!configuredIds.has(roomId)) return { status: 404, error: '这个直播间未配置监控' };
    const current = getRoomEntry(roomId);
    if (!current.ownerId) {
      return { status: 409, error: '原监控缺少已核实的主播 UID。请保留旧历史，并通过「添加主播」新建监控' };
    }
    if (!ownerId) return { status: 422, error: '暂时无法核实新入口的主播 UID，请稍后重试' };
    if (current.ownerId !== ownerId) return { status: 409, error: '新入口属于另一位主播，请检查抖音号或直播间链接' };
    const usedBy = configuredEntry(entryId);
    if (usedBy && usedBy !== roomId) return { status: 409, error: '新入口已用于其他监控记录' };

    const at = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      queries.setEntry.run(roomId, entryId);
      if (entryId !== current.entryId) {
        queries.replaceNotificationUrl.run({ roomId, oldUrl: roomUrl(current.entryId), newUrl: roomUrl(entryId) });
      }
      if (anchor) queries.setProfile.run(roomId, anchor, readAvatar(avatarUrl) ?? null, at);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    entries.set(roomId, entryId);
    entryStates.delete(roomId);
    if (entryId !== current.entryId) {
      liveRooms.delete(roomId);
      availability.delete(roomId);
    }
    if (isEnabled(roomId) && typeof broadcasting === 'boolean') setAvailability({ roomId, at }, broadcasting);
    return { roomId, entryId, anchor: anchor || queries.profile.get(roomId)?.anchor || '' };
  }

  function isEnabled(roomId) {
    return monitoringEnabled && !pausedRooms.has(roomId) && !removedIds.has(roomId);
  }

  function removeRoom(roomId, at = Date.now()) {
    if (!configuredIds.has(roomId)) return null;
    const purgeAt = at + ROOM_HISTORY_RETENTION_DAYS * 86_400_000;
    db.exec('BEGIN IMMEDIATE');
    try {
      const previous = queries.roomStatus.get(roomId);
      queries.removeRoom.run(roomId, purgeAt);
      queries.deleteAddedRoom.run(roomId);
      queries.resumeRoom.run(roomId);
      queries.deleteRoomStatus.run(roomId);
      if (previous?.session_id != null) queries.endSession.run(at, previous.session_id, previous.session_id);
      queries.skipRoomNotifications.run(roomId);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    removedIds.add(roomId);
    configuredIds.delete(roomId);
    pausedRooms.delete(roomId);
    historicalAvatars.delete(roomId);
    const previous = liveRooms.get(roomId);
    liveRooms.delete(roomId);
    availability.delete(roomId);
    entryStates.delete(roomId);
    forgetBattleIfUnobserved(previous?.channelId);
    return asIso(purgeAt);
  }

  function purgeRemovedRooms(now = Date.now()) {
    // SQLite can reuse the ID of a deleted notification while a send is still in flight.
    if (publications.size) return;
    const due = queries.dueRooms.all(now);
    if (!due.length) return;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const { room_id: roomId } of due) {
        queries.deleteRoomHistory.run(roomId);
        queries.deleteRoomOwner.run(roomId);
        queries.deleteRoomProfile.run(roomId);
        queries.markPurged.run(roomId);
      }
      const orphanedSessions = `SELECT id FROM sessions WHERE NOT EXISTS (
        SELECT 1 FROM session_rooms WHERE session_id = sessions.id
      )`;
      db.exec(`DELETE FROM notifications WHERE session_id IN (${orphanedSessions});
        DELETE FROM rounds WHERE session_id IN (${orphanedSessions});
        DELETE FROM sessions WHERE id IN (${orphanedSessions});
        COMMIT`);
      for (const { room_id: roomId } of due) unverifiedHistory.delete(roomId);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    dashboardChanged();
  }

  function isMonitoringEnabled() {
    return monitoringEnabled;
  }

  function setMonitoringEnabled(enabled) {
    if (enabled === monitoringEnabled) return enabled;
    db.exec('BEGIN IMMEDIATE');
    try {
      queries.setMonitoring.run(Number(enabled));
      if (!enabled) db.exec(CLEAR_CURRENT_NOTIFICATION_ROSTERS);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    monitoringEnabled = enabled;
    if (!enabled) {
      liveRooms.clear();
      liveBattles.clear();
      availability.clear();
    }
    return enabled;
  }

  function forgetBattleIfUnobserved(channelId) {
    if (channelId && ![...liveRooms.values()].some(room => room?.channelId === channelId)) {
      liveBattles.delete(channelId);
    }
  }

  function setEnabled(roomId, enabled) {
    if (!configuredIds.has(roomId)) return null;
    if (enabled === !pausedRooms.has(roomId)) return enabled;
    if (enabled) {
      queries.resumeRoom.run(roomId);
      pausedRooms.delete(roomId);
    } else {
      queries.pauseRoom.run(roomId);
      pausedRooms.add(roomId);
      const previous = liveRooms.get(roomId);
      liveRooms.delete(roomId);
      availability.delete(roomId);
      forgetBattleIfUnobserved(previous?.channelId);
    }
    return enabled;
  }

  function setRoom(event, previous, sessionId) {
    queries.setRoomStatus.run(event.roomId, event.anchor || previous?.anchor || '', sessionId, event.at);
    if (previous?.session_id != null && previous.session_id !== sessionId) {
      if (event.type === 'presence') {
        const uid = douyinId(event.anchorId || queries.owner.get(event.roomId)?.owner_id);
        if (uid) queries.removeCurrentNotificationMember.run({ sessionId: previous.session_id, at: event.at,
          rosterAt: asTime(event.rosterAt), uid });
      }
      return queries.endSession.run(event.at, previous.session_id, previous.session_id).changes > 0;
    }
    return false;
  }

  function recordRoom(session, event, previous, bind) {
    const anchor = event.anchor || previous?.anchor || '';
    const participants = sessionParticipants(event, JSON.parse(session.participants));
    let startedAt = session.started_at;
    if (event.startedAt != null && (event.type === 'presence' || session.kind !== '普通连麦')) {
      startedAt = Math.min(startedAt ?? event.startedAt, event.startedAt);
    }
    const sessionChanged = queries.updateSession.run({
      participants: JSON.stringify(participants), startedAt, id: session.id,
    }).changes > 0;
    const roomAttached = queries.attachRoom.run(session.id, event.roomId, anchor).changes > 0;
    const sessionEnded = bind && setRoom(event, previous, session.id);
    return { observed: bind, changed: sessionChanged || roomAttached || sessionEnded || (bind && anchor !== (previous?.anchor ?? '')) };
  }

  function addSession(event, kind, endedAt = null) {
    const startedAt = event.startedAt ?? (event.ongoing || endedAt != null ? null : event.at);
    const session = queries.addSession.get(event.channelId, kind, startedAt, event.at, endedAt);
    const payload = JSON.stringify(notificationPayload(event, kind));
    const status = getNotificationSettings().enabled && endedAt == null ? 'pending' : 'skipped';
    const { lastInsertRowid: notificationId } = queries.enqueue.run(session.id, 'opening', status, payload, Date.now());
    if (onTiming) {
      event.openingTiming = {
        stage: 'opening-committed', sessionId: session.id, notificationId, channelId: event.channelId,
        firstSeenAt: session.first_seen_at, kind, roomId: event.roomId, eventType: event.type,
        status, ended: endedAt != null,
        startedAt: asTime(event.latency?.sessionStartedAt), ongoing: event.latency?.ongoing ?? null,
        latency: event.latency,
      };
    }
    if (endedAt == null) {
      for (const person of sessionParticipants(event)) {
        const uid = douyinId(person.id);
        if (uid) queries.resolveNotificationMember.run(session.id, uid);
      }
    }
    return session;
  }

  function recordNotificationRoster(session, event) {
    const members = (event.participants ?? []).filter(person => douyinId(person?.id) &&
      (person.linkStatus == null || person.linkStatus === 2));
    if (!members.length) return;
    const at = event.rosterAt === undefined ? event.at : asTime(event.rosterAt);
    const roster = queries.notificationRoster.get(session.id);
    if (at != null && at < Math.max(roster?.last_at ?? -Infinity, roster?.current_roster_at ?? -Infinity)) return;
    if (!roster) {
      for (const person of members) queries.resolveNotificationMember.run(session.id, douyinId(person.id));
      if (at == null) return;
      const latestAt = asTime(event.rosterLatestAt) ?? at;
      queries.saveNotificationRoster.run(session.id, Math.max(at, latestAt), at);
    }
    queries.saveCurrentNotificationRoster.run({ sessionId: session.id, at: event.at, rosterAt: at,
      members: JSON.stringify(members.map(person => douyinId(person.id))) });
    if (!roster) return;
    if (at == null) {
      // A future join time cannot establish which stay this uncalibrated observation saw.
      for (const person of members) queries.observeNotificationMember.run(session.id, douyinId(person.id), null);
      return;
    }
    queries.saveNotificationRoster.run(session.id, roster.baseline_at, at);

    const joined = [];
    for (const person of members) {
      const uid = douyinId(person.id);
      const previous = queries.notificationMember.get(session.id, uid);
      if (previous?.first_seen_at === null) continue;
      const joinedAt = asTime(person.joinedAt);
      if (joinedAt == null || joinedAt > at) {
        queries.observeNotificationMember.run(session.id, uid, at);
        continue;
      }
      queries.resolveNotificationMember.run(session.id, uid);
      // A later join timestamp cannot explain an earlier observation of the same UID.
      if (joinedAt > roster.baseline_at && (!previous || joinedAt <= previous.first_seen_at)) {
        joined.push({ id: uid, name: asName(person.name), roomId: asId(person.roomId) });
      }
    }
    if (joined.length && getNotificationSettings().enabled) enqueueJoinBatch(session.id, event, joined);
  }

  function enqueueJoinBatch(sessionId, event, joined) {
    const now = Date.now();
    const open = queries.openJoinBatch.get(sessionId, now);
    if (open) {
      const batch = JSON.parse(open.join_candidates);
      batch.members.push(...joined);
      queries.updateJoinBatch.run(JSON.stringify(batch), open.id);
      return;
    }
    const source = sessionParticipants(event).find(person => isSourceAnchor(event, person));
    const anchor = { id: event.anchorId || source?.id, name: event.anchor || source?.name, roomId: event.roomId };
    const payload = { title: '主播加入连麦', ...notificationLinks(event, source) };
    const deadline = now + JOIN_NOTIFICATION_WINDOW_MS;
    queries.enqueueJoin.run(sessionId, JSON.stringify(payload), deadline, deadline, JSON.stringify({ anchor, members: joined }));
  }

  function ingestPresence(event, previous) {
    if (event.at < (previous?.last_seen_at ?? -Infinity)) return;
    if (event.active === false) {
      if (!event.channelId || !previous?.channel_id || event.channelId === previous.channel_id) {
        const sessionEnded = setRoom(event, previous, null);
        return { observed: true, changed: sessionEnded || event.anchor !== (previous?.anchor ?? '') };
      }
      return;
    }
    if (event.active !== true || !event.channelId) return;
    if (queries.historicalSession.get(event.channelId, event.at, event.at)) return;
    const session = queries.activeSession.get(event.channelId) ?? addSession(event, '普通连麦');
    recordNotificationRoster(session, event);
    return recordRoom(session, event, previous, true);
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
    const result = recordRoom(session, event, previous,
      fresh && !settlement && existing?.settled_at == null && session.ended_at == null);
    const startedAt = existing?.started_at ?? event.startedAt ?? (settlement || event.ongoing ? null : event.at);
    const settledAt = existing?.settled_at ?? (settlement ? event.at : null);
    const scores = mergeScores(JSON.parse(existing?.scores ?? '[]'), settlement ? event.scores : undefined);
    const roundChanged = queries.upsertRound.run(
      session.id, event.channelId, event.battleId, mode, startedAt, settledAt, event.at, JSON.stringify(scores),
    ).changes > 0;
    return { ...result, changed: result.changed || roundChanged, playing: !settlement && settledAt == null };
  }

  function updateLive(event, observed, playing) {
    const mode = event.mode === '比拼' ? '比拼' : 'PK';
    const battle = liveBattles.get(event.channelId);
    if ((event.type === 'settlement' && battle?.id === event.battleId && battle.mode === mode) ||
        (event.finishedBattleId && battle?.id === event.finishedBattleId && battle.mode === 'PK')) {
      battle.finished = true;
    }
    if (!observed) return;

    const previous = liveRooms.get(event.roomId);
    if (event.active === false) {
      liveRooms.set(event.roomId, null);
    } else {
      setAvailability(event, true);
      const sameChannel = previous?.channelId === event.channelId ? previous : undefined;
      const peers = event.participants
        ? sessionParticipants(event).filter(person => !isSourceAnchor(event, person))
        : sameChannel?.peers ?? [];
      const previousStart = sameChannel?.startedAt;
      const startedAt = event.type === 'presence' && event.startedAt != null
        ? Math.min(previousStart ?? event.startedAt, event.startedAt)
        : previousStart;
      liveRooms.set(event.roomId, { channelId: event.channelId, peers, startedAt });
      if (playing) {
        const orderAt = event.startedAt ?? event.at;
        const sameBattle = battle?.id === event.battleId && battle.mode === mode;
        if (!battle || (sameBattle ? !battle.finished : orderAt >= battle.orderAt)) {
          liveBattles.set(event.channelId, {
            id: event.battleId,
            mode,
            orderAt: sameBattle ? Math.min(battle.orderAt, orderAt) : orderAt,
            startedAt: event.startedAt ?? (sameBattle ? battle.startedAt : null),
            endsAt: asTime(event.endsAt) ?? (sameBattle ? battle.endsAt : null),
          });
        }
      }
    }
    forgetBattleIfUnobserved(previous?.channelId);
  }

  function setAvailability(event, broadcasting) {
    const previous = availability.get(event.roomId);
    if (event.at < (previous?.at ?? -Infinity)) return;
    if (broadcasting && previous?.broadcasting === false && liveRooms.get(event.roomId) === null) {
      liveRooms.delete(event.roomId);
    }
    availability.set(event.roomId, { broadcasting, at: event.at });
  }

  function updateProfile(event) {
    if (!event.anchor && !event.anchorAvatarUrl) return false;
    const previous = queries.profile.get(event.roomId);
    const result = queries.setProfile.run(event.roomId, event.anchor, event.anchorAvatarUrl ?? null, event.at);
    return result.changes > 0 && (!previous ||
      (event.anchor && event.anchor !== previous.anchor) ||
      (event.anchorAvatarUrl && event.anchorAvatarUrl !== previous.avatar_url));
  }

  function liveBattleKey(channelId) {
    const battle = liveBattles.get(channelId);
    return battle && JSON.stringify([battle.id, battle.mode, battle.startedAt, battle.endsAt, battle.finished]);
  }

  function ingest(input) {
    if (closed || !input || !['profile', 'presence', 'battle', 'settlement'].includes(input.type)) return;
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
      openingTiming: undefined,
    };
    if (!event.roomId || event.at == null || !isEnabled(event.roomId)) return;
    const { entryId, ownerId, identityUnverified } = getRoomEntry(event.roomId);
    if (identityUnverified) return;
    if (event.entryId && event.entryId !== entryId) return;
    if (ownerId && event.anchorId && event.anchorId !== ownerId) {
      setEntryState(event.roomId, 'mismatch');
      return;
    }
    if (entryStates.get(event.roomId) === 'mismatch') return;
    event.entryId = entryId;
    if (event.type === 'profile') {
      const ownerChanged = event.anchorId && queries.setOwner.run(event.roomId, event.anchorId).changes > 0;
      const profileChanged = updateProfile(event);
      const wasBroadcasting = availability.get(event.roomId)?.broadcasting;
      if (typeof event.broadcasting === 'boolean') setAvailability(event, event.broadcasting);
      if (ownerChanged || profileChanged || wasBroadcasting !== availability.get(event.roomId)?.broadcasting) {
        dashboardChanged();
      }
      return;
    }
    let result;
    let profileChanged = false;
    db.exec('BEGIN IMMEDIATE');
    try {
      const previous = queries.roomStatus.get(event.roomId);
      event.anchor ||= previous?.anchor ?? '';
      result = event.type === 'presence' ? ingestPresence(event, previous) : ingestRound(event, previous);
      if (result?.observed && event.anchorAvatarUrl) {
        profileChanged = updateProfile(event);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (event.openingTiming) {
      const mark = { at: Date.now(), mono: performance.now() };
      const estimate = douyinClock.estimate(mark.at);
      if (estimate) {
        event.openingTiming.clockOffsetMs = estimate.at - mark.at;
        event.openingTiming.clockUncertaintyMs = estimate.latestAt - estimate.at;
      }
      reportTiming(event.openingTiming, mark);
    }
    const previousLive = JSON.stringify(liveRooms.get(event.roomId));
    const previousBattle = liveBattleKey(event.channelId);
    const wasBroadcasting = availability.get(event.roomId)?.broadcasting;
    updateLive(event, result?.observed, result?.playing);
    // Observation timestamps advance even when the page's live state and history stay the same.
    if (result?.changed || profileChanged || previousLive !== JSON.stringify(liveRooms.get(event.roomId)) ||
        previousBattle !== liveBattleKey(event.channelId) || wasBroadcasting !== availability.get(event.roomId)?.broadcasting) {
      dashboardChanged();
    }
  }

  async function publish(notification, { serverUrl, topic, token }) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const timing = onTiming && notification.notification_kind === 'opening' ? {
      sessionId: notification.session_id, notificationId: notification.id,
      channelId: notification.channel_id, firstSeenAt: notification.first_seen_at, kind: notification.kind,
    } : null;
    const requestTiming = timing && fetchImpl === fetch ? createNtfyTiming(serverUrl) : undefined;
    let resultMark;
    const result = (status, at, httpStatus = null) => {
      if (timing) reportTiming({
        ...timing, stage: 'ntfy-result', status, httpStatus, transport: requestTiming?.result(),
      }, resultMark);
      return { status, at };
    };
    try {
      const request = {
        method: 'POST', headers, body: JSON.stringify({ ...JSON.parse(notification.payload), topic }),
        redirect: 'error', signal: AbortSignal.timeout(5000),
      };
      if (timing) reportTiming({ ...timing, stage: 'ntfy-request' });
      const response = await (requestTiming
        ? requestTiming.run(() => fetchImpl(serverUrl, request))
        : fetchImpl(serverUrl, request));
      if (timing) resultMark = { at: Date.now(), mono: performance.now() };
      if (response.body) void response.body.cancel().catch(() => {});
      if (response.ok) return result('sent', Date.now(), response.status);
      logger.warn?.(`ntfy 返回 HTTP ${response.status}，通知记录 ${notification.id}`);
      if (response.status === 429) {
        const header = response.headers.get('Retry-After');
        const retryAt = header && /^\d+$/.test(header) ? Date.now() + Number(header) * 1000 : asTime(header);
        return result('pending', Math.max(Date.now() + 1000, retryAt ?? Date.now() + 60000), response.status);
      }
      return result(response.status >= 500 || response.status === 408 ? 'unknown' : 'failed', Date.now(), response.status);
    } catch {
      if (timing && !resultMark) resultMark = { at: Date.now(), mono: performance.now() };
      logger.warn?.(`ntfy 发送结果未知，通知记录 ${notification.id}`);
      return result('unknown', Date.now());
    }
  }

  function joinNotificationPayload(notification) {
    if (notification.ended_at != null) return null;
    const { anchor, members } = JSON.parse(notification.join_candidates);
    const present = new Set(JSON.parse(notification.current_members));
    const joined = members.filter(person => present.has(person.id));
    if (!joined.length) return null;

    let payload = JSON.parse(notification.payload);
    const anchorLeft = anchor.id && !present.has(anchor.id);
    if (anchorLeft) {
      const participants = JSON.parse(queries.session.get(notification.session_id).participants)
        .filter(person => present.has(person.id));
      let links = {};
      for (const room of queries.sessionActiveRooms.all(notification.session_id)) {
        const source = participants.find(person => room.owner_id ? person.id === room.owner_id : person.roomId === room.room_id);
        if (!source) continue;
        links = notificationLinks({ roomId: room.room_id, entryId: entries.get(room.room_id) }, source);
        break;
      }
      if (!links.click) {
        const source = participants.find(person => person.roomId || person.liveRoomId);
        if (source) links = notificationLinks(source, source);
      }
      payload = { title: payload.title, ...links };
    }
    const cohost = anchorLeft || joined.some(person => samePerson(anchor, person))
      ? '当前连麦' : `${broadcasterName(anchor)}的连麦`;
    return JSON.stringify({ ...payload, message: `${joined.map(broadcasterName).join('、')}加入了${cohost}。` });
  }

  function flush() {
    if (closed) return Promise.resolve();
    if (onTiming) {
      for (const opening of queries.skipEndedOpenings.all()) {
        reportTiming({ ...opening, stage: 'opening-skipped', status: 'skipped' });
      }
    } else {
      queries.skipEndedOpenings.run();
    }
    const settings = getNotificationSettings();
    if (!settings.enabled || !monitoringEnabled) return Promise.resolve();
    let next;
    while (publications.size < MAX_CONCURRENT_NOTIFICATIONS && (next = queries.ready.get(Date.now()))) {
      const { id } = next;
      if (queries.claim.run(id).changes === 0) continue;
      if (next.join_candidates) {
        next.payload = joinNotificationPayload(next);
        if (!next.payload) {
          queries.finish.run('skipped', Date.now(), id);
          continue;
        }
      }
      const request = publish(next, settings).then((result) => {
        queries.finish.run(result.status, result.at, id);
      }).finally(() => { publications.delete(request); });
      publications.add(request);
    }
    return Promise.all(publications).then(() => {
      if (!closed && monitoringEnabled && queries.ready.get(Date.now())) return flush();
    });
  }

  function withHistoryEntry(person) {
    const { id } = person;
    const monitoredRoom = id && queries.roomsByOwner.all(id).find(room => configuredIds.has(room.room_id));
    const roomId = monitoredRoom?.room_id ?? person.roomId;
    if (!roomId) return person;
    const { entryId, ownerId, identityUnverified } = getRoomEntry(roomId);
    const currentRoom = configuredEntry(entryId);
    if (identityUnverified || entryStates.get(roomId) === 'mismatch' ||
      (id && ownerId && id !== ownerId) || (currentRoom && currentRoom !== roomId)) {
      return { ...person, entryId: null };
    }
    return entryId === person.roomId ? person : { ...person, entryId };
  }

  function listSessions({ roomId, limit, before } = {}) {
    const id = asId(roomId);
    const size = Math.max(1, Math.min(MAX_HISTORY_ROWS, Number.parseInt(limit, 10) || 100));
    return queries.histories.all(id, id, before?.at ?? Number.MAX_SAFE_INTEGER, before?.id ?? 0, size).map((session) => ({
      id: session.id,
      channelId: session.channel_id,
      kind: session.kind,
      startedAt: asIso(session.started_at),
      firstSeenAt: asIso(session.first_seen_at),
      endedAt: asIso(session.ended_at),
      rooms: queries.historyRooms.all(session.id).map(room => withHistoryEntry({ ...room })),
      participants: JSON.parse(session.participants).map(withHistoryEntry),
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

  function listRooms(now = douyinClock.now()) {
    const savedRooms = new Map(queries.rooms.all().map(room => [room.room_id, room]));
    const profiles = new Map(queries.profiles.all().map(profile => [profile.room_id, profile]));
    const ids = configuredRooms ? configuredIds : new Set([...configuredIds, ...savedRooms.keys(), ...profiles.keys()]
      .filter(id => !removedIds.has(id)));
    return Array.from(ids, roomId => {
      const saved = savedRooms.get(roomId);
      const profile = profiles.get(roomId);
      if (saved && !profile?.avatar_url && !historicalAvatars.has(roomId)) {
        const avatar = readAvatar(queries.historicalAvatar.get(roomId)?.avatar_url);
        if (avatar) historicalAvatars.set(roomId, avatar);
      }
      const broadcasting = availability.get(roomId)?.broadcasting;
      const offline = broadcasting === false;
      const current = offline ? null : liveRooms.get(roomId);
      const battle = current && liveBattles.get(current.channelId);
      const playing = battle && !battle.finished && (battle.endsAt == null || now <= battle.endsAt + 3000);
      const startedAt = playing ? battle.startedAt : current?.startedAt;
      const endsAt = playing ? battle.endsAt : null;
      return {
        roomId,
        ...getRoomEntry(roomId),
        entryState: unverifiedHistory.has(roomId) ? 'unverified' : entryStates.get(roomId) ?? null,
        anchor: profile?.anchor || saved?.anchor || '',
        avatarUrl: profile?.avatar_url ?? historicalAvatars.get(roomId) ?? null,
        enabled: !pausedRooms.has(roomId),
        active: offline || liveRooms.has(roomId) ? Boolean(current) : null,
        offline,
        live: broadcasting === true,
        channelId: current?.channelId ?? null,
        lastSeenAt: asIso(saved?.last_seen_at),
        peers: (current?.peers ?? []).map(person => {
          if (!person.id || !person.roomId || getRoomEntry(person.roomId).ownerId !== person.id) return person;
          if (entryStates.get(person.roomId) === 'mismatch') return { ...person, entryId: null };
          return entries.has(person.roomId) ? { ...person, entryId: entries.get(person.roomId) } : person;
        }),
        mode: playing ? battle.mode : null,
        timer: endsAt != null
          ? { direction: 'down', target: endsAt }
          : startedAt != null ? { direction: 'up', target: startedAt } : null,
      };
    });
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

  return {
    ingest, flush, listSessions, listRooms, isEnabled, setEnabled, isMonitoringEnabled, setMonitoringEnabled,
    addRoom, removeRoom, purgeRemovedRooms, listRemovedHistoryRooms: () => queries.removedHistoryRooms.all(),
    roomIds: () => configuredIds.values(), getRoomEntry, updateRoomEntry, setEntryState, subscribeDashboard, close, douyinClock,
  };
}
