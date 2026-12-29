import { streamDirection } from '../../../../../compiler/world/regional/media';
/** Level ground and roofs merge into rectangles. Water shares the displaced grid. */
import { CLASSES } from './bake';
import { rockAt, skinAt, columnAt } from './columns';
import { lightClass, maxRunOf, solidFace, headingOf, waterSlot } from './faces';
import type { Facing, TileMesh } from './faces';
import { flagsAt, type LocalVolume } from './volume';
import { packWaterDepth } from '../worldBuffer';
import { WATER_OCEAN } from '../../../../../compiler/world/regions';
import { CELL_FLAG, COLUMN_FLAG } from './types';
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
  const solid = (x: number, z: number) =>
    Number(
      columns.solids[columnAt(columns, x, z)]!.some((r) => r.low <= height && height < r.high),
    );
  const a = solid(x + dx, z);
  const b = solid(x, z + dz);
  if (a && b) return 3;
  return a + b + solid(x + dx, z + dz);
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

/** Each layer uses the same rectangle merge. The implicit base has no downward face. */
const groundLayers = (mesh: TileMesh, columns: Columns) => {
  const { side } = mesh;
  const layers: Float64Array[] = [];
  const add = (layer: number, x: number, z: number, height: number, material: number) => {
    const facing = layer % 2 ? 'down' : 'up';
    const code = mesh.spec.contact && facing === 'up' ? contactCode(columns, x, z, height) : 0;
    const face = { facing, at: height, a0: x, a1: x + 1, b0: z, b1: z + 1 } as const;
    const light = code % 85 === 0 ? lightClass(mesh, face) : 0;
    const value = ((height + 32768) * 256 + material) * 256 + code;
    const keys = (layers[layer] ??= new Float64Array(side * side).fill(NONE));
    keys[z * side + x] = faceKey(value, light, z * side + x);
  };
  for (let z = 0; z < side; z++)
    for (let x = 0; x < side; x++) {
      const at = columnAt(columns, x, z);
      if (columns.flags[at]! & COLUMN_FLAG.empty) continue;
      columns.solids[at]!.forEach(({ low, high }, i) => {
        const buried =
          columns.cover[at]! > 0 && columns.base[at]! <= high && columns.top[at]! > high;
        const skin = skinAt(columns, at, high);
        if (!buried) add(2 * i, x, z, high, skin.surface);
        if (low !== mesh.spec.floorTick) add(2 * i + 1, x, z, low, rockAt(skin, low).rock);
      });
    }
  return layers;
};
const emitGround = (mesh: TileMesh, columns: Columns): void => {
  const { side } = mesh;
  groundLayers(mesh, columns).forEach((keys, layer) =>
    rectangles(side, keys, maxRunOf(mesh.spec), ({ x0, x1, z0, z1 }) => {
      const at = columnAt(columns, x0, z0);
      const span = columns.solids[at]![layer >> 1]!;
      const down = layer % 2 === 1;
      const height = down ? span.low : span.high;
      const face = {
        facing: down ? 'down' : 'up',
        at: height,
        a0: x0,
        a1: x1,
        b0: z0,
        b1: z1,
      } as const;
      const code = mesh.spec.contact && !down ? contactCode(columns, x0, z0, height) : 0;
      const skin = skinAt(columns, at, span.high);
      solidFace(mesh, face, down ? rockAt(skin, height).rock : skin.surface, shadeOf(code));
    }),
  );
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

/** Share the four incident depths and resolved currents at the vertex. */
const waterCorner = (columns: Columns, x: number, z: number, level: number, rim?: WaterRim) => {
  const { side } = columns;
  const edge = rim && (x === 0 || z === 0 || x === side || z === side) ? rim : undefined;
  const pad = edge ? 1 : columns.pad;
  let falls = 0,
    impacts = 0;
  let depth = 0,
    dx = 0,
    dz = 0;
  for (const [sx, sz] of CORNERS) {
    const u = x + (sx - 1) / 2,
      v = z + (sz - 1) / 2;
    const i = (v + pad) * (side + 2 * pad) + u + pad;
    const run = edge ? undefined : columns.media[i]?.find((r) => r.high === level);
    // Count incident falling cells. Only the perimeter breaks the surface.
    if (run?.direction[1] === -1) falls++;
    if (
      run &&
      columns.media[i]?.some((r) => r.low === level && r.direction[1] === -1 && r.outlet === run.id)
    )
      impacts++;
    const bed = edge ? edge.heights[i]! : (run?.low ?? level);
    depth += Math.max(0, level - bed);
    const direction = edge ? streamDirection(edge.streamAxis[i]!) : run?.direction;
    if (direction) {
      dx += direction[0];
      dz += direction[2];
    }
  }
  const perimeter = (count: number) => Number(count > 0 && count < CORNERS.length);
  return {
    ticks: depth / CORNERS.length,
    heading: headingOf(dx, dz),
    crest: perimeter(falls),
    impact: perimeter(impacts),
  };
};

/** Distance to the nearest solid at the surface, bounded by the bed and the
 * padded neighbourhood. The volume includes the blocks of piers and hulls. */
const shoreAt = (volume: LocalVolume, x: number, z: number, level: number, reach: number) => {
  const radius = Math.min(volume[0]?.pad ?? 0, Math.ceil(reach));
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
    const key = ((level + 32768) * 256 + kind) * (side + 1) ** 2 + z * (side + 1) + x;
    const known = vertices.get(key);
    if (known !== undefined) return known;
    const index = water.positions.length / 3;
    vertices.set(key, index);
    const { ticks, heading, crest, impact } = waterCorner(columns, x, z, level, spec.rim);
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
    water.cascade!.push(crest, 0, impact);
    return index;
  };
  for (let z = 0; z < side; z++) {
    for (let x = 0; x < side; x++) {
      const i = columnAt(columns, x, z);
      for (const { high: level, kind, surface } of columns.media[i] ?? []) {
        if (level < surface || columns.solids[i]?.some((r) => r.low === level)) continue;
        const a = vertex(x, z, level, kind),
          b = vertex(x, z + 1, level, kind);
        const c = vertex(x + 1, z + 1, level, kind),
          d = vertex(x + 1, z, level, kind);
        water.indices.push(a, b, c, a, c, d);
      }
    }
  }
};

export const meshFlats = (mesh: TileMesh, columns: Columns, volume?: LocalVolume): void => {
  emitGround(mesh, columns);
  emitCovers(mesh, columns, 'up');
  emitCovers(mesh, columns, 'down');
  emitWater(mesh, columns, volume);
};
