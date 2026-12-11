import type { WorldScatterInstance } from '../contract';
import { placementsOverlap, type PlacementBox } from '../footprint';
import { WorldReachTieredBins, WorldSpatialBins } from '../spatialBins';
import { TREE_SCALE_TIERS, TREE_SPECIES_META, resolveTreeAsset } from '../treeCatalog';
import type { Xz } from './contract';
import { isWorldPropAsset, propSpecOf } from './propCatalog';

const STREET_TREE_BIN_SPAN_M = 16;
const STREET_PROP_GAP_M = 0.1;
const STREET_CROWN_PAD_REACH = TREE_SCALE_TIERS.street.maxSpreadM * 0.5 + STREET_PROP_GAP_M;

/** Any resolved tree or world prop placement (village prop, authored POI, or scatter). */
export interface StreetTreeObstacle {
  readonly asset: string;
  readonly position: readonly [number, number, number];
  readonly facingDeg?: number;
  readonly scale?: number;
  readonly stretchX?: number;
  readonly kind?: string;
}

/** Snaps any world XZ to the stamped voxel column centre used by trees and grate pits. */
export const streetBlockCentre = ([x, z]: Xz): Xz => [Math.floor(x) + 0.5, Math.floor(z) + 0.5];

/** True when `asset` resolves to a street-tier catalog tree species. */
export const isStreetTreeAsset = (asset: string): boolean => {
  const id = resolveTreeAsset(asset);
  return id !== null && TREE_SPECIES_META[id].tier === 'street';
};

/** Street-tier tree crown envelope (`4m x 4m`) centred on its snapped voxel column. */
export const streetCrownBox = (at: Xz): PlacementBox => ({
  position: [at[0], 0, at[1]],
  facingDeg: 0,
  footprint: [TREE_SCALE_TIERS.street.maxSpreadM, TREE_SCALE_TIERS.street.maxSpreadM],
});

/** Street-tier tree grate pit envelope (`1.4m x 1.4m`) centred on its snapped voxel column. */
export const streetPitBox = (at: Xz): PlacementBox => ({
  position: [at[0], 0, at[1]],
  facingDeg: 0,
  footprint: [TREE_SCALE_TIERS.street.pitWidthM, TREE_SCALE_TIERS.street.pitWidthM],
});

export const padStreetTreeBox = (box: PlacementBox): PlacementBox => ({
  ...box,
  footprint: [box.footprint[0] + STREET_PROP_GAP_M * 2, box.footprint[1] + STREET_PROP_GAP_M * 2],
});

const streetCrownsOverlap = (crown: PlacementBox, otherAt: Xz): boolean =>
  placementsOverlap(crown, streetCrownBox(otherAt));

const neighbouringTreeCrownReach = (id: NonNullable<ReturnType<typeof resolveTreeAsset>>) =>
  (TREE_SCALE_TIERS.street.maxSpreadM + TREE_SPECIES_META[id].maxSpreadM) * 0.5;

const neighbouringTreeCrownOverlaps = (
  at: Xz,
  crown: PlacementBox,
  obs: Pick<StreetTreeObstacle, 'asset' | 'position'>,
): boolean => {
  const otherAt = streetBlockCentre([obs.position[0], obs.position[2]]);
  const otherId = resolveTreeAsset(obs.asset);
  if (otherId === null || TREE_SPECIES_META[otherId].tier === 'street') {
    return streetCrownsOverlap(crown, otherAt);
  }
  return Math.hypot(at[0] - otherAt[0], at[1] - otherAt[1]) < neighbouringTreeCrownReach(otherId);
};

const unorientedPropWidth = (half: readonly [number, number], scale: number): number =>
  Math.max(half[0], half[1]) * 2 * scale;

export const obstacleStreetViolation = (
  at: Xz,
  crown: PlacementBox,
  paddedCrown: PlacementBox,
  paddedPit: PlacementBox,
  obs: StreetTreeObstacle,
): 'neighbouring tree crown' | 'lamp head' | 'ground prop' | null => {
  if (obs.kind === 'tree' || resolveTreeAsset(obs.asset) !== null) {
    return neighbouringTreeCrownOverlaps(at, crown, obs) ? 'neighbouring tree crown' : null;
  }
  if (!isWorldPropAsset(obs.asset)) return null;
  const spec = propSpecOf(obs.asset);
  const scale = obs.scale ?? 1;
  const width = unorientedPropWidth(spec.half, scale);
  const box: PlacementBox =
    obs.facingDeg === undefined
      ? {
          position: obs.position,
          facingDeg: 0,
          footprint: [width, width],
        }
      : {
          position: obs.position,
          facingDeg: obs.facingDeg,
          footprint: [spec.half[0] * 2 * scale * (obs.stretchX ?? 1), spec.half[1] * 2 * scale],
        };
  if (obs.asset === 'modern_streetlight' && placementsOverlap(paddedCrown, box)) {
    return 'lamp head';
  }
  if (!spec.hangs && !spec.underfoot && placementsOverlap(paddedPit, box)) return 'ground prop';
  return null;
};

/** Clearance violation between a street tree at `rawAt` and another tree or prop, or `null`. */
const streetTreeObstacleViolation = (
  rawAt: Xz,
  obs: StreetTreeObstacle,
): 'neighbouring tree crown' | 'lamp head' | 'ground prop' | null => {
  const at = streetBlockCentre(rawAt);
  const crown = streetCrownBox(at);
  return obstacleStreetViolation(
    at,
    crown,
    padStreetTreeBox(crown),
    padStreetTreeBox(streetPitBox(at)),
    obs,
  );
};

/** Reciprocal clearance for an obstacle authored or placed after street trees. */
export const firstStreetTreeObstacleViolation = (
  streetTrees: readonly Xz[],
  obstacle: StreetTreeObstacle,
): ReturnType<typeof streetTreeObstacleViolation> => {
  if (
    resolveTreeAsset(obstacle.asset) === null &&
    !isWorldPropAsset(obstacle.asset) &&
    obstacle.kind !== 'tree'
  )
    return null;
  for (const at of streetTrees) {
    const violation = streetTreeObstacleViolation(at, obstacle);
    if (violation) return violation;
  }
  return null;
};

/** Converts a compiled scatter instance into the obstacle view shared by placement and audit. */
export const scatterStreetObstacle = (
  inst: Pick<WorldScatterInstance, 'asset' | 'position' | 'rotationY' | 'scale'>,
): StreetTreeObstacle => ({
  asset: inst.asset,
  position: inst.position,
  facingDeg: (inst.rotationY * 180) / Math.PI,
  scale: inst.scale,
});

const streetObstacleQuery = (
  obs: StreetTreeObstacle,
): { readonly at: Xz; readonly ownReach: number; readonly treeReach: number } | null => {
  const treeId = resolveTreeAsset(obs.asset);
  if (obs.kind === 'tree' || treeId !== null) {
    const at = streetBlockCentre([obs.position[0], obs.position[2]]);
    const ownReach =
      treeId === null
        ? TREE_SCALE_TIERS.street.maxSpreadM * 0.5
        : TREE_SPECIES_META[treeId].maxSpreadM * 0.5;
    const treeReach =
      treeId === null ? TREE_SCALE_TIERS.street.maxSpreadM : neighbouringTreeCrownReach(treeId);
    return { at, ownReach, treeReach };
  }

  if (!isWorldPropAsset(obs.asset)) return null;
  const spec = propSpecOf(obs.asset);
  const scale = Math.max(0, obs.scale ?? 1);
  const ownReach =
    obs.facingDeg === undefined
      ? unorientedPropWidth(spec.half, scale) * 0.5
      : Math.hypot(spec.half[0] * scale * Math.abs(obs.stretchX ?? 1), spec.half[1] * scale);
  return {
    at: [obs.position[0], obs.position[2]],
    ownReach,
    treeReach: ownReach + STREET_CROWN_PAD_REACH,
  };
};

export const createStreetTreePointBins = () => {
  const bins = new WorldSpatialBins<{ readonly at: Xz; readonly id?: number }>(
    STREET_TREE_BIN_SPAN_M,
  );
  const trees: { readonly at: Xz; readonly id?: number }[] = [];
  const bounds = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
  return {
    add: (at: Xz, id?: number): void => {
      const entry = id === undefined ? { at } : { at, id };
      bounds.minX = Math.min(bounds.minX, at[0]);
      bounds.maxX = Math.max(bounds.maxX, at[0]);
      bounds.minZ = Math.min(bounds.minZ, at[1]);
      bounds.maxZ = Math.max(bounds.maxZ, at[1]);
      trees.push(entry);
      bins.addPoint(at[0], at[1], entry);
    },
    hits: (candidate: StreetTreeObstacle, excludeId?: number): boolean => {
      if (trees.length === 0) return false;
      const q = streetObstacleQuery(candidate);
      if (!q) return false;
      // A large authored scale cannot make the query visit bins outside the indexed street trees.
      const nearby = {
        minX: Math.max(bounds.minX, q.at[0] - q.treeReach),
        maxX: Math.min(bounds.maxX, q.at[0] + q.treeReach),
        minZ: Math.max(bounds.minZ, q.at[1] - q.treeReach),
        maxZ: Math.min(bounds.maxZ, q.at[1] + q.treeReach),
      };
      return bins.some(
        nearby,
        trees,
        (entry) =>
          (excludeId === undefined || entry.id !== excludeId) &&
          streetTreeObstacleViolation(entry.at, candidate) !== null,
      );
    },
  };
};

export interface StreetTreeObstacleIndex {
  readonly add: (obs: StreetTreeObstacle, id?: number) => void;
  readonly hits: (candidate: StreetTreeObstacle, excludeId?: number) => boolean;
}

/** Shared spatial index for reciprocal inter-scatter street-tree crown and prop clearance. */
export const createStreetTreeObstacleIndex = (): StreetTreeObstacleIndex => {
  const streetTrees = createStreetTreePointBins();
  const obstacles = new WorldReachTieredBins<{
    readonly obs: StreetTreeObstacle;
    readonly id?: number;
  }>(STREET_TREE_BIN_SPAN_M);
  return {
    add: (obs, id) => {
      const q = streetObstacleQuery(obs);
      if (!q) return;
      if (isStreetTreeAsset(obs.asset)) streetTrees.add(q.at, id);
      obstacles.add(q.at[0], q.at[1], q.ownReach, id === undefined ? { obs } : { obs, id });
    },
    hits: (candidate, excludeId) => {
      if (isStreetTreeAsset(candidate.asset)) {
        const at = streetBlockCentre([candidate.position[0], candidate.position[2]]);
        return obstacles.someNear(
          at[0],
          at[1],
          STREET_CROWN_PAD_REACH,
          (entry) =>
            (excludeId === undefined || entry.id !== excludeId) &&
            streetTreeObstacleViolation(at, entry.obs) !== null,
        );
      }
      return streetTrees.hits(candidate, excludeId);
    },
  };
};
