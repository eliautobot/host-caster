import { beforeEach, describe, expect, it, vi } from 'vitest';

const p = vi.hoisted(() => ({
  hasPlugin: vi.fn(), review: vi.fn(), launch: vi.fn(), cancel: vi.fn(),
}));

vi.mock('./platform', () => ({ platform: 'android', hasPlugin: p.hasPlugin }));
vi.mock('@capacitor/core', () => ({ registerPlugin: () => p }));
import { handoff, supportsPhone } from './phone';

const timer = { kind: 'timer', seconds: 300 } as const;
const allow = async () => true;

beforeEach(() => {
  vi.resetAllMocks();
  p.hasPlugin.mockReturnValue(true);
  p.review.mockResolvedValue({ status: 'approved' });
  p.launch.mockResolvedValue({ status: 'sent' });
  p.cancel.mockResolvedValue(undefined);
});

describe('phone bridge', () => {
  it('fails closed on builds without the plugin', async () => {
    p.hasPlugin.mockReturnValue(false);
    expect(supportsPhone()).toBe(false);
    expect(await handoff(timer, allow)).toBe('unavailable');
    expect(p.review).not.toHaveBeenCalled();
  });
  it('sends the approved ID only, once; successive requests have independent IDs', async () => {
    expect(await handoff(timer, allow)).toBe('sent');
    expect(await handoff(timer, allow)).toBe('sent');
    expect(p.launch).toHaveBeenCalledTimes(2);
    const [{ id: a }, { id: b }] = p.review.mock.calls.map(([request]) => request);
    expect(a).toMatch(/^[a-zA-Z0-9_-]{16,64}$/);
    expect(a).not.toBe(b);
    expect(p.launch.mock.calls).toEqual([[{ id: a }], [{ id: b }]]);
  });
  it.each(['cancelled', 'blocked', 'expired', 'foreground', 'busy', 'invalid'])('never launches on %s', async (status) => {
    p.review.mockResolvedValue({ status });
    expect(await handoff(timer, allow)).toBe(status);
    expect(p.launch).not.toHaveBeenCalled();
  });
  it('revocation or a failed permission check after approval drops the pending action', async () => {
    expect(await handoff(timer, async () => false)).toBe('cancelled');
    expect(await handoff(timer, async () => { throw new Error('cannot check'); })).toBe('blocked');
    expect(p.launch).not.toHaveBeenCalled();
    expect(p.cancel).toHaveBeenCalledTimes(2);
  });
  it('a stopped turn never starts or completes a handoff', async () => {
    const c = new AbortController();
    expect(await handoff(timer, async () => { c.abort(); return true; }, c.signal)).toBe('cancelled');
    expect(await handoff(timer, allow, c.signal)).toBe('cancelled');
    expect(p.review).toHaveBeenCalledTimes(1);
    expect(p.cancel).toHaveBeenCalled();
    expect(p.launch).not.toHaveBeenCalled();
  });
  it('a missing result does not cause another launch', async () => {
    p.launch.mockRejectedValue(new Error('dropped callback'));
    expect(await handoff(timer, allow)).toBe('unknown');
    expect(p.launch).toHaveBeenCalledTimes(1);
  });
});
