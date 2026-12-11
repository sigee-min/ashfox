import type {
  WorldCompiledLane,
  WorldCompiledRoad,
  WorldLandUseMask,
  WorldVillageExclusionMask,
  WorldVillageProp,
} from '../contract';
import {
  distSegmentToPlacementBox,
  distToPlacementBox,
  placementBounds,
  placementsOverlap,
  placementWorldPoint,
  type PlacementBox,
} from '../footprint';
import { landUseAt } from '../landUse';
import { sampleGridBilinear } from '../noise';
import { TREE_SPECIES_META, type TreeSpeciesId } from '../treeCatalog';
import { expandBounds, pointBounds, type createDressingClearance } from './clearance';
import { distToSegment2d, type PlannedVillage, type VillageTerrainEnv, type Xz } from './contract';
import { crowdsFixture } from './fixtureSpacing';
import { propSpecOf, type WorldPropAsset } from './propCatalog';
import { URBAN_ROAD_SURFACE_CODES, surfaceIndexOf } from './regime';
import { buildingAt, isUnbuiltGround } from './shell';
import { assertVillageTree, type VillageTreeScope } from './treeUse';

/** Where a prop may stand: `ground` keeps off paving, `paved` may use the plaza, `center` owns it. */
type PropZone = 'ground' | 'paved' | 'center';

export interface PropPose {
  readonly at: Xz;
  readonly facingDeg: number;
}

interface PropRequest extends Pick<WorldVillageProp, 'id' | 'farmDressing'> {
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
}

interface TreeRequest extends Pick<PropRequest, 'id' | 'zone' | 'optional' | 'farmDressing'> {
  readonly asset: TreeSpeciesId;
  /** Clear metres between the trunk and any roof; defaults to half the species' least spread. */
  readonly crownM?: number;
}

export interface DressingCtx {
  readonly village: PlannedVillage;
  readonly env: VillageTerrainEnv;
  readonly lanes: readonly WorldCompiledLane[];
  readonly roads: readonly WorldCompiledRoad[];
  readonly landUse: WorldLandUseMask;
  readonly clearance: ReturnType<typeof createDressingClearance>['clearance'];
  readonly props: readonly WorldVillageProp[];
  readonly masks: WorldVillageExclusionMask[];
  readonly tally: Map<string, { requested: number; placed: number }>;
  readonly trees: VillageTreeScope;
}

const PROP_GAP_M = 0.1;
const JOINT_GAP_M = -0.09;
const WALL_GAP_M = 0.22;
const MAX_PROP_STEP_M = 1;
const DOORWAY_CLEAR_M = 2.4;
const TREE_SPACING_M = 4;

interface GridCellHit {
  readonly idx: number;
  readonly cx: number;
  readonly cz: number;
}

const isCellWet = (env: VillageTerrainEnv, idx: number): boolean => {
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

const isBoxInBounds = (env: VillageTerrainEnv, box: PlacementBox, edgeMargin = 2): boolean => {
  const b = placementBounds(box);
  const limit = env.size * 0.5 - edgeMargin;
  return b.minX >= -limit && b.maxX < limit && b.minZ >= -limit && b.maxZ < limit;
};

/** Exact set of terrain grid cells whose square footprint overlaps oriented `box`. */
const intersectingCells = (env: VillageTerrainEnv, box: PlacementBox): readonly GridCellHit[] => {
  const b = placementBounds(box);
  const half = env.size * 0.5;
  const cs = env.cellSize;
  const minGx = Math.max(0, Math.floor((b.minX + half) / cs));
  const maxGx = Math.min(env.gridSize - 1, Math.ceil((b.maxX + half) / cs));
  const minGz = Math.max(0, Math.floor((b.minZ + half) / cs));
  const maxGz = Math.min(env.gridSize - 1, Math.ceil((b.maxZ + half) / cs));
  const out: GridCellHit[] = [];
  for (let gz = minGz; gz <= maxGz; gz += 1) {
    const cz = gz * cs - half;
    for (let gx = minGx; gx <= maxGx; gx += 1) {
      const cx = gx * cs - half;
      if (placementsOverlap(box, { position: [cx, 0, cz], facingDeg: 0, footprint: [cs, cs] })) {
        out.push({ idx: gz * env.gridSize + gx, cx, cz });
      }
    }
  }
  return out;
};

const boxHitsPath = (
  ctx: DressingCtx,
  box: PlacementBox,
  includeDoorApproaches: boolean,
): boolean =>
  ctx.clearance
    .routes(placementBounds(box))
    .some(
      ({ start, end, clearance, doorApproach }) =>
        (includeDoorApproaches || !doorApproach) &&
        distSegmentToPlacementBox(box, start, end) < clearance,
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

const overlappingBuildings = (ctx: DressingCtx, box: PlacementBox) =>
  ctx.clearance.buildings(placementBounds(box)).filter((e) => placementsOverlap(box, e.placement));

const hitsBuilding = (ctx: DressingCtx, box: PlacementBox, flush: boolean): boolean => {
  if (!flush) {
    const solid = grow(box, WALL_GAP_M);
    return ctx.clearance
      .buildings(placementBounds(solid))
      .some((e) => placementsOverlap(solid, e.placement));
  }
  const near = overlappingBuildings(ctx, box);
  return (
    near.length > 0 && groundSamples(box).some((p) => !near.every((e) => isUnbuiltGround(e, p)))
  );
};

const hitsMasonry = (ctx: DressingCtx, box: PlacementBox, flush: boolean): boolean => {
  if (hitsBuilding(ctx, box, flush)) return true;
  const at: Xz = [box.position[0], box.position[2]];
  const reach = Math.max(box.footprint[0], box.footprint[1]) * 0.5 + 0.3;
  const bounds = pointBounds(at, reach);
  return (
    ctx.clearance
      .towers(bounds)
      .some((t) => Math.hypot(at[0] - t.pos[0], at[1] - t.pos[1]) < t.radius + reach) ||
    ctx.clearance
      .walls(bounds)
      .some((w) => distToSegment2d(at, w.start, w.end) < w.thickness * 0.5 + reach) ||
    ctx.clearance.retaining(bounds).some((w) => distToSegment2d(at, w.start, w.end) < reach)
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

const isUrbanRoadwayCellIdx = (env: VillageTerrainEnv, idx: number): boolean => {
  const surface = env.roadSurface[idx]!;
  return (
    URBAN_TRAVEL_SURFACES.has(surface) ||
    (surface === ASPHALT_SURFACE && env.roadMask[idx]! >= 0.88)
  );
};

const isCellSuitable = (
  ctx: DressingCtx,
  cell: GridCellHit,
  zone: PropZone,
  levelY: number,
  checkUrban: boolean,
): boolean => {
  if (isCellWet(ctx.env, cell.idx)) return false;
  if (Math.abs(Math.round(ctx.env.heights[cell.idx]!) - levelY) > MAX_PROP_STEP_M) return false;
  const use = landUseAt(ctx.landUse, cell.cx, cell.cz);
  if (use === 'water' || use === 'wild') return false;
  if (zone === 'center') return true;
  if (checkUrban && isUrbanRoadwayCellIdx(ctx.env, cell.idx)) return false;
  return zone === 'paved' || use !== 'village_plaza';
};

const isGroundSuitable = (
  ctx: DressingCtx,
  box: PlacementBox,
  zone: PropZone,
  levelY: number,
): boolean => {
  if (!isBoxInBounds(ctx.env, box, 2)) return false;
  const cells = intersectingCells(ctx.env, box);
  if (cells.length === 0) return false;
  const checkUrban = ctx.village.regime === 'modern_urban' && zone !== 'center';
  if (!cells.every((c) => isCellSuitable(ctx, c, zone, levelY, checkUrban))) return false;
  return zone === 'center' || !boxHitsPath(ctx, box, true);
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
  if (ctx.clearance.protectedBoxes(box).some((k) => placementsOverlap(box, k))) return false;
  const expanded = grow(box, gapM);
  return (
    !ctx.clearance.ground(expanded).some((b) => placementsOverlap(expanded, b)) &&
    !hitsMasonry(ctx, box, flush) &&
    isGroundSuitable(ctx, box, zone, levelY)
  );
};

const insetSamples = (box: PlacementBox): readonly Xz[] =>
  groundSamples({
    ...box,
    footprint: [Math.max(0.02, box.footprint[0] - 0.06), Math.max(0.02, box.footprint[1] - 0.06)],
  });

const hitsBuildingAtHeight = (
  ctx: DressingCtx,
  box: PlacementBox,
  minY: number,
  maxY: number,
): boolean => {
  const near = overlappingBuildings(ctx, box);
  if (near.length === 0) return false;
  const pts = insetSamples(box);
  const steps = Math.max(1, Math.ceil((maxY - minY) / 0.5));
  for (let s = 0; s <= steps; s += 1) {
    const y = minY + ((maxY - minY) * s) / steps;
    if (pts.some(([x, z]) => near.some((e) => buildingAt(e, x, y, z) !== 'open'))) return true;
  }
  return false;
};

const hitsMountedMasonry = (
  ctx: DressingCtx,
  box: PlacementBox,
  minY: number,
  maxY: number,
): boolean => {
  if (hitsBuildingAtHeight(ctx, box, minY, maxY)) return true;
  const gap = 0.1;
  const bounds = expandBounds(placementBounds(box), gap);
  return (
    ctx.clearance
      .towers(bounds)
      .some((t) => distToPlacementBox(box, t.pos[0], t.pos[1]) < t.radius + gap) ||
    ctx.clearance
      .walls(bounds)
      .some((w) => distSegmentToPlacementBox(box, w.start, w.end) < w.thickness * 0.5 + gap) ||
    ctx.clearance
      .retaining(bounds)
      .some(
        (w) =>
          w.topY > minY && distSegmentToPlacementBox(box, w.start, w.end) < w.thickness * 0.5 + gap,
      )
  );
};

const hitsKeepClearAtHeight = (ctx: DressingCtx, box: PlacementBox, minY: number): boolean =>
  ctx.clearance.protectedBoxes(box).some((k) => {
    if (!placementsOverlap(box, k)) return false;
    const floorY = groundY(ctx.env, [k.position[0], k.position[2]]);
    return minY < floorY + DOORWAY_CLEAR_M;
  });

const propHeightSpan = (p: WorldVillageProp, spec: ReturnType<typeof propSpecOf>): Xz => {
  if (!spec.hangs) return [p.position[1], p.position[1] + (spec.solidM ?? 1.8)];
  const halfRise = Math.abs(p.riseY ?? 0) * 0.5;
  const [lo, hi] = spec.mountHeightM ?? [DOORWAY_CLEAR_M, 4.5];
  return [p.position[1] - halfRise + lo, p.position[1] + halfRise + hi];
};

const hitsExistingPropAtHeight = (
  ctx: DressingCtx,
  box: PlacementBox,
  [minY, maxY]: Xz,
  overheadSpan: boolean,
): boolean => {
  const expanded = grow(box, PROP_GAP_M);
  return ctx.clearance.blockers(expanded).some(({ prop, box: blocker, spec }) => {
    if (overheadSpan && (prop.asset === 'utility_pole' || prop.asset === 'utility_wire'))
      return false;
    const [pMinY, pMaxY] = propHeightSpan(prop, spec);
    return pMaxY > minY && maxY > pMinY && placementsOverlap(expanded, blocker);
  });
};

const isMountSiteClear = (
  ctx: DressingCtx,
  box: PlacementBox,
  [minY, maxY]: Xz,
  overheadSpan: boolean,
): boolean => {
  if (!isBoxInBounds(ctx.env, box, 2)) return false;
  if (!overheadSpan) {
    const cells = intersectingCells(ctx.env, box);
    if (cells.length === 0 || boxHitsPath(ctx, box, false)) return false;
    if (cells.some((c) => isCellWet(ctx.env, c.idx) || isUrbanRoadwayCellIdx(ctx.env, c.idx))) {
      return false;
    }
  }
  if (hitsKeepClearAtHeight(ctx, box, minY) || hitsMountedMasonry(ctx, box, minY, maxY)) {
    return false;
  }
  return !hitsExistingPropAtHeight(ctx, box, [minY, maxY], overheadSpan);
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
  ctx.clearance.recordGround(box, {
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
  const { kind, half, emitsLight } = propSpecOf(req.asset);
  for (const pose of poses) {
    const box: PlacementBox = {
      position: [round(pose.at[0]), 0, round(pose.at[1])],
      facingDeg: ((pose.facingDeg % 360) + 360) % 360,
      footprint: [half[0] * 2, half[1] * 2],
    };
    const levelY = req.levelY ?? groundY(ctx.env, pose.at);
    const gapM = req.joins ? JOINT_GAP_M : PROP_GAP_M;
    if (!isSiteClear(ctx, box, req.zone ?? 'ground', levelY, gapM, req.flush)) continue;
    if (crowdsFixture(ctx.clearance, req.asset, [box.position[0], box.position[2]])) continue;
    pushProp(
      ctx,
      {
        id: req.id,
        kind,
        asset: req.asset,
        facingDeg: box.facingDeg,
        ...(req.farmDressing ? { farmDressing: req.farmDressing } : {}),
        ...(emitsLight ? { emitsLight } : {}),
      },
      box,
    );
    count(ctx, kind, true);
    return pose;
  }
  if (!req.optional) count(ctx, kind, false);
  return null;
};

type MountRequest = Pick<PropRequest, 'id' | 'asset' | 'levelY'> &
  Pick<WorldVillageProp, 'stretchX' | 'riseY'>;

/** Checks full footprint and height-aware doorway/masonry clearance before mounting a hanging prop. */
export const tryMountProp = (
  ctx: DressingCtx,
  req: MountRequest & { readonly overheadSpan?: true },
  pose: PropPose,
): boolean => {
  const spec = propSpecOf(req.asset);
  const levelY = req.levelY ?? groundY(ctx.env, pose.at);
  const box: PlacementBox = {
    position: [round(pose.at[0]), 0, round(pose.at[1])],
    facingDeg: ((pose.facingDeg % 360) + 360) % 360,
    footprint: [spec.half[0] * 2 * (req.stretchX ?? 1), spec.half[1] * 2],
  };
  const [lo, hi] = spec.mountHeightM ?? [0, 0];
  const halfRise = Math.abs(req.riseY ?? 0) * 0.5;
  const spanY: Xz = [levelY - halfRise + lo, levelY + halfRise + hi];
  if (!isMountSiteClear(ctx, box, spanY, req.overheadSpan === true)) return false;
  mountProp(ctx, { ...req, levelY }, pose);
  return true;
};

/** Fixes a prop to a wall point; it hangs clear of the ground, so nothing has to make way. */
export const mountProp = (
  ctx: DressingCtx,
  req: MountRequest,
  { at, facingDeg }: PropPose,
): void => {
  const { kind, emitsLight } = propSpecOf(req.asset);
  ctx.clearance.recordMount({
    id: req.id,
    kind,
    asset: req.asset,
    position: [round(at[0]), req.levelY ?? groundY(ctx.env, at), round(at[1])],
    facingDeg: ((facingDeg % 360) + 360) % 360,
    scale: 1,
    ...(req.stretchX ? { stretchX: req.stretchX } : {}),
    ...(req.riseY ? { riseY: req.riseY } : {}),
    ...(emitsLight ? { emitsLight } : {}),
  });
  count(ctx, kind, true);
};

/** The block-centre a dressing spot snaps to; every pre-placement check runs on this point. */
export const blockCentre = ([x, z]: Xz): Xz => [Math.floor(x) + 0.5, Math.floor(z) + 0.5];

interface PlantRequest extends Pick<WorldVillageProp, 'id' | 'kind' | 'asset' | 'farmDressing'> {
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
  for (const spot of spots) {
    const [x, z] = blockCentre(spot);
    const box: PlacementBox = { position: [x, 0, z], facingDeg, footprint };
    if (!isSiteClear(ctx, box, 'ground', groundY(ctx.env, [x, z]))) continue;
    pushProp(ctx, { ...plant, facingDeg }, box);
    count(ctx, plant.kind, true);
    return;
  }
};

/** Plants a catalog tree whose crown clears every roof and neighbouring crown. */
export const placeTree = (ctx: DressingCtx, req: TreeRequest, spots: readonly Xz[]): Xz | null => {
  assertVillageTree(ctx.village, ctx.trees, req.asset);
  const ownership = req.farmDressing ? { farmDressing: req.farmDressing } : {};
  const crownM = req.crownM ?? TREE_SPECIES_META[req.asset].minSpreadM / 2;
  for (const spot of spots) {
    const [x, z] = blockCentre(spot);
    const box: PlacementBox = { position: [x, 0, z], facingDeg: 0, footprint: [1, 1] };
    const spacing = Math.max(TREE_SPACING_M, crownM) - 0.05;
    const crowded =
      ctx.clearance
        .buildings(pointBounds([x, z], crownM))
        .some((e) => distToPlacementBox(e.placement, x, z) < crownM) ||
      ctx.clearance
        .trees(pointBounds([x, z], spacing))
        .some(([tx, tz]) => Math.hypot(tx - x, tz - z) < spacing);
    if (crowded || !isSiteClear(ctx, box, req.zone ?? 'ground', groundY(ctx.env, [x, z]))) continue;
    pushProp(ctx, { id: req.id, kind: 'tree', asset: req.asset, facingDeg: 0, ...ownership }, box);
    count(ctx, 'tree', true);
    return [x, z];
  }
  if (!req.optional) count(ctx, 'tree', false);
  return null;
};
