/**
 * The data a finest tile carries beside its mesh, all read from its one local volume: heights and
 * walkable ground per column, the floors of its basements, and its GI and ray bricks.
 */
import {
  VOXEL_GI_BRICK_CORE,
  VOXEL_GI_BRICK_HALO,
} from '../../../../../../../library/sdk/spec/voxelGi';
import { buildGiPayload, buildRayPayload } from './bricks';
import { columnAt, eachDug } from './columns';
import { CELL_FLAG, COLUMN_FLAG, NO_WATER } from './types';
import type { LeafInput, RegionalContext, Sidecar } from './types';
import { ASUB_WIRE } from '../../../../../../../library/sdk/spec/worldWire';
import { flagsAt, ROWS } from './volume';
import type { LocalVolume } from './volume';

/** Rows a body takes: two blocks. */
const BODY = 2 * ROWS;

/** Heights as little-endian ticks and one walkable bit, row by row over the tile's columns. */
const heightAndNav = (volume: LocalVolume, input: LeafInput): Sidecar[] => {
  const { columns } = input;
  const { side } = columns;
  const height = new DataView(new ArrayBuffer(side * side * 2));
  const nav = new Uint8Array(Math.ceil((side * side) / 8));
  for (let z = 0; z < side; z += 1) {
    for (let x = 0; x < side; x += 1) {
      const at = columnAt(columns, x, z);
      const cell = z * side + x;
      const deck = (columns.flags[at]! & COLUMN_FLAG.bridge) > 0;
      const top = deck ? columns.top[at]! : columns.ground[at]!;
      height.setInt16(cell * 2, top, true);
      const water = columns.water[at]!;
      if (!deck && water !== NO_WATER && water > top) continue;
      // Feet stand on the ground, or up to a block higher on a floor or step that lies on it.
      const solid = (y: number) => flagsAt(volume, x, y, z) & CELL_FLAG.solid;
      let feet = top;
      while (feet < top + ROWS && solid(feet)) feet += 1;
      let body = 0;
      for (let y = feet; y < feet + BODY; y += 1) body |= solid(y);
      if (!body) nav[cell >> 3]! |= 1 << (cell % 8);
    }
  }
  return [
    { role: 'height', bytes: new Uint8Array(height.buffer) },
    { role: 'nav', bytes: nav },
  ];
};

interface Floor {
  readonly cell: number;
  readonly sky: number;
  readonly floor: number;
  readonly ceiling: number;
}

/** The floors of one column from `base` up to the ground, lowest first. */
const floorsOfColumn = (
  volume: LocalVolume,
  column: { readonly x: number; readonly z: number; readonly cell: number },
  base: number,
  ground: number,
): Floor[] => {
  const { x, z, cell } = column;
  const { size, pad, height, y0, sky } = volume;
  const solid = (y: number) => flagsAt(volume, x, y, z) & CELL_FLAG.solid;
  const found: Floor[] = [];
  const clear = (y: number) => {
    for (let at = y; at < y + BODY; at += 1) if (solid(at)) return false;
    return true;
  };
  for (let y = base; y < ground; y += 1) {
    if (!solid(y - 1) || !clear(y)) continue;
    let ceiling = y + BODY;
    while (ceiling < y0 + height && !solid(ceiling)) ceiling += 1;
    const lit = sky[((z + pad) * size + x + pad) * height + y - y0]!;
    found.push({ cell, sky: lit, floor: y, ceiling });
  }
  return found;
};

/** The floors below ground of the columns of this tile that a basement was dug into. */
const basementFloors = (
  volume: LocalVolume,
  input: LeafInput,
  context: RegionalContext,
): Floor[] => {
  const { columns, placements, tx, tz } = input;
  const { side } = columns;
  const floors = new Map<number, Floor[]>();
  for (const placement of placements) {
    const solid = context.solids.get(placement.packId)!;
    eachDug(placement, solid, (wx, wz, layer) => {
      const [x, z] = [wx - tx * side, wz - tz * side];
      if (x < 0 || x >= side || z < 0 || z >= side) return;
      const ground = columns.ground[columnAt(columns, x, z)]!;
      const cell = z * side + x;
      const base = placement.y + ROWS * layer;
      floors.set(cell, floorsOfColumn(volume, { x, z, cell }, base, ground));
    });
  }
  return [...floors].sort(([a], [b]) => a - b).flatMap(([, found]) => found);
};

const subPayload = (floors: readonly Floor[], rowMeters: number): Uint8Array => {
  const wire = ASUB_WIRE;
  const bytes = new Uint8Array(wire.headerBytes + floors.length * wire.recordBytes);
  const view = new DataView(bytes.buffer);
  bytes.set(wire.magic, 0);
  view.setUint16(wire.versionOff, wire.version, true);
  view.setUint16(wire.subResOff, 1, true);
  view.setUint32(wire.countOff, floors.length, true);
  floors.forEach(({ cell, sky, floor, ceiling }, index) => {
    const at = wire.headerBytes + index * wire.recordBytes;
    view.setUint16(at + wire.cellOff, cell, true);
    view.setUint8(at + wire.flagsOff, wire.walkable);
    view.setUint8(at + wire.skyOff, sky);
    view.setFloat32(at + wire.floorOff, floor * rowMeters, true);
    view.setFloat32(at + wire.ceilingOff, ceiling * rowMeters, true);
  });
  return bytes;
};

// Ray bricks read core materials only. GI also reads sky in a halo,
// which may change even when this tile owns no edited cells.
function changedBrick(volume: LocalVolume, old: LocalVolume, halo: number) {
  const { size, pad, height, codes, sky } = volume;
  if (height !== old.height || volume.y0 !== old.y0) return true;
  const border = pad - halo;
  for (let z = border; z < size - border; z++) {
    const end = ((z + 1) * size - border) * height;
    for (let i = (z * size + border) * height; i < end; i++)
      if (codes[i] !== old.codes[i] || (halo && sky[i] !== old.sky[i])) return true;
  }
  return false;
}

export const buildSidecars = (
  volume: LocalVolume,
  input: LeafInput,
  context: RegionalContext,
  old?: { volume: LocalVolume; built: { sidecars: readonly Sidecar[] } },
): Sidecar[] => {
  const reuse = (role: 'gi' | 'ray', halo: number) =>
    old && !changedBrick(volume, old.volume, halo)
      ? old.built.sidecars.find((item) => item.role === role)?.bytes
      : undefined;
  const sidecars = heightAndNav(volume, input);
  const floors = basementFloors(volume, input, context);
  if (floors.length > 0) {
    sidecars.push({
      role: 'sub',
      bytes: subPayload(floors, context.blockMeters / ROWS),
    });
  }
  sidecars.push(
    {
      role: 'gi',
      bytes:
        reuse('gi', (input.columns.side * VOXEL_GI_BRICK_HALO) / VOXEL_GI_BRICK_CORE) ??
        buildGiPayload(volume, input, context),
    },
    { role: 'ray', bytes: reuse('ray', 0) ?? buildRayPayload(volume, input, context) },
  );
  return sidecars;
};
