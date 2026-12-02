// The newest published release of this repository before this build that has a given desktop file, downloaded for
// the upgrade test (e2e/upgrade.mjs; CI, .github/workflows/desktop.yml):
//   node e2e/previous-release.mjs <windows-setup|mac-dmg|linux-appimage|linux-deb> <folder>
// Prints the downloaded file's path. Prints nothing (and a notice) when no earlier release has that file: the first
// release of a file type has nothing to upgrade from. Drafts and pre-releases are not what people have, so they are
// skipped. Needs the GitHub CLI with GH_TOKEN (and GH_REPO=<owner>/<repo> outside a checkout of the repository).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FILES = {
  'windows-setup': (v) => `Host-Caster-Setup-${v}-x64.exe`,
  'mac-dmg': (v) => `Host-Caster-${v}-mac-universal.dmg`,
  'linux-appimage': (v) => `Host-Caster-${v}-linux-x86_64.AppImage`,
  'linux-deb': (v) => `Host-Caster-${v}-linux-amd64.deb`,
};
const [kind, folder] = process.argv.slice(2);
if (!FILES[kind] || !folder) {
  console.error(`Usage: node e2e/previous-release.mjs <${Object.keys(FILES).join('|')}> <folder>`);
  process.exit(2);
}
const here = dirname(fileURLToPath(import.meta.url));
const current = JSON.parse(readFileSync(resolve(here, '../../app/package.json'), 'utf8')).version;
const parse = (v) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number);
const older = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

const releases = JSON.parse(gh('release', 'list', '--limit', '100', '--exclude-drafts', '--exclude-pre-releases', '--json', 'tagName,isDraft,isPrerelease'))
  .filter((r) => !r.isDraft && !r.isPrerelease && parse(r.tagName) && older(parse(r.tagName), parse(current)) < 0)
  .sort((a, b) => older(parse(b.tagName), parse(a.tagName)));
for (const { tagName } of releases) {
  const version = parse(tagName).join('.');
  const name = FILES[kind](version);
  const assets = JSON.parse(gh('release', 'view', tagName, '--json', 'assets')).assets.map((a) => a.name);
  if (!assets.includes(name)) continue;
  mkdirSync(folder, { recursive: true });
  gh('release', 'download', tagName, '--pattern', name, '--dir', folder, '--clobber');
  const path = resolve(join(folder, name));
  if (!existsSync(path)) {
    console.error(`${tagName}: ${name} did not download`);
    process.exit(1);
  }
  console.error(`upgrade test: from ${tagName} (${name}) to ${current}`);
  console.log(path);
  process.exit(0);
}
console.error(`::notice title=Upgrade test skipped::No published release before ${current} has ${FILES[kind]('<version>')}; nothing to upgrade from yet.`);
