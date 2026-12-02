import { beforeEach, describe, expect, it } from 'vitest';
import { db, initDb, listHosts, putBlob, saveBrain, saveSttProvider, saveTracks, saveSettings } from '../db';
import { kvSet } from '../db/kv';
import type { Brain, SttProvider, Track } from '../types';
import { exportBackup, importBackup } from './backup';

const track = (ref: string): Track =>
  ({ title: 'Song', artist: 'A', album: 'B', durationMs: 1000, source: 'local', ref, playCount: 0, addedAt: 1 }) as Track;

describe('backup', () => {
  beforeEach(async () => {
    db.close();
    await db.delete();
    await initDb();
  });

  it('round-trips everything; songs and keys only when asked; session rows never', async () => {
    const audio = await putBlob(new Blob([new Uint8Array([1, 2, 3, 250])], { type: 'audio/mpeg' }));
    const art = await putBlob(new Blob([new Uint8Array([9, 9])], { type: 'image/png' }));
    await saveTracks([{ ...track(audio.id), artworkId: art.id }]);
    await saveBrain({ name: 'OpenAI', kind: 'openai', apiKey: 'sk-secret', model: 'm', transport: 'device' } as Brain);
    await saveSttProvider({ name: 'OpenAI speech', kind: 'openai', apiKey: 'sk-stt-secret', model: 'gpt-transcribe', transport: 'device' } as SttProvider);
    await saveSettings({ serverUrl: 'https://radio.example.com' });
    await kvSet('api:session', { token: 'bearer-xyz' });
    await kvSet('weather:now', { t: 20 });
    await kvSet('spotify:tokens', { refreshToken: 'spotify-refresh-xyz' });
    await kvSet('subsonic:auth', { token: 'subsonic-pass-xyz' });
    await kvSet('auth:pkce', { verifier: 'pkce-xyz' });

    const lean = await exportBackup({ songs: false, keys: false });
    const leanText = await lean.file.text();
    expect(JSON.parse(leanText).format).toBe('hostcaster-backup');
    expect(leanText).not.toContain('sk-secret');
    expect(leanText).not.toContain('sk-stt-secret');
    expect(lean.counts.sttProviders).toBe(1);
    expect(leanText).not.toContain('bearer-xyz');
    expect(leanText).not.toContain('radio.example.com');
    // music service sign-ins are credentials too: only with keys
    expect(leanText).not.toContain('spotify-refresh-xyz');
    expect(leanText).not.toContain('subsonic-pass-xyz');
    expect(leanText).not.toContain('pkce-xyz');
    expect(lean.counts.blobs).toBe(1); // artwork only

    const full = await exportBackup({ songs: true, keys: true });
    expect(full.counts.blobs).toBe(2);
    expect(await full.file.text()).toContain('sk-secret');
    expect(await full.file.text()).toContain('spotify-refresh-xyz');
    expect(await full.file.text()).not.toContain('pkce-xyz');

    // wipe hosts etc., then restore the full backup
    await db.hosts.clear();
    await db.tracks.clear();
    await db.blobs.clear();
    await db.sttProviders.clear();
    const header = await importBackup(full.file);
    expect(header.includes).toEqual({ songs: true, keys: true });
    expect((await listHosts()).map((h) => h.name)).toEqual(['Maya', 'Jules', 'Rex']);
    const [t] = await db.tracks.toArray();
    const blob = (await db.blobs.get(t!.ref))!.blob;
    expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([1, 2, 3, 250]);
    expect((await db.brains.toArray())[0]?.apiKey).toBe('sk-secret');
    expect((await db.sttProviders.toArray())[0]).toMatchObject({ name: 'OpenAI speech', apiKey: 'sk-stt-secret' });
    expect((await db.settings.get('app'))?.serverUrl).toBe('https://radio.example.com');
    expect((await db.kv.get('api:session'))?.value).toEqual({ token: 'bearer-xyz' });
    expect((await db.kv.get('weather:now'))?.value).toEqual({ t: 20 });
  });

  it('refuses a broken or foreign file without touching data', async () => {
    await expect(importBackup(new Blob(['{"hello":1}']))).rejects.toThrow(/not a Host-Caster backup/);
    const good = await exportBackup({ songs: false, keys: false });
    const text = await good.file.text();
    const broken = new Blob([text.slice(0, text.length - 40) + 'garbage}\n]}']);
    await expect(importBackup(broken)).rejects.toThrow();
    expect((await listHosts()).length).toBe(3);
  });

  it('Your devices never goes in a backup, and an import keeps this device\'s identity and key (no clone, no old key)', async () => {
    const now = Date.now();
    const ident = { userId: 'u1', deviceId: 'dev-b', privateJwk: { kty: 'EC', d: 'PRIVATE-JWK-XYZ' }, publicKey: 'PUB-B' };
    await kvSet('devices:identity', ident);
    await kvSet('devices:key', { userId: 'u1', keyId: 'kid-1', key: 'AMK-SECRET-XYZ' });
    await kvSet('devices:published', { userId: 'u1', rev: 5, hash: 'h' });
    await kvSet('devices:pulled:dev-a', { keyId: 'kid-1', rev: 9 });
    await kvSet('weather:now', { t: 20 });
    const own = await putBlob(new Blob([new Uint8Array([1])], { type: 'image/png' }));
    await saveTracks([{ ...track('blob-x'), id: 'own-1', artworkId: own.id }]);
    await db.tracks.put({ ...track('dev-a/s1'), id: 'rmt-dev-a-s1', title: 'Their Song', source: 'remote', artworkId: 'rart-c1', createdAt: now, updatedAt: now } as Track);
    await db.blobs.put({ id: 'rart-c1', blob: new Blob([new Uint8Array([7])]), mime: 'image/jpeg', size: 1, createdAt: now, updatedAt: now });

    for (const keys of [false, true]) {
      const text = await (await exportBackup({ songs: true, keys })).file.text();
      expect(text).not.toContain('AMK-SECRET-XYZ');
      expect(text).not.toContain('PRIVATE-JWK-XYZ');
      expect(text).not.toContain('devices:');
      expect(text).not.toContain('Their Song');
      expect(text).not.toContain('rart-c1');
      expect(text).toContain('weather:now');
    }
    const file = (await exportBackup({ songs: false, keys: false })).file;

    // a file from another device of the account that does carry them (an older build) changes nothing of this device
    const foreign = (await file.text()).replace(
      '"records":[\n',
      `"records":[\n${JSON.stringify({ t: 'kv', r: { id: 'devices:key', value: { userId: 'u1', keyId: 'kid-OLD', key: 'OLD' } } })},\n${JSON.stringify({ t: 'kv', r: { id: 'devices:identity', value: { ...ident, deviceId: 'dev-other', publicKey: 'PUB-OTHER' } } })},\n${JSON.stringify({ t: 'tracks', r: { ...track('dev-a/s2'), id: 'rmt-dev-a-s2', source: 'remote' } })},\n${JSON.stringify({ t: 'blob', r: { id: 'rart-c2', mime: 'image/jpeg', size: 1, createdAt: 1, updatedAt: 1 }, b64: 'Bw==' })},\n`,
    );
    expect(foreign).toContain('kid-OLD');
    await importBackup(new Blob([foreign], { type: 'application/json' }));
    expect((await db.kv.get('devices:identity'))?.value).toEqual(ident);
    expect((await db.kv.get('devices:key'))?.value).toMatchObject({ keyId: 'kid-1', key: 'AMK-SECRET-XYZ' });
    // what it pulled and published goes (the songs of the other devices come back with the next pull)
    expect(await db.kv.get('devices:published')).toBeUndefined();
    expect(await db.kv.get('devices:pulled:dev-a')).toBeUndefined();
    expect(await db.tracks.where('source').equals('remote').count()).toBe(0);
    expect(await db.blobs.get('rart-c1')).toBeUndefined();
    expect(await db.blobs.get('rart-c2')).toBeUndefined();
    expect(await db.tracks.get('own-1')).toBeDefined();
  });
});
