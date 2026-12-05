const liveOrigin = 'https://live.douyin.com';
const profileOrigin = 'https://www.douyin.com';

export function isRoomId(value) {
  return typeof value === 'string' && (/^\d{1,32}$/.test(value) ||
    (/^[A-Za-z0-9_.]{1,16}$/.test(value) && value !== '.' && value !== '..'));
}

export function roomUrl(roomId) {
  return liveOrigin + '/' + encodeURIComponent(roomId);
}

export function parseRoomInput(value) {
  if (typeof value !== 'string') return null;
  const input = value.trim();
  if (isRoomId(input)) return { roomId: input };
  try {
    const url = new URL(input);
    if (url.username || url.password) return null;
    if (url.origin === liveOrigin) {
      const roomId = decodeURIComponent(/^\/([^/]+)\/?$/.exec(url.pathname)?.[1] ?? '');
      if (isRoomId(roomId)) return { roomId };
    }
    if (url.origin === profileOrigin) {
      const secUid = /^\/user\/(MS4[A-Za-z0-9_-]+)\/?$/.exec(url.pathname)?.[1];
      if (secUid) return { secUid, profileUrl: profileOrigin + '/user/' + secUid };
    }
  } catch {
    // Only supported Douyin URLs and room identifiers are accepted.
  }
  return null;
}
