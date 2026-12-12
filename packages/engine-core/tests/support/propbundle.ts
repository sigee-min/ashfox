import assert from 'node:assert/strict';
import type { ModelPropBundle } from '../../src/export/targets/gltf/world/worldModelProp';
import type { CompiledModel } from '../../src/model/compiled';
import { WORLD_PROP_IDS } from '../../src/project/world/propIds';
import { joinPackagePath } from '../../src/project/directory/closure';
import { readDirectoryWorkspace } from '../../src/project/directory/read';
import { compileDirectoryWorkspace } from './camera';
import {
  loadSlicedShowcaseWorkspace,
  loadStdLibsCached,
  sliceShowcaseWorkspaceCached,
  type DirectorySuccess,
} from './showcasecache';

const SHOWCASE_PROP_TARGETS = { models: WORLD_PROP_IDS };

/** Source closure for fixtures that compile catalog models through native workspace inputs. */
export const loadShowcasePropWorkspace = (extra: readonly string[] = []) => {
  return loadShowcaseModelWorkspace([...WORLD_PROP_IDS, ...extra]);
};

export const loadShowcaseModelWorkspace = (models: readonly string[]) => {
  const { cfg, files } = loadSlicedShowcaseWorkspace({ models });
  const { packages } = readDirectoryWorkspace(cfg);
  const entries = packages.flatMap((pkg) =>
    pkg.manifest.entries.map(({ name, path }) => ({ name, path: joinPackagePath(pkg.root, path) })),
  );
  // Declare the models as dependencies so a world fixture emits only its own products.
  const propPackages = packages.map((pkg) => ({
    ...pkg,
    manifest: {
      ...pkg.manifest,
      entries: [],
      modules: [
        ...pkg.manifest.modules,
        ...pkg.manifest.entries.map(({ name, path }) => ({ subpath: `./${name}`, path })),
      ],
    },
  }));
  return { packages: propPackages, entries, files };
};

let cachedShowcasePropModels: ReadonlyMap<string, CompiledModel> | undefined;

/** All compiled showcase `.ashfox` world prop models, cached per process and CI job. */
export const loadShowcasePropModelsCached = (): ReadonlyMap<string, CompiledModel> => {
  if (cachedShowcasePropModels) return cachedShowcasePropModels;
  const res = sliceShowcaseWorkspaceCached(SHOWCASE_PROP_TARGETS);
  const map = new Map<string, CompiledModel>();
  for (const prod of res.products) {
    if (prod.kind === 'model') map.set(prod.entry.entryName, prod.model);
  }
  for (const id of WORLD_PROP_IDS) {
    assert.ok(map.has(id), `Missing compiled showcase prop model: ${id}`);
  }
  cachedShowcasePropModels = map;
  return map;
};

type ShowcaseModelProduct = Extract<DirectorySuccess['products'][number], { kind: 'model' }>;

/**
 * Compiles the named showcase model entries (resolved through the real workspace manifest and
 * its module dependencies) in a fresh, uncached compile so callers can assert determinism.
 */
export const compileShowcaseModelProducts = (
  names: readonly string[],
): ReadonlyMap<string, ShowcaseModelProduct> => {
  const { cfg, files } = loadSlicedShowcaseWorkspace({ models: names });
  const res = compileDirectoryWorkspace(cfg, files, loadStdLibsCached());
  assert.equal(
    res.ok,
    true,
    `Model compile failed: ${JSON.stringify(res.ok ? [] : res.diagnostics)}`,
  );
  const map = new Map<string, ShowcaseModelProduct>();
  if (!res.ok) return map;
  for (const prod of res.products) {
    if (prod.kind === 'model') map.set(prod.entry.entryName, prod);
  }
  for (const name of names) assert.ok(map.has(name), `Missing compiled showcase model: ${name}`);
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
