import { describe, expect, it } from 'vitest';
import { chosenBrainId, chosenEars, chosenVoiceId, NO_BRAIN, prunedChoices, withChoice } from './choices';
import { statusText, bannerText } from './statusText';

describe('per-device choices', () => {
  const choices = { pixel: { brains: { ollama: 'groq', claude: NO_BRAIN }, voices: { kokoro: 'device' }, ears: 'phone' }, pc: { ears: 'stt-1' } };

  it('a host whose brain is X uses Y on that device only, always', () => {
    expect(chosenBrainId(choices, 'pixel', 'ollama')).toBe('groq');
    expect(chosenBrainId(choices, 'pixel', 'claude')).toBeNull();
    expect(chosenBrainId(choices, 'pixel', 'openai')).toBe('openai');
    expect(chosenBrainId(choices, 'pc', 'ollama')).toBe('ollama');
    expect(chosenBrainId(choices, undefined, 'ollama')).toBe('ollama');
    expect(chosenBrainId(undefined, 'pixel', 'ollama')).toBe('ollama');
    expect(chosenVoiceId(choices, 'pixel', 'kokoro')).toBe('device');
    expect(chosenVoiceId(choices, 'pc', 'kokoro')).toBe('kokoro');
    expect(chosenEars(choices, 'pixel')).toBe('phone');
    expect(chosenEars(choices, 'pc')).toBe('stt-1');
    expect(chosenEars(choices, 'web')).toBeUndefined();
  });

  it('edits one entry; "use it" removes the entry', () => {
    let c = withChoice(undefined, 'pixel', { kind: 'brains', from: 'ollama', value: 'groq' }, 1);
    expect(c).toEqual({ pixel: { brains: { ollama: 'groq' }, at: 1 } });
    c = withChoice(c, 'pixel', { kind: 'ears', value: 'stt-1' }, 2);
    c = withChoice(c, 'pixel', { kind: 'brains', from: 'ollama', value: 'ollama' }, 3);
    expect(c).toEqual({ pixel: { brains: {}, ears: 'stt-1', at: 3 } });
    c = withChoice(c, 'pixel', { kind: 'ears', value: undefined }, 4);
    // the device's entry stays (empty, stamped) so a sync merge never brings the removed choice back
    expect(c).toEqual({ pixel: { brains: {}, at: 4 } });
    expect(chosenBrainId(c, 'pixel', 'ollama')).toBe('ollama');
  });

  it('drops choices that point at deleted providers', () => {
    const ids = { brains: new Set(['ollama', 'claude']), voices: new Set(['kokoro']), stt: new Set<string>() };
    // pc's only choice pointed at a deleted provider: its entry stays, empty
    expect(prunedChoices(choices, ids)).toEqual({ pixel: { brains: { claude: NO_BRAIN }, voices: { kokoro: 'device' }, ears: 'phone' }, pc: {} });
    const kept = { pixel: { brains: { ollama: NO_BRAIN } } };
    expect(prunedChoices(kept, ids)).toBe(kept);
  });
});

describe('status words', () => {
  const at = 1;
  it('cards', () => {
    expect(statusText('brain', { route: 'via-device', state: 'ok', deviceName: 'Studio PC', at })).toEqual({ text: 'Through Studio PC: working', tone: 'ok' });
    expect(statusText('brain', { route: 'direct', state: 'ok', at }, { here: true })).toEqual({ text: 'On this device: working', tone: 'ok' });
    expect(statusText('brain', { route: 'via-device', state: 'device-offline', deviceName: 'Studio PC', at })).toEqual({ text: 'Studio PC is offline: hosts read short lines', tone: 'warn' });
    expect(statusText('voice', { route: 'via-device', state: 'device-offline', deviceName: 'Studio PC', at })!.text).toBe("Studio PC is offline: hosts use this device's voice");
    expect(statusText('brain', { route: 'via-device', state: 'device-offline', deviceName: 'Studio PC', at }, { fallbackName: 'Groq' })!.text).toBe('Studio PC is offline: Groq stands in');
    expect(statusText('stt', { route: 'via-device', state: 'unreachable', deviceName: 'Studio PC', detail: 'Studio PC could not reach Speaches speech to text. Check that it is running there.', at })!.text).toBe(
      'Studio PC could not reach Speaches speech to text. Check that it is running there: type your side of the call',
    );
    // a phone (or a browser) with its own speech recognition listens with it meanwhile
    expect(statusText('stt', { route: 'via-device', state: 'device-offline', deviceName: 'Studio PC', at }, { recognizer: true })!.text).toBe(
      "Studio PC is offline: this device's own speech recognition listens",
    );
    expect(statusText('brain', { route: 'direct', state: 'model-error', detail: 'model not found (HTTP 404)', at })).toEqual({ text: 'model not found (HTTP 404)', tone: 'error' });
    expect(statusText('brain', undefined)).toBeUndefined();
  });
  it('Home', () => {
    expect(bannerText('brain', 'Ollama', { route: 'via-device', state: 'device-offline', deviceName: 'Studio PC', at })).toBe('Studio PC is offline, so Ollama (brain) is out of reach: hosts read short lines.');
    expect(bannerText('stt', 'Speaches', { route: 'via-device', state: 'device-offline', deviceName: 'Studio PC', at }, undefined, true)).toBe(
      "Studio PC is offline, so Speaches (speech to text) is out of reach: this device's own speech recognition listens.",
    );
    expect(bannerText('stt', 'Speaches', { route: 'via-device', state: 'device-offline', deviceName: 'Studio PC', at }, undefined, false)).toBe(
      'Studio PC is offline, so Speaches (speech to text) is out of reach: type your side of the call.',
    );
  });
});
