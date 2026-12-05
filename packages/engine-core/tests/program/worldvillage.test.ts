import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { compileDirectoryWorkspace, prepareWorldWorkspaceEntry } from '../../src';
import { evaluateWorldAudit } from '../../src/audit/world';
import { compileWorld } from '../../src/compiler/world';
import { distToPlacementBox, isPointInPlacement } from '../../src/compiler/world/footprint';
import {
  isVillageOrBuildingLandUse,
  landUseAt,
  scatterPropRadius,
} from '../../src/compiler/world/landUse';
import { compileNavGraph } from '../../src/compiler/world/navGraph';
import { isWalkableLink } from '../../src/compiler/world/walkability';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
  worldLod0ColumnGrid,
} from '../../src/export/targets/gltf/world/worldColumns';
import { buildChunkFloraMesh } from '../../src/export/targets/gltf/world/worldFlora';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { renderWorldTopMapPng } from '../../src/export/targets/gltf/world/worldQa';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { DEFAULT_ASHFOX_SETTINGS, validateSettingsLayer } from '../../src/settings';
import { findWorldPath } from '../support/navpath';
import { compileTestWorld } from '../support/world';

const sha256 = (bytes: Uint8Array): string =>
  crypto.createHash('sha256').update(bytes).digest('hex');

const failsCode = (code: string) => (err: unknown) =>
  err instanceof WorldInputError && err.detail.code === code;

const BASE_IMPORTS = `
  import "../structures/tavern.ashfox" as tavern;
  import "../structures/blacksmith.ashfox" as blacksmith;
  import "../structures/timber_house.ashfox" as timber_house;
  import "../structures/thatch_cottage.ashfox" as thatch_cottage;
`;

const VILLAGE_SIZES = {
  tavern: [14, 16, 12] as const,
  blacksmith: [12, 14, 10] as const,
  timber_house: [10, 14, 10] as const,
  thatch_cottage: [10, 12, 9] as const,
};

const wrapWorld = (
  body: string,
  imports = BASE_IMPORTS,
  hydro = 'rivers = 0; lakes = false;',
): string =>
  `ashfox 1
world village_probe {
  ${imports}
  terrain { size = 192u; chunk_size = 64u; seed = 21; sea_level = 0; ocean_floor = -16; hydrology { ${hydro} } }
  region slope_hills { landform = continent; at = (0, 0); radius = 92; elevation = 48; climate = temperate; blend = 18; ruggedness = 0.55; }
${body}
}`;

const SINGLE_IMPORT = 'import "../structures/tavern.ashfox" as tavern;';

// 1. Closed DSL validation & settings defaults.
assert.equal(DEFAULT_ASHFOX_SETTINGS.world.village.dressing, 'medium');
assert.deepEqual(validateSettingsLayer({ world: { village: { dressing: 'high' } } }), {
  world: { village: { dressing: 'high' } },
});
assert.throws(() => validateSettingsLayer({ world: { village: { dressing: 'ultra' } } }));

assert.throws(
  () =>
    parseWorldSource(
      wrapWorld(
        'settlement v { at = (0, 0); plan = spiral; buildings { tavern; } }',
        SINGLE_IMPORT,
      ),
      'v.ashfox',
    ),
  failsCode('world.syntax'),
);
assert.throws(
  () =>
    parseWorldSource(
      wrapWorld(
        'settlement v { at = (0, 0); center = obelisk; buildings { tavern; } }',
        SINGLE_IMPORT,
      ),
      'v.ashfox',
    ),
  failsCode('world.syntax'),
);
assert.throws(
  () =>
    parseWorldSource(
      wrapWorld(
        'settlement v { at = (0, 0); dressing = extreme; buildings { tavern; } }',
        SINGLE_IMPORT,
      ),
      'v.ashfox',
    ),
  failsCode('world.syntax'),
);
assert.throws(
  () =>
    parseWorldSource(
      wrapWorld(
        'settlement v { at = (0, 0); buildings { tavern { at = (0, 0); offset = (2, 0); } } }',
        SINGLE_IMPORT,
      ),
      'v.ashfox',
    ),
  failsCode('world.syntax'),
);
assert.throws(
  () =>
    parseWorldSource(
      wrapWorld('settlement v { at = (0, 0); buildings { tavern as inn; blacksmith as inn; } }'),
      'v.ashfox',
    ),
  failsCode('world.syntax'),
);
assert.throws(
  () =>
    parseWorldSource(
      wrapWorld(
        'settlement v { at = (0, 0); buildings { tavern { at = (500, 0); } } }',
        SINGLE_IMPORT,
      ),
      'v.ashfox',
    ),
  failsCode('world.bounds'),
);

// 2. All 4 village plans compile, orient frontages, terrace independently, bake lanes, and pass audit.
for (const [plan, center] of [
  ['plaza_ring', 'well'],
  ['crossroads', 'fountain'],
  ['main_street', 'hearth'],
  ['hillside', 'market_square'],
] as const) {
  const src = wrapWorld(`
  settlement oakford {
    at = (-26, 22);
    plan = ${plan};
    center = ${center};
    buildings {
      tavern as inn;
      blacksmith as forge;
      timber_house;
      timber_house;
      thatch_cottage as west_cottage { facing = east; }
    }
  }
  settlement outpost {
    at = (44, -24);
    plan = plaza_ring;
    center = none;
    dressing = low;
    buildings { thatch_cottage as watch_hut; }
  }
  road trade_road { from = oakford; to = outpost; width = 5; max_slope = 0.35; surface = cobble; }
  scatter pines { asset = pine_tree; biome = any; density = 0.5; min_spacing = 5; avoid = [settlements, roads, water]; }
  `);
  const unit = parseWorldSource(src, `${plan}.ashfox`);
  const prod = compileTestWorld(unit, VILLAGE_SIZES);
  const bundle = buildWorldGltfBundle(prod);
  const audit = evaluateWorldAudit(prod, bundle);
  assert.equal(audit.passed, true, `${plan} failed audit: ${JSON.stringify(audit.hardGates)}`);

  const oakford = prod.settlements.find((s) => s.name === 'oakford')!;
  assert.ok(oakford.village);
  assert.equal(oakford.placements.length, 5);
  // Explicit facing = east (90 deg) on west_cottage is preserved.
  const westCot = oakford.placements.find((p) => p.alias === 'west_cottage')!;
  assert.equal(westCot.facingDeg, 90);
  // Auto-generated aliases for repeated timber_house.
  assert.ok(oakford.placements.some((p) => p.alias === 'timber_house'));
  assert.ok(oakford.placements.some((p) => p.alias === 'timber_house_2'));
  // Every building has a stone plinth and integer padElevation.
  assert.equal(oakford.village.plinths.length, 5);
  for (const p of oakford.placements) {
    assert.equal(Number.isInteger(p.padElevation), true);
  }
  // External road extends into the plaza instead of stopping at outer pad edge.
  const road = prod.roads[0]!;
  const startDist = Math.hypot(
    road.points[0]![0] - oakford.village.plazaCenter[0],
    road.points[0]![2] - oakford.village.plazaCenter[1],
  );
  assert.ok(startDist <= oakford.village.plazaRadius + 2.5, `road started at dist ${startDist}`);
  // Every building entrance connects walkably via navGraph to plaza and outpost.
  for (const p of oakford.placements) {
    const pathToPlaza = findWorldPath(prod.navGraph, p.doorThreshold!, oakford.village.plazaCenter);
    assert.equal(pathToPlaza.found, true, `${plan}: entrance ${p.alias} must reach plaza`);
  }
  const nodesById = new Map(prod.navGraph.nodes.map((n) => [n.id, n]));
  for (const edge of prod.navGraph.edges) {
    if (
      !edge.from.startsWith('settlement:') &&
      !edge.from.startsWith('lane:') &&
      !edge.to.startsWith('entrance:')
    ) {
      continue;
    }
    const a = nodesById.get(edge.from)!;
    const b = nodesById.get(edge.to)!;
    assert.equal(
      isWalkableLink(prod, a.position[0], a.position[2], b.position[0], b.position[2]),
      true,
      `${plan}: village nav edge ${edge.from} -> ${edge.to} must stay walkable`,
    );
  }
  // Dressing props never overlap building footprints.
  for (const prop of oakford.village.props) {
    assert.equal(
      oakford.placements.some((p) => isPointInPlacement(p, prop.position[0], prop.position[2])),
      false,
      `prop ${prop.id} overlapped building`,
    );
  }
  // Night lights include village lanterns/hearths.
  assert.ok(prod.worldState.nightLights.some((l) => l.id.startsWith('light_oakford_lantern')));
}

// 3. Per-building contour terraces vary naturally across slopes and settings default dressing applies.
const slopeUnit = parseWorldSource(
  wrapWorld(
    `
  settlement ridge_hamlet {
    at = (-28, -28);
    plan = hillside;
    center = hearth;
    buildings {
      tavern as inn;
      blacksmith as forge;
      timber_house as house_a;
      thatch_cottage as house_b;
    }
  }`,
    BASE_IMPORTS,
    'rivers = 2; lakes = true;',
  ),
  'slope.ashfox',
);
const lowProd = compileWorld(slopeUnit, {
  structures: new Map(
    Object.entries(VILLAGE_SIZES).map(([k, size]) => [
      k,
      { id: k, size: [size[0], size[1], size[2]] },
    ]),
  ),
  file: 'slope.ashfox',
  settings: { world: { village: { dressing: 'low' } } },
});
const highProd = compileWorld(slopeUnit, {
  structures: new Map(
    Object.entries(VILLAGE_SIZES).map(([k, size]) => [
      k,
      { id: k, size: [size[0], size[1], size[2]] },
    ]),
  ),
  file: 'slope.ashfox',
  settings: { world: { village: { dressing: 'high' } } },
});
const lowVillage = lowProd.settlements[0]!.village!;
const highVillage = highProd.settlements[0]!.village!;
assert.equal(lowVillage.dressing, 'low');
assert.equal(highVillage.dressing, 'high');
assert.ok(highVillage.props.length > lowVillage.props.length, 'high dressing places more props');
assert.ok(
  new Set(highProd.settlements[0]!.placements.map((p) => p.padElevation)).size >= 2,
  'hillside buildings sit on distinct natural contour terrace elevations',
);

// 4. Deterministic GLB & QA output.
const highBundleA = buildWorldGltfBundle(highProd);
const highBundleB = buildWorldGltfBundle(highProd);
assert.equal(
  sha256(highBundleA.chunks[0]!.glbBytes),
  sha256(highBundleB.chunks[0]!.glbBytes),
  'chunk GLBs with plinths and village dressing are deterministic',
);
assert.ok(renderWorldTopMapPng(highProd, 256).byteLength > 500);

// 5. Village nav graph preserves curved lane bends around buildings so edges never cut across unwalkable ground.
const flatProd = compileTestWorld(
  parseWorldSource(
    `ashfox 1
world flat_bend_probe {
  terrain { size = 128u; chunk_size = 64u; seed = 7; sea_level = 0; ocean_floor = -8; hydrology { rivers = 0; lakes = false; } }
  region meadow { landform = continent; at = (0, 0); radius = 90; elevation = 10; climate = temperate; blend = 0; ruggedness = 0; }
}`,
    'flat_bend_probe.ashfox',
  ),
  {},
);
const flatBase = highProd.settlements[0]!;
const curveSettlement = {
  ...flatBase,
  name: 'bent_hamlet',
  at: [0, 0] as const,
  padElevation: 10,
  placements: [
    {
      ...flatBase.placements[0]!,
      alias: 'blocker',
      position: [0, 10, 12] as const,
      facingDeg: 0,
      padElevation: 10,
      footprint: [14, 12] as const,
      doorThreshold: [0, 4] as const,
    },
    {
      ...flatBase.placements[1]!,
      alias: 'north_forge',
      position: [0, 10, 34] as const,
      facingDeg: 0,
      padElevation: 10,
      footprint: [12, 10] as const,
      doorThreshold: [0, 26] as const,
    },
  ],
  village: {
    ...flatBase.village!,
    plan: 'plaza_ring' as const,
    plazaCenter: [0, 0] as const,
    lanes: [
      {
        id: 'lane_north',
        targetAlias: 'north_forge',
        width: 3,
        points: [
          [0, 10, 0],
          [12, 10, 4],
          [14, 10, 14],
          [12, 10, 22],
          [0, 10, 26],
        ] as const,
      },
    ],
  },
};
const curvedNav = compileNavGraph(flatProd.heightfield, [curveSettlement], [], [], [], [], []);
const curvedNodes = new Map(curvedNav.nodes.map((n) => [n.id, n]));
const curvedWalkCtx = {
  heightfield: flatProd.heightfield,
  settlements: [curveSettlement],
  bridges: [],
};
assert.ok(
  curvedNav.nodes.some((n) => n.id.startsWith('lane:bent_hamlet:north_forge:')),
  'blocked straight shot emits intermediate lane bend node(s)',
);
for (const edge of curvedNav.edges) {
  const a = curvedNodes.get(edge.from)!;
  const b = curvedNodes.get(edge.to)!;
  assert.equal(
    isWalkableLink(curvedWalkCtx, a.position[0], a.position[2], b.position[0], b.position[2]),
    true,
    `curved village edge ${edge.from} -> ${edge.to} must stay walkable`,
  );
}
assert.equal(findWorldPath(curvedNav, [0, 26], [0, 0]).found, true);

// 6. Production directory/entry world compilers honor workspace config.settings and runtime settings override.
const dirConfig = JSON.stringify({
  format: 'ashfox-workspace',
  version: 2,
  name: 'village-settings-dir',
  packages: [
    {
      name: 'world_pkg',
      root: 'assets/worlds',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        dependencies: [],
        entries: [{ name: 'village_dir', path: 'village_dir.ashfox' }],
        modules: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'build' },
  exports: [],
  settings: { world: { village: { dressing: 'low' } } },
});
const dirFiles = [
  {
    path: 'assets/worlds/village_dir.ashfox',
    source: `ashfox 1
world village_dir {
  terrain { size = 128u; chunk_size = 64u; seed = 21; sea_level = 0; ocean_floor = -16; hydrology { rivers = 1; lakes = true; } }
  region slope_hills { landform = continent; at = (0, 0); radius = 60; elevation = 42; climate = temperate; blend = 12; ruggedness = 0.5; }
  settlement ridge_hamlet {
    at = (-16, -16);
    plan = hillside;
    center = hearth;
  }
}`,
  },
];
const dirLow = compileDirectoryWorkspace(dirConfig, dirFiles);
assert.equal(dirLow.ok, true);
const dirLowProd = dirLow.products.find((p) => p.kind === 'world')!;
assert.equal(dirLowProd.world.settlements[0]!.village!.dressing, 'low');
const dirHigh = compileDirectoryWorkspace(dirConfig, dirFiles, undefined, {
  world: { village: { dressing: 'high' } },
});
assert.equal(dirHigh.ok, true);
const dirHighProd = dirHigh.products.find((p) => p.kind === 'world')!;
assert.equal(dirHighProd.world.settlements[0]!.village!.dressing, 'high');
assert.ok(
  dirHighProd.world.settlements[0]!.village!.props.length >
    dirLowProd.world.settlements[0]!.village!.props.length,
);
const prepHigh = prepareWorldWorkspaceEntry(dirConfig, dirFiles, undefined, {
  world: { village: { dressing: 'high' } },
});
assert.equal(prepHigh.ok, true);
assert.equal(prepHigh.world.settlements[0]!.village!.dressing, 'high');

// 7. Permanent CI gate: unconditional OBB clearance & zero wild scatter/flora inside showcase villages.
const SHOWCASE_STRUCTS: Readonly<Record<string, readonly [number, number, number]>> = {
  tavern: [19, 22, 17],
  blacksmith: [16, 19, 15],
  timber_house: [14, 25, 13],
  thatch_cottage: [12, 18, 11],
  dungeon_gate: [18, 18, 18],
  storybook_cottage: [22, 22, 22],
  stone_chapel: [18, 34, 11],
  hay_barn: [16, 18, 12],
  watchtower: [11, 25, 11],
  mercenary_camp: [28, 12, 24],
};
const assertZoningClean = (prod: ReturnType<typeof compileWorld>, label: string): void => {
  assert.ok(prod.landUse, `${label} emits WorldLandUseMask`);
  for (const inst of prod.scatters) {
    const [wx, , wz] = inst.position;
    const rad = scatterPropRadius(inst.asset);
    const lu = landUseAt(prod.landUse, wx, wz);
    assert.equal(isVillageOrBuildingLandUse(lu), false, `${label} ${inst.asset} in ${lu}`);
    for (const s of prod.settlements) {
      for (const p of s.placements)
        assert.ok(
          distToPlacementBox(p, wx, wz) >= rad + 0.5,
          `${label} ${inst.asset} near ${p.alias}`,
        );
    }
  }
};
const showcaseWorldDir = path.resolve(__dirname, '../../../../showcase/assets/worlds');
for (const file of [
  'aethelgard_openworld.ashfox',
  'frostspire_basin.ashfox',
  'thornhold_basin.ashfox',
]) {
  const unit = parseWorldSource(fs.readFileSync(path.join(showcaseWorldDir, file), 'utf8'), file);
  const prod = compileTestWorld(unit, SHOWCASE_STRUCTS);
  assertZoningClean(prod, file);
  const { step, n } = worldLod0ColumnGrid(prod.heightfield);
  const scratch = ensureChunkColumnScratch(null, n * n);
  const { size, chunkSize: cs, chunksPerAxis } = prod.heightfield;
  const half = size * 0.5;
  for (let cz = 0; cz < chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < chunksPerAxis; cx += 1) {
      const [ox, oz] = [-half + cx * cs, -half + cz * cs];
      if (
        !prod.settlements.some(
          (s) =>
            Math.hypot(s.at[0] - (ox + cs * 0.5), s.at[1] - (oz + cs * 0.5)) <= s.safeZone + cs,
        )
      )
        continue;
      fillChunkColumnScratch(prod, ox, oz, step, n, scratch);
      const flora = buildChunkFloraMesh(prod, scratch, ox, oz, step, n, 1);
      if (!flora) continue;
      for (let i = 0; i < flora.positions.length; i += 3) {
        const lu = landUseAt(prod.landUse!, flora.positions[i]!, flora.positions[i + 2]!);
        assert.equal(isVillageOrBuildingLandUse(lu), false, `${file} wild flora in ${lu}`);
      }
    }
  }
}
const noAvoidUnit = parseWorldSource(
  wrapWorld(
    `
  settlement test_hamlet { at = (0, 0); plan = plaza_ring; center = well; buildings { tavern as inn; } }
  scatter unguarded { asset = oak_tree; biome = any; density = 0.8; min_spacing = 4; avoid = [water]; }`,
    SINGLE_IMPORT,
  ),
  'noavoid.ashfox',
);
assertZoningClean(compileTestWorld(noAvoidUnit, VILLAGE_SIZES), 'noavoid');

console.log('worldvillage tests ok');
