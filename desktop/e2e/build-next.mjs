// Packages this build once more as the next patch version, for the Update now test (e2e/upgrade.mjs update): the same
// app with only its version raised (0.1.13 -> 0.1.14), never published. It reuses .build/stage (scripts/build-app.sh
// ran before), so only the package step runs again, for the one file Update now installs on this system:
//   Windows: the NSIS Setup .exe     Linux: the AppImage     (macOS has no Update now)
//   node e2e/build-next.mjs [output folder, default .build/out-next]   -> prints the package's path (only that on
//   stdout; electron-builder's progress goes to stderr)
// Unsigned (no CSC_LINK is passed on), whatever the real build used.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const desktop = resolve(here, '..');
const require = createRequire(import.meta.url);
const { build, Platform, Arch } = require('electron-builder');
const base = require('../electron-builder.config.cjs');

const current = JSON.parse(readFileSync(join(desktop, '../app/package.json'), 'utf8')).version;
const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(current);
if (!m) {
  console.error(`app/package.json's version ${current} is not x.y.z`);
  process.exit(2);
}
const next = `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
const output = resolve(process.argv[2] ?? join(desktop, '.build/out-next'));
const targets =
  process.platform === 'win32'
    ? Platform.WINDOWS.createTarget(['nsis'], Arch.x64)
    : process.platform === 'linux'
      ? Platform.LINUX.createTarget(['AppImage'], Arch.x64)
      : undefined;
if (!targets) {
  console.error(`Update now is not offered on ${process.platform}: nothing to build`);
  process.exit(2);
}
for (const k of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD']) delete process.env[k];
process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';

console.error(`packaging ${current} again as ${next} (Update now test, not published) into ${output}`);
// electron-builder logs to stdout: to stderr while it runs, so stdout carries just the path
const stdoutWrite = process.stdout.write;
process.stdout.write = process.stderr.write.bind(process.stderr);
const files = await build({
  projectDir: desktop,
  targets,
  publish: 'never',
  config: {
    ...base,
    extraMetadata: { ...(base.extraMetadata ?? {}), version: next },
    directories: { ...base.directories, output },
  },
}).finally(() => {
  process.stdout.write = stdoutWrite;
});
const pkg = files.find((f) => (process.platform === 'win32' ? /Setup.*\.exe$/i : /\.AppImage$/).test(f));
if (!pkg) {
  console.error(`no package among ${files.join(', ')}`);
  process.exit(1);
}
console.log(pkg);
