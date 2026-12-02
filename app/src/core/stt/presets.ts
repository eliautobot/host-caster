// Speech-to-text presets for Settings, Speech to text, and the default model per kind (docs/PROVIDERS.md).
// Addresses, paths and model names as the projects document them: Speaches (speaches.ai: port 8000, models downloaded
// first with speaches-cli), LocalAI (localai.io: port 8080, whisper-1 in its examples), OpenAI (gpt-transcribe, the
// recommended transcription model).
import type { SttKind } from '../types';

export interface SttPreset {
  id: string;
  name: string;
  kind: SttKind;
  baseUrl: string;
  model: string;
  keyRequired: boolean;
  keyUrl?: string;
  note?: string;
}

export const STT_PRESETS: SttPreset[] = [
  { id: 'speaches', name: 'Speaches', kind: 'openai-compatible', baseUrl: 'http://localhost:8000/v1', model: 'Systran/faster-whisper-small',
    keyRequired: false, note: 'Free and local (faster-whisper). Download the model in Speaches first.' },
  { id: 'localai', name: 'LocalAI', kind: 'openai-compatible', baseUrl: 'http://localhost:8080/v1', model: 'whisper-1',
    keyRequired: false, note: 'Free and local (whisper.cpp and other engines).' },
  { id: 'openai', name: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-transcribe',
    keyRequired: true, keyUrl: 'https://platform.openai.com/api-keys', note: 'Accurate in many languages, in the cloud.' },
  { id: 'custom', name: 'Other server', kind: 'openai-compatible', baseUrl: '', model: 'whisper-1',
    keyRequired: false, note: 'Any OpenAI-compatible server with /v1/audio/transcriptions.' },
];

export function getSttPreset(id: string | undefined): SttPreset | undefined {
  return STT_PRESETS.find((p) => p.id === id);
}

export const DEFAULT_STT_MODEL: Record<SttKind, string> = {
  openai: 'gpt-transcribe',
  'openai-compatible': 'whisper-1',
};
