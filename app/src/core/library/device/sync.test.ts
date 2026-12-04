// deviceMusic.sync with a fake desktop scanner on the real (fake-indexeddb) library: a folder that could not be read
// keeps its songs, an automatic look that finds many songs gone takes none out until the person says so, an add
// cut short is picked up at the next start, the progress is shown without a re-render per song.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db, kvSet } from '../../db';
import type { DeviceScanner, DeviceSong, ScanGaps } from './types';

const fake: { songs: DeviceSong[]; gaps: ScanGaps; failAt?: string; delay: number } = { songs: [], gaps: { unreachable: [], missing: [] }, delay: 1 };

const scanner: DeviceScanner = {
  platform: 'desktop',
  access: async () => 'granted',
  requestAccess: async () => 'granted',
  scan: async () => fake.songs,
  scanFull: async () => ({ songs: fake.songs, gaps: fake.gaps }),
  readTags: async (s) => {
    if (fake.failAt && s.ref === fake.failAt) throw new Error('the app closed');
    await new Promise((r) => setTimeout(r, fake.delay));
    return { ...s, title: `Song ${s.name}`, artist: 'Band', album: `Album ${s.name}`, durationMs: 200_000, needsTags: false };
  },
  url: async (ref) => ref,
  roots: async () => [],
};

vi.mock('./scanners', () => ({
  devicePlatform: () => 'desktop',
  webFoldersSupported: () => false,
  scannerFor: async () => scanner,
}));

const { deviceMusic } = await import('./index');

const file = (folder: string, i: number): DeviceSong => ({
  ref: `desktop:${folder}/Music/${folder}-${i}.mp3`,
  folder: `${folder}/Music`,
  name: `${folder}-${i}.mp3`,
  path: `${folder}/Music/${folder}-${i}.mp3`,
  size: 3_000_000 + i,
  mime: 'audio/mpeg',
  modifiedAt: 1_700_000_000_000,
  durationMs: 0,
  kind: 'music',
  needsTags: true,
});

const deviceCount = async () => (await db.tracks.where('source').equals('device').toArray()).length;

beforeEach(async () => {
  await db.tracks.clear();
  await kvSet('devicemusic:settings', { enabled: false, autoUpdate: true, excluded: [] });
  fake.gaps = { unreachable: [], missing: [] };
  fake.failAt = undefined;
  fake.delay = 1;
  fake.songs = [...Array.from({ length: 40 }, (_, i) => file('f1', i)), ...Array.from({ length: 40 }, (_, i) => file('f2', i))];
  await deviceMusic.load();
  await deviceMusic.turnOff();
  const r = await deviceMusic.sync({ fresh: true });
  expect(r?.added).toBe(80);
});

describe('device music sync', () => {
  it('a folder that does not answer keeps its songs (the other one is still kept in line)', async () => {
    fake.songs = Array.from({ length: 40 }, (_, i) => file('f2', i));
    fake.gaps = { unreachable: ['desktop:f1/'], missing: ['\\\\Desktop-x\\Z\\Music'] };
    const r = await deviceMusic.sync({ quiet: true, fresh: true });
    expect(r?.removed).toBe(0);
    expect(await deviceCount()).toBe(80);
    expect(deviceMusic.state.plan?.unreachable).toBe(40);
    expect(deviceMusic.state.held).toBeUndefined();
  });

  it('an automatic look that finds many songs gone takes none out until the person says so', async () => {
    fake.songs = Array.from({ length: 40 }, (_, i) => file('f2', i));
    const r = await deviceMusic.sync({ quiet: true, fresh: true });
    expect(r?.removed).toBe(0);
    expect(await deviceCount()).toBe(80);
    expect(deviceMusic.state.held).toEqual({ count: 40 });
    const yes = await deviceMusic.settleHeld(true);
    expect(yes?.removed).toBe(40);
    expect(await deviceCount()).toBe(40);
    expect(deviceMusic.state.held).toBeUndefined();
  });

  it('a few songs gone on an automatic look just go', async () => {
    fake.songs = fake.songs.slice(3);
    const r = await deviceMusic.sync({ quiet: true, fresh: true });
    expect(r?.removed).toBe(3);
    expect(await deviceCount()).toBe(77);
  });

  it('an add cut short (the app closed) is picked up at the next start', async () => {
    await deviceMusic.turnOff();
    fake.failAt = 'desktop:f2/Music/f2-5.mp3';
    // the read fails for one file (skipped); the add finishes: nothing pending
    const r = await deviceMusic.sync({ fresh: true });
    expect(r?.skipped).toBe(1);
    expect(deviceMusic.state.settings.pending).toBe(false);
    // the app closes in the middle: the settings say so, and the next start goes on
    await kvSet('devicemusic:settings', { ...deviceMusic.state.settings, pending: true, autoUpdate: false });
    await deviceMusic.saveSettings({ pending: true, autoUpdate: false });
    fake.failAt = undefined;
    fake.songs = [...fake.songs, file('f3', 1)];
    await deviceMusic.autoSync();
    expect(deviceMusic.state.settings.pending).toBe(false);
    expect((await db.tracks.where('source').equals('device').toArray()).some((t) => t.ref === 'desktop:f3/Music/f3-1.mp3')).toBe(true);
  });

  it('Stop: what was added stays, nothing is taken out, the rest is added when the person goes on', async () => {
    await deviceMusic.turnOff();
    fake.songs = Array.from({ length: 120 }, (_, i) => file('f9', i));
    fake.delay = 20;
    let stopped = false;
    const off = deviceMusic.on('change', (s) => {
      if (!stopped && s.phase === 'adding' && (s.activity?.done ?? 0) >= 1) {
        stopped = true;
        deviceMusic.stop();
      }
    });
    const r = await deviceMusic.sync({ fresh: true });
    off();
    expect(r?.stopped).toBe(true);
    expect(r?.added).toBeGreaterThan(0);
    expect(r?.added).toBeLessThan(120);
    expect((r?.added ?? 0) + (r?.left ?? 0)).toBeGreaterThanOrEqual(120 - 6);
    expect(deviceMusic.state.settings.pending).toBe(false);
    expect(deviceMusic.state.activity?.recent.every((e) => e.status !== 'reading')).toBe(true);
    expect(deviceMusic.state.plan?.add.length).toBe(120 - (await deviceCount()));
    fake.delay = 1;
    const rest = await deviceMusic.sync();
    expect(rest?.stopped).toBeUndefined();
    expect(await deviceCount()).toBe(120);
  });

  it('the live list shows the songs with their titles as they are added', async () => {
    await deviceMusic.turnOff();
    let seen: string[] = [];
    const off = deviceMusic.on('change', (s) => {
      if (s.activity) seen = s.activity.recent.filter((e) => e.status === 'added').map((e) => e.title ?? '');
    });
    await deviceMusic.sync({ fresh: true });
    off();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((t) => t.startsWith('Song '))).toBe(true);
  });

  it('progress is shown a few times a second, not once per song', async () => {
    await deviceMusic.turnOff();
    let updates = 0;
    const off = deviceMusic.on('change', (s) => {
      if (s.phase === 'adding' && s.progress) updates++;
    });
    await deviceMusic.sync({ fresh: true });
    off();
    expect(updates).toBeLessThan(40);
  });
});
