// clearAccountData and Your devices: "Keep only my account" (the session stays) keeps this device's identity, key and
// published marker of the signed-in account; another account's, and everything at sign-out, goes.
import { beforeEach, describe, expect, it } from 'vitest';
import { db, initDb } from '../db';
import { kvSet } from './kv';
import { clearAccountData } from './account';

const seed = async (userId: string) => {
  await kvSet('devices:identity', { userId, deviceId: 'dev-1', privateJwk: { kty: 'EC' }, publicKey: 'PUB' });
  await kvSet('devices:key', { userId, keyId: 'kid', key: 'AMK' });
  await kvSet('devices:published', { userId, rev: 3, hash: 'h' });
  await kvSet('devices:pulled:dev-2', { keyId: 'kid', rev: 4 });
  await kvSet('weather:now', { t: 1 });
};

describe('clearAccountData and Your devices', () => {
  beforeEach(async () => {
    db.close();
    await db.delete();
    await initDb();
  });

  it('keeps the signed-in account\'s identity, key and published marker when its session stays', async () => {
    await kvSet('api:session', { token: 't', user: { id: 'u1' } });
    await seed('u1');
    await clearAccountData({ keepKv: ['api:session'] });
    expect((await db.kv.get('devices:identity'))?.value).toMatchObject({ userId: 'u1', deviceId: 'dev-1' });
    expect((await db.kv.get('devices:key'))?.value).toMatchObject({ keyId: 'kid' });
    expect(await db.kv.get('devices:published')).toBeDefined();
    // the pulled marks and other account data go (the songs are pulled again)
    expect(await db.kv.get('devices:pulled:dev-2')).toBeUndefined();
    expect(await db.kv.get('weather:now')).toBeUndefined();
  });

  it('another account\'s rows go, and everything goes when no session stays (sign-out)', async () => {
    await kvSet('api:session', { token: 't', user: { id: 'u2' } });
    await seed('u1');
    await clearAccountData({ keepKv: ['api:session'] });
    expect(await db.kv.get('devices:identity')).toBeUndefined();
    expect(await db.kv.get('devices:key')).toBeUndefined();

    await kvSet('api:session', { token: 't', user: { id: 'u1' } });
    await seed('u1');
    await db.sttProviders.put({ id: 's1', name: 'Speaches', kind: 'openai-compatible', baseUrl: 'http://localhost:8000/v1', transport: 'device', createdAt: 1, updatedAt: 1 });
    await clearAccountData();
    expect(await db.kv.get('devices:identity')).toBeUndefined();
    expect(await db.kv.get('devices:key')).toBeUndefined();
    expect(await db.kv.get('devices:published')).toBeUndefined();
    // the account's speech-to-text providers go with its brains and voices
    expect(await db.sttProviders.count()).toBe(0);
  });
});
