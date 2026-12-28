import { resolvePartitionSpan } from './occupancy';
import { resolveMezzanineRect, resolvePlatformRect } from './shellTypes';
import { partBoxes } from './profileShell';
import type { InteriorProfile } from './contract';
import type { Vec3 } from '../../../model/identity';
import { VANILLA_NAMESPACE } from '../../../model/minecraftFormat';
import { AIR_STATE, stateLiteral, type BlockState } from '../../../project/structure/block';
import { type CardinalFacing, type IntVec3 } from '../../../project/structure/contract';
import { compareText } from '@ashfox/internal-contracts';
import {
  MIN_VANILLA_HEADROOM_BLOCKS,
  SUBVOXEL_UNITS_PER_BLOCK,
  VANILLA_NBT_DATA_VERSION,
  type AlcoveVolumeSpec,
  type InteriorRoomInput,
  type InteriorSubVoxelIR,
  type MezzanineVolumeSpec,
  type PartitionVolumeSpec,
  type PlatformVolumeSpec,
  type StructureOpeningMeta,
  type StyleDnaArch,
  type VanillaNbtLoweringIR,
} from '../contract';
import { DIRS4, OUTWARD } from '../spatial';
import {
  defaultBlock,
  hangingLightState,
  resolveGridState,
  type BlockCatalog,
  type BlockDescriptor,
  type BlockShapeKind,
  type StructureCatalog,
} from '../tiles';

interface ArchVanillaPalette {
  readonly rail: BlockState;
  readonly floor: BlockState;
  readonly wall: BlockState;
  readonly trim: BlockState;
  readonly slab: BlockState;
  readonly door: BlockState;
  readonly light: BlockState;
}

interface LowerCtx {
  readonly blocks: BlockCatalog;
  readonly describe: (s: BlockState) => BlockDescriptor;
  readonly w: number;
  readonly h: number;
  readonly d: number;
  readonly off: IntVec3;
  readonly cells: Map<number, BlockState>;
  readonly protectedClear: Set<number>;
  readonly pal: ArchVanillaPalette;
  readonly room: InteriorRoomInput;
}

const interiorPalette = (blocks: BlockCatalog, arch: StyleDnaArch): ArchVanillaPalette => {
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
    light: hangingLightState(blocks, light),
  };
};

/** The block a profile names, or the role the room palette gives that position. */
const profileBlock = (c: LowerCtx, profile: InteriorProfile, otherwise: BlockState): BlockState =>
  profile.block ? defaultBlock(c.blocks, profile.block) : otherwise;

const isPassableVanillaState = (c: LowerCtx, s: BlockState) => c.describe(s).passable;

const WALL_MOUNT_SHAPES = new Set<BlockShapeKind>(['trapdoor', 'pane', 'fence', 'slab']);

const isWallMountableState = (c: LowerCtx, s: BlockState) => {
  const desc = c.describe(s);
  return (
    desc.keys.includes('hanging') ||
    (desc.overlay && desc.passable && desc.light) ||
    WALL_MOUNT_SHAPES.has(desc.shape)
  );
};

const isHangingState = (c: LowerCtx, state: BlockState) =>
  state.properties?.hanging === 'true' || c.describe(state).shape === 'post';

const idxOf = (c: LowerCtx, lx: number, ly: number, lz: number): number =>
  (ly * c.d + lz) * c.w + lx;

const inBounds = (c: LowerCtx, lx: number, ly: number, lz: number): boolean =>
  lx >= 0 && lx < c.w && ly >= 0 && ly < c.h && lz >= 0 && lz < c.d;

const setCell = (c: LowerCtx, lx: number, ly: number, lz: number, state: BlockState): void => {
  if (!inBounds(c, lx, ly, lz)) return;
  const i = idxOf(c, lx, ly, lz);
  if (c.protectedClear.has(i) && !isPassableVanillaState(c, state)) return;
  c.cells.set(i, state);
};

const fillShellCell = (c: LowerCtx, lx: number, ly: number, lz: number): void => {
  const perim = lx === 0 || lx === c.w - 1 || lz === 0 || lz === c.d - 1;
  const corner = (lx === 0 || lx === c.w - 1) && (lz === 0 || lz === c.d - 1);
  if (ly === 0) c.cells.set(idxOf(c, lx, ly, lz), corner ? c.pal.trim : c.pal.floor);
  else if (ly === c.h - 1)
    c.cells.set(idxOf(c, lx, ly, lz), c.room.kind === 'courtyard' ? AIR_STATE : c.pal.trim);
  else if (perim) c.cells.set(idxOf(c, lx, ly, lz), corner ? c.pal.trim : c.pal.wall);
};

const fillBaseShell = (c: LowerCtx): void => {
  for (let ly = 0; ly < c.h; ly += 1) {
    for (let lz = 0; lz < c.d; lz += 1) {
      const step =
        ly === 0 || ly === c.h - 1 || lz === 0 || lz === c.d - 1 ? 1 : Math.max(1, c.w - 1);
      for (let lx = 0; lx < c.w; lx += step) fillShellCell(c, lx, ly, lz);
    }
  }
};

const applyOpeningCell = (
  c: LowerCtx,
  op: StructureOpeningMeta,
  lx: number,
  ly: number,
  lz: number,
  y0: number,
): void => {
  if (!inBounds(c, lx, ly, lz)) return;
  const idx = idxOf(c, lx, ly, lz);
  if (op.kind === 'window' || op.kind === 'bay_window') {
    c.cells.set(idx, defaultBlock(c.blocks, 'glazing'));
  } else {
    const isDoor = op.kind === 'door' && ly <= y0 + 1;
    const half = ly === y0 ? 'lower' : 'upper';
    c.cells.set(
      idx,
      isDoor
        ? {
            ...c.pal.door,
            facing: op.wall,
            properties: { half },
            hinge: op.hinge ?? 'left',
            open: false,
          }
        : AIR_STATE,
    );
    c.protectedClear.add(idx);
  }
  const [ox, oz] = OUTWARD[op.wall];
  const [ix, iz] = [-ox, -oz];
  if (inBounds(c, lx + ix, ly, lz + iz)) {
    const inIdx = idxOf(c, lx + ix, ly, lz + iz);
    c.protectedClear.add(inIdx);
    c.cells.set(inIdx, AIR_STATE);
  }
};

const applyOpeningsAndClearance = (c: LowerCtx): void => {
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

const hasHorizontalSupport = (c: LowerCtx, lx: number, ly: number, lz: number): boolean =>
  DIRS4.some(([dx, dz]) => {
    const nx = lx + dx;
    const nz = lz + dz;
    return (
      inBounds(c, nx, ly, nz) &&
      !isPassableVanillaState(c, c.cells.get(idxOf(c, nx, ly, nz)) ?? AIR_STATE)
    );
  });

const pruneFloatingCell = (c: LowerCtx, lx: number, ly: number, lz: number): boolean => {
  const i = idxOf(c, lx, ly, lz);
  const s = c.cells.get(i) ?? AIR_STATE;
  if (s === AIR_STATE) return false;
  const below = c.cells.get(idxOf(c, lx, ly - 1, lz)) ?? AIR_STATE;
  const above = c.cells.get(idxOf(c, lx, ly + 1, lz)) ?? AIR_STATE;
  const supported =
    below !== AIR_STATE ||
    (isHangingState(c, s) && above !== AIR_STATE) ||
    (isWallMountableState(c, s) && hasHorizontalSupport(c, lx, ly, lz));
  if (supported) return false;
  c.cells.set(i, AIR_STATE);
  return true;
};

function* interiorCells(c: LowerCtx): Generator<IntVec3> {
  for (const i of [...c.cells.keys()].sort((a, b) => a - b)) {
    const x = i % c.w,
      z = Math.floor(i / c.w) % c.d,
      y = Math.floor(i / (c.w * c.d));
    if (x > 0 && x < c.w - 1 && z > 0 && z < c.d - 1 && y > 0 && y < c.h - 1) yield [x, y, z];
  }
}
const runFloatingPrunePass = (c: LowerCtx): boolean => {
  let changed = false;
  for (const [lx, ly, lz] of interiorCells(c)) if (pruneFloatingCell(c, lx, ly, lz)) changed = true;
  return changed;
};

const columnHeadroom = (c: LowerCtx, lx: number, lz: number): number => {
  if (!isPassableVanillaState(c, c.cells.get(idxOf(c, lx, 1, lz)) ?? AIR_STATE)) return c.h;
  let run = 0;
  for (
    let ly = 1;
    ly < c.h && isPassableVanillaState(c, c.cells.get(idxOf(c, lx, ly, lz)) ?? AIR_STATE);
    ly += 1
  )
    run += 1;
  return run;
};

const computeMinHeadroom = (c: LowerCtx): number => {
  let minHead = c.h;
  for (let lz = 1; lz < c.d - 1; lz += 1)
    for (let lx = 1; lx < c.w - 1; lx += 1) minHead = Math.min(minHead, columnHeadroom(c, lx, lz));
  return minHead;
};

const countBlockedProtected = (c: LowerCtx): number => {
  let blocked = 0;
  for (const i of c.protectedClear)
    if (!isPassableVanillaState(c, c.cells.get(i) ?? AIR_STATE)) blocked += 1;
  return blocked;
};

/** The shell and air are clearance workspace, not retained interior additions. */
const collectInteriorBlocks = (ctx: LowerCtx): VanillaNbtLoweringIR['blocks'] => {
  const blocks: { readonly pos: IntVec3; readonly state: string }[] = [];
  for (const [lx, ly, lz] of interiorCells(ctx)) {
    const state = ctx.cells.get(idxOf(ctx, lx, ly, lz)) ?? AIR_STATE;
    if (state !== AIR_STATE) blocks.push({ pos: [lx, ly, lz], state: vanillaLiteral(state) });
  }
  return blocks;
};

const applyPlatformVolume = (c: LowerCtx, vol: PlatformVolumeSpec): void => {
  if (vol.kind !== 'sunken' && c.h < MIN_VANILLA_HEADROOM_BLOCKS + 3) return;
  const rect = resolvePlatformRect(c.room, vol);
  const [x0, z0] = [rect.ox - c.off[0], rect.oz - c.off[2]];
  const [x1, z1] = [Math.min(c.w - 2, x0 + rect.w - 1), Math.min(c.d - 2, z0 + rect.d - 1)];
  const ly = vol.kind === 'sunken' ? 0 : 1;
  for (let lz = Math.max(1, z0); lz <= z1; lz += 1) {
    for (let lx = Math.max(1, x0); lx <= x1; lx += 1) setCell(c, lx, ly, lz, c.pal.slab);
  }
};

const applyMezzanineRailing = (
  c: LowerCtx,
  vol: MezzanineVolumeSpec,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  yDeck: number,
): void => {
  if (!vol.railing) return;
  const rail = profileBlock(c, vol.railing, c.pal.rail);
  const alongX = vol.on === 'north' || vol.on === 'south';
  const edgeMap: Record<CardinalFacing, number> = {
    north: z1,
    south: z0,
    west: x1,
    east: x0,
  };
  const fixed = edgeMap[vol.on];
  const [u0, u1] = alongX ? [x0, x1] : [z0, z1];
  for (let u = u0; u <= u1; u += 1)
    setCell(c, alongX ? u : fixed, yDeck + 1, alongX ? fixed : u, rail);
};

const applyMezzanineVolume = (c: LowerCtx, vol: MezzanineVolumeSpec): void => {
  const yDeck = vol.y_offset_b !== undefined ? vol.y_offset_b + 1 : Math.floor(c.h * 0.5);
  if (yDeck - 1 < MIN_VANILLA_HEADROOM_BLOCKS || c.h - 2 - yDeck < MIN_VANILLA_HEADROOM_BLOCKS)
    return;
  const rect = resolveMezzanineRect(c.room, vol);
  const [x0, z0] = [rect.ox - c.off[0], rect.oz - c.off[2]];
  const [x1, z1] = [Math.min(c.w - 2, x0 + rect.w - 1), Math.min(c.d - 2, z0 + rect.d - 1)];
  for (let lz = z0; lz <= z1; lz += 1) {
    for (let lx = x0; lx <= x1; lx += 1) setCell(c, lx, yDeck, lz, c.pal.slab);
  }
  applyMezzanineRailing(c, vol, x0, x1, z0, z1, yDeck);
  if (vol.support_pillars === false) return;
  for (const px of [x0, x1]) {
    for (const pz of [z0, z1]) {
      for (let ly = 1; ly < yDeck; ly += 1) setCell(c, px, ly, pz, c.pal.trim);
    }
  }
};

const applyAlcoveVolume = (c: LowerCtx, vol: AlcoveVolumeSpec): void => {
  const alongX = vol.wall === 'north' || vol.wall === 'south';
  const wallMap: Record<CardinalFacing, number> = {
    north: 0,
    west: 0,
    south: c.d - 1,
    east: c.w - 1,
  };
  const fixed = wallMap[vol.wall];
  const u0 = 1 + vol.at_u;
  const stateAt = (dy: number) => (dy === 0 ? profileBlock(c, vol.profile, AIR_STATE) : AIR_STATE);
  for (let du = 0; du < vol.width_b; du += 1) {
    for (let dy = 0; dy < vol.height_b; dy += 1) {
      const [lx, ly, lz] = alongX ? [u0 + du, 1 + dy, fixed] : [fixed, 1 + dy, u0 + du];
      if (inBounds(c, lx, ly, lz)) c.cells.set(idxOf(c, lx, ly, lz), stateAt(dy));
    }
  }
};

const applyPartitionCol = (
  c: LowerCtx,
  lx: number,
  lz: number,
  maxY: number,
  partState: BlockState,
): void => {
  for (let ly = 1; ly <= maxY; ly += 1) setCell(c, lx, ly, lz, partState);
};

const protectDoorway = (c: LowerCtx, lx: number, lz: number): void => {
  for (let ly = 1; ly <= Math.min(2, c.h - 2); ly += 1) {
    if (inBounds(c, lx, ly, lz)) c.protectedClear.add(idxOf(c, lx, ly, lz));
  }
};

/** Cells and block height the solid boxes of a partition run fill. */
const partitionFill = (c: LowerCtx, profile: InteriorProfile, cells: number) => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const full = (c.room.bounds_to[1] - c.room.bounds_from[1] - 1) * u;
  const boxes = partBoxes(profile.parts, [cells * u, full, 0]).filter(
    (box) => box.part.role !== 'door',
  );
  const filled = new Set<number>();
  let top = 0;
  for (const { at } of boxes) {
    for (let i = Math.floor(at[0] / u); i * u < at[3]; i += 1) filled.add(i);
    top = Math.max(top, at[4]);
  }
  return { filled, maxY: top < full ? Math.ceil(top / u) : c.h - 2 };
};

const applyPartitionVolume = (c: LowerCtx, vol: PartitionVolumeSpec): void => {
  const span = resolvePartitionSpan(c.room, vol);
  if (!span) return;
  const alongX = vol.axis === 'x';
  const [baseU, baseF] = alongX ? [c.off[0], c.off[2]] : [c.off[2], c.off[0]];
  const fixed = vol.at_pos - baseF;
  const [s0, s1] = [span[0] - baseU, span[1] - baseU];
  const doorAt = vol.doorway_at - baseU;
  const partState = profileBlock(c, vol.profile, c.pal.trim);
  const { filled, maxY } = partitionFill(c, vol.profile, s1 - s0 + 1);
  for (let u = s0; u <= s1; u += 1) {
    const [lx, lz] = alongX ? [u, fixed] : [fixed, u];
    if (u >= doorAt && u < doorAt + vol.doorway_width) protectDoorway(c, lx, lz);
    else if (filled.has(u - s0)) applyPartitionCol(c, lx, lz, maxY, partState);
  }
};

const lowerCeilingFixture = (c: LowerCtx, lx: number, ly: number, lz: number): void => {
  if (!inBounds(c, lx, ly, lz) || ly < 1 || ly >= c.h - 1) return;
  for (let y = ly; y < c.h - 1; y++) {
    const index = idxOf(c, lx, y, lz);
    if ((c.cells.get(index) ?? AIR_STATE) !== AIR_STATE || c.protectedClear.has(index)) return;
  }
  const lightState: BlockState = isHangingState(c, c.pal.light)
    ? c.pal.light
    : {
        ...defaultBlock(c.blocks, 'pendant_light'),
        properties: { hanging: 'true' },
      };
  setCell(c, lx, ly, lz, lightState);
  for (let cy = ly + 1; cy < c.h - 1; cy += 1) {
    setCell(c, lx, cy, lz, {
      ...defaultBlock(c.blocks, 'suspension'),
      axis: 'y',
    });
  }
};

const lowerSubVoxelBoxes = (c: LowerCtx, subVoxelIR: InteriorSubVoxelIR): void => {
  for (const box of subVoxelIR.boxes) {
    if (!box.lightSource || (box.fixture && !['mounted', 'detail', 'story'].includes(box.fixture)))
      continue;
    const lx =
      Math.floor((box.from_16[0] + box.to_16[0]) / (2 * SUBVOXEL_UNITS_PER_BLOCK)) - c.off[0];
    const ly = Math.floor(box.from_16[1] / SUBVOXEL_UNITS_PER_BLOCK) - c.off[1];
    const lz =
      Math.floor((box.from_16[2] + box.to_16[2]) / (2 * SUBVOXEL_UNITS_PER_BLOCK)) - c.off[2];
    if (ly < 1 || ly >= c.h - 1) continue;
    setCell(c, lx, ly, lz, c.pal.light);
  }
};

const applyVolumes = (ctx: LowerCtx, room: InteriorRoomInput): void => {
  for (const vol of room.volumes) {
    if (vol.kind === 'platform' || vol.kind === 'sunken') applyPlatformVolume(ctx, vol);
    else if (vol.kind === 'mezzanine') applyMezzanineVolume(ctx, vol);
    else if (vol.kind === 'alcove') applyAlcoveVolume(ctx, vol);
    else if (vol.kind === 'partition') applyPartitionVolume(ctx, vol);
  }
};

const vanillaLiteral = (state: BlockState) => stateLiteral(state, VANILLA_NAMESPACE);

/** Lower a room to sparse vanilla NBT additions and compact palette/clearance evidence. */
export const lowerInteriorToVanillaNbt = (
  { blocks, style }: StructureCatalog,
  room: InteriorRoomInput,
  subVoxelIR?: InteriorSubVoxelIR,
  hangingLights: readonly Vec3[] = [],
): VanillaNbtLoweringIR => {
  const [w, h, d] = [
    Math.max(3, room.bounds_to[0] - room.bounds_from[0] + 1),
    Math.max(4, room.bounds_to[1] - room.bounds_from[1] + 1),
    Math.max(3, room.bounds_to[2] - room.bounds_from[2] + 1),
  ];
  const cache = new Map<BlockState, BlockDescriptor>();
  const ctx: LowerCtx = {
    blocks,
    describe: (s) => {
      let hit = cache.get(s);
      if (!hit) {
        hit = resolveGridState(blocks, s).descriptor;
        cache.set(s, hit);
      }
      return hit;
    },
    w,
    h,
    d,
    off: room.bounds_from,
    cells: new Map(),
    protectedClear: new Set(),
    pal: interiorPalette(blocks, style(room.style_dna.arch).block_palette ?? room.style_dna.arch),
    room,
  };
  fillBaseShell(ctx);
  applyOpeningsAndClearance(ctx);
  applyVolumes(ctx, room);
  if (subVoxelIR) lowerSubVoxelBoxes(ctx, subVoxelIR);
  for (const [x, y, z] of hangingLights) {
    lowerCeilingFixture(
      ctx,
      Math.floor(x) - ctx.off[0],
      Math.floor(y) - ctx.off[1],
      Math.floor(z) - ctx.off[2],
    );
  }
  while (runFloatingPrunePass(ctx)) continue;
  const min_headroom_b = computeMinHeadroom(ctx);
  const blocked_opening_count = countBlockedProtected(ctx);
  const palette = new Set<string>();
  for (const cell of ctx.cells.values()) if (cell !== AIR_STATE) palette.add(vanillaLiteral(cell));
  return {
    data_version: VANILLA_NBT_DATA_VERSION,
    size: [w, h, d],
    palette: [vanillaLiteral(AIR_STATE), ...[...palette].sort(compareText)],
    blocks: collectInteriorBlocks(ctx),
    clearance: {
      min_headroom_b,
      blocked_opening_count,
      passed: min_headroom_b >= MIN_VANILLA_HEADROOM_BLOCKS && blocked_opening_count === 0,
    },
  };
};
