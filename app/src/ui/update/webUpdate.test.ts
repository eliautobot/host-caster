// The web tab and new versions: the comparison, the server's answer, and the one reload when a screen's files are gone.
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/core/api/client', () => ({ request: vi.fn() }));
const { request } = await import('@/core/api/client');
const { compareVersions, newerOnServer, reloadOnStaleFiles } = await import('./webUpdate');

describe('web tab updates', () => {
  it('compares versions by their numbers', () => {
    expect(compareVersions('0.1.21', '0.1.20')).toBe(1);
    expect(compareVersions('0.1.20', '0.1.20')).toBe(0);
    expect(compareVersions('0.1.9', '0.1.10')).toBe(-1);
    expect(compareVersions('0.2.0', '0.1.99')).toBe(1);
    expect(compareVersions('garbage', '0.1.0')).toBe(0);
  });

  it('the server running a newer version is told; the same or older, or no answer, is not', async () => {
    const r = vi.mocked(request);
    r.mockResolvedValueOnce({ version: '0.1.21' });
    expect(await newerOnServer('0.1.20')).toBe('0.1.21');
    r.mockResolvedValueOnce({ version: '0.1.20' });
    expect(await newerOnServer('0.1.20')).toBeUndefined();
    r.mockRejectedValueOnce(new Error('offline'));
    expect(await newerOnServer('0.1.20')).toBeUndefined();
  });

  it("a screen's files gone after an update: the page reloads once, not again within a minute", () => {
    const handlers: ((e: { preventDefault(): void }) => void)[] = [];
    const store = new Map<string, string>();
    const reload = vi.fn();
    const win = {
      addEventListener: (_: string, h: (e: { preventDefault(): void }) => void) => handlers.push(h),
      sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
      location: { reload },
    } as unknown as Window;
    let t = 1_000_000;
    reloadOnStaleFiles(win, () => t);
    const prevent = vi.fn();
    handlers[0]!({ preventDefault: prevent });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(prevent).toHaveBeenCalledTimes(1);
    t += 10_000;
    handlers[0]!({ preventDefault: prevent });
    expect(reload).toHaveBeenCalledTimes(1);
    t += 60_000;
    handlers[0]!({ preventDefault: prevent });
    expect(reload).toHaveBeenCalledTimes(2);
  });
});
