// core/stt: speech to text from a provider (Speaches, LocalAI, OpenAI ...) for calls; the recording and voice
// activity detection live with the call (core/call/recordedEars.ts).
export { DEFAULT_STT_MODEL, getSttPreset, STT_PRESETS, type SttPreset } from './presets';
export {
  audioFileName,
  languageHint,
  parseTranscription,
  spokenWords,
  STT_TIMEOUT_MS,
  sttBase,
  sttModel,
  transcribe,
  transcribeWithFallback,
  transcriptionRequest,
  type TranscribeOptions,
} from './transcribe';
export { defaultStt, LOCAL_EARS_KEY, pickEars, type EarsContext, type EarsPick } from './choose';
