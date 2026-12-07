export const MEMBER_FALLBACK_MS = 8000;
const SIGNAL_COALESCE_MS = 1800;
const FAILED_RETRY_MS = 4000;
const HINT_EXPIRY_MS = 14_000;

export function createRosterRefreshPolicy() {
  const entries = new Map();
  let version = 0;

  function entry(channel) {
    let value = entries.get(channel);
    if (!value) {
      value = { attemptedAt: -Infinity, confirmedAt: -Infinity, failed: false };
      entries.set(channel, value);
      if (entries.size > 12) entries.delete(entries.keys().next().value);
    }
    return value;
  }

  return {
    confirmMembershipPush(channel, now) {
      entry(channel).confirmedAt = now;
    },
    hint(channel, reason, now, latency) {
      const value = entry(channel);
      value.hint = { reason, at: now, version: ++version, latency };
      return version;
    },
    take(channel, now, active = false) {
      const value = entry(channel);
      if (value.hint && now - value.hint.at > HINT_EXPIRY_MS) value.hint = undefined;
      const backoff = value.failed ? FAILED_RETRY_MS : SIGNAL_COALESCE_MS;
      if (value.inFlight || now - value.attemptedAt < backoff) return;
      if (!value.hint && (!active || now - value.confirmedAt < MEMBER_FALLBACK_MS)) return;
      const ticket = { channel, reason: value.hint?.reason ?? 'active membership guard',
        version: value.hint?.version ?? 0, ...(value.hint?.latency && { latency: value.hint.latency }) };
      value.inFlight = ticket;
      value.attemptedAt = now;
      return ticket;
    },
    finish(ticket, valid, now) {
      const value = entries.get(ticket.channel);
      if (!value || value.inFlight !== ticket) return false;
      value.inFlight = undefined;
      value.failed = !valid;
      if (valid) {
        value.confirmedAt = now;
        if (value.hint && value.hint.version <= ticket.version) value.hint = undefined;
      }
      return true;
    },
    channels() { return [...entries.keys()]; },
    forget(channel) { entries.delete(channel); },
    clear() { entries.clear(); },
  };
}
