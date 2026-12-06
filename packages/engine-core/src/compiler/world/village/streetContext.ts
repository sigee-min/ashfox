import type {
  WorldSettlementSpec,
  WorldSourceUnit,
  WorldWaypointRef,
} from '../../../project/world/contract';
import { failWorldLayout } from '../../../project/world/parseSpec';
import { isInsideWorldSquare } from '../../../project/world/validate';
import {
  RIVER_BANK_BUFFER_M,
  clampAboveNeighborWater,
  gridCellIndex,
  isPointDryAndInBounds,
  isRiverChannelCell,
  isWetCell,
  sampleBaseHeight,
  type GateAnchor,
  type StreetBlock,
  type StreetEdge,
  type StreetNode,
  type VillageTerrainEnv,
  type Xz,
} from './contract';

export interface IncomingRoadRef {
  readonly roadName: string;
  readonly dir: Xz;
  readonly width: number;
}

const waypointPos = (ref: WorldWaypointRef, source: WorldSourceUnit): Xz | null => {
  if (ref.kind === 'point') return ref.at;
  return (
    source.settlements.find((it) => it.name === ref.name)?.at ??
    source.regions.find((it) => it.name === ref.name)?.at ??
    null
  );
};

const pushAdjacentRoadDirs = (
  refs: readonly WorldWaypointRef[],
  idx: number,
  roadName: string,
  width: number,
  center: Xz,
  source: WorldSourceUnit,
  out: IncomingRoadRef[],
): void => {
  for (const adj of [refs[idx - 1], refs[idx + 1]]) {
    const pt = adj ? waypointPos(adj, source) : null;
    const len = pt ? Math.hypot(pt[0] - center[0], pt[1] - center[1]) : 0;
    if (!pt || len <= 1e-3) continue;
    out.push({
      roadName,
      dir: [(pt[0] - center[0]) / len, (pt[1] - center[1]) / len],
      width,
    });
  }
};

/** Collects world roads & trails arriving at a settlement to orient gates and avenues. */
export const collectIncomingRoads = (
  source: WorldSourceUnit,
  name: string,
  center: Xz,
): IncomingRoadRef[] => {
  const out: IncomingRoadRef[] = [];
  for (const path of [...source.roads, ...source.routes]) {
    if ('kind' in path && path.kind === 'ferry') continue;
    const refs = [path.from, ...path.through, path.to];
    refs.forEach((cur, i) => {
      if (cur.kind === 'anchor' && cur.name === name) {
        pushAdjacentRoadDirs(refs, i, path.name, path.width, center, source, out);
      }
    });
  }
  return out;
};

const isPlazaRiverSafe = (env: VillageTerrainEnv, wx: number, wz: number): boolean => {
  if (!isPointDryAndInBounds(env, wx, wz, 4)) return false;
  const step = Math.max(1, env.cellSize);
  for (let dz = -RIVER_BANK_BUFFER_M; dz <= RIVER_BANK_BUFFER_M; dz += step) {
    for (let dx = -RIVER_BANK_BUFFER_M; dx <= RIVER_BANK_BUFFER_M; dx += step) {
      if (Math.hypot(dx, dz) > RIVER_BANK_BUFFER_M) continue;
      if (!isInsideWorldSquare(wx + dx, wz + dz, env.size)) continue;
      if (isRiverChannelCell(env, gridCellIndex(env, wx + dx, wz + dz))) return false;
    }
  }
  return true;
};

/** Resolves a dry plaza anchor at or immediately adjacent to the settlement spec coordinates. */
export const resolvePlazaCenter = (
  spec: WorldSettlementSpec,
  env: VillageTerrainEnv,
  file: string,
): Xz => {
  if (isPlazaRiverSafe(env, spec.at[0], spec.at[1])) return spec.at;
  for (let rad = 2; rad <= 28; rad += 2) {
    for (let a = 0; a < 12; a += 1) {
      const ang = (a / 12) * Math.PI * 2;
      const [cx, cz] = [spec.at[0] + Math.cos(ang) * rad, spec.at[1] + Math.sin(ang) * rad];
      if (isPlazaRiverSafe(env, cx, cz)) return [cx, cz];
    }
  }
  if (isPointDryAndInBounds(env, spec.at[0], spec.at[1], 4)) return spec.at;
  return failWorldLayout(
    file,
    spec.village?.buildings[0]?.span ?? {
      start: { offset: 0, line: 1, column: 1 },
      end: { offset: 0, line: 1, column: 1 },
    },
    `dry terrain site near settlement ${spec.name}`,
    `(${spec.at[0]}, ${spec.at[1]})`,
  );
};

/** Resolves an explicit or nearest landmark sightline target for avenue framing. */
export const resolveVistaTarget = (
  source: WorldSourceUnit,
  spec: WorldSettlementSpec,
  plazaCenter: Xz,
): Xz | undefined => {
  const vt = spec.village?.vistaTarget;
  if (vt) {
    if (vt.kind === 'point') return vt.at;
    const lm = source.landmarks.find((l) => l.name === vt.name);
    if (lm) return [lm.at[0], lm.at[2]];
    return source.settlements.find((it) => it.name === vt.name)?.at;
  }
  let best: Xz | undefined;
  let bestDist = Infinity;
  for (const lm of source.landmarks) {
    const d = Math.hypot(lm.at[0] - plazaCenter[0], lm.at[2] - plazaCenter[1]);
    if (d < bestDist && d > 12) {
      bestDist = d;
      best = [lm.at[0], lm.at[2]];
    }
  }
  return best;
};

/** Computes the primary street axis heading (radians) from vista target, road, or slope. */
export const resolveVistaAxisRad = (
  env: VillageTerrainEnv,
  center: Xz,
  incoming: readonly IncomingRoadRef[],
  vistaTarget: Xz | undefined,
): number => {
  if (vistaTarget) return Math.atan2(vistaTarget[0] - center[0], vistaTarget[1] - center[1]);
  if (incoming.length > 0) return Math.atan2(incoming[0]!.dir[0], incoming[0]!.dir[1]);
  const d = 10;
  const gx =
    sampleBaseHeight(env, center[0] + d, center[1]) -
    sampleBaseHeight(env, center[0] - d, center[1]);
  const gz =
    sampleBaseHeight(env, center[0], center[1] + d) -
    sampleBaseHeight(env, center[0], center[1] - d);
  return Math.hypot(gx, gz) > 0.4 ? Math.atan2(-gz, gx) : 0;
};

/** Clamps a 2D world point inside terrain margins snapped to 0.5m increments. */
export const clampPt = (env: VillageTerrainEnv, p: Xz, margin = 4): Xz => {
  const lim = env.size * 0.5 - margin;
  return [
    Math.round(Math.max(-lim, Math.min(lim, p[0])) * 2) / 2,
    Math.round(Math.max(-lim, Math.min(lim, p[1])) * 2) / 2,
  ];
};

/** Clips segment `from -> to` before any river/water cell so rural/cross lanes stay on dry banks. */
export const clipDrySegmentEnd = (
  env: VillageTerrainEnv,
  from: Xz,
  to: Xz,
  minLen = 5.5,
): Xz | null => {
  const dist = Math.hypot(to[0] - from[0], to[1] - from[1]);
  const steps = Math.max(2, Math.ceil(dist / 0.8));
  let lastDry: Xz | null = null;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const pt: Xz = [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t];
    if (!isPointDryAndInBounds(env, pt[0], pt[1], 3)) break;
    lastDry = pt;
  }
  if (!lastDry) return null;
  const trimDist = Math.max(0, Math.hypot(lastDry[0] - from[0], lastDry[1] - from[1]) - 1.5);
  if (trimDist < minLen || dist < 1e-4) return null;
  const scale = trimDist / dist;
  return clampPt(
    env,
    [from[0] + (to[0] - from[0]) * scale, from[1] + (to[1] - from[1]) * scale],
    4,
  );
};

const checkWaterPair = (
  env: VillageTerrainEnv,
  wx: number,
  wz: number,
  ox: number,
  oz: number,
): readonly [Xz, Xz] | null => {
  const [nx, nz] = [wx + ox, wz + oz];
  if (!isInsideWorldSquare(nx, nz, env.size)) return null;
  if (!isWetCell(env, gridCellIndex(env, nx, nz))) return null;
  const mid: Xz = [(wx + nx) * 0.5, (wz + nz) * 0.5];
  const [tx, tz] = [oz !== 0 ? 3 : 0, ox !== 0 ? 3 : 0];
  return [
    [mid[0] - tx, mid[1] - tz],
    [mid[0] + tx, mid[1] + tz],
  ];
};

const scanShoreEdgesAt = (
  env: VillageTerrainEnv,
  wx: number,
  wz: number,
  edges: [Xz, Xz][],
): void => {
  if (!isPointDryAndInBounds(env, wx, wz, 3)) return;
  for (const [ox, oz] of [
    [6, 0],
    [0, 6],
  ] as const) {
    const pair = checkWaterPair(env, wx, wz, ox, oz);
    if (pair) edges.push([pair[0], pair[1]]);
  }
};

/** Samples dry-to-water shore segments around a settlement for harbor quay zoning. */
export const detectWaterShoreEdges = (
  env: VillageTerrainEnv,
  center: Xz,
  radius: number,
): readonly (readonly [Xz, Xz])[] => {
  const edges: [Xz, Xz][] = [];
  const scanR = radius + 14;
  for (let dz = -scanR; dz <= scanR; dz += 6) {
    for (let dx = -scanR; dx <= scanR; dx += 6) {
      if (Math.hypot(dx, dz) <= scanR) scanShoreEdgesAt(env, center[0] + dx, center[1] + dz, edges);
    }
  }
  return edges.slice(0, 18);
};

/** Builds octagonal settlement perimeter vertices and world-road-aligned gate anchors. */
export const buildPerimeterAndGates = (
  center: Xz,
  urbanR: number,
  axisRad: number,
  incoming: readonly IncomingRoadRef[],
  env: VillageTerrainEnv,
  baseElev?: number,
): { readonly perimeter: readonly Xz[]; readonly gates: readonly GateAnchor[] } => {
  const perimeter: Xz[] = Array.from({ length: 8 }, (_, i) => {
    const ang = axisRad + (i / 8) * Math.PI * 2;
    return clampPt(
      env,
      [center[0] + Math.sin(ang) * urbanR, center[1] + Math.cos(ang) * urbanR],
      5,
    );
  });
  const gates: GateAnchor[] = [];
  const usedAngles: number[] = [];
  const findDryGatePt = (dir: Xz): Xz | null => {
    const minR = Math.max(10, urbanR * 0.45);
    for (let r = urbanR; r >= minR; r -= 2.5) {
      const pt = clampPt(env, [center[0] + dir[0] * r, center[1] + dir[1] * r], 6);
      if (isPointDryAndInBounds(env, pt[0], pt[1], 3)) return pt;
    }
    return null;
  };
  const pushGate = (roadName: string, dir: Xz, roadWidth: number) => {
    const ang = Math.atan2(dir[0], dir[1]);
    if (usedAngles.some((a) => Math.abs(Math.atan2(Math.sin(ang - a), Math.cos(ang - a))) < 0.45))
      return;
    const pos = findDryGatePt(dir);
    if (!pos) return;
    const gIdx = gridCellIndex(env, pos[0], pos[1]);
    const rawY = clampAboveNeighborWater(env, gIdx, sampleBaseHeight(env, pos[0], pos[1]));
    const dist = Math.max(1, Math.hypot(pos[0] - center[0], pos[1] - center[1]));
    const clampedY =
      baseElev !== undefined
        ? Math.max(
            baseElev - Math.max(2, Math.round(dist * 0.14)),
            Math.min(baseElev + Math.max(2, Math.round(dist * 0.14)), rawY),
          )
        : rawY;
    const y = Math.round(clampAboveNeighborWater(env, gIdx, clampedY));
    usedAngles.push(ang);
    gates.push({ id: `gate_${gates.length + 1}`, roadName, pos, y, dir, roadWidth });
  };
  for (const r of incoming) pushGate(r.roadName, r.dir, r.width);
  if (gates.length === 0) {
    pushGate('main_north', [Math.sin(axisRad), Math.cos(axisRad)], 4.5);
    pushGate('main_south', [-Math.sin(axisRad), -Math.cos(axisRad)], 4.5);
  }
  return { perimeter, gates };
};

const subdividePolyline = (a: Xz, b: Xz, stepM: number, elbow?: Xz): readonly Xz[] => {
  const verts = elbow ? [a, elbow, b] : [a, b];
  const out: Xz[] = [];
  for (let s = 1; s < verts.length; s += 1) {
    const p = verts[s - 1]!;
    const q = verts[s]!;
    const segs = Math.max(1, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / stepM));
    for (let i = s === 1 ? 0 : 1; i <= segs; i += 1) {
      const t = i / segs;
      out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t] as const);
    }
  }
  return out;
};

/** Constructs a street graph edge with automatic stepped-alley detection on steep gradients. */
export const makeStreetEdge = (
  env: VillageTerrainEnv,
  id: string,
  fromId: string,
  toId: string,
  rank: StreetEdge['rank'],
  width: number,
  a: Xz,
  b: Xz,
  surface: number,
  opts?: {
    readonly allowStepped?: boolean;
    readonly sidewalkWidthM?: number;
    readonly curbHeightM?: number;
    readonly elbow?: Xz;
    readonly startElev?: number;
    readonly endElev?: number;
  },
): StreetEdge => {
  const len = Math.max(1, Math.hypot(b[0] - a[0], b[1] - a[1]));
  const elevA = opts?.startElev ?? sampleBaseHeight(env, a[0], a[1]);
  const elevB = opts?.endElev ?? sampleBaseHeight(env, b[0], b[1]);
  const dh = Math.abs(elevB - elevA);
  const allowStepped = opts?.allowStepped ?? true;
  const stepped = allowStepped && (rank === 'stepped_alley' || (dh >= 2.0 && dh / len > 0.16));
  return {
    id,
    fromId,
    toId,
    rank: stepped && rank !== 'avenue' ? 'stepped_alley' : rank,
    width,
    points: subdividePolyline(a, b, Math.max(1.2, env.cellSize), opts?.elbow),
    surface,
    isStepped: stepped,
  };
};

export interface ExplicitBuildingDisc {
  readonly x: number;
  readonly z: number;
  readonly r: number;
}

const segmentHitsOtherBox = (
  boxes: readonly ExplicitBuildingDisc[],
  a: Xz,
  b: Xz,
  endPos: Xz,
): boolean => {
  const [vx, vz] = [b[0] - a[0], b[1] - a[1]];
  const len2 = vx * vx + vz * vz;
  if (len2 < 1e-4) return false;
  for (const bx of boxes) {
    if (Math.hypot(endPos[0] - bx.x, endPos[1] - bx.z) <= bx.r + 0.5) continue;
    const t = Math.max(0, Math.min(1, ((bx.x - a[0]) * vx + (bx.z - a[1]) * vz) / len2));
    const [px, pz] = [a[0] + vx * t, a[1] + vz * t];
    if (Math.hypot(px - bx.x, pz - bx.z) < bx.r + 1.0) return true;
  }
  return false;
};

const pickClearElbowAround = (
  boxes: readonly ExplicitBuildingDisc[],
  bx: ExplicitBuildingDisc,
  from: Xz,
  to: Xz,
  rx: number,
  rz: number,
  pref: number,
): Xz => {
  for (const pad of [2.8, 5.2]) {
    for (const side of [pref, -pref]) {
      const elbow: Xz = [bx.x + rx * side * (bx.r + pad), bx.z + rz * side * (bx.r + pad)];
      if (
        !segmentHitsOtherBox(boxes, from, elbow, to) &&
        !segmentHitsOtherBox(boxes, elbow, to, to)
      ) {
        return elbow;
      }
    }
  }
  return [bx.x + rx * pref * (bx.r + 4.5), bx.z + rz * pref * (bx.r + 4.5)];
};

/** Picks a perpendicular elbow detour around explicit `place` footprints intersecting a gate avenue. */
export const findGateDetourElbow = (
  boxes: readonly ExplicitBuildingDisc[],
  from: Xz,
  to: Xz,
): Xz | undefined => {
  const [vx, vz] = [to[0] - from[0], to[1] - from[1]];
  const len2 = vx * vx + vz * vz;
  if (len2 < 1e-4) return undefined;
  const len = Math.sqrt(len2);
  const [rx, rz] = [-vz / len, vx / len];
  for (const bx of boxes) {
    if (Math.hypot(to[0] - bx.x, to[1] - bx.z) <= bx.r + 0.5) continue;
    const t = Math.max(0, Math.min(1, ((bx.x - from[0]) * vx + (bx.z - from[1]) * vz) / len2));
    const [px, pz] = [from[0] + vx * t, from[1] + vz * t];
    if (Math.hypot(px - bx.x, pz - bx.z) >= bx.r + 1.4) continue;
    const pref = (px - bx.x) * rx + (pz - bx.z) * rz >= 0 ? 1 : -1;
    return pickClearElbowAround(boxes, bx, from, to, rx, rz, pref);
  }
  return undefined;
};

/** Constructs a polygon block enclosed by streets if its centroid lies on dry ground. */
export const makeBlock = (
  env: VillageTerrainEnv,
  id: string,
  kind: StreetBlock['kind'],
  polygon: readonly Xz[],
  frontageEdges: readonly (readonly [Xz, Xz])[],
  plazaCenter: Xz,
  plazaRadius: number,
  waterEdges: readonly (readonly [Xz, Xz])[],
  outsideGate: boolean,
  nearAvenue: boolean,
  baseElev: number,
): StreetBlock | null => {
  const n = Math.max(1, polygon.length);
  const center: Xz = [
    polygon.reduce((s, p) => s + p[0], 0) / n,
    polygon.reduce((s, p) => s + p[1], 0) / n,
  ];
  if (!isPointDryAndInBounds(env, center[0], center[1], 3)) return null;
  const elev = Math.round(sampleBaseHeight(env, center[0], center[1]));
  const nearWater = waterEdges.some(
    ([a, b]) => Math.hypot(center[0] - (a[0] + b[0]) * 0.5, center[1] - (a[1] + b[1]) * 0.5) <= 22,
  );
  return {
    id,
    kind,
    polygon,
    frontageEdges,
    center,
    elevation: elev,
    nearWater,
    nearPlaza:
      Math.hypot(center[0] - plazaCenter[0], center[1] - plazaCenter[1]) <= plazaRadius + 16,
    nearAvenue,
    outsideGate,
    prominence: elev - baseElev,
    districtRole: outsideGate ? 'outskirts_farmland' : 'artisan_residential',
  };
};

/** Constructs a quantized-elevation street node. */
export const makeNode = (
  env: VillageTerrainEnv,
  id: string,
  pos: Xz,
  kind: StreetNode['kind'],
): StreetNode => ({
  id,
  pos,
  elevation: Math.round(sampleBaseHeight(env, pos[0], pos[1])),
  kind,
});
