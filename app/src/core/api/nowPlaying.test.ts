// The song on air goes to the server only while the account has an AI app connection (the MCP now_playing tool).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ connectors: [] as unknown[], posts: 0, lists: 0 }));
vi.mock('./client', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  api: { available: true, session: { token: 't' } },
  request: vi.fn(async (method: string, path: string) => {
    if (path === '/api/connectors' && method === 'GET') return (h.lists++, { connectors: h.connectors });
    if (path === '/api/now-playing') return (h.posts++, undefined);
    return undefined;
  }),
}));

import { forgetAiApps, reportNowPlaying } from './endpoints';

beforeEach(() => {
  h.connectors = [];
  h.posts = 0;
  h.lists = 0;
  forgetAiApps();
});

describe('reportNowPlaying', () => {
  it('sends nothing without an AI app connection', async () => {
    await reportNowPlaying({ playing: true, track: { title: 'Song', artist: 'A' } });
    expect(h.posts).toBe(0);
  });
  it('sends while an AI app is connected, asking for connections at most every 10 minutes', async () => {
    h.connectors = [{ id: 'c1' }];
    await reportNowPlaying({ playing: true, track: { title: 'Song', artist: 'A' } });
    await reportNowPlaying({ playing: true, track: { title: 'Next', artist: 'B' } });
    expect(h.posts).toBe(2);
    expect(h.lists).toBe(1);
  });
});
