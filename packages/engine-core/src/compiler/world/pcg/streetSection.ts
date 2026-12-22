/**
 * Single post-producer border stage resolving road, lane, plaza, and worn turf boundaries
 * into sparse shared-1/16m-lattice clipped cell records (`curbProfile.sections`).
 */
import { compareText } from '@ashfox/internal-contracts';
import {
  ROAD_MARKINGS,
  STREET_SECTION_METRICS,
} from '../../../../../library/sdk/spec/roadSurfaces';
import { columnGridIndex, columnTopHeight } from '../columnTop';
import type { WorldCompiledRoad, WorldCompiledSettlement, WorldHeightfield } from '../contract';
import { effectiveRoadMask } from '../corridorClearance';
import type { RoadBindings } from '../biomeProfiles';
import { roadSurfaceAt, streetSection, surfaceIndexOf } from '../roadSurface';
import { WATER_FLUSH_OFFSET, waterSurface } from '../waterSurface';
import { quinticTaper } from './routes';

export const STREET_SUB = 16;
export type BorderEdgeClass = 'hard' | 'worn' | 'curb' | 'none';
export type StreetEdgeKind = 'none' | 'shoulder' | 'curb' | 'gutter';
export type DrainDirection = -1 | 0 | 1;
export interface StreetSectionEdge {
  readonly kind: StreetEdgeKind;
  readonly height: number;
  readonly surface?: string;
}
export interface StreetDrainOptions {
  readonly drainStations?: readonly number[];
  readonly drainageDirection?: DrainDirection;
}
export interface StreetSectionPiece {
  readonly pts: readonly number[];
  readonly tile: string;
  readonly curbH: number;
  readonly edge: BorderEdgeClass;
  readonly riserMask?: number;
}
export interface StreetSectionRecord {
  readonly pieces: readonly StreetSectionPiece[];
}
export type StreetSectionMap = Record<number, StreetSectionRecord>;

type Pt = readonly [number, number];
type CellInfo = { topY: number; blocked: boolean; paved: boolean; tile: string };
type Band = { lo: number; hi: number; tile: string; curbH: number; edge: BorderEdgeClass };
type Seg = {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  tx: number;
  tz: number;
  nx: number;
  nz: number;
  len: number;
  along0: number;
  ms: Pt;
  me: Pt;
};
type Corridor = {
  id: string;
  priority: number;
  halfW: number;
  outerW: number;
  hasCurb: boolean;
  bands: Band[];
  ownTiles: Set<string>;
  drains: readonly number[];
  segs: Seg[];
  bounds: readonly [number, number, number, number];
};

const M = STREET_SECTION_METRICS;
const ROAD_MASK_MIN = 0.36;
const CURB_WIDTH_M = 0.35;
const CHAMFER = 6 / STREET_SUB;
const FULL_CELL_PTS = [0, 0, 0, STREET_SUB, STREET_SUB, STREET_SUB, STREET_SUB, 0];

/** Canonical world -> 1m voxel cell index (handles negative coordinates symmetrically). */
export const worldToCell = (size: number, w: number): number => Math.floor(w + size * 0.5 + 1e-9);
export const cellWorldMin = (size: number, c: number): number => -size * 0.5 + c;
export const cellKey = (size: number, cx: number, cz: number): number => cz * size + cx;
const snap16 = (v: number): number => Math.round(v * STREET_SUB) / STREET_SUB;

/** Arc-length stations of hydraulic low-point drainage inlets along a 3D polyline. */
export const resolveDrainStationsFromPoints = (
  points: readonly (readonly [number, number, number])[],
  endMarginM = M.drainEndMarginM,
): readonly number[] => {
  if (points.length < 3) return [];
  const arc: number[] = [0];
  for (let i = 1; i < points.length; i += 1) {
    const [a, b] = [points[i - 1]!, points[i]!];
    arc.push(arc[i - 1]! + Math.hypot(b[0] - a[0], b[2] - a[2]));
  }
  const total = arc.at(-1)!;
  if (total <= endMarginM * 2) return [];
  const out: number[] = [];
  for (let i = 1; i < points.length - 1; i += 1) {
    const s = arc[i]!;
    if (s < endMarginM || s > total - endMarginM) continue;
    const [pY, y, nY] = [points[i - 1]![1], points[i]![1], points[i + 1]![1]];
    const isMin = (y < pY - M.drainSlopeEps && y <= nY) || (y <= pY && y < nY - M.drainSlopeEps);
    if (isMin && (!out.length || s - out.at(-1)! > M.drainInletHalfLenM * 2)) out.push(s);
  }
  return out;
};

/** Canonical curb/gutter/shoulder edge classifier driven by low-point drainage stations. */
export const sampleStreetEdge = (
  edge: StreetSectionEdge | undefined,
  station: number,
  totalLen: number,
  opts?: StreetDrainOptions,
) => {
  const kind = edge?.kind ?? 'curb';
  if (kind === 'none') return null;
  const dir: DrainDirection = opts?.drainageDirection ?? 0;
  if (kind === 'shoulder') {
    return {
      code: ROAD_MARKINGS.sidewalkPaver.id,
      verge: 'none' as const,
      tile: edge?.surface ?? ROAD_MARKINGS.sidewalkPaver.coreTile,
      curbRevealM: 0,
      drainageDirection: dir,
    };
  }
  let drainW = kind === 'gutter' ? 1 : 0;
  const inMargins =
    !(totalLen > M.drainEndMarginM * 2) ||
    (station >= M.drainEndMarginM && station <= totalLen - M.drainEndMarginM);
  if (kind === 'curb' && inMargins && opts?.drainStations?.length) {
    for (const s of opts.drainStations) {
      const d = Math.abs(station - s);
      if (d <= M.drainInletHalfLenM)
        drainW = Math.max(drainW, quinticTaper(d / M.drainInletHalfLenM));
    }
  }
  const isDrain = kind === 'gutter' || drainW >= 0.5;
  const core = isDrain ? ROAD_MARKINGS.stormDrainGrate.coreTile : ROAD_MARKINGS.curbStone.coreTile;
  return {
    code: isDrain ? ROAD_MARKINGS.stormDrainGrate.id : ROAD_MARKINGS.curbStone.id,
    verge: isDrain ? ('drain' as const) : ('curb' as const),
    tile: isDrain && kind === 'curb' ? core : (edge?.surface ?? core),
    curbRevealM: isDrain ? 0 : Math.max(0, edge?.height ?? M.defaultCurbHeightM),
    drainageDirection: dir,
  };
};

// --- 2D convex clipping & lattice encoding ---

const area2 = (poly: readonly Pt[]): number => {
  let a = 0;
  for (let i = 0; i < poly.length; i += 1) {
    const [p, q] = [poly[i]!, poly[(i + 1) % poly.length]!];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a;
};

const clipPlane = (poly: readonly Pt[], nx: number, nz: number, limit: number): Pt[] => {
  if (poly.length < 3) return [];
  const out: Pt[] = [];
  for (let i = 0; i < poly.length; i += 1) {
    const [a, b] = [poly[i]!, poly[(i + 1) % poly.length]!];
    const [da, db] = [a[0] * nx + a[1] * nz - limit, b[0] * nx + b[1] * nz - limit];
    if (da <= 1e-7) out.push(a);
    if (da <= 1e-7 !== db <= 1e-7) {
      const t = Math.abs(da - db) > 1e-12 ? da / (da - db) : 0;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return out.length >= 3 && Math.abs(area2(out)) > 1e-5 ? out : [];
};

const upRing = (poly: readonly Pt[]): Pt[] => (area2(poly) > 0 ? [...poly].reverse() : [...poly]);

const computeRiserMask = (
  raw: readonly Pt[],
  x0: number,
  z0: number,
  riserTest: (mx: number, mz: number, dx: number, dz: number) => boolean,
): number => {
  let mask = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const [a, b] = [raw[i]!, raw[(i + 1) % raw.length]!];
    const onRim =
      (a[0] === 0 && b[0] === 0) ||
      (a[0] === STREET_SUB && b[0] === STREET_SUB) ||
      (a[1] === 0 && b[1] === 0) ||
      (a[1] === STREET_SUB && b[1] === STREET_SUB);
    if (onRim) continue;
    const mx = x0 + (a[0] + b[0]) / (2 * STREET_SUB);
    const mz = z0 + (a[1] + b[1]) / (2 * STREET_SUB);
    if (riserTest(mx, mz, b[0] - a[0], b[1] - a[1])) mask |= 1 << i;
  }
  return mask;
};

const encodePiece = (
  poly: readonly Pt[],
  x0: number,
  z0: number,
  tile: string,
  curbH: number,
  edge: BorderEdgeClass,
  riserTest?: (mx: number, mz: number, dx: number, dz: number) => boolean,
): StreetSectionPiece | null => {
  const raw: Pt[] = [];
  for (const [wx, wz] of upRing(poly)) {
    const qx = Math.max(0, Math.min(STREET_SUB, Math.round((wx - x0) * STREET_SUB)));
    const qz = Math.max(0, Math.min(STREET_SUB, Math.round((wz - z0) * STREET_SUB)));
    const prev = raw.at(-1);
    if (!prev || prev[0] !== qx || prev[1] !== qz) raw.push([qx, qz]);
  }
  if (raw.length > 1 && raw[0]![0] === raw.at(-1)![0] && raw[0]![1] === raw.at(-1)![1]) raw.pop();
  if (raw.length < 3 || Math.abs(area2(raw)) < 0.5) return null;
  const riserMask = curbH > 0 && riserTest ? computeRiserMask(raw, x0, z0, riserTest) : 0;
  const pts = raw.flatMap(([x, z]) => [x, z]);
  return riserMask > 0 ? { pts, tile, curbH, edge, riserMask } : { pts, tile, curbH, edge };
};

// --- Corridor extraction ---

const roleTile = (bindings: RoadBindings | undefined, role: string): string =>
  bindings && role in bindings ? bindings[role as keyof RoadBindings] : role;

const buildSegs = (pts: readonly (readonly [number, number, number])[]): Seg[] => {
  const raw: {
    ax: number;
    az: number;
    bx: number;
    bz: number;
    tx: number;
    tz: number;
    len: number;
    along0: number;
  }[] = [];
  let along = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const [a, b] = [pts[i - 1]!, pts[i]!];
    const len = Math.hypot(b[0] - a[0], b[2] - a[2]);
    if (len < 1e-4) continue;
    raw.push({
      ax: a[0],
      az: a[2],
      bx: b[0],
      bz: b[2],
      tx: (b[0] - a[0]) / len,
      tz: (b[2] - a[2]) / len,
      len,
      along0: along,
    });
    along += len;
  }
  const miter = (ax: number, az: number, bx: number, bz: number, sign: number): Pt => {
    const [sx, sz] = [ax + bx, az + bz];
    const l = Math.hypot(sx, sz);
    return l > 1e-4 ? [(sx / l) * sign, (sz / l) * sign] : [bx * sign, bz * sign];
  };
  return raw.map((s, i) => ({
    ...s,
    nx: -s.tz,
    nz: s.tx,
    ms: raw[i - 1] ? miter(raw[i - 1]!.tx, raw[i - 1]!.tz, s.tx, s.tz, 1) : [s.tx, s.tz],
    me: raw[i + 1] ? miter(s.tx, s.tz, raw[i + 1]!.tx, raw[i + 1]!.tz, -1) : [-s.tx, -s.tz],
  }));
};

const buildBands = (
  width: number,
  lanes: readonly { readonly width: number; readonly offset: number; readonly surface: string }[],
  edge: StreetSectionEdge,
  code: number,
  bindings: RoadBindings | undefined,
): { bands: Band[]; outerW: number; hasCurb: boolean } => {
  const halfW = Math.max(0, width * 0.5);
  const fallback = roleTile(bindings, roadSurfaceAt(code).slope.coreTile);
  const bands: Band[] = [];
  if (lanes.length > 0) {
    const minE = Math.min(...lanes.map((l) => l.offset - l.width * 0.5));
    const maxE = Math.max(...lanes.map((l) => l.offset + l.width * 0.5));
    const mid = (minE + maxE) * 0.5;
    const scale = maxE - minE > 1e-6 && width > 0 ? width / (maxE - minE) : 1;
    for (const l of lanes) {
      const [lo, hi, tile] = [
        (l.offset - mid - l.width * 0.5) * scale,
        (l.offset - mid + l.width * 0.5) * scale,
        l.surface || fallback,
      ];
      const prev = bands.at(-1);
      if (prev && prev.tile === tile && !prev.curbH && Math.abs(prev.hi - lo) < 1e-4) prev.hi = hi;
      else bands.push({ lo, hi, tile, curbH: 0, edge: 'none' });
    }
  } else bands.push({ lo: -halfW, hi: halfW, tile: fallback, curbH: 0, edge: 'none' });
  const hasCurb = edge.kind === 'curb' || edge.kind === 'gutter';
  let outerW = halfW;
  if (hasCurb) {
    const isGutter = edge.kind === 'gutter';
    const tile = isGutter
      ? ROAD_MARKINGS.stormDrainGrate.coreTile
      : (edge.surface ?? ROAD_MARKINGS.curbStone.coreTile);
    const curbH = isGutter ? 0 : Math.max(0, edge.height || M.defaultCurbHeightM);
    const b: BorderEdgeClass = isGutter ? 'none' : 'curb';
    bands.unshift({ lo: -halfW - CURB_WIDTH_M, hi: -halfW, tile, curbH, edge: b });
    bands.push({ lo: halfW, hi: halfW + CURB_WIDTH_M, tile, curbH, edge: b });
    outerW = halfW + CURB_WIDTH_M;
  } else if (edge.kind === 'shoulder') {
    const tile = edge.surface ?? ROAD_MARKINGS.sidewalkPaver.coreTile;
    bands.unshift({ lo: -halfW - M.shoulderDefaultM, hi: -halfW, tile, curbH: 0, edge: 'worn' });
    bands.push({ lo: halfW, hi: halfW + M.shoulderDefaultM, tile, curbH: 0, edge: 'worn' });
    outerW = halfW + M.shoulderDefaultM;
  }
  return { bands, outerW, hasCurb };
};

const makeCorridor = (
  id: string,
  priority: number,
  pts: readonly (readonly [number, number, number])[],
  width: number,
  lanes: readonly { readonly width: number; readonly offset: number; readonly surface: string }[],
  edge: StreetSectionEdge,
  code: number,
  bindings: RoadBindings | undefined,
): Corridor | null => {
  const segs = buildSegs(pts);
  if (!segs.length) return null;
  const { bands, outerW, hasCurb } = buildBands(width, lanes, edge, code, bindings);
  let [x0, x1, z0, z1] = [Infinity, -Infinity, Infinity, -Infinity];
  for (const s of segs) {
    [x0, x1] = [Math.min(x0, s.ax, s.bx), Math.max(x1, s.ax, s.bx)];
    [z0, z1] = [Math.min(z0, s.az, s.bz), Math.max(z1, s.az, s.bz)];
  }
  return {
    id,
    priority,
    halfW: width * 0.5,
    outerW,
    hasCurb,
    bands,
    ownTiles: new Set(bands.map((b) => b.tile)),
    drains: hasCurb ? resolveDrainStationsFromPoints(pts) : [],
    segs,
    bounds: [x0, x1, z0, z1],
  };
};

const collectRoadCorridor = (
  r: WorldCompiledRoad,
  bindings: RoadBindings | undefined,
): Corridor | null => {
  if (r.routeKind === 'ferry' || r.points.length < 2) return null;
  const code = r.profile ? r.profile.code : surfaceIndexOf(r.surface);
  const pe = r.profile?.edge;
  const edge: StreetSectionEdge = pe
    ? { kind: pe.kind, height: pe.height, ...(pe.surface ? { surface: pe.surface } : {}) }
    : { kind: 'none', height: 0 };
  return makeCorridor(
    `road:${r.name}`,
    300,
    r.points,
    r.width,
    r.profile?.lanes ?? [],
    edge,
    code,
    bindings,
  );
};

const collectSettlementCorridors = (
  s: WorldCompiledSettlement,
  bindings: RoadBindings | undefined,
  out: Corridor[],
): void => {
  const v = s.village;
  if (!v?.theme) return;
  for (const lane of v.lanes) {
    if (lane.points.length < 2 || lane.isStepped) continue;
    const sec = streetSection(v.theme, lane);
    const edge: StreetSectionEdge = lane.targetAlias
      ? { kind: v.theme.features.sidewalks ? 'shoulder' : 'none', height: 0 }
      : sec.edge;
    const prio = lane.targetAlias ? 120 : lane.rank === 'avenue' ? 200 : 150;
    const c = makeCorridor(
      `lane:${s.name}:${lane.id}`,
      prio,
      lane.points,
      lane.width,
      sec.lanes,
      edge,
      sec.code,
      bindings,
    );
    if (c) out.push(c);
  }
};

const collectCorridors = (
  roads: readonly WorldCompiledRoad[],
  settlements: readonly WorldCompiledSettlement[],
  bindings: RoadBindings | undefined,
): Corridor[] => {
  const out: Corridor[] = [];
  for (const r of roads) {
    const c = collectRoadCorridor(r, bindings);
    if (c) out.push(c);
  }
  for (const s of settlements) collectSettlementCorridors(s, bindings, out);
  return out.sort((a, b) => b.priority - a.priority || compareText(a.id, b.id));
};

const distToCorridor = (c: Corridor, wx: number, wz: number): number => {
  let best = Infinity;
  for (const s of c.segs) {
    const t = Math.max(0, Math.min(1, ((wx - s.ax) * s.tx + (wz - s.az) * s.tz) / s.len));
    best = Math.min(
      best,
      Math.hypot(wx - (s.ax + s.tx * t * s.len), wz - (s.az + s.tz * t * s.len)),
    );
  }
  return best;
};

const inDrainAt = (c: Corridor, along: number): boolean =>
  c.drains.some((d) => Math.abs(along - d) <= M.drainInletHalfLenM);

const inOtherCorridor = (others: readonly Corridor[], wx: number, wz: number): boolean =>
  others.some((o) => distToCorridor(o, wx, wz) <= o.halfW - 0.05);

// --- Settled cell surface snapshot ---

const buildBlockedSet = (
  size: number,
  settlements: readonly WorldCompiledSettlement[],
): Set<number> => {
  const blocked = new Set<number>();
  for (const s of settlements) {
    for (const p of s.placements) {
      const rad = (p.facingDeg * Math.PI) / 180;
      const [fx, fz, rx, rz] = [Math.sin(rad), Math.cos(rad), Math.cos(rad), -Math.sin(rad)];
      const [hw, hd] = [p.footprint[0] * 0.5, p.footprint[1] * 0.5];
      const r = Math.hypot(hw, hd) + 0.5;
      for (
        let cz = Math.max(0, worldToCell(size, p.position[2] - r));
        cz <= Math.min(size - 1, worldToCell(size, p.position[2] + r));
        cz += 1
      ) {
        const wz = cellWorldMin(size, cz) + 0.5;
        for (
          let cx = Math.max(0, worldToCell(size, p.position[0] - r));
          cx <= Math.min(size - 1, worldToCell(size, p.position[0] + r));
          cx += 1
        ) {
          const [dx, dz] = [cellWorldMin(size, cx) + 0.5 - p.position[0], wz - p.position[2]];
          if (
            Math.abs(dx * fx + dz * fz) <= hd + 0.05 &&
            Math.abs(dx * rx + dz * rz) <= hw + 0.05
          ) {
            blocked.add(cellKey(size, cx, cz));
          }
        }
      }
    }
  }
  return blocked;
};

const readCellInfo = (
  hf: WorldHeightfield,
  bindings: RoadBindings | undefined,
  blockedSet: ReadonlySet<number>,
  cx: number,
  cz: number,
): CellInfo => {
  const [wx, wz] = [cellWorldMin(hf.size, cx) + 0.5, cellWorldMin(hf.size, cz) + 0.5];
  const idx = columnGridIndex(hf, wx, wz);
  const topY = columnTopHeight(hf, idx, wx, wz);
  const wet = waterSurface(hf.waterLevel[idx]!, topY, null) >= topY + WATER_FLUSH_OFFSET - 1e-4;
  const blocked =
    wet || blockedSet.has(cellKey(hf.size, cx, cz)) || (hf.cavePortalMask[idx]! & 3) !== 0;
  const mask = effectiveRoadMask(hf.roadMask, idx, ROAD_MASK_MIN);
  if (mask < ROAD_MASK_MIN) return { topY, blocked, paved: false, tile: '' };
  const code = hf.roadSurface[idx]!;
  const strip = hf.roadTiles?.[idx];
  if (strip && strip.code === code) return { topY, blocked, paved: true, tile: strip.tile };
  const prof = roadSurfaceAt(code).section;
  const role = mask >= prof.coreMin ? prof.coreTile : prof.edgeTile;
  return { topY, blocked, paved: true, tile: 'base' in prof ? role : roleTile(bindings, role) };
};

// --- Pass clipping ---

const clipSegBand = (
  c: Corridor,
  seg: Seg,
  higher: readonly Corridor[],
  segClip: readonly Pt[],
  d0: number,
  band: Band,
  x0: number,
  z0: number,
): StreetSectionPiece | null => {
  const bp = clipPlane(
    clipPlane(segClip, -seg.nx, -seg.nz, -(d0 + band.lo)),
    seg.nx,
    seg.nz,
    d0 + band.hi,
  );
  if (bp.length < 3) return null;
  const [mx, mz] = bp
    .reduce<[number, number]>((acc, p) => [acc[0] + p[0], acc[1] + p[1]], [0, 0])
    .map((v) => v / bp.length) as [number, number];
  const along = seg.along0 + (mx - seg.ax) * seg.tx + (mz - seg.az) * seg.tz;
  const isDrain = inDrainAt(c, along);
  const suppressed = band.curbH > 0 && (isDrain || inOtherCorridor(higher, mx, mz));
  const curbH = suppressed ? 0 : band.curbH;
  const tile = suppressed && isDrain ? ROAD_MARKINGS.stormDrainGrate.coreTile : band.tile;
  return encodePiece(bp, x0, z0, tile, curbH, suppressed ? 'none' : band.edge, (ex, ez, dx, dz) => {
    const l = Math.hypot(dx, dz);
    if (l < 1e-4) return false;
    if (Math.abs((dx / l) * seg.tx + (dz / l) * seg.tz) > 0.5) return true;
    return (
      inDrainAt(c, seg.along0 + (ex - seg.ax) * seg.tx + (ez - seg.az) * seg.tz) ||
      inOtherCorridor(higher, ex, ez)
    );
  });
};

const pushClipped = (
  pieces: StreetSectionPiece[],
  poly: readonly Pt[],
  x0: number,
  z0: number,
  tile: string,
  edge: BorderEdgeClass,
): void => {
  const p = encodePiece(poly, x0, z0, tile, 0, edge);
  if (p) pieces.push(p);
};

const segHitsBox = (seg: Seg, x0: number, z0: number, pad: number): boolean =>
  x0 + 1 >= Math.min(seg.ax, seg.bx) - pad &&
  x0 <= Math.max(seg.ax, seg.bx) + pad &&
  z0 + 1 >= Math.min(seg.az, seg.bz) - pad &&
  z0 <= Math.max(seg.az, seg.bz) + pad;

const clipCorridorCell = (
  c: Corridor,
  higher: readonly Corridor[],
  cx: number,
  cz: number,
  size: number,
  extTile: string,
): StreetSectionPiece[] => {
  const [x0, z0] = [cellWorldMin(size, cx), cellWorldMin(size, cz)];
  const box: readonly Pt[] = [
    [x0, z0],
    [x0 + 1, z0],
    [x0 + 1, z0 + 1],
    [x0, z0 + 1],
  ];
  const extEdge: BorderEdgeClass = c.hasCurb ? 'none' : 'worn';
  const pieces: StreetSectionPiece[] = [];
  const last = c.segs.length - 1;
  let hasBand = false;
  for (let si = 0; si <= last; si += 1) {
    const seg = c.segs[si]!;
    if (!segHitsBox(seg, x0, z0, c.outerW + 1.5)) continue;
    const [sLim, eLim] = [
      seg.ax * seg.ms[0] + seg.az * seg.ms[1],
      seg.bx * seg.me[0] + seg.bz * seg.me[1],
    ];
    if (si === 0)
      pushClipped(pieces, clipPlane(box, seg.ms[0], seg.ms[1], sLim), x0, z0, extTile, extEdge);
    if (si === last)
      pushClipped(pieces, clipPlane(box, seg.me[0], seg.me[1], eLim), x0, z0, extTile, extEdge);
    const segClip = clipPlane(
      clipPlane(box, -seg.ms[0], -seg.ms[1], -sLim),
      -seg.me[0],
      -seg.me[1],
      -eLim,
    );
    if (segClip.length < 3) continue;
    const d0 = seg.ax * seg.nx + seg.az * seg.nz;
    for (const band of c.bands) {
      const bp = clipSegBand(c, seg, higher, segClip, d0, band, x0, z0);
      if (bp) {
        pieces.push(bp);
        hasBand = true;
      }
    }
    pushClipped(
      pieces,
      clipPlane(segClip, seg.nx, seg.nz, d0 - c.outerW),
      x0,
      z0,
      extTile,
      extEdge,
    );
    pushClipped(
      pieces,
      clipPlane(segClip, -seg.nx, -seg.nz, -(d0 + c.outerW)),
      x0,
      z0,
      extTile,
      extEdge,
    );
  }
  return hasBand ? pieces : [];
};

const clipPlazaCell = (
  px: number,
  pz: number,
  r: number,
  tile: string,
  edge: BorderEdgeClass,
  x0: number,
  z0: number,
) => {
  const cs: readonly Pt[] = [
    [x0, z0],
    [x0 + 1, z0],
    [x0 + 1, z0 + 1],
    [x0, z0 + 1],
  ];
  const ds = cs.map(([x, z]) => Math.hypot(x - px, z - pz) - r);
  const inside = ds.filter((d) => d <= 0).length;
  if (inside === 0 || inside === 4) return null;
  const [inP, outP]: [Pt[], Pt[]] = [[], []];
  for (let i = 0; i < 4; i += 1) {
    const [a, b, da, db] = [cs[i]!, cs[(i + 1) % 4]!, ds[i]!, ds[(i + 1) % 4]!];
    (da <= 0 ? inP : outP).push(a);
    if (da <= 0 !== db <= 0) {
      const t = da / (da - db);
      const cut: Pt = [snap16(a[0] + (b[0] - a[0]) * t), snap16(a[1] + (b[1] - a[1]) * t)];
      inP.push(cut);
      outP.push(cut);
    }
  }
  const [pIn, pOut] = [
    encodePiece(inP, x0, z0, tile, 0, edge),
    encodePiece(outP, x0, z0, '', 0, edge),
  ];
  return pIn && pOut ? [pIn, pOut] : null;
};

const CHAMFER_CUTS: readonly { nx: number; nz: number; lim: number; tri: readonly Pt[] }[] = [
  {
    nx: -1,
    nz: -1,
    lim: -CHAMFER,
    tri: [
      [0, 0],
      [CHAMFER, 0],
      [0, CHAMFER],
    ],
  },
  {
    nx: 1,
    nz: -1,
    lim: 1 - CHAMFER,
    tri: [
      [1 - CHAMFER, 0],
      [1, 0],
      [1, CHAMFER],
    ],
  },
  {
    nx: 1,
    nz: 1,
    lim: 2 - CHAMFER,
    tri: [
      [1, 1 - CHAMFER],
      [1, 1],
      [1 - CHAMFER, 1],
    ],
  },
  {
    nx: -1,
    nz: 1,
    lim: 1 - CHAMFER,
    tri: [
      [0, 1 - CHAMFER],
      [CHAMFER, 1],
      [0, 1],
    ],
  },
];

const clipChamferCell = (mainTile: string, corners: readonly (readonly [number, string])[]) => {
  let poly: Pt[] = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  const pieces: StreetSectionPiece[] = [];
  for (const [ci, fill] of corners) {
    const cut = CHAMFER_CUTS[ci]!;
    poly = clipPlane(poly, cut.nx, cut.nz, cut.lim);
    const tri = encodePiece(cut.tri, 0, 0, fill, 0, 'worn');
    if (tri) pieces.push(tri);
  }
  const main = poly.length >= 3 ? encodePiece(poly, 0, 0, mainTile, 0, 'worn') : null;
  if (main) pieces.unshift(main);
  return pieces.length >= 2 ? pieces : null;
};

const inAnyPlaza = (settlements: readonly WorldCompiledSettlement[], wx: number, wz: number) =>
  settlements.some(
    (s) =>
      s.village &&
      s.village.center !== 'none' &&
      Math.hypot(wx - s.village.plazaCenter[0], wz - s.village.plazaCenter[1]) <=
        s.village.plazaRadius + 1.5,
  );

const rasterizeCorridorCell = (
  c: Corridor,
  higher: readonly Corridor[],
  all: readonly Corridor[],
  settlements: readonly WorldCompiledSettlement[],
  size: number,
  cx: number,
  cz: number,
  infoOf: (cx: number, cz: number) => CellInfo,
  owned: Set<number>,
  sections: StreetSectionMap,
): void => {
  const key = cellKey(size, cx, cz);
  if (owned.has(key)) return;
  const info = infoOf(cx, cz);
  if (info.blocked) return;
  const [wx, wz] = [cellWorldMin(size, cx) + 0.5, cellWorldMin(size, cz) + 0.5];
  const inPlaza = inAnyPlaza(settlements, wx, wz);
  const keepTile = c.priority < 300 || inPlaza || !c.ownTiles.has(info.tile);
  const extTile = info.paved && keepTile ? info.tile : '';
  const pieces = clipCorridorCell(c, higher, cx, cz, size, extTile);
  const d = distToCorridor(c, wx, wz);
  if (!pieces.length) {
    const trim =
      c.priority === 300 &&
      info.paved &&
      !inPlaza &&
      c.ownTiles.has(info.tile) &&
      d > c.outerW &&
      d <= c.outerW + 1.5 &&
      !all.some((o) => distToCorridor(o, wx, wz) <= o.outerW);
    if (trim) {
      owned.add(key);
      sections[key] = { pieces: [{ pts: FULL_CELL_PTS, tile: '', curbH: 0, edge: 'none' }] };
    }
    return;
  }
  if (d <= c.halfW - 0.72 && !c.hasCurb && pieces.every((p) => !p.curbH)) return;
  owned.add(key);
  const homog =
    pieces.length === 1 &&
    !pieces[0]!.curbH &&
    pieces[0]!.pts.length === 8 &&
    pieces[0]!.tile === info.tile;
  if (!homog) sections[key] = { pieces };
};

const rasterizeCorridors = (
  corridors: readonly Corridor[],
  settlements: readonly WorldCompiledSettlement[],
  size: number,
  infoOf: (cx: number, cz: number) => CellInfo,
  owned: Set<number>,
  sections: StreetSectionMap,
) => {
  for (let ci = 0; ci < corridors.length; ci += 1) {
    const [c, higher] = [corridors[ci]!, corridors.slice(0, ci)];
    const pad = c.outerW + 1;
    const [cx0, cx1] = [
      Math.max(0, worldToCell(size, c.bounds[0] - pad)),
      Math.min(size - 1, worldToCell(size, c.bounds[1] + pad)),
    ];
    const [cz0, cz1] = [
      Math.max(0, worldToCell(size, c.bounds[2] - pad)),
      Math.min(size - 1, worldToCell(size, c.bounds[3] + pad)),
    ];
    for (let cz = cz0; cz <= cz1; cz += 1) {
      for (let cx = cx0; cx <= cx1; cx += 1) {
        rasterizeCorridorCell(
          c,
          higher,
          corridors,
          settlements,
          size,
          cx,
          cz,
          infoOf,
          owned,
          sections,
        );
      }
    }
  }
};

const evalCornerChamfer = (
  size: number,
  vx: number,
  vz: number,
  infoOf: (cx: number, cz: number) => CellInfo,
  owned: ReadonlySet<number>,
  chamfers: Map<number, (readonly [number, string])[]>,
): void => {
  const quad = [
    { cx: vx - 1, cz: vz - 1, ci: 2 },
    { cx: vx, cz: vz - 1, ci: 3 },
    { cx: vx, cz: vz, ci: 0 },
    { cx: vx - 1, cz: vz, ci: 1 },
  ];
  if (quad.some((q) => owned.has(cellKey(size, q.cx, q.cz)))) return;
  const infos = quad.map((q) => infoOf(q.cx, q.cz));
  if (infos.some((i) => i.blocked || i.topY !== infos[0]!.topY)) return;
  const nPaved = infos.filter((i) => i.paved).length;
  if (nPaved !== 1 && nPaved !== 3) return;
  const iMin = infos.findIndex((i) => (nPaved === 1 ? i.paved : !i.paved));
  const key = cellKey(size, quad[iMin]!.cx, quad[iMin]!.cz);
  const list = chamfers.get(key) ?? [];
  list.push([quad[iMin]!.ci, nPaved === 1 ? '' : infos[(iMin + 1) % 4]!.tile]);
  chamfers.set(key, list);
};

const rasterizePlazas = (
  settlements: readonly WorldCompiledSettlement[],
  size: number,
  infoOf: (cx: number, cz: number) => CellInfo,
  owned: Set<number>,
  sections: StreetSectionMap,
): void => {
  for (const s of settlements) {
    const v = s.village;
    if (!v || v.center === 'none') continue;
    const [[px, pz], r] = [v.plazaCenter, v.plazaRadius];
    const edge: BorderEdgeClass = v.theme?.features.sidewalks ? 'none' : 'worn';
    for (
      let cz = Math.max(0, worldToCell(size, pz - r - 2));
      cz <= Math.min(size - 1, worldToCell(size, pz + r + 2));
      cz += 1
    ) {
      for (
        let cx = Math.max(0, worldToCell(size, px - r - 2));
        cx <= Math.min(size - 1, worldToCell(size, px + r + 2));
        cx += 1
      ) {
        const key = cellKey(size, cx, cz);
        if (owned.has(key)) continue;
        const info = infoOf(cx, cz);
        const pieces =
          !info.blocked && info.paved
            ? clipPlazaCell(
                px,
                pz,
                r,
                info.tile,
                edge,
                cellWorldMin(size, cx),
                cellWorldMin(size, cz),
              )
            : null;
        if (pieces) {
          owned.add(key);
          sections[key] = { pieces };
        }
      }
    }
  }
};

const rasterizePlazasAndCorners = (
  hf: WorldHeightfield,
  settlements: readonly WorldCompiledSettlement[],
  infoOf: (cx: number, cz: number) => CellInfo,
  owned: Set<number>,
  sections: StreetSectionMap,
) => {
  const size = hf.size;
  rasterizePlazas(settlements, size, infoOf, owned, sections);
  const chamfers = new Map<number, (readonly [number, string])[]>();
  const checked = new Set<number>();
  for (let cz = 1; cz < size - 1; cz += 1) {
    for (let cx = 1; cx < size - 1; cx += 1) {
      if (
        hf.roadMask[
          columnGridIndex(hf, cellWorldMin(size, cx) + 0.5, cellWorldMin(size, cz) + 0.5)
        ]! < ROAD_MASK_MIN
      )
        continue;
      for (const [dvx, dvz] of [
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1],
      ] as const) {
        const [vx, vz] = [cx + dvx, cz + dvz];
        const ck = vz * (size + 1) + vx;
        if (checked.has(ck) || vx <= 0 || vz <= 0 || vx >= size || vz >= size) continue;
        checked.add(ck);
        evalCornerChamfer(size, vx, vz, infoOf, owned, chamfers);
      }
    }
  }
  for (const [key, corners] of chamfers) {
    const cz = Math.floor(key / size);
    const pieces = owned.has(key)
      ? null
      : clipChamferCell(infoOf(key - cz * size, cz).tile, corners);
    if (pieces) sections[key] = { pieces };
  }
};

/** Resolves all street, plaza, and worn turf borders once into sparse `curbProfile.sections`. */
export const resolveWorldStreetBorders = (
  hf: WorldHeightfield,
  roads: readonly WorldCompiledRoad[],
  settlements: readonly WorldCompiledSettlement[],
  bindings: RoadBindings | undefined,
  _seed: number,
  sections: StreetSectionMap,
): void => {
  for (const k of Object.keys(sections)) delete sections[Number(k)];
  const blocked = buildBlockedSet(hf.size, settlements);
  const cache = new Map<number, CellInfo>();
  const infoOf = (cx: number, cz: number): CellInfo => {
    const k = cellKey(hf.size, cx, cz);
    let hit = cache.get(k);
    if (!hit) {
      hit = readCellInfo(hf, bindings, blocked, cx, cz);
      cache.set(k, hit);
    }
    return hit;
  };
  const owned = new Set<number>();
  rasterizeCorridors(
    collectCorridors(roads, settlements, bindings),
    settlements,
    hf.size,
    infoOf,
    owned,
    sections,
  );
  rasterizePlazasAndCorners(hf, settlements, infoOf, owned, sections);
};
