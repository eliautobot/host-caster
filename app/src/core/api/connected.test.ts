import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db, initDb, kvGet } from '../db';
import { startConnection, finishConnection, connectionError } from './connected';

const mock = vi.hoisted(() => ({
  api: { signedIn: true, baseUrl: 'https://example.test', session: { user: { id: 'one' } } },
  open: vi.fn(), request: vi.fn(),
}));
vi.mock('../native', () => ({ isNative: true, isDesktop: false, openAuthUrl: mock.open }));
vi.mock('./client', () => ({ api: mock.api, request: mock.request }));

const grants = { tasks: true, writeTasks: false, calendar: false, writeCalendar: false };
const ready = async () => {};
const link = 'hostcaster://connected?provider=microsoft&code=redeem';
beforeEach(async () => {
  await db.delete();
  await initDb();
  mock.api.session.user.id = 'one';
  mock.api.signedIn = true;
  mock.api.baseUrl = 'https://example.test';
  mock.open.mockReset();
  mock.request.mockReset().mockImplementation(async (_, path) => path.endsWith('/start') ? { url: '/auth/connected/microsoft/start' } : { connected: true });
});

describe('service sign-in from installed clients', () => {
  it('sends a challenge and only redeems the verifier once the original account is ready', async () => {
    await startConnection('microsoft', grants);
    expect(mock.open).toHaveBeenCalledWith('https://example.test/auth/connected/microsoft/start');
    const challenge = mock.request.mock.calls[0][2].cc;
    expect(challenge).toMatch(/^[\w-]{43}$/);
    expect(mock.request.mock.calls[0][2].verifier).toBeUndefined();
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const result = finishConnection(link, () => waiting);
    expect(mock.request).toHaveBeenCalledTimes(1);
    release();
    expect(await result).toEqual({ provider: 'microsoft', ok: true });
    const { code, verifier } = mock.request.mock.calls[1][2];
    expect(code).toBe('redeem');
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    expect(btoa(String.fromCharCode(...new Uint8Array(hash))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')).toBe(challenge);
    expect(await kvGet('connected:pkce:microsoft')).toBeUndefined();
    await finishConnection(link, ready);
    expect(mock.request).toHaveBeenCalledTimes(2);
  });

  it.each(['user', 'server', 'signed-out', 'cancelled', 'provider', 'expired'])('does not send a verifier after %s', async (reason) => {
    await startConnection('microsoft', grants);
    if (reason === 'user') mock.api.session.user.id = 'other';
    if (reason === 'server') mock.api.baseUrl = 'https://other.test';
    if (reason === 'signed-out') mock.api.signedIn = false;
    const now = Date.now();
    if (reason === 'expired') vi.spyOn(Date, 'now').mockReturnValue(now + 610000);
    try {
      const url = reason === 'provider' ? link.replace('microsoft', 'todoist') : reason === 'cancelled' ? link + '&error=denied' : link;
      expect((await finishConnection(url, ready))?.ok).toBe(false);
      expect(mock.request).toHaveBeenCalledTimes(1);
    } finally { vi.restoreAllMocks(); }
  });

  it('explains Microsoft consent failures without displaying provider text or redeeming a code', async () => {
    await startConnection('microsoft', grants);
    const failure = await finishConnection(link + '&error=access_denied&error_description=private', ready);
    expect(failure?.error).toBe('access_denied');
    expect(connectionError('microsoft', failure!.error!)).toMatch(/administrator/);
    expect((await finishConnection(link + '&error=private', ready))?.error).toBeUndefined();
    expect(connectionError('microsoft', 'private')).not.toContain('private');
    expect(mock.request).toHaveBeenCalledTimes(1);
  });

  it('reports an account switch without trying to redeem the result', async () => {
    await startConnection('microsoft', grants);
    expect(await finishConnection('hostcaster://connected?provider=microsoft&error=account_changed', ready))
      .toEqual({ provider: 'microsoft', ok: false, error: 'account_changed' });
    expect(mock.request).toHaveBeenCalledTimes(1);
  });

  it('refuses an unexpected redirect, without opening the browser or saving a verifier', async () => {
    mock.request.mockResolvedValueOnce({ url: 'https://other.test/signin' });
    await expect(startConnection('todoist', grants)).rejects.toThrow('Unexpected');
    expect(mock.open).not.toHaveBeenCalled();
    expect(await kvGet('connected:pkce:todoist')).toBeUndefined();
  });
});
