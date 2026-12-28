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
import { ROWS, windowAt, type LightWindow } from './volume';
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
const rowOf = (volume: LightWindow, column: number, y: number): number =>
  column + ROWS * y + (volume.codes[column + ROWS * y] ? 0 : 1);

/** A column of a box of blocks: above the volume is open sky, below it is rock. */
const addColumn = (
  sum: CellSum,
  volume: LocalVolume,
  context: RegionalContext,
  column: number,
  box: Box,
): void => {
  for (let y = box.y; y < box.y + box.edge; y++) {
    const tick = y * ROWS;
    const w = windowAt(volume, tick);
    if (w) {
      const row = rowOf(w, column * w.height, y - w.y0 / ROWS);
      sum.seen += w.sky[row]! / 255;
      if (w.codes[row]) addBlock(sum, context, w.codes[row]!);
    } else if (tick < volume[0]!.y0 && volume[0]!.base[column]) {
      addBlock(sum, context, 1 + context.layers.rock);
    } else if (!volume.some((w) => w.y0 > tick && !w.open[column * w.height])) {
      sum.seen += 1;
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
      addColumn(sum, volume, context, z * volume[0]!.size + x, box);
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
  const { pad } = volume[0]!;
  const edge = input.columns.side / VOXEL_GI_BRICK_CORE;
  const stride = input.columns.side * ROWS;
  const keys = new Set<number>();
  for (const w of volume) {
    for (let cy = Math.floor(w.y0 / stride); cy <= Math.floor((w.y0 + w.height - 1) / stride); cy++)
      keys.add(cy);
  }
  const bricks: VoxelGiBrick[] = [];
  for (const cy of keys) {
    const brick = createVoxelGiBrick(input.tx, cy, input.tz, edge * context.blockMeters, true);
    const floor = cy * input.columns.side;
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

export const buildRayPayload = (
  volume: LocalVolume,
  input: LeafInput,
  context: RegionalContext,
): Uint8Array => {
  const y0 = volume[0]!.y0 / ROWS;
  const last = volume.at(-1)!;
  const top = (last.y0 + last.height) / ROWS;
  const { side } = input.columns;
  const { blockMeters } = context;
  const bricks = new Map<string, VoxelRayBrick & { flags: number }>();
  const metre = (block: number) => Math.floor(block * blockMeters);
  const local = (cell: number, brick: number) => cell - brick * VOXEL_RAY_BRICK_SIZE;
  for (let z = 0; z < side; z += 1) {
    for (let x = 0; x < side; x += 1) {
      for (const w of volume) {
        const { pad, size, codes } = w;
        const column = ((z + pad) * size + x + pad) * w.height;
        const [mx, mz] = [metre(input.tx * side + x), metre(input.tz * side + z)];
        const [bx, bz] = [voxelRayBrickCoord(mx), voxelRayBrickCoord(mz)];
        for (let y = 0; y < w.height / ROWS; y += 1) {
          const code = codes[rowOf(w, column, y)]!;
          if (code === 0) continue;
          const my = metre(w.y0 / ROWS + y);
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
  }
  const ordered = [...bricks.values()]
    .filter((brick) => brick.flags !== 0)
    .sort((a, b) => a.by - b.by || a.bz - b.bz || a.bx - b.bx);
  return encodeVoxelRayPayload(
    input.tx,
    input.tz,
    voxelRayBrickCoord(y0 * blockMeters),
    voxelRayBrickCoord(top * blockMeters - 1e-6),
    ordered,
  );
};
