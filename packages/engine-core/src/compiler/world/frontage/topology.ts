/**
 * Where the network can go: the largest land component for the widest street, plaza sites and
 * main path ends. A center without tolerance stays put and is reserved first; one with tolerance
 * takes the nearest fitting site the network can reach; the rest spread along the major axis.
 */
import {
  CARDINALS,
  compareText,
  crossOffsets,
  fail,
  forEachCrossCell,
  gridIndex,
  inGrid,
  isLandCell,
  lowerMedianBuf,
  plazaBoundsOf,
  waterBeside,
} from './grid';
import { canStep, type RouterWorkspace } from './router';
import type { Bounds2, Cardinal, Cell2, FrontageError, PlazaInput, UsableGrid } from './types';

export interface PlacedPlaza {
  readonly id: string;
  readonly center: Cell2;
  readonly bounds: Bounds2;
  readonly y: number;
  readonly links: readonly string[];
  readonly auto: boolean;
}
export interface MainComp {
  readonly comp: Int32Array;
  readonly cid: number;
  readonly size: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly meanX: number;
  readonly meanZ: number;
  readonly majorX: boolean;
}
const stripOk = (g: UsableGrid, x: number, z: number, ax: number, w: number, cf: number) => {
  const { lo, hi } = crossOffsets(w);
  let minY = 1e9;
  let maxY = -1e9;
  return forEachCrossCell(x, z, ax, false, lo, hi, (cx, cz) => {
    if (!inGrid(g, cx, cz) || !isLandCell(g, gridIndex(g, cx, cz))) return false;
    const h = g.heightTicks[gridIndex(g, cx, cz)]!;
    minY = Math.min(minY, h);
    maxY = Math.max(maxY, h);
    return maxY - minY <= cf * 2;
  });
};
const floodComp = (
  g: UsableGrid,
  carry: Uint8Array,
  comp: Int32Array,
  q: Int32Array,
  start: number,
  cid: number,
): MainComp => {
  let head = 0;
  let tail = 0;
  let minX = 1e9;
  let maxX = -1e9;
  let minZ = 1e9;
  let maxZ = -1e9;
  let sx = 0;
  let sz = 0;
  q[tail++] = start;
  comp[start] = cid;
  while (head < tail) {
    const idx = q[head++]!;
    const x = g.minX + (idx % g.sizeX);
    const z = g.minZ + Math.floor(idx / g.sizeX);
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
    sx += x;
    sz += z;
    for (const d of CARDINALS) {
      if (!inGrid(g, x + d.dx, z + d.dz)) continue;
      const ni = gridIndex(g, x + d.dx, z + d.dz);
      if (carry[ni] === 1 && comp[ni] === -1) {
        comp[ni] = cid;
        q[tail++] = ni;
      }
    }
  }
  return {
    comp,
    cid,
    size: tail,
    minX,
    maxX,
    minZ,
    maxZ,
    meanX: Math.round(sx / tail),
    meanZ: Math.round(sz / tail),
    majorX: maxX - minX >= maxZ - minZ,
  };
};
export const findMainComponent = (g: UsableGrid, w: number, cf: number): MainComp | null => {
  const n = g.sizeX * g.sizeZ;
  const carry = new Uint8Array(n);
  const comp = new Int32Array(n).fill(-1);
  const q = new Int32Array(n);
  for (let z = 0; z < g.sizeZ; z += 1) {
    for (let x = 0; x < g.sizeX; x += 1) {
      const i = z * g.sizeX + x;
      const gx = g.minX + x;
      const gz = g.minZ + z;
      if (isLandCell(g, i) && (stripOk(g, gx, gz, 0, w, cf) || stripOk(g, gx, gz, 1, w, cf)))
        carry[i] = 1;
    }
  }
  let best: MainComp | null = null;
  for (let i = 0, cid = 0; i < n; i += 1) {
    if (carry[i] !== 1 || comp[i] !== -1) continue;
    const cur = floodComp(g, carry, comp, q, i, cid++);
    if (!best || cur.size > best.size) best = cur;
  }
  return best;
};
const plazaFits = (
  g: UsableGrid,
  b: Bounds2,
  cf: number,
  placed: readonly PlacedPlaza[],
  gap: number,
) => {
  if (
    b.minX < g.minX ||
    b.maxX >= g.minX + g.sizeX ||
    b.minZ < g.minZ ||
    b.maxZ >= g.minZ + g.sizeZ
  ) {
    return null;
  }
  const hit = placed.some(
    (p) =>
      b.minX <= p.bounds.maxX + gap &&
      b.maxX >= p.bounds.minX - gap &&
      b.minZ <= p.bounds.maxZ + gap &&
      b.maxZ >= p.bounds.minZ - gap,
  );
  if (hit) return null;
  const ticks: number[] = [];
  let minY = 1e9;
  let maxY = -1e9;
  let floor = -Infinity;
  for (let z = b.minZ; z <= b.maxZ; z += 1) {
    for (let x = b.minX; x <= b.maxX; x += 1) {
      const i = gridIndex(g, x, z);
      if (!isLandCell(g, i)) return null;
      const h = g.heightTicks[i]!;
      minY = Math.min(minY, h);
      maxY = Math.max(maxY, h);
      if (maxY - minY > cf * 2) return null;
      ticks.push(h);
      floor = Math.max(floor, waterBeside(g, x, z));
    }
  }
  const y = Math.max(lowerMedianBuf(ticks, ticks.length), floor);
  return y - minY > cf * 2 ? null : y;
};
/** The coordinates of one axis, nearest `to` first, ties ascending. */
const nearest = (min: number, size: number, to: number) =>
  Array.from({ length: size }, (_, i) => min + i).sort((a, b) => (a - to) ** 2 - (b - to) ** 2);
/** No walk joins two levels further apart than the steps from one border to the other. */
const outOfStep = (p: PlacedPlaza, b: Bounds2, y: number) => {
  const dx = Math.max(0, b.minX - p.bounds.maxX, p.bounds.minX - b.maxX);
  const dz = Math.max(0, b.minZ - p.bounds.maxZ, p.bounds.minZ - b.maxZ);
  return Math.abs(y - p.y) > dx + dz;
};
/** The fitting site nearest `tgt`, within `radius` blocks of it; ties by z, then x. */
export const findSite = (
  g: UsableGrid,
  comp: MainComp | null,
  sz: readonly [number, number],
  tgt: Cell2 & { readonly radius?: number },
  cf: number,
  placed: readonly PlacedPlaza[],
  gap: number,
) => {
  let best: { d: number; center: Cell2; bounds: Bounds2; y: number } | null = null;
  let limit = (tgt.radius ?? Infinity) ** 2;
  const columns = nearest(g.minX, g.sizeX, tgt.x);
  for (const z of nearest(g.minZ, g.sizeZ, tgt.z)) {
    for (const x of columns) {
      const d = (x - tgt.x) ** 2 + (z - tgt.z) ** 2;
      if (d > limit) break;
      if (best && d === best.d && (z - best.center.z || x - best.center.x) > 0) continue;
      if (comp && comp.comp[gridIndex(g, x, z)] !== comp.cid) continue;
      const bounds = plazaBoundsOf({ x, z }, sz);
      const y = plazaFits(g, bounds, cf, placed, gap);
      if (y === null || (tgt.radius && placed.some((p) => outOfStep(p, bounds, y)))) continue;
      best = { d, center: { x, z }, bounds, y };
      limit = d;
    }
  }
  return best;
};
/** What land and water connect to a fixed plaza, else to the largest component. */
const reachOf = (g: UsableGrid, main: MainComp, fixed: readonly PlacedPlaza[]): MainComp => {
  const { comp, cid } = main;
  const open = Uint8Array.from(comp, (c, i) => (c !== -1 || g.water[i] !== 0 ? 1 : 0));
  const anchors = fixed.map((p) => gridIndex(g, p.center.x, p.center.z));
  const start = anchors.find((i) => comp[i] !== -1) ?? comp.indexOf(cid);
  const [seen, q] = [new Int32Array(comp.length).fill(-1), new Int32Array(comp.length)];
  return floodComp(g, open, seen, q, start, 1);
};
/** Why a plaza has no site; with a tolerance, also how far it would have had to move. */
const unplaced = (
  g: UsableGrid,
  reach: MainComp | null,
  pl: PlazaInput & { readonly center: Cell2 },
  cf: number,
  placed: readonly PlacedPlaza[],
) => {
  if (!pl.tolerance) return fail('invalid_input', 'plaza_unfit', { pathId: pl.id });
  const far = findSite(g, reach, pl.size, { ...pl.center, radius: Infinity }, cf, placed, 0);
  const required = far ? Math.ceil(Math.sqrt(far.d)) : undefined;
  const meta = { pathId: pl.id, required, available: pl.tolerance };
  return fail('no_frontage', 'plaza_no_room', meta);
};
export const placePlazas = (
  g: UsableGrid,
  comp: MainComp,
  plazas: readonly PlazaInput[],
  cf: number,
): { ok: true; placed: PlacedPlaza[] } | { ok: false; error: FrontageError } => {
  const placed: PlacedPlaza[] = [];
  const auto: PlazaInput[] = [];
  const add = (
    pl: PlazaInput,
    { center, bounds, y }: Pick<PlacedPlaza, 'center' | 'bounds' | 'y'>,
    auto = false,
  ) => placed.push({ id: pl.id, center, bounds, y, links: pl.links ?? [], auto });
  const loose = (pl: PlazaInput) => (pl.center && pl.tolerance ? 1 : 0);
  let reach: MainComp | null = null;
  const order = (a: PlazaInput, b: PlazaInput) => loose(a) - loose(b) || compareText(a.id, b.id);
  for (const pl of plazas.slice().sort(order)) {
    const { center } = pl;
    if (!center) {
      auto.push(pl);
      continue;
    }
    // Fixed plazas come first and search with no reach: their center is the only site.
    if (pl.tolerance) reach ??= reachOf(g, comp, placed);
    const near = { ...center, radius: pl.tolerance ?? 0 };
    const site = findSite(g, reach, pl.size, near, cf, placed, 0);
    if (!site) return unplaced(g, reach, { ...pl, center }, cf, placed);
    add(pl, site);
  }
  const minMaj = comp.majorX ? comp.minX : comp.minZ;
  const maxMaj = comp.majorX ? comp.maxX : comp.maxZ;
  for (let i = 0; i < auto.length; i += 1) {
    const pl = auto[i]!;
    const maj = Math.round(minMaj + ((i + 1) / (auto.length + 1)) * (maxMaj - minMaj));
    const tgt: Cell2 = comp.majorX ? { x: maj, z: comp.meanZ } : { x: comp.meanX, z: maj };
    const site =
      findSite(g, comp, pl.size, tgt, cf, placed, 2) ??
      findSite(g, null, pl.size, tgt, cf, placed, 2) ??
      findSite(g, null, pl.size, tgt, cf, placed, 0);
    if (!site) return fail('no_frontage', 'plaza_no_room', { pathId: pl.id });
    add(pl, site, true);
  }
  return { ok: true, placed: placed.sort((a, b) => compareText(a.id, b.id)) };
};
export const plazaBorderCell = (
  ws: RouterWorkspace,
  pl: PlacedPlaza,
  dir: Cardinal,
  w: number,
): Cell2 => {
  const b = pl.bounds;
  const cells: Cell2[] = [];
  if (dir.dx !== 0) {
    for (let z = b.minZ; z <= b.maxZ; z += 1) cells.push({ x: dir.dx > 0 ? b.maxX : b.minX, z });
  } else {
    for (let x = b.minX; x <= b.maxX; x += 1) cells.push({ x, z: dir.dz > 0 ? b.maxZ : b.minZ });
  }
  const d = (c: Cell2) => Math.abs(c.x - pl.center.x) + Math.abs(c.z - pl.center.z);
  cells.sort((a, c) => d(a) - d(c));
  return cells.find((c) => canStep(ws, w, c, dir.dx !== 0 ? 0 : 1)) ?? cells[0]!;
};
export const pickMainSideEnds = (
  comp: MainComp,
  g: UsableGrid,
  anc: Cell2,
  sign: -1 | 1,
): Cell2[] => {
  const aMaj = comp.majorX ? anc.x : anc.z;
  const aMin = comp.majorX ? anc.z : anc.x;
  const out: { pt: Cell2; score: number }[] = [];
  for (let z = comp.minZ; z <= comp.maxZ; z += 2) {
    for (let x = comp.minX; x <= comp.maxX; x += 2) {
      if (comp.comp[gridIndex(g, x, z)] !== comp.cid) continue;
      const d = ((comp.majorX ? x : z) - aMaj) * sign;
      if (d >= 2) out.push({ pt: { x, z }, score: d - Math.abs((comp.majorX ? z : x) - aMin) });
    }
  }
  out.sort((a, b) => b.score - a.score || a.pt.x - b.pt.x || a.pt.z - b.pt.z);
  const step = Math.max(1, Math.floor(out.length / 8));
  return out
    .filter((_, i) => i % step === 0)
    .slice(0, 6)
    .map((e) => e.pt);
};
