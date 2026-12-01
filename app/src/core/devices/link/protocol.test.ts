import { describe, expect, it } from 'vitest';
import {
  FRAME,
  HEADER_BYTES,
  MAX_CHUNK,
  ProtocolError,
  chunkSizeFor,
  clampWindow,
  decodeFrame,
  encodeData,
  encodeFrame,
  DEFAULT_WINDOW,
  MAX_WINDOW,
  type Frame,
} from './protocol';

const roundTrip = (f: Frame) => decodeFrame(encodeFrame(f));

describe('link protocol frames', () => {
  it('round-trips every frame type', () => {
    const frames: Frame[] = [
      { type: 'hello', req: 0, body: { v: 1, device: 'dev-a', serves: true } },
      { type: 'read', req: 7, body: { song: 's123', start: 0, window: DEFAULT_WINDOW } },
      { type: 'read', req: 8, body: { song: 's123', start: 100, end: 2047, window: 4096 } },
      { type: 'head', req: 7, body: { total: 5_000_000, start: 0, end: 4_999_999, mime: 'audio/mpeg' } },
      { type: 'data', req: 7, data: new Uint8Array([1, 2, 3, 250]) },
      { type: 'end', req: 7 },
      { type: 'error', req: 9, body: { code: 'busy', message: 'Too many songs at once' } },
      { type: 'cancel', req: 7 },
      { type: 'credit', req: 7, bytes: 262_144 },
      { type: 'art', req: 10, body: { art: 'art-abc', window: 65536 } },
      { type: 'art', req: 11, body: { art: 'art-abc' } },
      { type: 'ping', req: 3 },
      { type: 'pong', req: 3 },
    ];
    for (const f of frames) {
      const back = roundTrip(f);
      if (f.type === 'data') {
        expect(back.type).toBe('data');
        expect(Array.from((back as { data: Uint8Array }).data)).toEqual(Array.from(f.data));
        expect(back.req).toBe(7);
      } else expect(back).toEqual(f);
    }
  });

  it('puts type and big-endian request id in the 5-byte header', () => {
    const bytes = encodeFrame({ type: 'cancel', req: 0x01020304 });
    expect(Array.from(bytes)).toEqual([FRAME.CANCEL, 1, 2, 3, 4]);
    const credit = encodeFrame({ type: 'credit', req: 1, bytes: 0x00100000 });
    expect(Array.from(credit)).toEqual([FRAME.CREDIT, 0, 0, 0, 1, 0, 0x10, 0, 0]);
    const data = encodeData(0xffffffff, new Uint8Array([9, 8]));
    expect(Array.from(data)).toEqual([FRAME.DATA, 255, 255, 255, 255, 9, 8]);
    expect(decodeFrame(data).req).toBe(0xffffffff);
  });

  it('decodes a frame that sits inside a bigger buffer', () => {
    const inner = encodeData(5, new Uint8Array([4, 5, 6]));
    const big = new Uint8Array(100);
    big.set(inner, 37);
    const f = decodeFrame(big.subarray(37, 37 + inner.length));
    expect(f).toMatchObject({ type: 'data', req: 5 });
    expect(Array.from((f as { data: Uint8Array }).data)).toEqual([4, 5, 6]);
  });

  it('refuses frames that are not frames', () => {
    expect(() => decodeFrame(new Uint8Array([1, 0, 0]))).toThrow(ProtocolError);
    expect(() => decodeFrame(new Uint8Array([99, 0, 0, 0, 1]))).toThrow(/Unknown frame type/);
    const notJson = new Uint8Array([FRAME.READ, 0, 0, 0, 1, 0x7b, 0x7b]);
    expect(() => decodeFrame(notJson)).toThrow(ProtocolError);
    const badRead = encodeFrame({ type: 'hello', req: 1, body: { v: 1, device: 'x', serves: true } });
    badRead[0] = FRAME.READ; // a hello body is not a read
    expect(() => decodeFrame(badRead)).toThrow(/Bad read/);
    const negative = new Uint8Array([FRAME.READ, 0, 0, 0, 1, ...new TextEncoder().encode(JSON.stringify({ song: 's', start: -1, window: 10 }))]);
    expect(() => decodeFrame(negative)).toThrow(ProtocolError);
    expect(() => decodeFrame(new Uint8Array([FRAME.CREDIT, 0, 0, 0, 1, 0, 0]))).toThrow(/Bad credit/);
    expect(() => encodeFrame({ type: 'end', req: -1 })).toThrow(ProtocolError);
  });

  it('keeps unknown error codes readable', () => {
    const raw = new Uint8Array([FRAME.ERROR, 0, 0, 0, 2, ...new TextEncoder().encode(JSON.stringify({ code: 'weird', message: 5 }))]);
    expect(decodeFrame(raw)).toEqual({ type: 'error', req: 2, body: { code: 'read_failed', message: 'The other device could not answer' } });
  });

  it('sizes chunks from maxMessageSize', () => {
    expect(chunkSizeFor(262_144)).toBe(MAX_CHUNK);
    expect(chunkSizeFor(Infinity)).toBe(MAX_CHUNK);
    expect(chunkSizeFor(undefined)).toBe(MAX_CHUNK);
    expect(chunkSizeFor(0)).toBe(MAX_CHUNK);
    expect(chunkSizeFor(16_384)).toBe(16_384 - HEADER_BYTES);
  });

  it('keeps windows within reason', () => {
    expect(clampWindow(undefined)).toBe(DEFAULT_WINDOW);
    expect(clampWindow(0)).toBe(DEFAULT_WINDOW);
    expect(clampWindow(10)).toBe(10);
    expect(clampWindow(1e12)).toBe(MAX_WINDOW);
  });
});
