import { clamp01 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import {
  CLUTTER_ITEMS,
  CLUTTER_PALETTES,
  SURFACE_FUNCTION_POOLS,
  type ClutterKind,
  type SurfaceFunction,
} from './clutterItems';
import type {
  InteriorPropKind,
  InteriorPropSpec,
  InteriorStorySpec,
  StyleDna,
  SubVoxelBoxIR,
} from './contract';
import {
  box16,
  finalizeLocalBoxes,
  hashSeed01,
  materialsForStyle,
  signedSeed,
  type BoxRow,
} from './propsGeo';

interface SurfaceRect {
  readonly x0: number;
  readonly x1: number;
  readonly z0: number;
  readonly z1: number;
  readonly allowEmissive: boolean;
}

interface PlacedRect {
  readonly x0: number;
  readonly z0: number;
  readonly x1: number;
  readonly z1: number;
}

type RegionBuilder = (w16: number, d16: number, organic: number) => readonly SurfaceRect[];

const fullTop = (w16: number, d16: number): readonly SurfaceRect[] => [
  { x0: 1.5, x1: w16 - 1.5, z0: 1.5, z1: d16 - 1.5, allowEmissive: true },
];

const shelvingRegions = (
  w16: number,
  organic: number,
  isWallMount: boolean,
): readonly SurfaceRect[] => {
  if (isWallMount) return [{ x0: 1.5, x1: w16 - 1.5, z0: 9.6, z1: 14.8, allowEmissive: false }];
  if (w16 >= 20) return [{ x0: 9.0, x1: w16 - 1.5, z0: 9.6, z1: 14.8, allowEmissive: false }];
  return organic >= 0.35
    ? [{ x0: 1.2, x1: 3.8, z0: 9.6, z1: 14.8, allowEmissive: false }]
    : [{ x0: 2.0, x1: w16 - 2.0, z0: 9.6, z1: 14.8, allowEmissive: false }];
};

const terminalRegions: RegionBuilder = (w16) => {
  const kx0 = Math.max(3.0, w16 * 0.5 - 6.0);
  const kx1 = Math.min(w16 - 3.0, w16 * 0.5 + 6.0);
  return [
    { x0: 1.0, x1: kx0 - 0.5, z0: 2.0, z1: 8.8, allowEmissive: true },
    { x0: kx1 + 0.5, x1: w16 - 1.0, z0: 2.0, z1: 8.8, allowEmissive: false },
  ];
};

const SURFACE_REGION_MAP: Partial<Record<InteriorPropKind, RegionBuilder>> = {
  table: fullTop,
  dining_set: fullTop,
  low_table: fullTop,
  counter: (w16) => [{ x0: 1.5, x1: w16 - 1.5, z0: 1.5, z1: 14.5, allowEmissive: true }],
  l_counter: (w16, d16) => [
    { x0: 1.5, x1: w16 - 1.5, z0: 1.5, z1: 14.5, allowEmissive: true },
    ...(d16 > 18 ? [{ x0: 2.0, x1: 14.0, z0: 17.5, z1: d16 - 1.5, allowEmissive: false }] : []),
  ],
  nightstand: () => [
    { x0: 1.0, x1: 5.6, z0: 2.0, z1: 14.5, allowEmissive: false },
    { x0: 10.4, x1: 15.0, z0: 2.0, z1: 14.5, allowEmissive: false },
  ],
  cabinet: (w16) => [{ x0: 1.5, x1: w16 - 1.5, z0: 2.5, z1: 14.0, allowEmissive: true }],
  fireplace: (w16) => [{ x0: 1.2, x1: w16 - 1.2, z0: 2.0, z1: 5.6, allowEmissive: false }],
  terminal: terminalRegions,
  console_terminal: terminalRegions,
};

const surfaceRegionsForProp = (
  spec: InteriorPropSpec,
  w16: number,
  d16: number,
  organic: number,
): readonly SurfaceRect[] =>
  spec.kind === 'shelving'
    ? shelvingRegions(w16, organic, spec.mount_on === 'wall')
    : spec.kind
      ? (SURFACE_REGION_MAP[spec.kind]?.(w16, d16, organic) ?? [])
      : [];

const overlapsAny = (r: PlacedRect, placed: readonly PlacedRect[]): boolean =>
  placed.some(
    (p) => r.x0 < p.x1 + 0.8 && r.x1 + 0.8 > p.x0 && r.z0 < p.z1 + 0.8 && r.z1 + 0.8 > p.z0,
  );

const DIRECT_SURFACE_KIND: Partial<Record<InteriorPropKind, SurfaceFunction>> = {
  terminal: 'tech_console',
  console_terminal: 'tech_console',
  nightstand: 'nightstand',
  fireplace: 'mantel',
  shelving: 'shelf_cabinet',
  cabinet: 'shelf_cabinet',
  dining_set: 'dining_table',
};

const DESK_ID_RE = /desk|ledger|war/i;
const SMITHY_ID_RE = /anvil|bench/i;

const counterSurfaceFunction = (rk: string): SurfaceFunction => {
  if (rk === 'kitchen') return 'kitchen_prep';
  if (rk === 'shop') return 'shop_counter';
  return rk === 'workshop' || rk === 'smithy' ? 'smithy_bench' : 'bar_counter';
};

/** Classifies a prop surface by its functional role in the room for semantic clutter selection. */
const classifySurfaceFunction = (spec: InteriorPropSpec, roomKind: string): SurfaceFunction => {
  const direct = spec.kind && DIRECT_SURFACE_KIND[spec.kind];
  if (direct) return direct;
  const rk = roomKind.toLowerCase();
  if (spec.kind === 'counter' || spec.kind === 'l_counter') return counterSurfaceFunction(rk);
  if (rk === 'shop' && (spec.kind === 'table' || spec.kind === 'low_table')) return 'shop_counter';
  if (DESK_ID_RE.test(spec.id) || rk === 'study' || rk === 'command') return 'desk';
  if (rk === 'workshop' || rk === 'smithy' || SMITHY_ID_RE.test(spec.id)) return 'smithy_bench';
  return rk === 'kitchen' || spec.id.toLowerCase().includes('prep')
    ? 'kitchen_prep'
    : 'dining_table';
};

const poolForSurface = (
  surfaceFn: SurfaceFunction,
  arch: StyleDna['furn'],
): readonly ClutterKind[] => {
  if (arch === 'scifi' || arch === 'modern' || arch === 'japanese') {
    return surfaceFn === 'tech_console'
      ? SURFACE_FUNCTION_POOLS.tech_console
      : CLUTTER_PALETTES[arch];
  }
  const base = SURFACE_FUNCTION_POOLS[surfaceFn];
  if (arch === 'gothic' && surfaceFn !== 'tech_console') {
    return [...base, 'brass_candlestick', 'apothecary_vials'];
  }
  if (arch === 'desert' && surfaceFn !== 'tech_console') {
    return [...base, 'terracotta_amphora', 'incense_brazier'];
  }
  return base;
};

const shadedSurface = new Set<SurfaceFunction>([
  'dining_table',
  'bar_counter',
  'shop_counter',
  'smithy_bench',
  'shelf_cabinet',
]);
const applyClutterTransform = (
  boxes: readonly SubVoxelBoxIR[],
  propRotDeg: number,
  organic: number,
  seed: number,
  salt: string,
  itemKind: ClutterKind,
  surfaceFn: SurfaceFunction,
): readonly SubVoxelBoxIR[] => {
  const hasYaw = Math.abs(propRotDeg) > 0.01;
  let [minX, minY, minZ, maxX, maxZ] = [Infinity, Infinity, Infinity, -Infinity, -Infinity];
  for (const b of boxes) {
    minX = Math.min(minX, b.from_16[0]);
    minY = Math.min(minY, b.from_16[1]);
    minZ = Math.min(minZ, b.from_16[2]);
    maxX = Math.max(maxX, b.to_16[0]);
    maxZ = Math.max(maxZ, b.to_16[2]);
  }
  const microYaw =
    !hasYaw && organic > 0
      ? Math.round(signedSeed(seed, salt) * 14 * clamp01(organic) * 10) / 10
      : 0;
  const pivot: Vec3 = [(minX + maxX) * 0.5, minY, (minZ + maxZ) * 0.5];
  return boxes.map((b) => ({
    ...b,
    fixture: 'detail',
    collides: false,
    clutter: { surface: surfaceFn, item: itemKind },
    contactShade:
      b.from_16[1] <= minY + 0.01 ||
      b.contact_ao !== undefined ||
      CLUTTER_ITEMS[itemKind].contactShade === true ||
      shadedSurface.has(surfaceFn),
    semantic_tag: `clutter:${surfaceFn}:${itemKind}`,
    ...(b.from_16[1] <= minY + 0.01 ? { contact_ao: 0.45 } : {}),
    ...(!hasYaw && Math.abs(microYaw) > 0.05 ? { rotation_y_deg: microYaw, pivot_16: pivot } : {}),
  }));
};

const tryPlaceItemInRegion = (
  region: SurfaceRect,
  size: readonly [number, number],
  placed: PlacedRect[],
  seed: number,
  salt: string,
): PlacedRect | null => {
  const [iw, id] = size;
  const availW = region.x1 - region.x0 - iw;
  const availD = region.z1 - region.z0 - id;
  if (availW < 0 || availD < 0) return null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const ux = hashSeed01(seed, `${salt}:x:${attempt}`);
    const uz = hashSeed01(seed, `${salt}:z:${attempt}`);
    const x0 = Math.round((region.x0 + ux * availW) * 10) / 10;
    const z0 = Math.round((region.z0 + uz * availD) * 10) / 10;
    const rect: PlacedRect = { x0, z0, x1: x0 + iw, z1: z0 + id };
    if (!overlapsAny(rect, placed)) {
      placed.push(rect);
      return rect;
    }
  }
  return null;
};

const emitShiftedClutter = (
  spec: InteriorPropSpec,
  slot: number,
  kind: ClutterKind,
  surfaceFn: SurfaceFunction,
  rows: readonly BoxRow[],
  rect: PlacedRect,
  relY: number,
  organic: number,
  seed: number,
): readonly SubVoxelBoxIR[] => {
  const [wB, dB] = spec.size ?? [1, 1];
  const [w16, d16] = [wB * 16, dB * 16];
  const origin16: Vec3 = [spec.at[0] * 16, spec.at[1] * 16, spec.at[2] * 16];
  const propRotDeg = spec.rotation_deg ?? 0;
  const shifted = rows.map(([tag, x0, y0, z0, x1, y1, z1, tile, layer, colorTint]) =>
    box16(
      tag,
      x0 + rect.x0,
      y0 + relY,
      z0 + rect.z0,
      x1 + rect.x0,
      y1 + relY,
      z1 + rect.z0,
      tile,
      layer,
      colorTint,
    ),
  );
  const finalized = finalizeLocalBoxes(
    `${spec.id}:clutter_${slot}`,
    shifted,
    origin16,
    w16,
    d16,
    spec.facing,
    propRotDeg,
    spec.zone_id,
  );
  return applyClutterTransform(
    finalized,
    propRotDeg,
    organic,
    seed,
    `clutter_yaw:${spec.id}:${slot}`,
    kind,
    surfaceFn,
  );
};

const emitPropClutter = (
  spec: InteriorPropSpec,
  surfaceY16: number,
  roomKind: string,
  styleDna: StyleDna,
  seed: number,
  out: SubVoxelBoxIR[],
): void => {
  const arch = spec.style_override ?? styleDna.furn;
  const organic = clamp01(spec.organic_jitter ?? styleDna.organic);
  const [wB, dB] = spec.size ?? [1, 1];
  const regions = surfaceRegionsForProp(spec, wB * 16, dB * 16, organic);
  if (regions.length === 0) return;

  const mat = materialsForStyle(arch, styleDna.mood);
  const surfaceFn = classifySurfaceFunction(spec, roomKind);
  const palette = poolForSurface(surfaceFn, arch);
  const relY = surfaceY16 - spec.at[1] * 16;
  const target = Math.max(1, Math.min(4, Math.round(0.6 + wB * dB * (0.6 + organic * 1.1))));
  const placed: PlacedRect[] = [];
  let emitted = 0;
  let usedEmissive = false;

  for (let slot = 0; slot < target * 3 && emitted < target; slot += 1) {
    const region = regions[slot % regions.length]!;
    const pool = palette.filter((k) => {
      const desc = CLUTTER_ITEMS[k];
      return !desc.emissive || (region.allowEmissive && !usedEmissive);
    });
    if (pool.length === 0) continue;
    const kind = pool[Math.floor(hashSeed01(seed, `clutter:${spec.id}:${slot}`) * pool.length)]!;
    const desc = CLUTTER_ITEMS[kind];
    const rect = tryPlaceItemInRegion(region, desc.size, placed, seed, `${spec.id}:${slot}`);
    if (!rect) continue;
    if (desc.emissive) usedEmissive = true;
    emitted += 1;
    out.push(
      ...emitShiftedClutter(spec, slot, kind, surfaceFn, desc.rows(mat), rect, relY, organic, seed),
    );
  }
};

/** Deterministically populates bare furniture surfaces with surface-function-keyed sub-voxel clutter. */
export const compileRoomSurfaceClutter = (
  specs: readonly InteriorPropSpec[],
  surfaceYMap: ReadonlyMap<string, number>,
  stories: readonly InteriorStorySpec[],
  styleDna: StyleDna,
  seed: number,
  roomKind = 'living',
): readonly SubVoxelBoxIR[] => {
  const occupiedTargets = new Set(stories.map((s) => s.on_target));
  const out: SubVoxelBoxIR[] = [];
  for (const spec of specs) {
    if (occupiedTargets.has(spec.id)) continue;
    const surfaceY = surfaceYMap.get(spec.id);
    if (surfaceY === undefined) continue;
    emitPropClutter(spec, surfaceY, roomKind, styleDna, seed, out);
  }
  return out;
};
