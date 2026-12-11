import type { IntVec3 } from '../../../project/structure/contract';
import { packCellKey } from '../tiles/voxelKey';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type FloorPatternStyle,
  type InteriorRoomInput,
  type SubVoxelBoxIR,
} from './contract';
import { hashSeed01 } from './propsGeo';
import { subvoxelBox as box, type BoxBounds6, type TileTuple } from './shellTrim';
import { resolvePlatformRect } from './zoneRect';

const U = SUBVOXEL_UNITS_PER_BLOCK;

type BoxPush = (k: string, b: BoxBounds6, tl: string, tg: string, tn?: string) => void;

const emitHerringboneCell = (
  x0: number,
  z0: number,
  fy: number,
  x: number,
  z: number,
  p: TileTuple,
  push: BoxPush,
): void => {
  // Genuine interlocking 4-stave parquet herringbone (8x8/8x4/4x8 alternating orientation).
  const flip = (x + z) % 2 === 0;
  const tA = flip ? p[0] : p[1];
  const tB = flip ? p[1] : p[0];
  const y0 = fy;
  const y1 = fy + 0.35;
  push('hb0', [x0 + 0.15, y0, z0 + 0.15, x0 + 10.5, y1, z0 + 5.2], tA, 'floor_herringbone');
  push('hb1', [x0 + 10.8, y0, z0 + 0.15, x0 + 15.85, y1, z0 + 10.5], tB, 'floor_herringbone');
  push('hb2', [x0 + 0.15, y0, z0 + 5.5, x0 + 5.2, y1, z0 + 15.85], tB, 'floor_herringbone');
  push('hb3', [x0 + 5.5, y0, z0 + 10.8, x0 + 15.85, y1, z0 + 15.85], tA, 'floor_herringbone');
};

const emitPlankCell = (
  x0: number,
  z0: number,
  fy: number,
  x: number,
  z: number,
  p: TileTuple,
  push: BoxPush,
): void => {
  // Three staggered timber planks per cell with alternating tones and hairline seams.
  const y0 = fy;
  const y1 = fy + 0.35;
  const seam = 4 + ((x * 5 + z * 3) % 3) * 4;
  const t0 = (x + z) % 2 === 0 ? p[0] : p[1];
  const t1 = (x + z) % 2 === 0 ? p[1] : p[0];
  push('pl0', [x0 + 0.15, y0, z0 + 0.15, x0 + 15.85, y1, z0 + 5.1], t0, 'floor_plank');
  push('pl1a', [x0 + 0.15, y0, z0 + 5.4, x0 + seam - 0.15, y1, z0 + 10.5], t1, 'floor_plank');
  push('pl1b', [x0 + seam + 0.15, y0, z0 + 5.4, x0 + 15.85, y1, z0 + 10.5], t0, 'floor_plank');
  push('pl2', [x0 + 0.15, y0, z0 + 10.8, x0 + 15.85, y1, z0 + 15.85], t1, 'floor_plank');
};

const emitFlagstoneCell = (
  x0: number,
  z0: number,
  fy: number,
  x: number,
  z: number,
  p: TileTuple,
  push: BoxPush,
): void => {
  const y0 = fy;
  const h = hashSeed01(x * 73 + z * 137, 'flagstone');
  const splitX = Math.round((6.5 + h * 3.5) * 2) / 2;
  const splitZ = Math.round((7.0 + ((x + z) % 2) * 2.5) * 2) / 2;
  const stoneA = p[0];
  const stoneB = p[4];
  push(
    'fg0',
    [x0 + 0.25, y0, z0 + 0.25, x0 + splitX - 0.25, fy + 0.38, z0 + splitZ - 0.25],
    stoneA,
    'floor_flagstone',
  );
  push(
    'fg1',
    [x0 + splitX + 0.25, y0, z0 + 0.25, x0 + 15.75, fy + 0.32, z0 + 10.5],
    stoneB,
    'floor_flagstone',
  );
  push(
    'fg2',
    [x0 + 0.25, y0, z0 + splitZ + 0.25, x0 + splitX - 0.25, fy + 0.34, z0 + 15.75],
    stoneB,
    'floor_flagstone',
  );
  push(
    'fg3',
    [x0 + splitX + 0.25, y0, z0 + 11.0, x0 + 15.75, fy + 0.38, z0 + 15.75],
    stoneA,
    'floor_flagstone',
  );
};

const emitStoneTileCell = (
  x0: number,
  z0: number,
  fy: number,
  x: number,
  z: number,
  p: TileTuple,
  push: BoxPush,
): void => {
  const y0 = fy;
  const y1 = fy + 0.35;
  const even = (x + z) % 2 === 0;
  const tA = even ? p[0] : p[1];
  const tB = even ? p[1] : p[0];
  push('tl0', [x0 + 0.25, y0, z0 + 0.25, x0 + 7.75, y1, z0 + 7.75], tA, 'floor_tile');
  push('tl1', [x0 + 8.25, y0, z0 + 0.25, x0 + 15.75, y1, z0 + 7.75], tB, 'floor_tile');
  push('tl2', [x0 + 0.25, y0, z0 + 8.25, x0 + 7.75, y1, z0 + 15.75], tB, 'floor_tile');
  push('tl3', [x0 + 8.25, y0, z0 + 8.25, x0 + 15.75, y1, z0 + 15.75], tA, 'floor_tile');
};

const emitPackedEarthCell = (
  x0: number,
  z0: number,
  fy: number,
  x: number,
  z: number,
  p: TileTuple,
  push: BoxPush,
): void => {
  const roll = hashSeed01(x * 31 + z * 97, 'packed_earth');
  const baseTile = roll > 0.72 ? p[4] : p[0];
  push('pe', [x0, fy, z0, x0 + 16, fy + 0.3, z0 + 16], baseTile, 'floor_packed_earth');
  if (roll > 0.62) {
    const sx = x0 + 2 + Math.floor(roll * 6);
    const sz = z0 + 3 + Math.floor(((x * 13 + z * 7) % 5) * 1.4);
    push(
      'hay',
      [sx, fy + 0.3, sz, sx + 5.5, fy + 0.6, sz + 2.2],
      'oak_planks',
      'floor_packed_earth',
      '#d4b464',
    );
  }
};

/** Keep the intentional N/S/E/W micro-sliver budget for thin herringbone parquet only. */
const HERRINGBONE_SIDE_SKIP_MASK = 15;

const emitStoneSlabCell = (
  x0: number,
  z0: number,
  fy: number,
  p: TileTuple,
  push: BoxPush,
): void => {
  const stoneTile =
    p[0].includes('stone') || p[0].includes('cobble') || p[0].includes('slate')
      ? p[0]
      : 'smooth_stone';
  push(
    'c',
    [x0 + 0.2, fy - 0.5, z0 + 0.2, x0 + 15.8, fy + 0.25, z0 + 15.8],
    stoneTile,
    'floor_stone_slab',
  );
};

const emitFloorCell = (
  x: number,
  z: number,
  fy: number,
  pat: FloorPatternStyle,
  p: TileTuple,
  out: SubVoxelBoxIR[],
): void => {
  const [x0, z0, id] = [x * U, z * U, `fl_${x}_${z}`];
  const push: BoxPush = (k, b, tl, tg, tn) => {
    const piece = box(`${id}_${k}`, b, tl, tg, 'opaque', tn);
    // All other floor pieces use the mesh occlusion pass for actual covered faces.
    out.push(pat === 'herringbone' ? { ...piece, skip_mask: HERRINGBONE_SIDE_SKIP_MASK } : piece);
  };
  if (pat === 'tatami') {
    const tint = (x + z) % 2 === 0 ? '#cfd69c' : '#c6ce92';
    push(
      'm',
      [x0 + 0.5, fy, z0 + 0.5, x0 + 15.5, fy + 1, z0 + 15.5],
      'birch_planks',
      'floor_tatami',
      tint,
    );
    push('r', [x0, fy, z0, x0 + 16, fy + 0.8, z0 + 0.5], 'dark_oak_planks', 'floor_tatami_border');
    return;
  }
  if (pat === 'grate') {
    push('s', [x0, fy - 1, z0, x0 + 16, fy - 0.2, z0 + 16], 'deepslate_tiles', 'floor_grate_base');
    push('a', [x0 + 2, fy - 0.2, z0, x0 + 4, fy + 0.5, z0 + 16], 'iron_flue', 'floor_grate');
    push('b', [x0 + 10, fy - 0.2, z0, x0 + 12, fy + 0.5, z0 + 16], 'iron_flue', 'floor_grate');
    return;
  }
  if (pat === 'herringbone') return emitHerringboneCell(x0, z0, fy, x, z, p, push);
  if (pat === 'plank') return emitPlankCell(x0, z0, fy, x, z, p, push);
  if (pat === 'flagstone') return emitFlagstoneCell(x0, z0, fy, x, z, p, push);
  if (pat === 'tile') return emitStoneTileCell(x0, z0, fy, x, z, p, push);
  if (pat === 'packed_earth') return emitPackedEarthCell(x0, z0, fy, x, z, p, push);
  if (pat === 'stone_slab') return emitStoneSlabCell(x0, z0, fy, p, push);
  const exhaustive: never = pat;
  throw new Error(`Unknown interior floor_pattern: ${String(exhaustive)}`);
};

export const collectSunkenMask = (
  input: InteriorRoomInput,
  stairShaftCells: ReadonlySet<number>,
): ReadonlySet<number> => {
  const cut = new Set<number>();
  for (const vol of input.volumes) {
    if (vol.kind !== 'sunken') continue;
    const { ox, oz, w, d } = resolvePlatformRect(input, vol);
    for (let z = oz; z < oz + d; z += 1) {
      for (let x = ox; x < ox + w; x += 1) cut.add(packCellKey(x, z));
    }
  }
  for (const k of stairShaftCells) cut.add(k);
  return cut;
};

/** Emits genuine architectural floor geometry (herringbone, staggered planks, flagstone, tile, etc.). */
export const emitFloorPattern = (
  from: IntVec3,
  to: IntVec3,
  pat: FloorPatternStyle,
  p: TileTuple,
  cutMask: ReadonlySet<number>,
): readonly SubVoxelBoxIR[] => {
  const out: SubVoxelBoxIR[] = [];
  const fy = (from[1] + 1) * U;
  for (let z = from[2] + 1; z <= to[2] - 1; z += 1) {
    for (let x = from[0] + 1; x <= to[0] - 1; x += 1) {
      if (!cutMask.has(packCellKey(x, z))) emitFloorCell(x, z, fy, pat, p, out);
    }
  }
  return out;
};
