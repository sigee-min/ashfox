/**
 * Single post-producer border stage resolving road, lane, plaza, and worn turf boundaries
 * into sparse world-coordinate 1/16m-lattice clipped cell records (`curbProfile.sections`).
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
/** Halo margin in metres around a window required for identical border classification. */
export const STREET_BORDER_MARGIN_M = 2;

export type BorderEdgeClass = 'hard' | 'worn' | 'curb' | 'none';
export type StreetEdgeKind = 'none' | 'shoulder' | 'curb' | 'gutter';
export type DrainDirection = -1 | 0 | 1;
export interface StreetBorderWindow {
  readonly minX: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxZ: number;
}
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
type CellInfo = {
  topY: number;
  blocked: boolean;
  paved: boolean;
  tile: string;
};
type Band = {
  lo: number;
  hi: number;
  tile: string;
  curbH: number;
  edge: BorderEdgeClass;
  outer: boolean;
};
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
type Plaza = { px: number; pz: number; r: number; edge: BorderEdgeClass };
type PaintedPoly = {
  poly: Pt[];
  tile: string;
  curbH: number;
  edge: BorderEdgeClass;
};

const M = STREET_SECTION_METRICS;
const ROAD_MASK_MIN = 0.36;
const CURB_WIDTH_M = 0.35;
const CHAMFER = 6 / STREET_SUB;
const KEY_BIAS = 1 << 23;
const KEY_STRIDE = 1 << 24;
const EPS = 1e-7;
const MIN_AREA2 = 0.5 / (STREET_SUB * STREET_SUB);

/** Size-independent world-metre -> 1m cell coordinate (symmetric across negative coords). */
export const worldToCell = (w: number): number => Math.floor(w + 1e-9);
export const cellWorldMin = (c: number): number => c;
/** Size-independent exact safe-integer key for world cell `(cx, cz)` within ±8M metres. */
export const cellKey = (cx: number, cz: number): number =>
  (cz + KEY_BIAS) * KEY_STRIDE + (cx + KEY_BIAS);
const decodeCellKey = (key: number): readonly [number, number] => {
  const cz = Math.floor(key / KEY_STRIDE) - KEY_BIAS;
  return [key - (cz + KEY_BIAS) * KEY_STRIDE - KEY_BIAS, cz];
};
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

// --- 2D convex clipping, subtraction & lattice encoding ---

const area2 = (poly: readonly Pt[]): number => {
  let a = 0;
  for (let i = 0; i < poly.length; i += 1) {
    const [p, q] = [poly[i]!, poly[(i + 1) % poly.length]!];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a;
};

const upRing = (poly: readonly Pt[]): Pt[] => (area2(poly) > 0 ? [...poly].reverse() : [...poly]);

const validPoly = (poly: Pt[]): Pt[] =>
  poly.length >= 3 && Math.abs(area2(poly)) > MIN_AREA2 ? poly : [];

const splitPlane = (poly: readonly Pt[], nx: number, nz: number, limit: number): [Pt[], Pt[]] => {
  if (poly.length < 3) return [[], []];
  const inside: Pt[] = [];
  const outside: Pt[] = [];
  for (let i = 0; i < poly.length; i += 1) {
    const [a, b] = [poly[i]!, poly[(i + 1) % poly.length]!];
    const [da, db] = [a[0] * nx + a[1] * nz - limit, b[0] * nx + b[1] * nz - limit];
    if (da <= EPS) inside.push(a);
    if (da >= -EPS) outside.push(a);
    if ((da < -EPS && db > EPS) || (da > EPS && db < -EPS)) {
      const t = da / (da - db);
      const cut: Pt = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      inside.push(cut);
      outside.push(cut);
    }
  }
  return [validPoly(inside), validPoly(outside)];
};
const clipPlane = (poly: readonly Pt[], nx: number, nz: number, limit: number): Pt[] =>
  splitPlane(poly, nx, nz, limit)[0];

const subtractConvex = (p: readonly Pt[], q: readonly Pt[]): { inside: Pt[]; outside: Pt[][] } => {
  let cur: Pt[] = [...p];
  const outside: Pt[][] = [];
  const ring = upRing(q);
  for (let i = 0; i < ring.length; i += 1) {
    const [a, b] = [ring[i]!, ring[(i + 1) % ring.length]!];
    const [dx, dz] = [b[0] - a[0], b[1] - a[1]];
    const l = Math.hypot(dx, dz);
    if (l < 1e-6) continue;
    const [nx, nz] = [-dz / l, dx / l];
    const [inPart, outPart] = splitPlane(cur, nx, nz, a[0] * nx + a[1] * nz);
    if (outPart.length) outside.push(outPart);
    if (!inPart.length) return { inside: [], outside: [[...p]] };
    cur = inPart;
  }
  return { inside: cur, outside };
};

const pointInPoly = (wx: number, wz: number, poly: readonly Pt[]): boolean => {
  const ring = upRing(poly);
  for (let i = 0; i < ring.length; i += 1) {
    const [a, b] = [ring[i]!, ring[(i + 1) % ring.length]!];
    const [dx, dz] = [b[0] - a[0], b[1] - a[1]];
    if (-(wx - a[0]) * dz + (wz - a[1]) * dx > 1e-5 * Math.hypot(dx, dz)) return false;
  }
  return true;
};

const quantizePoly = (poly: readonly Pt[], x0: number, z0: number): Pt[] => {
  const raw: Pt[] = [];
  for (const [wx, wz] of upRing(poly)) {
    const qx = Math.max(0, Math.min(STREET_SUB, Math.round((wx - x0) * STREET_SUB)));
    const qz = Math.max(0, Math.min(STREET_SUB, Math.round((wz - z0) * STREET_SUB)));
    const prev = raw.at(-1);
    if (!prev || prev[0] !== qx || prev[1] !== qz) raw.push([qx, qz]);
  }
  if (raw.length > 1 && raw[0]![0] === raw.at(-1)![0] && raw[0]![1] === raw.at(-1)![1]) raw.pop();
  return raw.length >= 3 && Math.abs(area2(raw)) >= 0.5 ? raw : [];
};

const encodePiece = (
  poly: readonly Pt[],
  x0: number,
  z0: number,
  tile: string,
  curbH: number,
  edge: BorderEdgeClass,
  riserTest?: (mx: number, mz: number, onx: number, onz: number) => boolean,
): StreetSectionPiece | null => {
  const raw = quantizePoly(poly, x0, z0);
  if (!raw.length) return null;
  let riserMask = 0;
  if (curbH > 0 && riserTest) {
    for (let i = 0; i < raw.length; i += 1) {
      const [a, b] = [raw[i]!, raw[(i + 1) % raw.length]!];
      const [dx, dz] = [b[0] - a[0], b[1] - a[1]];
      const l = Math.hypot(dx, dz);
      if (l < 1e-4) continue;
      const mx = x0 + (a[0] + b[0]) / (2 * STREET_SUB);
      const mz = z0 + (a[1] + b[1]) / (2 * STREET_SUB);
      if (riserTest(mx, mz, -dz / l, dx / l)) riserMask |= 1 << i;
    }
  }
  const pts = raw.flatMap(([x, z]) => [x, z]);
  return riserMask > 0 ? { pts, tile, curbH, edge, riserMask } : { pts, tile, curbH, edge };
};

// --- Corridor & plaza extraction ---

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
  lanes: readonly {
    readonly width: number;
    readonly offset: number;
    readonly surface: string;
  }[],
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
      if (prev && prev.tile === tile && Math.abs(prev.hi - lo) < 1e-4) prev.hi = hi;
      else bands.push({ lo, hi, tile, curbH: 0, edge: 'none', outer: false });
    }
  } else
    bands.push({
      lo: -halfW,
      hi: halfW,
      tile: fallback,
      curbH: 0,
      edge: 'none',
      outer: false,
    });
  const hasCurb = edge.kind === 'curb' || edge.kind === 'gutter';
  let outerW = halfW;
  if (hasCurb) {
    const isGutter = edge.kind === 'gutter';
    const tile = isGutter
      ? ROAD_MARKINGS.stormDrainGrate.coreTile
      : (edge.surface ?? ROAD_MARKINGS.curbStone.coreTile);
    const curbH = isGutter ? 0 : Math.max(0, edge.height || M.defaultCurbHeightM);
    const b: BorderEdgeClass = isGutter ? 'none' : 'curb';
    bands.unshift({
      lo: -halfW - CURB_WIDTH_M,
      hi: -halfW,
      tile,
      curbH,
      edge: b,
      outer: true,
    });
    bands.push({
      lo: halfW,
      hi: halfW + CURB_WIDTH_M,
      tile,
      curbH,
      edge: b,
      outer: true,
    });
    outerW = halfW + CURB_WIDTH_M;
  } else if (edge.kind === 'shoulder') {
    const tile = edge.surface ?? ROAD_MARKINGS.sidewalkPaver.coreTile;
    bands.unshift({
      lo: -halfW - M.shoulderDefaultM,
      hi: -halfW,
      tile,
      curbH: 0,
      edge: 'worn',
      outer: true,
    });
    bands.push({
      lo: halfW,
      hi: halfW + M.shoulderDefaultM,
      tile,
      curbH: 0,
      edge: 'worn',
      outer: true,
    });
    outerW = halfW + M.shoulderDefaultM;
  }
  return { bands, outerW, hasCurb };
};

const makeCorridor = (
  id: string,
  priority: number,
  pts: readonly (readonly [number, number, number])[],
  width: number,
  lanes: readonly {
    readonly width: number;
    readonly offset: number;
    readonly surface: string;
  }[],
  edge: StreetSectionEdge,
  code: number,
  bindings: RoadBindings | undefined,
  win: StreetBorderWindow,
): Corridor | null => {
  const segs = buildSegs(pts);
  if (!segs.length) return null;
  const { bands, outerW, hasCurb } = buildBands(width, lanes, edge, code, bindings);
  let [x0, x1, z0, z1] = [Infinity, -Infinity, Infinity, -Infinity];
  for (const s of segs) {
    [x0, x1] = [Math.min(x0, s.ax, s.bx), Math.max(x1, s.ax, s.bx)];
    [z0, z1] = [Math.min(z0, s.az, s.bz), Math.max(z1, s.az, s.bz)];
  }
  const pad = outerW + 1.5;
  if (x1 + pad < win.minX || x0 - pad > win.maxX || z1 + pad < win.minZ || z0 - pad > win.maxZ)
    return null;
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
  win: StreetBorderWindow,
): Corridor | null => {
  if (r.routeKind === 'ferry' || r.points.length < 2) return null;
  const pe = r.profile?.edge;
  const edge: StreetSectionEdge = pe
    ? {
        kind: pe.kind,
        height: pe.height,
        ...(pe.surface ? { surface: pe.surface } : {}),
      }
    : { kind: 'none', height: 0 };
  return makeCorridor(
    `road:${r.name}`,
    300,
    r.points,
    r.width,
    r.profile?.lanes ?? [],
    edge,
    r.profile ? r.profile.code : surfaceIndexOf(r.surface),
    bindings,
    win,
  );
};

const collectSettlementCorridors = (
  s: WorldCompiledSettlement,
  bindings: RoadBindings | undefined,
  win: StreetBorderWindow,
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
      win,
    );
    if (c) out.push(c);
  }
};

const collectCorridors = (
  roads: readonly WorldCompiledRoad[],
  settlements: readonly WorldCompiledSettlement[],
  bindings: RoadBindings | undefined,
  win: StreetBorderWindow,
): Corridor[] => {
  const out: Corridor[] = [];
  for (const r of roads) {
    const c = collectRoadCorridor(r, bindings, win);
    if (c) out.push(c);
  }
  for (const s of settlements) collectSettlementCorridors(s, bindings, win, out);
  return out.sort((a, b) => b.priority - a.priority || compareText(a.id, b.id));
};

const collectPlazas = (
  settlements: readonly WorldCompiledSettlement[],
  win: StreetBorderWindow,
): Plaza[] => {
  const out: Plaza[] = [];
  for (const s of settlements) {
    const v = s.village;
    if (!v || v.center === 'none') continue;
    const [[px, pz], r] = [v.plazaCenter, v.plazaRadius];
    if (
      px + r + 2 < win.minX ||
      px - r - 2 > win.maxX ||
      pz + r + 2 < win.minZ ||
      pz - r - 2 > win.maxZ
    )
      continue;
    out.push({
      px,
      pz,
      r,
      edge: v.theme?.features.sidewalks ? 'none' : 'worn',
    });
  }
  return out;
};

// --- Settled cell surface snapshot (windowed with margin) ---

const buildBlockedSet = (
  settlements: readonly WorldCompiledSettlement[],
  minCx: number,
  maxCx: number,
  minCz: number,
  maxCz: number,
): Set<number> => {
  const blocked = new Set<number>();
  for (const s of settlements) {
    for (const p of s.placements) {
      const rad = (p.facingDeg * Math.PI) / 180;
      const [fx, fz, rx, rz] = [Math.sin(rad), Math.cos(rad), Math.cos(rad), -Math.sin(rad)];
      const [hw, hd] = [p.footprint[0] * 0.5, p.footprint[1] * 0.5];
      const r = Math.hypot(hw, hd) + 0.5;
      const cz0 = Math.max(minCz, worldToCell(p.position[2] - r));
      const cz1 = Math.min(maxCz, worldToCell(p.position[2] + r));
      const cx0 = Math.max(minCx, worldToCell(p.position[0] - r));
      const cx1 = Math.min(maxCx, worldToCell(p.position[0] + r));
      for (let cz = cz0; cz <= cz1; cz += 1) {
        const wz = cellWorldMin(cz) + 0.5;
        for (let cx = cx0; cx <= cx1; cx += 1) {
          const [dx, dz] = [cellWorldMin(cx) + 0.5 - p.position[0], wz - p.position[2]];
          if (Math.abs(dx * fx + dz * fz) <= hd + 0.05 && Math.abs(dx * rx + dz * rz) <= hw + 0.05)
            blocked.add(cellKey(cx, cz));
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
  const [wx, wz] = [cellWorldMin(cx) + 0.5, cellWorldMin(cz) + 0.5];
  const idx = columnGridIndex(hf, wx, wz);
  const topY = columnTopHeight(hf, idx, wx, wz);
  const wet = waterSurface(hf.waterLevel[idx]!, topY, null) >= topY + WATER_FLUSH_OFFSET - 1e-4;
  const blocked = wet || blockedSet.has(cellKey(cx, cz)) || (hf.cavePortalMask[idx]! & 3) !== 0;
  const mask = effectiveRoadMask(hf.roadMask, idx, ROAD_MASK_MIN);
  if (mask < ROAD_MASK_MIN) return { topY, blocked, paved: false, tile: '' };
  const code = hf.roadSurface[idx]!;
  const strip = hf.roadTiles?.[idx];
  if (strip && strip.code === code) return { topY, blocked, paved: true, tile: strip.tile };
  const prof = roadSurfaceAt(code).section;
  const role = mask >= prof.coreMin ? prof.coreTile : prof.edgeTile;
  return {
    topY,
    blocked,
    paved: true,
    tile: 'base' in prof ? role : roleTile(bindings, role),
  };
};

// --- Multi-corridor non-overlapping cell partitioning ---

const segHitsBox = (seg: Seg, x0: number, z0: number, pad: number): boolean =>
  x0 + 1 >= Math.min(seg.ax, seg.bx) - pad &&
  x0 <= Math.max(seg.ax, seg.bx) + pad &&
  z0 + 1 >= Math.min(seg.az, seg.bz) - pad &&
  z0 <= Math.max(seg.az, seg.bz) + pad;

const clipSegBox = (box: readonly Pt[], seg: Seg): Pt[] => {
  const [sLim, eLim] = [
    seg.ax * seg.ms[0] + seg.az * seg.ms[1],
    seg.bx * seg.me[0] + seg.bz * seg.me[1],
  ];
  return clipPlane(clipPlane(box, -seg.ms[0], -seg.ms[1], -sLim), -seg.me[0], -seg.me[1], -eLim);
};

const clipPlazaCut = (
  polys: readonly Pt[][],
  plaza: Plaza,
  tile: string,
): { inside: PaintedPoly[]; outside: Pt[][] } => {
  const inside: PaintedPoly[] = [];
  const outside: Pt[][] = [];
  for (const p of polys) {
    const ds = p.map(([x, z]) => Math.hypot(x - plaza.px, z - plaza.pz) - plaza.r);
    const nIn = ds.filter((d) => d <= 0).length;
    if (nIn === p.length) {
      inside.push({ poly: p, tile, curbH: 0, edge: plaza.edge });
      continue;
    }
    if (nIn === 0) {
      outside.push(p);
      continue;
    }
    const [inP, outP]: [Pt[], Pt[]] = [[], []];
    for (let i = 0; i < p.length; i += 1) {
      const [a, b, da, db] = [p[i]!, p[(i + 1) % p.length]!, ds[i]!, ds[(i + 1) % p.length]!];
      (da <= 0 ? inP : outP).push(a);
      if (da <= 0 !== db <= 0) {
        const t = da / (da - db);
        const cut: Pt = [snap16(a[0] + (b[0] - a[0]) * t), snap16(a[1] + (b[1] - a[1]) * t)];
        inP.push(cut);
        outP.push(cut);
      }
    }
    if (validPoly(inP).length) inside.push({ poly: inP, tile, curbH: 0, edge: plaza.edge });
    if (validPoly(outP).length) outside.push(outP);
  }
  return { inside, outside };
};

const inPlazaMargin = (plazas: readonly Plaza[], wx: number, wz: number, extra: number): boolean =>
  plazas.some((p) => Math.hypot(wx - p.px, wz - p.pz) <= p.r + extra);

const segCurbIntervals = (
  c: Corridor,
  seg: Seg,
  bp: readonly Pt[],
): { poly: Pt[]; isDrain: boolean }[] => {
  if (!c.drains.length) return [{ poly: [...bp], isDrain: false }];
  let [sMin, sMax] = [Infinity, -Infinity];
  for (const [x, z] of bp) {
    const s = seg.along0 + (x - seg.ax) * seg.tx + (z - seg.az) * seg.tz;
    sMin = Math.min(sMin, s);
    sMax = Math.max(sMax, s);
  }
  const active = c.drains.filter(
    (d) => d + M.drainInletHalfLenM > sMin + 1e-4 && d - M.drainInletHalfLenM < sMax - 1e-4,
  );
  if (!active.length) return [{ poly: [...bp], isDrain: false }];
  const s0 = seg.ax * seg.tx + seg.az * seg.tz - seg.along0;
  const out: { poly: Pt[]; isDrain: boolean }[] = [];
  let rest: Pt[][] = [[...bp]];
  for (const d of active) {
    const [dLo, dHi] = [d - M.drainInletHalfLenM, d + M.drainInletHalfLenM];
    const nextRest: Pt[][] = [];
    for (const r of rest) {
      const [afterLo, beforeLo] = splitPlane(r, -seg.tx, -seg.tz, -(s0 + dLo));
      if (beforeLo.length) out.push({ poly: beforeLo, isDrain: false });
      if (afterLo.length) {
        const [mid, afterHi] = splitPlane(afterLo, seg.tx, seg.tz, s0 + dHi);
        if (mid.length) out.push({ poly: mid, isDrain: true });
        if (afterHi.length) nextRest.push(afterHi);
      }
    }
    rest = nextRest;
  }
  for (const r of rest) out.push({ poly: r, isDrain: false });
  return out;
};

const paintInto = (
  remaining: Pt[][],
  painted: PaintedPoly[],
  poly: readonly Pt[],
  tile: string,
  curbH: number,
  edge: BorderEdgeClass,
): Pt[][] => {
  const next: Pt[][] = [];
  for (const r of remaining) {
    const { inside, outside } = subtractConvex(r, poly);
    if (inside.length) painted.push({ poly: inside, tile, curbH, edge });
    for (const o of outside) next.push(o);
  }
  return next;
};

const segCurbState = (
  c: Corridor,
  seg: Seg,
  wx: number,
  wz: number,
  curbH: number,
): 'none' | 'interior' | 'raised' => {
  const proj = (wx - seg.ax) * seg.tx + (wz - seg.az) * seg.tz;
  if (proj < -1e-4 || proj > seg.len + 1e-4) return 'none';
  const lat = (wx - seg.ax) * seg.nx + (wz - seg.az) * seg.nz;
  if (Math.abs(lat) > c.outerW + 1e-4) return 'none';
  const band = c.bands.find((b) => lat >= b.lo - 1e-4 && lat <= b.hi + 1e-4);
  if (!band) return 'none';
  if (!band.outer) return 'interior';
  const along = seg.along0 + proj;
  const isDrain = c.drains.some((d) => Math.abs(along - d) <= M.drainInletHalfLenM);
  return band.curbH >= curbH - 1e-4 && !isDrain ? 'raised' : 'none';
};

const hasSameCurbOutside = (
  wx: number,
  wz: number,
  curbH: number,
  painted: readonly PaintedPoly[],
  x0: number,
  z0: number,
  active: readonly Corridor[],
): boolean => {
  if (wx >= x0 + 1e-4 && wx <= x0 + 1 - 1e-4 && wz >= z0 + 1e-4 && wz <= z0 + 1 - 1e-4)
    return painted.some((p) => p.curbH >= curbH - 1e-4 && pointInPoly(wx, wz, p.poly));
  let raised = false;
  for (const c of active) {
    for (const seg of c.segs) {
      const state = segCurbState(c, seg, wx, wz, curbH);
      if (state === 'interior') return false;
      if (state === 'raised') raised = true;
    }
  }
  return raised;
};

const paintBand = (
  c: Corridor,
  seg: Seg,
  segClip: readonly Pt[],
  d0: number,
  band: Band,
  rem: Pt[][],
  painted: PaintedPoly[],
): Pt[][] => {
  const bp = clipPlane(
    clipPlane(segClip, -seg.nx, -seg.nz, -(d0 + band.lo)),
    seg.nx,
    seg.nz,
    d0 + band.hi,
  );
  if (!bp.length) return rem;
  if (band.curbH <= 0) return paintInto(rem, painted, bp, band.tile, 0, band.edge);
  let cur = rem;
  for (const part of segCurbIntervals(c, seg, bp)) {
    cur = paintInto(
      cur,
      painted,
      part.poly,
      part.isDrain ? ROAD_MARKINGS.stormDrainGrate.coreTile : band.tile,
      part.isDrain ? 0 : band.curbH,
      part.isDrain ? 'none' : band.edge,
    );
  }
  return cur;
};

const paintPass = (
  box: readonly Pt[],
  active: readonly Corridor[],
  outerPass: boolean,
  remaining: Pt[][],
  painted: PaintedPoly[],
): Pt[][] => {
  let rem = remaining;
  for (const c of active) {
    for (const seg of c.segs) {
      if (!rem.length || !segHitsBox(seg, box[0]![0], box[0]![1], c.outerW + 1.5)) continue;
      const segClip = clipSegBox(box, seg);
      if (!segClip.length) continue;
      const d0 = seg.ax * seg.nx + seg.az * seg.nz;
      for (const band of c.bands) {
        if (band.outer === outerPass && rem.length)
          rem = paintBand(c, seg, segClip, d0, band, rem, painted);
      }
    }
  }
  return rem;
};

const applyPlazasToRem = (
  rem: Pt[][],
  plazas: readonly Plaza[],
  wx: number,
  wz: number,
  tile: string,
  painted: PaintedPoly[],
): { rem: Pt[][]; changed: boolean } => {
  let cur = rem;
  let changed = false;
  for (const plaza of plazas) {
    if (Math.abs(Math.hypot(wx - plaza.px, wz - plaza.pz) - plaza.r) > 1.5) continue;
    const cut = clipPlazaCut(cur, plaza, tile);
    if (!cut.inside.length || !cut.outside.length) continue;
    changed = true;
    painted.push(...cut.inside);
    cur = cut.outside;
  }
  return { rem: cur, changed };
};

const resolveCellRecord = (
  cx: number,
  cz: number,
  info: CellInfo,
  active: readonly Corridor[],
  plazas: readonly Plaza[],
): StreetSectionRecord | null => {
  const [x0, z0] = [cellWorldMin(cx), cellWorldMin(cz)];
  const [wx, wz] = [x0 + 0.5, z0 + 0.5];
  const box: readonly Pt[] = [
    [x0, z0],
    [x0 + 1, z0],
    [x0 + 1, z0 + 1],
    [x0, z0 + 1],
  ];
  const painted: PaintedPoly[] = [];
  let rem = paintPass(box, active, false, [[...box]], painted);
  rem = paintPass(box, active, true, rem, painted);
  const rawTile = info.paved ? info.tile : '';
  const hasCorridor = painted.length > 0;
  const trimBg =
    info.paved &&
    !inPlazaMargin(plazas, wx, wz, 1.5) &&
    active.some((c) => c.ownTiles.has(info.tile));
  const bgTile = trimBg ? '' : rawTile;
  const pz =
    rem.length && info.paved && plazas.length
      ? applyPlazasToRem(rem, plazas, wx, wz, info.tile, painted)
      : { rem, changed: false };
  for (const r of pz.rem) painted.push({ poly: r, tile: bgTile, curbH: 0, edge: 'none' });
  if (!hasCorridor && !pz.changed && bgTile === rawTile) return null;
  if (painted.every((p) => p.curbH === 0 && p.tile === rawTile)) return null;
  const pieces: StreetSectionPiece[] = [];
  for (const p of painted) {
    const enc = encodePiece(
      p.poly,
      x0,
      z0,
      p.tile,
      p.curbH,
      p.edge,
      (mx, mz, onx, onz) =>
        !hasSameCurbOutside(mx + onx * 0.04, mz + onz * 0.04, p.curbH, painted, x0, z0, active),
    );
    if (enc) pieces.push(enc);
  }
  return !pieces.length || pieces.every((p) => p.curbH === 0 && p.tile === rawTile)
    ? null
    : { pieces };
};

// --- Corner chamfering (for remaining unowned 1m orthogonal paved steps at equal height) ---

const CHAMFER_CUTS: readonly {
  nx: number;
  nz: number;
  lim: number;
  tri: readonly Pt[];
}[] = [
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

const evalCornerChamfer = (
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
  if (quad.some((q) => owned.has(cellKey(q.cx, q.cz)))) return;
  const infos = quad.map((q) => infoOf(q.cx, q.cz));
  if (infos.some((i) => i.blocked || i.topY !== infos[0]!.topY)) return;
  const nPaved = infos.filter((i) => i.paved).length;
  if (nPaved !== 1 && nPaved !== 3) return;
  const iMin = infos.findIndex((i) => (nPaved === 1 ? i.paved : !i.paved));
  const key = cellKey(quad[iMin]!.cx, quad[iMin]!.cz);
  const list = chamfers.get(key) ?? [];
  list.push([quad[iMin]!.ci, nPaved === 1 ? '' : infos[(iMin + 1) % 4]!.tile]);
  chamfers.set(key, list);
};

const collectCandidateCells = (
  corridors: readonly Corridor[],
  plazas: readonly Plaza[],
  wx0: number,
  wx1: number,
  wz0: number,
  wz1: number,
): Map<number, Corridor[]> => {
  const cells = new Map<number, Corridor[]>();
  const add = (cx: number, cz: number, c?: Corridor) => {
    const k = cellKey(cx, cz);
    let list = cells.get(k);
    if (!list) {
      list = [];
      cells.set(k, list);
    }
    if (c && list.at(-1) !== c) list.push(c);
  };
  for (const c of corridors) {
    const pad = c.outerW + 1.5;
    for (const seg of c.segs) {
      const cx0 = Math.max(wx0, worldToCell(Math.min(seg.ax, seg.bx) - pad));
      const cx1 = Math.min(wx1, worldToCell(Math.max(seg.ax, seg.bx) + pad));
      const cz0 = Math.max(wz0, worldToCell(Math.min(seg.az, seg.bz) - pad));
      const cz1 = Math.min(wz1, worldToCell(Math.max(seg.az, seg.bz) + pad));
      for (let cz = cz0; cz <= cz1; cz += 1) {
        for (let cx = cx0; cx <= cx1; cx += 1) add(cx, cz, c);
      }
    }
  }
  for (const p of plazas) {
    const cx0 = Math.max(wx0, worldToCell(p.px - p.r - 2));
    const cx1 = Math.min(wx1, worldToCell(p.px + p.r + 2));
    const cz0 = Math.max(wz0, worldToCell(p.pz - p.r - 2));
    const cz1 = Math.min(wz1, worldToCell(p.pz + p.r + 2));
    for (let cz = cz0; cz <= cz1; cz += 1) {
      for (let cx = cx0; cx <= cx1; cx += 1) {
        if (Math.abs(Math.hypot(cx + 0.5 - p.px, cz + 0.5 - p.pz) - p.r) <= 1.5) add(cx, cz);
      }
    }
  }
  return cells;
};

const resolveChamfersInWindow = (
  wx0: number,
  wx1: number,
  wz0: number,
  wz1: number,
  minC: number,
  maxC: number,
  infoOf: (cx: number, cz: number) => CellInfo,
  owned: ReadonlySet<number>,
  sections: StreetSectionMap,
): void => {
  const chamfers = new Map<number, (readonly [number, string])[]>();
  const checked = new Set<number>();
  const [cx0, cx1] = [Math.max(minC + 1, wx0 - 1), Math.min(maxC - 1, wx1 + 1)];
  const [cz0, cz1] = [Math.max(minC + 1, wz0 - 1), Math.min(maxC - 1, wz1 + 1)];
  for (let cz = cz0; cz <= cz1; cz += 1) {
    for (let cx = cx0; cx <= cx1; cx += 1) {
      if (!infoOf(cx, cz).paved) continue;
      for (const [dvx, dvz] of [
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1],
      ] as const) {
        const [vx, vz] = [cx + dvx, cz + dvz];
        const ck = cellKey(vx, vz);
        if (vx <= minC || vz <= minC || vx >= maxC + 1 || vz >= maxC + 1 || checked.has(ck))
          continue;
        checked.add(ck);
        evalCornerChamfer(vx, vz, infoOf, owned, chamfers);
      }
    }
  }
  for (const [k, corners] of chamfers) {
    const [cx, cz] = decodeCellKey(k);
    if (cx < wx0 || cx > wx1 || cz < wz0 || cz > wz1 || owned.has(k)) continue;
    const pieces = clipChamferCell(infoOf(cx, cz).tile, corners);
    if (pieces) sections[k] = { pieces };
  }
};

/**
 * Resolves street, plaza, and worn turf borders inside `window` (default: full heightfield)
 * using world-metre coordinates and `STREET_BORDER_MARGIN_M` halo reads.
 */
export const resolveWorldStreetBorders = (
  hf: WorldHeightfield,
  roads: readonly WorldCompiledRoad[],
  settlements: readonly WorldCompiledSettlement[],
  bindings: RoadBindings | undefined,
  _seed: number,
  sections: StreetSectionMap,
  window?: StreetBorderWindow,
): void => {
  const half = hf.size * 0.5;
  const [minC, maxC] = [worldToCell(-half), worldToCell(half) - 1];
  const win: StreetBorderWindow = window ?? {
    minX: -half,
    minZ: -half,
    maxX: half,
    maxZ: half,
  };
  const [wx0, wx1] = [
    Math.max(minC, worldToCell(win.minX)),
    Math.min(maxC, worldToCell(win.maxX - 1e-9)),
  ];
  const [wz0, wz1] = [
    Math.max(minC, worldToCell(win.minZ)),
    Math.min(maxC, worldToCell(win.maxZ - 1e-9)),
  ];
  if (!window) {
    for (const k of Object.keys(sections)) delete sections[Number(k)];
  }
  if (wx0 > wx1 || wz0 > wz1) return;
  const blocked = buildBlockedSet(
    settlements,
    Math.max(minC, wx0 - STREET_BORDER_MARGIN_M),
    Math.min(maxC, wx1 + STREET_BORDER_MARGIN_M),
    Math.max(minC, wz0 - STREET_BORDER_MARGIN_M),
    Math.min(maxC, wz1 + STREET_BORDER_MARGIN_M),
  );
  const cache = new Map<number, CellInfo>();
  const infoOf = (cx: number, cz: number): CellInfo => {
    const k = cellKey(cx, cz);
    let hit = cache.get(k);
    if (!hit) {
      hit = readCellInfo(hf, bindings, blocked, cx, cz);
      cache.set(k, hit);
    }
    return hit;
  };
  const corridors = collectCorridors(roads, settlements, bindings, win);
  const plazas = collectPlazas(settlements, win);
  const owned = new Set<number>();
  for (const [k, active] of collectCandidateCells(corridors, plazas, wx0, wx1, wz0, wz1)) {
    const [cx, cz] = decodeCellKey(k);
    const info = infoOf(cx, cz);
    if (info.blocked) continue;
    const rec = resolveCellRecord(cx, cz, info, active, plazas);
    if (rec) sections[k] = rec;
    if (rec || active.length) owned.add(k);
  }
  resolveChamfersInWindow(wx0, wx1, wz0, wz1, minC, maxC, infoOf, owned, sections);
};
