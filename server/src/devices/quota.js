// Your devices: relayed bytes per account and UTC day (DEVICE_RELAY_MB_PER_DAY). Counted in memory as frames pass and
// written to device_relay_usage every few seconds (and when the server stops), so a busy relay does not write the
// database for every frame. One server process.
import { addRelayUsage, pruneRelayUsage, relayUsed, utcDay } from './store.js';

/** @param {{ db: import('node:sqlite').DatabaseSync, mbPerDay: number, log: { warn: Function } }} opts */
export function createRelayQuota({ db, mbPerDay, log }) {
  /** userId -> { day, bytes (today: stored + not yet written), pending (not yet written) } */
  const usage = new Map();
  const limit = Math.floor(mbPerDay * 1024 * 1024);
  let prunedDay = '';

  function write(userId, u) {
    if (!u.pending) return;
    try {
      addRelayUsage(db, userId, u.day, u.pending);
    } catch (err) {
      // the account was deleted meanwhile (its usage went with it)
      if (!/FOREIGN KEY/i.test(err.message)) log.warn({ err }, 'devices: relay usage not stored');
    }
    u.pending = 0;
  }

  return {
    /** Counts `bytes` for the account today; false (nothing counted) when that would pass the daily limit. */
    spend(userId, bytes) {
      const day = utcDay();
      let u = usage.get(userId);
      if (!u || u.day !== day) {
        if (u) write(userId, u);
        u = { day, bytes: relayUsed(db, userId, day), pending: 0 };
        usage.set(userId, u);
      }
      if (limit > 0 && u.bytes + bytes > limit) return false;
      u.bytes += bytes;
      u.pending += bytes;
      return true;
    },

    /** Writes what is pending; forgets accounts that are not `active` any more and past days. */
    flush(active = () => false) {
      const today = utcDay();
      for (const [userId, u] of usage) {
        write(userId, u);
        if (u.day !== today || !active(userId)) usage.delete(userId);
      }
      if (prunedDay !== today) {
        prunedDay = today;
        pruneRelayUsage(db);
      }
    },

    /** bytes relayed today by the account (stored + not yet written) */
    usedToday(userId) {
      const u = usage.get(userId);
      return u && u.day === utcDay() ? u.bytes : relayUsed(db, userId, utcDay());
    },
  };
}
