// "Known out of reach" before anyone talks (sttEars.ts): only while presence is current (the hub connected).
import { afterEach, describe, expect, it } from 'vitest';
import { setModelLinks, type ModelLinks } from '../ai/route';
import type { SttProvider } from '../types';
import { knownUnreachable } from './sttEars';

const stt = (patch: Partial<SttProvider> = {}): SttProvider =>
  ({ id: 's1', name: 'Whisper', kind: 'openai-compatible', baseUrl: 'http://localhost:8000/v1', model: 'whisper', runsOn: { deviceId: 'pc' }, createdAt: 0, updatedAt: 0, ...patch }) as SttProvider;

describe('knownUnreachable', () => {
  let connected = true;
  let wakes = 0;
  const links: ModelLinks = {
    me: () => 'phone',
    deviceName: () => 'Studio PC',
    online: () => false,
    connected: () => connected,
    wake: () => wakes++,
    fetch: async () => new Response(''),
  };
  afterEach(() => setModelLinks(undefined));

  it('offline by current presence: known; presence not current (hub down): tried, and the hub is woken', () => {
    setModelLinks(links);
    expect(knownUnreachable(stt())).toBe(true);
    expect(wakes).toBe(0);
    connected = false;
    expect(knownUnreachable(stt())).toBe(false);
    expect(wakes).toBe(1);
    // a fallback, a LAN address or this device: never known out of reach
    connected = true;
    expect(knownUnreachable(stt({ fallbackId: 'x' }))).toBe(false);
    expect(knownUnreachable(stt({ baseUrl: 'http://192.168.1.5:8000/v1' }))).toBe(false);
    expect(knownUnreachable(stt({ runsOn: { deviceId: 'phone' } }))).toBe(false);
  });
});
