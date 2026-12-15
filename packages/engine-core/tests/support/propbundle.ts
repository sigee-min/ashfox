import { testFixtureIds } from './fixtures';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import type { ModelPropBundle } from '../../src/export/targets/gltf/world/worldModelProp';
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

/** Structural invariants every flattened scatter geometry must satisfy. */
export const assertValidPropGeometry = (label: string, geom: ModelPropBundle['solid']): void => {
  const vCount = geom.positions.length / 3;
  assert.ok(vCount > 0, `${label}: expected non-empty vertices`);
  assert.equal(geom.normals.length, vCount * 3, `${label}: normal count mismatch`);
  assert.equal(geom.uvs.length, vCount * 2, `${label}: uv count mismatch`);
  assert.equal(geom.colors.stride, 4, `${label}: COLOR_0 stride must be 4`);
  assert.equal(geom.colors.values.length, vCount * 4, `${label}: color count mismatch`);
  assert.ok(geom.indices.length > 0 && geom.indices.length % 3 === 0, `${label}: invalid indices`);
  for (let i = 0; i < geom.uvs.length; i += 1) {
    const uv = geom.uvs[i]!;
    assert.ok(uv >= 0 && uv <= 1, `${label}: atlas UV out of [0,1]: ${uv}`);
  }
  for (let i = 0; i < geom.normals.length; i += 3) {
    const len = Math.hypot(geom.normals[i]!, geom.normals[i + 1]!, geom.normals[i + 2]!);
    assert.ok(Math.abs(len - 1) < 0.02, `${label}: non-unit normal length ${len}`);
  }
};

// The paint parity test needs real variant surfaces and the same geometry for every color.
export const sedanModels = (): ReadonlyMap<string, CompiledModel> => {
  const path = 'assets/models/parked.ashfox';
  const source = readFileSync(join(__dirname, 'parked.ashfox'), 'utf8');
  const cfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'sedan_fixture',
    packages: [
      {
        name: 'models',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [{ name: 'parked', path: 'parked.ashfox' }],
          modules: [{ subpath: './sedan', path: 'sedan.ashfox' }],
          dependencies: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  const res = compileDirectoryWorkspace(
    cfg,
    [
      { path, source },
      {
        path: 'assets/models/sedan.ashfox',
        source: readFileSync(join(__dirname, 'sedan.ashfox'), 'utf8'),
      },
    ],
    loadStdLibsCached(),
  );
  assert.ok(res.ok, res.ok ? '' : JSON.stringify(res.diagnostics));
  const models = new Map<string, CompiledModel>();
  for (const prod of res.products)
    if (prod.kind === 'model') models.set(prod.entry.entryName, prod.model);
  return models;
};
