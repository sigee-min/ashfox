import { cell } from '../support/blocks';
import { testLayer } from '../support/atlas';

import { packWorldSurfaces } from '../../src/export/targets/gltf/world/surfacePacking';
import { encodeChunkDraft } from '../../src/export/targets/gltf/world/worldChunkGlb';
import { terrainMetrics } from '../support/chunkperffixtures';
import { ARCHIPELAGO_WORLD } from '../support/sealworlds';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { emitTerrainSkirts } from '../../src/export/targets/gltf/world/worldSkirts';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';

import { worldRimBottom } from '../../src/export/targets/gltf/world/worldBorder';
import {
  createTerrainMeshBuffers,
  type TerrainMeshBuffers,
} from '../../src/export/targets/gltf/world/worldBuffer';
import {
  clearVoxelLocal,
  getLayerLocal,
  setVoxelLocal,
} from '../../src/export/targets/gltf/world/worldChunkVolume';
import { getLeafLocal } from '../../src/export/targets/gltf/world/worldLeafVolume';

import { planTreeStamp } from '../../src/compiler/world/treeStamp';
import { stampWorldTrees } from '../../src/export/targets/gltf/world/worldTreeStamp';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import {
  prepareWorldChunk,
  buildWorldGltfBundle,
} from '../../src/export/targets/gltf/world/worldGltf';
import { emitBitboardGreedyMesh } from '../../src/export/targets/gltf/world/worldGreedyMesh';
import {
  collectTerrainSeal,
  collectTerrainSeamGaps,
  formatSeamGapRect,
} from '../../src/export/targets/gltf/world/worldSeal';
import { bakeSkyExposureField } from '../../src/export/targets/gltf/world/worldSkyExposure';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';

const compileFixture = (withCave: boolean) =>
  compileTestWorld(
    parseWorldSource(
      `ashfox 1
world seal_test {
  terrain { size = 64u; chunk_size = 32u; seed = 3; hydrology { rivers = 0; lakes = false; } }
  region ground { landform = continent; at = (0, 0); radius = 32; elevation = 20; climate = temperate; blend = 0; }
  ${withCave ? 'cave grotto { entrance = (-14, 9); path = [(-4, 8), (7, 6)]; radius = 3; profile = karst_cavern; }' : ''}
}`,
      'seal.ashfox',
    ),
  );

const world = compileFixture(true);
const stone = testLayer('arch_stone_brick');
const minY = 0;
const maxY = 40;

const meshFixture = (
  originX: number,
  step: number,
  isSolid: (x: number, y: number, z: number, n: number) => boolean,
  floor = minY,
) => {
  const n = 8 / step;
  const scratch = ensureChunkColumnScratch(null, (n + 2) ** 2);
  const vol = buildChunkVoxelVolume(
    world,
    scratch,
    originX,
    -8,
    n,
    step,
    1,
    { minY: floor, maxY },
    step,
  );
  for (let z = -1; z <= n; z += 1) {
    for (let x = -1; x <= n; x += 1) {
      for (let y = 0; y < vol.height; y += 1) {
        clearVoxelLocal(vol, x, y, z);
        if (isSolid(x, floor + y * step, z, n)) setVoxelLocal(vol, x, y, z, stone);
      }
    }
  }
  const mesh = createTerrainMeshBuffers();
  const field = bakeSkyExposureField(vol, world);
  emitBitboardGreedyMesh(vol, world, mesh, 8, true, field);
  const seal = collectTerrainSeal(vol, mesh, true, world, scratch);
  assert.ok(seal);
  assert.equal(seal.invalidMesh, false);
  assert.equal(seal.missingFaces, 0);
  assert.equal(seal.openRim, false);
  return { vol, mesh, seal, scratch };
};

const omitQuad = (
  mesh: TerrainMeshBuffers,
  predicate: (positions: readonly number[], normals: readonly number[]) => boolean,
): TerrainMeshBuffers => {
  const at = mesh.positions.findIndex(
    (_, i) =>
      i % 12 === 0 && predicate(mesh.positions.slice(i, i + 12), mesh.normals.slice(i, i + 12)),
  );
  assert.ok(at >= 0, 'fixture contains the face to remove');
  const firstVertex = at / 3;
  const firstIndex = (firstVertex / 4) * 6;
  return {
    ...mesh,
    positions: [...mesh.positions.slice(0, at), ...mesh.positions.slice(at + 12)],
    indices: [
      ...mesh.indices.slice(0, firstIndex),
      ...mesh.indices.slice(firstIndex + 6).map((index) => index - 4),
    ],
  };
};

const rimScratch = ensureChunkColumnScratch(null, 100);
fillChunkColumnScratch(world, -32, -8, 1, 8, rimScratch);
const rim = buildChunkVoxelVolume(world, rimScratch, -32, -8, 8, 1);
const emitRim = (): TerrainMeshBuffers => {
  const mesh = createTerrainMeshBuffers();
  emitBitboardGreedyMesh(rim, world, mesh, 8, true, bakeSkyExposureField(rim, world));
  return mesh;
};
const rimMesh = emitRim();
const intactRim = collectTerrainSeal(rim, rimMesh, true, world, rimScratch);
assert.equal(intactRim.openRim, false);
const lostRim = omitQuad(rimMesh, (p, n) => p[0] === -32 && n[0] === -1);
const rimFailure = collectTerrainSeal(rim, lostRim, true, world, rimScratch);
assert.ok(rimFailure.openRim);
assert.ok(rimFailure.missingFaces > 0);
assert.equal(rimFailure.invalidMesh, false);

const assertOccupancyDefect = (): void => {
  const missingRim = collectTerrainSeal(rim, emitRim(), true, world, rimScratch);
  assert.equal(missingRim.missingFaces, 0);
  assert.equal(missingRim.invalidMesh, false);
  assert.equal(missingRim.openRim, true);
};
const rimBottom = worldRimBottom(world.heightfield, Math.round(rimScratch.heights[3 * rim.n]!));
const firstRimCell = Math.max(0, Math.floor(rimBottom - rim.minY));
assert.notEqual(getLayerLocal(rim, 0, firstRimCell, 3), -1);
clearVoxelLocal(rim, 0, firstRimCell, 3);
assertOccupancyDefect();
// Restore the truncated column so the absent column is tested independently.
setVoxelLocal(rim, 0, firstRimCell, 3, stone);
for (let y = 0; y < rim.height; y += 1) clearVoxelLocal(rim, 0, y, 2);
assertOccupancyDefect();

// Place the cave ceiling on a word boundary.
const cave = meshFixture(
  -16,
  1,
  (x, y, z) => x >= 0 && y < 38 && !(x < 5 && z >= 2 && z < 6 && y >= 29 && y < 32),
);
const wallQuad = {
  ...createTerrainMeshBuffers(),
  positions: [-16, 0, -5, -16, 2, -5, -16, 2, -7, -16, 0, -7],
  indices: [0, 1, 2, 0, 2, 3],
};
assert.equal(collectTerrainSeal(cave.vol, wallQuad, true, world, cave.scratch).invalidMesh, false);
const skewedQuad = {
  ...wallQuad,
  // Same diagonal, signed area and winding, but the adjacent edges are oblique.
  positions: [-16, 0, -5, -16, 1, -4, -16, 2, -7, -16, 1, -8],
};
assert.equal(collectTerrainSeal(cave.vol, skewedQuad, true, world, cave.scratch).invalidMesh, true);

const lostCeiling = omitQuad(cave.mesh, (p, n) => p[1] === 32 && n[1] === -1);
const caveFailure = collectTerrainSeal(cave.vol, lostCeiling, true, world, cave.scratch);
assert.ok(caveFailure.missingFaces > 0);
assert.equal(caveFailure.invalidMesh, false);
assert.equal(caveFailure.openRim, false);

const matchedFine = meshFixture(-8, 1, (x, y, _, n) => y < (x === n ? 6 : 10));
const mismatchedFine = meshFixture(-8, 1, (_, y) => y < 10);
const coarse = meshFixture(0, 2, (_, y) => y < 6);
const coarseLods = [coarse.seal, coarse.seal, coarse.seal] as const;
const seamSeals = (
  a: Parameters<typeof collectTerrainSeamGaps>[0],
  b: Parameters<typeof collectTerrainSeamGaps>[1],
  side: 1 | 3,
): boolean => {
  const result = collectTerrainSeamGaps(a, b, side);
  return result.aligned && result.spans.length === 0;
};
assert.equal(
  seamSeals([matchedFine.seal, matchedFine.seal, matchedFine.seal], coarseLods, 1),
  true,
);
assert.equal(
  seamSeals([matchedFine.seal, mismatchedFine.seal, matchedFine.seal], coarseLods, 1),
  false,
);
assert.equal(
  seamSeals(
    [mismatchedFine.seal, mismatchedFine.seal, mismatchedFine.seal],
    [mismatchedFine.seal, mismatchedFine.seal, mismatchedFine.seal],
    1,
  ),
  true,
);

const deeper = meshFixture(-8, 1, (_, y) => y < 12);
const shallower = meshFixture(0, 1, (_, y) => y < 12, 4);
const tiers = (seal: typeof deeper.seal) => [seal, seal, seal] as const;
const shallowLods = [
  shallower.seal,
  meshFixture(0, 2, (_, y) => y < 12, 4).seal,
  meshFixture(0, 4, (_, y) => y < 12, 0).seal,
] as const;
// Different volume floors clip solid substrate even with identical terrain above the clip.
assert.ok(seamSeals(tiers(deeper.seal), shallowLods, 1));
const shallowerWest = meshFixture(-8, 1, (_, y) => y < 12, 4);
assert.ok(seamSeals(tiers(shallowerWest.seal), tiers(deeper.seal), 1));

// A base layer open on the opposing side is measured air and cannot extend the substrate.
const openBase = meshFixture(0, 1, (_, y) => y >= 6 && y < 12, 4);
const unequalFloors = collectTerrainSeamGaps(tiers(deeper.seal), tiers(openBase.seal), 1);
assert.equal(unequalFloors.aligned, true);
assert.equal(unequalFloors.spans.length, 9);
assert.ok(unequalFloors.spans.every((span) => formatSeamGapRect(span) === '0..8:0..6'));
const walledDeeper = meshFixture(-8, 1, (x, y, _, n) => y < 12 && (x !== n || y >= 6));
assert.ok(seamSeals(tiers(walledDeeper.seal), tiers(openBase.seal), 1));

// A cavity above the shallower clip plane is still checked when both base layers are solid.
const openCavity = meshFixture(0, 1, (_, y) => y < 12 && y !== 6, 4);
const cavityGaps = collectTerrainSeamGaps(tiers(deeper.seal), tiers(openCavity.seal), 1);
assert.ok(cavityGaps.aligned);
assert.deepEqual(cavityGaps.spans.map(formatSeamGapRect), Array(9).fill('0..8:6..7'));

const paddedDeeper = collectTerrainSeal(
  { ...deeper.vol, terrainFloorY: 4 },
  deeper.mesh,
  true,
  world,
  deeper.scratch,
);
const paddedGaps = collectTerrainSeamGaps(tiers(paddedDeeper), tiers(openBase.seal), 1);
assert.ok(paddedGaps.aligned);
assert.deepEqual(paddedGaps.spans.map(formatSeamGapRect), Array(9).fill('0..8:4..6'));

const gate = (
  report: ReturnType<typeof evaluateWorldAudit>,
  id: 'terrain_watertightness' | 'cave_metadata',
) => {
  const result = report.hardGates.find((item) => item.id === id);
  assert.ok(result);
  return result;
};

const productOnly = evaluateWorldAudit(world);
assert.ok(!productOnly.hardGates.some((item) => item.id === 'terrain_watertightness'));
assert.equal(productOnly.unverifiedGates[0]?.id, 'terrain_watertightness');
assert.match(productOnly.unverifiedGates[0]?.message ?? '', /topology was not verified/);
assert.equal(world.caves.length, 1);
assert.ok(gate(productOnly, 'cave_metadata').passed);
const invalid = { ...world, caves: [{ ...world.caves[0]!, radius: Infinity }] };
assert.equal(gate(evaluateWorldAudit(invalid), 'cave_metadata').passed, false);

const dupQuad = (mesh: TerrainMeshBuffers): TerrainMeshBuffers => {
  const base = mesh.positions.length / 3;
  return {
    ...mesh,
    positions: [...mesh.positions, ...mesh.positions.slice(0, 12)],
    normals: [...mesh.normals, ...mesh.normals.slice(0, 12)],
    indices: [...mesh.indices, base, base + 1, base + 2, base, base + 2, base + 3],
  };
};
assert.equal(
  collectTerrainSeal(cave.vol, dupQuad(cave.mesh), true, world, cave.scratch).invalidMesh,
  true,
);

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

const caveBundle = buildWorldGltfBundle(world);
const caveBundle2 = buildWorldGltfBundle(compileFixture(true));
const caveReport = evaluateWorldAudit(world, caveBundle);
assert.deepEqual(caveReport.unverifiedGates, []);
for (let i = 0; i < caveBundle.chunks.length; i += 1) {
  const chunk = caveBundle.chunks[i]!;
  assert.equal(sha256(chunk.glbBytes), sha256(caveBundle2.chunks[i]!.glbBytes));
  for (const seal of chunk.terrainSeal) {
    assert.equal(seal.invalidMesh, false);
    assert.equal(seal.missingFaces, 0);
    assert.equal(seal.openRim, false);
  }
}
const isolatedWorld = compileFixture(true);
const isolated = prepareWorldChunk(isolatedWorld, 1, 1);
const isolatedRegistry = packWorldSurfaces(isolatedWorld, [
  isolated,
  prepareWorldChunk(isolatedWorld, 0, 0),
  prepareWorldChunk(isolatedWorld, 1, 0),
  prepareWorldChunk(isolatedWorld, 0, 1),
]);
assert.deepEqual(isolatedRegistry.ids, caveBundle.surfaceIds);
assert.equal(sha256(encodeChunkDraft(isolated.draft)), sha256(caveBundle.chunks[3]!.glbBytes));

assert.ok(gate(caveReport, 'terrain_watertightness').passed);

const worldWithoutCave = compileFixture(false);
const bundle = buildWorldGltfBundle(worldWithoutCave);
const healthy = gate(evaluateWorldAudit(worldWithoutCave, bundle), 'terrain_watertightness');
assert.ok(healthy.passed, healthy.message);
const first = bundle.chunks[0]!;
for (const [seal, reason] of [
  [rimFailure, 'rim'],
  [caveFailure, 'exposed_faces'],
] as const) {
  const damaged = {
    ...first,
    terrainSeal: [seal, first.terrainSeal[1], first.terrainSeal[2]] as const,
  };
  const modified = { ...bundle, chunks: [damaged, ...bundle.chunks.slice(1)] };
  const failure = gate(evaluateWorldAudit(worldWithoutCave, modified), 'terrain_watertightness');
  assert.equal(failure.passed, false);
  assert.ok(failure.targets.includes(`${first.glbPath}:lod0:${reason}`), failure.message);
}

// Stripping an interior wall on a healthy seam fails the gate.
const leftChunk = bundle.chunks[2]!;
const rightChunk = bundle.chunks[3]!;
const strippedLeft = {
  ...leftChunk,
  terrainSeal: [
    {
      ...leftChunk.terrainSeal[0],
      edges: leftChunk.terrainSeal[0].edges.map((side, s) =>
        s === 1 ? side.map(() => ({ solid: [], wall: [] })) : side,
      ),
    },
    leftChunk.terrainSeal[1],
    leftChunk.terrainSeal[2],
  ] as const,
};
const brokenBundle = {
  ...bundle,
  chunks: [bundle.chunks[0]!, bundle.chunks[1]!, strippedLeft, rightChunk],
};
const brokenSeam = gate(
  evaluateWorldAudit(worldWithoutCave, brokenBundle),
  'terrain_watertightness',
);
assert.equal(brokenSeam.passed, false);
assert.ok(brokenSeam.targets.length > 0);
assert.ok(brokenSeam.targets.every((t) => t.startsWith('seam_gap:c_0_1:c_1_1:')));

// The same left mesh must close every pairing, even when the right has a real
// coplanar wall. Compare projected depth looking from +X towards the seam.
const rightTiers = ([1, 2, 4] as const).map((step) =>
  meshFixture(0, step, (x, y) => x >= 0 && y < (step === 1 ? 12 : 4)),
);
const leftTier = (step: number) => {
  const { vol, mesh, scratch } = meshFixture(-8, step, (_, y) => y < 12);
  const start = mesh.positions.length;
  emitTerrainSkirts(
    vol,
    world,
    mesh,
    new Map([[4, rightTiers.map((t) => t.vol)]]),
    bakeSkyExposureField(vol, world),
  );
  const seal = collectTerrainSeal(vol, mesh, true, world, scratch);
  assert.equal(seal.invalidMesh, false);
  assert.equal(seal.missingFaces, 0);
  assert.ok(mesh.positions.length > start);
  for (let i = start; i < mesh.positions.length; i += 3) {
    assert.equal(mesh.positions[i], -1 / 64);
    assert.equal(mesh.normals[i], 1);
    assert.ok(mesh.positions[i + 1]! >= 4 && mesh.positions[i + 1]! <= 12);
  }
  const inward = { ...mesh, positions: [...mesh.positions] };
  for (let i = start; i < start + 3; i++) {
    [inward.positions[i + 3], inward.positions[i + 9]] = [
      inward.positions[i + 9]!,
      inward.positions[i + 3]!,
    ];
  }
  assert.ok(collectTerrainSeal(vol, inward, true, world, scratch).invalidMesh);
  const tooDeep = {
    ...mesh,
    positions: mesh.positions.map((p, i) => (i >= start && i % 3 === 0 ? -1 / 32 : p)),
  };
  assert.ok(collectTerrainSeal(vol, tooDeep, true, world, scratch).invalidMesh);
  return { seal, mesh, start };
};
const leftTiers = [leftTier(1), leftTier(2), leftTier(4)] as const;
const [r0, r1, r2] = rightTiers;
assert.ok(
  seamSeals(
    [leftTiers[0].seal, leftTiers[1].seal, leftTiers[2].seal],
    [r0!.seal, r1!.seal, r2!.seal],
    1,
  ),
);

const depthAt = (mesh: TerrainMeshBuffers, start: number, normal: number, y: number, z: number) => {
  let depth = Infinity;
  for (let i = start; i < mesh.positions.length; i += 12) {
    if (mesh.normals[i] !== normal) continue;
    const p = mesh.positions;
    if (y < p[i + 1]! || y >= p[i + 7]!) continue;
    if (z < Math.min(p[i + 2]!, p[i + 8]!) || z >= Math.max(p[i + 2]!, p[i + 8]!)) continue;
    depth = Math.min(depth, 8 - p[i]!);
  }
  return depth;
};
for (const left of leftTiers) {
  for (let y = 4.5; y < 12; y++)
    for (let z = -7.5; z < 0; z++) {
      const wall = depthAt(r0!.mesh, 0, -1, y, z);
      const skirt = depthAt(left.mesh, left.start, 1, y, z);
      assert.equal(wall, 8);
      assert.equal(skirt - wall, 1 / 64);
    }
}

// Tree stamped on the -X world border: out-of-bounds halo voxels are dropped, in-bounds kept.
const borderTreeWorld = {
  ...worldWithoutCave,
  trees: {
    english_oak: [
      {
        design: 'border_oak',
        grain: [1, -1],
        bounds: [-1, 0, -1, 1, 3, 1] as const,
        rootFootprint: [0, 0],
        canopyClearanceM: 3,
        palette: [cell('oak_log').descriptor.side, cell('oak_leaves').block],
        cells: [
          0, 0, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, -1, 2, 0, 0, 1, 2, 0, 0, 0, 2, -1, 0, 0, 2, 1, 0, -1,
          3, 0, 1, 0, 3, 0, 1, 1, 3, 0, 1, 0, 3, -1, 1, 0, 3, 1, 1,
        ],
        trunk: [0, 0, 2],
        heightM: 4,
        maxRadius: 1,
      },
    ],
  },
  scatters: [
    ...worldWithoutCave.scatters,
    {
      scatterName: 'border_trees',
      asset: 'english_oak',
      position: [-32, 20, -16] as const,
      rotationY: 0,
      scale: 1,
      biome: 'temperate_forest' as const,
    },
  ],
};
const borderPlan = planTreeStamp(borderTreeWorld, 'english_oak', -32, -16);
assert.ok(borderPlan);
const borderBaseY = 20 + borderPlan.yEmbed;
const borderScratch = ensureChunkColumnScratch(null, 34 * 34);
const borderVol = buildChunkVoxelVolume(borderTreeWorld, borderScratch, -32, -32, 32, 1, 1, {
  minY: 0,
  maxY: 32,
});
const borderLeaves = stampWorldTrees(borderVol, borderTreeWorld, borderScratch);
for (let ly = borderBaseY; ly < borderVol.height; ly += 1) {
  for (let cz = 0; cz < borderVol.n; cz += 1) {
    assert.equal(getLayerLocal(borderVol, -1, ly, cz), -1, 'no bark stamped outside -X border');
    assert.equal(getLeafLocal(borderLeaves, -1, ly, cz), 0, 'no leaf stamped outside -X border');
  }
}
assert.ok(getLayerLocal(borderVol, 0, borderBaseY + 2, 16) >= 0, 'in-bounds trunk voxel kept');
assert.ok(getLayerLocal(borderVol, 1, borderBaseY + 2, 16) >= 0, 'in-bounds branch voxel kept');
assert.ok(getLeafLocal(borderLeaves, 0, borderBaseY + 3, 16) > 0, 'in-bounds leaf voxel kept');
const borderBundle = buildWorldGltfBundle(borderTreeWorld);
const borderAudit = gate(
  evaluateWorldAudit(borderTreeWorld, borderBundle),
  'terrain_watertightness',
);
assert.equal(borderAudit.passed, true, borderAudit.message);

const archWorld = compileTestWorld(parseWorldSource(ARCHIPELAGO_WORLD, 'archipelago.ashfox'));
const slope = evaluateWorldAudit(archWorld).hardGates.find((gate) => gate.id === 'road_slope')!;
assert.ok(slope.passed, slope.message);
const arch = terrainMetrics(archWorld);
assert.ok(arch.gate.passed, arch.gate.message);
// Pin each tier independently for the integer west_tradeway approach ramps; live trees no longer
// stamp bark voxels into ChunkVoxelVolume, eliminating the 37 LOD0 and 56 LOD1 bark-seam skirts.
assert.deepEqual(arch.unlitSkirtsByLod, [0, 41, 46]);
assert.ok(arch.indices.after > arch.indices.before);
assert.ok(arch.positions.after > arch.positions.before);
assert.ok((arch.indices.after - arch.indices.before) * 200 <= arch.indices.before);
assert.ok((arch.positions.after - arch.positions.before) * 200 <= arch.positions.before);
