// Windows and macOS file systems ignore letter case: two modules in one folder whose names differ only by case
// ('UpdateNow.tsx' and 'updateNow.ts') make an import like './UpdateNow' load the wrong one there, and the build fails
// on those systems only. This keeps every folder of the app and the desktop app free of such pairs.
import { readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MODULE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;

function clashes(dir: string, found: string[] = []): string[] {
  const seen = new Map<string, string>();
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.') || e.name === 'dist') continue;
    const path = join(dir, e.name);
    if (e.isDirectory()) {
      clashes(path, found);
      continue;
    }
    if (!MODULE.test(e.name)) continue;
    const key = e.name.replace(MODULE, '').toLowerCase();
    const other = seen.get(key);
    if (other && other.replace(MODULE, '') !== e.name.replace(MODULE, '')) found.push(`${relative(root, join(dir, other))} <-> ${relative(root, path)}`);
    else seen.set(key, e.name);
  }
  return found;
}

describe('file names', () => {
  it('no two modules in a folder differ only by letter case (Windows and macOS would load the wrong one)', () => {
    expect([...clashes(join(root, 'app', 'src')), ...clashes(join(root, 'desktop', 'main')), ...clashes(join(root, 'desktop', 'e2e'))]).toEqual([]);
  });
});
