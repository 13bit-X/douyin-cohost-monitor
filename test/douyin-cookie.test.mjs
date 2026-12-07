import assert from 'node:assert/strict';
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseDouyinCookies } from '../src/douyin.mjs';
import { createCookieSettings } from '../src/douyin-cookie-settings.mjs';
import { createHistoryServer } from '../src/history.mjs';

test('parses Cookie request headers and scopes them to the live site', () => {
  assert.deepEqual(parseDouyinCookies(' Cookie: guest=example==; empty=; quoted="abc"; '), [
    { name: 'guest', value: 'example==', url: 'https://live.douyin.com' },
    { name: 'empty', value: '', url: 'https://live.douyin.com' },
    { name: 'quoted', value: '"abc"', url: 'https://live.douyin.com' },
  ]);
  assert.deepEqual(parseDouyinCookies(), []);
  assert.deepEqual(parseDouyinCookies('   '), []);
});

test('rejects invalid Cookie headers without including their values in errors', () => {
  for (const header of ['bad name=synthetic', 'a=synthetic; a=duplicate', 'a=synthetic\r\nb=another']) {
    assert.throws(() => parseDouyinCookies(header), error =>
      error.message.startsWith('DOUYIN_COOKIE') && !error.message.includes('synthetic'));
  }
});

test('web Cookie settings are write-only, applied atomically and restored after restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'douyin-cookie-settings-'));
  const path = join(directory, 'douyin-cookie.json');
  const cookieSettings = createCookieSettings(path, 'guest=fallback');
  let fail = false;
  let applied;
  let queryBlockedUntil;
  const server = createHistoryServer({
    cookieSettings,
    getQueryBlockedUntil: () => queryBlockedUntil,
    async replaceCookies(cookies, save) {
      if (fail) throw new Error('example rejected');
      save();
      applied = cookies;
    },
  });
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port + '/api/settings/douyin-cookie';
    const put = (cookie, site = 'same-origin') => fetch(url, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': site },
      body: JSON.stringify({ cookie }),
    });
    const restored = () => createCookieSettings(path, 'guest=fallback');
    assert.equal(restored().cookies[0].value, 'fallback');
    assert.equal((await put('guest=cross-site', 'cross-site')).status, 403);
    assert.equal((await put('invalid synthetic')).status, 400);
    assert.deepEqual(await (await put('guest=updated')).json(), { configured: true });
    assert.equal(applied[0].value, 'updated');
    assert.equal(restored().cookies[0].value, 'updated');
    assert.deepEqual(await (await fetch(url)).json(), { configured: true });
    queryBlockedUntil = Date.now() + 120_000;
    assert.deepEqual(await (await put('guest=replacement')).json(), { configured: true, queryBlockedUntil });
    assert.deepEqual(await (await fetch(url)).json(), { configured: true, queryBlockedUntil });
    fail = true;
    const rejected = await put('guest=example');
    assert.equal(rejected.status, 500);
    assert.doesNotMatch(await rejected.text(), /example/);
    assert.equal(restored().cookies[0].value, 'replacement');
    fail = false;
    assert.deepEqual(await (await put('')).json(), { configured: false });
    assert.deepEqual(applied, []);
    assert.deepEqual(restored().cookies, []);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(directory);
  }
});
