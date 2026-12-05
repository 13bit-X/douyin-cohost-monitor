import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

export class NotificationSettingsError extends Error {}

function parseSettings({ enabled, serverUrl, topic, token }) {
  if (typeof enabled !== 'boolean') throw new NotificationSettingsError('请选择是否启用通知');
  if (typeof serverUrl !== 'string' || serverUrl.length > 2048) {
    throw new NotificationSettingsError('请输入有效的 ntfy 服务地址');
  }
  let url = serverUrl.trim();
  if (url || enabled) {
    const parsed = URL.parse(url);
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password
      || parsed.href.includes('?') || parsed.href.includes('#')) {
      throw new NotificationSettingsError('请输入 HTTP 或 HTTPS 服务地址，地址中不能包含账号、密码、查询参数或片段');
    }
    url = parsed.href;
  }
  if (typeof topic !== 'string' || ((topic.trim() || enabled) && !/^[a-zA-Z0-9_-]{1,64}$/.test(topic.trim()))) {
    throw new NotificationSettingsError('主题须为 1 至 64 个字母、数字、下划线或连字符');
  }
  if (typeof token !== 'string' || !/^[!-~]{0,1024}$/.test(token.trim())) {
    throw new NotificationSettingsError('请输入有效的访问令牌');
  }
  return { enabled, serverUrl: url, topic: topic.trim(), token: token.trim() };
}

export function createNotificationSettings(path, env) {
  let current;
  try {
    current = parseSettings(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('无法读取已保存的通知配置');
    const topic = env.NTFY_TOPIC?.trim() ?? '';
    current = parseSettings({
      enabled: Boolean(topic),
      serverUrl: env.NTFY_URL?.trim() || (topic ? 'https://ntfy.sh/' : ''),
      topic,
      token: env.NTFY_TOKEN ?? '',
    });
  }

  function status() {
    const { token, ...settings } = current;
    return { ...settings, tokenConfigured: Boolean(token) };
  }

  function save(input) {
    const requestedToken = input?.token;
    const next = parseSettings({
      enabled: input?.enabled, serverUrl: input?.serverUrl, topic: input?.topic,
      token: requestedToken === undefined ? '' : requestedToken,
    });
    if (requestedToken === undefined && next.serverUrl === current.serverUrl) next.token = current.token;

    const temporary = path + '.' + randomUUID();
    try {
      writeFileSync(temporary, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
      renameSync(temporary, path);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
    current = next;
    return status();
  }

  return { get current() { return current; }, status, save };
}
