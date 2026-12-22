import { streetZone } from '../../../../../library/sdk/language/world';
import type {
  WorldCompiledLane,
  WorldCompiledRoad,
  WorldVillageExclusionMask,
  WorldVillageProp,
} from '../contract';
import {
  contactBox,
  distSegmentToPlacementBox,
  distToPlacementBox,
  placementBounds,
  placementsOverlap,
  placementWorldPoint,
  type PlacementBox,
} from '../footprint';
import type { LandUseView } from '../landUseView';
import { blockCentre } from '../columnGrid';
import { columnLevel, type PlacementResolver } from '../placement';
import { groundGeometry, mountOffset, reserveFixture } from '../placementFacts';
import { growPlacementBox, intersectingCells, PROP_GAP_M, type GridCellHit } from '../siteGeometry';
import { TREE_SCALE_TIERS, type StreetOrCourtyardSpeciesId } from '../treeCatalog';
import {
  boxHitsPath,
  expandBounds,
  pointBounds,
  lampCrowdsTree,
  treeCrownBlocked,
  type createDressingClearance,
} from './clearance';
import { isUrbanRoadwayCell, markStreetTreeGrateCell } from './streetTreeSite';
import { distToSegment2d, type PlannedVillage, type VillageTerrainEnv, type Xz } from './contract';
import { poleClassOf, type PoleCandidate, type PoleZoneKind } from '../streetOccupancy';
import { blocksStreetCrown } from './propCatalog';
import { isUnbuiltGround } from './shell';
import { assertVillageTree, type VillageTreeScope } from './treeUse';

/** Where a prop may stand: `ground` keeps off paving, `paved` may use the plaza, `center` owns it. */
type PropZone = 'ground' | 'paved' | 'center';

export interface PropPose {
  readonly at: Xz;
  readonly facingDeg: number;
}

interface PropRequest extends Pick<WorldVillageProp, 'id' | 'farmDressing' | 'ownerAlias'> {
  readonly asset: string;
  readonly zone?: PropZone;
  /** Ground the prop must stay level with, usually its building's pad. */
  readonly levelY?: number;
  /** A flourish for roomy yards: a lot too tight for it is not a failed request. */
  readonly optional?: true;
  /** Boundary panels and tiled beds butt against each other instead of keeping the usual gap. */
  readonly joins?: true;
  readonly scale?: number;
  /** Stands right against a wall, on any ground the building's own blocks leave open. */
  readonly flush?: true;
}

interface TreeRequest extends Pick<PropRequest, 'id' | 'zone' | 'optional' | 'farmDressing'> {
  readonly asset: StreetOrCourtyardSpeciesId;
}

export interface PoleCandidateEntry extends PoleCandidate {
  readonly req: PropRequest;
  readonly box: PlacementBox;
  readonly contact: PlacementBox;
  readonly zone: PropZone;
  readonly levelY: number;
  readonly gapM: number;
}

export interface DressingCtx {
  readonly resolver: PlacementResolver;
  readonly village: PlannedVillage;
  readonly env: VillageTerrainEnv;
  readonly lanes: readonly WorldCompiledLane[];
  readonly roads: readonly WorldCompiledRoad[];
  readonly landUse: LandUseView;
  readonly clearance: ReturnType<typeof createDressingClearance>['clearance'];
  readonly props: readonly WorldVillageProp[];
  readonly masks: WorldVillageExclusionMask[];
  readonly tally: Map<string, { requested: number; placed: number }>;
  readonly poleCandidates: PoleCandidateEntry[];
  readonly trees: VillageTreeScope;
}

const JOINT_GAP_M = 0;
const WALL_GAP_M = 0.22;
const MAX_PROP_STEP_M = 1;
const DOORWAY_CLEAR_M = 2.4;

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
  columnLevel(env, ...blockCentre(env, [x, z]));

const isBoxInBounds = (env: VillageTerrainEnv, box: PlacementBox, edgeMargin = 2): boolean => {
  const b = placementBounds(box);
  const limit = env.size * 0.5 - edgeMargin;
  return b.minX >= -limit && b.maxX < limit && b.minZ >= -limit && b.maxZ < limit;
};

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
    const solid = growPlacementBox(box, WALL_GAP_M);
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

const isCellSuitable = (
  ctx: DressingCtx,
  cell: GridCellHit,
  zone: PropZone,
  levelY: number,
  checkUrban: boolean,
): boolean => {
  if (isCellWet(ctx.env, cell.idx)) return false;
  if (Math.abs(Math.round(ctx.env.heights[cell.idx]!) - levelY) > MAX_PROP_STEP_M) return false;
  const use = ctx.landUse.sample(cell.cx, cell.cz);
  if (use === 'water' || use === 'wild') return false;
  if (zone === 'center') return true;
  if (checkUrban && isUrbanRoadwayCell(ctx.env, cell.idx)) return false;
  return zone === 'paved' || use !== 'village_plaza';
};

const hasSuitableCells = (
  env: VillageTerrainEnv,
  box: PlacementBox,
  isSuitable: (cell: GridCellHit) => boolean,
): boolean => {
  let found = false;
  for (const cell of intersectingCells(env, box)) {
    if (!isSuitable(cell)) return false;
    found = true;
  }
  return found;
};

const isGroundSuitable = (
  ctx: DressingCtx,
  box: PlacementBox,
  zone: PropZone,
  levelY: number,
): boolean => {
  if (!isBoxInBounds(ctx.env, box, 2)) return false;
  const checkUrban = ctx.village.theme.features.dense_sites && zone !== 'center';
  if (!hasSuitableCells(ctx.env, box, (c) => isCellSuitable(ctx, c, zone, levelY, checkUrban))) {
    return false;
  }
  return zone === 'center' || !boxHitsPath(ctx.clearance, box, true);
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
  const expanded = growPlacementBox(box, gapM);
  return (
    !ctx.clearance.ground(expanded).some((b) => placementsOverlap(expanded, b)) &&
    !hitsMasonry(ctx, box, flush) &&
    isGroundSuitable(ctx, box, zone, levelY)
  );
};

const hitsMountedMasonry = (ctx: DressingCtx, box: PlacementBox, minY: number): boolean => {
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

const isMountSiteClear = (
  ctx: DressingCtx,
  box: PlacementBox,
  minY: number,
  overheadSpan: boolean,
): boolean => {
  if (!isBoxInBounds(ctx.env, box, 2)) return false;
  if (!overheadSpan) {
    if (boxHitsPath(ctx.clearance, box, false)) return false;
    if (
      !hasSuitableCells(
        ctx.env,
        box,
        ({ idx }) => !isCellWet(ctx.env, idx) && !isUrbanRoadwayCell(ctx.env, idx),
      )
    ) {
      return false;
    }
  }
  if (hitsKeepClearAtHeight(ctx, box, minY) || hitsMountedMasonry(ctx, box, minY)) {
    return false;
  }
  return true;
};

const count = (ctx: DressingCtx, kind: string, placed: boolean): void => {
  const row = ctx.tally.get(kind) ?? { requested: 0, placed: 0 };
  row.requested += 1;
  if (placed) row.placed += 1;
  ctx.tally.set(kind, row);
};

const pushProp = (
  ctx: DressingCtx,
  prop: Omit<WorldVillageProp, 'position' | 'scale'>,
  box: PlacementBox,
  scale = 1,
): boolean => {
  const geometry = groundGeometry(ctx.clearance.fixtures, prop.asset, scale);
  if (ctx.resolver.reserveAsset(prop.id, prop.asset, box, geometry, scale)) return false;
  ctx.clearance.recordGround(contactBox(box, geometry), {
    ...prop,
    position: box.position,
    scale,
  });
  return true;
};

const propOwnership = ({ ownerAlias, farmDressing }: PropRequest) => ({
  ...(ownerAlias !== undefined ? { ownerAlias } : {}),
  ...(farmDressing ? { farmDressing } : {}),
});

interface PoleSubmitMeta {
  readonly zoneKind: Exclude<PoleZoneKind, 'explicit'>;
  readonly routeDistanceM?: number;
  readonly zoneId?: string;
  readonly zoneCenter?: Xz;
  readonly zoneRadiusM?: number;
  readonly slotId?: string;
  readonly minSpacingM?: number;
}

/** Submits snapped candidate poses for world-owned street-pole arbitration. */
export const submitPoleCandidates = (
  ctx: DressingCtx,
  req: PropRequest,
  poses: Iterable<PropPose>,
  meta: PoleSubmitMeta,
): void => {
  const spec = ctx.clearance.fixtures[req.asset];
  if (!spec || spec.hangs) return;
  const geometry = groundGeometry(ctx.clearance.fixtures, req.asset, req.scale ?? 1);
  const slotId = meta.slotId ?? `${ctx.village.name}:${req.id}`;
  const zone = req.zone ?? 'ground';
  const gapM = req.joins ? JOINT_GAP_M : PROP_GAP_M;
  let seq = 0;
  for (const pose of poses) {
    const facingDeg = ((pose.facingDeg % 360) + 360) % 360;
    const box = ctx.resolver.ground(pose.at, facingDeg, geometry);
    const contact = contactBox(box, geometry);
    const levelY = req.levelY ?? contact.position[1];
    ctx.poleCandidates.push({
      id: `${ctx.village.name}/${req.id}#${seq++}`,
      asset: req.asset,
      poleClass: 'emitter',
      origin: 'generated',
      zoneKind: meta.zoneKind,
      x: box.position[0],
      z: box.position[2],
      routeDistanceM: meta.routeDistanceM ?? 0,
      slotId,
      ...(meta.zoneId ? { zoneId: meta.zoneId } : {}),
      ...(meta.zoneCenter ? { zoneCenter: meta.zoneCenter } : {}),
      ...(meta.zoneRadiusM !== undefined ? { zoneRadiusM: meta.zoneRadiusM } : {}),
      ...(meta.minSpacingM !== undefined ? { minSpacingM: meta.minSpacingM } : {}),
      source: { file: ctx.village.name, label: req.id },
      req,
      box,
      contact,
      zone,
      levelY,
      gapM,
    });
  }
};

/** Arbitrates all deferred settlement emitter poles through the world-owned spatial index. */
export const commitPoleCandidates = (ctx: DressingCtx): void => {
  if (!ctx.poleCandidates.length) return;
  const slots = new Map<string, { kind: string; optional: boolean; placed: boolean }>();
  for (const c of ctx.poleCandidates) {
    const key = c.slotId ?? c.id;
    if (!slots.has(key)) {
      const kind = ctx.clearance.fixtures[c.asset]!.kind;
      slots.set(key, { kind, optional: Boolean(c.req.optional), placed: false });
    }
  }
  const result = ctx.resolver.streetOccupancy.arbitrate(ctx.poleCandidates, (cand) => {
    if (!isSiteClear(ctx, cand.contact, cand.zone, cand.levelY, cand.gapM, cand.req.flush)) {
      return false;
    }
    if (crowdsTree(ctx, cand.asset, cand.contact)) return false;
    const { kind, emitsLight } = ctx.clearance.fixtures[cand.asset]!;
    return pushProp(
      ctx,
      {
        id: cand.req.id,
        kind,
        asset: cand.asset,
        facingDeg: cand.box.facingDeg,
        ...propOwnership(cand.req),
        ...(emitsLight ? { emitsLight } : {}),
      },
      cand.box,
      cand.req.scale,
    );
  });
  for (const winner of result.accepted) {
    const slot = slots.get(winner.slotId ?? winner.id);
    if (slot) slot.placed = true;
  }
  for (const slot of slots.values()) {
    if (slot.placed || !slot.optional) count(ctx, slot.kind, slot.placed);
  }
  ctx.poleCandidates.length = 0;
};

/** Stands a requested prop on the first clear pose, deferring emitter poles to arbitration. */
export const placeProp = (
  ctx: DressingCtx,
  req: PropRequest,
  poses: Iterable<PropPose>,
): PropPose | null => {
  const { kind, emitsLight } = ctx.clearance.fixtures[req.asset]!;
  if (ctx.clearance.fixtures[req.asset]!.hangs) return null;
  const poleClass = poleClassOf(ctx.clearance.fixtures, req.asset);
  if (poleClass === 'emitter') {
    submitPoleCandidates(ctx, req, poses, {
      zoneKind: 'route',
      slotId: `${ctx.village.name}:${req.id}`,
    });
    return null;
  }
  const geometry = groundGeometry(ctx.clearance.fixtures, req.asset, req.scale ?? 1);
  const extras = {
    ...propOwnership(req),
    ...(emitsLight ? { emitsLight } : {}),
  };
  for (const pose of poses) {
    const facingDeg = ((pose.facingDeg % 360) + 360) % 360;
    const box = ctx.resolver.ground(pose.at, facingDeg, geometry);
    const contact = contactBox(box, geometry);
    const levelY = req.levelY ?? contact.position[1];
    const gapM = req.joins ? JOINT_GAP_M : PROP_GAP_M;
    if (!isSiteClear(ctx, contact, req.zone ?? 'ground', levelY, gapM, req.flush)) continue;
    if (crowdsTree(ctx, req.asset, contact)) continue;
    const signalOccupant =
      poleClass === 'signal'
        ? {
            id: `${ctx.village.name}/${req.id}`,
            asset: req.asset,
            poleClass: 'signal' as const,
            origin: 'generated' as const,
            zoneKind: 'route' as const,
            x: box.position[0],
            z: box.position[2],
            routeDistanceM: 0,
            source: { file: ctx.village.name, label: req.id },
          }
        : undefined;
    if (signalOccupant && ctx.resolver.streetOccupancy.check(signalOccupant)) continue;
    if (
      !pushProp(
        ctx,
        {
          id: req.id,
          kind,
          asset: req.asset,
          facingDeg: box.facingDeg,
          ...extras,
        },
        box,
        req.scale,
      )
    )
      continue;
    if (signalOccupant) ctx.resolver.streetOccupancy.reserve(signalOccupant);
    count(ctx, kind, true);
    return { at: [contact.position[0], contact.position[2]], facingDeg };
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
  const spec = ctx.clearance.fixtures[req.asset]!;
  const levelY = req.levelY ?? groundY(ctx.env, pose.at);
  const box: PlacementBox = {
    position: [pose.at[0], 0, pose.at[1]],
    facingDeg: ((pose.facingDeg % 360) + 360) % 360,
    footprint: [spec.half[0] * 2 * (req.stretchX ?? 1), spec.half[1] * 2],
  };
  const [lo] = spec.mountHeightM ?? [0, 0];
  const halfRise = Math.abs(req.riseY ?? 0) * 0.5;
  if (!isMountSiteClear(ctx, box, levelY - halfRise + lo, req.overheadSpan === true)) return false;
  const { at, facingDeg } = pose;
  const [dx, , dz] = mountOffset(
    groundGeometry(ctx.clearance.fixtures, req.asset, 1),
    box.facingDeg,
    req.stretchX,
  );
  const { kind, emitsLight } = ctx.clearance.fixtures[req.asset]!;
  const prop: WorldVillageProp = {
    id: req.id,
    kind,
    asset: req.asset,
    position: [at[0] - dx, levelY, at[1] - dz],
    facingDeg: ((facingDeg % 360) + 360) % 360,
    scale: 1,
    ...(req.stretchX ? { stretchX: req.stretchX } : {}),
    ...(req.riseY ? { riseY: req.riseY } : {}),
    ...(emitsLight ? { emitsLight } : {}),
  };
  if (reserveFixture(ctx.resolver, ctx.clearance.fixtures, prop, prop.id)) return false;
  ctx.clearance.recordMount(prop);
  count(ctx, kind, true);
  return true;
};

interface PlantRequest extends Pick<WorldVillageProp, 'id' | 'kind' | 'asset' | 'farmDressing'> {
  /** A hedge runs along this heading; a bush is round. */
  readonly alongDeg?: number;
}

/** Plants a bush or hedge length, three blocks across, on the first spot with free ground. */
export const placePlant = (
  ctx: DressingCtx,
  { alongDeg, ...plant }: PlantRequest,
  spots: Iterable<Xz>,
): PropPose | null => {
  const facingDeg = alongDeg ?? 0;
  const footprint: Xz = alongDeg === undefined ? [2.2, 2.2] : [2.8, 1];
  for (const spot of spots) {
    const [x, z] = blockCentre(ctx.env, spot);
    const box: PlacementBox = { position: [x, groundY(ctx.env, [x, z]), z], facingDeg, footprint };
    if (!isSiteClear(ctx, box, 'ground', groundY(ctx.env, [x, z]))) continue;
    if (!pushProp(ctx, { ...plant, facingDeg }, box)) continue;
    count(ctx, plant.kind, true);
    return { at: [x, z], facingDeg };
  }
  return null;
};

const crowdsTree = (ctx: DressingCtx, asset: string, box: PlacementBox): boolean =>
  blocksStreetCrown(ctx.clearance.fixtures[asset]!, 1) &&
  lampCrowdsTree(ctx.clearance, box, PROP_GAP_M);

export const placeTree = (ctx: DressingCtx, req: TreeRequest, spots: Iterable<Xz>): Xz | null => {
  assertVillageTree(ctx.village, ctx.trees, req.asset);
  const ownership = req.farmDressing ? { farmDressing: req.farmDressing } : {};
  const street = ctx.trees.growth.species[req.asset]!.tier === streetZone;
  for (const spot of spots) {
    const [x, z] = blockCentre(ctx.env, spot);
    const width = street ? TREE_SCALE_TIERS.street.pitWidthM : 1;
    const box: PlacementBox = {
      position: [x, groundY(ctx.env, [x, z]), z],
      facingDeg: 0,
      footprint: [width, width],
    };
    const crowded = treeCrownBlocked(ctx.clearance, [x, z], req.asset, PROP_GAP_M);
    if (crowded || !isSiteClear(ctx, box, req.zone ?? 'ground', groundY(ctx.env, [x, z]))) continue;
    if (
      !pushProp(
        ctx,
        { id: req.id, kind: 'tree', asset: req.asset, facingDeg: 0, ...ownership },
        box,
      )
    )
      continue;
    if (street) markStreetTreeGrateCell(ctx.env, [x, z]);
    count(ctx, 'tree', true);
    return [x, z];
  }
  if (!req.optional) count(ctx, 'tree', false);
  return null;
};

export const firstWallWidth = <T>(
  choices: readonly T[],
  turn: number,
  attempt: (asset: T) => number,
): number => {
  for (let i = 0; i < choices.length; i += 1) {
    const width = attempt(choices[(turn + i) % choices.length]!);
    if (width) return width;
  }
  return 0;
};
