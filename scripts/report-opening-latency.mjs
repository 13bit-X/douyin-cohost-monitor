import { createReadStream } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

const prefix = 'douyin-latency ';
const args = process.argv.slice(2);
const reference = args[0] === '--reference' ? args.splice(0, 2)[1] : undefined;
const paths = new Set(args.map(path => resolve(path)));
if (!paths.size || args.some(arg => arg.startsWith('--'))) {
  console.error('用法：node scripts/report-opening-latency.mjs [--reference 基线日志] <日志文件> [更多日志文件]');
  process.exit(1);
}

async function readLogs(logPaths) {
  const openings = new Map();
  const rosterResults = {};
  const earlyRosterResults = {};
  const runs = new Set();
  let malformedLines = 0;
  for (const path of logPaths) {
    const lines = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.startsWith(prefix)) continue;
      let record;
      try {
        record = JSON.parse(line.slice(prefix.length));
      } catch {
        malformedLines++;
        continue;
      }
      runs.add(record.runId);
      if (record.stage === 'roster-result') {
        const key = record.status ?? 'unknown';
        rosterResults[key] = (rosterResults[key] ?? 0) + 1;
        if (record.reason === 'early-roster-hint') earlyRosterResults[key] = (earlyRosterResults[key] ?? 0) + 1;
      }
      if (record.notificationId == null) continue;
      const key = `${record.runId}/${record.notificationId}`;
      const opening = openings.get(key) ?? {};
      openings.set(key, opening);
      if (record.stage === 'opening-committed') opening.commit = record;
      if (record.stage === 'ntfy-request') {
        opening.request ??= record;
        opening.latestRequest = record;
      }
      if (record.stage === 'ntfy-result') opening.result = record;
    }
  }
  return { samples: [...openings.values()].filter(({ commit }) => commit).map(toSample),
    runs: runs.size, malformedLines, rosterResults, earlyRosterResults };
}

function elapsed(start, end) {
  const ms = end?.mono - start?.mono;
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

function summarize(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return { n: 0 };
  const lower = sorted[Math.floor((sorted.length - 1) / 2)];
  const upper = sorted[Math.floor(sorted.length / 2)];
  return { n: sorted.length, p50Ms: Math.round((lower + upper) / 2), p90Ms: Math.round(sorted[Math.ceil(sorted.length * 0.9) - 1]) };
}

function toSample({ commit, request, latestRequest, result }) {
  const { latency, mark } = commit;
  const offset = latency?.clock?.offsetMs ?? commit.clockOffsetMs;
  const uncertainty = latency?.clock?.uncertaintyMs ?? commit.clockUncertaintyMs;
  const startToCommit = mark.at + offset - commit.startedAt;
  const commitToAck = result?.status === 'sent' ? elapsed(mark, result.mark) : null;
  const usableStart = Number.isFinite(commit.startedAt) && Number.isFinite(offset) && Number.isFinite(uncertainty) &&
    startToCommit >= 0;
  const connected = latency?.connected;
  const cohort = commit.ended ? 'ended-before-discovery' : commit.ongoing === true ? 'already-in-progress' :
    !usableStart || commit.ongoing !== false ? 'unknown-start' : connected !== true ? 'no-push-connection' : 'natural-opening';
  const discoveryToCommit = elapsed(latency?.discovered, mark);
  const startToDiscovery = usableStart && discoveryToCommit != null ? startToCommit - discoveryToCommit : null;
  const earlierSignals = (latency?.earlierLinkSignals ?? []).flatMap(({ kind, mark: signalMark }) => {
    const lead = elapsed(signalMark, latency.discovered);
    if (lead == null || lead === 0) return [];
    return [{ kind, lead, afterStart: startToDiscovery != null && startToDiscovery - lead >= uncertainty }];
  });
  return {
    kind: commit.kind, source: latency?.source ?? 'unknown', cohort, status: result?.status ?? commit.status,
    roomId: commit.roomId, committedAt: mark.at,
    sessionKey: `${commit.channelId}/${commit.startedAt}`,
    startToAck: commitToAck != null && usableStart ? startToCommit + commitToAck : null,
    startToCommit: usableStart ? startToCommit : null,
    startToDiscovery: startToDiscovery >= 0 ? startToDiscovery : null,
    discoveryToCommit,
    rosterWait: elapsed(latency?.discovered, latency?.rosterStarted),
    rosterQuery: elapsed(latency?.rosterStarted, latency?.rosterFinished),
    commitToRequest: elapsed(mark, request?.mark),
    requestToAck: result?.status === 'sent' ? elapsed(latestRequest?.mark, result.mark) : null,
    clockUncertainty: usableStart ? uncertainty : null,
    transport: result?.transport,
    earlierSignals,
  };
}

function report(group) {
  const statuses = {};
  for (const row of group) statuses[row.status] = (statuses[row.status] ?? 0) + 1;
  const metrics = ['startToAck', 'startToCommit', 'startToDiscovery', 'discoveryToCommit', 'rosterWait', 'rosterQuery',
    'commitToRequest', 'requestToAck', 'clockUncertainty'];
  return { count: group.length, statuses, ...Object.fromEntries(metrics.map(key => [key, summarize(group.map(row => row[key]))])) };
}

function groupBy(key, group) {
  return Object.fromEntries([...new Set(group.map(row => row[key]))]
    .map(value => [value, report(group.filter(row => row[key] === value))]));
}

const { samples, ...logStats } = await readLogs(paths);
const natural = samples.filter(row => row.cohort === 'natural-opening');
const acknowledgedWithTransport = natural.filter(row => row.status === 'sent' && row.transport);
const connections = Object.fromEntries(['new', 'reused', 'unknown'].map(label => {
  const group = acknowledgedWithTransport.filter(row => row.transport.connection === label);
  const measures = ['socketWaitMs', 'connectMs', 'responseHeadersMs'];
  return [label, { count: group.length, requestToAck: summarize(group.map(row => row.requestToAck)),
    ...Object.fromEntries(measures.map(key => [key, summarize(group.map(row => row.transport[key]))])) }];
}));
const earlierSignals = Object.fromEntries(['roster-hint', 'invite', 'unknown'].map(kind => {
  const openings = natural.filter(row => row.earlierSignals.some(signal => signal.kind === kind));
  const earliestLeads = openings.map(row => Math.max(...row.earlierSignals.filter(signal => signal.kind === kind)
    .map(signal => signal.lead)));
  const afterStartLeads = openings.flatMap(row => {
    const leads = row.earlierSignals.filter(signal => signal.kind === kind && signal.afterStart).map(signal => signal.lead);
    return leads.length ? [Math.max(...leads)] : [];
  });
  return [kind, { earliestLead: summarize(earliestLeads), leadAfterConfidentStart: summarize(afterStartLeads) }];
}));
function validOpenings(rows) {
  const valid = rows.filter(row => row.cohort === 'natural-opening' && Number.isFinite(row.startToAck))
    .sort((a, b) => a.committedAt - b.committedAt);
  const unique = new Map();
  for (const row of valid) if (!unique.has(row.sessionKey)) unique.set(row.sessionKey, row);
  return { first: [...unique.values()].slice(0, 30), duplicates: valid.length - unique.size };
}

function countByRoom(rows) {
  const counts = {};
  for (const row of rows) counts[row.roomId] = (counts[row.roomId] ?? 0) + 1;
  return counts;
}

let comparison;
if (reference) {
  const baseline = validOpenings((await readLogs([resolve(reference)])).samples);
  const baselineRooms = new Set(baseline.first.map(row => row.roomId));
  const candidate = validOpenings(natural.filter(row => baselineRooms.has(row.roomId)));
  const before = summarize(baseline.first.map(row => row.startToAck));
  const after = summarize(candidate.first.map(row => row.startToAck));
  const target = before.n === 30 ? { p50Ms: before.p50Ms * 4 / 5, p90Ms: before.p90Ms } : undefined;
  comparison = {
    baseline: before, candidate: after, target,
    meetsLatencyTarget: target && after.n === 30 ? after.p50Ms <= target.p50Ms && after.p90Ms <= target.p90Ms : null,
    baselineRooms: countByRoom(baseline.first), candidateRooms: countByRoom(candidate.first),
    baselineDuplicates: baseline.duplicates, candidateDuplicates: candidate.duplicates,
    candidateEarlyRosterOpenings: candidate.first.filter(row => row.source === 'early-roster-hint').length,
  };
}
console.log(JSON.stringify({ ...logStats,
  naturalOpening: report(natural), naturalByKind: groupBy('kind', natural), naturalBySource: groupBy('source', natural),
  cohorts: groupBy('cohort', samples), diagnostics: { connections, earlierSignals }, comparison }, null, 2));
