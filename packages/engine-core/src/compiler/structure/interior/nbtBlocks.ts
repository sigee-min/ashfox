import { alcoveForms } from '../../../../../library/sdk/language/interior';
import { defaultBlock, type BlockCatalog } from '../tiles/catalog';
import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import { AIR_STATE, type BlockState } from '../../../project/structure/block';
import { type BlockDescriptor, type BlockShapeKind } from '../tiles/blocks';
import {
  type AlcoveVolumeSpec,
  type InteriorOpeningSpan,
  type InteriorRoomInput,
  type PartitionVolumeSpec,
  type RailingStyle,
  type StyleDnaArch,
} from './contract';

interface ArchVanillaPalette {
  readonly rail: BlockState;
  readonly floor: BlockState;
  readonly wall: BlockState;
  readonly trim: BlockState;
  readonly slab: BlockState;
  readonly door: BlockState;
  readonly light: BlockState;
}

export interface LowerCtx {
  readonly blocks: BlockCatalog;
  readonly describe: (s: BlockState) => BlockDescriptor;
  readonly w: number;
  readonly h: number;
  readonly d: number;
  readonly off: IntVec3;
  readonly cells: BlockState[];
  readonly protectedClear: Uint8Array;
  readonly pal: ArchVanillaPalette;
  readonly room: InteriorRoomInput;
}

export const interiorPalette = (blocks: BlockCatalog, arch: StyleDnaArch): ArchVanillaPalette => {
  const role = (name: string) => defaultBlock(blocks, arch + '_' + name);
  const trim = role('trim');
  const light = role('light');
  return {
    rail: role('rail'),
    floor: role('floor'),
    wall: role('wall'),
    door: role('door'),
    trim: blocks.get(trim.block)?.value.pillar ? { ...trim, axis: 'y' } : trim,
    slab: { ...role('slab'), properties: { type: 'bottom' } },
    light:
      blocks.get(light.block)?.value.alternate === 'hanging'
        ? { ...light, properties: { hanging: 'true' } }
        : light,
  };
};

const INWARD: Readonly<Record<CardinalFacing, readonly [number, number]>> = {
  north: [0, 1],
  south: [0, -1],
  west: [1, 0],
  east: [-1, 0],
};

export const railStateFor = (c: LowerCtx, style: RailingStyle): BlockState => {
  if (style === 'iron' || style === 'cable') return defaultBlock(c.blocks, 'metal_rail');
  if (style === 'glass') return defaultBlock(c.blocks, 'glazing');
  if (style === 'shoji') return defaultBlock(c.blocks, 'screen_rail');
  return c.pal.rail;
};

export const alcoveBaseState = (
  c: LowerCtx,
  kind: AlcoveVolumeSpec['alcove_kind'],
  dy: number,
): BlockState => {
  if (dy !== 0) return AIR_STATE;
  return kind === alcoveForms.firebox
    ? defaultBlock(c.blocks, 'alcove_fire')
    : kind === 'cryo_pod'
      ? defaultBlock(c.blocks, 'alcove_light')
      : AIR_STATE;
};

export const partitionBlockState = (
  c: LowerCtx,
  style: PartitionVolumeSpec['style'],
  palEntry: ArchVanillaPalette,
): BlockState =>
  style === 'colonnade'
    ? palEntry.trim
    : style === 'glass_wall'
      ? defaultBlock(c.blocks, 'glazing')
      : defaultBlock(c.blocks, 'wood_rail');

const isPassableVanillaState = (c: LowerCtx, s: BlockState) => c.describe(s).passable;
const WALL_MOUNT_SHAPES = new Set<BlockShapeKind>(['trapdoor', 'pane', 'fence', 'slab']);
const isWallMountableState = (c: LowerCtx, s: BlockState) => {
  const desc = c.describe(s);
  return desc.hanging || desc.emissive === 'torch' || WALL_MOUNT_SHAPES.has(desc.shape);
};
export const isHangingState = (c: LowerCtx, state: BlockState) =>
  state.properties?.hanging === 'true' || c.describe(state).shape === 'post';
export const idxOf = (c: LowerCtx, lx: number, ly: number, lz: number): number =>
  (ly * c.d + lz) * c.w + lx;

export const inBounds = (c: LowerCtx, lx: number, ly: number, lz: number): boolean =>
  lx >= 0 && lx < c.w && ly >= 0 && ly < c.h && lz >= 0 && lz < c.d;

export const setCell = (
  c: LowerCtx,
  lx: number,
  ly: number,
  lz: number,
  state: BlockState,
): void => {
  if (!inBounds(c, lx, ly, lz)) return;
  const i = idxOf(c, lx, ly, lz);
  if (c.protectedClear[i] && !isPassableVanillaState(c, state)) return;
  c.cells[i] = state;
};

const fillShellCell = (c: LowerCtx, lx: number, ly: number, lz: number): void => {
  const perim = lx === 0 || lx === c.w - 1 || lz === 0 || lz === c.d - 1;
  const corner = (lx === 0 || lx === c.w - 1) && (lz === 0 || lz === c.d - 1);
  if (ly === 0) c.cells[idxOf(c, lx, ly, lz)] = corner ? c.pal.trim : c.pal.floor;
  else if (ly === c.h - 1)
    c.cells[idxOf(c, lx, ly, lz)] = c.room.kind === 'courtyard' ? AIR_STATE : c.pal.trim;
  else if (perim) c.cells[idxOf(c, lx, ly, lz)] = corner ? c.pal.trim : c.pal.wall;
};

export const fillBaseShell = (c: LowerCtx): void => {
  for (let ly = 0; ly < c.h; ly += 1) {
    for (let lz = 0; lz < c.d; lz += 1) {
      for (let lx = 0; lx < c.w; lx += 1) fillShellCell(c, lx, ly, lz);
    }
  }
};

const applyOpeningCell = (
  c: LowerCtx,
  op: InteriorOpeningSpan,
  lx: number,
  ly: number,
  lz: number,
  y0: number,
): void => {
  if (!inBounds(c, lx, ly, lz)) return;
  const idx = idxOf(c, lx, ly, lz);
  if (op.kind === 'window' || op.kind === 'bay_window') {
    c.cells[idx] = defaultBlock(c.blocks, 'glazing');
  } else {
    const isDoor = op.kind === 'door' && ly <= y0 + 1;
    const half = ly === y0 ? 'lower' : 'upper';
    c.cells[idx] = isDoor
      ? {
          ...c.pal.door,
          facing: op.wall,
          properties: { half },
          hinge: op.hinge ?? 'left',
          open: false,
        }
      : AIR_STATE;
    c.protectedClear[idx] = 1;
  }
  const [ix, iz] = INWARD[op.wall];
  if (inBounds(c, lx + ix, ly, lz + iz)) {
    const inIdx = idxOf(c, lx + ix, ly, lz + iz);
    c.protectedClear[inIdx] = 1;
    c.cells[inIdx] = AIR_STATE;
  }
};

export const applyOpeningsAndClearance = (c: LowerCtx): void => {
  for (const op of c.room.openings) {
    const [x0, y0, z0] = [op.from[0] - c.off[0], op.from[1] - c.off[1], op.from[2] - c.off[2]];
    const [x1, y1, z1] = [op.to[0] - c.off[0], op.to[1] - c.off[1], op.to[2] - c.off[2]];
    for (let ly = y0; ly <= y1; ly += 1) {
      for (let lz = z0; lz <= z1; lz += 1) {
        for (let lx = x0; lx <= x1; lx += 1) applyOpeningCell(c, op, lx, ly, lz, y0);
      }
    }
  }
};

const hasHorizontalSupport = (c: LowerCtx, lx: number, ly: number, lz: number): boolean => {
  const dirs: readonly [number, number][] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  return dirs.some(([dx, dz]) => {
    const nx = lx + dx;
    const nz = lz + dz;
    return inBounds(c, nx, ly, nz) && !isPassableVanillaState(c, c.cells[idxOf(c, nx, ly, nz)]!);
  });
};

const pruneFloatingCell = (c: LowerCtx, lx: number, ly: number, lz: number): boolean => {
  const i = idxOf(c, lx, ly, lz);
  const s = c.cells[i]!;
  if (s === AIR_STATE) return false;
  const below = c.cells[idxOf(c, lx, ly - 1, lz)]!;
  const above = c.cells[idxOf(c, lx, ly + 1, lz)]!;
  const supported =
    below !== AIR_STATE ||
    (isHangingState(c, s) && above !== AIR_STATE) ||
    (isWallMountableState(c, s) && hasHorizontalSupport(c, lx, ly, lz));
  if (supported) return false;
  c.cells[i] = AIR_STATE;
  return true;
};

export const runFloatingPrunePass = (c: LowerCtx): boolean => {
  let changed = false;
  for (let ly = 1; ly < c.h - 1; ly += 1) {
    for (let lz = 1; lz < c.d - 1; lz += 1)
      for (let lx = 1; lx < c.w - 1; lx += 1) if (pruneFloatingCell(c, lx, ly, lz)) changed = true;
  }
  return changed;
};

const columnHeadroom = (c: LowerCtx, lx: number, lz: number): number => {
  if (!isPassableVanillaState(c, c.cells[idxOf(c, lx, 1, lz)]!)) return c.h;
  let run = 0;
  for (let ly = 1; ly < c.h && isPassableVanillaState(c, c.cells[idxOf(c, lx, ly, lz)]!); ly += 1)
    run += 1;
  return run;
};

export const computeMinHeadroom = (c: LowerCtx): number => {
  let minHead = c.h;
  for (let lz = 1; lz < c.d - 1; lz += 1)
    for (let lx = 1; lx < c.w - 1; lx += 1) minHead = Math.min(minHead, columnHeadroom(c, lx, lz));
  return minHead;
};

export const countBlockedProtected = (c: LowerCtx): number => {
  let blocked = 0;
  for (let i = 0; i < c.cells.length; i += 1)
    if (c.protectedClear[i] && !isPassableVanillaState(c, c.cells[i]!)) blocked += 1;
  return blocked;
};

interface Addition {
  readonly pos: IntVec3;
  readonly state: BlockState;
}
/** The shell and air are clearance workspace, not retained interior additions. */
export const collectInteriorAdditions = (ctx: LowerCtx): readonly Addition[] => {
  const blocks: Addition[] = [];
  for (let ly = 1; ly < ctx.h - 1; ly += 1)
    for (let lz = 1; lz < ctx.d - 1; lz += 1)
      for (let lx = 1; lx < ctx.w - 1; lx += 1) {
        const state = ctx.cells[idxOf(ctx, lx, ly, lz)]!;
        if (state !== AIR_STATE) blocks.push({ pos: [lx, ly, lz], state });
      }
  return blocks;
};
