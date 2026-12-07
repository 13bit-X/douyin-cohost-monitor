import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createNtfyTiming } from '../src/ntfy-timing.mjs';

test('ntfy 连接计时区分新连接和复用连接，记录请求体发出到响应头', async t => {
  const sockets = new Set();
  const server = createServer(async (request, response) => {
    sockets.add(request.socket);
    for await (const _ of request) { /* Consume the request body. */ }
    await delay(25);
    response.end('OK');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/`;
  const publish = async () => {
    const timing = createNtfyTiming(url);
    const response = await timing.run(() => fetch(url, { method: 'POST', body: 'test' }));
    assert.equal(await response.text(), 'OK');
    return timing.result();
  };

  const first = await publish();
  assert.equal(first.connection, 'new');
  assert.ok(first.connectMs >= 0);
  assert.ok(first.socketWaitMs >= first.connectMs);
  assert.ok(first.responseHeadersMs >= 0);

  await delay(10);
  const second = await publish();
  assert.equal(sockets.size, 1);
  assert.equal(second.connection, 'reused');
  assert.equal(second.connectMs, undefined);
  assert.ok(second.socketWaitMs >= 0);
  assert.ok(second.responseHeadersMs >= 0);
});

test('ntfy 连接计时忽略同一作用域内对其他来源的请求', async t => {
  const server = createServer((_, response) => response.end());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/`;
  const timing = createNtfyTiming('http://127.0.0.1:1/');
  const response = await timing.run(() => fetch(url, { method: 'POST' }));
  await response.text();
  assert.equal(timing.result(), undefined);
});
