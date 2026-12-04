import { describe, expect, it } from 'vitest';
import type { Track } from '../../types';
import { fromNative } from './android';
import { fromDesktop, gapsOf, tagBytes } from './desktop';
import { musicOnly, notMusic } from './filters';
import { inGap, movedFrom, planDeviceSync } from './plan';
import type { DeviceSong } from './types';

const song = (id: number, o: Partial<DeviceSong> = {}): DeviceSong => ({
  ref: `android:${id}`,
  folder: 'Music/HostCasterTest',
  name: `${id}.mp3`,
  path: `Music/HostCasterTest/${id}.mp3`,
  size: 1000 + id,
  mime: 'audio/mpeg',
  modifiedAt: 1_700_000_000_000,
  durationMs: 180_000,
  title: `Song ${id}`,
  artist: 'Test Artist',
  album: 'Test Album',
  kind: 'music',
  ...o,
});

let n = 0;
const track = (o: Partial<Track>): Track =>
  ({
    id: `t${++n}`,
    createdAt: 0,
    updatedAt: 0,
    title: 'x',
    artist: 'y',
    album: 'z',
    durationMs: 180_000,
    source: 'local',
    ref: `blob${n}`,
    playCount: 0,
    addedAt: 0,
    ...o,
  }) as Track;

const asTrack = (s: DeviceSong, o: Partial<Track> = {}) =>
  track({ title: s.title, artist: s.artist, album: s.album, durationMs: s.durationMs, source: 'device', ref: s.ref, file: { name: s.name, path: s.path, size: s.size, mime: s.mime, modifiedAt: s.modifiedAt }, ...o });

describe('music only', () => {
  it('keeps songs', () => {
    expect(notMusic(song(1))).toBeUndefined();
    expect(notMusic(song(2, { folder: 'Download', name: 'Live.flac', mime: 'audio/flac' }))).toBeUndefined();
  });

  it('leaves out ringtones, alarms, notifications, podcasts and recordings the system marks', () => {
    for (const kind of ['ringtone', 'alarm', 'notification', 'podcast', 'audiobook', 'recording'] as const) expect(notMusic(song(1, { kind }))).toBe('kind');
  });

  it('leaves out recordings and voice notes by their folder, at any depth', () => {
    const folders = ['Recordings', 'Music/Recordings', 'Call recordings', 'Android/media/com.whatsapp/WhatsApp/Media/WhatsApp Voice Notes/202644', 'Voice Recorder', 'Ringtones', 'Notifications', 'Alarms', 'Podcasts', 'Music/.thumbnails'];
    for (const folder of folders) expect(notMusic(song(1, { folder })), folder).toBe('folder');
    expect(notMusic(song(1, { folder: 'Music/Recording Sessions Live' }))).toBeUndefined();
  });

  it('leaves out very short files and non-audio files', () => {
    expect(notMusic(song(1, { durationMs: 12_000 }))).toBe('short');
    expect(notMusic(song(1, { durationMs: 0 }))).toBeUndefined(); // unknown yet (desktop/web): checked after tags
    expect(notMusic(song(1, { name: 'cover.jpg', mime: 'image/jpeg' }))).toBe('type');
    expect(musicOnly([song(1), song(2, { kind: 'ringtone' }), song(3, { durationMs: 5000 })]).map((s) => s.ref)).toEqual(['android:1']);
  });
});

describe('first look', () => {
  it('adds new songs and counts them per folder', () => {
    const scanned = [song(1), song(2), song(3, { folder: 'Download' }), song(4, { kind: 'ringtone', folder: 'Ringtones' })];
    const plan = planDeviceSync([], scanned, { platform: 'android', excluded: [] });
    expect(plan.add.map((s) => s.ref)).toEqual(['android:1', 'android:2', 'android:3']);
    expect(plan.folders).toEqual([
      { key: 'Download', count: 1, included: true },
      { key: 'Music/HostCasterTest', count: 2, included: true },
    ]);
    expect(plan.total).toBe(3);
    expect(plan.remove).toEqual([]);
  });

  it('a folder switched off adds nothing from it', () => {
    const plan = planDeviceSync([], [song(1), song(3, { folder: 'Download' })], { platform: 'android', excluded: ['Download'] });
    expect(plan.add.map((s) => s.ref)).toEqual(['android:1']);
    expect(plan.folders.find((f) => f.key === 'Download')?.included).toBe(false);
  });
});

describe('no doubles', () => {
  it('a song imported before (same tags, duration within 2 s) is not added again', () => {
    const imported = track({ title: 'Song 1', artist: 'Test Artist', album: 'Test Album', durationMs: 181_000 });
    const plan = planDeviceSync([imported], [song(1), song(2)], { platform: 'android', excluded: [] });
    expect(plan.add.map((s) => s.ref)).toEqual(['android:2']);
    expect(plan.duplicates).toBe(1);
  });

  it('an imported copy of the same file (name and size) is not added again, even without tags', () => {
    const imported = track({ file: { name: '1.mp3', size: 1001, mime: 'audio/mpeg' } });
    const plan = planDeviceSync([imported], [song(1, { title: undefined, needsTags: true })], { platform: 'android', excluded: [] });
    expect(plan.add).toEqual([]);
    expect(plan.duplicates).toBe(1);
  });

  it('the same song in two folders is added once', () => {
    const plan = planDeviceSync([], [song(1), song(9, { title: 'Song 1', folder: 'Download', size: 5 })], { platform: 'android', excluded: [] });
    expect(plan.add.map((s) => s.ref)).toEqual(['android:1']);
  });

  it('songs already added from the device stay as they are', () => {
    const s = song(1);
    const plan = planDeviceSync([asTrack(s)], [s, song(2)], { platform: 'android', excluded: [] });
    expect(plan.add.map((x) => x.ref)).toEqual(['android:2']);
    expect(plan.update).toEqual([]);
  });
});

describe('looking again', () => {
  it('new songs are added, deleted ones removed, nothing else touched', () => {
    const a = song(1);
    const b = song(2);
    const lib = [asTrack(a), asTrack(b), track({ title: 'Imported' }), track({ source: 'youtube', ref: 'abc' }), asTrack(song(7, { ref: 'desktop:x/7.mp3' }))];
    const plan = planDeviceSync(lib, [a, song(3)], { platform: 'android', excluded: [] });
    expect(plan.add.map((s) => s.ref)).toEqual(['android:3']);
    expect(plan.remove.map((t) => t.ref)).toEqual(['android:2']);
  });

  it('a changed file (size or date) is read again', () => {
    const a = song(1);
    const plan = planDeviceSync([asTrack(a)], [{ ...a, size: a.size + 10 }], { platform: 'android', excluded: [] });
    expect(plan.update.map((u) => u.song.ref)).toEqual(['android:1']);
  });

  it('switching a folder off takes its songs out', () => {
    const a = song(1, { folder: 'Download' });
    const plan = planDeviceSync([asTrack(a)], [a, song(2)], { platform: 'android', excluded: ['Download'] });
    expect(plan.remove.map((t) => t.ref)).toEqual(['android:1']);
  });

  it('an empty look (memory card out, drive not there) removes nothing', () => {
    const plan = planDeviceSync([asTrack(song(1)), asTrack(song(2))], [], { platform: 'android', excluded: [] });
    expect(plan.remove).toEqual([]);
  });
});

describe('a folder that could not be read right now (a network drive, an unplugged disk)', () => {
  const desk = (id: number, folder = 'f1', o: Partial<DeviceSong> = {}) =>
    song(id, { ref: `desktop:${folder}/Music/${id}.mp3`, folder: 'Music', path: `Music/${id}.mp3`, ...o });
  it('keeps its songs: unknown is not deleted (the other folder is still looked at)', () => {
    const a = desk(1, 'f1');
    const b = desk(2, 'f2', { folder: 'Z', path: 'Z/2.mp3', ref: 'desktop:f2/Z/2.mp3' });
    const gone = desk(3, 'f1');
    const plan = planDeviceSync([asTrack(a), asTrack(b), asTrack(gone)], [b], { platform: 'desktop', excluded: [], unreachable: ['desktop:f1/'] });
    expect(plan.remove).toEqual([]);
    expect(plan.unreachable).toBe(2);
  });

  it('a folder inside it, or one file: only those stay', () => {
    const a = desk(1);
    const inside = song(2, { ref: 'desktop:f1/Music/Live/2.mp3', folder: 'Music/Live', path: 'Music/Live/2.mp3' });
    const deleted = desk(3);
    const plan = planDeviceSync([asTrack(a), asTrack(inside), asTrack(deleted)], [a], { platform: 'desktop', excluded: [], unreachable: ['desktop:f1/Music/Live/'] });
    expect(plan.remove.map((t) => t.ref)).toEqual(['desktop:f1/Music/3.mp3']);
    expect(plan.unreachable).toBe(1);
    expect(inGap('desktop:f1/Music/Live/2.mp3', ['desktop:f1/Music/Live/'])).toBe(true);
    expect(inGap('desktop:f1/Music/Lively.mp3', ['desktop:f1/Music/Live/'])).toBe(false);
    expect(inGap('desktop:f1/x.mp3', ['desktop:f1/x.mp3'])).toBe(true);
  });

  it('switched off by the person: its songs still go', () => {
    const a = desk(1);
    const plan = planDeviceSync([asTrack(a)], [desk(9, 'f2')], { platform: 'desktop', excluded: ['Music'], unreachable: ['desktop:f1/'] });
    expect(plan.remove.map((t) => t.ref)).toEqual(['desktop:f1/Music/1.mp3']);
  });

  it('the same files at a new place (the folder moved) take its rows, likes and plays', () => {
    const row = asTrack(desk(1), { liked: true, playCount: 9 });
    const there = desk(1, 'f9', { ref: 'desktop:f9/Music/1.mp3', title: undefined, artist: undefined, album: undefined });
    const plan = planDeviceSync([row], [there], { platform: 'desktop', excluded: [], unreachable: ['desktop:f1/'] });
    expect(plan.move).toEqual([{ track: row, song: there }]);
    expect(plan.add).toEqual([]);
    expect(plan.unreachable).toBe(0);
  });

  it('the desktop app reports which places could not be read', () => {
    const g = gapsOf(
      [
        { folder: 'f1', rel: '' },
        { folder: 'f2', rel: 'Live' },
        { folder: 'f2', rel: 'Live/a.mp3', file: true },
      ],
      new Map([['f1', '\\\\Desktop-x\\Z\\Music']]),
    );
    expect(g.unreachable).toEqual(['desktop:f1/', 'desktop:f2/Live/', 'desktop:f2/Live/a.mp3']);
    expect(g.missing).toEqual(['\\\\Desktop-x\\Z\\Music']);
  });
});

describe('reading tags: only the bytes that hold them', () => {
  const id3 = (tagSize: number) => {
    const b = new Uint8Array(64);
    b.set([0x49, 0x44, 0x33, 4, 0, 0]);
    b[6] = (tagSize >> 21) & 0x7f;
    b[7] = (tagSize >> 14) & 0x7f;
    b[8] = (tagSize >> 7) & 0x7f;
    b[9] = tagSize & 0x7f;
    return b;
  };
  it('MP3: the ID3 tag (with its cover) plus room for the first frames', () => {
    expect(tagBytes('a.mp3', id3(300_000), 9_000_000)).toBe(10 + 300_000 + 64 * 1024);
    expect(tagBytes('a.mp3', id3(2_000), 9_000_000)).toBe(10 + 2_000 + 64 * 1024);
    expect(tagBytes('a.mp3', new Uint8Array(64), 9_000_000)).toBe(128 * 1024);
    expect(tagBytes('a.mp3', id3(9_000_000), 20_000_000)).toBe(4 * 1024 * 1024);
    expect(tagBytes('small.mp3', id3(300_000), 50_000)).toBe(50_000);
  });
  it('FLAC: all its metadata blocks', () => {
    const b = new Uint8Array(64);
    b.set([0x66, 0x4c, 0x61, 0x43]);
    b.set([0x00, 0, 0, 34], 4); // STREAMINFO
    b.set([0x86, 0x01, 0x00, 0x00], 4 + 4 + 34); // last block: a 64 KB picture
    expect(tagBytes('a.flac', b, 40_000_000)).toBe(4 + 4 + 34 + 4 + 65_536 + 16 * 1024);
  });
  it('other kinds: 1 MB as before', () => {
    expect(tagBytes('a.m4a', new Uint8Array(64), 9_000_000)).toBe(1024 * 1024);
  });
});

describe('a file that moved or was renamed', () => {
  const opts = { platform: 'android' as const, excluded: [] };
  it('keeps its row: same name and size in another folder (a folder renamed or moved)', () => {
    const before = song(1);
    const row = asTrack(before, { liked: true, playCount: 4 });
    const moved = song(77, { folder: 'Music/Other', path: 'Music/Other/1.mp3', name: '1.mp3', size: before.size, title: undefined, artist: undefined, album: undefined });
    const plan = planDeviceSync([row], [moved], opts);
    expect(plan.move).toEqual([{ track: row, song: moved }]);
    expect(plan.remove).toEqual([]);
    expect(plan.add).toEqual([]);
    expect(plan.duplicates).toBe(0);
  });

  it('keeps its row: renamed, with the same size, length and tags (Android knows the tags at once)', () => {
    const row = asTrack(song(1), { liked: true });
    const renamed = song(88, { name: 'Renamed.mp3', title: 'Song 1', size: song(1).size, durationMs: 181_000 });
    expect(planDeviceSync([row], [renamed], opts).move).toEqual([{ track: row, song: renamed }]);
    // another size: another file (the old one leaves, the new one is added)
    const other = planDeviceSync([row], [song(88, { name: 'Renamed.mp3', title: 'Song 1', size: 1 })], opts);
    expect(other.move).toEqual([]);
    expect(other.remove).toEqual([row]);
    expect(other.add).toHaveLength(1);
  });

  it('a second copy of the moved file in another folder is a duplicate', () => {
    const row = asTrack(song(1));
    const a = song(70, { folder: 'Music/A', name: '1.mp3', title: 'Song 1', size: song(1).size });
    const b = song(71, { folder: 'Music/B', name: '1.mp3', title: 'Song 1', size: song(1).size });
    const plan = planDeviceSync([row], [a, b], opts);
    expect(plan.move).toHaveLength(1);
    expect(plan.add).toEqual([]);
    expect(plan.duplicates).toBe(1);
  });

  it('movedFrom: desktop and web pair a renamed file once its tags are read', () => {
    const gone = [asTrack(song(1, { ref: 'desktop:f/1.mp3' })), asTrack(song(2, { ref: 'desktop:f/2.mp3' }))];
    expect(movedFrom(gone, { size: song(2).size, durationMs: 181_500, title: 'Song 2', artist: 'Test Artist', album: 'Test Album' })).toBe(gone[1]);
    expect(movedFrom(gone, { size: song(2).size, durationMs: 190_000, title: 'Song 2', artist: 'Test Artist', album: 'Test Album' })).toBeUndefined();
    expect(movedFrom(gone, { size: song(2).size, durationMs: 180_000, title: 'Song 3', artist: 'Test Artist', album: 'Test Album' })).toBeUndefined();
    expect(movedFrom(gone, { size: song(2).size, durationMs: 180_000 })).toBeUndefined();
  });
});

describe('songs on another device (Your devices)', () => {
  it('do not make a file here a duplicate: this device adds its own copy', () => {
    const s = song(1);
    const remote = track({ title: s.title, artist: s.artist, album: s.album, durationMs: s.durationMs, source: 'remote', ref: 'dev1/s123' });
    const plan = planDeviceSync([remote], [s], { platform: 'android', excluded: [] });
    expect(plan.add).toEqual([s]);
    expect(plan.duplicates).toBe(0);
  });
});

describe('files left out after reading their tags', () => {
  it('are not offered again until they change', () => {
    const beep = song(5, { title: undefined, durationMs: 0, needsTags: true });
    const copy = song(6, { title: undefined, durationMs: 0, needsTags: true });
    const skipped = { [beep.ref]: { sig: `${beep.size}:${beep.modifiedAt}`, why: 'short' as const }, [copy.ref]: { sig: `${copy.size}:${copy.modifiedAt}`, why: 'duplicate' as const } };
    const plan = planDeviceSync([], [beep, copy, song(7)], { platform: 'android', excluded: [], skipped });
    expect(plan.add.map((s) => s.ref)).toEqual(['android:7']);
    expect(plan.duplicates).toBe(1);
    expect(plan.folders[0]!.count).toBe(2); // the short one is not music
    const changed = planDeviceSync([], [{ ...beep, size: 1 }], { platform: 'android', excluded: [], skipped });
    expect(changed.add.map((s) => s.ref)).toEqual(['android:5']);
  });
});

describe('platform songs', () => {
  it('Android: MediaStore rows become device songs', () => {
    const s = fromNative({ id: '42', name: 'a.mp3', folder: 'Music/Mix', title: 'A', artist: 'B', durationMs: 200_000, size: 9, mime: 'audio/mpeg', modifiedAt: 5, albumId: '7', kind: 'music' });
    expect(s).toMatchObject({ ref: 'android:42', path: 'Music/Mix/a.mp3', folder: 'Music/Mix', albumKey: '7', durationMs: 200_000 });
  });

  it('desktop: files in a music folder, grouped by their folder', () => {
    const folders = new Map([['f1', '/home/me/Music']]);
    const s = fromDesktop({ folder: 'f1', rel: 'Albums/Blue/01 Song.flac', size: 3, modifiedAt: 4 }, folders);
    expect(s).toMatchObject({ ref: 'desktop:f1/Albums/Blue/01 Song.flac', folder: 'Music/Albums/Blue', name: '01 Song.flac', mime: 'audio/flac', needsTags: true });
    expect(fromDesktop({ folder: 'f1', rel: 'x.mp3', size: 1, modifiedAt: 1 }, folders).folder).toBe('Music');
  });
});

describe('per picked folder: what it holds and what became of it', () => {
  it('counts songs, files found, left out and why, places not read and unsupported kinds', async () => {
    const { rootReports, rootReportLine } = await import('./plan');
    const roots = [
      { id: 'aaa', label: '\\\\pc\\D\\music' },
      { id: 'zzz', label: '\\\\pc\\Z\\Music' },
      { id: 'gone', label: 'E:\\Music' },
    ];
    const track = (ref: string) => ({ id: ref, ref, source: 'device', title: 't', artist: 'a', album: 'b', durationMs: 1, playCount: 0, addedAt: 0, createdAt: 0, updatedAt: 0 }) as Track;
    const song = (ref: string) => ({ ref }) as DeviceSong;
    const r = rootReports(roots, {
      platform: 'desktop',
      library: [track('desktop:aaa/x/1.mp3'), track('desktop:aaa/x/2.mp3'), track('android:9'), track('desktop:gone/a.mp3')],
      scanned: [song('desktop:aaa/x/1.mp3'), song('desktop:aaa/x/2.mp3'), song('desktop:aaa/x/3.mp3'), song('desktop:aaa/x/4.mp3')],
      skipped: { 'desktop:aaa/x/3.mp3': { sig: '1:1', why: 'short' }, 'desktop:aaa/x/4.mp3': { sig: '1:1', why: 'duplicate' } },
      gaps: { unreachable: ['desktop:zzz/Locked/', 'desktop:zzz/Old/', 'desktop:gone/'], missing: ['E:\\Music'] },
      unsupported: [{ folder: 'zzz', ext: '.wma', count: 1200 }, { folder: 'zzz', ext: '.ape', count: 3 }],
    });
    expect(r.aaa).toEqual({ songs: 2, found: 4, short: 1, duplicates: 1, unreadable: 0, missing: false, unsupported: [] });
    expect(r.zzz).toEqual({ songs: 0, found: 0, short: 0, duplicates: 0, unreadable: 2, missing: false, unsupported: [{ ext: '.wma', count: 1200 }, { ext: '.ape', count: 3 }] });
    expect(r.gone).toMatchObject({ songs: 1, missing: true, unreadable: 0 });
    expect(rootReportLine('\\\\pc\\Z\\Music', r.zzz!)).toBe('music folder \\\\pc\\Z\\Music: 0 songs in the library, 0 song files found, 2 places could not be read, 1200 .wma files (type not supported), 3 .ape files (type not supported)');
    expect(rootReportLine('E:\\Music', r.gone!)).toBe('music folder E:\\Music: not reachable (its 1 song stays)');

    const { rootReportText } = await import('@/ui/library/DeviceMusicSheet');
    expect(rootReportText(r.zzz!).warnings[0]).toBe('No songs Host-Caster can play here: it has 1,200 .wma files and 3 .ape files, a kind of music file it cannot play.');
    expect(rootReportText(r.aaa!)).toEqual({ line: '4 song files found · 2 in your library · 1 file left out as shorter than 30 seconds · 1 song you already have', warnings: [] });
    expect(rootReportText({ ...r.zzz!, unsupported: [] }).warnings).toEqual(['No songs found: 2 folders in it could not be opened (no permission, or the network did not answer).']);
  });
});
