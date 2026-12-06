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
  snapCardinalDeg,
  snapCardinalDir,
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

/** Resolves a dry integer Z² plaza anchor at or immediately adjacent to the settlement spec. */
export const resolvePlazaCenter = (
  spec: WorldSettlementSpec,
  env: VillageTerrainEnv,
  file: string,
): Xz => {
  const [sx, sz] = [Math.round(spec.at[0]), Math.round(spec.at[1])];
  if (isPlazaRiverSafe(env, sx, sz)) return [sx, sz];
  for (let rad = 2; rad <= 28; rad += 2) {
    for (let a = 0; a < 12; a += 1) {
      const ang = (a / 12) * Math.PI * 2;
      const [cx, cz] = [Math.round(sx + Math.cos(ang) * rad), Math.round(sz + Math.sin(ang) * rad)];
      if (isPlazaRiverSafe(env, cx, cz)) return [cx, cz];
    }
  }
  if (isPointDryAndInBounds(env, sx, sz, 4)) return [sx, sz];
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

/** Computes the cardinal street axis heading (radians, exact multiple of pi/2). */
export const resolveVistaAxisRad = (
  env: VillageTerrainEnv,
  center: Xz,
  incoming: readonly IncomingRoadRef[],
  vistaTarget: Xz | undefined,
): number => {
  let rawRad = 0;
  if (vistaTarget) rawRad = Math.atan2(vistaTarget[0] - center[0], vistaTarget[1] - center[1]);
  else if (incoming.length > 0) rawRad = Math.atan2(incoming[0]!.dir[0], incoming[0]!.dir[1]);
  else {
    const d = 10;
    const gx =
      sampleBaseHeight(env, center[0] + d, center[1]) -
      sampleBaseHeight(env, center[0] - d, center[1]);
    const gz =
      sampleBaseHeight(env, center[0], center[1] + d) -
      sampleBaseHeight(env, center[0], center[1] - d);
    if (Math.hypot(gx, gz) > 0.4) rawRad = Math.atan2(-gz, gx);
  }
  return (snapCardinalDeg((rawRad * 180) / Math.PI) * Math.PI) / 180;
};

/** Clamps a 2D world point inside terrain margins snapped strictly to integer Z² blocks. */
export const clampPt = (env: VillageTerrainEnv, p: Xz, margin = 4): Xz => {
  const lim = Math.floor(env.size * 0.5 - margin);
  return [
    Math.round(Math.max(-lim, Math.min(lim, p[0]))),
    Math.round(Math.max(-lim, Math.min(lim, p[1]))),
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

const findDryGatePt = (env: VillageTerrainEnv, center: Xz, dir: Xz, urbanR: number): Xz | null => {
  const minR = Math.max(10, Math.round(urbanR * 0.45));
  for (let r = Math.round(urbanR); r >= minR; r -= 2) {
    const pt = clampPt(env, [center[0] + dir[0] * r, center[1] + dir[1] * r], 6);
    if (isPointDryAndInBounds(env, pt[0], pt[1], 3)) return pt;
  }
  return null;
};

const computeGateY = (env: VillageTerrainEnv, center: Xz, pos: Xz, baseElev?: number): number => {
  const gIdx = gridCellIndex(env, pos[0], pos[1]);
  const rawY = clampAboveNeighborWater(env, gIdx, sampleBaseHeight(env, pos[0], pos[1]));
  if (baseElev === undefined) return Math.round(clampAboveNeighborWater(env, gIdx, rawY));
  const dist = Math.max(1, Math.hypot(pos[0] - center[0], pos[1] - center[1]));
  const maxStep = Math.max(2, Math.round(dist * 0.14));
  const clamped = Math.max(baseElev - maxStep, Math.min(baseElev + maxStep, rawY));
  return Math.round(clampAboveNeighborWater(env, gIdx, clamped));
};

/** Builds cardinal orthogonal perimeter vertices and cardinal Z² gate anchors. */
export const buildPerimeterAndGates = (
  center: Xz,
  urbanR: number,
  axisRad: number,
  incoming: readonly IncomingRoadRef[],
  env: VillageTerrainEnv,
  baseElev?: number,
): { readonly perimeter: readonly Xz[]; readonly gates: readonly GateAnchor[] } => {
  const r = Math.max(10, Math.round(urbanR));
  const perimeter: Xz[] = [
    clampPt(env, [center[0] - r, center[1] - r], 5),
    clampPt(env, [center[0] + r, center[1] - r], 5),
    clampPt(env, [center[0] + r, center[1] + r], 5),
    clampPt(env, [center[0] - r, center[1] + r], 5),
  ];
  const gates: GateAnchor[] = [];
  const usedDirs: Xz[] = [];
  const pushGate = (roadName: string, rawDir: Xz, roadWidth: number) => {
    const dir = snapCardinalDir(rawDir[0], rawDir[1]);
    if (usedDirs.some((d) => d[0] === dir[0] && d[1] === dir[1])) return;
    const pos = findDryGatePt(env, center, dir, r);
    if (!pos) return;
    usedDirs.push(dir);
    gates.push({
      id: `gate_${gates.length + 1}`,
      roadName,
      pos,
      y: computeGateY(env, center, pos, baseElev),
      dir,
      roadWidth: Math.round(roadWidth),
    });
  };
  for (const inc of incoming) pushGate(inc.roadName, inc.dir, inc.width);
  if (gates.length === 0) {
    const ax = snapCardinalDir(Math.sin(axisRad), Math.cos(axisRad));
    pushGate('main_north', ax, 4);
    pushGate('main_south', [-ax[0], -ax[1]], 4);
  }
  return { perimeter, gates };
};

const pickOrthogonalElbow = (env: VillageTerrainEnv, a: Xz, b: Xz): Xz | undefined => {
  if (Math.abs(a[0] - b[0]) < 0.5 || Math.abs(a[1] - b[1]) < 0.5) return undefined;
  const c1: Xz = [Math.round(b[0]), Math.round(a[1])];
  const c2: Xz = [Math.round(a[0]), Math.round(b[1])];
  return isPointDryAndInBounds(env, c1[0], c1[1], 2) ? c1 : c2;
};

const subdividePolyline = (
  env: VillageTerrainEnv,
  a: Xz,
  b: Xz,
  stepM: number,
  elbow?: Xz,
): readonly Xz[] => {
  const ia: Xz = [Math.round(a[0]), Math.round(a[1])];
  const ib: Xz = [Math.round(b[0]), Math.round(b[1])];
  const mid = elbow
    ? ([Math.round(elbow[0]), Math.round(elbow[1])] as const)
    : pickOrthogonalElbow(env, ia, ib);
  const verts = mid ? [ia, mid, ib] : [ia, ib];
  const out: Xz[] = [];
  for (let s = 1; s < verts.length; s += 1) {
    const p = verts[s - 1]!;
    const q = verts[s]!;
    const segs = Math.max(1, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / stepM));
    for (let i = s === 1 ? 0 : 1; i <= segs; i += 1) {
      const t = i / segs;
      out.push([Math.round(p[0] + (q[0] - p[0]) * t), Math.round(p[1] + (q[1] - p[1]) * t)]);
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
    points: subdividePolyline(env, a, b, Math.max(1, Math.round(env.cellSize)), opts?.elbow),
    surface,
    isStepped: stepped,
  };
};

export interface ExplicitBuildingDisc {
  readonly x: number;
  readonly z: number;
  readonly r: number;
}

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
    Math.round(polygon.reduce((s, p) => s + p[0], 0) / n),
    Math.round(polygon.reduce((s, p) => s + p[1], 0) / n),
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
): StreetNode => {
  const ipos: Xz = [Math.round(pos[0]), Math.round(pos[1])];
  return {
    id,
    pos: ipos,
    elevation: Math.round(sampleBaseHeight(env, ipos[0], ipos[1])),
    kind,
  };
};
