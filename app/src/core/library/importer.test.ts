// Adding picked files: each one shows as it is read (the live list), and Stop ends it with what was done so far.
import { describe, expect, it } from 'vitest';
import { importer } from './importer';

const junk = (i: number) => ({ file: new File([new Uint8Array(2048).fill(i % 251)], `Song ${i}.mp3`, { type: 'audio/mpeg' }), path: `Picked/Folder/Song ${i}.mp3` });

describe('importer: live list and Stop', () => {
  it('Stop: the files being read finish, nothing new starts, the result says stopped', async () => {
    const files = Array.from({ length: 40 }, (_, i) => junk(i));
    let asked = false;
    const off = importer.on('progress', (p) => {
      if (!asked && p.running && p.done >= 3) {
        asked = true;
        importer.stop();
      }
    });
    const r = await importer.import(files);
    off();
    expect(r.stopped).toBe(true);
    expect(r.done).toBeGreaterThanOrEqual(3);
    expect(r.done).toBeLessThan(40);
    expect(r.activity?.recent.length).toBeGreaterThan(0);
    expect(r.activity?.recent[0]?.where).toBe('Picked/Folder');
    expect(r.activity?.recent.every((e) => e.status !== 'reading')).toBe(true);
  });

  it('without Stop every file is read and the next import starts fresh', async () => {
    const r = await importer.import(Array.from({ length: 5 }, (_, i) => junk(100 + i)));
    expect(r.stopped).toBe(false);
    expect(r.done).toBe(5);
    expect(r.activity?.done).toBe(5);
  });
});
