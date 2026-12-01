import { describe, expect, it } from 'vitest';
import { createDevicesClient, type RequestFn } from './api';

function recorder() {
  const calls: { method: string; path: string; body?: unknown; timeoutMs?: number }[] = [];
  const request: RequestFn = async <T>(method: string, path: string, body?: unknown, opts?: { timeoutMs?: number }) => {
    calls.push({ method, path, body, timeoutMs: opts?.timeoutMs });
    return { ok: true } as T;
  };
  return { calls, client: createDevicesClient(request) };
}

describe('devices REST client', () => {
  it('calls every route of the contract', async () => {
    const { calls, client } = recorder();
    await client.list();
    await client.register({ name: 'PC', platform: 'desktop', publicKey: 'pk', serves: true });
    await client.register({ id: 'd1', name: 'PC', platform: 'desktop', publicKey: 'pk' });
    await client.update('d 1', { name: 'New' });
    await client.update('d1', { serves: false });
    await client.remove('d1');
    await client.remove('me');
    await client.createKey({ keyId: 'k', recovery: 'r', wrappedKey: 'w' });
    await client.getKey();
    await client.putRecovery({ keyId: 'k', recovery: 'r2' });
    await client.deleteKey();
    await client.approve('d2', 'w2');
    await client.deny('d3');
    await client.recover('w3');
    await client.myKey();
    await client.putCatalog({ rev: 5, count: 1, sealed: 's' });
    await client.deleteCatalog();
    await client.getCatalog('d4');
    await client.socketTicket();
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/devices',
      'POST /api/devices',
      'POST /api/devices',
      'PATCH /api/devices/d%201',
      'PATCH /api/devices/d1',
      'DELETE /api/devices/d1',
      'DELETE /api/devices/me',
      'POST /api/devices/key',
      'GET /api/devices/key',
      'PUT /api/devices/key/recovery',
      'DELETE /api/devices/key',
      'POST /api/devices/d2/approve',
      'POST /api/devices/d3/deny',
      'POST /api/devices/me/recover',
      'GET /api/devices/me/key',
      'PUT /api/devices/me/catalog',
      'DELETE /api/devices/me/catalog',
      'GET /api/devices/d4/catalog',
      'POST /api/devices/socket',
    ]);
    expect(calls[1]!.body).toEqual({ name: 'PC', platform: 'desktop', publicKey: 'pk', serves: true });
    expect(calls[2]!.body).toEqual({ id: 'd1', name: 'PC', platform: 'desktop', publicKey: 'pk' });
    expect(calls[7]!.body).toEqual({ keyId: 'k', recovery: 'r', wrappedKey: 'w' });
    expect(calls[11]!.body).toEqual({ wrappedKey: 'w2' });
    expect(calls[13]!.body).toEqual({ wrappedKey: 'w3' });
    expect(calls[15]!.body).toEqual({ rev: 5, count: 1, sealed: 's' });
    // catalogs can be large: longer time limits
    expect(calls[15]!.timeoutMs).toBeGreaterThanOrEqual(60_000);
    expect(calls[17]!.timeoutMs).toBeGreaterThanOrEqual(60_000);
  });
});
