import assert from 'node:assert/strict';
import { sampleEdgeCadence } from '../../src/compiler/world/edgeCadence';
import {
  CLEARANCE_DECK,
  CLEARANCE_HARD_CORE,
  CLEARANCE_PAVED,
  CLEARANCE_STEP,
  markCorridorClearanceCell,
} from '../../src/compiler/world/corridorClearance';
import {
  createWorldSpatialFieldView,
  validateScatterFieldConstraints,
} from '../../src/compiler/world/spatialFields';
import { parseWorldSource } from '../../src/project/world';
import { CAMPUS_FILES, mountainCampusSource } from '../support/spatialCampus';
import { compileTestWorld } from '../support/world';

// 1. Arc-length cadence: curved multisegment edge, reversed order, half-open joins, inset, invalid inputs.
const curved = [
  [0, 10, 0],
  [5, 10, 0],
  [10, 12, 5],
  [15, 12, 5],
] as const;
const fwd = sampleEdgeCadence(curved, { stepM: 2.5, offsetM: 1.5, insetM: 1, ownerId: 'c' });
const rev = sampleEdgeCadence([...curved].reverse(), {
  stepM: 2.5,
  offsetM: 1.5,
  insetM: 1,
  ownerId: 'c',
});
assert.deepEqual(rev, fwd, 'reversed vertex order keeps identical IDs, arc stations, and poses');
assert.ok(fwd.length > 0 && new Set(fwd.map((s) => s.id)).size === fwd.length, 'no duplicate IDs');
assert.ok(fwd.every((s, i) => i === 0 || Math.abs(s.dist - fwd[i - 1]!.dist - 2.5) < 1e-6));
assert.ok(fwd[0]!.dist >= 1 - 1e-6 && fwd.at(-1)!.dist <= fwd[0]!.totalLen - 1 + 1e-6);
const loop = sampleEdgeCadence(
  [
    [0, 0, 0],
    [10, 0, 0],
    [10, 0, 10],
    [0, 0, 10],
  ],
  { stepM: 10, closed: true, ownerId: 'poly' },
);
assert.equal(loop.length, 4, 'closed boundary uses half-open ownership without repeating seam');
for (const bad of [
  () => sampleEdgeCadence(curved, { stepM: 0 }),
  () => sampleEdgeCadence(curved, { stepM: -2 }),
  () => sampleEdgeCadence(curved, { stepM: 2, insetM: -1 }),
])
  assert.throws(bad);

// 2. Spatial field view: signed corridor & coast distances, island hole, slope, deck vertical separation.
const gs = 33;
const sz = 32;
const heights = new Float32Array(gs * gs).fill(4);
const normals = new Float32Array(gs * gs * 3);
for (let i = 0; i < gs * gs; i++) normals[i * 3 + 1] = 1;
// Create an interior wet hole (lake) at center (0, 0) -> grid (16, 16)
heights[16 * gs + 16] = -1;
const roadMask = new Float32Array(gs * gs);
const core = 16 * gs + 24;
markCorridorClearanceCell(roadMask, core, CLEARANCE_PAVED | CLEARANCE_HARD_CORE, 4, 'road:a');
markCorridorClearanceCell(roadMask, 16 * gs + 10, CLEARANCE_STEP, 4, 'stairs:a');
markCorridorClearanceCell(roadMask, 20 * gs + 16, CLEARANCE_DECK, 11, 'bridge:b');
const fv = createWorldSpatialFieldView({
  heightfield: {
    size: sz,
    gridSize: gs,
    cellSize: 1,
    seaLevel: 0,
    heights,
    normals,
    riverMask: new Float32Array(gs * gs),
    waterLevel: new Float32Array(gs * gs).fill(-10),
    cavePortalMask: new Uint8Array(gs * gs),
    roadMask,
  },
  roads: [
    {
      name: 'a',
      kind: 'road',
      width: 4,
      maxSlopeLimit: 0.3,
      actualMaxSlope: 0,
      surface: 'asphalt',
      points: [
        [8, 4, -8],
        [8, 4, 8],
      ],
    },
  ],
});
assert.ok(fv.corridorDistM(8, 0, 4) < 0 && fv.corridorDistM(14, 0, 4) > 0);
assert.ok(
  fv.coastDistM(0, 0) <= 0 && fv.coastDistM(6, 0) > 0,
  'interior wet hole has signed coast distance',
);
assert.equal(fv.clearanceAt(8, 0, 4).hardProtected, true);
assert.equal(fv.clearanceAt(-6, 0, 4).hardProtected, true, 'stairs CLEARANCE_STEP hard-protected');
assert.equal(fv.clearanceAt(0, 4, 4).hardProtected, false, 'ground under elevated deck stays open');
assert.equal(fv.clearanceAt(0, 4, 11).hasDeckAtLevel, true);

// 3. Project-only S3 constraints across lights, trees, and boulders + hard clearance over avoid=[].
const compile = (scatterBlock: string) =>
  compileTestWorld(
    parseWorldSource(
      mountainCampusSource({ roadExtra: 'contour_bias = 0.4;' }).replace(
        /scatter alpine_pines \{[^}]+\}/,
        scatterBlock,
      ),
      's3_campus.ashfox',
    ),
    CAMPUS_FILES,
  );
const edgeTree = compile(`scatter s_tree {
    asset = scots_pine; biome = any; density = 1; min_spacing = 4;
    along_edge = (8, 8); inset = 4; avoid = [settlements];
  }`);
const edgeLight = compile(`scatter s_light {
    asset = village_lantern; biome = any; density = 1; min_spacing = 4;
    along_edge = (6, 6); inset = 2; avoid = [];
  }`);
const edgeLightFar = compile(`scatter s_light {
    asset = village_lantern; biome = any; density = 1; min_spacing = 4;
    along_edge = (10, 12); inset = 4; avoid = [];
  }`);
const fieldRock = compile(`scatter s_rock {
    asset = natural_boulder; biome = any; density = 0.5; min_spacing = 6; poisson_spacing = 7;
    corridor_band = (3, 18); slope_range = (0, 0.7); elevation_range = (10, 60);
    exclude_mask = [settlement, road]; avoid = [];
  }`);
assert.ok(edgeTree.scatters.length > 0, 'along_edge trees placed');
assert.ok(edgeLight.scatters.length > 0, 'along_edge lights placed');
assert.ok(
  edgeLightFar.scatters.length < edgeLight.scatters.length,
  'larger step/inset reduces edge cadence',
);
assert.ok(fieldRock.scatters.length > 0, 'field-constrained boulders placed');
for (const [label, w] of [
  ['tree', edgeTree],
  ['light', edgeLight],
  ['rock', fieldRock],
] as const) {
  const hf = w.heightfield;
  const pts = w.scatters;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const gx = Math.max(
      0,
      Math.min(hf.gridSize - 1, Math.round((a.position[0] + hf.size * 0.5) / hf.cellSize)),
    );
    const gz = Math.max(
      0,
      Math.min(hf.gridSize - 1, Math.round((a.position[2] + hf.size * 0.5) / hf.cellSize)),
    );
    const idx = gz * hf.gridSize + gx;
    assert.ok(
      !(hf.roadMask[idx]! >= 0.85),
      `${label} scatter must never intrude into paved corridor`,
    );
    for (let j = i + 1; j < pts.length; j++) {
      const b = pts[j]!;
      if (a.scatterName !== b.scatterName) continue;
      const d = Math.hypot(a.position[0] - b.position[0], a.position[2] - b.position[2]);
      const minSep = label === 'rock' ? 7 : 4;
      assert.ok(d >= minSep - 1e-3, `${label} pairwise spacing violated: ${d}`);
    }
  }
}
// Hard clearance wins over along_edge offset=0 directly on the paved road with avoid = [].
assert.equal(
  compile(`scatter on_road {
    asset = village_lantern; biome = any; density = 1; min_spacing = 4;
    along_edge = (0, 6); avoid = [];
  }`).scatters.length,
  0,
  'hard corridor clearance blocks along_edge offset=0 even with avoid = []',
);
// Overfull mask produces bounded empty result; invalid intervals throw explicitly.
assert.equal(
  compile(
    `scatter blocked { asset = natural_boulder; biome = any; density = 1; min_spacing = 4; slope_range = (0, 0); elevation_range = (-20, -10); avoid = []; }`,
  ).scatters.length,
  0,
);
assert.throws(() =>
  validateScatterFieldConstraints({
    name: 'bad',
    asset: 'natural_boulder',
    biomes: ['any'],
    climates: [],
    density: 0.1,
    minSpacing: 4,
    avoid: [],
    hasExplicitAvoid: true,
    scaleRange: [1, 1],
    seedOffset: 0,
    corridorBand: [10, 2],
    span: { start: { offset: 0, line: 1, column: 1 }, end: { offset: 0, line: 1, column: 1 } },
  }),
);
console.log(
  'fieldscatter: cadence, spatial fields, deck separation, clearance, and project overrides passed',
);
