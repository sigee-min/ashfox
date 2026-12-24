/**
 * The GI and ray bricks of a finest tile. A GI brick is as wide as the tile and reads one of its
 * cells past it; a ray brick holds cells of one metre over the tile alone.
 */
import {
  createVoxelGiBrick,
  createVoxelRayBrick,
  encodeVoxelGiPayload,
  encodeVoxelRayPayload,
  solveVoxelGiBrick,
  VOXEL_GI_BRICK_CORE,
  VOXEL_GI_BRICK_HALO,
  VOXEL_GI_BRICK_STRIDE,
  VOXEL_RAY_BRICK_SIZE,
  VOXEL_RAY_EMISSIVE_SCALE,
  VOXEL_RAY_EMITTER_MAX_RADIUS_M,
  voxelGiCellIndex,
  voxelRayBrickCoord,
  voxelRayCellIndex,
  type VoxelGiBrick,
  type VoxelRayBrick,
} from '../../../../../../../library/sdk/spec/voxelGi';
import { CELL_FLAG } from './types';
import type { LeafInput, RegionalContext } from './types';
import { ROWS } from './volume';
import type { LocalVolume } from './volume';

const LEAF_COVER = 0.65;
const LEAF_TRANSMITTANCE = 0.34;

interface Box {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly edge: number;
}

interface CellSum {
  opacity: number;
  through: number;
  seen: number;
  solids: number;
  readonly colour: [number, number, number];
}

const addBlock = (sum: CellSum, context: RegionalContext, code: number): void => {
  const { flags, albedo } = context.cells;
  if (flags[code]! & CELL_FLAG.foliage) {
    sum.opacity += LEAF_COVER;
    sum.through += LEAF_TRANSMITTANCE;
  } else if (flags[code]! & CELL_FLAG.opaque) {
    sum.opacity += 1;
    sum.solids += 1;
    for (let c = 0; c < 3; c += 1) sum.colour[c]! += albedo[(code - 1) * 3 + c]!;
  }
};

/**
 * The row that stands for the block at layer `y` of a column: its lower half, or its upper half
 * where the lower is air.
 */
const rowOf = (volume: LocalVolume, column: number, y: number): number =>
  column + ROWS * y + (volume.codes[column + ROWS * y] ? 0 : 1);

/** A column of a box of blocks: above the volume is open sky, below it is rock. */
const addColumn = (
  sum: CellSum,
  volume: LocalVolume,
  context: RegionalContext,
  column: number,
  box: Box,
): void => {
  const { height, codes, sky } = volume;
  for (let y = box.y; y < box.y + box.edge; y += 1) {
    if (y >= height / ROWS) {
      sum.seen += 1;
    } else if (y < 0) {
      addBlock(sum, context, 1 + context.layers.rock);
    } else {
      const row = rowOf(volume, column, y);
      sum.seen += sky[row]! / 255;
      if (codes[row] !== 0) addBlock(sum, context, codes[row]!);
    }
  }
};

/** One GI cell from the blocks of a box of the volume. */
const fillGiCell = (
  brick: VoxelGiBrick,
  at: number,
  volume: LocalVolume,
  context: RegionalContext,
  box: Box,
): void => {
  const sum: CellSum = {
    opacity: 0,
    through: 0,
    seen: 0,
    solids: 0,
    colour: [0, 0, 0],
  };
  for (let z = box.z; z < box.z + box.edge; z += 1) {
    for (let x = box.x; x < box.x + box.edge; x += 1) {
      addColumn(sum, volume, context, (z * volume.size + x) * volume.height, box);
    }
  }
  const total = box.edge ** 3;
  const { opacity, through, seen, solids, colour } = sum;
  brick.opacity[at] = opacity / total;
  brick.transmittance[at] = through / total;
  brick.skyVisibility[at] = seen / total;
  for (let c = 0; c < 3; c += 1) brick.albedo[at * 3 + c] = solids ? colour[c]! / solids : 0;
};

export const buildGiPayload = (
  volume: LocalVolume,
  input: LeafInput,
  context: RegionalContext,
): Uint8Array => {
  const { pad } = volume;
  const [y0, height] = [volume.y0 / ROWS, volume.height / ROWS];
  const edge = input.columns.side / VOXEL_GI_BRICK_CORE;
  const span = input.columns.side * context.blockMeters;
  const low = Math.floor((y0 * context.blockMeters) / span);
  const high = Math.floor(((y0 + height) * context.blockMeters - 1e-6) / span);
  const bricks: VoxelGiBrick[] = [];
  for (let cy = low; cy <= high; cy += 1) {
    const brick = createVoxelGiBrick(input.tx, cy, input.tz, edge * context.blockMeters, true);
    const floor = cy * input.columns.side - y0;
    for (let pz = 0; pz < VOXEL_GI_BRICK_STRIDE; pz += 1) {
      for (let px = 0; px < VOXEL_GI_BRICK_STRIDE; px += 1) {
        for (let py = 0; py < VOXEL_GI_BRICK_STRIDE; py += 1) {
          const box = {
            x: pad + (px - VOXEL_GI_BRICK_HALO) * edge,
            y: floor + (py - VOXEL_GI_BRICK_HALO) * edge,
            z: pad + (pz - VOXEL_GI_BRICK_HALO) * edge,
            edge,
          };
          fillGiCell(brick, voxelGiCellIndex(px, py, pz), volume, context, box);
        }
      }
    }
    const { direction, rgb } = context.sun;
    solveVoxelGiBrick(brick, 'high', direction, rgb, 1);
    bricks.push(brick);
  }
  return encodeVoxelGiPayload(input.tx, input.tz, bricks);
};

const byteOf = (value: number): number => Math.round(Math.min(1, Math.max(0, value)) * 255);

/** Writes one block into its cell of one metre; a later block of the cell takes it over. */
const writeRayCell = (
  brick: VoxelRayBrick & { flags: number },
  at: number,
  context: RegionalContext,
  code: number,
): void => {
  const { flags, albedo, emissive, extent } = context.cells;
  if (flags[code]! & (CELL_FLAG.opaque | CELL_FLAG.solid)) {
    for (let c = 0; c < 3; c += 1) brick.albedoOcc[at + c] = byteOf(albedo[(code - 1) * 3 + c]!);
    brick.albedoOcc[at + 3] = 255;
    brick.flags |= 1;
  }
  const glow = emissive.subarray(code * 3, code * 3 + 3);
  if (!glow.some((value) => value > 0)) return;
  const parts = [...glow].map((value) => value / VOXEL_RAY_EMISSIVE_SCALE);
  parts.push(extent[code]! / VOXEL_RAY_EMITTER_MAX_RADIUS_M);
  parts.forEach((part, c) => {
    brick.emissiveRad[at + c] = Math.max(brick.emissiveRad[at + c]!, byteOf(part));
  });
  brick.flags |= 2;
};

/** Cells of an axis that a brick or the face against it reaches: -1 to the brick size. */
const REACH = Array.from({ length: VOXEL_RAY_BRICK_SIZE + 2 }, (_, i) => i - 1);

/** Whether a block is matter from floor to ceiling; below the volume is rock, above it is air. */
const isShut = (volume: LocalVolume, context: RegionalContext, column: number, y: number) =>
  y < 0 ||
  [0, 1].every((half) => {
    const code = y < volume.height / ROWS ? volume.codes[column + ROWS * y + half]! : 0;
    return (context.cells.flags[code]! & (CELL_FLAG.opaque | CELL_FLAG.solid)) !== 0;
  });

/**
 * Whether no ray can enter a brick: it and the cells against its six faces are matter throughout.
 * A ray steps one cell along one axis, so it meets such a face before it would step in. A reader
 * takes an unsent brick of a loaded tile for air, so no other brick may be left out; the half rows
 * count because a ray may start in the open half of a cell that reads as solid.
 */
const isBuried = (
  volume: LocalVolume,
  input: LeafInput,
  context: RegionalContext,
  { bx, by, bz }: VoxelRayBrick,
): boolean => {
  const { side } = input.columns;
  const blocks = (brick: number, at: number, from: number): number[] => {
    const metre = brick * VOXEL_RAY_BRICK_SIZE + at;
    const first = Math.floor(metre / context.blockMeters);
    const end = Math.ceil((metre + 1) / context.blockMeters);
    return Array.from({ length: end - first }, (_, i) => first + i - from);
  };
  const outside = (at: number) => Number(at < 0 || at >= VOXEL_RAY_BRICK_SIZE);
  return REACH.every((z) =>
    REACH.every((x) =>
      REACH.every(
        (y) =>
          outside(x) + outside(y) + outside(z) > 1 ||
          blocks(bz, z, input.tz * side).every((lz) =>
            blocks(bx, x, input.tx * side).every((lx) => {
              const column = ((lz + volume.pad) * volume.size + lx + volume.pad) * volume.height;
              return blocks(by, y, volume.y0 / ROWS).every((ly) =>
                isShut(volume, context, column, ly),
              );
            }),
          ),
      ),
    ),
  );
};

export const buildRayPayload = (
  volume: LocalVolume,
  input: LeafInput,
  context: RegionalContext,
): Uint8Array => {
  const { size, pad, codes } = volume;
  const [y0, height] = [volume.y0 / ROWS, volume.height / ROWS];
  const { side } = input.columns;
  const { blockMeters } = context;
  const bricks = new Map<string, VoxelRayBrick & { flags: number }>();
  const metre = (block: number) => Math.floor(block * blockMeters);
  const local = (cell: number, brick: number) => cell - brick * VOXEL_RAY_BRICK_SIZE;
  for (let z = 0; z < side; z += 1) {
    for (let x = 0; x < side; x += 1) {
      const column = ((z + pad) * size + x + pad) * volume.height;
      const [mx, mz] = [metre(input.tx * side + x), metre(input.tz * side + z)];
      const [bx, bz] = [voxelRayBrickCoord(mx), voxelRayBrickCoord(mz)];
      for (let y = 0; y < height; y += 1) {
        const code = codes[rowOf(volume, column, y)]!;
        if (code === 0) continue;
        const my = metre(y0 + y);
        const by = voxelRayBrickCoord(my);
        const key = `${by},${bz},${bx}`;
        let brick = bricks.get(key);
        if (!brick) {
          brick = createVoxelRayBrick(bx, by, bz);
          bricks.set(key, brick);
        }
        const at = voxelRayCellIndex(local(mx, bx), local(my, by), local(mz, bz)) * 4;
        writeRayCell(brick, at, context, code);
      }
    }
  }
  const ordered = [...bricks.values()]
    .filter((brick) => brick.flags !== 0 && !isBuried(volume, input, context, brick))
    .sort((a, b) => a.by - b.by || a.bz - b.bz || a.bx - b.bx);
  return encodeVoxelRayPayload(
    input.tx,
    input.tz,
    voxelRayBrickCoord(y0 * blockMeters),
    voxelRayBrickCoord((y0 + height) * blockMeters - 1e-6),
    ordered,
  );
};
