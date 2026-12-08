import type {
  WorldCompiledLane,
  WorldCompiledRoad,
  WorldLandUseMask,
  WorldVillageExclusionMask,
  WorldVillageProp,
} from '../contract';
import {
  distToPlacementBox,
  placementCorners,
  placementsOverlap,
  placementWorldPoint,
  type PlacementBox,
} from '../footprint';
import { distToPolyline2d, landUseAt } from '../landUse';
import { sampleGridBilinear } from '../noise';
import {
  distToSegment2d,
  gridCellIndex,
  isPointDryAndInBounds,
  type PlannedVillage,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import { propSpecOf, type WorldPropAsset } from './propCatalog';
import { URBAN_ROAD_SURFACE_CODES, surfaceIndexOf } from './regime';
import { isUnbuiltGround } from './shell';

/** Where a prop may stand: `ground` keeps off paving, `paved` may use the plaza, `center` owns it. */
type PropZone = 'ground' | 'paved' | 'center';

export interface PropPose {
  readonly at: Xz;
  readonly facingDeg: number;
}

interface PropRequest {
  readonly id: string;
  readonly asset: WorldPropAsset;
  readonly zone?: PropZone;
  /** Ground the prop must stay level with, usually its building's pad. */
  readonly levelY?: number;
  /** A flourish for roomy yards: a lot too tight for it is not a failed request. */
  readonly optional?: true;
  /** Boundary panels butt against each other instead of keeping the usual gap. */
  readonly joins?: true;
  /** Stands right against a wall, on any ground the building's own blocks leave open. */
  readonly flush?: true;
  /** Optional override hex emissive color for illuminated modern urban props. */
  readonly emissiveColor?: string;
}

interface TreeRequest extends Pick<PropRequest, 'id' | 'zone' | 'optional'> {
  readonly asset: string;
  /** Clear metres between the trunk and any roof. */
  readonly crownM?: number;
}

export interface DressingCtx {
  readonly village: PlannedVillage;
  readonly env: VillageTerrainEnv;
  readonly lanes: readonly WorldCompiledLane[];
  readonly roads: readonly WorldCompiledRoad[];
  readonly landUse: WorldLandUseMask;
  /** Doorways and gameplay anchors nothing may stand in. */
  readonly keepClear: readonly PlacementBox[];
  readonly props: WorldVillageProp[];
  readonly boxes: PlacementBox[];
  readonly masks: WorldVillageExclusionMask[];
  readonly tally: Map<string, { requested: number; placed: number }>;
}

const PROP_GAP_M = 0.1;
const JOINT_GAP_M = -0.09;
const WALL_GAP_M = 0.22;
const PATH_GAP_M = 0.1;
const MAX_PROP_STEP_M = 1;
const CANOPY_M = 3;
const TREE_SPACING_M = 4;

const isSpotWet = (env: VillageTerrainEnv, wx: number, wz: number): boolean => {
  const idx = gridCellIndex(env, wx, wz);
  const ground = Math.round(env.heights[idx]!);
  const base = env.baseHeights[idx]!;
  return (
    ground <= env.seaLevel ||
    base <= env.seaLevel + 0.5 ||
    env.riverMask[idx]! >= 0.12 ||
    env.waterLevel[idx]! >= Math.min(ground, base) - 0.1
  );
};

export const groundY = (env: VillageTerrainEnv, [x, z]: Xz): number =>
  Math.round(sampleGridBilinear(env.heights, env.gridSize, env.size, x, z));

const isOnPath = (ctx: DressingCtx, [x, z]: Xz): boolean =>
  ctx.lanes.some((l) => distToPolyline2d(x, z, l.points) < l.width * 0.5 + PATH_GAP_M) ||
  ctx.roads.some(
    (r) => r.routeKind !== 'ferry' && distToPolyline2d(x, z, r.points) < r.width * 0.5 + PATH_GAP_M,
  );

const grow = (box: PlacementBox, by: number): PlacementBox => ({
  ...box,
  footprint: [box.footprint[0] + by * 2, box.footprint[1] + by * 2],
});

const FLUSH_SAMPLE_M = 0.3;

/** Points covering a prop's ground, close enough together that no block fits between them. */
const groundSamples = (box: PlacementBox): readonly Xz[] => {
  const [w, d] = box.footprint;
  const [nx, nz] = [Math.ceil(w / FLUSH_SAMPLE_M), Math.ceil(d / FLUSH_SAMPLE_M)];
  return Array.from({ length: (nx + 1) * (nz + 1) }, (_, i): Xz => {
    const local = [(i % (nx + 1)) / nx - 0.5, Math.floor(i / (nx + 1)) / nz - 0.5] as const;
    const [x, , z] = placementWorldPoint(box, [local[0] * w, 0, local[1] * d]);
    return [x, z];
  });
};

const hitsBuilding = (ctx: DressingCtx, box: PlacementBox, flush: boolean): boolean => {
  if (!flush) {
    const solid = grow(box, WALL_GAP_M);
    return ctx.village.entries.some((e) => placementsOverlap(solid, e.placement));
  }
  const near = ctx.village.entries.filter((e) => placementsOverlap(box, e.placement));
  return (
    near.length > 0 && groundSamples(box).some((p) => !near.every((e) => isUnbuiltGround(e, p)))
  );
};

const hitsMasonry = (ctx: DressingCtx, box: PlacementBox, flush: boolean): boolean => {
  if (hitsBuilding(ctx, box, flush)) return true;
  const at: Xz = [box.position[0], box.position[2]];
  const reach = Math.max(box.footprint[0], box.footprint[1]) * 0.5 + 0.3;
  const fort = ctx.village.fortification;
  return Boolean(
    fort?.towers.some((t) => Math.hypot(at[0] - t.pos[0], at[1] - t.pos[1]) < t.radius + reach) ||
    fort?.wallSegments.some(
      (w) => distToSegment2d(at, w.start, w.end) < w.thickness * 0.5 + reach,
    ) ||
    ctx.village.retainingWalls.some((w) => distToSegment2d(at, w.start, w.end) < reach),
  );
};

const ASPHALT_SURFACE = surfaceIndexOf('asphalt');
const URBAN_TRAVEL_SURFACES: ReadonlySet<number> = new Set([
  URBAN_ROAD_SURFACE_CODES.asphaltLaneDashed,
  URBAN_ROAD_SURFACE_CODES.asphaltLaneDashedX,
  URBAN_ROAD_SURFACE_CODES.asphaltCrosswalk,
  URBAN_ROAD_SURFACE_CODES.asphaltCrosswalkX,
  URBAN_ROAD_SURFACE_CODES.manholeCover,
]);

const isUrbanRoadwayCell = (env: VillageTerrainEnv, [x, z]: Xz): boolean => {
  const idx = gridCellIndex(env, x, z);
  const surface = env.roadSurface[idx]!;
  return (
    URBAN_TRAVEL_SURFACES.has(surface) ||
    (surface === ASPHALT_SURFACE && env.roadMask[idx]! >= 0.88)
  );
};

const boxEdgeMidpoints = (corners: readonly Xz[]): readonly Xz[] =>
  corners.map((c, i) => {
    const n = corners[(i + 1) % corners.length]!;
    return [(c[0] + n[0]) * 0.5, (c[1] + n[1]) * 0.5] as const;
  });

const isPointSuitable = (
  ctx: DressingCtx,
  p: Xz,
  zone: PropZone,
  levelY: number,
  checkUrban: boolean,
): boolean => {
  if (!isPointDryAndInBounds(ctx.env, p[0], p[1], 2) || isSpotWet(ctx.env, p[0], p[1])) {
    return false;
  }
  if (Math.abs(groundY(ctx.env, p) - levelY) > MAX_PROP_STEP_M) return false;
  const use = landUseAt(ctx.landUse, p[0], p[1]);
  if (use === 'water' || use === 'wild') return false;
  if (zone === 'center') return true;
  if (checkUrban && isUrbanRoadwayCell(ctx.env, p)) return false;
  return !isOnPath(ctx, p) && (zone === 'paved' || use !== 'village_plaza');
};

const isGroundSuitable = (
  ctx: DressingCtx,
  pts: readonly Xz[],
  zone: PropZone,
  levelY: number,
): boolean => {
  const checkUrban = ctx.village.regime === 'modern_urban' && zone !== 'center';
  return pts.every((p) => isPointSuitable(ctx, p, zone, levelY, checkUrban));
};

/** The one clearance test for everything a settlement is dressed with. */
const isSiteClear = (
  ctx: DressingCtx,
  box: PlacementBox,
  zone: PropZone,
  levelY: number,
  gapM = PROP_GAP_M,
  flush = false,
): boolean => {
  const at: Xz = [box.position[0], box.position[2]];
  const corners = placementCorners(box);
  const pts =
    ctx.village.regime === 'modern_urban'
      ? [at, ...corners, ...boxEdgeMidpoints(corners)]
      : [at, ...corners];
  return (
    !ctx.keepClear.some((k) => placementsOverlap(box, k)) &&
    !ctx.boxes.some((b) => placementsOverlap(grow(box, gapM), b)) &&
    !hitsMasonry(ctx, box, flush) &&
    isGroundSuitable(ctx, pts, zone, levelY)
  );
};

const count = (ctx: DressingCtx, kind: string, placed: boolean): void => {
  const row = ctx.tally.get(kind) ?? { requested: 0, placed: 0 };
  row.requested += 1;
  if (placed) row.placed += 1;
  ctx.tally.set(kind, row);
};

const round = (v: number): number => Math.round(v * 100) / 100;

const pushProp = (
  ctx: DressingCtx,
  prop: Omit<WorldVillageProp, 'position' | 'scale'>,
  box: PlacementBox,
): void => {
  const at: Xz = [box.position[0], box.position[2]];
  ctx.boxes.push(box);
  ctx.props.push({
    ...prop,
    position: [at[0], groundY(ctx.env, at), at[1]],
    scale: 1,
  });
};

/** Stands a requested prop on the first clear pose and records whether it found one. */
export const placeProp = (
  ctx: DressingCtx,
  req: PropRequest,
  poses: readonly PropPose[],
): PropPose | null => {
  const { kind, half, emitsLight, emissiveColor } = propSpecOf(req.asset);
  const color = req.emissiveColor ?? emissiveColor;
  for (const pose of poses) {
    const box: PlacementBox = {
      position: [round(pose.at[0]), 0, round(pose.at[1])],
      facingDeg: ((pose.facingDeg % 360) + 360) % 360,
      footprint: [half[0] * 2, half[1] * 2],
    };
    const levelY = req.levelY ?? groundY(ctx.env, pose.at);
    const gapM = req.joins ? JOINT_GAP_M : PROP_GAP_M;
    if (!isSiteClear(ctx, box, req.zone ?? 'ground', levelY, gapM, req.flush)) continue;
    pushProp(
      ctx,
      {
        id: req.id,
        kind,
        asset: req.asset,
        facingDeg: box.facingDeg,
        ...(emitsLight ? { emitsLight } : {}),
        ...(emitsLight && color ? { emissiveColor: color } : {}),
      },
      box,
    );
    count(ctx, kind, true);
    return pose;
  }
  if (!req.optional) count(ctx, kind, false);
  return null;
};

/** Fixes a prop to a wall point; it hangs clear of the ground, so nothing has to make way. */
export const mountProp = (
  ctx: DressingCtx,
  req: Pick<PropRequest, 'id' | 'asset' | 'levelY' | 'emissiveColor'> &
    Pick<WorldVillageProp, 'stretchX'>,
  { at, facingDeg }: PropPose,
): void => {
  const { kind, emitsLight, emissiveColor } = propSpecOf(req.asset);
  const color = req.emissiveColor ?? emissiveColor;
  ctx.props.push({
    id: req.id,
    kind,
    asset: req.asset,
    position: [round(at[0]), req.levelY ?? groundY(ctx.env, at), round(at[1])],
    facingDeg: ((facingDeg % 360) + 360) % 360,
    scale: 1,
    ...(req.stretchX ? { stretchX: req.stretchX } : {}),
    ...(emitsLight ? { emitsLight } : {}),
    ...(emitsLight && color ? { emissiveColor: color } : {}),
  });
  count(ctx, kind, true);
};

interface PlantRequest extends Pick<WorldVillageProp, 'id' | 'kind' | 'asset'> {
  /** A hedge runs along this heading; a bush is round. */
  readonly alongDeg?: number;
}

/** Plants a bush or hedge length, three blocks across, on the first spot with free ground. */
export const placePlant = (
  ctx: DressingCtx,
  { alongDeg, ...plant }: PlantRequest,
  spots: readonly Xz[],
): void => {
  const facingDeg = alongDeg ?? 0;
  const footprint: Xz = alongDeg === undefined ? [2.2, 2.2] : [2.8, 1];
  for (const [sx, sz] of spots) {
    const [x, z] = [Math.floor(sx) + 0.5, Math.floor(sz) + 0.5];
    const box: PlacementBox = { position: [x, 0, z], facingDeg, footprint };
    if (!isSiteClear(ctx, box, 'ground', groundY(ctx.env, [x, z]))) continue;
    pushProp(ctx, { ...plant, facingDeg }, box);
    count(ctx, plant.kind, true);
    return;
  }
};

/** Plants a tree whose crown clears every roof and neighbouring crown. */
export const placeTree = (ctx: DressingCtx, req: TreeRequest, spots: readonly Xz[]): Xz | null => {
  const { id, asset, zone = 'ground', crownM = CANOPY_M } = req;
  for (const [sx, sz] of spots) {
    const [x, z] = [Math.floor(sx) + 0.5, Math.floor(sz) + 0.5];
    const box: PlacementBox = {
      position: [x, 0, z],
      facingDeg: 0,
      footprint: [1, 1],
    };
    const crowded =
      ctx.village.entries.some((e) => distToPlacementBox(e.placement, x, z) < crownM) ||
      ctx.props.some(
        (p) =>
          p.kind === 'tree' &&
          Math.hypot(p.position[0] - x, p.position[2] - z) < TREE_SPACING_M - 0.05,
      );
    if (crowded || !isSiteClear(ctx, box, zone, groundY(ctx.env, [x, z]))) continue;
    pushProp(ctx, { id, kind: 'tree', asset, facingDeg: 0 }, box);
    count(ctx, 'tree', true);
    return [x, z];
  }
  if (!req.optional) count(ctx, 'tree', false);
  return null;
};
