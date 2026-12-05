import { beforeEach, describe, expect, it, vi } from 'vitest';

const kv = new Map<string, unknown>();
const asked: { said: string; history: string[] }[] = [];
type Reply = { lines: { hostId: string; text: string }[]; actionId?: string; remembered?: string; thought?: { text: string; ms?: number }; notice?: string };
const plainReply = (said: string): Reply => ({ lines: [{ hostId: 'maya', text: `Sure, about ${said}. That is all I know.` }] });
let reply: (said: string) => Reply | Promise<Reply> = plainReply;

const hostRec = { id: 'maya', name: 'Maya', brainId: 'b1', updatedAt: 1 };
let builds = 0;
vi.mock('../db', () => ({
  getSettings: async () => ({ activeStationId: 'st' }),
  getStation: async () => ({ id: 'st', name: 'Test FM', hostIds: ['maya'], updatedAt: 1 }),
  getHost: async () => ({ ...hostRec }),
  getBrain: async (id: string) => ({ id, updatedAt: 1 }),
  kvGet: async (k: string) => (kv.has(k) ? { key: k, value: kv.get(k) } : undefined),
  kvSet: async (k: string, v: unknown) => void kv.set(k, v),
}));
vi.mock('../radio', () => ({ radio: { state: { stationId: 'st' }, requestSong: async () => undefined, musicHooks: () => undefined, nowPlaying: undefined } }));
vi.mock('../context/context', () => ({ summarize: () => undefined }));
const woken: string[] = [];
let loadingText: string | undefined;
/** what the fake model does before it answers (its stream) */
let doing: ((opts: { activity?: (a: unknown) => void }) => Promise<void>) | undefined;
vi.mock('./brain', () => ({
  hostsBrain: async () => (builds++, {
    lead: { id: 'maya', name: 'Maya' },
    warm: () => woken.push('hosts'),
    reply: async (said: string, history: { text: string }[], opts: { onLoading?: (text: string) => void; activity?: (a: unknown) => void; signal: AbortSignal }) => {
      asked.push({ said, history: history.map((h) => h.text) });
      if (loadingText) opts.onLoading?.(loadingText);
      await doing?.(opts);
      if (opts.signal.aborted) throw new DOMException('stopped', 'AbortError');
      return reply(said);
    },
  }),
  wakeHostsBrain: async (st: { id: string }) => void woken.push(st.id),
}));

const { hostChat } = await import('./chat');
const { chatNoteForAir } = await import('./onair');

describe('the hosts chat', () => {
  beforeEach(() => {
    reply = plainReply;
    hostChat.clear();
    asked.length = 0;
    kv.clear();
    hostChat.setOpen(true);
  });

  it('a host given another brain answers with it from the next message (the hosts are not kept from before)', async () => {
    await hostChat.send('one');
    const first = builds;
    await hostChat.send('two');
    expect(builds).toBe(first);
    Object.assign(hostRec, { brainId: 'b2', updatedAt: 2 });
    await hostChat.send('three');
    expect(builds).toBe(first + 1);
  });

  it('a message gets an answer right away, with the thread so far', async () => {
    await hostChat.send('hello there');
    await hostChat.send('what is next?');
    const m = hostChat.state.messages;
    expect(m.map((x) => x.who)).toEqual(['you', 'host', 'you', 'host']);
    expect(m[1]!.text).toMatch(/about hello there/);
    expect(m.every((x) => !x.pending)).toBe(true);
    expect(asked[1]!.history).toContain('hello there');
    expect(asked[1]!.history.at(-1)).toBe('what is next?');
    expect(hostChat.state.lastReplyMs).toBeGreaterThanOrEqual(0);
  });

  it('the thread is kept for the session (kv) and the unread count grows while closed', async () => {
    hostChat.setOpen(false);
    await hostChat.send('one');
    expect(hostChat.state.unread).toBe(1);
    hostChat.setOpen(true);
    expect(hostChat.state.unread).toBe(0);
    const saved = kv.get('chat:thread') as { messages: { text: string }[] };
    expect(saved.messages.map((x) => x.text)).toContain('one');
  });

  it('an action question puts its card on the last host message; a memory is noted', async () => {
    reply = () => ({ lines: [{ hostId: 'maya', text: 'Sure.' }, { hostId: 'maya', text: 'Just to check: add Dentist? Just say yes or no.' }], actionId: 'a1', remembered: 'You like jazz' });
    await hostChat.send('add dentist friday at 3');
    const host = hostChat.state.messages.filter((x) => x.who === 'host');
    expect(host.length).toBe(2);
    expect(host[0]!.actionId).toBeUndefined();
    expect(host[1]!.actionId).toBe('a1');
    expect(host[1]!.remembered).toBe('You like jazz');
  });

  it('opening the chat wakes the hosts\' model; "Loading …" shows while its server says it is not loaded, then goes', async () => {
    await vi.waitFor(() => expect(woken.length).toBeGreaterThan(0));
    loadingText = 'Loading gemma-4-26b…';
    const seen: (string | undefined)[] = [];
    const off = hostChat.on((st) => seen.push(st.live?.loading));
    await hostChat.send('are you there?');
    off();
    loadingText = undefined;
    expect(seen).toContain('Loading gemma-4-26b…');
    expect(hostChat.state.live).toBeUndefined();
    // open again with the hosts already built: their warm() (a model unloaded since is woken again)
    hostChat.setOpen(false);
    hostChat.setOpen(true);
    await vi.waitFor(() => expect(woken).toContain('hosts'));
  });

  it("what the model does shows as it happens (its reasoning, the tool, its reply), and its thought stays with the answer", async () => {
    doing = async (opts) => {
      opts.activity?.({ kind: 'reasoning', text: 'They want a summary.' });
      opts.activity?.({ kind: 'tool', name: 'calendar_day' });
      opts.activity?.({ kind: 'text', text: 'You have two things today' });
    };
    reply = () => ({ lines: [{ hostId: 'maya', text: 'You have two things today.' }], thought: { text: 'They want a summary.', ms: 1200 } });
    const seen: { reasoning: string; tool?: string; text: string }[] = [];
    const off = hostChat.on((st) => st.live && seen.push({ reasoning: st.live.reasoning, tool: st.live.tool, text: st.live.text }));
    await hostChat.send("how's my day?");
    off();
    doing = undefined;
    expect(seen.some((x) => x.reasoning === 'They want a summary.')).toBe(true);
    expect(seen.some((x) => x.tool === 'Checking your calendar')).toBe(true);
    expect(seen.at(-1)?.text).toBe('You have two things today');
    const last = hostChat.state.messages.at(-1)!;
    expect(last).toMatchObject({ text: 'You have two things today.', thought: { text: 'They want a summary.', ms: 1200 } });
    expect(last.pending).toBeFalsy();
    expect(hostChat.state.live).toBeUndefined();
  });

  it('a failed answer: the notice says what happened, no made-up host words', async () => {
    reply = () => ({ lines: [], notice: "Your hosts' AI did not answer (LM Studio could not be reached)." });
    await hostChat.send('hello?');
    const last = hostChat.state.messages.at(-1)!;
    expect(last).toMatchObject({ who: 'host', text: '', notice: "Your hosts' AI did not answer (LM Studio could not be reached)." });
  });

  it('Stop: the answer ends where it is; what the model already wrote stays, marked stopped', async () => {
    let release: () => void = () => undefined;
    doing = async (opts) => {
      opts.activity?.({ kind: 'text', text: 'Well, the thing about' });
      await new Promise<void>((r) => (release = r));
    };
    const sent = hostChat.send('tell me a story');
    await vi.waitFor(() => expect(hostChat.state.live?.text).toBe('Well, the thing about'));
    hostChat.stop();
    release();
    await sent;
    doing = undefined;
    const last = hostChat.state.messages.at(-1)!;
    expect(last).toMatchObject({ who: 'host', text: 'Well, the thing about', notice: 'Stopped.' });
    expect(last.pending).toBeFalsy();
    expect(hostChat.state.busy).toBe(false);
  });

  it('"Hosts may mention our chat on air": off by default, on gives the newest message once', async () => {
    await hostChat.send('my sister got a new job');
    expect(await chatNoteForAir()).toBeUndefined();
    await hostChat.setOnAir(true);
    expect(await chatNoteForAir()).toMatch(/my sister got a new job/);
    expect(await chatNoteForAir()).toBeUndefined();
  });
});
