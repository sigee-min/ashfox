import assert from 'node:assert/strict';
import type { GltfMesh, GltfNode } from '../../src/export/targets/gltf/contract';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import { createMulberry32 } from '../../src/math/rng';
import {
  buildSpeciesBotanicalShell,
  buildSpeciesLeafGrid,
  decodeVoxelX,
  decodeVoxelY,
  decodeVoxelZ,
  hashString,
  voxelKey,
  type VoxelGrid,
} from '../../src/export/targets/gltf/world/worldPropShapes';
import * as worldPropTrees from '../../src/export/targets/gltf/world/worldPropTrees';
import * as worldPropShapes from '../../src/export/targets/gltf/world/worldPropShapes';
import * as worldPropSprigs from '../../src/export/targets/gltf/world/worldPropSprigs';
import {
  buildProceduralPropLod1Bundle,
  buildProceduralPropLod2Bundle,
} from '../../src/export/targets/gltf/world/worldPropLod2';
import { buildProceduralPropBundle } from '../../src/export/targets/gltf/world/worldPropVoxels';
import { appendCoalescedChunkScatter } from '../../src/export/targets/gltf/world/worldScatterMerge';

const countUnmergedVoxelFaces = (grid: VoxelGrid): number => {
  let count = 0;
  const dirs = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
  ] as const;
  for (const k of grid.cells.keys()) {
    const [x, y, z] = [decodeVoxelX(k), decodeVoxelY(k), decodeVoxelZ(k)];
    for (const [dx, dy, dz] of dirs) {
      if (dy === -1 && y === 0) continue;
      if (!grid.cells.has(voxelKey(x + dx, y + dy, z + dz))) count += 1;
    }
  }
  return count;
};

// 1. Zero legacy card-only or rim-sprig canopy exports remain.
assert.equal('pushCoreLobeCards' in worldPropTrees, false);
assert.equal('buildBroadleafCanopy' in worldPropTrees, false);
assert.equal('buildConiferCanopy' in worldPropTrees, false);
assert.equal('buildSpeciesCanopy' in worldPropShapes, false);
assert.equal('buildCrownRimSprigs' in worldPropTrees, false);
assert.equal('buildSpeciesRimSprigs' in worldPropShapes, false);
assert.equal('meshRimSprigCards' in worldPropSprigs, false);

const yRange = (pos: readonly number[]): readonly [number, number] => {
  let [minY, maxY] = [Infinity, -Infinity];
  for (let i = 1; i < pos.length; i += 3) {
    if (pos[i]! < minY) minY = pos[i]!;
    if (pos[i]! > maxY) maxY = pos[i]!;
  }
  return [minY, maxY];
};

// Zero 1-voxel conifer antenna spikes on pine_tree.
{
  const pineGrid = buildSpeciesLeafGrid(
    'pine_tree',
    createMulberry32(hashString('pine_tree') ^ 0x9e3779b9),
    0.5,
  )!;
  const layerCounts = new Map<number, number>();
  for (const k of pineGrid.cells.keys()) {
    const y = decodeVoxelY(k);
    layerCounts.set(y, (layerCounts.get(y) ?? 0) + 1);
  }
  for (const [y, cnt] of layerCounts) {
    assert.ok(cnt >= 2, `pine_tree layer y=${y} has ${cnt} voxel(s); 1-voxel spikes forbidden`);
  }
}

const EXPECTED_LOD0_CARDS: Readonly<Record<string, readonly [number, number]>> = {
  oak_tree: [28, 38],
  pine_tree: [34, 46],
  birch_tree: [24, 34],
  palm_tree: [12, 18],
  berry_shrub: [12, 18],
};

// 2. Sculpted porous voxel core + lush >=0.75m 2.5D botanical shell on BOTH LOD0 and LOD1 (0 cards on LOD2).
for (const asset of ['oak_tree', 'pine_tree', 'birch_tree', 'palm_tree', 'berry_shrub']) {
  const b = buildProceduralPropBundle(asset);
  assert.ok(b.leafBlocks !== null, `${asset} missing LOD0 voxel leaf-block crown`);
  assert.ok(b.foliage !== null, `${asset} missing LOD0 2.5D botanical shell`);
  const leafGrid = buildSpeciesLeafGrid(
    asset,
    createMulberry32(hashString(asset) ^ 0x9e3779b9),
    undefined,
  )!;
  const rawFaces = countUnmergedVoxelFaces(leafGrid);
  const mergedQuads = b.leafBlocks.indices.length / 6;
  const reduction = 1 - mergedQuads / rawFaces;
  assert.ok(
    reduction >= 0.15,
    `${asset} greedy reduction ${(reduction * 100).toFixed(1)}% (${mergedQuads}/${rawFaces}) < 15%`,
  );

  // Trees must maintain >= 2.8m walkable crown base headroom even at 0.8x scale.
  if (asset !== 'berry_shrub') {
    for (const part of [b.leafBlocks, b.foliage]) {
      let minCrownY = Infinity;
      for (let i = 1; i < part.positions.length; i += 3) {
        if (part.positions[i]! < minCrownY) minCrownY = part.positions[i]!;
      }
      assert.ok(minCrownY >= 3.4, `${asset} local crown base ${minCrownY.toFixed(2)}m < 3.4m`);
    }
  }

  const lod0Shell = buildSpeciesBotanicalShell(
    asset,
    leafGrid,
    createMulberry32(hashString(asset) ^ 0x85ebca6b),
    1.0,
  );
  const [minCards, maxCards] = EXPECTED_LOD0_CARDS[asset]!;
  assert.ok(
    lod0Shell.length >= minCards && lod0Shell.length <= maxCards,
    `${asset} LOD0 shell cards ${lod0Shell.length} outside [${minCards}, ${maxCards}]`,
  );
  for (const card of lod0Shell) {
    const span = Math.hypot(
      card.tip[0] - card.origin[0],
      card.tip[1] - card.origin[1],
      card.tip[2] - card.origin[2],
    );
    assert.ok(span >= 0.75 && span <= 1.25, `${asset} LOD0 card span ${span.toFixed(2)}m`);
    assert.ok(
      card.halfWidth >= 0.42 && card.halfWidth <= 0.62,
      `${asset} halfWidth ${card.halfWidth}`,
    );
  }

  const lod1 = buildProceduralPropLod1Bundle(asset);
  assert.ok(lod1.leafBlocks !== null, `${asset} missing LOD1 voxel leaf blocks`);
  assert.ok(lod1.foliage !== null, `${asset} LOD1 must emit hero 2.5D shell cards`);
  assert.ok(
    lod1.foliage.indices.length < b.foliage.indices.length,
    `${asset} LOD1 shell (${lod1.foliage.indices.length}) must be lighter than LOD0 (${b.foliage.indices.length})`,
  );
  assert.ok(
    lod1.leafBlocks.indices.length < b.leafBlocks.indices.length,
    `${asset} LOD1 crown (${lod1.leafBlocks.indices.length}) must be smaller than LOD0 (${b.leafBlocks.indices.length})`,
  );

  const lod1Grid = buildSpeciesLeafGrid(
    asset,
    createMulberry32(hashString(asset) ^ 0x9e3779b9),
    1.0,
  )!;
  const lod1Shell = buildSpeciesBotanicalShell(
    asset,
    lod1Grid,
    createMulberry32(hashString(asset) ^ 0x85ebca6b),
    0.5,
  );
  assert.ok(lod1Shell.length >= 6, `${asset} LOD1 shell count ${lod1Shell.length} < 6`);
  for (const card of lod1Shell) {
    const span = Math.hypot(
      card.tip[0] - card.origin[0],
      card.tip[1] - card.origin[1],
      card.tip[2] - card.origin[2],
    );
    assert.ok(span >= 0.75, `${asset} LOD1 card span ${span.toFixed(2)}m < 0.75m`);
  }

  const lod2 = buildProceduralPropLod2Bundle(asset);
  assert.ok(lod2.leafBlocks !== null, `${asset} missing LOD2 stepped block hull`);
  assert.equal(lod2.foliage, null, `${asset} LOD2 must emit 0 sprig cards`);
  assert.ok(
    lod2.leafBlocks.indices.length < b.leafBlocks.indices.length,
    `${asset} LOD2 crown (${lod2.leafBlocks.indices.length}) must be smaller than LOD0 (${b.leafBlocks.indices.length})`,
  );

  // Coarser LOD1 (1.0m) and LOD2 (1.0/1.5/2.0m) crown Y bounds stay within <= voxelSize of LOD0.
  const [minY0, maxY0] = yRange(b.leafBlocks.positions);
  const [minY1, maxY1] = yRange(lod1.leafBlocks.positions);
  const [minY2, maxY2] = yRange(lod2.leafBlocks.positions);
  const lod2Voxel = asset === 'berry_shrub' ? 1.0 : asset === 'palm_tree' ? 1.5 : 2.0;
  assert.ok(
    Math.abs(minY1 - minY0) <= 1.0 + 1e-4 && Math.abs(maxY1 - maxY0) <= 1.0 + 1e-4,
    `${asset} LOD1 Y [${minY1},${maxY1}] drifted from LOD0 [${minY0},${maxY0}]`,
  );
  assert.ok(
    Math.abs(minY2 - minY0) <= lod2Voxel + 1e-4 && Math.abs(maxY2 - maxY0) <= lod2Voxel + 1e-4,
    `${asset} LOD2 Y [${minY2},${maxY2}] drifted from LOD0 [${minY0},${maxY0}]`,
  );
}

const oak = buildProceduralPropBundle('oak_tree');
const oakNormals = oak.leafBlocks!.normals;
for (let i = 0; i < oakNormals.length; i += 3) {
  const len = Math.hypot(oakNormals[i]!, oakNormals[i + 1]!, oakNormals[i + 2]!);
  assert.ok(Math.abs(len - 1) < 1e-3, 'oak leaf-block normal is unit length');
}

const lodWriter = new GltfBinaryWriter();
const lodMeshes: GltfMesh[] = [];
const lodNodes: GltfNode[] = [
  { name: 'c_0_0_LOD0' },
  { name: 'c_0_0_LOD1' },
  { name: 'c_0_0_LOD2' },
];
const testInstances = [
  { asset: 'oak_tree', position: [0, 0, 0] as const, rotationY: 0, scale: 1 },
  { asset: 'pine_tree', position: [6, 0, 4] as const, rotationY: 1.1, scale: 1.2 },
];
const res = appendCoalescedChunkScatter(
  testInstances,
  'c_0_0',
  lodWriter,
  lodMeshes,
  lodNodes,
  [0, 1, 2],
  0,
  { leafBlock: () => 1, foliage: () => 2 },
);
assert.equal(res.usesInstancing, false);
assert.equal(lodMeshes.length, 3, 'coalesces scatter into 1 mesh per LOD tier');
assert.ok(lodMeshes.every((m) => m.primitives.length >= 1 && m.primitives.length <= 3));
assert.equal(lodNodes[0]!.children?.length, 1);
assert.equal(lodNodes[1]!.children?.length, 1);
assert.equal(lodNodes[2]!.children?.length, 1);
console.log('worldproplod: greedy voxel leaf-block reduction, headroom, and LOD1/LOD2 verified');
