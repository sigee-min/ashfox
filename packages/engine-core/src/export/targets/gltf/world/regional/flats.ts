/** The level faces of a tile, merged into rectangles of equal faces: ground, roofs and water. */
import { CLASSES } from './bake';
import { columnAt } from './columns';
import { lightClass, maxRunOf, solidFace, waterFace } from './faces';
import type { Facing, TileMesh } from './faces';
import { COLUMN_FLAG, NO_WATER } from './types';
import type { Columns } from './types';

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
    solidFace(mesh, face, columns.roof[at]!);
  });
};

const emitWater = (mesh: TileMesh, columns: Columns): void => {
  const { side } = mesh;
  const keys = new Float64Array(side * side).fill(NONE);
  for (let z = 0; z < side; z += 1) {
    for (let x = 0; x < side; x += 1) {
      const at = columnAt(columns, x, z);
      const water = columns.water[at]!;
      if (water === NO_WATER || water <= columns.ground[at]!) continue;
      const depth = water - columns.ground[at]!;
      keys[z * side + x] = ((water + 32768) * 65536 + depth) * 4 + columns.waterKind[at]!;
    }
  }
  rectangles(side, keys, maxRunOf(mesh.spec), ({ x0, x1, z0, z1, key }) => {
    const depth = (Math.floor(key / 4) % 65536) * mesh.spec.blockMeters * 0.5;
    const at = Math.floor(key / 262144) - 32768;
    const face = { facing: 'up' as const, at, a0: x0, a1: x1, b0: z0, b1: z1 };
    // Sum the outgoing drops along the merged face. A level basin has no preferred direction.
    const drop = (x: number, z: number) => {
      if (
        x < -columns.pad ||
        z < -columns.pad ||
        x >= side + columns.pad ||
        z >= side + columns.pad
      )
        return 0;
      const i = columnAt(columns, x, z);
      return columns.water[i] === NO_WATER ? 0 : Math.max(0, at - columns.water[i]!);
    };
    let dx = 0,
      dz = 0;
    for (let z = z0; z < z1; z += 1) dx += drop(x1, z) - drop(x0 - 1, z);
    for (let x = x0; x < x1; x += 1) dz += drop(x, z1) - drop(x, z0 - 1);
    waterFace(mesh, face, depth, key % 4, [dx, dz]);
  });
};

export const meshFlats = (mesh: TileMesh, columns: Columns): void => {
  emitGround(mesh, columns);
  emitCovers(mesh, columns, 'up');
  emitCovers(mesh, columns, 'down');
  emitWater(mesh, columns);
};
