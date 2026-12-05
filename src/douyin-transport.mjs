import { observeDouyin } from './douyin.mjs';
import { observeDouyinDirect } from './douyin-direct.mjs';

export async function observeDouyinAuto(options, engines = { browser: observeDouyin, direct: observeDouyinDirect }) {
  let current;
  let closing = false;
  let closePromise;
  const modeFor = cookies => cookies.length ? 'direct' : 'browser';

  async function open(cookies) {
    options.signal?.throwIfAborted();
    const mode = modeFor(cookies);
    const slot = { mode, pending: [], retired: false };
    slot.collector = await engines[mode]({ ...options, cookies,
      ingest(event) {
        if (slot.retired || closing) return;
        if (slot === current) options.ingest(event);
        else {
          slot.pending.push(event);
          if (slot.pending.length > 512) slot.pending.shift();
        }
      },
      onFatal(error) {
        if (slot.retired || closing) return;
        if (slot === current) options.onFatal?.(error);
        else slot.failure = error;
      },
    });
    return slot;
  }

  async function retire(slot) {
    slot.retired = true;
    slot.pending = [];
    await slot.collector.close();
  }

  function activate(slot) {
    current = slot;
    const pending = slot.pending;
    slot.pending = [];
    for (const event of pending) {
      try { options.ingest(event); }
      catch { options.logger?.warn('处理切换期间的采集事件失败'); }
    }
  }

  const initial = await open(options.cookies ?? []);
  if (initial.failure || options.signal?.aborted) {
    await retire(initial);
    options.signal?.throwIfAborted();
    throw initial.failure;
  }
  activate(initial);

  return {
    get mode() { return current.mode; },
    refresh: () => current.collector.refresh(),
    resolveRoom: input => current.collector.resolveRoom(input),
    close() {
      closing = true;
      closePromise ??= retire(current);
      return closePromise;
    },
    async replaceCookies(cookies, save) {
      if (closing) throw new Error('采集器已停止');
      if (modeFor(cookies) === current.mode) return current.collector.replaceCookies(cookies, save);
      const next = await open(cookies);
      try {
        options.signal?.throwIfAborted();
        if (closing) throw new Error('采集器已停止');
        if (next.failure) throw next.failure;
        save();
      } catch (error) {
        await retire(next).catch(() => {});
        throw error;
      }
      const previous = current;
      activate(next);
      await retire(previous).catch(() => options.logger?.warn('无法关闭原采集器'));
    },
  };
}
