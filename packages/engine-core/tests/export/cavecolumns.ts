import assert from 'node:assert/strict';
import type {
  WorldBoxCollider,
  WorldCaveChamber,
  WorldCompiledCave,
  WorldProduct,
} from '../../src/compiler/world/contract';
import { buildChunkBoxColliders } from '../../src/export/targets/gltf/world/worldColliders';
import { collectMergedCaveAndBasementIntervals } from '../../src/export/targets/gltf/world/worldSubCuts';
import { subterraneanIndex } from '../../src/export/targets/gltf/world/worldSubIndex';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import { ensureChunkColumnScratch } from '../../src/export/targets/gltf/world/worldColumns';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import { expandVolumeWorldYRange } from '../../src/export/targets/gltf/world/worldRisers';
import { decodeAshfoxSubSpans } from '../../../library/sdk/three/core/worldSubQuery';
import { chunkTerrainMesh, triangleRect } from '../program/blockglb';

const chamber = (y: number, radius: number): WorldCaveChamber => ({
  id: String(y),
  center: [0, y, -16],
  rx: radius,
  rz: radius,
  height: 3,
  skylight: 0,
  pillars: 'none',
});

function wallCells(boxes: readonly WorldBoxCollider[]) {
  const cells = new Set<string>();
  for (const { kind, min, max } of boxes) {
    if (kind !== 'cave_wall') continue;
    for (let x = min[0]; x < max[0]; x++)
      for (let z = min[2]; z < max[2]; z++)
        for (let y = min[1]; y < max[1]; y += 0.5) cells.add([x, y, z].join(','));
  }
  return cells;
}

function exhaustiveWalls(world: WorldProduct, ox: number) {
  const result = new Set<string>();
  const cuts = (x: number, z: number) =>
    collectMergedCaveAndBasementIntervals(world, x + 0.5, z + 0.5);
  const visit = (x: number, z: number) => {
    const local = cuts(x, z);
    if (!local.length) return;
    for (const [nx, nz] of [
      [x + 1, z],
      [x - 1, z],
      [x, z + 1],
      [x, z - 1],
    ] as const) {
      const neighbor = cuts(nx, nz);
      for (const [lo, hi] of local) {
        if (neighbor.some(([a, b]) => a < hi - 0.4 && b > lo + 0.4)) continue;
        for (let y = lo; y < hi; y += 0.5) result.add([nx, y, nz].join(','));
      }
    }
  };
  for (let x = ox; x < ox + 32; x++) for (let z = -32; z < 0; z++) visit(x, z);
  return result;
}

function checkStacks(base: WorldProduct, cave: WorldCompiledCave, count: number) {
  let reads = 0;
  const chambers = Array.from({ length: count }, (_, i) => {
    const c = chamber(-4 * (i + 1), 2 + (i % 2));
    return {
      ...c,
      get rx() {
        reads++;
        return c.rx;
      },
    };
  });
  const world = { ...base, caves: [{ ...cave, chambers, segments: [], portals: [] }] };
  subterraneanIndex(world);
  for (const ox of [-32, 0]) {
    reads = 0;
    const actual = wallCells(buildChunkBoxColliders(world, ox, -32, [], []));
    // A radius-three chamber reaches at most four by six candidate centres with halo.
    assert.ok(reads <= 24 * count);
    assert.ok(actual.size > 0);
    assert.deepEqual(actual, exhaustiveWalls(world, ox));
  }
}

function checkDeepChunk(world: WorldProduct, cx: number) {
  const chunk = buildWorldChunkArtifact(world, cx, 0);
  assert.ok(chunk.subBinBytes);
  const spans = decodeAshfoxSubSpans(chunk.subBinBytes)!;
  const floor = -60;
  assert.ok([...spans.byCell.values()].some((row) => row.some((span) => span.floorY === floor)));
  const boxes = chunk.meta.boxColliders!;
  assert.ok(boxes.some((b) => b.kind === 'cave_floor' && b.max[1] === floor));
  const walls = wallCells(boxes);
  const mesh = chunkTerrainMesh(chunk.glbBytes, cx, 0, 0);
  let floors = 0,
    sides = 0;
  for (let i = 0; i < mesh.indices.length / 3; i++) {
    const face = triangleRect(mesh, i);
    if (!face || Math.abs(face.min[1] - floor) > 0.01) continue;
    if (face.axis === 1 && face.up) floors++;
    if (face.axis !== 1 && Math.round(face.max[1]) > floor) {
      const pos = face.min.map(Math.round);
      const axis = face.axis;
      const outside = pos.slice();
      outside[axis] = outside[axis]! - 1;
      if (walls.has(pos.join(',')) || walls.has(outside.join(','))) sides++;
    }
  }
  assert.ok(floors > 0 && sides > 0, `chunk ${cx} has ${floors} floor and ${sides} wall triangles`);
}

export function checkCaveColumns(base: WorldProduct, cave: WorldCompiledCave) {
  const heightfield = {
    ...base.heightfield,
    heights: new Float32Array(base.heightfield.heights.length).fill(17),
    heightMin: 17,
    heightMax: 17,
  };
  const flat = { ...base, heightfield };
  for (const count of [64, 128]) checkStacks(flat, cave, count);
  const deep = { ...chamber(-60, 5), height: 4 };
  const world = { ...flat, caves: [{ ...cave, chambers: [deep] }] };
  for (const cx of [0, 1]) checkDeepChunk(world, cx);
  for (const [x, z, expected] of [
    [0, -32, -62],
    [-32, -32, -62],
    [4, -12, -11],
    [0, 0, -11],
  ] as const) {
    const range: [number, number] = [-11, 21];
    expandVolumeWorldYRange(world, x, z, 32, 1, range);
    assert.equal(range[0], expected);
  }
  const scratch = ensureChunkColumnScratch(null, 256 ** 2 + 1);
  scratch.heights.fill(17);
  const deepest = { ...flat, caves: [{ ...cave, chambers: [chamber(-512, 5)] }] };
  assert.throws(
    () => buildChunkVoxelVolume(deepest, scratch, -128, -128, 256, 1),
    /voxel volume budget/,
  );
  assert.throws(
    () => buildChunkVoxelVolume(world, scratch, 0, 0, 512, 1, 1, { minY: -512, maxY: 512 }),
    /voxel volume budget/,
  );
}
