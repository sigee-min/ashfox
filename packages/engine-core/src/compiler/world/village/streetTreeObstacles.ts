import { streetZone } from '../../../../../library/sdk/language/world';
import type { Growth } from '../growth';
import type { WorldScatterInstance } from '../contract';
import { placementsOverlap, type PlacementBox } from '../footprint';
import { growPlacementBox, PROP_GAP_M } from '../siteGeometry';
import { WorldReachTieredBins, WorldSpatialBins } from '../spatialBins';
import { TREE_SCALE_TIERS, resolveTreeAsset } from '../treeCatalog';
import type { StreetObstacleShape, Xz } from './contract';
import { blocksStreetCrown, fixtureSpecOf, type FixtureCatalog } from './propCatalog';

const STREET_TREE_BIN_SPAN_M = 16;
const STREET_CROWN_PAD_REACH = TREE_SCALE_TIERS.street.maxSpreadM * 0.5 + PROP_GAP_M;

/** Any resolved tree or world prop placement (village prop, authored POI, or scatter). */
export interface StreetTreeObstacle {
  readonly asset: string;
  readonly position: readonly [number, number, number];
  readonly facingDeg?: number;
  readonly scale?: number;
  readonly stretchX?: number;
  readonly kind?: string;
}

/** True when `asset` resolves to a street-tier catalog tree species. */
export const isStreetTreeAsset = (growth: Growth, asset: string): boolean => {
  const id = resolveTreeAsset(growth, asset);
  return id !== null && growth.species[id]!.tier === streetZone;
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

const unorientedPropWidth = (half: readonly [number, number], scale: number): number =>
  Math.max(half[0], half[1]) * 2 * scale;

export const fixtureShape = (
  obs: StreetTreeObstacle,
  spec: FixtureCatalog[string],
): Extract<StreetObstacleShape, { kind: 'fixture' }> => {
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
  return {
    kind: 'fixture',
    box,
    blocksCrown: blocksStreetCrown(spec, scale),
    ground: !spec.hangs && !spec.underfoot,
  };
};

export const streetObstacleShape = (
  obs: StreetTreeObstacle,
  fixtures: FixtureCatalog,
  growth: Growth,
): StreetObstacleShape | null => {
  const id = resolveTreeAsset(growth, obs.asset);
  if (id !== null) {
    const species = growth.species[id]!;
    const at = [obs.position[0], obs.position[2]] as const;
    if (species.tier !== streetZone) {
      return { kind: 'tree', species, at, radius: species.maxSpreadM / 2 };
    }
    return {
      kind: 'crownPit',
      species,
      at,
      crown: streetCrownBox(at),
      pit: streetPitBox(at),
    };
  }
  const spec = fixtureSpecOf(fixtures, obs.asset);
  return spec ? fixtureShape(obs, spec) : null;
};

export type TreeObstacle = Exclude<StreetObstacleShape, { kind: 'fixture' }>;

/** Street pairs have square crowns. Other pairs clear the sum of their radii. */
export const crownsOverlap = (
  at: Xz,
  crown: PlacementBox | number,
  other: TreeObstacle,
): boolean => {
  if (typeof crown !== 'number' && other.kind === 'crownPit')
    return placementsOverlap(crown, other.crown);
  const radius = typeof crown === 'number' ? crown : crown.footprint[0] / 2;
  return (
    Math.hypot(at[0] - other.at[0], at[1] - other.at[1]) < radius + other.species.maxSpreadM / 2
  );
};

export const obstacleStreetViolation = (
  at: Xz,
  crown: PlacementBox,
  paddedCrown: PlacementBox,
  paddedPit: PlacementBox,
  shape: StreetObstacleShape | null,
): 'neighbouring tree crown' | 'lamp head' | 'ground prop' | null => {
  if (!shape) return null;
  if (shape.kind !== 'fixture')
    return crownsOverlap(at, crown, shape) ? 'neighbouring tree crown' : null;
  if (shape.blocksCrown && placementsOverlap(paddedCrown, shape.box)) return 'lamp head';
  if (shape.ground && placementsOverlap(paddedPit, shape.box)) return 'ground prop';
  return null;
};

/** Clearance violation between a street tree at `rawAt` and another tree or prop, or `null`. */
const streetTreeObstacleViolation = (
  rawAt: Xz,
  shape: StreetObstacleShape | null,
): 'neighbouring tree crown' | 'lamp head' | 'ground prop' | null => {
  const at = rawAt;
  const crown = streetCrownBox(at);
  return obstacleStreetViolation(
    at,
    crown,
    growPlacementBox(crown, PROP_GAP_M),
    growPlacementBox(streetPitBox(at), PROP_GAP_M),
    shape,
  );
};

/** Reciprocal clearance for an obstacle authored or placed after street trees. */
export const firstStreetTreeObstacleViolation = (
  streetTrees: readonly Xz[],
  obstacle: StreetTreeObstacle,
  fixtures: FixtureCatalog,
  growth: Growth,
): ReturnType<typeof streetTreeObstacleViolation> => {
  const shape = streetObstacleShape(obstacle, fixtures, growth);
  if (!shape) return null;
  for (const at of streetTrees) {
    const violation = streetTreeObstacleViolation(at, shape);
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
  shape: StreetObstacleShape,
): { readonly at: Xz; readonly ownReach: number; readonly treeReach: number } => {
  if (shape.kind === 'fixture') {
    const { position, footprint } = shape.box;
    const ownReach = Math.hypot(...footprint) / 2;
    return {
      at: [position[0], position[2]],
      ownReach,
      treeReach: ownReach + STREET_CROWN_PAD_REACH,
    };
  }
  const halfSpread = TREE_SCALE_TIERS.street.maxSpreadM / 2;
  const ownReach = shape.kind === 'tree' ? shape.radius : halfSpread;
  return { at: shape.at, ownReach, treeReach: ownReach + halfSpread };
};

type ObstacleEntry = { readonly shape: StreetObstacleShape; readonly id?: number };

const addObstacle = (
  bins: WorldReachTieredBins<ObstacleEntry>,
  shape: StreetObstacleShape,
  id?: number,
) => {
  const q = streetObstacleQuery(shape);
  bins.add(...q.at, q.ownReach, id === undefined ? { shape } : { shape, id });
};

/** Preserve source order across reach tiers even when a larger fixture is visited last. */
export const indexPoiObstacles = (
  pois: readonly StreetTreeObstacle[],
  fixtures: FixtureCatalog,
  growth: Growth,
) => {
  const bins = new WorldReachTieredBins<ObstacleEntry>(STREET_TREE_BIN_SPAN_M);
  for (const [id, poi] of pois.entries()) {
    const shape = streetObstacleShape(poi, fixtures, growth);
    if (shape) addObstacle(bins, shape, id);
  }
  return (at: Xz, excludeId?: number): ReturnType<typeof streetTreeObstacleViolation> => {
    let first = Infinity;
    let violation: ReturnType<typeof streetTreeObstacleViolation> = null;
    bins.someNear(...at, STREET_CROWN_PAD_REACH, ({ id, shape }) => {
      if (id === undefined || id === excludeId || id >= first) return false;
      const hit = streetTreeObstacleViolation(at, shape);
      if (hit) {
        first = id;
        violation = hit;
      }
      return first === 0;
    });
    return violation;
  };
};

export const createStreetTreePointBins = (fixtures: FixtureCatalog, growth: Growth) => {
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
      const shape = streetObstacleShape(candidate, fixtures, growth);
      if (!shape) return false;
      const q = streetObstacleQuery(shape);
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
          streetTreeObstacleViolation(entry.at, shape) !== null,
      );
    },
  };
};

export interface StreetTreeObstacleIndex {
  readonly add: (obs: StreetTreeObstacle, id?: number) => void;
  readonly hits: (candidate: StreetTreeObstacle, excludeId?: number) => boolean;
}

/** Shared spatial index for reciprocal inter-scatter street-tree crown and prop clearance. */
export const createStreetTreeObstacleIndex = (
  fixtures: FixtureCatalog,
  growth: Growth,
): StreetTreeObstacleIndex => {
  const streetTrees = createStreetTreePointBins(fixtures, growth);
  const obstacles = new WorldReachTieredBins<ObstacleEntry>(STREET_TREE_BIN_SPAN_M);
  return {
    add: (obs, id) => {
      const shape = streetObstacleShape(obs, fixtures, growth);
      if (!shape) return;
      if (shape.kind === 'crownPit') streetTrees.add(shape.at, id);
      addObstacle(obstacles, shape, id);
    },
    hits: (candidate, excludeId) => {
      if (isStreetTreeAsset(growth, candidate.asset)) {
        const at = [candidate.position[0], candidate.position[2]] as const;
        return obstacles.someNear(
          at[0],
          at[1],
          STREET_CROWN_PAD_REACH,
          (entry) =>
            (excludeId === undefined || entry.id !== excludeId) &&
            streetTreeObstacleViolation(at, entry.shape) !== null,
        );
      }
      return streetTrees.hits(candidate, excludeId);
    },
  };
};
