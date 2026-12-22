/**
 * Single post-producer border stage resolving roads, lanes, plazas, corner returns, and worn
 * turf boundaries into sparse world-coordinate 1/16m-lattice cell records (`curbProfile.sections`).
 */
import { compareText } from '@ashfox/internal-contracts';
import {
  ROAD_MARKINGS,
  STREET_SECTION_METRICS as M,
} from '../../../../../library/sdk/spec/roadSurfaces';
import { columnGridIndex, columnTopHeight } from '../columnTop';
import type { WorldCompiledRoad, WorldCompiledSettlement, WorldHeightfield } from '../contract';
import { effectiveRoadMask } from '../corridorClearance';
import type { RoadBindings } from '../biomeProfiles';
import { roadSurfaceAt, streetSection, surfaceIndexOf } from '../roadSurface';
import { WATER_FLUSH_OFFSET, waterSurface } from '../waterSurface';
import { quinticTaper } from './routes';

export const STREET_SUB = 16;
/** Halo margin in metres covering corner returns and short curb-run pruning. */
export const STREET_BORDER_MARGIN_M = 4;
export type BorderEdgeClass = 'hard' | 'worn' | 'curb' | 'none';
export type StreetEdgeKind = 'none' | 'shoulder' | 'curb' | 'gutter';
export type DrainDirection = -1 | 0 | 1;
export type StreetBorderSurface = Pick<
  WorldHeightfield,
  | 'size'
  | 'gridSize'
  | 'cellSize'
  | 'heights'
  | 'seaLevel'
  | 'roadMask'
  | 'roadSurface'
  | 'roadTiles'
  | 'waterLevel'
  | 'cavePortalMask'
>;
export interface StreetBorderWindow {
  readonly minX: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxZ: number;
}
export interface StreetBorderOptions {
  readonly window?: StreetBorderWindow;
  readonly owners?: Record<number, readonly string[]>;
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
type Box = readonly [number, number, number, number];
type Info = { topY: number; blocked: boolean; paved: boolean; tile: string };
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
type Chord = { nx: number; nz: number; lim: number };
type Corridor = {
  id: string;
  prio: number;
  hw: number;
  ow: number;
  curb: boolean;
  retR: number;
  eTile: string;
  oBand: Band | null;
  bands: Band[];
  tiles: Set<string>;
  drains: readonly number[];
  segs: Seg[];
  box: Box;
  caps: [Chord[][], Chord[][]];
};
type Fillet = {
  id: string;
  prio: number;
  box: Box;
  inner: Pt[][];
  iTile: string;
  outer: Pt[][];
  oBand: Band | null;
};
type Plaza = { px: number; pz: number; r: number; edge: BorderEdgeClass };
type Painted = { poly: Pt[]; tile: string; curbH: number; edge: BorderEdgeClass; owner: string };
type Obs = {
  px: number;
  pz: number;
  fx: number;
  fz: number;
  rx: number;
  rz: number;
  hw: number;
  hd: number;
  r: number;
};
type Pending = {
  painted: Painted[];
  raw: string;
  act: Corridor[];
  pcs: StreetSectionPiece[];
  own: string[];
};
type CNode = { k: number; idx: number; vs: Pt[]; flat: string };

const [ROAD_MIN, CURB_W, CH, ARC_N] = [0.36, 0.35, 6 / STREET_SUB, 6];
const [BIAS, STRIDE, EPS, MIN_A2] = [1 << 23, 1 << 24, 1e-7, 0.5 / (STREET_SUB * STREET_SUB)];

export const worldToCell = (w: number): number => Math.floor(w + 1e-9);
export const cellWorldMin = (c: number): number => c;
export const cellKey = (x: number, z: number): number => (z + BIAS) * STRIDE + (x + BIAS);
const decKey = (k: number): [number, number] => {
  const z = Math.floor(k / STRIDE) - BIAS;
  return [k - (z + BIAS) * STRIDE - BIAS, z];
};
const snap16 = (v: number): number => Math.round(v * STREET_SUB) / STREET_SUB;
const clC = (w: number, lo: number, hi: number): number =>
  Math.max(lo, Math.min(hi, worldToCell(w)));
const hitW = (b: Box, w: StreetBorderWindow, p = 0): boolean =>
  b[1] + p >= w.minX && b[0] - p <= w.maxX && b[3] + p >= w.minZ && b[2] - p <= w.maxZ;
const wrapDa = (a0: number, a1: number): number => {
  let d = a1 - a0;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
};
const forBox = (
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  b: Box,
  fn: (x: number, z: number) => void,
) => {
  for (let z = clC(z0, b[2], b[3]); z <= clC(z1, b[2], b[3]); z += 1)
    for (let x = clC(x0, b[0], b[1]); x <= clC(x1, b[0], b[1]); x += 1) fn(x, z);
};
const bindTile = (bs: RoadBindings | undefined, r: string): string =>
  bs && r in bs ? bs[r as keyof RoadBindings] : r;

export const resolveDrainStationsFromPoints = (
  pts: readonly (readonly [number, number, number])[],
  endMargin = M.drainEndMarginM,
): readonly number[] => {
  if (pts.length < 3) return [];
  const arc = [0];
  for (let i = 1; i < pts.length; i += 1)
    arc.push(arc[i - 1]! + Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![2] - pts[i - 1]![2]));
  const tot = arc.at(-1)!;
  if (tot <= endMargin * 2) return [];
  const out: number[] = [];
  for (let i = 1; i < pts.length - 1; i += 1) {
    const [s, py, y, ny] = [arc[i]!, pts[i - 1]![1], pts[i]![1], pts[i + 1]![1]];
    if (s < endMargin || s > tot - endMargin) continue;
    const min = (y < py - M.drainSlopeEps && y <= ny) || (y <= py && y < ny - M.drainSlopeEps);
    if (min && (!out.length || s - out.at(-1)! > M.drainInletHalfLenM * 2)) out.push(s);
  }
  return out;
};

export const sampleStreetEdge = (
  edge: StreetSectionEdge | undefined,
  s: number,
  tot: number,
  opts?: StreetDrainOptions,
) => {
  const kind = edge?.kind ?? 'curb';
  if (kind === 'none') return null;
  const dir: DrainDirection = opts?.drainageDirection ?? 0;
  if (kind === 'shoulder') {
    const tile = edge?.surface ?? ROAD_MARKINGS.sidewalkPaver.coreTile;
    return {
      code: ROAD_MARKINGS.sidewalkPaver.id,
      verge: 'none' as const,
      tile,
      curbRevealM: 0,
      drainageDirection: dir,
    };
  }
  let dw = kind === 'gutter' ? 1 : 0;
  const inM =
    !(tot > M.drainEndMarginM * 2) || (s >= M.drainEndMarginM && s <= tot - M.drainEndMarginM);
  if (kind === 'curb' && inM && opts?.drainStations?.length)
    for (const d of opts.drainStations)
      if (Math.abs(s - d) <= M.drainInletHalfLenM)
        dw = Math.max(dw, quinticTaper(Math.abs(s - d) / M.drainInletHalfLenM));
  const isD = kind === 'gutter' || dw >= 0.5;
  const core = isD ? ROAD_MARKINGS.stormDrainGrate.coreTile : ROAD_MARKINGS.curbStone.coreTile;
  return {
    code: isD ? ROAD_MARKINGS.stormDrainGrate.id : ROAD_MARKINGS.curbStone.id,
    verge: isD ? ('drain' as const) : ('curb' as const),
    tile: isD && kind === 'curb' ? core : (edge?.surface ?? core),
    curbRevealM: isD ? 0 : Math.max(0, edge?.height ?? M.defaultCurbHeightM),
    drainageDirection: dir,
  };
};

// --- 2D convex geometry & lattice encoding ---

const area2 = (p: readonly Pt[]): number => {
  let a = 0;
  for (let i = 0; i < p.length; i += 1) {
    const [u, v] = [p[i]!, p[(i + 1) % p.length]!];
    a += u[0] * v[1] - v[0] * u[1];
  }
  return a;
};
const upRing = (p: readonly Pt[]): Pt[] => (area2(p) > 0 ? [...p].reverse() : [...p]);
const okP = (p: Pt[]): Pt[] => (p.length >= 3 && Math.abs(area2(p)) > MIN_A2 ? p : []);

const splitP = (p: readonly Pt[], nx: number, nz: number, lim: number): [Pt[], Pt[]] => {
  if (p.length < 3) return [[], []];
  const [inP, outP]: [Pt[], Pt[]] = [[], []];
  for (let i = 0; i < p.length; i += 1) {
    const [a, b] = [p[i]!, p[(i + 1) % p.length]!];
    const [da, db] = [a[0] * nx + a[1] * nz - lim, b[0] * nx + b[1] * nz - lim];
    if (da <= EPS) inP.push(a);
    if (da >= -EPS) outP.push(a);
    if ((da < -EPS && db > EPS) || (da > EPS && db < -EPS)) {
      const t = da / (da - db);
      const cut: Pt = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      inP.push(cut);
      outP.push(cut);
    }
  }
  return [okP(inP), okP(outP)];
};
const clipP = (p: readonly Pt[], nx: number, nz: number, lim: number): Pt[] =>
  splitP(p, nx, nz, lim)[0];

const subConvex = (p: readonly Pt[], q: readonly Pt[]): { inP: Pt[]; out: Pt[][] } => {
  let cur: Pt[] = [...p];
  const [out, ring]: [Pt[][], Pt[]] = [[], upRing(q)];
  for (let i = 0; i < ring.length; i += 1) {
    const [a, b] = [ring[i]!, ring[(i + 1) % ring.length]!];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (l < 1e-6) continue;
    const [nx, nz] = [-(b[1] - a[1]) / l, (b[0] - a[0]) / l];
    const [ip, op] = splitP(cur, nx, nz, a[0] * nx + a[1] * nz);
    if (op.length) out.push(op);
    if (!ip.length) return { inP: [], out: [[...p]] };
    cur = ip;
  }
  return { inP: cur, out };
};

const inPoly = (wx: number, wz: number, poly: readonly Pt[]): boolean => {
  const ring = upRing(poly);
  return ring.every((a, i) => {
    const b = ring[(i + 1) % ring.length]!;
    const [dx, dz] = [b[0] - a[0], b[1] - a[1]];
    return -(wx - a[0]) * dz + (wz - a[1]) * dx <= 1e-5 * Math.hypot(dx, dz);
  });
};

const encPiece = (
  poly: readonly Pt[],
  x0: number,
  z0: number,
  tile: string,
  curbH: number,
  edge: BorderEdgeClass,
  rTest?: (mx: number, mz: number, onx: number, onz: number) => boolean,
): StreetSectionPiece | null => {
  const raw: Pt[] = [];
  for (const [wx, wz] of upRing(poly)) {
    const q: Pt = [
      Math.max(0, Math.min(STREET_SUB, Math.round((wx - x0) * STREET_SUB))),
      Math.max(0, Math.min(STREET_SUB, Math.round((wz - z0) * STREET_SUB))),
    ];
    if (!raw.length || raw.at(-1)![0] !== q[0] || raw.at(-1)![1] !== q[1]) raw.push(q);
  }
  if (raw.length > 1 && raw[0]![0] === raw.at(-1)![0] && raw[0]![1] === raw.at(-1)![1]) raw.pop();
  if (raw.length < 3 || Math.abs(area2(raw)) < 0.5) return null;
  let riserMask = 0;
  if (curbH > 0 && rTest)
    raw.forEach((a, i) => {
      const b = raw[(i + 1) % raw.length]!;
      const [dx, dz] = [b[0] - a[0], b[1] - a[1]];
      const l = Math.hypot(dx, dz);
      const [mx, mz] = [
        x0 + (a[0] + b[0]) / (2 * STREET_SUB),
        z0 + (a[1] + b[1]) / (2 * STREET_SUB),
      ];
      if (l >= 1e-4 && rTest(mx, mz, -dz / l, dx / l)) riserMask |= 1 << i;
    });
  const pts = raw.flatMap(([x, z]) => [x, z]);
  return riserMask > 0 ? { pts, tile, curbH, edge, riserMask } : { pts, tile, curbH, edge };
};

// --- Obstacles, cell info, corridors & plazas ---

const buildObs = (sts: readonly WorldCompiledSettlement[], w: StreetBorderWindow): Obs[] => {
  const out: Obs[] = [];
  for (const s of sts)
    for (const p of s.placements) {
      const [hw, hd] = [p.footprint[0] * 0.5, p.footprint[1] * 0.5];
      const r = Math.hypot(hw, hd) + 0.5;
      if (!hitW([p.position[0] - r, p.position[0] + r, p.position[2] - r, p.position[2] + r], w))
        continue;
      const rad = (p.facingDeg * Math.PI) / 180;
      const [fx, fz, rx, rz] = [Math.sin(rad), Math.cos(rad), Math.cos(rad), -Math.sin(rad)];
      out.push({ px: p.position[0], pz: p.position[2], fx, fz, rx, rz, hw, hd, r });
    }
  return out;
};
const obsDist = (obs: readonly Obs[], wx: number, wz: number): number =>
  obs.reduce((best, o) => {
    const [dx, dz] = [wx - o.px, wz - o.pz];
    const [lx, lz] = [
      Math.abs(dx * o.rx + dz * o.rz) - o.hw,
      Math.abs(dx * o.fx + dz * o.fz) - o.hd,
    ];
    return Math.min(best, lx <= 0 && lz <= 0 ? 0 : Math.hypot(Math.max(0, lx), Math.max(0, lz)));
  }, Infinity);

const buildBlocked = (obs: readonly Obs[], b: Box, w: StreetBorderWindow): Set<number> => {
  const out = new Set<number>();
  const hb: Box = [
    clC(w.minX, b[0], b[1]),
    clC(w.maxX, b[0], b[1]),
    clC(w.minZ, b[2], b[3]),
    clC(w.maxZ, b[2], b[3]),
  ];
  for (const o of obs)
    forBox(o.px - o.r, o.px + o.r, o.pz - o.r, o.pz + o.r, hb, (cx, cz) => {
      const [dx, dz] = [cx + 0.5 - o.px, cz + 0.5 - o.pz];
      if (
        Math.abs(dx * o.fx + dz * o.fz) <= o.hd + 0.05 &&
        Math.abs(dx * o.rx + dz * o.rz) <= o.hw + 0.05
      )
        out.add(cellKey(cx, cz));
    });
  return out;
};

const readInfo = (
  hf: StreetBorderSurface,
  bs: RoadBindings | undefined,
  blk: ReadonlySet<number>,
  cx: number,
  cz: number,
): Info => {
  const [wx, wz] = [cx + 0.5, cz + 0.5];
  const idx = columnGridIndex(hf, wx, wz);
  const topY = columnTopHeight(hf, idx, wx, wz);
  const wet = waterSurface(hf.waterLevel[idx]!, topY, null) >= topY + WATER_FLUSH_OFFSET - 1e-4;
  const blocked = wet || blk.has(cellKey(cx, cz)) || (hf.cavePortalMask[idx]! & 3) !== 0;
  const mask = effectiveRoadMask(hf.roadMask, idx, ROAD_MIN);
  if (mask < ROAD_MIN) return { topY, blocked, paved: false, tile: '' };
  const [code, strip] = [hf.roadSurface[idx]!, hf.roadTiles?.[idx]];
  if (strip?.code === code) return { topY, blocked, paved: true, tile: strip.tile };
  const prof = roadSurfaceAt(code).section;
  const role = mask >= prof.coreMin ? prof.coreTile : prof.edgeTile;
  return { topY, blocked, paved: true, tile: 'base' in prof ? role : bindTile(bs, role) };
};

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
  const mt = (ax: number, az: number, bx: number, bz: number, s: number): Pt => {
    const l = Math.hypot(ax + bx, az + bz);
    return l > 1e-4 ? [((ax + bx) / l) * s, ((az + bz) / l) * s] : [bx * s, bz * s];
  };
  return raw.map((s, i) => ({
    ...s,
    nx: -s.tz,
    nz: s.tx,
    ms: raw[i - 1] ? mt(raw[i - 1]!.tx, raw[i - 1]!.tz, s.tx, s.tz, 1) : [s.tx, s.tz],
    me: raw[i + 1] ? mt(s.tx, s.tz, raw[i + 1]!.tx, raw[i + 1]!.tz, -1) : [-s.tx, -s.tz],
  }));
};

const buildLaneBands = (
  hw: number,
  w: number,
  lanes: readonly { readonly width: number; readonly offset: number; readonly surface: string }[],
  fb: string,
): Band[] => {
  if (!lanes.length) return [{ lo: -hw, hi: hw, tile: fb, curbH: 0, edge: 'none', outer: false }];
  const [minE, maxE] = [
    Math.min(...lanes.map((l) => l.offset - l.width * 0.5)),
    Math.max(...lanes.map((l) => l.offset + l.width * 0.5)),
  ];
  const [mid, sc] = [(minE + maxE) * 0.5, maxE - minE > 1e-6 && w > 0 ? w / (maxE - minE) : 1];
  const bands: Band[] = [];
  for (const l of lanes) {
    const [lo, hi, tile] = [
      (l.offset - mid - l.width * 0.5) * sc,
      (l.offset - mid + l.width * 0.5) * sc,
      l.surface || fb,
    ];
    const prev = bands.at(-1);
    if (prev?.tile === tile && Math.abs(prev.hi - lo) < 1e-4) prev.hi = hi;
    else bands.push({ lo, hi, tile, curbH: 0, edge: 'none', outer: false });
  }
  return bands;
};

const buildBands = (
  hw: number,
  w: number,
  lanes: readonly { readonly width: number; readonly offset: number; readonly surface: string }[],
  edge: StreetSectionEdge,
  fb: string,
): { bands: Band[]; oBand: Band | null; eTile: string } => {
  const bands = buildLaneBands(hw, w, lanes, fb);
  const eTile = bands.at(-1)?.tile ?? fb;
  const curb = edge.kind === 'curb' || edge.kind === 'gutter';
  if (!curb && edge.kind !== 'shoulder') return { bands, oBand: null, eTile };
  const isG = edge.kind === 'gutter';
  const [bw, tile, ch, eb]: [number, string, number, BorderEdgeClass] = curb
    ? [
        CURB_W,
        isG
          ? ROAD_MARKINGS.stormDrainGrate.coreTile
          : (edge.surface ?? ROAD_MARKINGS.curbStone.coreTile),
        isG ? 0 : Math.max(0, edge.height || M.defaultCurbHeightM),
        isG ? 'none' : 'curb',
      ]
    : [M.shoulderDefaultM, edge.surface ?? ROAD_MARKINGS.sidewalkPaver.coreTile, 0, 'worn'];
  const oBand: Band = { lo: hw, hi: hw + bw, tile, curbH: ch, edge: eb, outer: true };
  bands.unshift({ ...oBand, lo: -hw - bw, hi: -hw });
  bands.push(oBand);
  return { bands, oBand, eTile };
};

const makeCorridor = (
  id: string,
  prio: number,
  retR: number,
  pts: readonly (readonly [number, number, number])[],
  w: number,
  lanes: readonly { readonly width: number; readonly offset: number; readonly surface: string }[],
  edge: StreetSectionEdge,
  code: number,
  bs: RoadBindings | undefined,
  win: StreetBorderWindow,
): Corridor | null => {
  const segs = buildSegs(pts);
  if (!segs.length) return null;
  const hw = Math.max(0, w * 0.5);
  const { bands, oBand, eTile } = buildBands(
    hw,
    w,
    lanes,
    edge,
    bindTile(bs, roadSurfaceAt(code).slope.coreTile),
  );
  const [curb, ow] = [edge.kind === 'curb' || edge.kind === 'gutter', oBand ? oBand.hi : hw];
  const xs = segs.flatMap((s) => [s.ax, s.bx]);
  const zs = segs.flatMap((s) => [s.az, s.bz]);
  const box: Box = [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)];
  if (!hitW(box, win, ow + 1.5)) return null;
  return {
    id,
    prio,
    hw,
    ow,
    curb,
    retR,
    eTile,
    oBand,
    bands,
    tiles: new Set(bands.map((b) => b.tile)),
    drains: curb ? resolveDrainStationsFromPoints(pts) : [],
    segs,
    box,
    caps: [[], []],
  };
};

const addRoad = (
  r: WorldCompiledRoad,
  bs: RoadBindings | undefined,
  win: StreetBorderWindow,
  out: Corridor[],
) => {
  if (r.routeKind === 'ferry' || r.points.length < 2) return;
  const pe = r.profile?.edge;
  const e: StreetSectionEdge = pe
    ? { kind: pe.kind, height: pe.height, ...(pe.surface ? { surface: pe.surface } : {}) }
    : { kind: 'none', height: 0 };
  const c = makeCorridor(
    `road:${r.name}`,
    300,
    M.cornerReturnRoadM,
    r.points,
    r.width,
    r.profile?.lanes ?? [],
    e,
    r.profile ? r.profile.code : surfaceIndexOf(r.surface),
    bs,
    win,
  );
  if (c) out.push(c);
};

const addSettlement = (
  s: WorldCompiledSettlement,
  bs: RoadBindings | undefined,
  win: StreetBorderWindow,
  out: Corridor[],
) => {
  const v = s.village;
  if (!v?.theme) return;
  for (const l of v.lanes) {
    if (l.points.length < 2 || l.isStepped) continue;
    const sec = streetSection(v.theme, l);
    const e: StreetSectionEdge = l.targetAlias
      ? { kind: v.theme.features.sidewalks ? 'shoulder' : 'none', height: 0 }
      : sec.edge;
    const [pr, rr] = l.targetAlias
      ? [120, M.cornerReturnAlleyM]
      : l.rank === 'avenue'
        ? [200, M.cornerReturnAvenueM]
        : [150, M.cornerReturnLaneM];
    const c = makeCorridor(
      `lane:${s.name}:${l.id}`,
      pr,
      rr,
      l.points,
      l.width,
      sec.lanes,
      e,
      sec.code,
      bs,
      win,
    );
    if (c) out.push(c);
  }
};

const collectCorridors = (
  roads: readonly WorldCompiledRoad[],
  sts: readonly WorldCompiledSettlement[],
  bs: RoadBindings | undefined,
  win: StreetBorderWindow,
): Corridor[] => {
  const out: Corridor[] = [];
  for (const r of roads) addRoad(r, bs, win, out);
  for (const s of sts) addSettlement(s, bs, win, out);
  return out.sort((a, b) => b.prio - a.prio || compareText(a.id, b.id));
};

// --- Corner returns & dead-end cap rounding ---

const runLen = (segs: readonly Seg[], idx: number, dir: 1 | -1): number => {
  const b = segs[idx]!;
  let len = 0;
  for (let i = idx; i >= 0 && i < segs.length; i += dir) {
    if (i !== idx && segs[i]!.tx * b.tx + segs[i]!.tz * b.tz < 0.96) break;
    len += segs[i]!.len;
  }
  return len;
};
const distInt = (c: Corridor, wx: number, wz: number): number =>
  c.segs.reduce((best, s) => {
    const t = Math.max(0, Math.min(1, ((wx - s.ax) * s.tx + (wz - s.az) * s.tz) / s.len));
    return Math.min(
      best,
      Math.hypot(wx - (s.ax + s.tx * t * s.len), wz - (s.az + s.tz * t * s.len)) - c.hw,
    );
  }, Infinity);

const arcChords = (cx: number, cz: number, r: number, a0: number, da: number): Chord[] => {
  const out: Chord[] = [];
  for (let i = 0; i < ARC_N; i += 1) {
    const [t0, t1] = [a0 + (da * i) / ARC_N, a0 + (da * (i + 1)) / ARC_N];
    const [x0, z0, x1, z1] = [
      cx + Math.cos(t0) * r,
      cz + Math.sin(t0) * r,
      cx + Math.cos(t1) * r,
      cz + Math.sin(t1) * r,
    ];
    const l = Math.hypot(x1 - x0, z1 - z0);
    if (l < 1e-6) continue;
    let [nx, nz] = [-(z1 - z0) / l, (x1 - x0) / l];
    if (nx * (x0 - cx) + nz * (z0 - cz) < 0) [nx, nz] = [-nx, -nz];
    out.push({ nx, nz, lim: x0 * nx + z0 * nz });
  }
  return out;
};

const capFor = (
  c: Corridor,
  start: boolean,
  others: readonly Corridor[],
  obs: readonly Obs[],
): Chord[][] => {
  const seg = start ? c.segs[0]! : c.segs.at(-1)!;
  const [ex, ez] = start ? [seg.ax, seg.az] : [seg.bx, seg.bz];
  if (others.some((o) => distInt(o, ex, ez) <= 0.15)) return [];
  const [fx, fz] = start ? [-seg.tx, -seg.tz] : [seg.tx, seg.tz];
  const r = Math.min(
    c.retR,
    c.hw,
    runLen(c.segs, start ? 0 : c.segs.length - 1, start ? 1 : -1),
    Math.max(0, obsDist(obs, ex, ez) - 0.1),
  );
  if (r < M.cornerReturnMinM) return [];
  return ([-1, 1] as const).map((s) => {
    const [cx, cz] = [ex - fx * r + seg.nx * s * (c.hw - r), ez - fz * r + seg.nz * s * (c.hw - r)];
    const a0 = Math.atan2(fz, fx);
    return arcChords(cx, cz, r, a0, wrapDa(a0, Math.atan2(seg.nz * s, seg.nx * s)));
  });
};

const buildFillet = (
  id: string,
  a: Corridor,
  b: Corridor,
  iA: number,
  iB: number,
  m: number,
  obs: readonly Obs[],
): Fillet | null => {
  const [sA, sB] = [a.segs[iA]!, b.segs[iB]!];
  const [s1, s2, d1, d2] = [
    m & 1 ? 1 : -1,
    m & 2 ? 1 : -1,
    m & 4 ? 1 : -1,
    m & 8 ? 1 : -1,
  ] as const;
  const [uAx, uAz, uBx, uBz] = [sA.tx * d1, sA.tz * d1, sB.tx * d2, sB.tz * d2];
  const [nAx, nAz, nBx, nBz] = [sA.nx * s1, sA.nz * s1, sB.nx * s2, sB.nz * s2];
  const det = uAx * uBz - uAz * uBx;
  if (uAx * nBx + uAz * nBz <= 0.1 || uBx * nAx + uBz * nAz <= 0.1 || Math.abs(det) < 0.15)
    return null;
  const [pAx, pAz, pBx, pBz] = [
    sA.ax + nAx * a.hw,
    sA.az + nAz * a.hw,
    sB.ax + nBx * b.hw,
    sB.az + nBz * b.hw,
  ];
  const tS = ((pBx - pAx) * uBz - (pBz - pAz) * uBx) / det;
  const [qx, qz] = [pAx + tS * uAx, pAz + tS * uAz];
  const [eA, eB] = [
    d1 === 1 ? [sA.bx, sA.bz] : [sA.ax, sA.az],
    d2 === 1 ? [sB.bx, sB.bz] : [sB.ax, sB.az],
  ];
  const avA =
    Math.max(0, (eA[0]! - qx) * uAx + (eA[1]! - qz) * uAz) +
    Math.max(0, runLen(a.segs, iA, d1) - sA.len);
  const avB =
    Math.max(0, (eB[0]! - qx) * uBx + (eB[1]! - qz) * uBz) +
    Math.max(0, runLen(b.segs, iB, d2) - sB.len);
  const halfA = Math.acos(Math.max(-0.99, Math.min(0.99, uAx * uBx + uAz * uBz))) * 0.5;
  const tanH = Math.tan(halfA);
  const r = Math.min(
    Math.min(Math.min(a.retR, b.retR) / tanH, avA, avB) * tanH,
    Math.max(0, obsDist(obs, qx, qz) - 0.1),
  );
  const bl = Math.hypot(uAx + uBx, uAz + uBz);
  if (r < M.cornerReturnMinM || bl < 1e-4) return null;
  const tl = r / tanH;
  const [cx, cz] = [
    qx + ((uAx + uBx) / bl) * (r / Math.sin(halfA)),
    qz + ((uAz + uBz) / bl) * (r / Math.sin(halfA)),
  ];
  const a0 = Math.atan2(qz + uAz * tl - cz, qx + uAx * tl - cx);
  const da = wrapDa(a0, Math.atan2(qz + uBz * tl - cz, qx + uBx * tl - cx));
  const oBand = a.oBand ?? b.oBand;
  const rOut = oBand ? Math.max(0.05, r - (oBand.hi - Math.max(a.hw, b.hw))) : 0;
  const [inner, outer]: [Pt[][], Pt[][]] = [[], []];
  for (let i = 0; i < ARC_N; i += 1) {
    const [t0, t1] = [a0 + (da * i) / ARC_N, a0 + (da * (i + 1)) / ARC_N];
    const [ip0, ip1]: [Pt, Pt] = [
      [cx + Math.cos(t0) * r, cz + Math.sin(t0) * r],
      [cx + Math.cos(t1) * r, cz + Math.sin(t1) * r],
    ];
    inner.push([[qx, qz], ip0, ip1]);
    if (rOut > 0 && oBand)
      outer.push([
        ip0,
        [cx + Math.cos(t0) * rOut, cz + Math.sin(t0) * rOut],
        [cx + Math.cos(t1) * rOut, cz + Math.sin(t1) * rOut],
        ip1,
      ]);
  }
  const all = [...inner.flat(), ...outer.flat()];
  const box: Box = [
    Math.min(...all.map((p) => p[0])),
    Math.max(...all.map((p) => p[0])),
    Math.min(...all.map((p) => p[1])),
    Math.max(...all.map((p) => p[1])),
  ];
  return {
    id,
    prio: Math.max(a.prio, b.prio),
    box,
    inner,
    iTile: a.prio >= b.prio ? a.eTile : b.eTile,
    outer,
    oBand,
  };
};

const segsMeet = (sA: Seg, sB: Seg): boolean => {
  const det = sA.tx * sB.tz - sA.tz * sB.tx;
  if (Math.abs(det) < 0.15) return false;
  const [t, u] = [
    ((sB.ax - sA.ax) * sB.tz - (sB.az - sA.az) * sB.tx) / det,
    ((sB.ax - sA.ax) * sA.tz - (sB.az - sA.az) * sA.tx) / det,
  ];
  return t >= -0.15 && t <= sA.len + 0.15 && u >= -0.15 && u <= sB.len + 0.15;
};

const addPair = (
  a: Corridor,
  b: Corridor,
  obs: readonly Obs[],
  win: StreetBorderWindow,
  out: Fillet[],
) => {
  const pad = Math.max(a.ow, b.ow) + 0.5;
  if (!hitW(a.box, { minX: b.box[0], maxX: b.box[1], minZ: b.box[2], maxZ: b.box[3] }, pad)) return;
  for (let iA = 0; iA < a.segs.length; iA += 1)
    for (let iB = 0; iB < b.segs.length; iB += 1) {
      if (!segsMeet(a.segs[iA]!, b.segs[iB]!)) continue;
      for (let m = 0; m < 16; m += 1) {
        const f = buildFillet(`ret:${a.id}+${b.id}:${iA}:${iB}:${m}`, a, b, iA, iB, m, obs);
        if (f && hitW(f.box, win, 0.5)) out.push(f);
      }
    }
};

const collectFillets = (
  cs: readonly Corridor[],
  obs: readonly Obs[],
  win: StreetBorderWindow,
): Fillet[] => {
  const out: Fillet[] = [];
  for (let i = 0; i < cs.length; i += 1)
    for (let j = i + 1; j < cs.length; j += 1) addPair(cs[i]!, cs[j]!, obs, win, out);
  return out.sort((a, b) => b.prio - a.prio || compareText(a.id, b.id));
};

// --- Multi-corridor non-overlapping cell partitioning ---

const paintInto = (
  rem: Pt[][],
  pd: Painted[],
  poly: readonly Pt[],
  tile: string,
  curbH: number,
  edge: BorderEdgeClass,
  owner: string,
): Pt[][] => {
  const next: Pt[][] = [];
  for (const r of rem) {
    const { inP, out } = subConvex(r, poly);
    if (inP.length) pd.push({ poly: inP, tile, curbH, edge, owner });
    for (const o of out) next.push(o);
  }
  return next;
};

const drainParts = (c: Corridor, s: Seg, bp: readonly Pt[]): { poly: Pt[]; d: boolean }[] => {
  if (!c.drains.length) return [{ poly: [...bp], d: false }];
  const ss = bp.map(([x, z]) => s.along0 + (x - s.ax) * s.tx + (z - s.az) * s.tz);
  const [lo, hi] = [Math.min(...ss), Math.max(...ss)];
  const act = c.drains.filter(
    (d) => d + M.drainInletHalfLenM > lo + 1e-4 && d - M.drainInletHalfLenM < hi - 1e-4,
  );
  if (!act.length) return [{ poly: [...bp], d: false }];
  const [s0, out]: [number, { poly: Pt[]; d: boolean }[]] = [
    s.ax * s.tx + s.az * s.tz - s.along0,
    [],
  ];
  let rest: Pt[][] = [[...bp]];
  for (const d of act) {
    const nxt: Pt[][] = [];
    for (const r of rest) {
      const [aLo, bLo] = splitP(r, -s.tx, -s.tz, -(s0 + d - M.drainInletHalfLenM));
      if (bLo.length) out.push({ poly: bLo, d: false });
      const [mid, aHi] = aLo.length
        ? splitP(aLo, s.tx, s.tz, s0 + d + M.drainInletHalfLenM)
        : [[], []];
      if (mid.length) out.push({ poly: mid, d: true });
      if (aHi.length) nxt.push(aHi);
    }
    rest = nxt;
  }
  return [...out, ...rest.map((poly) => ({ poly, d: false }))];
};

const paintBand = (
  c: Corridor,
  s: Seg,
  sc: readonly Pt[],
  d0: number,
  b: Band,
  rem: Pt[][],
  pd: Painted[],
): Pt[][] => {
  const bp = clipP(clipP(sc, -s.nx, -s.nz, -(d0 + b.lo)), s.nx, s.nz, d0 + b.hi);
  if (!bp.length) return rem;
  if (b.curbH <= 0) return paintInto(rem, pd, bp, b.tile, 0, b.edge, c.id);
  let cur = rem;
  for (const pt of drainParts(c, s, bp))
    cur = paintInto(
      cur,
      pd,
      pt.poly,
      pt.d ? ROAD_MARKINGS.stormDrainGrate.coreTile : b.tile,
      pt.d ? 0 : b.curbH,
      pt.d ? 'none' : b.edge,
      c.id,
    );
  return cur;
};

const paintSeg = (
  box: readonly Pt[],
  c: Corridor,
  si: number,
  out: boolean,
  rem: Pt[][],
  pd: Painted[],
): Pt[][] => {
  const [s, p] = [c.segs[si]!, c.ow + 1.5];
  if (
    box[0]![0] + 1 < Math.min(s.ax, s.bx) - p ||
    box[0]![0] > Math.max(s.ax, s.bx) + p ||
    box[0]![1] + 1 < Math.min(s.az, s.bz) - p ||
    box[0]![1] > Math.max(s.az, s.bz) + p
  )
    return rem;
  let sc = clipP(
    clipP(box, -s.ms[0], -s.ms[1], -(s.ax * s.ms[0] + s.az * s.ms[1])),
    -s.me[0],
    -s.me[1],
    -(s.bx * s.me[0] + s.bz * s.me[1]),
  );
  for (const cap of [
    ...(si === 0 ? c.caps[0] : []),
    ...(si === c.segs.length - 1 ? c.caps[1] : []),
  ])
    for (const ch of cap) sc = clipP(sc, ch.nx, ch.nz, ch.lim);
  let cur = rem;
  if (sc.length)
    for (const b of c.bands)
      if (b.outer === out && cur.length)
        cur = paintBand(c, s, sc, s.ax * s.nx + s.az * s.nz, b, cur, pd);
  return cur;
};

const paintPass = (
  box: readonly Pt[],
  act: readonly Corridor[],
  flt: readonly Fillet[],
  out: boolean,
  rem: Pt[][],
  pd: Painted[],
): Pt[][] => {
  let cur = rem;
  for (const c of act)
    for (let si = 0; si < c.segs.length && cur.length; si += 1)
      cur = paintSeg(box, c, si, out, cur, pd);
  for (const f of flt) {
    const [polys, tile, ch, eb] =
      out && f.oBand
        ? [f.outer, f.oBand.tile, f.oBand.curbH, f.oBand.edge]
        : [!out ? f.inner : [], f.iTile, 0, 'none' as BorderEdgeClass];
    for (const poly of polys) if (cur.length) cur = paintInto(cur, pd, poly, tile, ch, eb, f.id);
  }
  return cur;
};

const clipPlaza = (
  polys: readonly Pt[][],
  pl: Plaza,
  tile: string,
): { inP: Painted[]; out: Pt[][] } => {
  const [inP, out, ow]: [Painted[], Pt[][], string] = [[], [], `plaza:${pl.px},${pl.pz}`];
  for (const p of polys) {
    const ds = p.map(([x, z]) => Math.hypot(x - pl.px, z - pl.pz) - pl.r);
    const nIn = ds.filter((d) => d <= 0).length;
    if (nIn === p.length) {
      inP.push({ poly: p, tile, curbH: 0, edge: pl.edge, owner: ow });
      continue;
    }
    if (nIn === 0) {
      out.push(p);
      continue;
    }
    const [ip, op]: [Pt[], Pt[]] = [[], []];
    for (let i = 0; i < p.length; i += 1) {
      const [a, b, da, db] = [p[i]!, p[(i + 1) % p.length]!, ds[i]!, ds[(i + 1) % p.length]!];
      (da <= 0 ? ip : op).push(a);
      if (da <= 0 !== db <= 0) {
        const cut: Pt = [
          snap16(a[0] + ((b[0] - a[0]) * da) / (da - db)),
          snap16(a[1] + ((b[1] - a[1]) * da) / (da - db)),
        ];
        ip.push(cut);
        op.push(cut);
      }
    }
    if (okP(ip).length) inP.push({ poly: ip, tile, curbH: 0, edge: pl.edge, owner: ow });
    if (okP(op).length) out.push(op);
  }
  return { inP, out };
};

const segCurb = (c: Corridor, s: Seg, wx: number, wz: number, ch: number): number => {
  const pr = (wx - s.ax) * s.tx + (wz - s.az) * s.tz;
  const lt = (wx - s.ax) * s.nx + (wz - s.az) * s.nz;
  if (pr < -1e-4 || pr > s.len + 1e-4 || Math.abs(lt) > c.ow + 1e-4) return 0;
  const b = c.bands.find((x) => lt >= x.lo - 1e-4 && lt <= x.hi + 1e-4);
  if (!b) return 0;
  if (!b.outer) return -1;
  return b.curbH >= ch - 1e-4 &&
    !c.drains.some((d) => Math.abs(s.along0 + pr - d) <= M.drainInletHalfLenM)
    ? 1
    : 0;
};

const sameCurbOut = (
  wx: number,
  wz: number,
  ch: number,
  pd: readonly Painted[],
  x0: number,
  z0: number,
  act: readonly Corridor[],
): boolean => {
  if (wx >= x0 + 1e-4 && wx <= x0 + 1 - 1e-4 && wz >= z0 + 1e-4 && wz <= z0 + 1 - 1e-4)
    return pd.some((p) => p.curbH >= ch - 1e-4 && inPoly(wx, wz, p.poly));
  let hit = false;
  for (const c of act)
    for (const s of c.segs) {
      const st = segCurb(c, s, wx, wz, ch);
      if (st < 0) return false;
      if (st > 0) hit = true;
    }
  return hit;
};

const cutPlazas = (
  rem: Pt[][],
  pls: readonly Plaza[],
  wx: number,
  wz: number,
  tile: string,
  pd: Painted[],
): { rem: Pt[][]; chg: boolean } => {
  let [cur, chg] = [rem, false];
  for (const pl of pls) {
    if (Math.abs(Math.hypot(wx - pl.px, wz - pl.pz) - pl.r) > 1.5) continue;
    const cut = clipPlaza(cur, pl, tile);
    if (cut.inP.length && cut.out.length) {
      chg = true;
      pd.push(...cut.inP);
      cur = cut.out;
    }
  }
  return { rem: cur, chg };
};

const resolveCell = (
  cx: number,
  cz: number,
  info: Info,
  act: Corridor[],
  flt: readonly Fillet[],
  pls: readonly Plaza[],
): Pending | null => {
  const [wx, wz, raw] = [cx + 0.5, cz + 0.5, info.paved ? info.tile : ''];
  const box: Pt[] = [
    [cx, cz],
    [cx + 1, cz],
    [cx + 1, cz + 1],
    [cx, cz + 1],
  ];
  const pd: Painted[] = [];
  const rem0 = paintPass(box, act, flt, true, paintPass(box, act, flt, false, [box], pd), pd);
  const hasC = pd.length > 0;
  const bg =
    info.paved &&
    !pls.some((p) => Math.hypot(wx - p.px, wz - p.pz) <= p.r + 1.5) &&
    act.some((c) => c.tiles.has(info.tile))
      ? ''
      : raw;
  const pz =
    rem0.length && info.paved
      ? cutPlazas(rem0, pls, wx, wz, info.tile, pd)
      : { rem: rem0, chg: false };
  for (const r of pz.rem)
    pd.push({ poly: r, tile: bg, curbH: 0, edge: 'none', owner: bg ? `raw:${bg}` : 'turf' });
  if ((!hasC && !pz.chg && bg === raw) || pd.every((p) => p.curbH === 0 && p.tile === raw))
    return null;
  const [pcs, own]: [StreetSectionPiece[], string[]] = [[], []];
  for (const p of pd) {
    const enc = encPiece(
      p.poly,
      cx,
      cz,
      p.tile,
      p.curbH,
      p.edge,
      (mx, mz, ox, oz) => !sameCurbOut(mx + ox * 0.04, mz + oz * 0.04, p.curbH, pd, cx, cz, act),
    );
    if (enc) {
      pcs.push(enc);
      own.push(p.owner);
    }
  }
  return pcs.length && !pcs.every((p) => p.curbH === 0 && p.tile === raw)
    ? { painted: pd, raw, act, pcs, own }
    : null;
};

const curbComps = (pend: ReadonlyMap<number, Pending>): CNode[][] => {
  const nodes: CNode[] = [];
  for (const [k, e] of pend) {
    const [cx, cz] = decKey(k);
    const flat =
      e.painted.find((p) => p.curbH === 0 && p.tile)?.tile ?? ROAD_MARKINGS.sidewalkPaver.coreTile;
    e.pcs.forEach((p, idx) => {
      if (p.curbH <= 0) return;
      const vs: Pt[] = Array.from({ length: p.pts.length / 2 }, (_, j) => [
        cx * STREET_SUB + p.pts[2 * j]!,
        cz * STREET_SUB + p.pts[2 * j + 1]!,
      ]);
      nodes.push({ k, idx, vs, flat });
    });
  }
  const par = nodes.map((_, i) => i);
  const find = (i: number): number => (par[i] === i ? i : (par[i] = find(par[i]!)));
  const byV = new Map<string, number>();
  nodes.forEach((n, i) =>
    n.vs.forEach(([x, z]) => {
      const prev = byV.get(`${x},${z}`);
      if (prev !== undefined) par[find(i)] = find(prev);
      else byV.set(`${x},${z}`, i);
    }),
  );
  const comps = new Map<number, CNode[]>();
  nodes.forEach((n, i) => (comps.get(find(i)) ?? comps.set(find(i), []).get(find(i))!).push(n));
  return [...comps.values()];
};

const pruneCurbs = (pend: Map<number, Pending>): void => {
  for (const list of curbComps(pend)) {
    const [xs, zs] = [
      list.flatMap((n) => n.vs.map((v) => v[0])),
      list.flatMap((n) => n.vs.map((v) => v[1])),
    ];
    const span =
      Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...zs) - Math.min(...zs)) / STREET_SUB;
    const verge = list.some((n) => pend.get(n.k)!.pcs.some((p) => p.tile === ''));
    if (span >= CURB_W && (verge || span >= M.curbMinIsolatedSpanM)) continue;
    for (const n of list)
      pend.get(n.k)!.pcs[n.idx] = {
        pts: pend.get(n.k)!.pcs[n.idx]!.pts,
        tile: n.flat,
        curbH: 0,
        edge: 'none',
      };
  }
};

const CHAMF: { nx: number; nz: number; lim: number; tri: Pt[] }[] = [
  {
    nx: -1,
    nz: -1,
    lim: -CH,
    tri: [
      [0, 0],
      [CH, 0],
      [0, CH],
    ],
  },
  {
    nx: 1,
    nz: -1,
    lim: 1 - CH,
    tri: [
      [1 - CH, 0],
      [1, 0],
      [1, CH],
    ],
  },
  {
    nx: 1,
    nz: 1,
    lim: 2 - CH,
    tri: [
      [1, 1 - CH],
      [1, 1],
      [1 - CH, 1],
    ],
  },
  {
    nx: -1,
    nz: 1,
    lim: 1 - CH,
    tri: [
      [0, 1 - CH],
      [CH, 1],
      [0, 1],
    ],
  },
];

const evalVertex = (
  vx: number,
  vz: number,
  infoOf: (x: number, z: number) => Info,
  owned: ReadonlySet<number>,
  chs: Map<number, [number, string][]>,
) => {
  const q = [
    { x: vx - 1, z: vz - 1, c: 2 },
    { x: vx, z: vz - 1, c: 3 },
    { x: vx, z: vz, c: 0 },
    { x: vx - 1, z: vz, c: 1 },
  ];
  if (q.some((v) => owned.has(cellKey(v.x, v.z)))) return;
  const is = q.map((v) => infoOf(v.x, v.z));
  const np = is.filter((i) => i.paved).length;
  if (is.some((i) => i.blocked || i.topY !== is[0]!.topY) || (np !== 1 && np !== 3)) return;
  const im = is.findIndex((i) => (np === 1 ? i.paved : !i.paved));
  const k = cellKey(q[im]!.x, q[im]!.z);
  (chs.get(k) ?? chs.set(k, []).get(k)!).push([q[im]!.c, np === 1 ? '' : is[(im + 1) % 4]!.tile]);
};

const emitChamferCell = (
  tile: string,
  cs: readonly [number, string][],
): StreetSectionPiece[] | null => {
  let poly: Pt[] = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  const pcs: StreetSectionPiece[] = [];
  for (const [ci, fill] of cs) {
    poly = clipP(poly, CHAMF[ci]!.nx, CHAMF[ci]!.nz, CHAMF[ci]!.lim);
    const t = encPiece(CHAMF[ci]!.tri, 0, 0, fill, 0, 'worn');
    if (t) pcs.push(t);
  }
  const main = poly.length >= 3 ? encPiece(poly, 0, 0, tile, 0, 'worn') : null;
  if (main) pcs.unshift(main);
  return pcs.length >= 2 ? pcs : null;
};

const resolveChamfers = (
  wb: Box,
  lim: Box,
  infoOf: (x: number, z: number) => Info,
  owned: ReadonlySet<number>,
  sections: StreetSectionMap,
  owners?: Record<number, readonly string[]>,
): void => {
  const [chs, seen] = [new Map<number, [number, string][]>(), new Set<number>()];
  forBox(
    Math.max(lim[0] + 1, wb[0] - 1),
    Math.min(lim[1] - 1, wb[1] + 1),
    Math.max(lim[2] + 1, wb[2] - 1),
    Math.min(lim[3] - 1, wb[3] + 1),
    lim,
    (cx, cz) => {
      if (!infoOf(cx, cz).paved) return;
      for (const [dx, dz] of [
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1],
      ] as const) {
        const [vx, vz, ck] = [cx + dx, cz + dz, cellKey(cx + dx, cz + dz)];
        if (vx > lim[0] && vz > lim[2] && vx <= lim[1] && vz <= lim[3] && !seen.has(ck)) {
          seen.add(ck);
          evalVertex(vx, vz, infoOf, owned, chs);
        }
      }
    },
  );
  for (const [k, cs] of chs) {
    const [cx, cz] = decKey(k);
    if (cx < wb[0] || cx > wb[1] || cz < wb[2] || cz > wb[3] || owned.has(k)) continue;
    const pcs = emitChamferCell(infoOf(cx, cz).tile, cs);
    if (!pcs) continue;
    sections[k] = { pieces: pcs };
    if (owners) owners[k] = pcs.map(() => 'chamfer');
  }
};

const gatherCells = (
  cs: readonly Corridor[],
  flt: readonly Fillet[],
  pls: readonly Plaza[],
  hb: Box,
) => {
  const cells = new Map<number, { act: Corridor[]; flt: Fillet[] }>();
  const en = (x: number, z: number) =>
    cells.get(cellKey(x, z)) ?? cells.set(cellKey(x, z), { act: [], flt: [] }).get(cellKey(x, z))!;
  for (const c of cs)
    for (const s of c.segs)
      forBox(
        Math.min(s.ax, s.bx) - c.ow - 1.5,
        Math.max(s.ax, s.bx) + c.ow + 1.5,
        Math.min(s.az, s.bz) - c.ow - 1.5,
        Math.max(s.az, s.bz) + c.ow + 1.5,
        hb,
        (x, z) => {
          const e = en(x, z);
          if (e.act.at(-1) !== c) e.act.push(c);
        },
      );
  for (const f of flt)
    forBox(f.box[0] - 0.5, f.box[1] + 0.5, f.box[2] - 0.5, f.box[3] + 0.5, hb, (x, z) =>
      en(x, z).flt.push(f),
    );
  for (const p of pls)
    forBox(p.px - p.r - 2, p.px + p.r + 2, p.pz - p.r - 2, p.pz + p.r + 2, hb, (x, z) => {
      if (Math.abs(Math.hypot(x + 0.5 - p.px, z + 0.5 - p.pz) - p.r) <= 1.5) en(x, z);
    });
  return cells;
};

const collectPlazas = (
  sts: readonly WorldCompiledSettlement[],
  halo: StreetBorderWindow,
): Plaza[] =>
  sts.flatMap((s) => {
    const v = s.village;
    if (!v || v.center === 'none') return [];
    const [[px, pz], r] = [v.plazaCenter, v.plazaRadius];
    return hitW([px - r, px + r, pz - r, pz + r], halo, 2)
      ? [{ px, pz, r, edge: v.theme?.features.sidewalks ? 'none' : 'worn' }]
      : [];
  });

const flushPend = (
  pend: ReadonlyMap<number, Pending>,
  wb: Box,
  sections: StreetSectionMap,
  owners?: Record<number, readonly string[]>,
) => {
  for (const [k, e] of pend) {
    const [cx, cz] = decKey(k);
    if (cx < wb[0] || cx > wb[1] || cz < wb[2] || cz > wb[3]) continue;
    if (e.pcs.every((p) => p.curbH === 0 && p.tile === e.raw)) continue;
    sections[k] = { pieces: e.pcs };
    if (owners) owners[k] = e.own;
  }
};

/** Resolves street, plaza, corner-return, and worn turf borders inside `opts.window` using a `STREET_BORDER_MARGIN_M` halo. */
export const resolveWorldStreetBorders = (
  hf: StreetBorderSurface,
  roads: readonly WorldCompiledRoad[],
  settlements: readonly WorldCompiledSettlement[],
  bindings: RoadBindings | undefined,
  _seed: number,
  sections: StreetSectionMap,
  opts?: StreetBorderOptions | StreetBorderWindow,
): void => {
  const window = opts && 'minX' in opts ? opts : opts?.window;
  const owners = opts && !('minX' in opts) ? opts.owners : undefined;
  const half = hf.size * 0.5;
  const lim: Box = [
    worldToCell(-half),
    worldToCell(half) - 1,
    worldToCell(-half),
    worldToCell(half) - 1,
  ];
  const win: StreetBorderWindow = window ?? { minX: -half, minZ: -half, maxX: half, maxZ: half };
  const wb: Box = [
    clC(win.minX, lim[0], lim[1]),
    clC(win.maxX - 1e-9, lim[0], lim[1]),
    clC(win.minZ, lim[2], lim[3]),
    clC(win.maxZ - 1e-9, lim[2], lim[3]),
  ];
  if (!window) for (const k of Object.keys(sections)) delete sections[Number(k)];
  if (wb[0] > wb[1] || wb[2] > wb[3]) return;
  const hb: Box = [
    Math.max(lim[0], wb[0] - STREET_BORDER_MARGIN_M),
    Math.min(lim[1], wb[1] + STREET_BORDER_MARGIN_M),
    Math.max(lim[2], wb[2] - STREET_BORDER_MARGIN_M),
    Math.min(lim[3], wb[3] + STREET_BORDER_MARGIN_M),
  ];
  const halo: StreetBorderWindow = { minX: hb[0], minZ: hb[2], maxX: hb[1] + 1, maxZ: hb[3] + 1 };
  const obs = buildObs(settlements, halo);
  const blk = buildBlocked(obs, lim, halo);
  const cache = new Map<number, Info>();
  const infoOf = (x: number, z: number): Info =>
    cache.get(cellKey(x, z)) ??
    cache.set(cellKey(x, z), readInfo(hf, bindings, blk, x, z)).get(cellKey(x, z))!;
  const cs = collectCorridors(roads, settlements, bindings, halo);
  for (const c of cs) {
    const o = cs.filter((x) => x !== c);
    c.caps = [capFor(c, true, o, obs), capFor(c, false, o, obs)];
  }
  const flt = collectFillets(cs, obs, halo);
  const pls = collectPlazas(settlements, halo);
  const [owned, pend] = [new Set<number>(), new Map<number, Pending>()];
  for (const [k, cand] of gatherCells(cs, flt, pls, hb)) {
    const [cx, cz] = decKey(k);
    const info = infoOf(cx, cz);
    if (info.blocked) continue;
    const entry = resolveCell(cx, cz, info, cand.act, cand.flt, pls);
    if (entry) pend.set(k, entry);
    if (cand.act.length || cand.flt.length || entry) owned.add(k);
  }
  pruneCurbs(pend);
  flushPend(pend, wb, sections, owners);
  resolveChamfers(wb, lim, infoOf, owned, sections, owners);
};
