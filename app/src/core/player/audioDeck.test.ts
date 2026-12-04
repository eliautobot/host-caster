// The deck's time limit for a song on another device (Your devices): a device that shows nothing is given up after
// LOAD_TIMEOUT_MS as always; one that shows progress (it answered the link's check while it reads a slow drive, its
// bytes come) gets the time again from there, within REMOTE_LOAD_MAX_MS; the words say why (receive.ts notes).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noteRemoteSong, remoteProblemText, setRemoteLog, setRemoteLookup, slowReadText } from '../devices/remoteInfo';
import type { Track } from '../types';
import { AudioDeck, LOAD_TIMEOUT_MS, REMOTE_LOAD_MAX_MS } from './audioDeck';

vi.mock('../services/resolve', () => ({ resolveTrackUrl: async () => 'blob:song' }));

/** the parts of HTMLAudioElement the deck uses */
class FakeAudio {
  preload = '';
  readyState = 0;
  error: { code: number } | null = null;
  currentTime = 0;
  duration = NaN;
  volume = 1;
  ended = false;
  private attrs = new Map<string, string>();
  private listeners = new Map<string, Set<() => void>>();
  set src(v: string) {
    this.attrs.set('src', v);
  }
  get src(): string {
    return this.attrs.get('src') ?? '';
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
  }
  addEventListener(type: string, cb: () => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(cb);
  }
  removeEventListener(type: string, cb: () => void) {
    this.listeners.get(type)?.delete(cb);
  }
  emit(type: string) {
    for (const cb of [...(this.listeners.get(type) ?? [])]) cb();
  }
  load() {}
  pause() {}
  async play() {}
}

const REF = 'dev-1/s1';
const song: Track = { id: 'rmt-1', title: 'Song', artist: 'A', album: '', durationMs: 1, source: 'remote', ref: REF, playCount: 0, addedAt: 0, createdAt: 0, updatedAt: 0 };
let elements: FakeAudio[] = [];
let lines: string[] = [];

beforeEach(() => {
  elements = [];
  lines = [];
  vi.stubGlobal(
    'Audio',
    class extends FakeAudio {
      constructor() {
        super();
        elements.push(this);
      }
    },
  );
  vi.useFakeTimers();
  setRemoteLookup({ name: () => "Sam's PC", available: () => true });
  setRemoteLog((l) => lines.push(l));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setRemoteLookup(undefined);
  setRemoteLog(undefined);
});

/** starts a load; `result()` is undefined while it waits, else 'ok' or the error's message */
async function start(deck: AudioDeck, track = song) {
  let result: string | undefined;
  deck.load(track).then(
    () => (result = 'ok'),
    (err: Error) => (result = err.message),
  );
  await vi.advanceTimersByTimeAsync(0);
  return { result: () => result, el: () => elements[elements.length - 1]! };
}

describe('AudioDeck: a song on another device', () => {
  it('a device that shows nothing is given up after LOAD_TIMEOUT_MS, as before ("Couldn\'t reach"), and logged', async () => {
    const r = await start(new AudioDeck('a', null));
    noteRemoteSong(REF, 'waiting');
    await vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS - 10);
    expect(r.result()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(20);
    expect(r.result()).toBe("Couldn't reach Sam's PC");
    expect(lines).toEqual([`remote song dev-1/s1 gave up at the player after ${LOAD_TIMEOUT_MS} ms (waiting)`]);
  });

  it('a device that answered the check while it reads a slow drive gets the time again, then the slow words', async () => {
    const r = await start(new AudioDeck('a', null));
    await vi.advanceTimersByTimeAsync(8_000);
    noteRemoteSong(REF, 'slow');
    await vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS - 1_000);
    expect(r.result()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_010);
    expect(r.result()).toBe(slowReadText(REF));
    expect(r.result()).toBe("Sam's PC took too long to read this song from its music folder");
  });

  it('bytes coming keep it going until the song is ready; progress never stretches it past REMOTE_LOAD_MAX_MS', async () => {
    const ok = await start(new AudioDeck('a', null));
    for (let t = 0; t < 30_000; t += 5_000) {
      noteRemoteSong(REF, 'streaming');
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(ok.result()).toBeUndefined();
    ok.el().readyState = 1;
    ok.el().emit('loadedmetadata');
    await vi.advanceTimersByTimeAsync(0);
    expect(ok.result()).toBe('ok');

    const capped = await start(new AudioDeck('b', null));
    for (let t = 0; t < REMOTE_LOAD_MAX_MS - 1_000; t += 5_000) {
      noteRemoteSong(REF, 'streaming');
      await vi.advanceTimersByTimeAsync(5_000);
    }
    await vi.advanceTimersByTimeAsync(1_000);
    expect(capped.result()).toBe("Couldn't reach Sam's PC");
  });

  it("the media element's error says what the device said (busy, not found, its drive too slow)", async () => {
    for (const code of ['busy', 'not_found', 'read_timeout']) {
      const r = await start(new AudioDeck(code, null));
      noteRemoteSong(REF, 'failed', code);
      r.el().error = { code: 2 };
      r.el().emit('error');
      await vi.advanceTimersByTimeAsync(0);
      expect(r.result()).toBe(remoteProblemText(REF, code));
    }
    expect(remoteProblemText(REF, 'busy')).toBe("Sam's PC is sending too many songs at once right now");
    expect(remoteProblemText(REF, 'not_found')).toBe('This song is not on Sam\'s PC any more');
  });

  it('what happened to an earlier try does not count for a new one', async () => {
    noteRemoteSong(REF, 'failed', 'not_found');
    const r = await start(new AudioDeck('a', null));
    await vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS + 10);
    expect(r.result()).toBe("Couldn't reach Sam's PC");
  });

  it('an offline device says so', async () => {
    setRemoteLookup({ name: () => "Sam's PC", available: () => false });
    const deck = new AudioDeck('a', null);
    await expect(deck.probe(song)).rejects.toThrow("Sam's PC is offline");
  });
});
