import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  compileModelToPropBundle,
  evaluateAssetQuality,
  type CompiledModel,
  type DirectoryFile,
  type ModelPropBundle,
} from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';
import {
  WORLD_PROP_CATALOG,
  worldPropModelId,
  type WorldPropAsset,
} from '../../src/compiler/world/village/propCatalog';
import { resolvePropBundle } from '../../src/export/targets/gltf/world/worldScatterBatch';
import { isWorldPropAsset } from '../../src/project/world/propIds';
import { assertValidPropGeometry, compileShowcaseModelProducts } from '../support/propbundle';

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
      out.push({
        path: `library/std/${next}`,
        source: fs.readFileSync(full, 'utf8'),
      });
    }
  }
  return out;
};

const STD_FILES = walkAshfox(STD_ROOT);

const compileShowcaseModels = (names: readonly string[]): ReadonlyMap<string, CompiledModel> =>
  new Map([...compileShowcaseModelProducts(names)].map(([name, prod]) => [name, prod.model]));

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
  assertValidPropGeometry(`${name}.solid`, bundle.solid);
  assert.equal(bundle.bounds.min[1], 0, `${name}: expected minY === 0`);
  const [ex, ey, ez] = EXPECTED_BOUNDS[name];
  const [sx, sy, sz] = bundle.bounds.size;
  assert.ok(Math.abs(sx - ex) < 0.2, `${name}: width ${sx}m != ~${ex}m`);
  assert.ok(Math.abs(sy - ey) < 0.2, `${name}: height ${sy}m != ~${ey}m`);
  assert.ok(Math.abs(sz - ez) < 0.2, `${name}: depth ${sz}m != ~${ez}m`);
  if (EMISSIVE_POIS.has(name)) {
    assert.ok(bundle.emissive, `${name}: expected non-empty emissive geometry`);
    assertValidPropGeometry(`${name}.emissive`, bundle.emissive);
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
  assertValidPropGeometry(`${name}.solid`, bundle.solid);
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

// 5. Phase 4 medieval alley, market and yard pack: every prop compiles on the shared
//    std/model/prop library, passes its asset audit, fits its catalog footprint and its
//    flattened-vertex budget, and only the eave lantern splits into emissive geometry.
const ALLEY_PROPS = [
  'barrel_stack',
  'grain_sacks',
  'split_firewood',
  'stone_planter',
  'flower_trough',
  'wall_ivy',
  'wall_moss',
  'wall_weeds',
  'kerb_stone',
  'eave_lantern',
  'bunting_short',
  'bunting_long',
  'laundry_span',
] as const satisfies readonly WorldPropAsset[];
const MARKET_PROPS = [
  'market_stall',
  'stall_cloth',
  'stall_bakery',
  'notice_board',
  'sign_tavern',
  'sign_forge',
  'sign_shop',
  'herb_pots',
  'laundry_line',
  'wheelbarrow',
  'hitching_rail',
] as const satisfies readonly WorldPropAsset[];
const YARD_PROPS = [
  'village_crates',
  'village_barrels',
  'village_cart',
  'village_garden',
  'village_woodpile',
  'village_hay',
  'village_trough',
  'village_coal',
  'village_anvil',
  'village_sign',
  'village_fence',
  'village_wall',
  'village_gate',
  'crop_grain',
  'crop_greens',
] as const satisfies readonly WorldPropAsset[];
const MEDIEVAL_PROPS: readonly WorldPropAsset[] = [...ALLEY_PROPS, ...MARKET_PROPS, ...YARD_PROPS];
const STALL_AND_CART_PROPS = new Set<WorldPropAsset>([
  'market_stall',
  'stall_cloth',
  'stall_bakery',
  'village_cart',
]);
const STANDARD_VERTEX_BUDGET = 350;
const STALL_VERTEX_BUDGET = 500;
const EPS = 1e-3;

const vertexCount = (bundle: ModelPropBundle): number =>
  (bundle.solid.positions.length + (bundle.emissive?.positions.length ?? 0)) / 3;

const assertFootprintFit = (name: WorldPropAsset, bundle: ModelPropBundle): void => {
  const [minX, minY, minZ] = bundle.bounds.min;
  const [maxX, , maxZ] = bundle.bounds.max;
  const [halfAcross, halfDeep] = WORLD_PROP_CATALOG[name].half;
  assert.equal(minY, 0, `${name}: expected grounded minY === 0`);
  assert.ok(
    minX >= -halfAcross - EPS && maxX <= halfAcross + EPS,
    `${name}: X [${minX}, ${maxX}]m exceeds +-${halfAcross}m`,
  );
  assert.ok(
    minZ >= -halfDeep - EPS && maxZ <= halfDeep + EPS,
    `${name}: Z [${minZ}, ${maxZ}]m exceeds +-${halfDeep}m`,
  );
  const solidM: number | undefined = (WORLD_PROP_CATALOG[name] as { readonly solidM?: number })
    .solidM;
  if (solidM !== undefined) {
    assert.ok(bundle.bounds.size[1] <= solidM + EPS, `${name}: taller than ${solidM}m`);
  }
};

assert.equal(new Set(MEDIEVAL_PROPS).size, 39, 'Phase 4 pack must list 39 distinct props');
const medieval = compileShowcaseModelProducts(MEDIEVAL_PROPS);
for (const name of MEDIEVAL_PROPS) {
  const product = medieval.get(name)!;
  const audit = evaluateAssetQuality({
    model: product.model,
    telemetry: product.telemetry,
  });
  assert.equal(audit.passed, true, `${name}: audit ${audit.score}/${audit.threshold}`);
  const bundle = compileModelToPropBundle(product.model);
  assertValidPropGeometry(`${name}.solid`, bundle.solid);
  assertFootprintFit(name, bundle);
  const budget = STALL_AND_CART_PROPS.has(name) ? STALL_VERTEX_BUDGET : STANDARD_VERTEX_BUDGET;
  assert.ok(vertexCount(bundle) <= budget, `${name}: ${vertexCount(bundle)} verts > ${budget}`);
  if (name === 'eave_lantern') {
    assert.ok(bundle.emissive, `${name}: expected non-empty emissive amber core`);
    assertValidPropGeometry(`${name}.emissive`, bundle.emissive);
  } else {
    assert.equal(bundle.emissive, undefined, `${name}: unlit prop must stay solid-only`);
  }
}

const fixtureWorldPropIds = (): ReadonlySet<WorldPropAsset> => {
  const ids = new Set<WorldPropAsset>();
  for (const root of ['packages/engine-core/tests', 'apps/cli/tests', 'showcase/assets/worlds']) {
    const dir = path.join(REPO_ROOT, root);
    for (const file of fs.readdirSync(dir, {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!file.isFile() || !/\.(?:ts|ashfox)$/.test(file.name)) continue;
      const source = fs.readFileSync(path.join(file.parentPath, file.name), 'utf8');
      for (const [id] of source.matchAll(/\b[a-z][a-z0-9_]*\b/g)) {
        if (isWorldPropAsset(id)) ids.add(id);
      }
    }
  }
  return ids;
};

// 6. Coverage: the native showcase catalog provides every prop, including all fixture references.
const catalogAssets = Object.keys(WORLD_PROP_CATALOG) as WorldPropAsset[];
const everyProp = compileShowcaseModels(catalogAssets);
const uncovered = [...fixtureWorldPropIds()].filter((id) => !everyProp.has(id)).sort();
assert.deepEqual(uncovered, [], 'All fixture prop IDs must have compiled showcase models');
for (const name of catalogAssets) {
  const bundle = compileModelToPropBundle(everyProp.get(name)!);
  assertValidPropGeometry(`${name}.coverage`, bundle.solid);
}
assert.equal(everyProp.size, catalogAssets.length, 'Catalog coverage must be 100%');

// 7. Phase 5 (#373) hard-cut scatter contract: 100% compiled .ashfox models, fail-closed on missing.
for (const name of catalogAssets) {
  assert.equal(worldPropModelId(name), name, `${name}: canonical model ID`);
  const adapted = resolvePropBundle(name, everyProp);
  assertValidPropGeometry(`${name}.scatter`, adapted.solid);
  assert.equal(resolvePropBundle(name, everyProp), adapted, `${name}: scatter WeakMap cache hit`);
  const mount = (
    WORLD_PROP_CATALOG[name] as {
      readonly mountHeightM?: readonly [number, number];
    }
  ).mountHeightM;
  if (mount) {
    assert.ok(
      Math.abs(adapted.bounds.max[1] - mount[1]) < 1e-4,
      `${name}: mounted top ${adapted.bounds.max[1]}m != ${mount[1]}m`,
    );
  }
}
assert.throws(
  () => resolvePropBundle('village_bench', undefined),
  /Missing compiled \.ashfox prop model "village_bench"/,
  'resolvePropBundle must fail closed when compiledModels is undefined (no TS fallback)',
);
assert.throws(
  () => resolvePropBundle('village_well', new Map()),
  /Missing compiled \.ashfox prop model "village_well"/,
  'resolvePropBundle must fail closed when a referenced WorldPropAsset is missing',
);

console.log(
  `worldmodelprop: 5 POI models, 4 std/model/prop/* props, WorldProduct.models, ${MEDIEVAL_PROPS.length} medieval props and ${catalogAssets.length}/${catalogAssets.length} catalog props passed`,
);
