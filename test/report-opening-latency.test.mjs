import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('../scripts/report-opening-latency.mjs', import.meta.url));
const since = '2026-12-07T19:17:17+08:00';
const cutoff = Date.parse(since);

function opening(runId, id, roomId, at, ackInMs = 1000) {
  const fields = { runId, roomId, sessionId: id, notificationId: id, channelId: `${id}`, kind: 'PK' };
  const committed = { ...fields, stage: 'opening-committed', mark: { at, mono: 100 }, startedAt: at - 500,
    status: 'pending', ongoing: false, latency: { connected: true, clock: { offsetMs: 0, uncertaintyMs: 10 } } };
  const requested = { ...fields, stage: 'ntfy-request', mark: { at: at + 10, mono: 110 } };
  const result = { ...fields, stage: 'ntfy-result', status: 'sent', mark: { at: at + ackInMs, mono: 100 + ackInMs } };
  return [committed, requested, result];
}

test('按新接入时点选跨房间样本，跨重启只合并投递结果', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'douyin-opening-report-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const baseline = join(dir, 'baseline.log');
  const first = join(dir, 'previous-run.log');
  const next = join(dir, 'next-run.log');
  const write = (path, records) => writeFile(path, records.map(record => `douyin-latency ${JSON.stringify(record)}\n`).join(''));
  const batch = (runId, room, at, ackInMs) => Array.from({ length: 30 }, (_, i) =>
    opening(runId, i + 1, room, at + 1000 * i, ackInMs)).flat();
  const [ended, attempted, limited] = opening('a', 100, 'room-candidate', cutoff + 60000);
  const [retried, firstRequest, firstResult] = opening('a', 101, 'room-candidate', cutoff + 61000);
  const [, newRequest, delivered] = opening('b', 101, 'room-candidate', cutoff + 65000);
  await Promise.all([
    write(baseline, batch('baseline', 'room-baseline', cutoff - 60000, 2500)),
    write(first, [...opening('a', 99, 'room-candidate', cutoff - 3000),
      ...batch('a', 'room-candidate', cutoff, 700), ended, attempted, { ...limited, status: 'pending' },
      { ...retried, firstSeenAt: retried.startedAt }, { ...firstRequest, firstSeenAt: retried.startedAt },
      { ...firstResult, firstSeenAt: retried.startedAt, status: 'pending' }]),
    write(next, [{ ...limited, runId: 'b', firstSeenAt: ended.startedAt,
      stage: 'opening-skipped', status: 'skipped', mark: { at: cutoff + 64000, mono: 5 } },
    { ...newRequest, firstSeenAt: retried.startedAt }, { ...delivered, firstSeenAt: retried.startedAt }]),
  ]);

  const run = (...flags) => JSON.parse(execFileSync(process.execPath,
    [script, '--reference', baseline, '--since', since, ...flags, next, first], { encoding: 'utf8' }));
  const report = run();
  assert.deepEqual(report.comparison.baseline, { n: 30, p50Ms: 3000, p90Ms: 3000 });
  assert.deepEqual(report.comparison.candidate, { n: 30, p50Ms: 1200, p90Ms: 1200 });
  assert.equal(report.comparison.meetsLatencyTarget, true);
  assert.deepEqual(report.naturalOpening.statuses, { sent: 31, skipped: 1 });
  assert.equal(report.naturalOpening.startToAck.n, 30);
  assert.equal(report.naturalOpening.requestToAck.n, 31);
  assert.equal(run('--same-rooms').comparison.candidate.n, 0);
  assert.equal(spawnSync(process.execPath, [script, '--since', since.slice(0, -6), first]).status, 1);
});
