import { afterEach, expect, it, vi } from 'vitest';
import { activate, book, choose, defaults, remove, save, selected, type Kind } from './provider';
import { db } from '../db/db';
import { clearAccountData } from '../db/account';
import { exportBackup } from '../api/backup';
const input = { candidates: ['Jules'], heard: [{ name: 'Maya', text: 'What stands out?' }] };
afterEach(() => vi.unstubAllGlobals());
it.each(['openai', 'compatible', 'chat', 'jev'] as Kind[])('%s calls its protocol and refuses an invalid recipient', async (kind) => {
  const resp = (x: string) =>
    kind === 'chat'
      ? { choices: [{ message: { content: JSON.stringify({ addressee: x === 'h0' ? 'Jules' : x }) } }] }
      : kind === 'jev'
        ? { answers: { recipient: { type: 'choice', choice: x } } }
        : { answers: [{ name: 'recipient', type: 'choice', choice: x }] };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json(resp('h0')))
    .mockResolvedValueOnce(Response.json(resp('uninvited')));
  vi.stubGlobal('fetch', fetch);
  const p = { kind, model: 'selected', base: 'http://localhost:8000/v1', key: 'test' };
  expect(await choose(p, input)).toBe('h0');
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe(p.base + (kind === 'chat' ? '/chat/completions' : kind === 'jev' ? '/systemone' : '/decisions'));
  expect(JSON.parse(init.body).model).toBe('selected');
  expect(init.headers.Authorization).toBe('Bearer test');
  await expect(choose(p, input)).rejects.toThrow('valid');
});
it('saves and switches profiles without exporting credentials; account reset clears them', async () => {
  await db.delete();
  await db.open();
  const key = 'private-provider-test-key';
  await save({ kind: 'jev', ...defaults.jev, key, name: 'One' });
  const first = (await selected()).id!;
  await save({ kind: 'compatible', base: 'http://localhost:8080/v1', model: 'two' });
  expect((await book()).profiles).toHaveLength(2);
  await activate(first);
  expect((await selected()).key).toBe(key);
  const backup = await exportBackup({ keys: true, songs: false });
  expect(await backup.file.text()).not.toContain(key);
  await remove(first);
  expect((await selected()).kind).toBe('off');
  await clearAccountData();
  expect((await book()).profiles).toHaveLength(0);
});
it('rejects cleartext remote credentials and accepts keyless LAN and loopback connections', async () => {
  const { validate } = await import('./provider');
  const lan = { kind: 'compatible' as const, base: 'http://192.168.0.2:8000/v1', model: 'local' };
  expect(() => validate(lan)).not.toThrow();
  expect(() => validate({ ...lan, key: 'x' })).toThrow(/HTTPS/);
  expect(() => validate({ ...lan, base: 'http://127.0.0.1/v1', key: 'x' })).not.toThrow();
});
