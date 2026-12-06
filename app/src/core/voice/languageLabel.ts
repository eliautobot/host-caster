import type { VoiceOption } from '../types';

const names = new Intl.DisplayNames(['en'], { type: 'language' });
function languageName(code: string) {
  if (code === 'cmn') return 'Mandarin Chinese';
  try { return names.of(code) ?? code; } catch { return code; }
}

export function voiceLanguageLabel(v: VoiceOption) {
  const codes = v.languages?.length ? v.languages : v.language ? [v.language] : [];
  const label = codes.map(languageName).join(', ');
  return codes.length > 1 ? (codes.length === 2 ? 'Bilingual: ' : 'Multilingual: ') + label : label;
}

export function matchesLanguage(v: VoiceOption, base: string) {
  const normalize = (s?: string) => s?.split('-')[0]?.toLowerCase().replace(/^cmn$/, 'zh');
  return [v.language, ...(v.languages ?? [])].some((code) => normalize(code) === normalize(base));
}
