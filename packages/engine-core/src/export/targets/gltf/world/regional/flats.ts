/** Level ground and roofs merge into rectangles. Water shares the displaced grid. */
import { CLASSES } from './bake';
import { columnAt } from './columns';
import { lightClass, maxRunOf, solidFace, headingOf, waterSlot } from './faces';
import type { Facing, TileMesh } from './faces';
import { flagsAt, type LocalVolume } from './volume';
import { packWaterDepth } from '../worldBuffer';
import { WATER_OCEAN } from '../../../../../compiler/world/regions';
import { CELL_FLAG, COLUMN_FLAG, NO_WATER } from './types';
import type { Columns, WaterRim } from './types';

const NONE = -1;
/** Light lost per neighbour that touches a corner. */
const CONTACT_STEP = 0.2;

interface Rectangle {
  readonly x0: number;
  readonly x1: number;
  readonly z0: number;
  readonly z1: number;
  readonly key: number;
}

/** Cuts equal keys into rectangles, row by row. A key below `NONE` is its own face. */
const rectangles = (
  side: number,
  keys: Float64Array,
  maxRun: number,
  emit: (rectangle: Rectangle) => void,
): void => {
  const same = (x0: number, x1: number, z: number, key: number): boolean => {
    for (let x = x0; x < x1; x += 1) if (keys[z * side + x] !== key) return false;
    return true;
  };
  for (let z = 0; z < side; z += 1) {
    for (let x = 0; x < side; x += 1) {
      const key = keys[z * side + x]!;
      if (key === NONE) continue;
      let x1 = x + 1;
      while (x1 < side && x1 - x < maxRun && keys[z * side + x1] === key) x1 += 1;
      let z1 = z + 1;
      while (z1 < side && z1 - z < maxRun && same(x, x1, z1, key)) z1 += 1;
      for (let row = z; row < z1; row += 1) keys.fill(NONE, row * side + x, row * side + x1);
      emit({ x0: x, x1, z0: z, z1, key });
    }
  }
};

/** How many of the three columns at a corner stand higher than `height`, from 0 to 3. */
const touching = (
  columns: Columns,
  x: number,
  z: number,
  corner: readonly [number, number],
  height: number,
): number => {
  const [dx, dz] = corner;
  const a = Number(columns.ground[columnAt(columns, x + dx, z)]! > height);
  const b = Number(columns.ground[columnAt(columns, x, z + dz)]! > height);
  if (a && b) return 3;
  return a + b + Number(columns.ground[columnAt(columns, x + dx, z + dz)]! > height);
};

/** Corners in the order of an upward face. */
const CORNERS = [
  [-1, -1],
  [-1, 1],
  [1, 1],
  [1, -1],
] as const;

const contactCode = (columns: Columns, x: number, z: number, height: number): number =>
  CORNERS.reduce((code, corner, at) => {
    return code + touching(columns, x, z, corner, height) * 4 ** at;
  }, 0);

const shadeOf = (code: number): [number, number, number, number] => {
  const at = (corner: number) => 1 - CONTACT_STEP * (Math.floor(code / 4 ** corner) % 4);
  return [at(0), at(1), at(2), at(3)];
};

/** Faces merge when one key stands for them; a face that must stay alone has its own. */
const faceKey = (value: number, light: number, own: number): number =>
  light === 0 ? -2 - own : value * CLASSES + light;

const contactAt = (mesh: TileMesh, columns: Columns, x: number, z: number): number =>
  mesh.spec.contact ? contactCode(columns, x, z, columns.ground[columnAt(columns, x, z)]!) : 0;

/** Keys carry height, layer, contact and light, where the four corners agree on them. */
const groundKeys = (mesh: TileMesh, columns: Columns): Float64Array => {
  const { side } = mesh;
  const keys = new Float64Array(side * side).fill(NONE);
  for (let z = 0; z < side; z += 1) {
    for (let x = 0; x < side; x += 1) {
      const at = columnAt(columns, x, z);
      const height = columns.ground[at]!;
      const buried = columns.cover[at]! > 0 && columns.base[at]! <= height;
      if (columns.flags[at]! & COLUMN_FLAG.empty || (buried && columns.top[at]! > height)) continue;
      const code = contactAt(mesh, columns, x, z);
      const face = {
        facing: 'up' as const,
        at: height,
        a0: x,
        a1: x + 1,
        b0: z,
        b1: z + 1,
      };
      const light = code % 85 === 0 ? lightClass(mesh, face) : 0;
      const value = ((height + 32768) * 256 + columns.surface[at]!) * 256 + code;
      keys[z * side + x] = faceKey(value, light, z * side + x);
    }
  }
  return keys;
};

const emitGround = (mesh: TileMesh, columns: Columns): void => {
  rectangles(mesh.side, groundKeys(mesh, columns), maxRunOf(mesh.spec), ({ x0, x1, z0, z1 }) => {
    // Every column of a rectangle agrees with its first one.
    const at = columnAt(columns, x0, z0);
    const height = columns.ground[at]!;
    const face = {
      facing: 'up' as const,
      at: height,
      a0: x0,
      a1: x1,
      b0: z0,
      b1: z1,
    };
    solidFace(mesh, face, columns.surface[at]!, shadeOf(contactAt(mesh, columns, x0, z0)));
  });
};

/** The top and, over open air, the underside of the covered spans. */
const emitCovers = (mesh: TileMesh, columns: Columns, facing: Facing): void => {
  const { side } = mesh;
  const keys = new Float64Array(side * side).fill(NONE);
  const heights = facing === 'up' ? columns.top : columns.base;
  for (let z = 0; z < side; z += 1) {
    for (let x = 0; x < side; x += 1) {
      const at = columnAt(columns, x, z);
      if (!columns.cover[at] || columns.top[at]! <= columns.ground[at]!) continue;
      if (facing === 'down' && columns.base[at]! <= columns.ground[at]!) continue;
      const height = heights[at]!;
      const face = { facing, at: height, a0: x, a1: x + 1, b0: z, b1: z + 1 };
      const value = (height + 32768) * 256 + columns.roof[at]!;
      keys[z * side + x] = faceKey(value, lightClass(mesh, face), z * side + x);
    }
  }
  rectangles(side, keys, maxRunOf(mesh.spec), ({ x0, x1, z0, z1 }) => {
    const at = columnAt(columns, x0, z0);
    const face = { facing, at: heights[at]!, a0: x0, a1: x1, b0: z0, b1: z1 };
    const layer = columns.roof[at]!;
    if (mesh.spec.contact) mesh.decks.push({ face, layer });
    else solidFace(mesh, face, layer);
  });
};

/** Sample the four incident columns, including the neighbour tile. Only a lower wet
 * column draws a current. */
const waterCorner = (columns: Columns, x: number, z: number, level: number, rim?: WaterRim) => {
  const { side } = columns;
  const edge = rim && (x === 0 || z === 0 || x === side || z === side) ? rim : undefined;
  const pad = edge ? 1 : columns.pad;
  let depth = 0,
    dx = 0,
    dz = 0;
  for (const [sx, sz] of CORNERS) {
    const u = x + (sx - 1) / 2,
      v = z + (sz - 1) / 2;
    const i = (v + pad) * (side + 2 * pad) + u + pad;
    const water = (edge ? edge.waterLevels : columns.water)[i]!;
    const bed = (edge ? edge.heights : columns.ground)[i]!;
    depth += Math.max(0, level - bed);
    if (water > bed && water < level) {
      dx += sx * (level - water);
      dz += sz * (level - water);
    }
  }
  return { ticks: depth / CORNERS.length, heading: headingOf(dx, dz) };
};

/** Distance to the nearest solid at the surface, bounded by the bed and the
 * padded neighbourhood. The volume includes the blocks of piers and hulls. */
const shoreAt = (volume: LocalVolume, x: number, z: number, level: number, reach: number) => {
  const radius = Math.min(volume.pad, Math.ceil(reach));
  let nearest = radius ** 2;
  for (let dz = -radius; dz < radius; dz++) {
    const row = Math.max(dz, -dz - 1) ** 2;
    if (row >= nearest) continue;
    for (let dx = -radius; dx < radius; dx++) {
      const distance = row + Math.max(dx, -dx - 1) ** 2;
      if (distance < nearest && flagsAt(volume, x + dx, level, z + dz) & CELL_FLAG.solid) {
        nearest = distance;
      }
    }
  }
  return Math.min(reach, Math.sqrt(nearest));
};

/** A wave moves every corner independently. Share a lattice vertex instead of
 * terminating a short edge in the middle of a displaced long one. */
const emitWater = (mesh: TileMesh, columns: Columns, volume?: LocalVolume): void => {
  const { side, water, spec } = mesh;
  const step = spec.cell * spec.blockMeters;
  const vertices = new Map<number, number>();
  const vertex = (x: number, z: number, level: number, kind: number) => {
    const key = ((level + 32768) * 4 + kind) * (side + 1) ** 2 + z * (side + 1) + x;
    const known = vertices.get(key);
    if (known !== undefined) return known;
    const index = water.positions.length / 3;
    vertices.set(key, index);
    const { ticks, heading } = waterCorner(columns, x, z, level, spec.rim);
    const depth = (ticks * spec.blockMeters) / 2;
    water.positions.push(
      (x - side / 2) * step,
      (level * spec.blockMeters) / 2,
      (z - side / 2) * step,
    );
    water.normals.push(0, 1, 0);
    const shore = volume ? shoreAt(volume, x, z, level, depth / step) * step : depth;
    water.uvs.push(Math.round(Math.min(shore, 127) * 64), 0);
    water.uv1!.push(heading, waterSlot(mesh, kind));
    water.depth!.push(packWaterDepth(depth, Number(kind === WATER_OCEAN)));
    water.cascade!.push(0, 0, 0);
    return index;
  };
  for (let z = 0; z < side; z++) {
    for (let x = 0; x < side; x++) {
      const i = columnAt(columns, x, z);
      const level = columns.water[i]!,
        kind = columns.waterKind[i]!;
      if (level === NO_WATER || level <= columns.ground[i]!) continue;
      const a = vertex(x, z, level, kind),
        b = vertex(x, z + 1, level, kind);
      const c = vertex(x + 1, z + 1, level, kind),
        d = vertex(x + 1, z, level, kind);
      water.indices.push(a, b, c, a, c, d);
    }
  }
};

export const meshFlats = (mesh: TileMesh, columns: Columns, volume?: LocalVolume): void => {
  emitGround(mesh, columns);
  emitCovers(mesh, columns, 'up');
  emitCovers(mesh, columns, 'down');
  emitWater(mesh, columns, volume);
};
