import { clamp01, round2 } from '@ashfox/internal-contracts';
import type {
  WorldHeightfield,
  WorldPlayableBounds,
  WorldProduct,
} from '../../../../compiler/world/contract';

export const sampleGridIdx = (hf: WorldHeightfield, wx: number, wz: number): number => {
  const half = hf.size * 0.5;
  const gx = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wx + half) / hf.cellSize)));
  const gz = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wz + half) / hf.cellSize)));
  return gz * hf.gridSize + gx;
};

const pointInRotatedBox = (
  wx: number,
  wz: number,
  cx: number,
  cz: number,
  halfW: number,
  halfD: number,
  yawDeg: number,
): boolean => {
  const rad = (-yawDeg * Math.PI) / 180;
  const [cosR, sinR] = [Math.cos(rad), Math.sin(rad)];
  const [dx, dz] = [wx - cx, wz - cz];
  const lx = dx * cosR - dz * sinR;
  const lz = dx * sinR + dz * cosR;
  return Math.abs(lx) <= halfW && Math.abs(lz) <= halfD;
};

const distToSegment2D = (
  wx: number,
  wz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number => {
  const [dx, dz] = [bx - ax, bz - az];
  const lenSq = dx * dx + dz * dz;
  if (lenSq <= 1e-6) return Math.hypot(wx - ax, wz - az);
  const t = clamp01(((wx - ax) * dx + (wz - az) * dz) / lenSq);
  return Math.hypot(wx - (ax + dx * t), wz - (az + dz * t));
};

const maxSettlementItemHeight = (
  s: WorldProduct['settlements'][number],
  wx: number,
  wz: number,
): number => {
  let maxY = -Infinity;
  for (const p of s.placements) {
    const [hw, hd] = [p.footprint[0] * 0.5 + 1, p.footprint[1] * 0.5 + 1];
    if (pointInRotatedBox(wx, wz, p.position[0], p.position[2], hw, hd, p.facingDeg)) {
      maxY = Math.max(maxY, p.padElevation + 14);
    }
  }
  const v = s.village;
  if (!v) return maxY;
  for (const c of v.colliders ?? []) {
    if (
      pointInRotatedBox(
        wx,
        wz,
        c.center[0],
        c.center[2],
        c.halfExtents[0] + 0.5,
        c.halfExtents[2] + 0.5,
        c.yawDeg,
      )
    ) {
      maxY = Math.max(maxY, c.center[1] + c.halfExtents[1]);
    }
  }
  for (const b of v.synthBuildings ?? []) {
    if (
      pointInRotatedBox(
        wx,
        wz,
        b.position[0],
        b.position[2],
        b.footprint[0] * 0.5 + 0.5,
        b.footprint[1] * 0.5 + 0.5,
        b.facingDeg,
      )
    ) {
      maxY = Math.max(maxY, b.baseY + b.heightM);
    }
  }
  return maxY;
};

const maxVillageStructureHeight = (product: WorldProduct, wx: number, wz: number): number => {
  let maxY = -Infinity;
  for (const s of product.settlements) {
    maxY = Math.max(maxY, maxSettlementItemHeight(s, wx, wz));
  }
  return maxY;
};

const maxSettlementFortHeight = (
  f: NonNullable<NonNullable<WorldProduct['settlements'][number]['village']>['fortification']>,
  wx: number,
  wz: number,
): number => {
  let maxY = -Infinity;
  for (const w of f.wallSegments) {
    if (distToSegment2D(wx, wz, w.start[0], w.start[1], w.end[0], w.end[1]) <= w.thickness + 0.5) {
      maxY = Math.max(maxY, w.topY);
    }
  }
  for (const tw of f.towers) {
    if (Math.hypot(wx - tw.pos[0], wz - tw.pos[1]) <= tw.radius + 0.8)
      maxY = Math.max(maxY, tw.topY);
  }
  for (const gh of f.gatehouses) {
    if (Math.hypot(wx - gh.pos[0], wz - gh.pos[1]) <= gh.portalWidth * 0.8 + 2) {
      maxY = Math.max(maxY, gh.topY);
    }
  }
  return maxY;
};

const maxFortAndLandmarkHeight = (product: WorldProduct, wx: number, wz: number): number => {
  let maxY = -Infinity;
  for (const s of product.settlements) {
    const f = s.village?.fortification;
    if (f) maxY = Math.max(maxY, maxSettlementFortHeight(f, wx, wz));
  }
  for (const lm of product.landmarks) {
    if (Math.hypot(wx - lm.position[0], wz - lm.position[2]) <= 6) maxY = Math.max(maxY, lm.peakY);
  }
  return maxY;
};

export const sampleSurfaceAndStructureAt = (
  product: WorldProduct,
  wx: number,
  wz: number,
): { readonly groundY: number; readonly waterY: number; readonly structY: number } => {
  const hf = product.heightfield;
  const idx = sampleGridIdx(hf, wx, wz);
  const groundY = hf.heights[idx]!;
  const waterY = Math.max(hf.seaLevel, hf.waterLevel[idx]!);
  const structY = Math.max(
    maxVillageStructureHeight(product, wx, wz),
    maxFortAndLandmarkHeight(product, wx, wz),
  );
  return { groundY, waterY, structY };
};

/** Computes playable world bounds (`[-size/2 .. +size/2]`), strictly excluding `world_horizon` and sky. */
export const computeWorldPlayableBounds = (
  product: WorldProduct,
  chunkMetas?: readonly {
    readonly boundsMin: readonly [number, number, number];
    readonly boundsMax: readonly [number, number, number];
  }[],
): WorldPlayableBounds => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  let minY = Math.min(hf.heightMin, hf.oceanFloor);
  let maxY = Math.max(hf.heightMax, hf.seaLevel);
  for (const c of chunkMetas ?? []) {
    if (c.boundsMin[1] < minY) minY = c.boundsMin[1];
    if (c.boundsMax[1] > maxY) maxY = c.boundsMax[1];
  }
  for (const lm of product.landmarks) {
    if (lm.peakY > maxY) maxY = lm.peakY;
  }
  return {
    min: [-half, round2(minY), -half],
    max: [half, round2(maxY), half],
  };
};
