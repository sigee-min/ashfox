import assert from 'node:assert/strict';
import {
  SINGLE_IMPORT,
  VILLAGE_PLANS,
  VILLAGE_SIZES,
  villagePlanSource,
  wrapWorld,
} from '../support/sealvillages';
import crypto from 'node:crypto';
import { prepareWorldWorkspaceEntry } from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { isPointInPlacement } from '../../src/compiler/world/footprint';
import { compileNavGraph } from '../../src/compiler/world/navGraph';
import type { VillageTerrainEnv } from '../../src/compiler/world/village/contract';
import { boxHitsStreet } from '../../src/compiler/world/village/siteClearance';
import { makeStreetEdge } from '../../src/compiler/world/village/streetContext';
import { isWalkableLink } from '../../src/compiler/world/walkability';
import {
  buildWorldChunkArtifact,
  buildWorldGltfBundle,
} from '../../src/export/targets/gltf/world/worldGltf';
import { renderWorldTopMapPng } from '../../src/export/targets/gltf/world/worldQa';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { DEFAULT_ASHFOX_SETTINGS, validateSettingsLayer } from '../../src/settings';
import { findWorldPath } from '../support/navpath';
import { testModelWorkspace } from '../support/propbundle';
import { testTreePackage } from '../support/trees';
import {
  VILLAGE_TREE_IMPORTS,
  compileTerrain,
  compileTestWorld,
  testWorldTrees,
} from '../support/world';
import { compileWithStdLook } from '../support/look';

const sha256 = (bytes: Uint8Array): string =>
  crypto.createHash('sha256').update(bytes).digest('hex');

const failsCode = (code: string) => (err: unknown) =>
  err instanceof WorldInputError && err.detail.code === code;

// A road between 16 m terrain samples still occupies the space between its stored points.
{
  const gridSize = 9;
  const cells = gridSize ** 2;
  const env: VillageTerrainEnv = {
    chunkSize: 32,
    gridSize,
    size: 128,
    cellSize: 16,
    seaLevel: 0,
    heights: new Float32Array(cells),
    baseHeights: new Float32Array(cells),
    riverMask: new Float32Array(cells),
    waterLevel: new Float32Array(cells),
    lockedPads: new Uint8Array(cells),
    roadMask: new Float32Array(cells),
    roadSurface: new Uint8Array(cells),
  };
  const street = makeStreetEdge(
    env,
    'side',
    'west',
    'east',
    'alley',
    3,
    [
      [-16, 0],
      [16, 0],
    ],
    0,
  );
  assert.deepEqual(street.points, [
    [-16, 0],
    [0, 0],
    [16, 0],
  ]);
  for (const x of [-8, 8]) {
    const site = { position: [x, 0, 0], facingDeg: 0, footprint: [1, 1] } as const;
    assert.ok(street.points.every(([px, pz]) => !isPointInPlacement(site, px, pz, 1.65)));
    assert.equal(boxHitsStreet(site, [street]), true, 'reject a site between street samples');
    assert.equal(boxHitsStreet({ ...site, position: [x, 0, 2.1] }, [street]), true);
    assert.equal(boxHitsStreet({ ...site, position: [x, 0, 2.2] }, [street]), false);
  }
  const diagonal = makeStreetEdge(
    env,
    'diagonal',
    'west',
    'east',
    'alley',
    3,
    [
      [0, 0],
      [11, 11],
    ],
    0,
  );
  const rotatedSite = { position: [8, 0, 2], facingDeg: 90, footprint: [1, 2] } as const;
  assert.equal(
    boxHitsStreet(rotatedSite, [diagonal]),
    false,
    'keep clear sites inside segment bounds',
  );
  assert.equal(boxHitsStreet({ ...rotatedSite, position: [8, 0, 8] }, [diagonal]), true);
}

// 1. Closed DSL validation & settings defaults.
assert.equal(DEFAULT_ASHFOX_SETTINGS.world.village.prop_density, 1);
assert.deepEqual(validateSettingsLayer({ world: { village: { prop_density: 2 } } }), {
  world: { village: { prop_density: 2 } },
});
assert.throws(() => validateSettingsLayer({ world: { village: { dressing: 'high' } } }));
for (const prop_density of [-0.1, 2.1, 'high'])
  assert.throws(() => validateSettingsLayer({ world: { village: { prop_density } } }));

for (const invalidFields of [
  'plan = spiral; buildings { tavern; }',
  'center = obelisk; buildings { tavern; }',
  'dressing = extreme; buildings { tavern; }',
  'buildings { tavern { at = (0, 0); offset = (2, 0); } }',
]) {
  const source = wrapWorld(`settlement v { at = (0, 0); ${invalidFields} }`, SINGLE_IMPORT);
  assert.throws(
    () => parseWorldSource(source, 'v.ashfox'),
    failsCode('world.syntax'),
    invalidFields,
  );
}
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
for (const [plan, center] of VILLAGE_PLANS) {
  const src = villagePlanSource(plan, center, 128);
  const unit = parseWorldSource(src, `${plan}.ashfox`);
  const prod = compileTestWorld(unit, VILLAGE_SIZES);
  const bundle = buildWorldGltfBundle(prod, { blocks: { tilePx: 16 } });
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
  // External road connects to oakford Gate Portal (which links internally to plaza and entrances).
  const road = prod.roads[0]!;
  const gateHit = oakford.gates?.some(
    (g) =>
      Math.hypot(road.points[0]![0] - g.position[0], road.points[0]![2] - g.position[2]) <= 1.5,
  );
  assert.ok(gateHit, `road must start at an oakford gate portal`);
  const outpost = prod.settlements.find((s) => s.name === 'outpost')!;
  const plazaToOutpost = findWorldPath(
    prod.navGraph,
    oakford.village.plazaCenter,
    outpost.village!.plazaCenter,
  );
  assert.equal(plazaToOutpost.found, true, `${plan}: oakford plaza must reach outpost plaza`);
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
    at = (-26, -24);
    plan = hillside;
    center = hearth;
    buildings {
      tavern as inn;
      blacksmith as forge;
      timber_house as house_a;
      thatch_cottage as house_b;
    }
  }`,
    undefined,
    'rivers = 2; lakes = true;',
  ),
  'slope.ashfox',
);
const compileSlope = (dressing: 'low' | 'high') =>
  compileWithStdLook(slopeUnit, {
    trees: testWorldTrees(slopeUnit),
    structures: new Map(
      Object.entries(VILLAGE_SIZES).map(([k, size]) => [k, { id: k, size: [...size] }]),
    ),
    file: 'slope.ashfox',
    settings: { world: { village: { prop_density: dressing === 'low' ? 0 : 2 } } },
  });
const lowProd = compileSlope('low');
const highProd = compileSlope('high');
const lowVillage = lowProd.settlements[0]!.village!;
const highVillage = highProd.settlements[0]!.village!;
assert.equal(lowVillage.dressing, 'low');
assert.equal(highVillage.dressing, 'high');
assert.ok(highVillage.props.length > lowVillage.props.length, 'high dressing places more props');
assert.ok(
  new Set(highProd.settlements[0]!.placements.map((p) => p.padElevation)).size >= 2,
  'hillside buildings sit on distinct natural contour terrace elevations',
);
assert.ok(
  highVillage.plinths.every((pl) => pl.topY - pl.bottomY >= 0.75),
  'every building plinth anchors >= 0.75m below pad',
);
assert.ok(
  highVillage.props.some((pr) => pr.kind === 'bench'),
  'high dressing grounds benches',
);
assert.ok(
  highProd.heightfield.roadSurface.some((s, i) => s === 3 && highProd.heightfield.roadMask[i]! > 0),
  'village lanes emit gravel curb verge borders',
);

// 4. Deterministic GLB & QA output.
const { size, chunkSize } = highProd.heightfield;
const [plazaX, plazaZ] = highVillage.plazaCenter;
const cx = Math.floor((plazaX + size / 2) / chunkSize);
const cz = Math.floor((plazaZ + size / 2) / chunkSize);
assert.equal(
  sha256(buildWorldChunkArtifact(highProd, cx, cz).glbBytes),
  sha256(buildWorldChunkArtifact(highProd, cx, cz).glbBytes),
  'chunk GLBs with plinths and village dressing are deterministic',
);
assert.ok(renderWorldTopMapPng(highProd, 256).byteLength > 500);

// 5. Village nav graph preserves curved lane bends around buildings so edges never cut across unwalkable ground.
const flatProd = compileTerrain(
  parseWorldSource(
    `ashfox 1
world flat_bend_probe {
  terrain { size = 128u; chunk_size = 64u; seed = 7; sea_level = 0; ocean_floor = -8; hydrology { rivers = 0; lakes = false; } }
  region meadow { landform = continent; at = (0, 0); radius = 90; elevation = 10; climate = temperate; blend = 0; ruggedness = 0; }
}`,
    'flat_bend_probe.ashfox',
  ),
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
      facingDeg: 0 as const,
      padElevation: 10,
      footprint: [14, 12] as const,
      doorThreshold: [0, 4] as const,
    },
    {
      ...flatBase.placements[1]!,
      alias: 'north_forge',
      position: [0, 10, 34] as const,
      facingDeg: 0 as const,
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
const VILLAGE_TREES = testTreePackage();
const fixtureProps = testModelWorkspace([
  'cow',
  'sheep',
  'village_hearth',
  'village_lantern',
  'village_bench',
  'notice_board',
  'stone_planter',
  'town_signpost',
  'crop_greens',
  'village_gate',
  'village_fence',
  'village_hay',
  'village_trough',
  'kerb_stone',
]);
const dirConfig = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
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
    VILLAGE_TREES.package,
    ...fixtureProps.packages,
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'build' },
  exports: [],
  settings: { world: { village: { prop_density: 0 } } },
});
const dirFiles = [
  {
    path: 'assets/worlds/village_dir.ashfox',
    source: `ashfox 1
world village_dir {
  import "../models/livestock/cow.ashfox" as cow;
  import "../models/livestock/sheep.ashfox" as sheep;
${VILLAGE_TREE_IMPORTS}
  terrain { size = 128u; chunk_size = 64u; seed = 21; sea_level = 0; ocean_floor = -16; hydrology { rivers = 1; lakes = true; } }
  region slope_hills { landform = continent; at = (0, 0); radius = 60; elevation = 42; climate = temperate; blend = 12; ruggedness = 0.5; }
  settlement ridge_hamlet {
    at = (-16, -16);
    plan = hillside;
    center = hearth;
  }
}`,
  },
  ...VILLAGE_TREES.files,
  ...fixtureProps.files,
];
const dirLow = compileDirectoryWorkspace(dirConfig, dirFiles, VILLAGE_TREES.libs);
assert.equal(dirLow.ok, true, JSON.stringify(dirLow.ok ? '' : dirLow.diagnostics));
const dirLowProd = dirLow.products.find((p) => p.kind === 'world')!;
assert.equal(dirLowProd.world.settlements[0]!.village!.dressing, 'low');
const dirHigh = compileDirectoryWorkspace(dirConfig, dirFiles, VILLAGE_TREES.libs, {
  world: { village: { prop_density: 2 } },
});
assert.equal(dirHigh.ok, true, JSON.stringify(dirHigh.ok ? '' : dirHigh.diagnostics));
const dirHighProd = dirHigh.products.find((p) => p.kind === 'world')!;
assert.equal(dirHighProd.world.settlements[0]!.village!.dressing, 'high');
assert.ok(
  dirHighProd.world.settlements[0]!.village!.props.length >
    dirLowProd.world.settlements[0]!.village!.props.length,
);
const prepHigh = prepareWorldWorkspaceEntry(dirConfig, dirFiles, VILLAGE_TREES.libs, {
  world: { village: { prop_density: 2 } },
});
assert.equal(prepHigh.ok, true, JSON.stringify(prepHigh.ok ? '' : prepHigh));
assert.equal(prepHigh.world.settlements[0]!.village!.dressing, 'high');
console.log('worldvillage tests ok');
