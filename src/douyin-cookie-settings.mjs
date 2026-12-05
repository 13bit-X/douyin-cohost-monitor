import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { parseDouyinCookies } from './douyin.mjs';

export function createCookieSettings(path, fallback) {
  // An explicitly cleared Cookie stays cleared when the service restarts.
  let header = fallback;
  try {
    header = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof header !== 'string') throw new Error('Cookie 配置文件格式无效');
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('无法读取已保存的抖音 Cookie 配置');
  }
  let cookies = parseDouyinCookies(header);
  return {
    get cookies() { return cookies; },
    status: () => ({ configured: cookies.length > 0 }),
    save(header, nextCookies) {
      const temporary = path + '.' + randomUUID();
      try {
        writeFileSync(temporary, JSON.stringify(header), { flag: 'wx', mode: 0o600 });
        renameSync(temporary, path);
        cookies = nextCookies;
      } catch (error) {
        rmSync(temporary, { force: true });
        throw error;
      }
    },
  };
}
