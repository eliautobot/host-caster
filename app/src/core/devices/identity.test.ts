import { describe, expect, it } from 'vitest';
import { HostCasterDB } from '../db/schema';
import { newAmk, fromB64u } from './crypto';
import { AMK_KEY, clearIdentity, clearKey, ensureIdentity, IDENTITY_KEY, loadIdentity, loadKey, saveKey, setIdentityDevice } from './identity';

let n = 0;
const freshDb = () => new HostCasterDB(`hc-identity-test-${++n}`);

describe('device identity', () => {
  it('is made once and survives a reload of the database', async () => {
    const name = `hc-identity-test-${++n}`;
    const db = new HostCasterDB(name);
    expect(await loadIdentity('u1', db)).toBeUndefined();
    const made = await ensureIdentity('u1', db);
    expect(fromB64u(made.publicKey)).toHaveLength(65);
    expect(made.privateJwk.d).toBeTruthy();
    expect(await ensureIdentity('u1', db)).toEqual(made);
    db.close();
    const reopened = new HostCasterDB(name);
    expect(await loadIdentity('u1', reopened)).toEqual(made);
    await setIdentityDevice('u1', 'dev-1', reopened);
    expect((await loadIdentity('u1', reopened))?.deviceId).toBe('dev-1');
    await setIdentityDevice('u1', undefined, reopened);
    expect((await loadIdentity('u1', reopened))?.deviceId).toBeUndefined();
    expect((await reopened.kv.get(IDENTITY_KEY))?.value).toMatchObject({ userId: 'u1', publicKey: made.publicKey });
  });

  it("another account's identity and key count as none", async () => {
    const db = freshDb();
    await ensureIdentity('u1', db);
    await saveKey('u1', 'kid', newAmk(), db);
    expect(await loadIdentity('u2', db)).toBeUndefined();
    expect(await loadKey('u2', db)).toBeUndefined();
    const other = await ensureIdentity('u2', db);
    expect(other.userId).toBe('u2');
    expect(await loadIdentity('u1', db)).toBeUndefined();
  });

  it('keeps the account key until cleared', async () => {
    const db = freshDb();
    const amk = newAmk();
    await saveKey('u1', 'kid-1', amk, db);
    const got = await loadKey('u1', db);
    expect(got?.keyId).toBe('kid-1');
    expect([...got!.amk]).toEqual([...amk]);
    await clearKey(db);
    expect(await db.kv.get(AMK_KEY)).toBeUndefined();
    await ensureIdentity('u1', db);
    await clearIdentity(db);
    expect(await loadIdentity('u1', db)).toBeUndefined();
  });

  it('identity and key are account data: signing out removes them', async () => {
    const { clearAccountData } = await import('../db/account');
    const { db } = await import('../db/db');
    await ensureIdentity('u1');
    await saveKey('u1', 'kid', newAmk());
    expect(await loadIdentity('u1')).toBeDefined();
    await clearAccountData();
    expect(await db.kv.get(IDENTITY_KEY)).toBeUndefined();
    expect(await db.kv.get(AMK_KEY)).toBeUndefined();
  });
});
