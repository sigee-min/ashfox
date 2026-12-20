import assert from 'node:assert/strict';
import { ROAD_MARKINGS, ROAD_SURFACES } from '../../../library/sdk/spec/roadSurfaces';
import { resolveRoadEdgeCell, selectRoadLane } from '../../src/compiler/world/roadProfile';
import { roadTraits } from '../../src/compiler/world/roadRaster';
import { roadSurfaceAt, surfaceIndexOf } from '../../src/compiler/world/roadSurface';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import { sourceTable } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { parseWorldSource } from '../../src/project/world';
import { prepareDirectoryWorld } from '../support/directoryworld';
import { loadStdLibsCached } from '../support/stdlibs';

const CUSTOM_MOD_PATH = 'assets/module/custom_roads.ashfox';
const CUSTOM_WORLD_PATH = 'assets/worlds/direct_road_demo.ashfox';

const CUSTOM_MOD_SRC = `ashfox 1
module custom_roads {
  export design amber_tex : surface_texture {
    size = 64px; seed = 11; ramp = [#8a5a18, #c88d2c, #f0c05a];
    layers = [{ kernel = fbm; scale = 6; amount = 1; }];
    roughness = { base = 0.8; from_height = 0; };
  }
  export design teal_tex : surface_texture {
    size = 64px; seed = 22; ramp = [#16565c, #248a94, #5ec4cc];
    layers = [{ kernel = fbm; scale = 6; amount = 1; }];
    roughness = { base = 0.72; from_height = 0; };
  }
  export design slate_tex : surface_texture {
    size = 64px; seed = 33; ramp = [#383f4d, #566074, #8792a6];
    layers = [{ kernel = fbm; scale = 6; amount = 1; }];
    roughness = { base = 0.65; from_height = 0; };
  }
  export design amber_lane : surface {
    tiles = [amber_lane]; texture = amber_tex; material = stone; variation = none;
    flags = { wet = true; snow = true; };
  }
  export design teal_lane : surface {
    tiles = [teal_lane]; texture = teal_tex; material = stone; variation = none;
    flags = { wet = true; snow = true; };
  }
  export design slate_edge : surface {
    tiles = [slate_edge]; texture = slate_tex; material = stone; variation = none;
    flags = { wet = true; snow = true; };
  }
  export design AmberDrive : road_profile {
    lanes = [
      { use = walk; width = 1m; surface = slate_edge; },
      { use = drive; width = 4m; surface = amber_lane; },
      { use = walk; width = 1m; surface = slate_edge; }
    ];
    edge = { kind = curb; height = 0.22m; surface = slate_edge; };
    wear = 0.15;
  }
  export design TealDrive : road_profile {
    lanes = [{ use = drive; width = 4m; surface = teal_lane; }];
    edge = { kind = none; height = 0m; };
    wear = 0;
  }
  export design WalkStone : road_profile {
    lanes = [{ use = walk; width = 4m; surface = amber_lane; }];
    edge = { kind = shoulder; height = 0m; surface = slate_edge; };
    wear = 0;
  }
}`;

const makeWorld = (body: string, extraImport = '') => `ashfox 1
world direct_road_demo {
  import "../module/custom_roads.ashfox" as roads;${extraImport}
  terrain { size = 128u; chunk_size = 64u; streaming = true; seed = 7; hydrology { rivers = 0; lakes = false; } }
  region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 12; climate = temperate; blend = 0; }
  ${body}
}`;

const compileProject = (worldSrc: string, includeMod = true) => {
  const files = new Map(
    Array.from(loadStdLibsCached(), ([spec, source]) => {
      const path = virtualLibraryLogicalPath(spec);
      return [path, { path, source }] as const;
    }),
  );
  if (includeMod) files.set(CUSTOM_MOD_PATH, { path: CUSTOM_MOD_PATH, source: CUSTOM_MOD_SRC });
  files.set(CUSTOM_WORLD_PATH, { path: CUSTOM_WORLD_PATH, source: worldSrc });
  return prepareDirectoryWorld(files, CUSTOM_WORLD_PATH, []).world;
};

// 1. Built-in road/marking byte identities unchanged.
const expectedBytes: Record<string, number> = {
  cobble: 0,
  dirt: 1,
  stone: 2,
  gravel: 3,
  sand: 4,
  asphalt: 5,
  concrete: 6,
  clay: 20,
  asphaltLaneDashed: 7,
  asphaltCrosswalk: 8,
  sidewalkPaver: 9,
  curbStone: 10,
  stormDrainGrate: 11,
  manholeCover: 12,
  treeGrate: 13,
  asphaltLaneDashedX: 14,
  asphaltCrosswalkX: 15,
  laneSolid: 16,
  stopBar: 17,
  medianCurb: 18,
  medianPlanted: 19,
};
for (const [name, decl] of Object.entries({ ...ROAD_SURFACES, ...ROAD_MARKINGS })) {
  assert.equal(decl.id, expectedBytes[name], `byte id drift on ${name}`);
  assert.equal(roadSurfaceAt(decl.id).name, name);
}
for (const name of Object.keys(ROAD_SURFACES) as (keyof typeof ROAD_SURFACES)[]) {
  assert.equal(surfaceIndexOf(name), ROAD_SURFACES[name].id);
}

// 2. Full runnable project-only example: chunk boundary, junction, same-class custom profiles, LOD.
const demoWorld = compileProject(
  makeWorld(`
    road amber { from = (-32, 0); to = (32, 0); max_slope = 0.25; surface = roads.AmberDrive; }
    road teal { from = (0, -28); to = (0, 28); max_slope = 0.25; surface = roads.TealDrive; }
    road walker { from = (-32, 24); to = (32, 24); max_slope = 0.25; surface = roads.WalkStone; }
    route trail_ok { from = (-32, -24); to = (32, -24); kind = trail; }
  `),
);
const amber = demoWorld.roads.find((r) => r.name === 'amber')!;
const teal = demoWorld.roads.find((r) => r.name === 'teal')!;
const walker = demoWorld.roads.find((r) => r.name === 'walker')!;
const trail = demoWorld.roads.find((r) => r.name === 'trail_ok')!;
assert.equal(amber.width, 6);
assert.equal(amber.surface, 'asphalt');
assert.equal(amber.profile?.wear, 0.15);
assert.equal(amber.profile?.edge.height, 0.22);
assert.equal(teal.width, 4);
assert.equal(teal.surface, amber.surface); // same geometric class, different material
assert.equal(walker.surface, 'stone');
assert.equal(trail.surface, 'dirt');
assert.equal(trail.width, 3.5);
assert.equal(trail.profile, undefined);

const hf = demoWorld.heightfield;
const roadTileValues = Object.values(hf.roadTiles ?? {});
assert.ok(roadTileValues.some((t) => t.tile === 'amber_lane'));
assert.ok(roadTileValues.some((t) => t.tile === 'teal_lane'));
assert.ok(roadTileValues.some((t) => t.tile === 'slate_edge' && t.verge === 'curb'));
assert.ok(roadTileValues.some((t) => t.tile === 'slate_edge' && t.verge === 'none'));
assert.ok(Object.values(demoWorld.curbProfile.cells).includes(0.22));
const cellAt = (wx: number, wz: number) =>
  hf.roadTiles?.[
    Math.round((wz + hf.size * 0.5) / hf.cellSize) * hf.gridSize +
      Math.round((wx + hf.size * 0.5) / hf.cellSize)
  ];
assert.equal(cellAt(-20, 0)?.tile, 'amber_lane');
assert.equal(cellAt(20, 0)?.tile, 'amber_lane');
assert.equal(cellAt(0, -18)?.tile, 'teal_lane');
assert.equal(cellAt(0, 18)?.tile, 'teal_lane');
assert.ok(['amber_lane', 'teal_lane'].includes(cellAt(0, 0)?.tile ?? ''));

// Verify actual tile indices across x=0 chunk boundary at LOD0 and LOD1.
const tbl = sourceTable(demoWorld);
const amberIdx = tbl.index('amber_lane');
const slateIdx = tbl.index('slate_edge');
const tealIdx = tbl.index('teal_lane');
assert.equal(new Set([amberIdx, slateIdx, tealIdx]).size, 3);
for (const [step, n] of [
  [1, 64],
  [2, 32],
] as const) {
  for (const originX of [-64, 0]) {
    const scratch = ensureChunkColumnScratch(null, n * n);
    fillChunkColumnScratch(demoWorld, originX, -32, step, n, scratch);
    assert.ok(
      scratch.tiles.includes(amberIdx),
      `missing amber_lane at originX=${originX} step=${step}`,
    );
    assert.ok(
      scratch.tiles.includes(tealIdx),
      `missing teal_lane at originX=${originX} step=${step}`,
    );
  }
}

// 3. Direct vs settlement helper equivalence on lane & edge selection.
assert.equal(selectRoadLane(amber.profile!, -2.5, 6).surface, 'slate_edge');
assert.equal(selectRoadLane(amber.profile!, 0, 6).surface, 'amber_lane');
assert.equal(selectRoadLane(amber.profile!, 2.5, 6).surface, 'slate_edge');
assert.equal(resolveRoadEdgeCell(amber.profile!.edge, 6.2, 64)?.verge, 'drain');
assert.equal(resolveRoadEdgeCell(amber.profile!.edge, 1, 64)?.tile, 'slate_edge');
assert.equal(resolveRoadEdgeCell(teal.profile!.edge, 1, 64), null);

// 4. Bare built-ins, omitted default, and no cross-world leakage.
const builtinWorld = compileProject(
  `ashfox 1
world builtin_only {
  terrain { size = 128u; chunk_size = 64u; seed = 7; hydrology { rivers = 0; lakes = false; } }
  region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 12; climate = temperate; blend = 0; }
  road dflt { from = (-20, 0); to = (20, 0); }
  road dirt_rd { from = (-20, 16); to = (20, 16); surface = dirt; }
}`,
  false,
);
assert.equal(builtinWorld.roads.find((r) => r.name === 'dflt')!.surface, 'cobble');
assert.equal(builtinWorld.roads.find((r) => r.name === 'dflt')!.width, 5);
assert.equal(Object.keys(builtinWorld.heightfield.roadTiles ?? {}).length, 0);
assert.ok(!builtinWorld.surfaces.some((s) => s.id === 'amber_lane' || s.id === 'teal_lane'));

// 5. Table-driven error rejections (parse + resolve + width + route).
const badCases: readonly (readonly [string, string, RegExp])[] = [
  [
    'missing alias',
    'road ok { from = (-10, 10); to = (10, 10); surface = roads.AmberDrive; } road r { from = (-10, 0); to = (10, 0); surface = ghost.AmberDrive; }',
    /Unknown road_profile/i,
  ],
  [
    'missing id',
    'road r { from = (-10, 0); to = (10, 0); surface = roads.Missing; }',
    /Unknown road_profile/i,
  ],
  [
    'wrong kind',
    'road r { from = (-10, 0); to = (10, 0); surface = roads.amber_lane; }',
    /Unknown road_profile/i,
  ],
  [
    'triple path',
    'road r { from = (-10, 0); to = (10, 0); surface = roads.a.b; }',
    /qualified road_profile/i,
  ],
  [
    'unqualified custom',
    'road r { from = (-10, 0); to = (10, 0); surface = AmberDrive; }',
    /road surface/i,
  ],
  [
    'quoted ref',
    'road r { from = (-10, 0); to = (10, 0); surface = "roads.AmberDrive"; }',
    /road surface/i,
  ],
  [
    'conflicting width',
    'road r { from = (-10, 0); to = (10, 0); width = 9; surface = roads.AmberDrive; }',
    /width matching roads\.AmberDrive \(6m\)/i,
  ],
  [
    'route profile',
    'route r { from = (-10, 0); to = (10, 0); surface = roads.AmberDrive; }',
    /road surface/i,
  ],
];
for (const [label, decl, pattern] of badCases) {
  assert.throws(() => compileProject(makeWorld(decl)), pattern, label);
}

// 6. Unresolved reference rejected before rasterization.
const unresolvedUnit = parseWorldSource(
  makeWorld('road r { from = (-10, 0); to = (10, 0); surface = roads.AmberDrive; }'),
  CUSTOM_WORLD_PATH,
);
assert.throws(
  () => roadTraits({ item: unresolvedUnit.roads[0]!, theme: undefined }),
  /Unresolved road_profile reference/,
);
