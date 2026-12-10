import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  compileDirectoryWorkspace,
  compileModelToPropBundle,
  type CompiledModel,
  type DirectoryFile,
  type ModelPropBundle,
} from '../../src';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const STD_ROOT = path.join(REPO_ROOT, 'library', 'std');
const MODELS_ROOT = path.join(REPO_ROOT, 'showcase', 'assets', 'models');

const walkAshfox = (dir: string, rel = '', out: DirectoryFile[] = []): DirectoryFile[] => {
  for (const entry of fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkAshfox(full, next, out);
    else if (entry.isFile() && entry.name.endsWith('.ashfox')) {
      out.push({ path: `library/std/${next}`, source: fs.readFileSync(full, 'utf8') });
    }
  }
  return out;
};

const STD_FILES = walkAshfox(STD_ROOT);

const compileShowcaseModels = (names: readonly string[]): ReadonlyMap<string, CompiledModel> => {
  const files: DirectoryFile[] = names.map((name) => ({
    path: `assets/models/${name}.ashfox`,
    source: fs.readFileSync(path.join(MODELS_ROOT, `${name}.ashfox`), 'utf8'),
  }));
  const config = JSON.stringify({
    format: 'ashfox-workspace',
    version: 2,
    name: 'world_model_prop_verify',
    packages: [
      {
        name: 'models',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: names.map((name) => ({ name, path: `${name}.ashfox` })),
          modules: [],
          dependencies: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  const res = compileDirectoryWorkspace(config, [...STD_FILES, ...files]);
  assert.equal(
    res.ok,
    true,
    `Model compile failed: ${JSON.stringify(res.ok ? [] : res.diagnostics)}`,
  );
  const map = new Map<string, CompiledModel>();
  for (const prod of res.products) {
    if (prod.kind === 'model') map.set(prod.entry.entryName, prod.model);
  }
  return map;
};

const assertValidGeometry = (label: string, geom: ModelPropBundle['solid']): void => {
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

const POI_MODELS = [
  'wall_lantern',
  'town_signpost',
  'war_banner',
  'alarm_bell',
  'goblin_war_totem',
] as const;

const EXPECTED_BOUNDS: Readonly<
  Record<(typeof POI_MODELS)[number], readonly [number, number, number]>
> = {
  wall_lantern: [0.5, 0.75, 0.5625],
  town_signpost: [1.3125, 1.4375, 0.4375],
  war_banner: [1.0, 2.5625, 0.375],
  alarm_bell: [2.0, 3.1875, 1.5],
  goblin_war_totem: [1.625, 3.1875, 1.0],
};

const EMISSIVE_POIS = new Set<string>(['wall_lantern', 'goblin_war_totem']);

// 1. Verify all 5 POI models convert cleanly with exact meter bounds and emissive separation.
const compiledA = compileShowcaseModels(POI_MODELS);
for (const name of POI_MODELS) {
  const model = compiledA.get(name);
  assert.ok(model, `Missing compiled POI model: ${name}`);
  const bundle = compileModelToPropBundle(model);
  assertValidGeometry(`${name}.solid`, bundle.solid);
  assert.equal(bundle.bounds.min[1], 0, `${name}: expected minY === 0`);
  const [ex, ey, ez] = EXPECTED_BOUNDS[name];
  const [sx, sy, sz] = bundle.bounds.size;
  assert.ok(Math.abs(sx - ex) < 0.2, `${name}: width ${sx}m != ~${ex}m`);
  assert.ok(Math.abs(sy - ey) < 0.2, `${name}: height ${sy}m != ~${ey}m`);
  assert.ok(Math.abs(sz - ez) < 0.2, `${name}: depth ${sz}m != ~${ez}m`);
  if (EMISSIVE_POIS.has(name)) {
    assert.ok(bundle.emissive, `${name}: expected non-empty emissive geometry`);
    assertValidGeometry(`${name}.emissive`, bundle.emissive);
  } else {
    assert.equal(bundle.emissive, undefined, `${name}: expected emissive === undefined`);
  }
  // WeakMap cache reuse returns the exact same bundle object reference.
  assert.equal(compileModelToPropBundle(model), bundle, `${name}: expected WeakMap cache hit`);
}

// 2. Determinism: independent compile produces byte-identical vertex/index arrays and bounds.
const compiledB = compileShowcaseModels(['wall_lantern', 'goblin_war_totem']);
for (const name of ['wall_lantern', 'goblin_war_totem'] as const) {
  const bA = compileModelToPropBundle(compiledA.get(name)!);
  const bB = compileModelToPropBundle(compiledB.get(name)!);
  assert.notEqual(bA, bB, `${name}: distinct CompiledModel instances should compile independently`);
  assert.deepEqual(bA.bounds, bB.bounds);
  assert.deepEqual(bA.solid.positions, bB.solid.positions);
  assert.deepEqual(bA.solid.normals, bB.solid.normals);
  assert.deepEqual(bA.solid.uvs, bB.solid.uvs);
  assert.deepEqual(Array.from(bA.solid.colors.values), Array.from(bB.solid.colors.values));
  assert.deepEqual(bA.solid.indices, bB.solid.indices);
  assert.deepEqual(bA.emissive?.positions, bB.emissive?.positions);
  assert.deepEqual(bA.emissive?.indices, bB.emissive?.indices);
}

// 3. Verify all 4 shared std/model/prop/* showcase props compile and flatten cleanly.
const STD_PROP_SHOWCASE = [
  'village_bench',
  'street_bollard',
  'market_signboard',
  'farm_crate',
] as const;
const compiledProps = compileShowcaseModels(STD_PROP_SHOWCASE);
for (const name of STD_PROP_SHOWCASE) {
  const model = compiledProps.get(name);
  assert.ok(model, `Missing compiled std prop showcase model: ${name}`);
  const bundle = compileModelToPropBundle(model);
  assertValidGeometry(`${name}.solid`, bundle.solid);
  assert.equal(bundle.bounds.min[1], 0, `${name}: expected minY === 0`);
  assert.equal(bundle.emissive, undefined, `${name}: expected solid-only prop`);
}

// 4. Verify directory-compiled WorldProduct.models lookup without duplicate .ashfox parsing.
const worldSource = `ashfox 1
world prop_lookup_world {
  outputs = [glb];
  terrain { size = 128u; chunk_size = 64u; sea_level = 0; seed = 42; }
  region meadow { landform = basin; at = (0, 0); radius = 50; elevation = 24; climate = temperate; }
}`;
const worldWorkspaceConfig = JSON.stringify({
  format: 'ashfox-workspace',
  version: 2,
  name: 'world_models_lookup',
  packages: [
    {
      name: 'models',
      root: 'assets/models',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [{ name: 'wall_lantern', path: 'wall_lantern.ashfox' }],
        modules: [],
        dependencies: [],
      },
    },
    {
      name: 'worlds',
      root: 'assets/worlds',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [{ name: 'prop_lookup_world', path: 'prop_lookup_world.ashfox' }],
        modules: [],
        dependencies: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
});
const worldRes = compileDirectoryWorkspace(worldWorkspaceConfig, [
  ...STD_FILES,
  {
    path: 'assets/models/wall_lantern.ashfox',
    source: fs.readFileSync(path.join(MODELS_ROOT, 'wall_lantern.ashfox'), 'utf8'),
  },
  { path: 'assets/worlds/prop_lookup_world.ashfox', source: worldSource },
]);
assert.equal(
  worldRes.ok,
  true,
  `World+model compile failed: ${JSON.stringify(worldRes.ok ? [] : worldRes.diagnostics)}`,
);
const modelProd = worldRes.products.find((p) => p.kind === 'model');
const worldProd = worldRes.products.find((p) => p.kind === 'world');
assert.ok(modelProd && modelProd.kind === 'model');
assert.ok(worldProd && worldProd.kind === 'world');
assert.ok(worldProd.world.models instanceof Map, 'Expected WorldProduct.models ReadonlyMap');
assert.equal(
  worldProd.world.models.get('wall_lantern'),
  modelProd.model,
  'WorldProduct.models must reuse the directory-compiled CompiledModel reference without reparsing',
);

console.log(
  'worldmodelprop: 5 POI models, 4 std/model/prop/* props, and WorldProduct.models passed',
);
