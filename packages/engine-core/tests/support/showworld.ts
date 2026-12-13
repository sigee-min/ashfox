import fs from 'node:fs';
import path from 'node:path';
import { evaluateStructureQuality } from '../../src/audit/structure/evaluate';
import { compileDirectoryStructure } from '../../src/compiler/directory/structure';
import { prepareDirectoryWorld } from '../../src/compiler/directory/world';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { readDirectoryWorkspace } from '../../src/project/directory/read';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { testPropModels } from './propbundle';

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
  sources ??= loadSources();
  const world = prepareDirectoryWorld(
    sources,
    `assets/worlds/${id}.ashfox`,
    showcasePackages(),
    undefined,
    undefined,
    testPropModels(),
  ).world;
  return world;
};

/** Compiles a showcase structure (relative to `docs/showcase/assets/structures/`) with its module imports. */
export const compileShowcaseStructure = (
  relPath: string,
): ReturnType<typeof compileDirectoryStructure> => {
  sources ??= loadSources();
  return compileDirectoryStructure(
    sources,
    `assets/structures/${relPath}`,
    evaluateStructureQuality,
    showcasePackages(),
  );
};
