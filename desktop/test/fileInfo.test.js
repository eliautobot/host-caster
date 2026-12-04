// The details of the song files being sent (fileInfo.js): looked at once while a file is being sent and a few seconds
// after, fresh otherwise; serveFile answers ranges of one file with one look at it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFileInfo, KEEP_MS } from '../main/fileInfo.js';
import { serveFile } from '../main/deviceMusic.js';

const fakeStat = (sizes) => {
  const calls = [];
  const stat = async (path) => {
    calls.push(path);
    if (!(path in sizes)) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    return { size: sizes[path], isFile: () => true };
  };
  return { stat, calls };
};

test('a file being sent is looked at once; KEEP_MS after the last body closed it is looked at again', async () => {
  let t = 1000;
  const sizes = { '/m/a.mp3': 100 };
  const { stat, calls } = fakeStat(sizes);
  const info = createFileInfo({ stat, now: () => t });
  assert.equal((await info.get('/m/a.mp3')).size, 100);
  info.open('/m/a.mp3');
  t += 60_000; // a long song: still being sent
  sizes['/m/a.mp3'] = 200;
  assert.equal((await info.get('/m/a.mp3')).size, 100);
  assert.equal(calls.length, 1);
  info.done('/m/a.mp3');
  t += KEEP_MS - 1;
  assert.equal((await info.get('/m/a.mp3')).size, 100);
  t += 2;
  assert.equal((await info.get('/m/a.mp3')).size, 200);
  assert.equal(calls.length, 2);
});

test('a file that is not there is never kept; the oldest files not being sent leave first', async () => {
  const t = 0;
  const { stat, calls } = fakeStat({ '/m/1.mp3': 1, '/m/2.mp3': 2, '/m/3.mp3': 3 });
  const info = createFileInfo({ stat, now: () => t, max: 2 });
  assert.equal(await info.get('/m/missing.mp3'), undefined);
  assert.equal(await info.get('/m/missing.mp3'), undefined);
  assert.equal(calls.filter((c) => c === '/m/missing.mp3').length, 2);
  await info.get('/m/1.mp3');
  info.open('/m/1.mp3');
  await info.get('/m/2.mp3');
  await info.get('/m/3.mp3');
  assert.equal(info.size, 2);
  await info.get('/m/1.mp3'); // kept: being sent
  assert.equal(calls.filter((c) => c === '/m/1.mp3').length, 1);
});

test('serveFile answers several ranges of a song in a row, with the right bytes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hc-serve-'));
  try {
    const file = join(dir, 'a.mp3');
    const bytes = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251));
    writeFileSync(file, bytes);
    const ask = (range) => serveFile(new Request('app://host-caster/_device/x/a.mp3', { headers: range ? { range } : {} }), file);
    const first = await ask('bytes=0-999');
    assert.equal(first.status, 206);
    assert.deepEqual(Buffer.from(await first.arrayBuffer()), bytes.subarray(0, 1000));
    const rest = await ask('bytes=1000-');
    assert.equal(rest.headers.get('content-range'), 'bytes 1000-4999/5000');
    assert.deepEqual(Buffer.from(await rest.arrayBuffer()), bytes.subarray(1000));
    const whole = await ask();
    assert.equal(whole.status, 200);
    assert.equal((await whole.arrayBuffer()).byteLength, 5000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
