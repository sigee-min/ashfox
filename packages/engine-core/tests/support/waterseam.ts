import { sampleVoxelColumnWater } from '../../src/export/targets/gltf/world/worldColumns';
import assert from 'node:assert/strict';
import type { GreedyMeshBuffers } from '../../src/export/targets/gltf/world/worldBuffer';
import { WATER_DROP_THRESHOLD } from '../../src/export/targets/gltf/world/worldWaterFlow';

const edgeKey = (ax: number, az: number, bx: number, bz: number): string => {
  const ka = `${Math.round(ax * 1e4)}:${Math.round(az * 1e4)}`;
  const kb = `${Math.round(bx * 1e4)}:${Math.round(bz * 1e4)}`;
  return ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
};

const assertZeroTJunctions = (
  water: GreedyMeshBuffers,
  edgeList: readonly (readonly [number, number])[],
  uniqPts: readonly { readonly x: number; readonly y: number; readonly z: number }[],
  label: string,
): void => {
  for (const [va, vb] of edgeList) {
    const [ax, ay, az] = [
      water.positions[va * 3]!,
      water.positions[va * 3 + 1]!,
      water.positions[va * 3 + 2]!,
    ];
    const [bx, by, bz] = [
      water.positions[vb * 3]!,
      water.positions[vb * 3 + 1]!,
      water.positions[vb * 3 + 2]!,
    ];
    const [dx, dy, dz] = [bx - ax, by - ay, bz - az];
    const lenSq = dx * dx + dy * dy + dz * dz;
    if (lenSq < 1e-8) continue;
    const [minX, maxX] = [Math.min(ax, bx) - 1e-3, Math.max(ax, bx) + 1e-3];
    const [minY, maxY] = [Math.min(ay, by) - 1e-3, Math.max(ay, by) + 1e-3];
    const [minZ, maxZ] = [Math.min(az, bz) - 1e-3, Math.max(az, bz) + 1e-3];
    for (const pt of uniqPts) {
      if (pt.x < minX || pt.x > maxX || pt.y < minY || pt.y > maxY || pt.z < minZ || pt.z > maxZ) {
        continue;
      }
      const t = ((pt.x - ax) * dx + (pt.y - ay) * dy + (pt.z - az) * dz) / lenSq;
      if (t <= 1e-4 || t >= 1 - 1e-4) continue;
      const perp = Math.hypot(pt.x - (ax + dx * t), pt.y - (ay + dy * t), pt.z - (az + dz * t));
      assert.ok(perp > 1e-4, `${label}: T-junction at (${pt.x},${pt.y},${pt.z})`);
    }
  }
};

const collectWaterSurfaceEdges = (
  water: GreedyMeshBuffers,
): {
  readonly edgeList: [number, number][];
  readonly uniqPts: { x: number; y: number; z: number }[];
} => {
  const seenPos = new Set<string>();
  const edgeList: [number, number][] = [];
  const uniqPts: { x: number; y: number; z: number }[] = [];
  for (let t = 0; t + 2 < water.indices.length;) {
    const a = water.indices[t]!;
    const b = water.indices[t + 1]!;
    const c = water.indices[t + 2]!;
    const isQuad =
      t + 5 < water.indices.length && water.indices[t + 3] === a && water.indices[t + 4] === c;
    const verts = isQuad ? [a, b, c, water.indices[t + 5]!] : [a, b, c];
    t += isQuad ? 6 : 3;
    const isSurf = verts.every(
      (q) => water.normals[q * 3 + 1]! > 0.25 && (water.cascade?.[q * 3 + 1] ?? 0) <= 0.05,
    );
    if (!isSurf) continue;
    for (let e = 0; e < verts.length; e += 1) {
      edgeList.push([verts[e]!, verts[(e + 1) % verts.length]!]);
    }
    for (const q of verts) {
      const [x, y, z] = [
        water.positions[q * 3]!,
        water.positions[q * 3 + 1]!,
        water.positions[q * 3 + 2]!,
      ];
      const k = `${Math.round(x * 1e4)}:${Math.round(y * 1e4)}:${Math.round(z * 1e4)}`;
      if (!seenPos.has(k)) {
        seenPos.add(k);
        uniqPts.push({ x, y, z });
      }
    }
  }
  return { edgeList, uniqPts };
};

/** Verifies zero 3D T-junctions and bit-identical shared `(Y, uv1, depth, crest)` across edges. */
export const assertWatertightAndIdenticalCorners = (
  water: GreedyMeshBuffers,
  label: string,
): void => {
  const { edgeList, uniqPts } = collectWaterSurfaceEdges(water);
  assertZeroTJunctions(water, edgeList, uniqPts, label);
  const byEdge = new Map<string, [number, number][]>();
  for (const [va, vb] of edgeList) {
    const k = edgeKey(
      water.positions[va * 3]!,
      water.positions[va * 3 + 2]!,
      water.positions[vb * 3]!,
      water.positions[vb * 3 + 2]!,
    );
    const arr = byEdge.get(k);
    if (arr) arr.push([va, vb]);
    else byEdge.set(k, [[va, vb]]);
  }
  const sameVert = (a: number, b: number, k: string): void => {
    assert.ok(
      Math.abs(water.positions[a * 3 + 1]! - water.positions[b * 3 + 1]!) < 1e-6,
      `${label}: Y mismatch at ${k}`,
    );
    assert.ok(
      Math.abs(water.uv1![a * 2]! - water.uv1![b * 2]!) < 1e-6 &&
        Math.abs(water.uv1![a * 2 + 1]! - water.uv1![b * 2 + 1]!) < 1e-6,
      `${label}: uv1 mismatch at ${k}`,
    );
    assert.ok(
      Math.abs(water.depth![a]! - water.depth![b]!) < 1e-6,
      `${label}: depth mismatch at ${k}`,
    );
    assert.ok(
      Math.abs((water.cascade?.[a * 3] ?? 0) - (water.cascade?.[b * 3] ?? 0)) < 1e-6,
      `${label}: crestMask mismatch at ${k}`,
    );
  };
  for (const [k, pairs] of byEdge) {
    for (let i = 0; i < pairs.length; i += 1) {
      for (let j = i + 1; j < pairs.length; j += 1) {
        const [[a0, a1], [b0, b1]] = [pairs[i]!, pairs[j]!];
        const matchOrder =
          Math.abs(water.positions[a0 * 3]! - water.positions[b0 * 3]!) < 1e-4 &&
          Math.abs(water.positions[a0 * 3 + 2]! - water.positions[b0 * 3 + 2]!) < 1e-4;
        const [c0, c1] = matchOrder ? [b0, b1] : [b1, b0];
        if (
          Math.abs(water.positions[a0 * 3 + 1]! - water.positions[c0 * 3 + 1]!) >=
            WATER_DROP_THRESHOLD ||
          Math.abs(water.positions[a1 * 3 + 1]! - water.positions[c1 * 3 + 1]!) >=
            WATER_DROP_THRESHOLD
        ) {
          continue;
        }
        sameVert(a0, c0, k);
        sameVert(a1, c1, k);
      }
    }
  }
};

export function assertPhysicalDrop(
  world: Parameters<typeof sampleVoxelColumnWater>[0],
  k: string,
  seamZ: number,
  lys: [number, number][],
  rys: [number, number][],
) {
  // A genuine drop can now survive terrain reduction at a chunk edge.
  const x =
    k
      .split(':')
      .map(Number)
      .reduce((a, b) => a + b) / 200;
  const up = sampleVoxelColumnWater(world, x, seamZ - 0.5);
  const down = sampleVoxelColumnWater(world, x, seamZ + 0.5);
  if (Math.abs(up.waterLevel - down.waterLevel) >= 0.6) {
    assert.ok(
      rys.some(
        ([r0, r1]) =>
          Math.abs(r0 - down.waterLevel) < 1e-4 && Math.abs(r1 - down.waterLevel) < 1e-4,
      ),
    );
    for (const [ly0, ly1] of lys) {
      assert.ok(Math.abs(ly0 - up.waterLevel) < 1e-4);
      assert.ok(Math.abs(ly1 - up.waterLevel) < 1e-4);
    }
    return true;
  }
  return false;
}
