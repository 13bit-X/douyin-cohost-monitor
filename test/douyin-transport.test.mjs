import assert from 'node:assert/strict';
import test from 'node:test';
import { observeDouyinAuto } from '../src/douyin-transport.mjs';

const cookies = [{ name: 'session', value: 'synthetic' }];

function enginesFixture() {
  const activity = [];
  const engines = Object.fromEntries(['browser', 'direct'].map(mode => [mode, async options => {
    activity.push('open ' + mode);
    options.ingest(mode + ' initial');
    return {
      async close() { activity.push('close ' + mode); options.ingest(mode + ' stale'); },
      async replaceCookies(next, save) { save(); activity.push('replace ' + mode); },
    };
  }]));
  return { activity, engines };
}

test('自动模式从访客开始，保存 Cookie 后直连，恢复访客时切回浏览器', async t => {
  const { activity, engines } = enginesFixture();
  const events = [];
  const collector = await observeDouyinAuto({ cookies: [], ingest: event => events.push(event) }, engines);
  t.after(() => collector.close());
  assert.equal(collector.mode, 'browser');
  await collector.replaceCookies(cookies, () => activity.push('save Cookie'));
  assert.equal(collector.mode, 'direct');
  await collector.replaceCookies(cookies, () => activity.push('save new Cookie'));
  await collector.replaceCookies([], () => activity.push('clear Cookie'));
  assert.equal(collector.mode, 'browser');
  assert.deepEqual(events, ['browser initial', 'direct initial', 'browser initial']);
  assert.deepEqual(activity, ['open browser', 'open direct', 'save Cookie', 'close browser', 'save new Cookie',
    'replace direct', 'open browser', 'clear Cookie', 'close direct']);
});

test('跨模式保存失败时只关闭候选采集器', async t => {
  const { activity, engines } = enginesFixture();
  const events = [];
  const collector = await observeDouyinAuto({ cookies, ingest: event => events.push(event) }, engines);
  t.after(() => collector.close());
  await assert.rejects(collector.replaceCookies([], () => { throw new Error('write failed'); }), /write failed/);
  assert.equal(collector.mode, 'direct');
  assert.deepEqual(activity, ['open direct', 'open browser', 'close browser']);
  assert.deepEqual(events, ['direct initial']);
});
