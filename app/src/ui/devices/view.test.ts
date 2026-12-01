import { describe, expect, it } from 'vitest';
import type { AccountDevice, DevicesState } from '@/core/devices/types';
import {
  askedText,
  checkRecoveryKey,
  formatRecoveryKey,
  lastSeenText,
  libraryCard,
  namesText,
  normalizeRecoveryKey,
  offlineText,
  onDeviceText,
  onlineNowText,
  otherDevices,
  presenceText,
  promptCandidates,
  PROMPT_WINDOW_MS,
  recoveryKeyFile,
  recoveryKeyGroups,
  remoteDeviceId,
  remotePlace,
  resetWhenText,
  servesNote,
  sharesText,
  songsText,
  withDismissal,
} from './view';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// a fixed local "now" (noon) so day boundaries do not depend on when the test runs
const NOW = new Date(2026, 10, 30, 12, 0, 0).getTime();

function dev(over: Partial<AccountDevice> & Pick<AccountDevice, 'id'>): AccountDevice {
  return { name: over.id, platform: 'desktop', status: 'approved', serves: false, online: false, createdAt: NOW - 10 * DAY, publicKey: `pk-${over.id}`, ...over };
}

function state(over: Partial<DevicesState>): DevicesState {
  return { phase: 'ready', devices: [], connected: true, relay: true, canServe: true, sharedSongs: 0, activeStreams: 0, ...over };
}

describe('words', () => {
  it('counts songs with thousands separators', () => {
    expect(songsText(0)).toBe('0 songs');
    expect(songsText(1)).toBe('1 song');
    expect(songsText(1234)).toBe('1,234 songs');
  });

  it('says what a device shares', () => {
    expect(sharesText(dev({ id: 'a', serves: true, catalog: { rev: 1, count: 1234, size: 1, updatedAt: NOW } }))).toBe('Shares 1,234 songs');
    expect(sharesText(dev({ id: 'a', serves: true, catalog: { rev: 1, count: 1, size: 1, updatedAt: NOW } }))).toBe('Shares 1 song');
    expect(sharesText(dev({ id: 'a', serves: false }))).toBe('Not sharing');
    expect(sharesText(dev({ id: 'a', serves: true, status: 'pending' }))).toBe('Not sharing');
    // sharing, list not published yet
    expect(sharesText(dev({ id: 'a', serves: true }))).toBe('Sharing');
  });

  it('says when a device was last seen', () => {
    expect(lastSeenText(undefined, NOW)).toBe('Offline');
    expect(lastSeenText(NOW - 20_000, NOW)).toBe('Last seen just now');
    expect(lastSeenText(NOW + 5_000, NOW)).toBe('Last seen just now');
    expect(lastSeenText(NOW - 5 * MIN, NOW)).toBe('Last seen 5 min ago');
    expect(lastSeenText(NOW - 59 * MIN, NOW)).toBe('Last seen 59 min ago');
    expect(lastSeenText(NOW - 2 * HOUR - 10 * MIN, NOW)).toBe('Last seen 2 h ago');
    expect(lastSeenText(NOW - 23 * HOUR, NOW)).toBe('Last seen 23 h ago');
    expect(lastSeenText(NOW - 26 * HOUR, NOW)).toBe('Last seen yesterday');
    expect(lastSeenText(NOW - 3 * DAY, NOW)).toBe('Last seen 3 days ago');
    expect(lastSeenText(new Date(2026, 10, 3, 9).getTime(), NOW)).toBe('Last seen Nov 3');
    expect(lastSeenText(new Date(2025, 11, 24, 9).getTime(), NOW)).toBe('Last seen Dec 24, 2025');
  });

  it('online beats last seen', () => {
    expect(presenceText({ online: true, lastSeenAt: NOW - 3 * DAY }, NOW)).toBe('Online');
    expect(presenceText({ online: false, lastSeenAt: NOW - 2 * HOUR }, NOW)).toBe('Last seen 2 h ago');
  });

  it('says when a device asked', () => {
    expect(askedText(NOW - 10_000, NOW)).toBe('Asked just now');
    expect(askedText(NOW - 4 * MIN, NOW)).toBe('Asked 4 min ago');
    expect(askedText(NOW - 3 * HOUR, NOW)).toBe('Asked 3 h ago');
    expect(askedText(NOW - 3 * DAY, NOW)).toBe('Asked 3 days ago');
    expect(askedText(undefined, NOW)).toBe('Wants to join');
  });

  it('lists names in plain words', () => {
    expect(namesText([])).toBe('');
    expect(namesText(['PC'])).toBe('PC');
    expect(namesText(['PC', 'Phone'])).toBe('PC and Phone');
    expect(namesText(['PC', 'Phone', 'Tablet'])).toBe('PC, Phone and Tablet');
    expect(namesText(['PC', 'Phone', 'Tablet', 'Laptop'])).toBe('PC, Phone and 2 more');
    // two browsers with the same default name
    expect(namesText(['Chrome on Linux', 'Chrome on Linux'])).toBe('Chrome on Linux (2)');
    expect(namesText(['Chrome on Linux', 'Pixel', 'Chrome on Linux'])).toBe('Chrome on Linux (2) and Pixel');
  });

  it('says who is online now', () => {
    expect(onlineNowText([])).toBe('');
    expect(onlineNowText(['Pixel 8'])).toBe('Pixel 8 is online now.');
    expect(onlineNowText(['Pixel 8', 'Office laptop'])).toBe('Pixel 8 and Office laptop are online now.');
    expect(onlineNowText(['Chrome on Linux', 'Chrome on Linux'])).toBe('Chrome on Linux (2) are online now.');
  });

  it('has the platform notes of the contract', () => {
    expect(servesNote('desktop')).toBe("Your other devices can play this computer's music while Host-Caster runs, also in the tray.");
    expect(servesNote('android')).toContain('while Host-Caster is open or playing');
    expect(servesNote('web')).toBe('This browser plays music from your devices. It does not share its own.');
  });
});

describe('device lists', () => {
  it('puts asks first (newest first), then approved devices online first and by name', () => {
    const s = state({
      me: dev({ id: 'me' }),
      devices: [
        dev({ id: 'me' }),
        dev({ id: 'b', name: 'beta', online: false }),
        dev({ id: 'a', name: 'Alpha', online: false }),
        dev({ id: 'z', name: 'Zed', online: true }),
        dev({ id: 'p1', status: 'pending', requestedAt: NOW - 5 * MIN }),
        dev({ id: 'p2', status: 'pending', requestedAt: NOW - MIN }),
      ],
    });
    const { pending, approved } = otherDevices(s);
    expect(pending.map((d) => d.id)).toEqual(['p2', 'p1']);
    expect(approved.map((d) => d.id)).toEqual(['z', 'a', 'b']);
  });
});

describe('approval prompt', () => {
  const me = dev({ id: 'me' });
  const ask = dev({ id: 'new', status: 'pending', requestedAt: NOW - 2 * MIN });

  it('asks on a ready device about a fresh request', () => {
    expect(promptCandidates(state({ me, devices: [me, ask] }), {}, NOW).map((d) => d.id)).toEqual(['new']);
  });

  it('only on a device that has the key', () => {
    for (const phase of ['pending', 'join', 'off', 'loading', 'error'] as const) {
      expect(promptCandidates(state({ phase, me, devices: [me, ask] }), {}, NOW)).toEqual([]);
    }
  });

  it('not after 15 minutes', () => {
    const old = { ...ask, requestedAt: NOW - PROMPT_WINDOW_MS - 1 };
    expect(promptCandidates(state({ me, devices: [me, old] }), {}, NOW)).toEqual([]);
    const edge = { ...ask, requestedAt: NOW - PROMPT_WINDOW_MS };
    expect(promptCandidates(state({ me, devices: [me, edge] }), {}, NOW)).toHaveLength(1);
  });

  it('not about this device itself or approved devices', () => {
    const mePending = { ...me, status: 'pending' as const, requestedAt: NOW };
    expect(promptCandidates(state({ me: mePending, devices: [mePending] }), {}, NOW)).toEqual([]);
    expect(promptCandidates(state({ me, devices: [me, dev({ id: 'x', requestedAt: NOW })] }), {}, NOW)).toEqual([]);
  });

  it('"Not now" holds for that ask; a new ask of the same device asks again', () => {
    const dismissed = withDismissal({}, 'new', NOW - MIN);
    expect(promptCandidates(state({ me, devices: [me, ask] }), dismissed, NOW)).toEqual([]);
    const again = { ...ask, requestedAt: NOW - 10_000 };
    expect(promptCandidates(state({ me, devices: [me, again] }), dismissed, NOW)).toHaveLength(1);
  });

  it('forgets old dismissals', () => {
    const d = withDismissal({ old: NOW - 40 * DAY, recent: NOW - DAY }, 'new', NOW);
    expect(Object.keys(d).sort()).toEqual(['new', 'recent']);
  });
});

describe('recovery key text', () => {
  it('reads what people type', () => {
    expect(normalizeRecoveryKey(' k7qx-2m9t hb4r_8wzd.n3pc–6fjv ')).toBe('K7QX2M9THB4R8WZDN3PC6FJV');
    expect(normalizeRecoveryKey('oOiIlL')).toBe('001111');
  });

  it('groups in 6 groups of 4', () => {
    expect(recoveryKeyGroups('K7QX2M9THB4R8WZDN3PC6FJV')).toEqual(['K7QX', '2M9T', 'HB4R', '8WZD', 'N3PC', '6FJV']);
    expect(formatRecoveryKey('k7qx 2m9t hb4r 8wzd n3pc 6fjv')).toBe('K7QX-2M9T-HB4R-8WZD-N3PC-6FJV');
  });

  it('checks the shape with plain messages', () => {
    expect(checkRecoveryKey('k7qx 2m9t hb4r 8wzd n3pc 6fjv')).toEqual({ ok: true, key: 'K7QX-2M9T-HB4R-8WZD-N3PC-6FJV' }); // gitleaks:allow (made-up recovery key)
    expect(checkRecoveryKey('')).toEqual({ ok: false, message: 'Type or paste your recovery key.' });
    expect(checkRecoveryKey('   - -')).toEqual({ ok: false, message: 'Type or paste your recovery key.' });
    expect(checkRecoveryKey('K7QX-2M9T')).toEqual({ ok: false, message: 'That is 8 of 24 letters and numbers. Check that nothing is missing.' });
    expect(checkRecoveryKey('K7QX-2M9T-HB4R-8WZD-N3PC-6FJV-A')).toEqual({ ok: false, message: 'That is 25 letters and numbers. A recovery key has 24.' });
    expect(checkRecoveryKey('K7QX-2M9T-HB4R-8WZD-N3PC-6FJU')).toEqual({ ok: false, message: 'Recovery keys never use the letter U. Check for a typo.' });
    expect(checkRecoveryKey('K7QX-2M9T-HB4R-8WZD-N3PC-6FJ#')).toEqual({ ok: false, message: 'A recovery key has only letters and numbers. Check for a typo.' });
    // O and I/L are read as 0 and 1, so they pass
    expect(checkRecoveryKey('K7QX-2M9T-HB4R-8WZD-N3PC-6FJO').ok).toBe(true);
  });

  it('writes a plain .txt with the key, the account and a date', () => {
    const txt = recoveryKeyFile('k7qx2m9thb4r8wzdn3pc6fjv', { account: 'listener@example.com', at: NOW });
    expect(txt).toContain('Host-Caster recovery key');
    expect(txt).toContain('K7QX-2M9T-HB4R-8WZD-N3PC-6FJV');
    expect(txt).toContain('Account: listener@example.com');
    expect(txt).toContain('Made: November 30, 2026');
    expect(recoveryKeyFile('k7qx2m9thb4r8wzdn3pc6fjv', { at: NOW })).not.toContain('Account:');
  });
});

describe('remote songs', () => {
  const devices = [dev({ id: 'dev-1', name: 'Living room PC', online: true }), dev({ id: 'dev-2', name: 'Office laptop', online: false })];

  it('finds the device of a remote song', () => {
    expect(remoteDeviceId('dev-1/s123')).toBe('dev-1');
    expect(remoteDeviceId('nope')).toBeUndefined();
    expect(remotePlace({ source: 'remote', ref: 'dev-1/s1' }, devices)).toEqual({ deviceId: 'dev-1', name: 'Living room PC', online: true, platform: 'desktop' });
    expect(remotePlace({ source: 'remote', ref: 'dev-2/s1' }, devices)?.online).toBe(false);
    expect(remotePlace({ source: 'local', ref: 'blob-1' }, devices)).toBeUndefined();
  });

  it('falls back to the name the core knows, then to "another device"', () => {
    expect(remotePlace({ source: 'remote', ref: 'dev-9/s1' }, devices, () => 'Old phone')?.name).toBe('Old phone');
    const p = remotePlace({ source: 'remote', ref: 'dev-9/s1' }, devices)!;
    expect(p.name).toBe('another device');
    expect(p.online).toBe(false);
    expect(offlineText(p)).toBe('Another device is offline');
  });

  it('has the contract words', () => {
    expect(onDeviceText({ name: 'Living room PC' })).toBe('On Living room PC');
    expect(offlineText({ name: 'Office laptop' })).toBe('Office laptop is offline');
  });
});

describe('Library card', () => {
  const me = dev({ id: 'me', platform: 'web' });
  const pc = dev({ id: 'pc', name: 'Living room PC', online: true, serves: true, catalog: { rev: 1, count: 1200, size: 1, updatedAt: NOW } });
  const phone = dev({ id: 'ph', name: 'Pixel 8', platform: 'android', online: true, serves: true, catalog: { rev: 1, count: 34, size: 1, updatedAt: NOW } });
  const laptop = dev({ id: 'lp', name: 'Office laptop', online: false, serves: true, catalog: { rev: 1, count: 500, size: 1, updatedAt: NOW } });

  it('shows nothing signed out, unsupported, loading or failed', () => {
    for (const phase of ['signed-out', 'unsupported', 'loading', 'error'] as const) {
      expect(libraryCard(state({ phase, devices: [pc] })).kind).toBe('none');
    }
  });

  it('after a reset: points to Settings to connect this device again', () => {
    expect(libraryCard(state({ phase: 'reset', devices: [pc] }))).toMatchObject({ kind: 'setup', title: 'Your devices was reset' });
    expect(resetWhenText(NOW - 25 * MIN, NOW)).toBe('Reset 25 min ago');
    expect(resetWhenText(NOW - 2 * DAY, NOW)).toBe('Reset 2 days ago');
  });

  it('offers set up, and names the other devices when there are some', () => {
    expect(libraryCard(state({ phase: 'off', devices: [] }))).toMatchObject({ kind: 'setup', title: 'Your devices', invite: true });
    expect(libraryCard(state({ phase: 'join', devices: [pc, laptop] }))).toEqual({
      kind: 'setup',
      title: 'Play music from your other devices',
      text: 'Connect this device to play music from Living room PC and Office laptop.',
    });
  });

  it('says it waits for approval', () => {
    expect(libraryCard(state({ phase: 'pending', me, devices: [me, pc] }))).toMatchObject({ kind: 'pending', text: 'Approve this device on Living room PC, or use your recovery key.' });
  });

  it('counts the songs of the devices online and sharing', () => {
    const c = libraryCard(state({ me, devices: [me, pc, phone, laptop] }));
    expect(c).toMatchObject({ kind: 'devices', text: '2 devices online · 1,234 songs', songs: 1234 });
    expect(libraryCard(state({ me, devices: [me, pc, laptop] }))).toMatchObject({ text: 'Living room PC · 1,200 songs' });
    expect(libraryCard(state({ me, devices: [me, laptop] }))).toMatchObject({ text: 'Office laptop is offline' });
  });

  it('hides once set up with no other devices, or only browsers (they only play)', () => {
    expect(libraryCard(state({ me, devices: [me] })).kind).toBe('none');
    expect(libraryCard(state({ me, devices: [me, dev({ id: 'w', platform: 'web', online: true })] })).kind).toBe('none');
  });

  it('says when nobody shares', () => {
    const quiet = { ...pc, serves: false };
    expect(libraryCard(state({ me, devices: [me, quiet] }))).toMatchObject({ kind: 'devices', text: 'Living room PC is not sharing its music', shown: [quiet] });
    expect(libraryCard(state({ me, devices: [me, quiet, { ...laptop, serves: false }] }))).toMatchObject({ text: 'Your devices are not sharing their music' });
  });
});
