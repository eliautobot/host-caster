import { expect, it } from 'vitest';
import { matchesLanguage, voiceLanguageLabel } from './languageLabel';
it('labels only declared coverage and matches either language of a bilingual voice', () => {
  const v = {id:'x', name:'Example', language:'zh-CN', languages:['cmn','en']};
  expect(voiceLanguageLabel(v)).toBe('Bilingual: Mandarin Chinese, English');
  for (const lang of ['zh','cmn','en']) expect(matchesLanguage(v,lang)).toBe(true);
  expect(matchesLanguage(v,'es')).toBe(false);
  expect(voiceLanguageLabel({...v,languages:['cmn','en','fr']})).toContain('Multilingual:');
  expect(voiceLanguageLabel({...v,language:'en-GB',languages:undefined})).not.toMatch(/Bilingual|Multilingual/);
});
