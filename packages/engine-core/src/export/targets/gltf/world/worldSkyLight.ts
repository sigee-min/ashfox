import { clamp } from '@ashfox/internal-contracts';
import type { WorldProduct } from '../../../../compiler/world/contract';

interface BuildingFootprintBox {
  readonly cx: number;
  readonly cz: number;
  readonly hx: number;
  readonly hz: number;
  readonly cos: number;
  readonly sin: number;
  readonly bottomY: number;
  readonly sealTopY: number;
  readonly opaqueInterior: boolean;
}

const BUILDING_FOOTPRINT_CACHE = new WeakMap<WorldProduct, readonly BuildingFootprintBox[]>();

const placementToFootprintBox = (
  p: WorldProduct['settlements'][number]['placements'][number],
  pl: NonNullable<WorldProduct['settlements'][number]['village']>['plinths'][number] | undefined,
): BuildingFootprintBox => {
  const rad = ((p.facingDeg ?? 0) * Math.PI) / 180;
  const fp = pl ? pl.footprint : p.footprint;
  return {
    cx: pl ? pl.center[0] : p.position[0],
    cz: pl ? pl.center[1] : p.position[2],
    hx: fp[0] * 0.5,
    hz: fp[1] * 0.5,
    cos: Math.cos(rad),
    sin: Math.sin(rad),
    bottomY: pl ? pl.bottomY : p.padElevation - 2,
    sealTopY: pl ? pl.topY : p.padElevation + 0.25,
    opaqueInterior: !(pl?.hasBasement || (p.subterraneanVolumes?.length ?? 0) > 0),
  };
};

const synthToFootprintBox = (
  sb: NonNullable<
    NonNullable<WorldProduct['settlements'][number]['village']>['synthBuildings']
  >[number],
): BuildingFootprintBox => {
  const rad = ((sb.facingDeg ?? 0) * Math.PI) / 180;
  return {
    cx: sb.position[0],
    cz: sb.position[2],
    hx: sb.footprint[0] * 0.5,
    hz: sb.footprint[1] * 0.5,
    cos: Math.cos(rad),
    sin: Math.sin(rad),
    bottomY: sb.bottomY,
    sealTopY: sb.baseY + 0.25,
    opaqueInterior: true,
  };
};

const pushSettlementFootprints = (
  settlement: WorldProduct['settlements'][number],
  boxes: BuildingFootprintBox[],
): void => {
  const plinthByAlias = new Map(
    (settlement.village?.plinths ?? []).map((pl) => [pl.alias, pl] as const),
  );
  for (const p of settlement.placements)
    boxes.push(placementToFootprintBox(p, plinthByAlias.get(p.alias)));
  for (const sb of settlement.village?.synthBuildings ?? []) boxes.push(synthToFootprintBox(sb));
};

const getBuildingFootprints = (product: WorldProduct): readonly BuildingFootprintBox[] => {
  const hit = BUILDING_FOOTPRINT_CACHE.get(product);
  if (hit) return hit;
  const boxes: BuildingFootprintBox[] = [];
  for (const s of product.settlements) pushSettlementFootprints(s, boxes);
  BUILDING_FOOTPRINT_CACHE.set(product, boxes);
  return boxes;
};

/** Computes local signed distance (m) outside an oriented 2D building box (`<= 0` when inside). */
const distanceToBuildingBox2d = (box: BuildingFootprintBox, wx: number, wz: number): number => {
  const dx = wx - box.cx;
  const dz = wz - box.cz;
  const lx = Math.abs(box.cos * dx - box.sin * dz) - box.hx;
  const lz = Math.abs(box.sin * dx + box.cos * dz) - box.hz;
  return Math.hypot(Math.max(0, lx), Math.max(0, lz)) + Math.min(0, Math.max(lx, lz));
};

/** Returns true when `(wx, wz, h)` is `>= insetM` inside a sealed non-basement building footprint. */
export const isBuriedInsideBuildingFootprint = (
  product: WorldProduct,
  wx: number,
  wz: number,
  h: number,
  insetM = 1.0,
  sealedOnly = true,
): boolean => {
  const buildings = getBuildingFootprints(product);
  for (let i = 0; i < buildings.length; i += 1) {
    const b = buildings[i]!;
    if (sealedOnly && !b.opaqueInterior) continue;
    if (
      h >= b.bottomY - 0.5 &&
      h <= b.sealTopY + 0.25 &&
      distanceToBuildingBox2d(b, wx, wz) <= -insetM
    ) {
      return true;
    }
  }
  return false;
};

const isPointInsideCave = (
  cave: WorldProduct['caves'][number],
  wx: number,
  wy: number,
  wz: number,
): boolean =>
  cave.segments.some(
    (s) =>
      wy <= s.ceilingY + 0.35 && Math.hypot(wx - s.center[0], wz - s.center[2]) <= s.radius + 1.2,
  );

const minCaveOpeningDist = (
  caves: WorldProduct['caves'],
  wx: number,
  wy: number,
  wz: number,
): number => {
  let best = Infinity;
  for (const c of caves) {
    for (const op of c.openings) {
      const dRim = Math.max(
        0,
        Math.hypot(wx - op.position[0], wy - op.position[1], wz - op.position[2]) - op.radius,
      );
      if (dRim < best) best = dRim;
    }
  }
  return best;
};

/**
 * Computes exact 3D portal & skylight optical attenuation:
 * `vSkyAccess = clamp(exp(-distFromOpening / 11.0), 0.03, 1.0)` when subterranean, else `1.0`.
 */
export const computePointSkyAccess = (
  product: WorldProduct,
  wx: number,
  wy: number,
  wz: number,
  forceSubterranean = false,
): number => {
  const caves = product.caves;
  if (!forceSubterranean && caves.length === 0) return 1.0;
  const inSub = forceSubterranean || caves.some((c) => isPointInsideCave(c, wx, wy, wz));
  if (!inSub) return 1.0;
  const bestDist = minCaveOpeningDist(caves, wx, wy, wz);
  if (!Number.isFinite(bestDist)) return 0.03;
  return clamp(Math.exp(-bestDist / 11.0), 0.03, 1.0);
};
