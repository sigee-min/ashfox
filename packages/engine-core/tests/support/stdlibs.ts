import fs from 'node:fs';
import path from 'node:path';
import { virtualLibrarySpecifierFromPath } from '../../src/project/stdlib/resolve';

const repoRoot = (): string => path.resolve(__dirname, '../../../..');

let cachedStdLibs: ReadonlyMap<string, string> | null = null;

const collectStdLibs = (dir: string, rel: string, out: Map<string, string>): void => {
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    const next = rel ? `${rel}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) collectStdLibs(full, next, out);
    else if (e.isFile() && e.name.endsWith('.ashfox')) {
      const spec = virtualLibrarySpecifierFromPath(`library/std/${next}`);
      if (spec) out.set(spec, fs.readFileSync(full, 'utf8'));
    }
  }
};

export const loadStdLibsCached = (): ReadonlyMap<string, string> => {
  if (cachedStdLibs) return cachedStdLibs;
  const out = new Map<string, string>();
  const root = repoRoot();
  collectStdLibs(path.join(root, 'packages/library/std'), '', out);
  cachedStdLibs = out;
  return out;
};
