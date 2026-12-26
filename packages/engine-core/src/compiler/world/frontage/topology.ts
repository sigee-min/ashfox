/**
 * Where the network can go: the largest land component for the widest street, and plaza sites.
 * A center without tolerance stays put and is reserved first; one with tolerance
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
import type { Opening } from './places';
import { canStep, type RouterWorkspace } from './router';
import type { Bounds2, Cardinal, Cell2, FrontageError, PlazaInput, UsableGrid } from './types';

/** Where a square may lie. */
export interface Site {
  readonly center: Cell2;
  readonly bounds: Bounds2;
  readonly y: number;
}
export interface PlacedPlaza extends Site {
  readonly id: string;
  readonly links: readonly string[];
  readonly auto: boolean;
  /** Ground kept on its sides for the houses asked to front it. */
  readonly fronted: readonly Opening[];
}
/** The ground for a square's front houses at a site; null when the square cannot lie there. */
type Seating = (
  site: Site & { readonly id: string },
  placed: readonly PlacedPlaza[],
) => readonly Opening[] | null;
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
/** Which dry ground a cell lies on, water apart, usable or not: -1 on water. */
const landOf = (g: UsableGrid): Int32Array => {
  const carry = Uint8Array.from(g.water, (wet) => (wet === 0 ? 1 : 0));
  const [out, q] = [new Int32Array(carry.length).fill(-1), new Int32Array(carry.length)];
  for (let i = 0, cid = 0; i < carry.length; i += 1)
    if (carry[i] === 1 && out[i] === -1) floodComp(g, carry, out, q, i, cid++);
  return out;
};

/**
 * Every fitting site within the tolerance of the asked one: those on the side of the water where
 * it was asked before the others, each nearest first.
 */
const sitesNear = (
  g: UsableGrid,
  reach: MainComp | null,
  pl: PlazaInput & { readonly center: Cell2 },
  cf: number,
  placed: readonly PlacedPlaza[],
): Site[] => {
  const { x: tx, z: tz } = pl.center;
  const radius = pl.tolerance ?? 0;
  const land = landOf(g);
  const asked = inGrid(g, tx, tz) ? land[gridIndex(g, tx, tz)]! : -1;
  const found: (Site & { readonly far: number; readonly d: number })[] = [];
  for (let z = Math.max(g.minZ, tz - radius); z <= Math.min(g.minZ + g.sizeZ - 1, tz + radius); z++)
    for (
      let x = Math.max(g.minX, tx - radius);
      x <= Math.min(g.minX + g.sizeX - 1, tx + radius);
      x++
    ) {
      const d = (x - tx) ** 2 + (z - tz) ** 2;
      const i = gridIndex(g, x, z);
      if (d > radius * radius || (reach && reach.comp[i] !== reach.cid)) continue;
      const bounds = plazaBoundsOf({ x, z }, pl.size);
      const y = plazaFits(g, bounds, cf, placed, 0);
      if (y === null || (radius && placed.some((p) => outOfStep(p, bounds, y)))) continue;
      const far = asked >= 0 && land[i] !== asked ? 1 : 0;
      found.push({ center: { x, z }, bounds, y, far, d });
    }
  return found.sort((a, b) => a.far - b.far || a.d - b.d || a.center.z - b.center.z);
};

/**
 * The first of `sites` that can be seated, else the first of all with nothing kept: the lot
 * solver then says what is short. A site beside a refused one is not asked again.
 */
const seated = (
  id: string,
  sites: readonly Site[],
  size: readonly [number, number],
  placed: readonly PlacedPlaza[],
  seating: Seating,
): (Site & { readonly fronted: readonly Opening[] }) | null => {
  const step = Math.max(1, Math.floor(Math.min(...size) / 2));
  const refused: Cell2[] = [];
  const beside = ({ center: c }: Site) =>
    refused.some((r) => Math.max(Math.abs(r.x - c.x), Math.abs(r.z - c.z)) < step);
  for (const site of sites) {
    if (beside(site)) continue;
    const fronted = seating({ ...site, id }, placed);
    if (fronted) return { ...site, fronted };
    refused.push(site.center);
  }
  return sites[0] ? { ...sites[0], fronted: [] } : null;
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
  seating: Seating,
): { ok: true; placed: PlacedPlaza[] } | { ok: false; error: FrontageError } => {
  const placed: PlacedPlaza[] = [];
  const auto: PlazaInput[] = [];
  const add = (
    pl: PlazaInput,
    site: Site & { readonly fronted: readonly Opening[] },
    auto = false,
  ) => {
    const { center, bounds, y, fronted } = site;
    placed.push({ id: pl.id, center, bounds, y, fronted, links: pl.links ?? [], auto });
  };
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
    const sites = sitesNear(g, pl.tolerance ? reach : null, { ...pl, center }, cf, placed);
    const site = seated(pl.id, sites, pl.size, placed, seating);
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
    add(pl, seated(pl.id, [site], pl.size, placed, seating)!, true);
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
  return cells.find((c) => canStep(ws, w, c, dir.dx !== 0 ? 0 : 2)) ?? cells[0]!;
};
