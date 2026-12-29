/**
 * The data a finest tile carries beside its mesh, all read from its one local volume: heights and
 * walkable ground per column, the floors of its basements, and its GI and ray bricks.
 */
import { buildGiPayload, buildRayPayload } from './bricks';
import { columnAt } from './columns';
import { CELL_FLAG, COLUMN_FLAG, NO_WATER } from './types';
import type { LeafInput, RegionalContext, Sidecar } from './types';
import { ASUB_WIRE } from '../../../../../../../library/sdk/spec/worldWire';
import { flagsAt, ROWS, windowAt } from './volume';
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
      if (!solid(feet - 1)) continue;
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

function* occupiedTicks(volume: LocalVolume, base: number, limit: number) {
  for (const w of volume)
    for (let y = Math.max(base, w.y0); y < Math.min(w.y0 + w.height, limit); y++) yield y;
}
function columnFloor(volume: LocalVolume, floors: Floor[], x: number, z: number, cell: number) {
  const solid = (y: number) => flagsAt(volume, x, y, z) & CELL_FLAG.solid;
  return (floor: number) => {
    const window = windowAt(volume, floor);
    if (!window || !solid(floor - 1) || solid(floor)) return;
    let ceiling = Infinity;
    for (const y of occupiedTicks(volume, floor + 1, Infinity))
      if (solid(y)) {
        ceiling = y;
        break;
      }
    if (ceiling - floor < BODY) return;
    const { size, pad, height, y0, sky } = window;
    const lit = sky[((z + pad) * size + x + pad) * height + floor - y0]!;
    floors.push({ cell, sky: lit, floor, ceiling });
  };
}

function structureBounds(input: LeafInput, context: RegionalContext) {
  const { columns, placements, tx, tz } = input;
  const { side } = columns;
  const bounds = new Map<number, number>();
  for (const p of placements) {
    if (p.kind !== 'structure') continue;
    const bottom = p.y + ROWS * context.solids.get(p.packId)!.originY;
    for (let z = Math.max(0, p.minZ - tz * side); z <= Math.min(side - 1, p.maxZ - tz * side); z++)
      for (
        let x = Math.max(0, p.minX - tx * side);
        x <= Math.min(side - 1, p.maxX - tx * side);
        x++
      ) {
        const cell = z * side + x;
        bounds.set(cell, Math.min(bounds.get(cell) ?? Infinity, bottom));
      }
  }
  return bounds;
}

/** Read supported faces of the final volume, including each occupied storey below the surface. */
function verticalFloors(volume: LocalVolume, input: LeafInput, context: RegionalContext): Floor[] {
  const { columns } = input;
  const { side } = columns;
  const bounds = structureBounds(input, context);
  const floors: Floor[] = [];
  for (let cell = 0; cell < side * side; cell++) {
    const x = cell % side,
      z = Math.floor(cell / side);
    const at = columnAt(columns, x, z);
    const runs = columns.solids[at]!;
    const ground = columns.ground[at]!;
    const base = bounds.get(cell);
    if (
      base === undefined &&
      (runs.length === 0 || (runs.length === 1 && runs[0]!.high === ground))
    )
      continue;
    const add = columnFloor(volume, floors, x, z, cell);
    if (base !== undefined) for (const y of occupiedTicks(volume, base, ground)) add(y);
    for (const run of runs)
      if (
        (run.high !== ground || runs.length > 1) &&
        !(base !== undefined && run.high >= base && run.high < ground)
      )
        add(run.high);
  }
  return floors;
}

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

export const buildSidecars = (
  volume: LocalVolume,
  input: LeafInput,
  context: RegionalContext,
): Sidecar[] => {
  const sidecars = heightAndNav(volume, input);
  const floors = verticalFloors(volume, input, context);
  if (floors.length > 0) {
    sidecars.push({
      role: 'sub',
      bytes: subPayload(floors, context.blockMeters / ROWS),
    });
  }
  if (volume.length)
    sidecars.push(
      {
        role: 'gi',
        bytes: buildGiPayload(volume, input, context),
      },
      { role: 'ray', bytes: buildRayPayload(volume, input, context) },
    );
  return sidecars;
};
