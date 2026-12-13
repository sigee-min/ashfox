import { STANDARD_FIXTURES, type FixtureCatalog } from './village/propCatalog';
import type { WorldScatterAvoid, WorldScatterSpec } from '../../project/world/contract';
import type {
  WorldCompiledCave,
  WorldCompiledPoi,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldHeightfield,
  WorldProduct,
} from './contract';
import { distToPlacementBox, isPointInPlacement } from './footprint';
import {
  distToPolyline2d,
  forestCrownIntersectsSettlement,
  isVillageOrBuildingLandUse,
  landUseAt,
  scatterPropRadius,
} from './landUse';
import { resolveNaturalPropAsset } from './naturalCatalog';
import { isTreeAsset } from './treeCatalog';
import { createStreetScatterExclusion } from './village/streetTreeSite';
import { worldGridIndex } from './walkability';

const avoidedPath = (
  wx: number,
  wz: number,
  avoid: readonly WorldScatterAvoid[],
  roads: readonly WorldCompiledRoad[],
): 'roads' | 'routes' | null => {
  const checkRoad = avoid.includes('roads');
  const checkRoute = avoid.includes('routes');
  if (!checkRoad && !checkRoute) return null;
  const hit = roads.find(
    (r) =>
      ((checkRoad && r.kind === 'road') || (checkRoute && r.kind === 'route')) &&
      distToPolyline2d(wx, wz, r.points) <= r.width * 0.5 + 1.5,
  );
  return hit ? (hit.kind === 'road' ? 'roads' : 'routes') : null;
};

const hitsSettlementExclusion = (
  wx: number,
  wz: number,
  settlements: readonly WorldCompiledSettlement[],
): boolean =>
  settlements.some(
    (s) =>
      Math.hypot(wx - s.at[0], wz - s.at[1]) <= s.safeZone + 1.5 ||
      Boolean(
        s.village?.exclusionMasks.some((m) =>
          isPointInPlacement(
            {
              position: [m.center[0], 0, m.center[1]],
              facingDeg: m.rotationDeg,
              footprint: [m.halfSize[0] * 2, m.halfSize[1] * 2],
            },
            wx,
            wz,
            1.0,
          ),
        ),
      ),
  );

const hitsBuildingClearance = (
  wx: number,
  wz: number,
  crownRadius: number,
  settlements: readonly WorldCompiledSettlement[],
): boolean =>
  settlements.some((s) =>
    s.placements.some((p) => distToPlacementBox(p, wx, wz) < crownRadius + 0.75),
  );

export const isNearRoadOrBuilding = (
  wx: number,
  wz: number,
  crownRadius: number,
  roads: readonly WorldCompiledRoad[],
  settlements: readonly WorldCompiledSettlement[],
): boolean =>
  hitsBuildingClearance(wx, wz, crownRadius + 2.0, settlements) ||
  roads.some((r) => distToPolyline2d(wx, wz, r.points) <= r.width * 0.5 + crownRadius + 2.0);

const hitsCaveOpening = (
  wx: number,
  wz: number,
  crownRadius: number,
  caves: readonly WorldCompiledCave[],
  cavePortalMask: Uint8Array,
  hIdx: number,
): boolean =>
  (cavePortalMask[hIdx]! & 3) !== 0 ||
  caves.some((c) =>
    c.openings.some(
      (op) => Math.hypot(wx - op.position[0], wz - op.position[2]) <= op.radius + crownRadius + 2.2,
    ),
  );

/** Catalog trees (`TreeSpeciesMeta`) and natural families (`NaturalPropMeta`) fuse into voxels. */
const isBlockStampedScatterAsset = (asset: string): boolean =>
  isTreeAsset(asset) || resolveNaturalPropAsset(asset) !== null;

type ScatterHeightfield = Pick<
  WorldHeightfield,
  | 'size'
  | 'cellSize'
  | 'gridSize'
  | 'seaLevel'
  | 'heights'
  | 'normals'
  | 'riverMask'
  | 'waterLevel'
  | 'cavePortalMask'
>;

export type ScatterEnvironment = Pick<
  WorldProduct,
  'settlements' | 'roads' | 'landUse' | 'caves'
> & {
  readonly fixtures?: FixtureCatalog;
  readonly heightfield: ScatterHeightfield;
  readonly pois?: readonly Pick<WorldCompiledPoi, 'asset' | 'position' | 'facingDeg' | 'scale'>[];
};

type ScatterExclusion =
  | WorldScatterAvoid
  | 'cave clearance'
  | 'building clearance'
  | 'land use'
  | 'forest crown intersects settlement'
  | 'street crown intersects settlement'
  | 'street crown clearance';

const mandatoryExclusion = (
  env: ScatterEnvironment,
  wx: number,
  wz: number,
  hIdx: number,
  crownRadius: number,
): ScatterExclusion | null => {
  if (hitsCaveOpening(wx, wz, crownRadius, env.caves, env.heightfield.cavePortalMask, hIdx)) {
    return 'cave clearance';
  }
  if (hitsBuildingClearance(wx, wz, crownRadius, env.settlements)) return 'building clearance';
  if (isVillageOrBuildingLandUse(landUseAt(env.landUse, wx, wz))) return 'land use';
  return null;
};

const hitsWaterClearance = (hf: ScatterHeightfield, hIdx: number): boolean => {
  const h = hf.heights[hIdx]!;
  return h <= hf.seaLevel + 0.4 || hf.riverMask[hIdx]! > 0.1 || hf.waterLevel[hIdx]! >= h - 0.1;
};

const authoredExclusion = (
  env: ScatterEnvironment,
  avoid: readonly WorldScatterAvoid[],
  wx: number,
  wz: number,
  hIdx: number,
): WorldScatterAvoid | null => {
  if (avoid.includes('settlements') && hitsSettlementExclusion(wx, wz, env.settlements)) {
    return 'settlements';
  }
  const path = avoidedPath(wx, wz, avoid, env.roads);
  if (path) return path;
  if (avoid.includes('water') && hitsWaterClearance(env.heightfield, hIdx)) return 'water';
  return avoid.includes('cliffs') && env.heightfield.normals[hIdx * 3 + 1]! < 0.78
    ? 'cliffs'
    : null;
};

export interface ScatterPolicy {
  readonly propRadius: number;
  readonly crownRadius: number;
  readonly maxScale: number;
  readonly blockStamped: boolean;
  readonly exclusionAt: (wx: number, wz: number, asset: string) => ScatterExclusion | null;
}

/** Placement and audit share the first failed clearance check and fixed obstacle index. */
export const createScatterPolicies = (env: ScatterEnvironment) => {
  const streetExclusion = createStreetScatterExclusion(
    env.settlements,
    env.roads,
    env.pois ?? [],
    env.fixtures ?? STANDARD_FIXTURES,
  );
  return (rule: WorldScatterSpec): ScatterPolicy => {
    const propRadius = scatterPropRadius(rule.asset);
    const blockStamped = isBlockStampedScatterAsset(rule.asset);
    const maxScale = blockStamped ? 1 : Math.max(1, rule.scaleRange[1]);
    const crownRadius = propRadius * maxScale;
    return {
      propRadius,
      crownRadius,
      maxScale,
      blockStamped,
      exclusionAt: (wx, wz, asset) => {
        if (forestCrownIntersectsSettlement(asset, wx, wz, env.settlements))
          return 'forest crown intersects settlement';
        const streetHit = streetExclusion(asset, wx, wz, maxScale);
        if (streetHit) return streetHit;
        const hIdx = worldGridIndex(env.heightfield, wx, wz);
        return (
          mandatoryExclusion(env, wx, wz, hIdx, crownRadius) ??
          authoredExclusion(env, rule.avoid, wx, wz, hIdx)
        );
      },
    };
  };
};
