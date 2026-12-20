import type { Growth } from './growth';
import { createLazyValue } from '../../lazy';
import { type FixtureCatalog } from './village/propCatalog';
import type { WorldScatterAvoid, WorldScatterSpec } from '../../project/world/contract';
import type { WorldCompiledPoi, WorldHeightfield, WorldProduct } from './contract';
import { fullLandUse, type LandUseView } from './landUseView';
import { createScatterGeometry } from './scatterGeometry';
import {
  forestCrownIntersectsSettlement,
  isVillageOrBuildingLandUse,
  scatterPropRadius,
} from './landUse';
import { resolveNaturalPropAsset } from './naturalCatalog';
import { isTreeAsset } from './treeCatalog';
import { createStreetScatterExclusion } from './village/streetTreeSite';
import { worldGridIndex } from './walkability';

/** Catalog trees (`TreeSpeciesMeta`) and natural families (`NaturalPropMeta`) fuse into voxels. */
const isBlockStampedScatterAsset = (growth: Growth, asset: string): boolean =>
  isTreeAsset(growth, asset) || resolveNaturalPropAsset(growth, asset) !== null;

type ScatterHeightfield = Pick<
  WorldHeightfield,
  | 'chunkSize'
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
  readonly growth: Growth;
  readonly treeSpecies?: readonly string[];
  readonly fixtures: FixtureCatalog;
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
  landUse: LandUseView,
  env: ScatterEnvironment,
  geometry: ReturnType<typeof createScatterGeometry>,
  wx: number,
  wz: number,
  hIdx: number,
  crownRadius: number,
): ScatterExclusion | null => {
  if (
    (env.heightfield.cavePortalMask[hIdx]! & 3) !== 0 ||
    geometry.hitsOpening(wx, wz, crownRadius)
  ) {
    return 'cave clearance';
  }
  if (geometry.hitsBuilding(wx, wz, crownRadius)) return 'building clearance';
  if (isVillageOrBuildingLandUse(landUse.sample(wx, wz))) return 'land use';
  return null;
};

const hitsWaterClearance = (hf: ScatterHeightfield, hIdx: number): boolean => {
  const h = hf.heights[hIdx]!;
  return h <= hf.seaLevel + 0.4 || hf.riverMask[hIdx]! > 0.1 || hf.waterLevel[hIdx]! >= h - 0.1;
};

const authoredExclusion = (
  env: ScatterEnvironment,
  geometry: ReturnType<typeof createScatterGeometry>,
  avoid: readonly WorldScatterAvoid[],
  wx: number,
  wz: number,
  hIdx: number,
): WorldScatterAvoid | null => {
  if (avoid.includes('settlements') && geometry.hitsSettlement(wx, wz)) {
    return 'settlements';
  }
  const path = geometry.avoidedPath(wx, wz, avoid);
  if (path) return path;
  if (avoid.includes('water') && hitsWaterClearance(env.heightfield, hIdx)) return 'water';
  return avoid.includes('cliffs') && env.heightfield.normals[hIdx * 3 + 1]! < 0.78
    ? 'cliffs'
    : null;
};

export interface ScatterPolicy {
  readonly maxScale: number;
  readonly blockStamped: boolean;
  readonly exclusionAt: (wx: number, wz: number, asset: string) => ScatterExclusion | null;
}

/** Placement and audit share the first failed clearance check and fixed obstacle index. */
export const createScatterPolicies = (env: ScatterEnvironment) => {
  const landUse = fullLandUse(env.landUse);
  const geometry = createScatterGeometry(env.settlements, env.roads, env.caves);
  const streetExclusion = createLazyValue(() =>
    createStreetScatterExclusion(
      env.settlements,
      env.roads,
      env.pois ?? [],
      env.fixtures,
      env.growth,
      env.heightfield,
    ),
  );
  return (rule: WorldScatterSpec): ScatterPolicy => {
    const blockStamped = isBlockStampedScatterAsset(env.growth, rule.asset);
    const maxScale = blockStamped ? 1 : Math.max(1, rule.scaleRange[1]);
    // Reserve at least unit scale for clearance. Proximity never changes the authored draw.
    const crownRadius = scatterPropRadius(env.growth, rule.asset, env.treeSpecies) * maxScale;
    return {
      maxScale,
      blockStamped,
      exclusionAt: (wx, wz, asset) => {
        const hIdx = worldGridIndex(env.heightfield, wx, wz);
        const mandatory = mandatoryExclusion(landUse, env, geometry, wx, wz, hIdx, crownRadius);
        if (mandatory) return mandatory;
        const authored = authoredExclusion(env, geometry, rule.avoid, wx, wz, hIdx);
        if (authored) return authored;
        if (forestCrownIntersectsSettlement(env.growth, asset, wx, wz, env.settlements))
          return 'forest crown intersects settlement';
        return streetExclusion()(asset, wx, wz, maxScale);
      },
    };
  };
};
