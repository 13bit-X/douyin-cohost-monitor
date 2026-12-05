import { readAvatar } from './douyin-avatar.mjs';
import { isRoomId, parseRoomInput, roomUrl } from './douyin-room.mjs';
import { douyinId, parseDouyinJson } from './douyin-snapshot.mjs';

const MAX_HTML_BYTES = 8 * 1024 * 1024;
const HTML_TIMEOUT = 8000;
const DESKTOP_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';
const scripts = /<script\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script\s*>/gi;
const entities = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };

export class RoomVerificationError extends Error {}

function decodeAttribute(value) {
  return value.replace(/&(#(?:x[\da-f]+|\d+)|amp|quot|apos|lt|gt);/gi, (entity, code) => {
    if (!code.startsWith('#')) return entities[code.toLowerCase()];
    const hex = code[1]?.toLowerCase() === 'x';
    const point = Number.parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10);
    return point <= 0x10ffff ? String.fromCodePoint(point) : entity;
  });
}

function readProfile(html, secUid) {
  const prefix = 'self.__pace_f.push(';
  for (const [, , body] of html.matchAll(scripts)) {
    const source = body.trim().replace(/;$/, '');
    if (!source.startsWith(prefix) || !source.endsWith(')') || !source.includes(secUid)) continue;
    let data;
    try {
      data = JSON.parse(source.slice(prefix.length, -1))[1];
    } catch {
      continue;
    }
    if (typeof data !== 'string') continue;
    for (const line of data.split('\n')) {
      const boundary = line.indexOf(':');
      if (boundary === -1 || !line.includes(secUid)) continue;
      try {
        const user = parseDouyinJson(line.slice(boundary + 1))?.[3]?.user?.user;
        if (user?.secUid !== secUid) continue;
        const roomId = [user.uniqueId, user.shortId].find(value => value !== '0' && isRoomId(value));
        const ownerId = douyinId(user.uid);
        if (roomId && ownerId && typeof user.nickname === 'string' && user.nickname.trim()) {
          return { roomId, ownerId, anchor: user.nickname, avatarUrl: readAvatar(user.avatarUrl),
            broadcasting: user.liveStatus === 0 ? false : undefined };
        }
      } catch {
        // Other embedded rows may contain non-JSON data.
      }
    }
  }
  return null;
}

function readRoomPage(html, roomId) {
  if (/<title\b[^>]*>[^<]*验证码[^<]*<\/title\s*>/i.test(html)) return { roomId, pending: true };
  for (const [, attrs] of html.matchAll(scripts)) {
    const attributes = attrs.matchAll(/\s+([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g);
    const attribute = attributes.find(([, name]) => name.toLowerCase() === 'data-anchor-info');
    const value = attribute?.[2] ?? attribute?.[3] ?? attribute?.[4];
    if (!value) continue;
    try {
      const host = parseDouyinJson(decodeAttribute(value));
      const ownerId = douyinId(host?.id_str) ?? douyinId(host?.id);
      if (ownerId && typeof host.nickname === 'string' && host.nickname.trim()) {
        return { roomId, ownerId, anchor: host.nickname, avatarUrl: readAvatar(host.avatar) };
      }
    } catch {
      // An invalid script does not verify the room identity.
    }
  }
  return null;
}

async function fetchHtml(url, { cookies, fetchImpl, signal }) {
  const timeout = AbortSignal.timeout(HTML_TIMEOUT);
  const headers = {
    'user-agent': DESKTOP_USER_AGENT,
    'accept': 'text/html',
    'accept-language': 'zh-CN,zh;q=0.9',
  };
  if (cookies.length) headers.cookie = cookies.map(({ name, value }) => name + '=' + value).join('; ');
  const response = await fetchImpl(url, { headers, redirect: 'manual',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!response.ok || !response.body || !/^text\/html\b/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    return '';
  }
  let size = 0;
  const decoder = new TextDecoder();
  const parts = [];
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_HTML_BYTES) return '';
    parts.push(decoder.decode(chunk, { stream: true }));
  }
  parts.push(decoder.decode());
  return parts.join('');
}

export async function verifyRoomPage({ roomId, profileUrl, secUid }, { cookies = [], fetchImpl = fetch, signal } = {}) {
  if (profileUrl) {
    const profile = parseRoomInput(profileUrl);
    if (profile?.profileUrl !== profileUrl || profile.secUid !== secUid) return null;
    const result = readProfile(await fetchHtml(profileUrl, { cookies: [], fetchImpl, signal }), secUid);
    if (result) return result;
    throw new RoomVerificationError('直连未能读取抖音主页的主播资料，请在抖音查看主播的抖音号或直播间链接后添加');
  }
  if (!isRoomId(roomId)) return null;
  const result = readRoomPage(await fetchHtml(roomUrl(roomId), { cookies, fetchImpl, signal }), roomId);
  if (result) return result;
  throw new RoomVerificationError('直连未能核实直播间，请检查抖音号或直播间链接，并在「Cookie 设置」中配置或更新 Cookie 后重试');
}
