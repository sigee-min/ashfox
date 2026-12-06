import type { SourceSpan } from '../../project/source/contract';
import type { WorldSourceUnit, WorldWaypointRef } from '../../project/world/contract';
import { failWorldLayout } from '../../project/world/parseSpec';
import type { WorldCompiledPlacement, WorldCompiledSettlement, WorldGatePortal } from './contract';
import { isPointInPlacement } from './footprint';
import { gridWorldCoord, sampleGridBilinear } from './noise';
import { worldGridIndex } from './walkability';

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
  bridges: readonly { readonly x: number; readonly z: number; readonly width: number }[],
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

const pruneEndpointBacktracks = (
  out: Xz[],
  refs: readonly WorldWaypointRef[],
  settlements: ReadonlyMap<string, WorldCompiledSettlement>,
): void => {
  const s0 = refs[0]?.kind === 'anchor' ? settlements.get(refs[0].name) : undefined;
  if (
    s0 &&
    out.length >= 3 &&
    refs[1]?.kind === 'point' &&
    isBacktrackPoint(out[0]!, s0.at, out[1]!, out[2]!)
  ) {
    out.splice(1, 1);
  }
  const last = refs.length - 1;
  const s1 = refs[last]?.kind === 'anchor' ? settlements.get(refs[last].name) : undefined;
  if (s1 && out.length >= 3 && refs[last - 1]?.kind === 'point') {
    const n = out.length;
    if (isBacktrackPoint(out[n - 1]!, s1.at, out[n - 2]!, out[n - 3]!)) out.splice(n - 2, 1);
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

/** Marks cells covered by any building, synthesized structure, tower, or wall segment. */
export const markBuildingCells = (
  settlements: readonly WorldCompiledSettlement[],
  gridSize: number,
  size: number,
  margin: number,
): Uint8Array => {
  const out = new Uint8Array(gridSize * gridSize);
  for (const s of settlements) {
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
  }
  return out;
};

const stampDiskMask = (
  mask: Uint8Array,
  wx: number,
  wz: number,
  rad: number,
  value: 0 | 1,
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
      if (Math.hypot(x - wx, z - wz) <= rad) mask[gz * gridSize + gx] = value;
    }
  }
};

/** Marks cells within 1.5m of POIs / cave mouths / landmarks as repelled from road centerlines. */
export const buildPoiRepulsion = (
  source: WorldSourceUnit,
  waypoints: readonly Xz[],
  gridSize: number,
): Uint8Array => {
  const mask = new Uint8Array(gridSize * gridSize);
  const size = source.terrain.size;
  for (const p of source.pois) stampDiskMask(mask, p.at[0], p.at[2], 1.5, 1, gridSize, size);
  for (const c of source.caves)
    stampDiskMask(mask, c.entrance[0], c.entrance[2], c.radius + 2, 1, gridSize, size);
  for (const l of source.landmarks) stampDiskMask(mask, l.at[0], l.at[1], 2.0, 1, gridSize, size);
  for (const wp of waypoints) stampDiskMask(mask, wp[0], wp[1], 2.8, 0, gridSize, size);
  return mask;
};

interface RoadPath2d {
  readonly pts2d: readonly Xz[];
  readonly width: number;
  readonly grade: boolean;
}

interface JunctionPt {
  readonly x: number;
  readonly z: number;
  readonly rad: number;
}

const collectPairJunctions = (a: RoadPath2d, b: RoadPath2d, joints: JunctionPt[]): void => {
  const rad = Math.max(a.width, b.width);
  const hitDist = rad * 0.85;
  for (let ia = 2; ia < a.pts2d.length - 2; ia += 2) {
    const pa = a.pts2d[ia]!;
    for (let ib = 2; ib < b.pts2d.length - 2; ib += 2) {
      const pb = b.pts2d[ib]!;
      if (Math.hypot(pa[0] - pb[0], pa[1] - pb[1]) > hitDist) continue;
      const [jx, jz] = [(pa[0] + pb[0]) * 0.5, (pa[1] + pb[1]) * 0.5];
      if (!joints.some((k) => Math.hypot(k.x - jx, k.z - jz) < Math.max(8, k.rad + rad + 6))) {
        joints.push({ x: jx, z: jz, rad });
      }
      break;
    }
  }
};

const stampPlateauDisk = (
  jt: JunctionPt,
  heights: Float32Array,
  waterLevel: Float32Array,
  riverMask: Float32Array,
  floodFloor: Float32Array | undefined,
  lockedPads: Uint8Array,
  gridSize: number,
  size: number,
  cellSize: number,
  seaLevel: number,
): void => {
  const cIdx = worldGridIndex({ gridSize, size, cellSize }, jt.x, jt.z);
  if (
    riverMask[cIdx]! >= 0.15 ||
    waterLevel[cIdx]! > heights[cIdx]! + 0.05 ||
    heights[cIdx]! <= seaLevel
  ) {
    return;
  }
  const jy = Math.max(
    floodFloor?.[cIdx] ?? seaLevel + 0.88,
    sampleGridBilinear(heights, gridSize, size, jt.x, jt.z),
  );
  const half = size * 0.5;
  const rc = Math.ceil(jt.rad / cellSize);
  const cx = Math.max(0, Math.min(gridSize - 1, Math.round((jt.x + half) / cellSize)));
  const cz = Math.max(0, Math.min(gridSize - 1, Math.round((jt.z + half) / cellSize)));
  for (let gz = Math.max(0, cz - rc); gz <= Math.min(gridSize - 1, cz + rc); gz += 1) {
    const wz = gridWorldCoord(gz, gridSize, size);
    for (let gx = Math.max(0, cx - rc); gx <= Math.min(gridSize - 1, cx + rc); gx += 1) {
      const wx = gridWorldCoord(gx, gridSize, size);
      if (Math.hypot(wx - jt.x, wz - jt.z) > jt.rad) continue;
      const idx = gz * gridSize + gx;
      if (riverMask[idx]! >= 0.15 || waterLevel[idx]! > heights[idx]! + 0.05 || lockedPads[idx]) {
        continue;
      }
      heights[idx] = jy;
      lockedPads[idx] = 1;
    }
  }
};

/** Flattens & locks horizontal plateaus at non-ferry road-road intersections before vertical grading. */
export const lockJunctionPlateaus = (
  paths: readonly RoadPath2d[],
  heights: Float32Array,
  waterLevel: Float32Array,
  riverMask: Float32Array,
  floodFloor: Float32Array | undefined,
  lockedPads: Uint8Array,
  gridSize: number,
  size: number,
  cellSize: number,
  seaLevel: number,
): void => {
  const joints: JunctionPt[] = [];
  for (let i = 0; i < paths.length; i += 1) {
    if (!paths[i]!.grade) continue;
    for (let j = i + 1; j < paths.length; j += 1) {
      if (paths[j]!.grade) collectPairJunctions(paths[i]!, paths[j]!, joints);
    }
  }
  for (const jt of joints) {
    stampPlateauDisk(
      jt,
      heights,
      waterLevel,
      riverMask,
      floodFloor,
      lockedPads,
      gridSize,
      size,
      cellSize,
      seaLevel,
    );
  }
};
