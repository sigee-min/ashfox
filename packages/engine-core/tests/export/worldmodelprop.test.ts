import { srgbChannelToLinear } from '../../src/textures/colorSpace';
import { testFixtures } from '../support/fixtures';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { compileModelToPropBundle, evaluateAssetQuality, type ModelPropBundle } from '../../src';
import { prepareWorldWorkspaceEntry } from '../../src/exports/world';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import {
  benchA,
  benchB,
  worldPath,
  benchWorld,
  benchWorkspace,
  previewBench,
  worldWorkspaceConfig,
  worldSource,
} from './worldproviders';
import { buildStandaloneWorkspace } from '../../src/project/directory/slice';
import { compileDirectoryWorkspace } from '../support/camera';

import { resolvePropBundle } from '../../src/export/targets/gltf/world/propBundle';

import type { ProjectForwardDirection, Vec3 } from '../../src/model/identity';
import { assertValidPropGeometry, compileTestModels } from '../support/propbundle';

import { propSource, markerFile, finishFile } from '../support/propmodel';
const REPO_ROOT = path.resolve(__dirname, '../../../..');
import { loadStdLibsCached, compileDirectoryDiskCached } from '../support/showcasecache';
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
const catalogAssets = Object.keys(testFixtures);
const catalog = compileTestModels(catalogAssets, compileDirectoryDiskCached);
const everyProp = new Map([...catalog].map(([name, product]) => [name, product.model]));
for (const name of POI_MODELS) {
  const model = everyProp.get(name);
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
const compiledB = compileTestModels(['wall_lantern', 'goblin_war_totem']);
for (const name of ['wall_lantern', 'goblin_war_totem'] as const) {
  const bA = compileModelToPropBundle(everyProp.get(name)!);
  const bB = compileModelToPropBundle(compiledB.get(name)!.model);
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

// 3. Verify all 4 unlit fixture props compile and flatten cleanly.
const UNLIT_PROPS = ['village_bench', 'modern_bench', 'notice_board', 'village_crates'] as const;

for (const name of UNLIT_PROPS) {
  const model = everyProp.get(name);
  assert.ok(model, `Missing compiled fixture model: ${name}`);
  const bundle = compileModelToPropBundle(model);
  assertValidPropGeometry(`${name}.solid`, bundle.solid);
  assert.equal(bundle.bounds.min[1], 0, `${name}: expected minY === 0`);
  assert.equal(bundle.emissive, undefined, `${name}: expected solid-only prop`);
}

// 4. Verify directory-compiled WorldProduct.models lookup without duplicate .ashfox parsing.
const worldRes = compileDirectoryWorkspace(
  worldWorkspaceConfig,
  [
    markerFile(),
    finishFile(['wall_lantern']),
    {
      path: 'assets/models/props/wall_lantern.ashfox',
      source: propSource('wall_lantern'),
    },
    { path: 'assets/worlds/prop_lookup_world.ashfox', source: worldSource },
  ],
  loadStdLibsCached(),
);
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

for (const samePackage of [true, false]) {
  const explicit = benchWorkspace(
    [benchWorld('world_a', benchA), benchWorld('world_b', benchB)],
    samePackage,
  );
  const built = compileDirectoryWorkspace(
    JSON.stringify(explicit.config),
    explicit.files,
    loadStdLibsCached(),
  );
  assert.ok(built.ok, JSON.stringify(built.ok ? [] : built.diagnostics));
  const models = built.products.filter((p) => p.kind === 'model');
  const worlds = built.products.filter((p) => p.kind === 'world');
  assert.equal(models.length, samePackage ? 0 : 2);
  for (const [id, provider] of [
    ['world_a', benchA],
    ['world_b', benchB],
  ] as const) {
    const world = worlds.find((p) => p.entry.entryName === id)!;
    const model = world.world.models?.get('village_bench');
    assert.ok(model);
    assert.equal(Boolean(compileModelToPropBundle(model).emissive), provider === benchB);
    if (!samePackage) assert.equal(model, models.find((p) => p.sourcePath === provider)?.model);
    const preview = previewBench(explicit, worldPath(id));
    assert.ok(preview.ok, JSON.stringify(preview.ok ? [] : preview.diagnostics));
    assert.deepEqual(
      buildWorldGltfBundle(preview.world).chunks.map((c) => c.glbBytes),
      world.bundle.chunks.map((c) => c.glbBytes),
    );
  }
  const ambiguous = benchWorkspace([benchWorld('world_ambiguous')], samePackage);
  for (const outcome of [
    compileDirectoryWorkspace(
      JSON.stringify(ambiguous.config),
      ambiguous.files,
      loadStdLibsCached(),
    ),
    previewBench(ambiguous, worldPath('world_ambiguous')),
  ]) {
    assert.ok(!outcome.ok);
    const diagnostic = outcome.diagnostics[0]!;
    assert.equal(diagnostic.code, 'world.import');
    assert.equal(diagnostic.file, worldPath('world_ambiguous'));
    assert.match(diagnostic.message, /village_bench.*ambiguous providers/);
    assert.ok([benchA, benchB].every((provider) => diagnostic.message.includes(provider)));
  }
}

// A low-dressing plaza requests lanterns only when a centerpiece is present.
const village = (center: 'none' | 'well', provider?: string) => {
  const world = benchWorld('plaza', provider);
  const source = world.source.replace(
    /poi lamp .*}/,
    `settlement plaza { at = (0, 0); radius = 35; center = ${center}; infill = false; dressing = low; }`,
  );
  const { config, files } = benchWorkspace([{ ...world, source }], true);
  const providers = files.map((file) =>
    file.path === benchA || file.path === benchB
      ? {
          ...file,
          source: file.source.replace('model village_bench', 'model village_lantern'),
        }
      : file,
  );
  return prepareWorldWorkspaceEntry(JSON.stringify(config), providers, loadStdLibsCached());
};
const unused = village('none');
assert.ok(unused.ok, JSON.stringify(unused.ok ? [] : unused.diagnostics));
assert.ok(!unused.world.models?.has('village_lantern'));
const requested = village('well');
assert.ok(!requested.ok);
assert.equal(requested.diagnostics[0]!.code, 'world.import');
assert.match(requested.diagnostics[0]!.message, /village_lantern.*ambiguous providers/);
const selected = village('well', benchA);
assert.ok(selected.ok, JSON.stringify(selected.ok ? [] : selected.diagnostics));
const lantern = selected.world.models?.get('village_lantern');
assert.ok(lantern);
assert.equal(compileModelToPropBundle(lantern).emissive, undefined);

const rotate = (forward: ProjectForwardDirection, [x, y, z]: Vec3): Vec3 =>
  (
    ({
      north: [-x, y, -z],
      east: [-z, y, x],
      south: [x, y, z],
      west: [z, y, -x],
    }) satisfies Record<ProjectForwardDirection, Vec3>
  )[forward];

const asymmetricModel = everyProp.get('wall_lantern')!;
const original = compileModelToPropBundle(asymmetricModel);
assert.notEqual(original.bounds.size[0], original.bounds.size[2]);
assert.notEqual(original.bounds.min[2], -original.bounds.max[2]);
for (const forward of ['north', 'east', 'south', 'west'] as const) {
  const adapted = resolvePropBundle(
    'village_bench',
    new Map([['village_bench', { ...asymmetricModel, forward }]]),
  );
  for (const field of ['positions', 'normals'] as const) {
    const raw = original.solid[field];
    for (let i = 0; i < raw.length; i += 3) {
      const expected = rotate(forward, [raw[i]!, raw[i + 1]!, raw[i + 2]!]);
      assert.ok(
        expected.every((v, axis) => v === adapted.solid[field][i + axis]),
        `${forward} ${field}`,
      );
    }
  }
  const a = rotate(forward, original.bounds.min);
  const b = rotate(forward, original.bounds.max);
  for (const [axis, av] of a.entries()) {
    assert.ok(adapted.bounds.min[axis] === Math.min(av, b[axis]!));
    assert.ok(adapted.bounds.max[axis] === Math.max(av, b[axis]!));
    assert.ok(Math.abs(adapted.bounds.size[axis]! - Math.abs(av - b[axis]!)) < 1e-7);
  }
}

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
] as const satisfies readonly string[];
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
] as const satisfies readonly string[];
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
] as const satisfies readonly string[];
const MEDIEVAL_PROPS: readonly string[] = [...ALLEY_PROPS, ...MARKET_PROPS, ...YARD_PROPS];
const STALL_AND_CART_PROPS = new Set<string>([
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

const assertFootprintFit = (name: string, bundle: ModelPropBundle): void => {
  const [minX, minY, minZ] = bundle.bounds.min;
  const [maxX, , maxZ] = bundle.bounds.max;
  const [halfAcross, halfDeep] = testFixtures[name]!.half;
  assert.equal(minY, 0, `${name}: expected grounded minY === 0`);
  assert.ok(
    minX >= -halfAcross - EPS && maxX <= halfAcross + EPS,
    `${name}: X [${minX}, ${maxX}]m exceeds +-${halfAcross}m`,
  );
  assert.ok(
    minZ >= -halfDeep - EPS && maxZ <= halfDeep + EPS,
    `${name}: Z [${minZ}, ${maxZ}]m exceeds +-${halfDeep}m`,
  );
  const solidM: number | undefined = (testFixtures[name]! as { readonly solidM?: number }).solidM;
  if (solidM !== undefined) {
    assert.ok(bundle.bounds.size[1] <= solidM + EPS, `${name}: taller than ${solidM}m`);
  }
};

assert.equal(new Set(MEDIEVAL_PROPS).size, 39, 'Phase 4 pack must list 39 distinct props');

for (const name of MEDIEVAL_PROPS) {
  const product = catalog.get(name)!;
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

const fixtureWorldPropIds = (): ReadonlySet<string> => {
  const ids = new Set<string>();
  const worlds = 'docs/showcase/assets/worlds';
  for (const root of ['packages/engine-core/tests', 'apps/cli/tests', worlds]) {
    const dir = path.join(REPO_ROOT, root);
    for (const file of fs.readdirSync(dir, {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!file.isFile() || !/\.(?:ts|ashfox)$/.test(file.name)) continue;
      const source = fs.readFileSync(path.join(file.parentPath, file.name), 'utf8');
      for (const [id] of source.matchAll(/\b[a-z][a-z0-9_]*\b/g)) {
        if (Object.hasOwn(testFixtures, id)) ids.add(id);
      }
    }
  }
  return ids;
};

// 6. Coverage: the native fixture catalog provides every prop, including all fixture references.

const uncovered = [...fixtureWorldPropIds()].filter((id) => !everyProp.has(id)).sort();
assert.deepEqual(uncovered, [], 'All fixture prop IDs must have compiled fixture models');
for (const name of catalogAssets) {
  const bundle = compileModelToPropBundle(everyProp.get(name)!);
  assertValidPropGeometry(`${name}.coverage`, bundle.solid);
}
assert.ok(
  catalogAssets.every((id) => everyProp.has(id)),
  'Catalog coverage must be 100%',
);

// 7. Phase 5 (#373) hard-cut scatter contract: 100% compiled .ashfox models, fail-closed on missing.
for (const name of catalogAssets) {
  const adapted = resolvePropBundle(name, everyProp, testFixtures[name]?.mountHeightM?.[1]);
  assertValidPropGeometry(`${name}.scatter`, adapted.solid);
  assert.equal(
    resolvePropBundle(name, everyProp, testFixtures[name]?.mountHeightM?.[1]),
    adapted,
    `${name}: scatter WeakMap cache hit`,
  );
  const mount = (
    testFixtures[name]! as {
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
  'resolvePropBundle must fail closed when a referenced string is missing',
);
console.log(
  `worldmodelprop: 5 POI models, 4 std/model/prop/* props, WorldProduct.models, ${MEDIEVAL_PROPS.length} medieval props and ${catalogAssets.length}/${catalogAssets.length} catalog props passed`,
);

// Opposite faces split the vertical ramp along opposite diagonals in world space.
// The east face reverses the ramp at the shared edge to exercise UV seams.
const model: import('../../src/model/compiled').CompiledModel = modelProd.model;
const texture = Object.values(model.textures)[0]!;
const face = {
  enabled: true,
  textureId: texture.id,
  uv: [0, 0, 2, 2] as const,
};
const off = { enabled: false, textureId: null };
const box: import('../../src/model').SceneNode = {
  id: 'box',
  name: 'box',
  kind: 'cube',
  parentId: null,
  visible: true,
  boxUv: false,
  geometryMode: 'axis-box',
  bounds: { from: [0, 0, 0], to: [16, 16, 16] },
  inflate: 0,
  mirror: false,
  transform: {
    position: [0, 0, 0],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
    pivot: [0, 0, 0],
  },
  faces: {
    north: face,
    south: face,
    east: { ...face, rotation: 180 as const },
    west: off,
    up: off,
    down: off,
  },
};
const red = (byte: number) => '#' + byte.toString(16) + '0000';
for (const [bottom, top] of [
  [64, 192],
  [128, 128],
] as const) {
  const result: ModelPropBundle['solid'] = compileModelToPropBundle({
    ...model,
    scene: { roots: [box.id], nodes: { [box.id]: box } },
    textures: {
      [texture.id]: {
        ...texture,
        width: 2,
        height: 2,
        renderMode: 'default',
        raster: {
          background: red(bottom),
          backgroundAlpha: 255,
          canvasDetails: [
            {
              id: 'top',
              color: red(top),
              alpha: 255,
              x: 0,
              y: 0,
              width: 2,
              height: 1,
            },
          ],
        },
      },
    },
  }).solid;
  assert.deepEqual(
    result.indices,
    Array.from({ length: 18 }, (_, i) => i),
  );
  const colors = Array.from(result.colors.values);
  for (const i of result.indices) {
    const y = result.positions[3 * i + 1]!;
    const reversed = result.normals[3 * i] === 1;
    const byte = (y === 1) !== reversed ? top : bottom;
    assert.deepEqual(colors.slice(i * 4 + 1, i * 4 + 4), [0, 0, 1]);
    assert.ok(Math.abs(colors[i * 4]! - srgbChannelToLinear(byte / 255)) < 1e-6);
  }
  // At x = 0.5 the midpoint of each triangle's horizontal edge lies above
  // or below the diagonal midpoint. Interpolate halfway between them.
  for (const start of [0, 6]) {
    const r = (corner: number) => colors[(start + corner) * 4]!;
    const middle = (r(0) + r(2)) / 2;
    for (const [edge, y] of [
      [(r(0) + r(1)) / 2, 0.25],
      [(r(4) + r(5)) / 2, 0.75],
    ] as const) {
      const expected =
        (1 - y) * srgbChannelToLinear(bottom / 255) + y * srgbChannelToLinear(top / 255);
      assert.ok(Math.abs((edge + middle) / 2 - expected) < 1e-6);
    }
  }
}

// AC 2: Authored surface_role metadata drives prop role binding instead of color/PBR guessing.
{
  const propBox = (name: string, fillHex: string, role?: string) => `ashfox 1
model ${name} {
  resource R : rig_contract { joint root { parent = none; role = root; channels = (position, rotation, scale); } }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }
  resource C : surface_contract { chart face { layout = box; coverage = opaque; } material = opaque; }
  surface s : C {
    material = opaque;
    texture t {
      density = 2; background = bg; background_alpha = 255;
      palette { bg = ${fillHex}; base = ramp(${fillHex}, warm); }
      chart face { layout = box; fill = base; roughness = 0.5; metallic = 0.2; ${role ? `surface_role = ${role};` : ''} }
    }
  }
  component Body {
    requires rig r: R; requires surface skin: C;
    bind bone root to r.root;
    geometry { bone root { cube b { at = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.face; } } }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = S;
  use body : Body { r = R; skin = s; }
}`;
  const compileOne = (name: string, fillHex: string, role?: string) => {
    const filePath = `assets/models/${name}.ashfox`;
    const cfg = buildStandaloneWorkspace({
      entries: [{ name, path: filePath }],
      filePaths: [filePath],
    });
    const res = compileDirectoryWorkspace(
      cfg.configJson,
      [{ path: filePath, source: propBox(name, fillHex, role) }],
      loadStdLibsCached(),
    );
    assert.ok(res.ok, res.ok ? '' : JSON.stringify(res.diagnostics));
    const out = res.products.find((p) => p.kind === 'model');
    assert.ok(out?.kind === 'model');
    return out.model;
  };

  // Identical RGB colors & PBR with distinct authored surface_roles retain distinct roles.
  const greyMetal = compileModelToPropBundle(compileOne('g_metal', '#787878', 'prop_metal')).solid;
  const greyStone = compileModelToPropBundle(
    compileOne('g_stone', '#787878', 'prop_stone_cut'),
  ).solid;
  assert.ok(greyMetal.roles.length > 0 && greyMetal.roles.every((r) => r === 'prop_metal'));
  assert.ok(greyStone.roles.length > 0 && greyStone.roles.every((r) => r === 'prop_stone_cut'));
  assert.notDeepEqual(greyMetal.roles, greyStone.roles);

  const greenWood = compileModelToPropBundle(
    compileOne('gr_wood', '#3c8a40', 'prop_wood_plank'),
  ).solid;
  const greenLeaf = compileModelToPropBundle(
    compileOne('gr_leaf', '#3c8a40', 'prop_leaf_broad'),
  ).solid;
  assert.ok(greenWood.roles.every((r) => r === 'prop_wood_plank'));
  assert.ok(greenLeaf.roles.every((r) => r === 'prop_leaf_broad'));

  // Recoloring preserves authored surface_role identically.
  const brownWood = compileModelToPropBundle(
    compileOne('br_wood', '#7a4c28', 'prop_wood_plank'),
  ).solid;
  const cyanWood = compileModelToPropBundle(
    compileOne('cy_wood', '#18d8f0', 'prop_wood_plank'),
  ).solid;
  assert.deepEqual(brownWood.roles, cyanWood.roles);
  assert.ok(cyanWood.roles.every((r) => r === 'prop_wood_plank'));
  assert.notDeepEqual(Array.from(brownWood.colors.values), Array.from(cyanWood.colors.values));

  // Missing authored surface_role fails closed.
  const unauthored = compileOne('no_role', '#787878');
  assert.throws(() => compileModelToPropBundle(unauthored), /Missing authored surface_role/);
}
