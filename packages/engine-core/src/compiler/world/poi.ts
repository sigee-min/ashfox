import type { WorldSourceUnit } from '../../project/world/contract';
import type {
  WorldCompiledBridge,
  WorldCompiledPoi,
  WorldCompiledRoad,
  WorldRoadCrossing,
} from './contract';
import { sampleGridBilinear, sampleVoxelColumnElevation } from './noise';

const roadDirectionNear = (
  road: WorldCompiledRoad | undefined,
  x: number,
  z: number,
): readonly [number, number] => {
  if (!road || road.points.length < 2) return [1, 0];
  let bestIdx = 1;
  let bestDist = Infinity;
  for (let i = 1; i < road.points.length; i += 1) {
    const p = road.points[i]!;
    const d = Math.hypot(p[0] - x, p[2] - z);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  const a = road.points[bestIdx - 1]!;
  const b = road.points[bestIdx]!;
  const len = Math.hypot(b[0] - a[0], b[2] - a[2]) || 1;
  return [(b[0] - a[0]) / len, (b[2] - a[2]) / len];
};

/** Returns true when `(wx, wz)` falls inside the oriented bridge deck footprint. */
export const isPointOnBridgeDeck = (b: WorldCompiledBridge, wx: number, wz: number): boolean => {
  const dx = wx - b.position[0];
  const dz = wz - b.position[2];
  const along = Math.abs(dx * b.direction[0] + dz * b.direction[1]);
  const across = Math.abs(-dx * b.direction[1] + dz * b.direction[0]);
  return along <= b.span * 0.5 && across <= b.width * 0.5;
};

/** Compiles ONLY explicitly authored `bridge` declarations (zero auto-bridges). */
export const compileExplicitBridges = (
  source: WorldSourceUnit,
  heights: Float32Array,
  roads: readonly WorldCompiledRoad[],
  crossings: readonly WorldRoadCrossing[],
  gridSize: number,
): {
  readonly bridges: readonly WorldCompiledBridge[];
  readonly crossings: readonly WorldRoadCrossing[];
} => {
  const roadByName = new Map(roads.map((r) => [r.name, r]));
  const bridges: WorldCompiledBridge[] = source.bridges.map((b) => {
    const road = roadByName.get(b.onRoad);
    const dir = roadDirectionNear(road, b.at[0], b.at[1]);
    const bankA = sampleGridBilinear(
      heights,
      gridSize,
      source.terrain.size,
      b.at[0] - dir[0] * b.span * 0.5,
      b.at[1] - dir[1] * b.span * 0.5,
    );
    const bankB = sampleGridBilinear(
      heights,
      gridSize,
      source.terrain.size,
      b.at[0] + dir[0] * b.span * 0.5,
      b.at[1] + dir[1] * b.span * 0.5,
    );
    const centerH = sampleGridBilinear(heights, gridSize, source.terrain.size, b.at[0], b.at[1]);
    const deckY = Math.round(Math.max(bankA, bankB, centerH + 1.5));
    return {
      name: b.name,
      roadName: b.onRoad,
      position: [b.at[0], deckY, b.at[1]],
      direction: dir,
      span: b.span,
      width: b.width ?? road?.width ?? 5,
      style: b.style,
    };
  });

  const updatedCrossings = crossings.map((c) => ({
    ...c,
    bridged: bridges.some(
      (b) => b.roadName === c.roadName && isPointOnBridgeDeck(b, c.position[0], c.position[2]),
    ),
  }));

  return { bridges, crossings: updatedCrossings };
};

/** Compiles ONLY explicitly authored `place` / `poi` declarations. */
export const compileExplicitPois = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
): readonly WorldCompiledPoi[] =>
  source.pois.map((p) => {
    const y = p.hasExplicitY
      ? p.at[1]
      : sampleVoxelColumnElevation(
          heights,
          gridSize,
          source.terrain.size,
          source.terrain.chunkSize,
          p.at[0],
          p.at[2],
        );
    return {
      name: p.name,
      asset: p.asset,
      position: [p.at[0], y, p.at[2]],
      facingDeg: p.facingDeg,
      scale: p.scale,
    };
  });
