import { describe, expect, it } from 'vitest';
import { canRunOn, defaultRunsOn, placeForSave, runsOnOf, unplaced } from './place';

const ollama = { id: 'b1', name: 'Ollama', kind: 'openai', baseUrl: 'http://localhost:11434/v1' };
const openai = { id: 'b2', name: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1' };

describe('runs on', () => {
  it('only local providers of kinds that speak HTTP to their own address', () => {
    expect(canRunOn('brain', ollama)).toBe(true);
    expect(canRunOn('brain', openai)).toBe(false);
    expect(canRunOn('brain', { kind: 'chatgpt', baseUrl: 'http://localhost:1/v1' })).toBe(false);
    expect(canRunOn('voice', { kind: 'openai-compatible', baseUrl: 'http://192.168.1.5:8880/v1' })).toBe(true);
    expect(canRunOn('voice', { kind: 'elevenlabs', baseUrl: 'http://192.168.1.5:8880' })).toBe(false);
    expect(canRunOn('voice', { kind: 'device' })).toBe(false);
    expect(canRunOn('stt', { kind: 'openai-compatible', baseUrl: 'http://studio-pc.local:8000/v1' })).toBe(true);
  });

  it('a new or edited local provider starts on this device; non-local never', () => {
    expect(defaultRunsOn('brain', ollama, 'dev-pc')).toEqual({ deviceId: 'dev-pc' });
    expect(defaultRunsOn('brain', { ...ollama, runsOn: { deviceId: 'dev-other' } }, 'dev-pc')).toEqual({ deviceId: 'dev-other' });
    expect(defaultRunsOn('brain', ollama, undefined)).toBeUndefined();
    // "Any device can reach it" was a choice: it stays
    expect(defaultRunsOn('brain', { ...ollama, runsOn: null }, 'dev-pc')).toBeNull();
    expect(defaultRunsOn('brain', { ...openai, runsOn: { deviceId: 'dev-pc' } }, 'dev-pc')).toBeUndefined();
  });

  it('save keeps runsOn only where it means something', () => {
    expect(placeForSave('brain', { ...ollama, runsOn: { deviceId: 'x' } })).toEqual({ ...ollama, runsOn: { deviceId: 'x' } });
    const cloud = placeForSave('brain', { ...openai, runsOn: { deviceId: 'x' } });
    expect('runsOn' in cloud).toBe(false);
    const undecided = placeForSave('brain', { ...ollama, runsOn: undefined });
    expect('runsOn' in undecided).toBe(false);
    expect(placeForSave('brain', { ...ollama, runsOn: null }).runsOn).toBeNull();
    expect(unplaced('brain', ollama)).toBe(true);
    expect(unplaced('brain', { ...ollama, runsOn: null })).toBe(false);
    expect(unplaced('brain', openai)).toBe(false);
    expect(runsOnOf('brain', { ...openai, runsOn: { deviceId: 'x' } })).toBeUndefined();
    expect(runsOnOf('brain', { ...ollama, runsOn: { deviceId: 'x' } })).toEqual({ deviceId: 'x' });
  });
});
