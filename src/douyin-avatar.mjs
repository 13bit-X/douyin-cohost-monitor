export const DOUYIN_AVATAR_DOMAINS = ['douyinpic.com', 'douyincdn.com'];

function acceptedUrl(value) {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return undefined;
    if (!DOUYIN_AVATAR_DOMAINS.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain))) {
      return undefined;
    }
    return url.href;
  } catch {
    return undefined;
  }
}

export function readAvatar(...values) {
  for (const value of values) {
    const urls = Array.isArray(value?.url_list) ? value.url_list : [value];
    for (const candidate of urls) {
      const url = acceptedUrl(candidate);
      if (url) return url;
    }
  }
  return undefined;
}
