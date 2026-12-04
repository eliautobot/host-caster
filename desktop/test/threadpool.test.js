// The file thread pool's size (threadpool.js): set before anything starts the pool, kept when the environment set it,
// and in effect: with it, a file check is not stuck behind 8 blocked file operations; without it (4 threads), it is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { THREADPOOL_SIZE, applyThreadpoolSize } from '../main/threadpool.js';

const here = dirname(fileURLToPath(import.meta.url));
const mainDir = join(here, '..', 'main');

test('sets UV_THREADPOOL_SIZE only when the environment did not', () => {
  assert.equal(THREADPOOL_SIZE, 16);
  const env = {};
  assert.equal(applyThreadpoolSize(env), '16');
  assert.equal(env.UV_THREADPOOL_SIZE, '16');
  assert.equal(applyThreadpoolSize({ UV_THREADPOOL_SIZE: '8' }), '8');
  assert.equal(applyThreadpoolSize({ UV_THREADPOOL_SIZE: ' ' }), '16');
});

test('main.js imports it before anything else', () => {
  const imports = readFileSync(join(mainDir, 'main.js'), 'utf8')
    .split('\n')
    .filter((l) => l.startsWith('import '));
  assert.equal(imports[0], "import './threadpool.js';");
});

/**
 * In a fresh process (no UV_THREADPOOL_SIZE): 8 reads of named pipes nobody writes to hold 8 pool threads, then a file
 * check is timed. `first` is evaluated before the check (an import, like main.js does, or nothing).
 */
function probe(first) {
  const code = `${first}
import { open, stat, mkdtempSync, openSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const dir = mkdtempSync('/tmp/hc-pool-');
const pipes = Array.from({ length: 8 }, (_, i) => dir + '/p' + i);
for (const p of pipes) { execFileSync('mkfifo', [p]); open(p, 'r', () => {}); }
let ran = false;
stat(dir, () => (ran = true));
setTimeout(() => {
  console.log(JSON.stringify({ ran, size: process.env.UV_THREADPOOL_SIZE ?? null }));
  // a write end for every pipe, kept open: every read (also one still queued) finishes, so the process can end
  for (const p of pipes) openSync(p, 'r+');
  process.exit(0);
}, 400);`;
  const env = { ...process.env };
  delete env.UV_THREADPOOL_SIZE;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8', timeout: 20_000 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

const hasFifo = (() => {
  if (process.platform === 'win32') return false;
  try {
    execFileSync('mkfifo', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return process.platform === 'darwin';
  }
})();

test('in effect: a file check is not stuck behind 8 blocked file operations (it is with the default 4)', { skip: !hasFifo && 'no named pipes here' }, () => {
  const without = probe('');
  assert.deepEqual(without, { ran: false, size: null });
  const withIt = probe(`import ${JSON.stringify(pathToFileURL(join(mainDir, 'threadpool.js')).href)};`);
  assert.deepEqual(withIt, { ran: true, size: '16' });
});
