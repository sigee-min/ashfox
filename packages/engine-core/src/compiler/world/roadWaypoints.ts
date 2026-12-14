import { indexPlacements } from './placementIndex';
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

interface Waypoint {
  readonly at: Xz;
  readonly kind: WorldWaypointRef['kind'];
}

const pushUniquePt = (out: Waypoint[], pt: Xz, kind: Waypoint['kind'] = 'anchor'): void => {
  const prev = out[out.length - 1];
  if (prev && Math.hypot(prev.at[0] - pt[0], prev.at[1] - pt[1]) < 0.25) {
    if (kind === 'anchor' && prev.kind === 'point') out[out.length - 1] = { at: pt, kind };
    return;
  }
  out.push({ at: pt, kind });
};

const pushSettlementRef = (
  out: Waypoint[],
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
  out: Waypoint[],
  refs: readonly WorldWaypointRef[],
  settlements: ReadonlyMap<string, WorldCompiledSettlement>,
): Xz[] => {
  if (out.length < 3) return out.map((p) => p.at);
  const first = refs[0]!;
  const last = refs[refs.length - 1]!;
  const start = first.kind === 'anchor' ? settlements.get(first.name) : undefined;
  const end = last.kind === 'anchor' ? settlements.get(last.name) : undefined;
  const head = out[0]!.at;
  const tail = out[out.length - 1]!.at;
  let left = 1;
  let right = out.length - 2;
  while (
    start &&
    left <= right &&
    out[left]!.kind === 'point' &&
    isBacktrackPoint(head, start.at, out[left]!.at, out[left + 1]!.at)
  )
    left++;
  while (
    end &&
    right >= left &&
    out[right]!.kind === 'point' &&
    isBacktrackPoint(tail, end.at, out[right]!.at, right === left ? head : out[right - 1]!.at)
  )
    right--;
  const points = [head];
  for (let i = left; i <= right; i++) points.push(out[i]!.at);
  points.push(tail);
  return points;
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
  const out: Waypoint[] = [];
  refs.forEach((ref, i) => {
    const s = ref.kind === 'anchor' ? settlements.get(ref.name) : undefined;
    if (!s) {
      pushUniquePt(out, centers[i]!, ref.kind);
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
  return pruneEndpointBacktracks(out, refs, settlements);
};

function* roadBuildings(settlements: readonly WorldCompiledSettlement[]) {
  for (const site of settlements) {
    for (const placement of site.placements) yield { site, placement };
  }
}

export const indexRoadBuildings = (settlements: readonly WorldCompiledSettlement[]) =>
  indexPlacements(roadBuildings(settlements), 0);

export const assertWaypointsClearOfBuildings = (
  road: { readonly name: string; readonly span: SourceSpan },
  waypoints: readonly Xz[],
  buildingAt: ReturnType<typeof indexRoadBuildings>,
  file: string,
): void => {
  for (const [x, z] of waypoints) {
    const hit = buildingAt(x, z);
    if (hit)
      failWorldLayout(
        file,
        road.span,
        `road ${road.name} waypoint clear of placed structures`,
        `(${x}, ${z}) inside ${hit.site.name}.${hit.placement.alias}`,
      );
  }
};

const ROAD_MARGIN = 1.35;
const ALIGNMENT_MARGIN = 0.4;
interface BuildingMasks {
  readonly buildings: Uint8Array;
  readonly tightBuildings: Uint8Array;
}

const markPlacementCells = (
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
  s: Pick<WorldCompiledSettlement, 'village'>,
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
  settlements: readonly {
    readonly placements: readonly PlacementBox[];
    readonly village?: WorldCompiledSettlement['village'];
  }[],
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
