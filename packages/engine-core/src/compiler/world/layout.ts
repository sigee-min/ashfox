import { smoothstep } from '@ashfox/internal-contracts';
import {
  WORLD_ROAD_SURFACES,
  type WorldPlacementSpec,
  type WorldSettlementSpec,
  type WorldSourceUnit,
  type WorldWaypointRef,
} from '../../project/world/contract';
import { failWorldBounds, failWorldImport, failWorldLayout } from '../../project/world/parseSpec';
import { isInsideWorldSquare } from '../../project/world/validate';
import type { SourceSpan } from '../../project/source/contract';
import { routeAndGradePath } from './astar';
import type {
  WorldCompiledPlacement,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldStructureCatalog,
} from './contract';
import { isPointInPlacement, placementCorners, placementsOverlap } from './footprint';
import { gridWorldCoord, sampleGridBilinear } from './noise';

/** Hydrology water state road routing reads: river channels plus the lake/sea `waterLevel`. */
interface RoadWater {
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
}

type Xz = readonly [number, number];

/** Road endpoint for a settlement: its pad edge on the side facing `toward`, outside every footprint. */
const settlementEntry = (s: WorldCompiledSettlement, toward: Xz): Xz => {
  const dx = toward[0] - s.at[0];
  const dz = toward[1] - s.at[1];
  const len = Math.hypot(dx, dz);
  if (len < 1e-6) return s.at;
  return [s.at[0] + (dx / len) * s.radius, s.at[1] + (dz / len) * s.radius];
};

const failMissingAnchor = (name: string): never => {
  throw new Error(`Unresolved world waypoint anchor: ${name}`);
};

const refCenter = (
  ref: WorldWaypointRef,
  regions: ReadonlyMap<string, Xz>,
  settlements: ReadonlyMap<string, WorldCompiledSettlement>,
): Xz =>
  ref.kind === 'point'
    ? ref.at
    : (settlements.get(ref.name)?.at ?? regions.get(ref.name) ?? failMissingAnchor(ref.name));

/**
 * Expands authored waypoints into routed waypoints. A settlement anchor becomes its pad-edge
 * entry toward the neighbouring waypoint (one entry and one exit for a `through` settlement),
 * so roads arrive at the settlement edge instead of its centre.
 */
const resolveRoadWaypoints = (
  refs: readonly WorldWaypointRef[],
  regions: ReadonlyMap<string, Xz>,
  settlements: ReadonlyMap<string, WorldCompiledSettlement>,
): Xz[] => {
  const centers = refs.map((r) => refCenter(r, regions, settlements));
  const out: Xz[] = [];
  refs.forEach((ref, i) => {
    const settlement = ref.kind === 'anchor' ? settlements.get(ref.name) : undefined;
    if (!settlement) {
      out.push(centers[i]!);
      return;
    }
    if (settlement.village) {
      out.push(settlement.village.plazaCenter);
      return;
    }
    if (i > 0) out.push(settlementEntry(settlement, centers[i - 1]!));
    if (i < refs.length - 1) out.push(settlementEntry(settlement, centers[i + 1]!));
  });
  return out;
};

const applyPadFlattenDisk = (
  at: readonly [number, number],
  flatRadius: number,
  outerRadius: number,
  padElevation: number,
  heights: Float32Array,
  lockedPads: Uint8Array,
  gridSize: number,
  size: number,
): void => {
  for (let gz = 0; gz < gridSize; gz += 1) {
    const wz = gridWorldCoord(gz, gridSize, size);
    if (Math.abs(wz - at[1]) > outerRadius) continue;
    for (let gx = 0; gx < gridSize; gx += 1) {
      const wx = gridWorldCoord(gx, gridSize, size);
      const dist = Math.hypot(wx - at[0], wz - at[1]);
      if (dist > outerRadius) continue;
      const idx = gz * gridSize + gx;
      if (dist <= flatRadius) {
        heights[idx] = padElevation;
        lockedPads[idx] = 1;
      } else {
        const t = smoothstep(outerRadius, flatRadius, dist);
        heights[idx] = heights[idx]! * (1 - t) + padElevation * t;
      }
    }
  }
};

const resolvePlacement = (
  spec: WorldSettlementSpec,
  p: WorldPlacementSpec,
  padElevation: number,
  structures: WorldStructureCatalog,
  file: string,
): WorldCompiledPlacement => {
  const ref =
    structures.get(p.structure) ??
    failWorldImport(file, p.span, 'resolved structure import', p.structure, [...structures.keys()]);
  return {
    settlement: spec.name,
    structure: ref.id,
    alias: p.alias,
    position: [spec.at[0] + p.offset[0], padElevation + p.offset[1], spec.at[1] + p.offset[2]],
    facingDeg: p.facingDeg,
    footprint: [ref.size[0], ref.size[2]],
    padElevation,
    maxClearanceDelta: 0,
  };
};

/** Fails when two oriented structure footprints overlap or one leaves the terrain square. */
export const assertPlacementLayout = (
  all: readonly { readonly placement: WorldCompiledPlacement; readonly span: SourceSpan }[],
  size: number,
  file: string,
): void => {
  for (let i = 0; i < all.length; i += 1) {
    const a = all[i]!;
    const outside = placementCorners(a.placement).find(
      ([x, z]) => !isInsideWorldSquare(x, z, size),
    );
    if (outside) {
      failWorldBounds(
        file,
        a.span,
        `place ${a.placement.alias} footprint inside the ${size}m terrain square`,
        `corner (${outside[0].toFixed(2)}, ${outside[1].toFixed(2)})`,
      );
    }
    for (let j = 0; j < i; j += 1) {
      const b = all[j]!;
      if (!placementsOverlap(a.placement, b.placement)) continue;
      failWorldLayout(
        file,
        a.span,
        `place ${a.placement.alias} clear of ${b.placement.settlement}.${b.placement.alias}`,
        `overlapping ${a.placement.footprint[0]}x${a.placement.footprint[1]} and ${b.placement.footprint[0]}x${b.placement.footprint[1]} footprints`,
      );
    }
  }
};

const flattenSingleSettlement = (
  spec: WorldSettlementSpec,
  heights: Float32Array,
  lockedPads: Uint8Array,
  gridSize: number,
  size: number,
  seaLevel: number,
  structures: WorldStructureCatalog,
  file: string,
): WorldCompiledSettlement => {
  const rawCenterH = sampleGridBilinear(heights, gridSize, size, spec.at[0], spec.at[1]);
  const padElevation = Math.round(
    spec.flatten.elevation !== undefined
      ? spec.flatten.elevation
      : Math.max(rawCenterH, seaLevel + 2),
  );
  const placements = spec.places.map((p) =>
    resolvePlacement(spec, p, padElevation, structures, file),
  );
  let maxHalfFootprint = 0;
  for (const p of placements) {
    const r =
      Math.hypot(p.position[0] - spec.at[0], p.position[2] - spec.at[1]) +
      Math.hypot(p.footprint[0], p.footprint[1]) * 0.5;
    maxHalfFootprint = Math.max(maxHalfFootprint, r);
  }
  const flatRadius = Math.max(spec.radius, maxHalfFootprint + 2);
  applyPadFlattenDisk(
    spec.at,
    flatRadius,
    flatRadius + spec.flatten.blend,
    padElevation,
    heights,
    lockedPads,
    gridSize,
    size,
  );
  return {
    name: spec.name,
    at: spec.at,
    radius: flatRadius,
    safeZone: Math.max(spec.safeZone, flatRadius),
    padElevation,
    placements,
  };
};

const roadBridgesFor = (source: WorldSourceUnit, roadName: string, roadWidth: number) =>
  source.bridges
    .filter((b) => b.onRoad === roadName)
    .map((b) => ({
      x: b.at[0],
      z: b.at[1],
      span: b.span,
      width: b.width ?? roadWidth,
    }));

const compilePathEntry = (
  item: WorldSourceUnit['roads'][number] | WorldSourceUnit['routes'][number],
  kind: 'road' | 'route',
  anchors: {
    readonly regions: ReadonlyMap<string, Xz>;
    readonly settlements: ReadonlyMap<string, WorldCompiledSettlement>;
    readonly buildings: Uint8Array;
    readonly file: string;
  },
  source: WorldSourceUnit,
  heights: Float32Array,
  roadMask: Float32Array,
  roadSurface: Uint8Array,
  water: RoadWater,
  lockedPads: Uint8Array,
  gridSize: number,
  cellSize: number,
) => {
  const routeKind = 'kind' in item ? item.kind : undefined;
  const waypoints = resolveRoadWaypoints(
    [item.from, ...item.through, item.to],
    anchors.regions,
    anchors.settlements,
  );
  assertWaypointsClearOfBuildings(item, waypoints, anchors.settlements, anchors.file);
  const surfaceIndex = Math.max(0, WORLD_ROAD_SURFACES.indexOf(item.surface));
  const bridges = roadBridgesFor(source, item.name, item.width);
  const routed = routeAndGradePath({
    name: item.name,
    kind,
    ...(routeKind ? { routeKind } : {}),
    waypoints,
    width: item.width,
    maxSlope: item.maxSlope,
    gradeTerrain: routeKind !== 'ferry',
    seaLevel: source.terrain.seaLevel,
    heights,
    roadMask,
    roadSurface,
    surfaceIndex,
    riverMask: water.riverMask,
    waterLevel: water.waterLevel,
    bridges,
    lockedPads,
    buildings: anchors.buildings,
    gridSize,
    size: source.terrain.size,
    cellSize,
  });
  return {
    name: item.name,
    kind,
    ...(routeKind ? { routeKind } : {}),
    surface: item.surface,
    width: item.width,
    maxSlopeLimit: item.maxSlope,
    actualMaxSlope: routed.actualMaxSlope,
    points: routed.points,
  };
};

/** Flattens legacy (non-declarative) settlement pads before hydrology runs. */
export const flattenSettlements = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
  structures: WorldStructureCatalog,
  file: string,
): {
  readonly settlements: readonly (WorldCompiledSettlement | null)[];
  readonly lockedPads: Uint8Array;
} => {
  const lockedPads = new Uint8Array(gridSize * gridSize);
  const settlements = source.settlements.map((s) =>
    s.village
      ? null
      : flattenSingleSettlement(
          s,
          heights,
          lockedPads,
          gridSize,
          source.terrain.size,
          source.terrain.seaLevel,
          structures,
          file,
        ),
  );
  const legacyItems = settlements.flatMap((s, si) =>
    s
      ? s.placements.map((placement, pi) => ({
          placement,
          span: source.settlements[si]!.places[pi]!.span,
        }))
      : [],
  );
  assertPlacementLayout(legacyItems, source.terrain.size, file);
  return { settlements, lockedPads };
};

const assertWaypointsClearOfBuildings = (
  road: { readonly name: string; readonly span: SourceSpan },
  waypoints: readonly Xz[],
  settlements: ReadonlyMap<string, WorldCompiledSettlement>,
  file: string,
): void => {
  for (const [x, z] of waypoints) {
    for (const s of settlements.values()) {
      const hit = s.placements.find((p) => isPointInPlacement(p, x, z));
      if (!hit) continue;
      failWorldLayout(
        file,
        road.span,
        `road ${road.name} waypoint clear of placed structures`,
        `(${x}, ${z}) inside ${s.name}.${hit.alias}`,
      );
    }
  }
};

const markPlacementCells = (
  out: Uint8Array,
  p: WorldCompiledPlacement,
  gridSize: number,
  size: number,
  margin: number,
): void => {
  const reach = Math.hypot(p.footprint[0], p.footprint[1]) * 0.5 + margin;
  for (let gz = 0; gz < gridSize; gz += 1) {
    const wz = gridWorldCoord(gz, gridSize, size);
    if (Math.abs(wz - p.position[2]) > reach) continue;
    for (let gx = 0; gx < gridSize; gx += 1) {
      const wx = gridWorldCoord(gx, gridSize, size);
      if (isPointInPlacement(p, wx, wz, margin)) out[gz * gridSize + gx] = 1;
    }
  }
};

const markFortCells = (
  out: Uint8Array,
  s: WorldCompiledSettlement,
  gridSize: number,
  size: number,
  margin: number,
): void => {
  for (const t of s.village?.fortification?.towers ?? []) {
    markPlacementCells(
      out,
      {
        settlement: s.name,
        structure: 'tower',
        alias: t.id,
        position: [t.pos[0], t.baseY, t.pos[1]],
        facingDeg: 0,
        footprint: [t.radius * 2, t.radius * 2],
        padElevation: t.baseY,
        maxClearanceDelta: 0,
      },
      gridSize,
      size,
      margin,
    );
  }
  for (const w of s.village?.fortification?.wallSegments ?? []) {
    const len = Math.hypot(w.end[0] - w.start[0], w.end[1] - w.start[1]);
    const yaw =
      ((Math.atan2(w.end[0] - w.start[0], w.end[1] - w.start[1]) * 180) / Math.PI + 360) % 360;
    markPlacementCells(
      out,
      {
        settlement: s.name,
        structure: 'wall',
        alias: w.id,
        position: [(w.start[0] + w.end[0]) * 0.5, w.baseY, (w.start[1] + w.end[1]) * 0.5],
        facingDeg: yaw,
        footprint: [w.thickness, len],
        padElevation: w.baseY,
        maxClearanceDelta: 0,
      },
      gridSize,
      size,
      margin,
    );
  }
};

const markSettlementStructures = (
  out: Uint8Array,
  s: WorldCompiledSettlement,
  gridSize: number,
  size: number,
  margin: number,
): void => {
  for (const p of s.placements) markPlacementCells(out, p, gridSize, size, margin);
  for (const b of s.village?.synthBuildings ?? []) {
    markPlacementCells(
      out,
      {
        settlement: s.name,
        structure: b.archetype,
        alias: b.id,
        position: b.position,
        facingDeg: b.facingDeg,
        footprint: b.footprint,
        padElevation: b.baseY,
        maxClearanceDelta: 0,
      },
      gridSize,
      size,
      margin,
    );
  }
  markFortCells(out, s, gridSize, size, margin);
};

/** Grid cells covered by any oriented structure footprint plus `margin`: impassable to road A*. */
const markBuildingCells = (
  settlements: readonly WorldCompiledSettlement[],
  gridSize: number,
  size: number,
  margin: number,
): Uint8Array => {
  const out = new Uint8Array(gridSize * gridSize);
  for (const s of settlements) markSettlementStructures(out, s, gridSize, size, margin);
  return out;
};

/** Routes and 3-band grades all roads and routes around river, lake and sea water. */
export const compileRoadNetwork = (
  source: WorldSourceUnit,
  settlements: readonly WorldCompiledSettlement[],
  lockedPads: Uint8Array,
  heights: Float32Array,
  roadMask: Float32Array,
  roadSurface: Uint8Array,
  water: RoadWater,
  gridSize: number,
  cellSize: number,
  file: string,
): { readonly roads: readonly WorldCompiledRoad[] } => {
  const anchors = {
    regions: new Map<string, Xz>(source.regions.map((r) => [r.name, r.at])),
    settlements: new Map(settlements.map((s) => [s.name, s])),
    buildings: markBuildingCells(settlements, gridSize, source.terrain.size, 1),
    file,
  };

  const roads: WorldCompiledRoad[] = [];
  const entries = [
    ...source.roads.map((item) => ({ item, kind: 'road' as const })),
    ...source.routes.map((item) => ({ item, kind: 'route' as const })),
  ];
  for (const { item, kind } of entries) {
    const road = compilePathEntry(
      item,
      kind,
      anchors,
      source,
      heights,
      roadMask,
      roadSurface,
      water,
      lockedPads,
      gridSize,
      cellSize,
    );
    roads.push(road);
  }
  return { roads };
};
