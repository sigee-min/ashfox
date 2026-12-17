import fs from 'node:fs';
import path from 'node:path';
import { evaluateStructureQuality } from '../../src/audit/structure/evaluate';
import { compileDirectoryStructure } from '../../src/compiler/directory/structure';
import { prepareWorldWorkspaceEntry } from '../../src/compiler/directory/compileWorld';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { readDirectoryWorkspace } from '../../src/project/directory/read';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { loadSlicedShowcaseWorkspace, loadStdLibsCached } from './showcasecache';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const loadSources = (): ReadonlyMap<string, { path: string; source: string }> => {
  const files = new Map<string, { path: string; source: string }>();
  const walk = (dir: string, toPath: (rel: string) => string): void => {
    for (const name of fs.readdirSync(dir, { recursive: true }) as string[]) {
      if (!name.endsWith('.ashfox')) continue;
      const logical = toPath(name.replace(/\\/g, '/'));
      const source = fs.readFileSync(path.join(dir, name), 'utf8');
      files.set(logical, { path: logical, source });
    }
  };
  walk(path.join(REPO_ROOT, 'docs/showcase/assets'), (rel) => `assets/${rel}`);
  walk(path.join(REPO_ROOT, 'packages/library/std'), (rel) =>
    virtualLibraryLogicalPath(`std/${rel.replace(/\.ashfox$/, '')}`),
  );
  return files;
};

let sources: ReturnType<typeof loadSources> | undefined;

const showcasePackages = () =>
  readDirectoryWorkspace(
    fs.readFileSync(path.join(REPO_ROOT, 'docs/showcase/.ashfoxworkspace'), 'utf8'),
  ).packages;

/** Compiles a showcase world with its real buildings and compiled prop models. */
export const compileShowcaseWorld = (id: string): WorldProduct => {
  const { cfg, files } = loadSlicedShowcaseWorkspace({ worlds: [id] });
  const result = prepareWorldWorkspaceEntry(cfg, files, loadStdLibsCached());
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result.world;
};

/** Compiles a showcase structure (relative to `docs/showcase/assets/structures/`) with its module imports. */
export const compileShowcaseStructure = (
  relPath: string,
  source?: string,
): ReturnType<typeof compileDirectoryStructure> => {
  sources ??= loadSources();
  const path = `assets/structures/${relPath}`;
  return compileDirectoryStructure(
    source === undefined ? sources : new Map(sources).set(path, { path, source }),
    path,
    evaluateStructureQuality,
    showcasePackages(),
  );
};
