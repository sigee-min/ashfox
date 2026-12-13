import type { SourceSpan } from '../../project/source/contract';
import type { WorldSourceUnit, WorldWaypointRef } from '../../project/world/contract';
import { failWorldLayout } from '../../project/world/parseSpec';
import type { WorldCompiledSettlement } from './contract';
import type { WorldGatePortal } from './contractCivil';
import { isPointInPlacement, placementBounds, type PlacementBox } from './footprint';
import { gridWorldCoord } from './noise';

export type Xz = readonly [number, number];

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

const closestIndexFrom = (pts2d: readonly Xz[], wp: Xz, from: number): number => {
  let bestIdx = from;
  let bestDist = Infinity;
  for (let i = from; i < pts2d.length; i += 1) {
    const d = Math.hypot(pts2d[i]![0] - wp[0], pts2d[i]![1] - wp[1]);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return bestIdx;
};

const findLegForPoint = (pts2d: readonly Xz[], waypoints: readonly Xz[], target: Xz): number => {
  const wpIndices: number[] = [0];
  let cursor = 0;
  for (let w = 1; w < waypoints.length - 1; w += 1) {
    cursor = closestIndexFrom(pts2d, waypoints[w]!, cursor);
    wpIndices.push(cursor);
  }
  wpIndices.push(pts2d.length - 1);
  const bestP = closestIndexFrom(pts2d, target, 0);
  for (let w = 0; w < wpIndices.length - 1; w += 1) {
    if (bestP <= wpIndices[w + 1]!) return w;
  }
  return Math.max(0, waypoints.length - 2);
};

/** Inserts any missed authored `bridge` waypoints into the nearest leg along `pts2d`; returns `null` when none missed. */
export const insertMissedBridgeWaypoints = (
  pts2d: readonly Xz[],
  waypoints: readonly Xz[],
  bridges: readonly {
    readonly x: number;
    readonly z: number;
    readonly width: number;
  }[],
): Xz[] | null => {
  const out = [...waypoints];
  let changed = false;
  for (const b of bridges) {
    const minD = pts2d.reduce(
      (best, p) => Math.min(best, Math.hypot(p[0] - b.x, p[1] - b.z)),
      Infinity,
    );
    if (minD <= Math.max(2.0, b.width * 0.4)) continue;
    const leg = findLegForPoint(pts2d, out, [b.x, b.z]);
    out.splice(leg + 1, 0, [b.x, b.z]);
    changed = true;
  }
  return changed ? out : null;
};

const pickBestGate = (
  s: WorldCompiledSettlement,
  roadName: string,
  toward: Xz,
): WorldGatePortal | undefined => {
  const gates = s.gates ?? [];
  if (gates.length === 0) return undefined;
  const dx = toward[0] - s.at[0];
  const dz = toward[1] - s.at[1];
  const len = Math.hypot(dx, dz);
  if (len < 1e-4) {
    return gates.find((g) => g.roadName === roadName) ?? gates[0];
  }
  const ux = dx / len;
  const uz = dz / len;
  let best = gates[0]!;
  let bestScore = -Infinity;
  for (const g of gates) {
    const align = ux * g.outwardDir[0] + uz * g.outwardDir[1];
    const bonus = g.roadName === roadName ? 0.35 : 0;
    const score = align + bonus;
    if (score > bestScore) {
      bestScore = score;
      best = g;
    }
  }
  return best;
};

const gateXz = (g: WorldGatePortal): Xz => [g.position[0], g.position[2]];

const pushUniquePt = (out: Xz[], pt: Xz): void => {
  const prev = out[out.length - 1];
  if (prev && Math.hypot(prev[0] - pt[0], prev[1] - pt[1]) < 0.25) return;
  out.push(pt);
};

const pushSettlementRef = (
  out: Xz[],
  s: WorldCompiledSettlement,
  roadName: string,
  prevCenter: Xz | undefined,
  nextCenter: Xz | undefined,
  isFerry: boolean,
): void => {
  if (isFerry && s.village?.quays?.length) {
    const q = s.village.quays[0]!;
    pushUniquePt(out, [(q.start[0] + q.end[0]) * 0.5, (q.start[1] + q.end[1]) * 0.5]);
    return;
  }
  const fallback = s.village?.plazaCenter ?? s.at;
  if (prevCenter) {
    const entry = pickBestGate(s, roadName, prevCenter);
    pushUniquePt(out, entry ? gateXz(entry) : fallback);
  }
  if (prevCenter && nextCenter) pushUniquePt(out, fallback);
  if (nextCenter) {
    const exit = pickBestGate(s, roadName, nextCenter);
    pushUniquePt(out, exit ? gateXz(exit) : fallback);
  }
};

const isBacktrackPoint = (gate: Xz, sCenter: Xz, pt: Xz, other: Xz): boolean => {
  const gDist = Math.hypot(gate[0] - sCenter[0], gate[1] - sCenter[1]);
  const pDist = Math.hypot(pt[0] - sCenter[0], pt[1] - sCenter[1]);
  if (pDist > gDist + 1.0) return false;
  return (pt[0] - gate[0]) * (other[0] - pt[0]) + (pt[1] - gate[1]) * (other[1] - pt[1]) < 0;
};

/** Drops authored points inside an end settlement that would turn the road back past its gate. */
const pruneEndpointBacktracks = (
  out: Xz[],
  refs: readonly WorldWaypointRef[],
  settlements: ReadonlyMap<string, WorldCompiledSettlement>,
): void => {
  const through = refs.filter((r) => r.kind === 'point').length;
  const s0 = refs[0]?.kind === 'anchor' ? settlements.get(refs[0].name) : undefined;
  for (let k = 0; s0 && k < through && out.length >= 3; k += 1) {
    if (refs[k + 1]?.kind !== 'point' || !isBacktrackPoint(out[0]!, s0.at, out[1]!, out[2]!)) break;
    out.splice(1, 1);
  }
  const last = refs.length - 1;
  const s1 = refs[last]?.kind === 'anchor' ? settlements.get(refs[last].name) : undefined;
  for (let k = 0; s1 && k < through && out.length >= 3; k += 1) {
    const n = out.length;
    if (refs[last - 1 - k]?.kind !== 'point') break;
    if (!isBacktrackPoint(out[n - 1]!, s1.at, out[n - 2]!, out[n - 3]!)) break;
    out.splice(n - 2, 1);
  }
};

/**
 * Resolves settlement anchors onto best-facing Gate Portals `(x, y, z)` along `outwardDir`.
 */
export const resolveRoadWaypoints = (
  refs: readonly WorldWaypointRef[],
  roadName: string,
  regions: ReadonlyMap<string, Xz>,
  settlements: ReadonlyMap<string, WorldCompiledSettlement>,
  isFerry: boolean,
): Xz[] => {
  const centers = refs.map((r) => refCenter(r, regions, settlements));
  const out: Xz[] = [];
  refs.forEach((ref, i) => {
    const s = ref.kind === 'anchor' ? settlements.get(ref.name) : undefined;
    if (!s) {
      pushUniquePt(out, centers[i]!);
      return;
    }
    pushSettlementRef(
      out,
      s,
      roadName,
      i > 0 ? centers[i - 1] : undefined,
      i < refs.length - 1 ? centers[i + 1] : undefined,
      isFerry,
    );
  });
  pruneEndpointBacktracks(out, refs, settlements);
  return out;
};

/** Fails cleanly if any resolved road waypoint lands inside an authored building footprint. */
export const assertWaypointsClearOfBuildings = (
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

const ROAD_MARGIN = 1.35;
const ALIGNMENT_MARGIN = 0.4;
interface BuildingMasks {
  readonly buildings: Uint8Array;
  readonly tightBuildings: Uint8Array;
}

export const markPlacementCells = (
  out: BuildingMasks,
  p: PlacementBox,
  gridSize: number,
  size: number,
): void => {
  // Pad in local space before rotating so the outer corners survive the broad phase.
  const bounds = placementBounds({
    position: p.position,
    facingDeg: p.facingDeg,
    footprint: [p.footprint[0] + 2 * ROAD_MARGIN, p.footprint[1] + 2 * ROAD_MARGIN],
  });
  const grid = (v: number) => ((v + size / 2) * (gridSize - 1)) / size;
  const x0 = Math.max(0, Math.floor(grid(bounds.minX)));
  const x1 = Math.min(gridSize - 1, Math.ceil(grid(bounds.maxX)));
  const z0 = Math.max(0, Math.floor(grid(bounds.minZ)));
  const z1 = Math.min(gridSize - 1, Math.ceil(grid(bounds.maxZ)));
  for (let gz = z0; gz <= z1; gz += 1) {
    const wz = gridWorldCoord(gz, gridSize, size);
    for (let gx = x0; gx <= x1; gx += 1) {
      const wx = gridWorldCoord(gx, gridSize, size);
      if (!isPointInPlacement(p, wx, wz, ROAD_MARGIN)) continue;
      const index = gz * gridSize + gx;
      out.buildings[index] = 1;
      if (isPointInPlacement(p, wx, wz, ALIGNMENT_MARGIN)) out.tightBuildings[index] = 1;
    }
  }
};

const markFortCells = (
  out: BuildingMasks,
  s: WorldCompiledSettlement,
  gridSize: number,
  size: number,
): void => {
  for (const t of s.village?.fortification?.towers ?? []) {
    markPlacementCells(
      out,
      {
        position: [t.pos[0], t.baseY, t.pos[1]],
        facingDeg: 0,
        footprint: [t.radius * 2, t.radius * 2],
      },
      gridSize,
      size,
    );
  }
  for (const w of s.village?.fortification?.wallSegments ?? []) {
    const len = Math.hypot(w.end[0] - w.start[0], w.end[1] - w.start[1]);
    const yaw =
      ((Math.atan2(w.end[0] - w.start[0], w.end[1] - w.start[1]) * 180) / Math.PI + 360) % 360;
    markPlacementCells(
      out,
      {
        position: [(w.start[0] + w.end[0]) * 0.5, w.baseY, (w.start[1] + w.end[1]) * 0.5],
        facingDeg: yaw,
        footprint: [w.thickness, len],
      },
      gridSize,
      size,
    );
  }
};

/** Marks cells covered by any placed structure, tower, or wall segment. */
export const markBuildingCells = (
  settlements: readonly WorldCompiledSettlement[],
  gridSize: number,
  size: number,
): BuildingMasks => {
  const out = {
    buildings: new Uint8Array(gridSize * gridSize),
    tightBuildings: new Uint8Array(gridSize * gridSize),
  };
  for (const s of settlements) {
    for (const p of s.placements) markPlacementCells(out, p, gridSize, size);
    markFortCells(out, s, gridSize, size);
  }
  return out;
};

const visitDisk = (
  visit: (index: number) => void,
  wx: number,
  wz: number,
  rad: number,
  gridSize: number,
  size: number,
): void => {
  const half = size * 0.5;
  const cellSize = size / (gridSize - 1);
  const rCells = Math.ceil(rad / cellSize);
  const cx = Math.max(0, Math.min(gridSize - 1, Math.round((wx + half) / cellSize)));
  const cz = Math.max(0, Math.min(gridSize - 1, Math.round((wz + half) / cellSize)));
  for (let gz = Math.max(0, cz - rCells); gz <= Math.min(gridSize - 1, cz + rCells); gz += 1) {
    const z = gridWorldCoord(gz, gridSize, size);
    for (let gx = Math.max(0, cx - rCells); gx <= Math.min(gridSize - 1, cx + rCells); gx += 1) {
      const x = gridWorldCoord(gx, gridSize, size);
      if (Math.hypot(x - wx, z - wz) <= rad) visit(gz * gridSize + gx);
    }
  }
};

/** Rasterize once per network. Only exemptions overlapping a repeller survive routing. */
export const createRoadRepulsion = (source: WorldSourceUnit, gridSize: number) => {
  const size = source.terrain.size;
  const empty = () => false;
  if (!source.pois.length && !source.caves.length && !source.landmarks.length) return () => empty;
  const mask = new Uint8Array(gridSize * gridSize);
  const mark = (index: number) => {
    mask[index] = 1;
  };
  for (const p of source.pois) visitDisk(mark, p.at[0], p.at[2], 1.5, gridSize, size);
  for (const c of source.caves)
    visitDisk(mark, c.entrance[0], c.entrance[2], c.radius + 2, gridSize, size);
  for (const l of source.landmarks) visitDisk(mark, l.at[0], l.at[1], 2, gridSize, size);
  const repelled = (index: number) => mask[index] === 1;
  return (waypoints: readonly Xz[]) => {
    const exempt = new Set<number>();
    const clear = (index: number) => {
      if (repelled(index)) exempt.add(index);
    };
    for (const [x, z] of waypoints) visitDisk(clear, x, z, 2.8, gridSize, size);
    return exempt.size ? (index: number) => repelled(index) && !exempt.has(index) : repelled;
  };
};
