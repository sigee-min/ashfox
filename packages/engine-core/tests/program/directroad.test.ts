import assert from 'node:assert/strict';
import { ROAD_MARKINGS, ROAD_SURFACES } from '../../../library/sdk/spec/roadSurfaces';
import {
  createRoadProfile,
  indexGradeDecks,
  stampRoadProfileSegment,
} from '../../src/compiler/world/roadGrade';
import { resolveRoadEdgeCell, selectRoadLane } from '../../src/compiler/world/roadProfile';
import { roadTraits } from '../../src/compiler/world/roadRaster';
import { collectRoadSlopeBlocks } from '../../src/compiler/world/roadSlabs';
import {
  resolveRoadColumnTile,
  roadSurfaceAt,
  surfaceIndexOf,
} from '../../src/compiler/world/roadSurface';
import {
  borderSurfaceOf,
  doorSurfaceOf,
  STONE_SURFACE,
  vergeSurfaceOf,
} from '../../src/compiler/world/village/paving';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import { sourceTable } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { parseWorldSource } from '../../src/project/world';
import { prepareDirectoryWorld } from '../support/directoryworld';
import { parseGlb, readAccessor, type GlbDoc } from '../support/glb';
import { loadStdLibsCached } from '../support/stdlibs';

const MOD_PATH = 'assets/module/custom_roads.ashfox';
const WORLD_PATH = 'assets/worlds/direct_road_demo.ashfox';
const surf = (id: string, seed: number, ramp: string, r: number) =>
  `export design ${id}_tex : surface_texture { size = 64px; seed = ${seed}; ramp = [${ramp}]; layers = [{ kernel = fbm; scale = 6; amount = 1; }]; roughness = { base = ${r}; from_height = 0; }; }
  export design ${id} : surface { tiles = [${id}]; texture = ${id}_tex; material = stone; variation = none; flags = { wet = true; snow = true; }; }`;
const MOD_SRC = `ashfox 1
module custom_roads {
  ${surf('amber_lane', 11, '#8a5a18, #c88d2c, #f0c05a', 0.8)}
  ${surf('teal_lane', 22, '#16565c, #248a94, #5ec4cc', 0.72)}
  ${surf('slate_edge', 33, '#383f4d, #566074, #8792a6', 0.65)}
  export design AmberDrive : road_profile { lanes = [{ use = walk; width = 1m; surface = slate_edge; }, { use = drive; width = 4m; surface = amber_lane; }, { use = walk; width = 1m; surface = slate_edge; }]; edge = { kind = curb; height = 0.22m; surface = slate_edge; }; wear = 0.15; }
  export design TealDrive : road_profile { lanes = [{ use = drive; width = 4m; surface = teal_lane; }]; edge = { kind = none; height = 0m; }; wear = 0; }
  export design WalkStone : road_profile { lanes = [{ use = walk; width = 4m; surface = amber_lane; }]; edge = { kind = shoulder; height = 0m; surface = slate_edge; }; wear = 0; }
}`;
const mkWorld = (body: string, id = 'direct_road_demo', withMod = true, hills = '') => `ashfox 1
world ${id} {
  ${withMod ? 'import "../module/custom_roads.ashfox" as roads;' : ''}
  terrain { size = 128u; chunk_size = 64u; streaming = true; seed = 7; hydrology { rivers = 0; lakes = false; } }
  region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 12; climate = temperate; blend = 0; }
  ${hills}
  ${body}
}`;
const stdFiles = Array.from(loadStdLibsCached(), ([s, src]) => {
  const path = virtualLibraryLogicalPath(s);
  return [path, { path, source: src }] as const;
});
const compile = (worldSrc: string, includeMod = true) => {
  const files = new Map(stdFiles);
  if (includeMod) files.set(MOD_PATH, { path: MOD_PATH, source: MOD_SRC });
  files.set(WORLD_PATH, { path: WORLD_PATH, source: worldSrc });
  return prepareDirectoryWorld(files, WORLD_PATH, []).world;
};

// 1. Built-in road/marking byte identities unchanged.
const bytes = Object.fromEntries(
  (
    'cobble:0 dirt:1 stone:2 gravel:3 sand:4 asphalt:5 concrete:6 clay:20 asphaltLaneDashed:7 ' +
    'asphaltCrosswalk:8 sidewalkPaver:9 curbStone:10 stormDrainGrate:11 manholeCover:12 ' +
    'treeGrate:13 asphaltLaneDashedX:14 asphaltCrosswalkX:15 laneSolid:16 stopBar:17 ' +
    'medianCurb:18 medianPlanted:19'
  )
    .split(' ')
    .map((p) => [p.split(':')[0]!, Number(p.split(':')[1])]),
);
for (const [n, d] of Object.entries({ ...ROAD_SURFACES, ...ROAD_MARKINGS })) {
  assert.equal(d.id, bytes[n], n);
  assert.equal(roadSurfaceAt(d.id).name, n);
}
for (const n of Object.keys(ROAD_SURFACES) as (keyof typeof ROAD_SURFACES)[])
  assert.equal(surfaceIndexOf(n), ROAD_SURFACES[n].id);

// 2. Runnable project example: flat + sloped roads, chunk boundary, junction, same-class profiles, LOD.
const HILLS =
  'region east_hill { landform = ridged_spire; at = (28, 0); radius = 16; elevation = 48; climate = temperate; blend = 6; }\n' +
  'region north_hill { landform = ridged_spire; at = (0, -28); radius = 16; elevation = 48; climate = temperate; blend = 6; }';
const demo = compile(
  mkWorld(
    'road amber { from = (-32, 0); to = (28, 0); max_slope = 0.65; surface = roads.AmberDrive; }\n' +
      'road teal { from = (0, -28); to = (0, 28); max_slope = 0.65; surface = roads.TealDrive; }\n' +
      'road walker { from = (-32, 24); to = (32, 24); max_slope = 0.25; surface = roads.WalkStone; }\n' +
      'route trail_ok { from = (-32, -24); to = (32, -24); kind = trail; }',
    'direct_road_demo',
    true,
    HILLS,
  ),
);
const road = (n: string) => demo.roads.find((r) => r.name === n)!;
const [amber, teal, walker, trail] = ['amber', 'teal', 'walker', 'trail_ok'].map(road);
assert.deepEqual(
  [amber!.width, amber!.surface, amber!.profile?.wear, amber!.profile?.edge.height],
  [6, 'asphalt', 0.15, 0.22],
);
assert.deepEqual(
  [teal!.width, teal!.surface, walker!.surface, trail!.surface, trail!.width, trail!.profile],
  [4, 'asphalt', 'stone', 'dirt', 3.5, undefined],
);

const hf = demo.heightfield;
const tileAt = (wx: number, wz: number, f = hf) =>
  f.roadTiles?.[
    Math.round((wz + f.size * 0.5) / f.cellSize) * f.gridSize +
      Math.round((wx + f.size * 0.5) / f.cellSize)
  ]?.tile;
const vals = Object.values(hf.roadTiles ?? {});
assert.ok(vals.some((t) => t.tile === 'slate_edge' && t.verge === 'curb'));
assert.ok(vals.some((t) => t.tile === 'slate_edge' && t.verge === 'none'));
for (const [r, want] of [
  [amber!, 'amber_lane'],
  [teal!, 'teal_lane'],
] as const) {
  for (const f of [0.2, 0.8]) {
    const [wx, , wz] = r.points[Math.floor(r.points.length * f)]!;
    assert.equal(tileAt(wx, wz), want);
  }
}
assert.ok(['amber_lane', 'slate_edge', 'teal_lane'].includes(tileAt(0, 0) ?? ''));
const tbl = sourceTable(demo);
const [aIdx, sIdx, tIdx] = ['amber_lane', 'slate_edge', 'teal_lane'].map((t) => tbl.index(t));
assert.equal(new Set([aIdx, sIdx, tIdx]).size, 3);
for (const [step, n] of [
  [1, 64],
  [2, 32],
] as const) {
  for (const ox of [-64, 0]) {
    const sc = ensureChunkColumnScratch(null, n * n);
    fillChunkColumnScratch(demo, ox, -32, step, n, sc);
    assert.ok(sc.tiles.includes(aIdx!) && sc.tiles.includes(tIdx!), `LOD ${step} x=${ox}`);
  }
}

// 3. Sloped slab/stair tiles, masonry retaining curbs, and decoded GLB slope vertex layers.
const civil = demo.civilBlocks ?? [];
for (const [owner, tile] of [
  ['road:amber', 'amber_lane'],
  ['road:teal', 'teal_lane'],
] as const) {
  const slabs = civil.filter(
    (b) => b.ownerId === owner && b.kind === 'road_slope' && b.shape === 'slab',
  );
  const stairs = civil.filter(
    (b) =>
      b.ownerId === owner && b.kind === 'staircase' && b.shape === 'stair' && b.half !== undefined,
  );
  assert.ok(slabs.length > 0 && stairs.length > 0, owner);
  assert.ok(
    slabs.some((b) => b.tile === tile),
    `${owner} slab`,
  );
  assert.ok(
    stairs.some((b) => b.tile === tile),
    `${owner} stair`,
  );
}
const curbs = civil.filter(
  (b) => b.kind === 'retaining_wall' && (b.ownerId === 'road:amber' || b.ownerId === 'road:teal'),
);
assert.ok(curbs.length > 0 && curbs.every((b) => b.tile === hf.roadBindings.masonry));
for (const [cx, cz, want] of [
  [1, 1, 'amber_lane'],
  [0, 0, 'teal_lane'],
] as const) {
  const art = buildWorldChunkArtifact(demo, cx, cz);
  const { doc, bin } = parseGlb<
    GlbDoc & {
      nodes: { mesh?: number; scale?: number[]; translation?: number[] }[];
      meshes: { primitives: { attributes: Record<string, number> }[] }[];
    }
  >(art.glbBytes);
  const nd = doc.nodes.find((n) => n.mesh === 0)!;
  const { POSITION: pI, TEXCOORD_1: uI } = doc.meshes[0]!.primitives[0]!.attributes;
  const [pos, uv1] = [readAccessor(doc, bin, pI!), readAccessor(doc, bin, uI!)];
  const layers = new Set<string>();
  let curb = false;
  for (let i = 0; i < uv1.length / 2; i += 1) {
    const [y, tile] = [pos[i * 3 + 1]!, art.surfaceIds[Math.round(uv1[i * 2 + 1]! * 255)] ?? ''];
    if (Math.abs(y - Math.round(y)) > 0.1) layers.add(tile);
    const wy = y * (nd.scale?.[1] ?? 1) + (nd.translation?.[1] ?? 0);
    if (tile === 'slate_edge' && Math.abs((((wy % 1) + 1) % 1) - 0.22) < 0.005) curb = true;
  }
  assert.ok(layers.has(want) && curb, `GLB (${cx},${cz}) missing ${want}/0.22m curb`);
}

// 4. Stale-code mismatch control falls back to class-based resolveRoadColumnTile.
const staleTiles = Object.fromEntries(
  Object.entries(hf.roadTiles ?? {}).map(([k, v]) => [k, { ...v, code: v.code ^ 1 }]),
);
const stale: (typeof civil)[number][] = [];
collectRoadSlopeBlocks(
  { ...hf, settlements: [], bridges: [], roads: demo.roads, roadTiles: staleTiles },
  () => new Set(),
  [],
  [],
  stale,
);
const staleSlopes = stale.filter(
  (b) =>
    (b.kind === 'road_slope' || b.kind === 'staircase') &&
    (b.ownerId === 'road:amber' || b.ownerId === 'road:teal'),
);
assert.ok(
  staleSlopes.length > 0 &&
    staleSlopes.every((b) => b.tile !== 'amber_lane' && b.tile !== 'teal_lane'),
);
assert.ok(
  staleSlopes.some(
    (b) => b.tile === resolveRoadColumnTile(hf.roadBindings, 1, ROAD_SURFACES.asphalt.id),
  ),
);

// 5. Settlement helper equivalence, built-in/default slope control, and no cross-world leakage.
assert.deepEqual(
  [-2.5, 0, 2.5].map((x) => selectRoadLane(amber!.profile!, x, 6).surface),
  ['slate_edge', 'amber_lane', 'slate_edge'],
);
assert.deepEqual(
  [
    resolveRoadEdgeCell(amber!.profile!.edge, 6.2, 64)?.verge,
    resolveRoadEdgeCell(amber!.profile!.edge, 6.2, 64, { drainStations: [6.2] })?.verge,
    resolveRoadEdgeCell(amber!.profile!.edge, 1, 64)?.tile,
    resolveRoadEdgeCell(teal!.profile!.edge, 1, 64),
  ],
  ['curb', 'drain', 'slate_edge', null],
);
const builtin = compile(
  mkWorld(
    'road dflt { from = (-20, 0); to = (28, 0); max_slope = 0.65; } road dirt_rd { from = (-20, 16); to = (20, 16); surface = dirt; }',
    'builtin_only',
    false,
    HILLS,
  ),
  false,
);
assert.deepEqual(
  [
    builtin.roads.find((r) => r.name === 'dflt')!.surface,
    builtin.roads.find((r) => r.name === 'dflt')!.width,
  ],
  ['cobble', 5],
);
assert.ok(
  Object.keys(builtin.heightfield.roadTiles ?? {}).length === 0 &&
    !builtin.surfaces.some((s) => s.id === 'amber_lane' || s.id === 'teal_lane'),
);
assert.ok(
  (builtin.civilBlocks ?? []).some(
    (b) =>
      b.ownerId === 'road:dflt' &&
      (b.kind === 'road_slope' || b.kind === 'staircase') &&
      b.tile === builtin.heightfield.roadBindings.cobble,
  ),
);

// 6. Table-driven error rejections + unresolved ref guard.
const rd = (s: string, opts = '', kw = 'road') =>
  `${kw} r { from = (-10, 0); to = (10, 0); ${opts}surface = ${s}; }`;
const badCases: readonly (readonly [string, string, RegExp])[] = [
  [
    'missing alias',
    `road ok { from = (-10, 10); to = (10, 10); surface = roads.AmberDrive; } ${rd('ghost.AmberDrive')}`,
    /Unknown road_profile/i,
  ],
  ['missing id', rd('roads.Missing'), /Unknown road_profile/i],
  ['wrong kind', rd('roads.amber_lane'), /Unknown road_profile/i],
  ['triple path', rd('roads.a.b'), /qualified road_profile/i],
  ['unqualified', rd('AmberDrive'), /road surface/i],
  ['quoted ref', rd('"roads.AmberDrive"'), /road surface/i],
  ['bad width', rd('roads.AmberDrive', 'width = 9; '), /width matching roads\.AmberDrive \(6m\)/i],
  ['route ref', rd('roads.AmberDrive', '', 'route'), /road surface/i],
];
for (const [label, decl, re] of badCases) assert.throws(() => compile(mkWorld(decl)), re, label);
const raw = parseWorldSource(mkWorld(rd('roads.AmberDrive')), WORLD_PATH);
assert.throws(
  () => roadTraits({ item: raw.roads[0]!, theme: undefined }),
  /Unresolved road_profile reference/,
);

// 7. Bend core ownership & switchback spillover preserve winning segment metadata.
const bendN = 33 * 33;
const f32 = (v = 0) => new Float32Array(bendN).fill(v);
const s0 = [-4, 10, 0] as const;
const s1 = [0, 10, 0] as const;
const s2 = [0, 10, -4] as const;
const swA = [
  [-4, 10, -3.5],
  [0, 10, -3.5],
] as const;
const swB = [
  [-4, 14, 4],
  [0, 14, 4],
] as const;
for (const [label, a, b, idA, idB, dflt, sw] of [
  ['bend 0,1', [s0, s1], [s1, s2], 0, 1, false, false],
  ['bend 1,0', [s1, s2], [s0, s1], 1, 0, false, false],
  ['default core', [s0, s1], [s1, s2], 0, 1, true, false],
  ['switchback', swA, swB, 0, 12, false, true],
] as const) {
  const sec = dflt
    ? {
        ...amber!.profile!,
        lanes: amber!.profile!.lanes.map((l) =>
          l.use === 'drive' ? { ...l, surface: hf.roadBindings.asphalt } : l,
        ),
      }
    : amber!.profile!;
  const c = {
    profile: createRoadProfile('modern', 6, 0.5, sec),
    section: sec,
    ...(dflt ? { roadBindings: hf.roadBindings } : {}),
    roadTiles: {} as NonNullable<typeof hf.roadTiles>,
    gradeTerrain: true,
    surfaceIndex: ROAD_SURFACES.asphalt.id,
    seaLevel: 0,
    heights: f32(10),
    baseHeights: f32(10),
    roadMask: f32(),
    roadSurface: new Uint8Array(bendN),
    roadDist: f32(Infinity),
    roadSegIdx: new Int32Array(bendN).fill(-1),
    roadCoreY: f32(),
    riverMask: f32(),
    waterLevel: f32(-1e6),
    lockedPads: new Uint8Array(bendN),
    blocked: () => false,
    generation: 1,
    tags: new Uint32Array(bendN),
    decksAt: indexGradeDecks([]),
    gridSize: 33,
    size: 16,
    cellSize: 0.5,
  };
  const snap = () => [c.roadSegIdx[572], c.roadDist[572], c.roadMask[572], c.roadTiles[572]?.tile];
  stampRoadProfileSegment(a[0], a[1], idA, c);
  const prev = snap();
  stampRoadProfileSegment(b[0], b[1], idB, c);
  assert.deepEqual(snap(), sw ? prev : [0, 0.5, 1, dflt ? undefined : 'amber_lane'], label);
}
const bendHf = compile(
  mkWorld(
    'road b { from = (-28, 0); through = [(0, 0), (0, -24)]; to = (24, -24); surface = roads.AmberDrive; }',
    'bent_road_demo',
  ),
).heightfield;
assert.deepEqual([tileAt(-3, 0, bendHf), tileAt(0, -21, bendHf)], ['amber_lane', 'amber_lane']);

// 8. Canonical cobble edge, reverse-order slope arbitration, and cut/drop-only retaining curbs.
assert.deepEqual([ROAD_SURFACES.cobble.edgeTile, ROAD_SURFACES.stone.edgeTile], ['cobble', 'arch']);
assert.equal(resolveRoadColumnTile(hf.roadBindings, 0.42, ROAD_SURFACES.cobble.id), 'cobble_road');
assert.equal(resolveRoadColumnTile(hf.roadBindings, 0.2, ROAD_SURFACES.cobble.id), null);
const runSlopes = (roads: typeof demo.roads, over = {}) => {
  const out: (typeof civil)[number][] = [];
  collectRoadSlopeBlocks(
    { ...hf, settlements: [], bridges: [], roads, ...over },
    () => new Set(),
    [],
    [],
    out,
  );
  return out;
};
assert.deepEqual(runSlopes([...demo.roads].reverse()), runSlopes(demo.roads));
const fn = 17 * 17;
const fMask = Float32Array.from({ length: fn }, (_, i) => (i % 17 >= 7 && i % 17 <= 9 ? 0.95 : 0));
const fH = Float32Array.from({ length: fn }, (_, i) => 10 + Math.min(2, Math.max(0, (i % 17) - 8)));
const mkR = (name: string) => ({
  name,
  kind: 'road' as const,
  surface: 'cobble' as const,
  width: 3,
  maxSlopeLimit: 1,
  actualMaxSlope: 0.25,
  points: [
    [0, 10, -4],
    [0, 10, 4],
  ] as const,
});
const cOut = runSlopes([mkR('z_lane'), mkR('a_lane')], {
  gridSize: 17,
  size: 16,
  chunkSize: 16,
  heights: fH,
  roadMask: fMask,
  roadSurface: new Uint8Array(fn),
  roadTiles: undefined,
  riverMask: new Float32Array(fn),
  waterLevel: new Float32Array(fn).fill(-100),
  seaLevel: 0,
});
assert.ok(cOut.some((b) => b.kind === 'road_slope' || b.kind === 'staircase'));
assert.ok(
  cOut
    .filter((b) => b.kind === 'road_slope' || b.kind === 'staircase')
    .every((b) => b.ownerId === 'road:a_lane'),
);
assert.ok(
  cOut
    .filter((b) => b.kind === 'retaining_wall')
    .every((b) => fMask[(b.z + 8) * 17 + (b.x + 8)]! < 0.36),
);

// 9. Single road-family authority across borders, verges, and door approaches.
const [cc, dc] = [ROAD_SURFACES.cobble.id, ROAD_SURFACES.dirt.id];
for (const [k, c] of [
  ['cobble', cc],
  ['stone', STONE_SURFACE],
  ['dirt', dc],
] as const) {
  const d = ROAD_SURFACES[k];
  assert.deepEqual(
    [d.curbSurface, d.vergeSurface, borderSurfaceOf(c), vergeSurfaceOf(c)],
    [k, k, c, c],
  );
}
const th = { road: { code: cc }, features: { sidewalks: false } } as never;
const shop = { placement: { building: { policy: { site: { yard: 'shopfront' } } } } } as never;
const yard = { placement: { building: { policy: { site: { yard: 'cottage' } } } } } as never;
assert.deepEqual(
  [doorSurfaceOf({ theme: th }, shop), doorSurfaceOf({ theme: th }, yard)],
  [cc, dc],
);
