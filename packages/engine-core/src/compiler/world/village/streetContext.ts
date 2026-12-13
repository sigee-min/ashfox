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
  isSeaCell,
  sampleBaseHeight,
  snapCardinalDeg,
  snapCardinalDir,
  type GateAnchor,
  type StreetEdge,
  type StreetNode,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import { isSegmentDry } from './streetTrace';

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
    spec.buildings[0]?.span ?? {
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

/** Cardinal heading that runs level with the slope under a settlement; 0 on flat ground. */
export const resolveContourAxisRad = (
  env: VillageTerrainEnv,
  center: Xz,
  radius: number,
): number => {
  const d = Math.max(10, radius * 0.5);
  const gx =
    sampleBaseHeight(env, center[0] + d, center[1]) -
    sampleBaseHeight(env, center[0] - d, center[1]);
  const gz =
    sampleBaseHeight(env, center[0], center[1] + d) -
    sampleBaseHeight(env, center[0], center[1] - d);
  if (Math.hypot(gx, gz) <= 0.4) return 0;
  return (snapCardinalDeg((Math.atan2(-gz, gx) * 180) / Math.PI) * Math.PI) / 180;
};

/** Computes the cardinal street axis heading (radians, exact multiple of pi/2). */
export const resolveVistaAxisRad = (
  env: VillageTerrainEnv,
  center: Xz,
  incoming: readonly IncomingRoadRef[],
  vistaTarget: Xz | undefined,
): number => {
  const toward: Xz | undefined = vistaTarget
    ? [vistaTarget[0] - center[0], vistaTarget[1] - center[1]]
    : incoming[0]?.dir;
  if (!toward) return resolveContourAxisRad(env, center, 20);
  return (snapCardinalDeg((Math.atan2(toward[0], toward[1]) * 180) / Math.PI) * Math.PI) / 180;
};

/** Clamps a 2D world point inside terrain margins snapped strictly to integer Z² blocks. */
export const clampPt = (env: VillageTerrainEnv, p: Xz, margin = 4): Xz => {
  const lim = Math.floor(env.size * 0.5 - margin);
  return [
    Math.round(Math.max(-lim, Math.min(lim, p[0]))),
    Math.round(Math.max(-lim, Math.min(lim, p[1]))),
  ];
};

const SHORE_SAMPLE_STEP = 6;
const SHORE_EDGE_LIMIT = 18;
const SHORE_PAIR_OFFSETS = [
  [SHORE_SAMPLE_STEP, 0],
  [0, SHORE_SAMPLE_STEP],
] as const;

interface ShoreTerrain {
  readonly size: number;
  readonly wetAt: (x: number, z: number) => boolean;
}

const isShorePair = (
  env: ShoreTerrain,
  wet: boolean,
  wx: number,
  wz: number,
  nx: number,
  nz: number,
): boolean => {
  if (!isInsideWorldSquare(nx, nz, env.size)) return false;
  if (wet === env.wetAt(nx, nz)) return false;
  return isInsideWorldSquare(wet ? nx : wx, wet ? nz : wz, env.size - 6);
};

const scanShoreEdgesAt = (
  env: ShoreTerrain,
  center: Xz,
  dx: number,
  dz: number,
  scanR: number,
  edges: (readonly [Xz, Xz])[],
): void => {
  const distance = Math.hypot(dx, dz);
  if (distance > scanR + SHORE_SAMPLE_STEP) return;
  const wx = center[0] + dx;
  const wz = center[1] + dz;
  if (!isInsideWorldSquare(wx, wz, env.size)) return;
  const wet = env.wetAt(wx, wz);
  if (!wet && distance > scanR) return;

  // Forward offsets visit each sample pair once. Only the dry endpoint needs to be
  // in the scan circle and clear of the world margin.
  for (const [ox, oz] of SHORE_PAIR_OFFSETS) {
    const nx = wx + ox;
    const nz = wz + oz;
    if (!isShorePair(env, wet, wx, wz, nx, nz)) continue;
    if (wet && Math.hypot(dx + ox, dz + oz) > scanR) continue;

    const mx = (wx + nx) * 0.5;
    const mz = (wz + nz) * 0.5;
    const tx = oz * 0.5;
    const tz = ox * 0.5;
    edges.push([
      [mx - tx, mz - tz],
      [mx + tx, mz + tz],
    ]);
    if (edges.length === SHORE_EDGE_LIMIT) return;
  }
};

/** Samples shore segments around a settlement in grid order for harbor quay zoning. */
const scanShore = (
  env: ShoreTerrain,
  center: Xz,
  scanR: number,
  limit: number,
): readonly (readonly [Xz, Xz])[] => {
  const edges: (readonly [Xz, Xz])[] = [];
  // A wet endpoint can lie one sample before the first eligible dry endpoint.
  const first = -scanR - SHORE_SAMPLE_STEP;
  for (let dz = first; dz <= scanR; dz += SHORE_SAMPLE_STEP) {
    for (let dx = first; dx <= scanR; dx += SHORE_SAMPLE_STEP) {
      scanShoreEdgesAt(env, center, dx, dz, scanR, edges);
      if (edges.length >= limit) return edges;
    }
  }
  return edges;
};

export const detectWaterShoreEdges = (env: VillageTerrainEnv, center: Xz, radius: number) =>
  scanShore(
    { size: env.size, wetAt: (x, z) => isWetCell(env, gridCellIndex(env, x, z)) },
    center,
    // Street zoning also needs nearby shores outside the settlement site.
    radius + 14,
    SHORE_EDGE_LIMIT,
  );

export const hasSeaShore = (
  env: Pick<VillageTerrainEnv, 'size' | 'gridSize' | 'cellSize' | 'heights' | 'seaLevel'>,
  center: Xz,
  radius: number,
) =>
  scanShore(
    {
      size: env.size,
      wetAt: (x, z) => isSeaCell(env.heights[gridCellIndex(env, x, z)]!, env.seaLevel),
    },
    center,
    radius,
    1,
  ).length > 0;

/**
 * The farthest gate the plaza reaches on dry ground. Past a stream the world road takes over and
 * brings its own bridge; a street has none.
 */
const findDryGatePt = (env: VillageTerrainEnv, center: Xz, dir: Xz, urbanR: number): Xz | null => {
  const minR = Math.max(10, Math.round(urbanR * 0.45));
  let across: Xz | null = null;
  for (let r = Math.round(urbanR); r >= minR; r -= 2) {
    const pt = clampPt(env, [center[0] + dir[0] * r, center[1] + dir[1] * r], 6);
    if (!isPointDryAndInBounds(env, pt[0], pt[1], 3)) continue;
    if (isSegmentDry(env, center, pt)) return pt;
    across ??= pt;
  }
  return across;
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
): {
  readonly perimeter: readonly Xz[];
  readonly gates: readonly GateAnchor[];
} => {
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

/** Walks a vertex path at `stepM` on the integer Z² grid, dropping repeated cells. */
const subdividePath = (verts: readonly Xz[], stepM: number): readonly Xz[] => {
  const out: Xz[] = [[Math.round(verts[0]![0]), Math.round(verts[0]![1])]];
  for (let s = 1; s < verts.length; s += 1) {
    const [p, q] = [verts[s - 1]!, verts[s]!];
    const segs = Math.max(1, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / stepM));
    for (let i = 1; i <= segs; i += 1) {
      const t = i / segs;
      const pt: Xz = [Math.round(p[0] + (q[0] - p[0]) * t), Math.round(p[1] + (q[1] - p[1]) * t)];
      const last = out[out.length - 1]!;
      if (pt[0] !== last[0] || pt[1] !== last[1]) out.push(pt);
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
  path: readonly Xz[],
  surface: number,
  opts?: {
    readonly allowStepped?: boolean;
    readonly startElev?: number;
    readonly endElev?: number;
  },
): StreetEdge => {
  const [a, b] = [path[0]!, path[path.length - 1]!];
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
    points: subdividePath(path, Math.max(1, Math.round(env.cellSize))),
    surface,
    isStepped: stepped,
  };
};

export interface ExplicitBuildingDisc {
  readonly x: number;
  readonly z: number;
  readonly r: number;
}

/** Constructs a quantized-elevation street node. */
export const makeNode = (
  id: string,
  pos: Xz,
  elevation: number,
  kind: Exclude<StreetNode['kind'], 'attachment'>,
): StreetNode => {
  const ipos: Xz = [Math.round(pos[0]), Math.round(pos[1])];
  return {
    id,
    pos: ipos,
    elevation: Math.round(elevation),
    kind,
  };
};
