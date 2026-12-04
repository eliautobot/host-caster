// Words in any script: what the hosts say and what listeners ask is understood in Russian, Greek, Arabic, Hindi,
// Chinese... like in English (GitHub issues #1 and #3).
import { describe, expect, it } from 'vitest';
import { linesAroundAction } from '../actions/echo';
import { contentWords, similarity } from '../memory/text';
import { isSongRequest, matchRequest, requestQuery } from '../radio/requests';
import { parseScript } from '../radio/script';
import type { Host, Track } from '../types';
import { comparablePieces, foldText, hasWordChar, normWords, wholeWordRe, wordsOf } from './words';

describe('words in any script', () => {
  it('a letter or digit of any alphabet counts; punctuation and emoji alone do not', () => {
    for (const s of ['Привет', 'Γεια σου', 'مرحبا', 'שלום', 'नमस्ते', '你好', 'こんにちは', 'สวัสดี', '42', 'Hi']) expect(hasWordChar(s), s).toBe(true);
    for (const s of ['', '...', '— !?', '🎵🎶', '* *']) expect(hasWordChar(s), s).toBe(false);
  });

  it('words keep their script; Latin accents fold away (café = cafe); a Hindi vowel sign stays in its word', () => {
    expect(wordsOf('Café — Перепутала, Γεια!')).toEqual(['cafe', 'перепутала', 'γεια']);
    expect(wordsOf("Don't stop")).toEqual(['dont', 'stop']);
    expect(wordsOf('नमस्ते दोस्त')).toEqual(['नमस्ते', 'दोस्त']);
    expect(foldText('ÑANDÚ')).toBe('nandu');
    expect(normWords('Dreams (Live)!')).toBe('dreams live');
  });

  it('Chinese, Japanese and Thai compare by character pairs', () => {
    expect(comparablePieces('北京天气')).toEqual(['北京', '京天', '天气']);
    expect(comparablePieces('hello')).toEqual(['hello']);
  });

  it('whole words in any script ("включи" is not inside "включить", "play" not inside "replay")', () => {
    const re = wholeWordRe(['play', 'включи']);
    expect(re.test('please play it')).toBe(true);
    expect(re.test('replay it')).toBe(false);
    expect(re.test('Включи музыку')).toBe(true);
    expect(re.test('включить музыку')).toBe(false);
  });
});

describe('memory cards in other languages (issue #1)', () => {
  it('Russian cards on the same topic are alike; on different topics they are not', () => {
    const a = 'Амин отравился едой в Корее';
    const b = 'Расскажи, как Амин отравился в Корее';
    const c = 'Любимая группа слушателя — Сплин';
    expect(contentWords(a).length).toBeGreaterThan(2);
    expect(similarity(a, b)).toBeGreaterThan(0.3);
    expect(similarity(a, c)).toBe(0);
  });

  it('Spanish and Greek cards too; Chinese by character pairs', () => {
    expect(similarity('A Ana le encanta el café de Colombia', 'El café de Colombia es su favorito')).toBeGreaterThan(0.3);
    expect(similarity('Η Μαρία πηγαίνει στην Αθήνα', 'Η Μαρία ταξιδεύει στην Αθήνα')).toBeGreaterThan(0.2);
    expect(similarity('他下周去北京出差', '北京出差的事')).toBeGreaterThan(0.2);
  });

  it('English stays exactly as it was (the same stems, small words left out)', () => {
    expect(contentWords('He skipped the song and skips it again')).toEqual(['skipp', 'song', 'skip']);
    expect(contentWords("I'm vegetarian and love the café downtown")).toEqual(['im', 'veget', 'love', 'cafe', 'downt'].filter((w) => w !== 'im'));
  });
});

describe('song requests in other languages (issue #1)', () => {
  const t = (id: string, title: string, artist: string): Track =>
    ({ id, title, artist, album: 'x', source: 'local', ref: id, durationMs: 200_000, playCount: 1, addedAt: 0, createdAt: 0, updatedAt: 0 }) as Track;
  const lib = [t('1', 'Перепутала', 'Нюша'), t('2', 'Hijo de la Luna', 'Mecano'), t('3', 'Dreams', 'Fleetwood Mac'), t('4', 'Αγάπη', 'Σάκης')];

  it('Russian: "Включи, пожалуйста, Перепутала" finds the Cyrillic title', () => {
    const said = 'Включи, пожалуйста, Перепутала';
    expect(isSongRequest(said)).toBe(true);
    expect(requestQuery(said)).toBe('перепутала');
    expect(matchRequest(requestQuery(said), lib)?.id).toBe('1');
  });

  it('Spanish: "Ponme Hijo de la Luna por favor"; Greek titles match too', () => {
    const said = 'Ponme Hijo de la Luna por favor';
    expect(isSongRequest(said)).toBe(true);
    expect(matchRequest(requestQuery(said), lib)?.id).toBe('2');
    expect(matchRequest('αγάπη', lib)?.id).toBe('4');
  });

  it('English is unchanged; a word that only contains a request verb is not one ("replay", "включить")', () => {
    expect(matchRequest(requestQuery('could you play Dreams by Fleetwood Mac next?'), lib)?.id).toBe('3');
    expect(isSongRequest('the replay was great')).toBe(false);
    expect(isSongRequest('надо включить свет')).toBe(false);
  });
});

describe('host lines in other scripts are kept (issue #3)', () => {
  const hosts = [
    { id: 'h1', name: 'Маша' },
    { id: 'h2', name: 'Rex' },
  ] as Host[];

  it('a line written only in Cyrillic (or Greek, Arabic, Hindi, Chinese) stays in the break', () => {
    const raw = JSON.stringify({
      lines: [
        { host: 'Маша', text: 'Доброе утро! Сегодня солнечно.' },
        { host: 'Rex', text: 'Καλημέρα σε όλους.' },
        { host: 'Маша', text: 'مرحبا بكم' },
        { host: 'Rex', text: 'नमस्ते दोस्तों' },
        { host: 'Маша', text: '早上好' },
      ],
    });
    const lines = parseScript(raw, hosts);
    expect(lines.map((l) => l.text)).toEqual(['Доброе утро! Сегодня солнечно.', 'Καλημέρα σε όλους.', 'مرحبا بكم.', 'नमस्ते दोस्तों', '早上好.']);
    expect(lines.map((l) => l.hostId)).toEqual(['h1', 'h2', 'h1', 'h2', 'h1']);
  });

  it('a plain-text break with Cyrillic names is split by host; a line with no letters at all still goes', () => {
    const lines = parseScript('Маша: Привет всем!\nRex: ...\nRex: Good morning.', hosts);
    expect(lines.map((l) => [l.hostId, l.text])).toEqual([
      ['h1', 'Привет всем!'],
      ['h2', 'Good morning.'],
    ]);
  });

  it('lines around an action keep their Cyrillic sentences', () => {
    const kept = linesAroundAction([{ text: 'Отличная песня. Слушаем дальше.' }], { line: 'Done.', kind: 'task' } as never);
    expect(kept.map((l) => l.text)).toEqual(['Отличная песня. Слушаем дальше.']);
  });
});
