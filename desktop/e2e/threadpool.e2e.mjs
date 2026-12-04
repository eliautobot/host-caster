// The file thread pool's size in a real Electron main process (main/threadpool.js; the unit test checks it in Node).
// An ES module main that imports threadpool.js first, as main.js does, then holds 8 pool threads with reads of named
// pipes nobody writes to and times a file check; once more without the import. Linux and macOS (named pipes).
// Usage: HC_E2E=desktop/e2e/threadpool.e2e.mjs desktop/e2e/run-xvfb.sh   (or with a DISPLAY: node desktop/e2e/threadpool.e2e.mjs)
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const electron = require('electron');
const electronVersion = require('electron/package.json').version;
const threadpool = pathToFileURL(join(here, '..', 'main', 'threadpool.js')).href;

function run(first) {
  const dir = mkdtempSync(join(tmpdir(), 'hc-pool-app-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'hc-pool-check', type: 'module', main: 'main.js' }));
  writeFileSync(
    join(dir, 'main.js'),
    `${first}
import { app } from 'electron';
import { open, stat, mkdtempSync, openSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
app.whenReady().then(() => {
  const dir = mkdtempSync('/tmp/hc-pool-');
  const pipes = Array.from({ length: 8 }, (_, i) => dir + '/p' + i);
  for (const p of pipes) { execFileSync('mkfifo', [p]); open(p, 'r', () => {}); }
  let ran = false;
  stat(dir, () => (ran = true));
  setTimeout(() => {
    console.log('HC_POOL ' + JSON.stringify({ ran, size: process.env.UV_THREADPOOL_SIZE ?? null }));
    // a write end for every pipe, kept open: every read (also one still queued) finishes, so the process can end
    for (const p of pipes) openSync(p, 'r+');
    app.exit(0);
  }, 400);
});
`,
  );
  const env = { ...process.env };
  delete env.UV_THREADPOOL_SIZE;
  const r = spawnSync(electron, ['--no-sandbox', '--disable-gpu', dir], { env, encoding: 'utf8', timeout: 60_000 });
  rmSync(dir, { recursive: true, force: true });
  const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('HC_POOL '));
  if (!line) throw new Error(`Electron did not answer (status ${r.status}): ${(r.stderr ?? '').slice(-500)}`);
  return JSON.parse(line.slice('HC_POOL '.length));
}

const without = run('');
const withIt = run(`import ${JSON.stringify(threadpool)};`);
console.log(`electron ${electronVersion}: without threadpool.js ${JSON.stringify(without)}, with it ${JSON.stringify(withIt)}`);
if (without.ran || without.size !== null || !withIt.ran || withIt.size !== '16') {
  console.error('FAIL: the thread pool size did not take effect in Electron');
  process.exit(1);
}
console.log('ok: a file check runs while 8 pool threads are blocked only with threadpool.js imported first');
