import { testBridgeProfiles, testThemes } from '../support/look';
import { sealAndMeasureRoads } from '../../src/compiler/world/village/groundworks';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import type { WorldCompiledCave } from '../../src/compiler/world/contract';
const slopedTunnel = (xs: readonly number[]): WorldCompiledCave => ({
  name: 'cut',
  profile: 'bored_tunnel',
  section: testBridgeProfiles.cave('test.ashfox', 'bored_tunnel').value,
  lighting: 'none',
  connectRoads: true,
  entrance: [-8, 10, -10],
  exit: [8, 10, -10],
  direction: [1, 0],
  radius: 3,
  height: 4,
  portals: [],
  chambers: [],
  openings: [],
  walkableCells: 0,
  segments: [-8, ...xs, 8].map((x) => ({
    center: [x, 10, -10],
    radius: 3,
    height: 4,
    floorY: 10 + x / 2,
    ceilingY: 14 + x / 2,
    profile: 'bored_tunnel',
  })),
});
import { detectRoadCrossings } from '../../src/compiler/world/roads';
import {
  isTerrainWalkable,
  isPointInOpenWater,
  navSurfaceY,
} from '../../src/compiler/world/walkability';
import { loadTestStampCatalog } from '../support/trees';
import { attachBridgeKits } from '../../src/compiler/world/bridges';
import { indexBridgeDecks, isPointOnBridgeDeck } from '../../src/compiler/world/roadCore';
import {
  measureRoadTerrainSlope,
  sampleGridBilinear,
  sampleVoxelColumnElevation,
} from '../../src/compiler/world/terrain';
import type { WorldCompiledBridge } from '../../src/compiler/world/contract';
import {
  WORLD_BRIDGE_MAX_DIMENSION,
  WORLD_BRIDGE_MAX_STAMPS,
} from '../../src/project/world/limits';
import assert from 'node:assert/strict';
import type { VillageTerrainEnv } from '../../src/compiler/world/village/contract';
import { solveStreetGraph } from '../../src/compiler/world/village/streets';
import { chunkLodBlockSizes } from '../../src/export/targets/gltf/world/worldBorder';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { decodePrimitive, parseGlb } from './blockglb';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { WORLD_SETTLEMENT_TIERS, type WorldSettlementTier } from '../../src/project/world/contract';
import {
  WORLD_SETTLEMENT_TIER_DEFAULT_RADIUS,
  WORLD_TERRAIN_SIZE_MAX,
  worldHorizonOuterHalf,
  worldHorizonStep,
} from '../../src/project/world/limits';
import { compileWithStdLook } from '../support/look';

// World budgets are owned by project/world/limits.ts: a source beyond them fails at parse
// time with a world.syntax diagnostic naming the field, instead of exhausting the build worker.
const world = (terrain: string, extra = ''): string =>
  `ashfox 1\nworld probe {\n  outputs = [glb];\n  terrain {\n${terrain}\n  }\n${extra}\n}\n`;

const rejects = (source: string, expected: RegExp): void => {
  assert.throws(
    () => parseWorldSource(source, 'probe.ashfox'),
    (error: unknown) =>
      error instanceof WorldInputError &&
      error.detail.code === 'world.syntax' &&
      expected.test(error.detail.expected),
    expected.source,
  );
};

assert.equal(WORLD_TERRAIN_SIZE_MAX, 2048);
// 4096u was accepted before and its 256x256-column horizon exhausted the 512 MB worker.
rejects(world('size = 4096u; chunk_size = 256u;'), /terrain size in \[64, 2048\]/);
parseWorldSource(world('size = 2048u; chunk_size = 256u;'), 'probe.ashfox');
// Heightfield and LOD0 column budgets.
rejects(world('size = 1024u; chunk_size = 64u; chunk_quads = 128;'), /at most 1025 samples/);
rejects(world('size = 2048u; chunk_size = 64u;'), /at most 1024 columns per axis/);
parseWorldSource(world('size = 1024u; chunk_size = 64u;'), 'probe.ashfox');

// Every authored height shares one closed range.
const region = (elevation: string): string =>
  `region peak { landform = ridged_spire; at = (0, 0); radius = 80; elevation = ${elevation}; }`;
rejects(world('size = 256u;', region('5000')), /region elevation in \[-512, 512\]/);
rejects(world('size = 256u; sea_level = 9000;'), /sea_level in \[-512, 512\]/);
rejects(world('size = 256u; ocean_floor = -9000;'), /ocean_floor in \[-512, 512\]/);
rejects(
  world('size = 256u;', 'settlement hold { at = (0, 0); flatten { elevation = 800; } }'),
  /settlement elevation in \[-512, 512\]/,
);
rejects(
  world('size = 256u;', 'landmark spire { kind = monolith; at = (0, 0); elevation = 600; }'),
  /landmark elevation in \[-512, 512\]/,
);

// The horizon downsamples with `layerM = step`, so tall worlds cut risers at the horizon step
// rather than per 1 m block layer and geometry stays bounded by column count.
const tall = compileWithStdLook(
  parseWorldSource(world('size = 256u;', region('512')), 'tall.ashfox'),
);
const step = worldHorizonStep(tall.heightfield.size);
const cols = tall.heightfield.size / step;
const half = -tall.heightfield.size * 0.5;
const horizon = buildVoxelRegionMesh(tall, half, half, tall.heightfield.size, step, {
  downsample: {
    mode: 'min',
    layerM: tall.heightfield.size / cols,
    baseStepM: chunkLodBlockSizes(tall.heightfield)[0]!,
  },
});
const fullDetail = buildVoxelRegionMesh(tall, half, half, tall.heightfield.size, step);
const quads = (mesh: typeof horizon): number => mesh.terrain.indices.length / 6;
// One top quad plus at most eight horizon-step riser quads in four directions per column.
assert.ok(quads(horizon) <= cols * cols * 9, `horizon quads ${quads(horizon)} exceed column bound`);
assert.ok(
  quads(horizon) <= quads(fullDetail),
  'downsampled horizon must not exceed un-downsampled risers',
);

// Outer horizon perimeter rings extend to >= 2,000 m while staying chunk-aligned and <= 2 draws.
assert.equal(worldHorizonOuterHalf(256, 64), 2048);
assert.equal(worldHorizonOuterHalf(384, 64), 2048);
const horizonGlb = buildWorldHorizonGlb(tall);
const tallParsed = parseGlb(horizonGlb);
const tallNode = tallParsed.doc.nodes.find((n) => n.mesh === 0)!;
const tallMesh = decodePrimitive(tallParsed.doc, tallParsed.bin, tallNode, 0);
assert.ok(
  tallParsed.doc.meshes.length <= 2,
  `horizon meshes ${tallParsed.doc.meshes.length} exceed 2 draw calls`,
);
let [minX, maxX, minZ, maxZ] = [Infinity, -Infinity, Infinity, -Infinity];
for (let i = 0; i < tallMesh.positions.length; i += 3) {
  minX = Math.min(minX, tallMesh.positions[i]!);
  maxX = Math.max(maxX, tallMesh.positions[i]!);
  minZ = Math.min(minZ, tallMesh.positions[i + 2]!);
  maxZ = Math.max(maxZ, tallMesh.positions[i + 2]!);
}
assert.ok(minX <= -2000 && maxX >= 2000, 'outer horizon X < 2km');
assert.ok(minZ <= -2000 && maxZ >= 2000, 'outer horizon Z < 2km');

// Outer horizon ring boundaries (16->32m and 32->64m) stitch every vertical step without holes.
const alpine = compileWithStdLook(
  parseWorldSource(world('size = 384u; chunk_size = 64u;', region('210')), 'alpine.ashfox'),
);
const alpineGlb = buildWorldHorizonGlb(alpine);
const alpineParsed = parseGlb(alpineGlb);
const alpineNode = alpineParsed.doc.nodes.find((n) => n.mesh === 0)!;
const alpineMesh = decodePrimitive(alpineParsed.doc, alpineParsed.bin, alpineNode, 0);
const hPos = alpineMesh.positions;
const hIdx = alpineMesh.indices;
const topCols: { x0: number; x1: number; z0: number; z1: number; y: number }[] = [];
const wallsAtX: { x: number; z0: number; z1: number; y0: number; y1: number }[] = [];
for (let i = 0; i < hIdx.length; i += 3) {
  const a = hIdx[i]! * 3;
  const b = hIdx[i + 1]! * 3;
  const c = hIdx[i + 2]! * 3;
  const tMinX = Math.min(hPos[a]!, hPos[b]!, hPos[c]!);
  const tMaxX = Math.max(hPos[a]!, hPos[b]!, hPos[c]!);
  const tMinY = Math.min(hPos[a + 1]!, hPos[b + 1]!, hPos[c + 1]!);
  const tMaxY = Math.max(hPos[a + 1]!, hPos[b + 1]!, hPos[c + 1]!);
  const tMinZ = Math.min(hPos[a + 2]!, hPos[b + 2]!, hPos[c + 2]!);
  const tMaxZ = Math.max(hPos[a + 2]!, hPos[b + 2]!, hPos[c + 2]!);
  if (Math.abs(tMaxY - tMinY) < 1e-2 && tMaxX - tMinX >= 15) {
    topCols.push({ x0: tMinX, x1: tMaxX, z0: tMinZ, z1: tMaxZ, y: tMinY });
  } else if (Math.abs(tMaxX - tMinX) < 1e-2 && tMaxY - tMinY > 1e-2 && tMaxZ - tMinZ >= 15) {
    wallsAtX.push({ x: tMinX, z0: tMinZ, z1: tMaxZ, y0: tMinY, y1: tMaxY });
  }
}
for (const seamX of [256, 320]) {
  const left = topCols.filter((c) => Math.abs(c.x1 - seamX) < 0.15 && c.z0 >= -193 && c.z1 <= 193);
  const right = topCols.filter((c) => Math.abs(c.x0 - seamX) < 0.15 && c.z0 >= -193 && c.z1 <= 193);
  const seamWalls = wallsAtX.filter((w) => Math.abs(w.x - seamX) < 0.15);
  assert.ok(left.length > 0 && right.length > 0, `expected columns flanking seam x=${seamX}`);
  for (const lc of left) {
    const rc = right.find((r) => r.z0 <= lc.z0 + 0.15 && r.z1 >= lc.z1 - 0.15)!;
    assert.ok(rc, `missing coarse neighbor across seam x=${seamX}`);
    if (Math.abs(lc.y - rc.y) > 0.15) {
      const yLo = Math.min(lc.y, rc.y);
      const yHi = Math.max(lc.y, rc.y);
      const sealed = seamWalls.some(
        (w) =>
          w.z0 <= lc.z0 + 0.15 && w.z1 >= lc.z1 - 0.15 && w.y0 <= yLo + 0.15 && w.y1 >= yHi - 0.15,
      );
      assert.ok(sealed, `gap at seam x=${seamX} z=[${lc.z0},${lc.z1}] y=[${yLo},${yHi}]`);
    }
  }
}
// Settlement tier default radii have one canonical authority in project/world/limits.ts,
// shared by parseLayout (when `radius` is omitted) and village/streetGraph (expanded reach cap).
const EXPECTED_TIER_RADII: Readonly<Record<WorldSettlementTier, number>> = {
  hamlet: 28,
  village: 38,
  town: 54,
  walled_city: 72,
  metropolis: 92,
};
assert.deepEqual(
  Object.keys(WORLD_SETTLEMENT_TIER_DEFAULT_RADIUS).sort(),
  [...WORLD_SETTLEMENT_TIERS].sort(),
);
const flatEnv = (size: number): VillageTerrainEnv => {
  const gridSize = 65;
  const cells = gridSize * gridSize;
  const heights = new Float32Array(cells).fill(20);
  return {
    chunkSize: 32,
    heights,
    baseHeights: new Float32Array(heights),
    riverMask: new Float32Array(cells),
    waterLevel: new Float32Array(cells).fill(-100),
    lockedPads: new Uint8Array(cells),
    roadMask: new Float32Array(cells),
    roadSurface: new Uint8Array(cells),
    gridSize,
    size,
    cellSize: size / (gridSize - 1),
    seaLevel: 0,
  };
};
const probeEnv = flatEnv(512);
const solvePerimeterRadius = (extra: string, tier: WorldSettlementTier): number => {
  const unit = parseWorldSource(
    world('size = 512u; chunk_size = 64u;', `settlement probe { at = (0, 0); ${extra} }`),
    'tier.ashfox',
  );
  const spec = unit.settlements[0]!;
  const { graph } = solveStreetGraph(
    unit,
    spec,
    probeEnv,
    tier,
    testThemes.medieval_town,
    [0, 0],
    8,
    [],
    [],
    20,
    () => 20,
    [],
  );
  return graph.perimeter[1]![0];
};
for (const tier of WORLD_SETTLEMENT_TIERS) {
  const expected = EXPECTED_TIER_RADII[tier];
  assert.equal(WORLD_SETTLEMENT_TIER_DEFAULT_RADIUS[tier], expected);
  assert.equal('defaultRadius' in testThemes.medieval_town.scale[tier], false);
  const parsed = parseWorldSource(
    world('size = 512u; chunk_size = 64u;', `settlement probe { at = (0, 0); tier = ${tier}; }`),
    'tier.ashfox',
  );
  assert.equal(parsed.settlements[0]!.radius, expected, `parser default radius for ${tier}`);
  assert.equal(
    solvePerimeterRadius(`radius = 120; tier = ${tier};`, tier),
    expected,
    `street graph reach cap for ${tier}`,
  );
}
assert.equal(
  parseWorldSource(
    world(
      'size = 512u; chunk_size = 64u;',
      'settlement probe { at = (0, 0); plan = main_street; }',
    ),
    'tier.ashfox',
  ).settlements[0]!.radius,
  WORLD_SETTLEMENT_TIER_DEFAULT_RADIUS.hamlet,
  'village without explicit tier defaults to hamlet radius',
);
assert.equal(
  parseWorldSource(
    world('size = 512u; chunk_size = 64u;', 'settlement probe { at = (0, 0); }'),
    'tier.ashfox',
  ).settlements[0]!.radius,
  48,
  'non-village settlement without radius defaults to 48',
);
assert.equal(
  solvePerimeterRadius('radius = 40; tier = metropolis;', 'metropolis'),
  40,
  'smaller explicit radius is preserved below tier cap',
);
assert.equal(
  solvePerimeterRadius('radius = 12; tier = hamlet;', 'hamlet'),
  16,
  'expanded settlement radius respects plazaRadius + 8 lower bound',
);
assert.equal(
  solvePerimeterRadius('radius = 60; tier = hamlet; infill = false;', 'hamlet'),
  60,
  'non-expanded settlement is not capped by tier default radius',
);
console.log('world limits: size/grid/column/height budgets and per-run horizon risers ok');

const deck: WorldCompiledBridge = {
  name: 'crossing',
  roadName: 'lane',
  position: [0, 0, 0],
  deckEnds: [0, 0],
  direction: [1, 0],
  span: 12,
  width: 4,
  profile: testBridgeProfiles.authored('test.ashfox', 'ford'),
};
for (const field of ['width', 'span']) {
  rejects(
    world(
      'size = 128u;',
      `bridge span_a {on = lane; at = (0,0); ${field} = ${WORLD_BRIDGE_MAX_DIMENSION + 1};}`,
    ),
    new RegExp('bridge ' + field),
  );
}
const flat = { ...tall.heightfield, heights: new Float32Array(tall.heightfield.heights.length) };
const boundary = { ...deck, span: 254, width: WORLD_BRIDGE_MAX_STAMPS / 256 };
const checkBudget = (bridges: readonly WorldCompiledBridge[]) =>
  attachBridgeKits(
    bridges,
    tall.stampKits,
    flat,
    () => {
      throw new Error('kit requested');
    },
    (_name, expected) => {
      throw new Error(expected);
    },
  );
assert.throws(() => checkBudget([boundary]), /kit requested/);
for (const oversized of [
  [{ ...deck, width: 1_000_000 }],
  [{ ...deck, widthBlocks: 1_000_000 }],
  [{ ...deck, span: WORLD_BRIDGE_MAX_DIMENSION + 2 }],
  [{ ...boundary, width: boundary.width + 1 }],
  [{ ...boundary, deckY: 3 }],
  [deck, boundary],
  [{ ...deck, deckY: Infinity }],
])
  assert.throws(() => checkBudget(oversized), /bridge (coordinates|kit stamps)/);

const decks: WorldCompiledBridge[] = [
  deck,
  { ...deck, direction: [0, -1] },
  { ...deck, position: [22, 0, 0] },
];
const exhaustive = (x: number, z: number) => decks.find((b) => isPointOnBridgeDeck(b, x, z));
const lookup = indexBridgeDecks(decks);
const points = Array.from({ length: 65 }, (_, i) => [i - 32, 0, 0] as const);
for (const [x, , z] of points) assert.equal(lookup(x, z), exhaustive(x, z));
for (const z of [-6, -2, 0, 2, 6, 6.001]) assert.equal(lookup(0, z), exhaustive(0, z));
const slope = (at: typeof lookup) =>
  measureRoadTerrainSlope(
    points,
    0.2,
    tall.heightfield.heights,
    flat.heights,
    flat.gridSize,
    flat.size,
    (x, z) => Boolean(at(x, z)),
  );
assert.equal(
  slope(lookup),
  slope((x: number, z: number) => exhaustive(x, z)),
);
let checks = 0;
const remote = Array.from({ length: 128 }, (_, i) => ({
  ...deck,
  position: [100 + i * 32, 0, 0] as const,
  get direction() {
    checks++;
    return deck.direction;
  },
}));
const distant = indexBridgeDecks(remote);
checks = 0;
for (const [x, , z] of points) assert.equal(distant(x, z), undefined);
assert.equal(checks, 0);

const water = {
  ...flat,
  seaLevel: 1,
  lakes: [],
  rivers: [],
  riverMask: new Float32Array(flat.heights.length),
};
const wetRoad = {
  kind: 'road',
  name: 'lane',
  width: 4,
  surface: 'stone',
  maxSlopeLimit: 0.2,
  actualMaxSlope: 0,
  points,
} as const;
const walk = { heightfield: water, bridges: remote, settlements: [] };
for (const [x, , z] of points) {
  assert.equal(isTerrainWalkable(walk, x, z), false);
  assert.equal(isPointInOpenWater(walk, x, z), true);
  navSurfaceY(walk, x, z);
}
assert.equal(detectRoadCrossings([wetRoad], remote, water)[0]?.bridged, false);
assert.equal(checks, 0);
const shared = [{ ...deck, position: [0, 5, 0] as const }, ...decks];
assert.equal(navSurfaceY({ ...walk, bridges: shared }, 0, 0), 5);
const bank = {
  ...wetRoad,
  points: [
    [-6, 0, 2],
    [6, 0, 2],
  ] as const,
};
assert.equal(detectRoadCrossings([bank], shared, water)[0]?.bridged, true);
assert.equal(
  detectRoadCrossings([{ ...bank, points: [...bank.points, [6.01, 0, 2]] }], shared, water)[0]
    ?.bridged,
  false,
);

const snapshotProbe = (populated: boolean) => {
  const unit = parseWorldSource(
    world(
      'size = 64u; chunk_size = 64u;',
      populated
        ? `
settlement town { at = (0,0); radius = 14; flatten { elevation = 30; } buildings { hall as lodge; } }`
        : '',
    ).replace(
      'outputs =',
      populated ? 'import "../structures/hall.ashfox" as hall; outputs =' : 'outputs =',
    ),
    'probe.ashfox',
  );
  const original = Float32Array.from;
  const copies: { source: Float32Array; copy: Float32Array }[] = [];
  Float32Array.from = new Proxy(original, {
    apply(target, self, args) {
      const copy = Reflect.apply(target, self, args);
      if (args[0] instanceof Float32Array) copies.push({ source: args[0], copy });
      return copy;
    },
  });
  try {
    const result = compileWithStdLook(unit, {
      file: 'probe.ashfox',
      trees: loadTestStampCatalog().trees,
      naturalProps: loadTestStampCatalog().naturalProps,
      structures: new Map([['hall', { id: 'hall', size: [4, 4, 4] }]]),
    });
    // Only populated layouts need a pre-flattening snapshot.
    assert.equal(
      copies.filter(({ source }) => source === result.heightfield.heights).length,
      populated ? 1 : 0,
    );
    const foundations = result.z3Civil!.foundations;
    if (!populated) assert.equal(foundations.length, 0);
    else {
      assert.ok(foundations.length > 0);
      const { heights, gridSize, size, chunkSize } = result.heightfield;
      const before = copies.find(({ source }) => source === heights)!.copy;
      assert.notDeepEqual(before, heights);
      for (const { x, z, minY, maxY } of foundations) {
        const raw = Math.round(sampleGridBilinear(before, gridSize, size, x + 0.5, z + 0.5));
        const current = sampleVoxelColumnElevation(heights, gridSize, size, chunkSize, x, z);
        assert.equal(minY, Math.min(maxY, raw, current));
      }
    }
  } finally {
    Float32Array.from = original;
  }
};
snapshotProbe(false);
snapshotProbe(true);

// A dry endpoint changes during sealing. A ferry stays ungraded and a tunnel uses its floor.
{
  const env = flatEnv(64);
  const xs = Array.from({ length: 13 }, (_, i) => i - 6);
  const line = (z: number) => xs.map((x) => [x, 20, z] as const);
  for (const z of [0, 10, -10]) for (const dz of [0, 1]) env.heights[(32 + z + dz) * 65 + 26] = 36;
  const road = { ...wetRoad, surface: 'cobble', points: line(0) } as const;
  const ferry = {
    ...road,
    kind: 'route',
    routeKind: 'ferry',
    name: 'boat',
    points: line(10),
  } as const;
  const tunnel = { ...road, name: 'tunnel', points: line(-10) };
  const slopeAtEnds = () => Math.abs(env.heights[32 * 65 + 26]! - env.heights[32 * 65 + 38]!) / 12;
  const before = slopeAtEnds();
  const roads = sealAndMeasureRoads(
    [],
    { ...env, caves: [slopedTunnel(xs)] },
    [road, ferry, tunnel],
    [],
  );
  assert.ok(slopeAtEnds() < before);
  const expected = [slopeAtEnds(), 0, 0.5];
  assert.deepEqual(
    roads.map((r) => r.actualMaxSlope),
    expected,
  );
  const manifest = JSON.parse(buildWorldManifestJson({ ...tall, roads }, [], false, []));
  assert.deepEqual(
    manifest.roads.map((r: { actualMaxSlope: number }) => r.actualMaxSlope),
    expected,
  );
}
