import assert from 'node:assert/strict';
import test from 'node:test';
import { startDouyinWorker } from '../src/douyin-worker.mjs';

const fixture = `
import { createInterface } from 'node:readline';
const send = packet => process.stdout.write(JSON.stringify(packet) + '\\n');
process.stdout.write('{"kind":"rea');
setImmediate(() => process.stdout.write('dy","protocol":1}\\n'));
for await (const line of createInterface({ input: process.stdin })) {
  const { id, action, cookie } = JSON.parse(line);
  if (action === 'hold') continue;
  if (action === 'exit') process.exit(7);
  if (action === 'invalid') { process.stdout.write('{bad protocol}\\n'); continue; }
  if (action === 'oversized') { process.stdout.write('a'.repeat(12 * 1024 * 1024 + 1)); continue; }
  if (action === 'error') {
    send({ kind: 'result', id, error: 'remote diagnostic with an unsafe URL', failure: 'unsafe URL', httpStatus: 'unsafe URL' });
    continue;
  }
  if (action === 'proxy-error') {
    send({ kind: 'result', id, error: 'request failed', failure: 'proxy_http', httpStatus: 502, retryAfterMs: 1000 });
    continue;
  }
  if (action === 'rate-limit' || action === 'invalid-retry-after') {
    const retryAfterMs = action === 'rate-limit' ? 0 : '1000';
    send({ kind: 'result', id, error: 'request failed', failure: 'http_status', httpStatus: 429, retryAfterMs });
    continue;
  }
  if (action === 'large') { send({ kind: 'push', room: '10001', method: 'WebcastLinkMessage', payload: Buffer.alloc(7 * 1024 * 1024).toString('base64') }); }
  if (action === 'profile') {
    send({ kind: 'push', room: '10001', method: 'WebcastLinkMessage', payload: 'YWJj' });
    send({ kind: 'socket', room: '10001', connected: true });
    process.stdout.write('{"kind":"result","id":' + id + ',"data":{"room_id":7123456789012345678},"date":"Fri, 05 Dec 2025 00:00:00 GMT","age":"1"}\\n');
    continue;
  }
  send({ kind: 'result', id, data: { configured: Boolean(cookie) } });
}
`;

const startFixture = options => startDouyinWorker({
  workerPath: process.execPath, workerArgs: ['--input-type=module', '-e', fixture], ...options,
});

test('旧版采集器缺少协议版本时启动失败', async () => {
  await assert.rejects(startDouyinWorker({
    workerPath: process.execPath, workerArgs: ['-e', "console.log(JSON.stringify({kind:'ready'}))"],
  }), /采集器版本不匹配/);
});

test('纯数据采集器走标准输入和输出，保留大整数及 HTTP 时钟数据', async t => {
  const pushes = [];
  const sockets = [];
  const worker = await startFixture({
    onPush: message => pushes.push(message), onSocket: message => sockets.push(message),
  });
  t.after(() => worker.close());

  assert.deepEqual(await worker.call('configure', { cookie: 'session=synthetic' }), { configured: true });
  assert.deepEqual(await worker.call('profile', { room: '10001' }, { withMetadata: true }), {
    data: { room_id: '7123456789012345678' }, date: 'Fri, 05 Dec 2025 00:00:00 GMT', age: '1',
  });
  assert.deepEqual(pushes, [{ kind: 'push', room: '10001', method: 'WebcastLinkMessage', payload: 'YWJj' }]);
  assert.deepEqual(sockets, [{ kind: 'socket', room: '10001', connected: true }]);
  await assert.rejects(worker.call('error'), { message: '纯数据采集请求失败', code: 'worker_error' });
});

test('采集器仅传递 429 的有效等待时间，保留零值', async t => {
  const worker = await startFixture();
  t.after(() => worker.close());
  await assert.rejects(worker.call('rate-limit'), { code: 'http_status', httpStatus: 429, retryAfterMs: 0 });
  await assert.rejects(worker.call('proxy-error'), error => {
    assert.equal(error.message, '纯数据采集请求失败');
    assert.equal(error.code, 'proxy_http');
    assert.equal(error.httpStatus, 502);
    assert.ok(!('retryAfterMs' in error));
    return true;
  });
  await assert.rejects(worker.call('invalid-retry-after'), error => error.httpStatus === 429 && !('retryAfterMs' in error));
});

test('取消纯数据采集器时拒绝未完成请求并正常退出', async () => {
  const abort = new AbortController();
  const fatal = [];
  const worker = await startFixture({ signal: abort.signal, onFatal: error => fatal.push(error) });
  const pending = worker.call('hold');
  const rejected = assert.rejects(pending, /已停止/);
  abort.abort();
  await rejected;
  await worker.close();
  await assert.rejects(worker.call('profile'), /已停止/);
  assert.deepEqual(fatal, []);
});

test('采集器允许接收经过 base64 扩展的协议有效负载', async t => {
  const events = [];
  const worker = await startFixture({ onPush: event => events.push(event) });
  t.after(() => worker.close());
  await worker.call('large');
  assert.equal(Buffer.from(events[0].payload, 'base64').length, 7 * 1024 * 1024);
});

for (const [action, error] of [['exit', /已退出（7）/], ['invalid', /无效消息/], ['oversized', /消息过长/]]) {
  test(`纯数据采集器 ${action} 时拒绝未完成请求并报告退出`, async t => {
    const fatal = Promise.withResolvers();
    const worker = await startFixture({ onFatal: failure => fatal.resolve(failure) });
    t.after(() => worker.close());
    await assert.rejects(worker.call(action), error);
    assert.match((await fatal.promise).message, error);
  });
}
