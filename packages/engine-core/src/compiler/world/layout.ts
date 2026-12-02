import { smoothstep } from '../../math/scalar';
import {
  WORLD_ROAD_SURFACES,
  type WorldSettlementSpec,
  type WorldSourceUnit,
  type WorldWaypointRef,
} from '../../project/world/contract';
import { routeAndGradePath } from './astar';
import type {
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldRiver,
  WorldRoadCrossing,
} from './contract';
import { gridWorldCoord, sampleGridBilinear } from './noise';

const resolveWaypointPos = (
  ref: WorldWaypointRef,
  anchors: ReadonlyMap<string, readonly [number, number]>,
): readonly [number, number] => (ref.kind === 'point' ? ref.at : (anchors.get(ref.name) ?? [0, 0]));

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

const flattenSingleSettlement = (
  spec: WorldSettlementSpec,
  heights: Float32Array,
  lockedPads: Uint8Array,
  gridSize: number,
  size: number,
  seaLevel: number,
): WorldCompiledSettlement => {
  const rawCenterH = sampleGridBilinear(heights, gridSize, size, spec.at[0], spec.at[1]);
  const padElevation = Math.round(
    spec.flatten.elevation !== undefined
      ? spec.flatten.elevation
      : Math.max(rawCenterH, seaLevel + 2),
  );
  let maxHalfFootprint = 0;
  for (const p of spec.places) {
    const r =
      Math.hypot(p.offset[0], p.offset[2]) + Math.hypot(p.footprint[0], p.footprint[1]) * 0.5;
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
  const placements = spec.places.map((p) => ({
    settlement: spec.name,
    structure: p.structure,
    alias: p.alias,
    position: [
      spec.at[0] + p.offset[0],
      padElevation + p.offset[1],
      spec.at[1] + p.offset[2],
    ] as const,
    facingDeg: p.facingDeg,
    footprint: p.footprint,
    padElevation,
    maxClearanceDelta: 0,
  }));
  return {
    name: spec.name,
    at: spec.at,
    radius: flatRadius,
    safeZone: Math.max(spec.safeZone, flatRadius),
    padElevation,
    placements,
  };
};

const compilePathEntry = (
  item: WorldSourceUnit['roads'][number] | WorldSourceUnit['routes'][number],
  kind: 'road' | 'route',
  anchors: ReadonlyMap<string, readonly [number, number]>,
  source: WorldSourceUnit,
  heights: Float32Array,
  roadMask: Float32Array,
  roadSurface: Uint8Array,
  riverMask: Float32Array,
  rivers: readonly WorldRiver[],
  lockedPads: Uint8Array,
  gridSize: number,
  cellSize: number,
) => {
  const routeKind = 'kind' in item ? item.kind : undefined;
  const waypoints = [item.from, ...item.through, item.to].map((w) =>
    resolveWaypointPos(w, anchors),
  );
  const surfaceIndex = Math.max(0, WORLD_ROAD_SURFACES.indexOf(item.surface));
  const bridges = source.bridges
    .filter((b) => b.onRoad === item.name)
    .map((b) => ({
      x: b.at[0],
      z: b.at[1],
      halfSpan: b.span * 0.5,
      halfWidth: (b.width ?? item.width) * 0.5,
    }));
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
    riverMask,
    rivers,
    bridges,
    lockedPads,
    gridSize,
    size: source.terrain.size,
    cellSize,
  });
  const road: WorldCompiledRoad = {
    name: item.name,
    kind,
    ...(routeKind ? { routeKind } : {}),
    surface: item.surface,
    width: item.width,
    maxSlopeLimit: item.maxSlope,
    actualMaxSlope: routed.actualMaxSlope,
    points: routed.points,
  };
  return { road, crossings: routed.crossings };
};

/** Flattens settlement pads and returns compiled settlements plus locked pad grid mask. */
export const flattenSettlements = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
): {
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly lockedPads: Uint8Array;
} => {
  const lockedPads = new Uint8Array(gridSize * gridSize);
  const settlements = source.settlements.map((s) =>
    flattenSingleSettlement(
      s,
      heights,
      lockedPads,
      gridSize,
      source.terrain.size,
      source.terrain.seaLevel,
    ),
  );
  return { settlements, lockedPads };
};

/** Routes and 3-band grades all roads and routes with river-crossing metadata. */
export const compileRoadNetwork = (
  source: WorldSourceUnit,
  settlements: readonly WorldCompiledSettlement[],
  lockedPads: Uint8Array,
  heights: Float32Array,
  roadMask: Float32Array,
  roadSurface: Uint8Array,
  riverMask: Float32Array,
  rivers: readonly WorldRiver[],
  gridSize: number,
  cellSize: number,
): {
  readonly roads: readonly WorldCompiledRoad[];
  readonly crossings: readonly WorldRoadCrossing[];
} => {
  const anchors = new Map<string, readonly [number, number]>();
  for (const r of source.regions) anchors.set(r.name, r.at);
  for (const s of settlements) anchors.set(s.name, s.at);

  const roads: WorldCompiledRoad[] = [];
  const crossings: WorldRoadCrossing[] = [];
  const entries = [
    ...source.roads.map((item) => ({ item, kind: 'road' as const })),
    ...source.routes.map((item) => ({ item, kind: 'route' as const })),
  ];
  for (const { item, kind } of entries) {
    const res = compilePathEntry(
      item,
      kind,
      anchors,
      source,
      heights,
      roadMask,
      roadSurface,
      riverMask,
      rivers,
      lockedPads,
      gridSize,
      cellSize,
    );
    roads.push(res.road);
    crossings.push(...res.crossings);
  }
  return { roads, crossings };
};
