import { testFixtureIds } from './fixtures';
import assert from 'node:assert/strict';
import type { CompiledModel } from '../../src/model/compiled';

import { fixtureModelPath, propSource, markerFile, finishFile, markerPackage } from './propmodel';
import { compileDirectoryWorkspace } from './camera';
import {
  compileDirectoryDiskCached,
  loadStdLibsCached,
  type DirectorySuccess,
} from './showcasecache';

export const testPropWorkspace = (extra: readonly string[] = [], textureDensity?: number) =>
  testModelWorkspace([...testFixtureIds, ...extra], false, textureDensity);

export const testModelWorkspace = (
  models: readonly string[],
  asEntries = false,
  textureDensity?: number,
) => {
  const root = 'assets/models';
  const names = [...new Set(models)];
  const entries = names.map((name) => ({ name, path: fixtureModelPath(name) }));
  const manifest = {
    format: 'ashfox-package',
    version: 1,
    dependencies: [{ name: 'markers' }],
    entries: asEntries ? entries : [],
    modules: asEntries ? [] : entries.map(({ name, path }) => ({ subpath: `./${name}`, path })),
  } as const;
  const packages = [{ name: 'models', root, manifest }, markerPackage];
  const cfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'prop_fixture',
    packages,
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  const files = entries.map(({ name, path }) => ({
    path: `${root}/${path}`,
    source: propSource(name),
  }));
  files.push(markerFile(), finishFile(names, textureDensity));
  return {
    cfg,
    packages,
    files,
    entries: entries.map(({ name, path }) => ({ name, path: `${root}/${path}` })),
  };
};

let cached: ReadonlyMap<string, CompiledModel> | undefined;
export const testPropModels = (): ReadonlyMap<string, CompiledModel> =>
  (cached ??= new Map(
    [...compileTestModels(testFixtureIds, compileDirectoryDiskCached)].map(([id, p]) => [
      id,
      p.model,
    ]),
  ));

type FixtureModelProduct = Extract<DirectorySuccess['products'][number], { kind: 'model' }>;

export const compileTestModels = (
  names: readonly string[],
  compile:
    | typeof compileDirectoryDiskCached
    | typeof compileDirectoryWorkspace = compileDirectoryWorkspace,
): ReadonlyMap<string, FixtureModelProduct> => {
  const { cfg, files } = testModelWorkspace(names, true);
  const res = compile(cfg, files, loadStdLibsCached());
  assert.equal(
    res.ok,
    true,
    `Model compile failed: ${JSON.stringify(res.ok ? [] : res.diagnostics)}`,
  );
  const map = new Map<string, FixtureModelProduct>();
  if (!res.ok) return map;
  for (const prod of res.products) {
    if (prod.kind === 'model') map.set(prod.entry.entryName, prod);
  }
  for (const name of names) assert.ok(map.has(name), `Missing compiled fixture model: ${name}`);
  return map;
};
