/**
 * The light of the ground mesh of a finest tile: block light, one bounce of sky light, sky access
 * and rain cover, sampled from the local volume at face corners.
 */
import {
  appendLightRgba,
  bakeVoxelBounce,
  createVoxelScratch,
} from '../../../../../lighting/voxelBounce';
import { CELL_FLAG, type RegionalContext } from './types';
import { ROWS } from './volume';
import type { LocalVolume, LightWindow } from './volume';

/** Distinct corner lights a tile can merge by; further ones keep their faces apart. */
export const CLASSES = 4096;

export interface CornerLight {
  /** Packed `_LIGHT_ST`. */
  readonly light: number;
  /** Sky access from 0 to 1. */
  readonly sky: number;
  /** 1 under open sky, 0 under a roof. */
  readonly rain: number;
}

export interface Bake {
  /** `corners` holds four points in metres from the tile centre, `normal` the face they lie on. */
  readonly corner: (
    corners: ArrayLike<number>,
    at: number,
    normal: readonly [number, number, number],
  ) => CornerLight;
  /** A number from 1 shared by faces with one light at all four corners, or 0 if they differ. */
  readonly classOf: (
    corners: ArrayLike<number>,
    normal: readonly [number, number, number],
  ) => number;
  readonly append: (light: number, out: number[]) => void;
}

/** A bake from its corner light: faces merge by the light of their four corners. */
export const createBake = (corner: Bake['corner']): Bake => {
  const classes = new Map<number, number>();
  return {
    corner,
    classOf: (corners, normal) => {
      const { light, sky, rain } = corner(corners, 0, normal);
      for (let vertex = 1; vertex < 4; vertex += 1) {
        const next = corner(corners, vertex * 3, normal);
        if (next.light !== light || next.sky !== sky || next.rain !== rain) return 0;
      }
      const key = (light >>> 0) * 512 + Math.round(sky * 255) * 2 + rain;
      const known = classes.get(key);
      if (known !== undefined) return known;
      if (classes.size >= CLASSES - 1) return 0;
      classes.set(key, classes.size + 1);
      return classes.size;
    },
    append: appendLightRgba,
  };
};

const skySampler = (volume: LightWindow, blockMeters: number) => {
  const { size, height, y0, sky, open, pad } = volume;
  const half = size / 2 - pad;
  return (x: number, y: number, z: number, normal: readonly [number, number, number]) => {
    // The open cells around the corner on the side the face looks to.
    const px = x / blockMeters + half + pad;
    const py = (y / blockMeters) * ROWS - y0;
    const pz = z / blockMeters + half + pad;
    const [nx, ny, nz] = normal;
    let access = 0;
    let rain = 0;
    let count = 0;
    for (let corner = 0; corner < 8; corner += 1) {
      const cx = Math.floor(px + (nx || (corner & 1 ? 1 : -1)) * 0.25);
      const cy = Math.floor(py + (ny || (corner & 2 ? 1 : -1)) * 0.25 * ROWS);
      const cz = Math.floor(pz + (nz || (corner & 4 ? 1 : -1)) * 0.25);
      if (cx < 0 || cx >= size || cz < 0 || cz >= size || cy >= height) continue;
      // Below the volume a column goes on as its lowest cell, which is rock.
      const at = (cz * size + cx) * height + Math.max(0, cy);
      if (volume.flags[volume.codes[at]!]! & CELL_FLAG.opaque) continue;
      access += sky[at]!;
      rain += open[at]!;
      count += 1;
    }
    if (count === 0) return { sky: 0, rain: 0 };
    return {
      sky: Math.round(access / count) / 255,
      rain: Number(rain * 2 >= count),
    };
  };
};

const bakeWindow = (
  volume: LightWindow,
  context: RegionalContext,
  scratch: ReturnType<typeof createVoxelScratch> = createVoxelScratch(65535),
): Bake['corner'] => {
  const { size, height, y0, codes, sky } = volume;
  const { blockMeters } = context;
  const { block } = volume;
  const columns = Array.from({ length: size * size }, (_, at) => ({
    materials: codes,
    sky,
    width: size,
    depth: size,
    height,
    x: at % size,
    z: Math.floor(at / size),
    y0: 0,
    base: at * height,
  }));
  const sampler = bakeVoxelBounce(
    {
      size: [size, height, size],
      columnAt: (x, z) =>
        x < 0 || x >= size || z < 0 || z >= size ? undefined : columns[z * size + x],
      skyAt: (column, at) => column.sky[at]!,
      blockAt: (x, y, z) =>
        x < 0 || x >= size || z < 0 || z >= size || y < 0 || y >= height
          ? 0
          : block[(z * size + x) * height + y]!,
      albedo: context.cells.albedo,
      groundAlbedo: [0, 0, 0],
    },
    scratch,
  );
  const edge = -(size / 2) * blockMeters;
  const rowMeters = blockMeters / ROWS;
  const frame = {
    origin: [edge, y0 * rowMeters, edge] as const,
    step: [blockMeters, rowMeters, blockMeters] as const,
    padding: [0, 0, 0] as const,
  };
  const skyAt = skySampler(volume, blockMeters);
  return (corners, at, normal) => ({
    light: sampler.vertexRgba(corners, at, normal, frame),
    ...skyAt(corners[at]!, corners[at + 1]!, corners[at + 2]!, normal),
  });
};

// Leaf jobs mesh synchronously. Reuse the dense bounce cache for the next
// tile on this worker, releasing it with the world that sized it.
const scratchByContext = new WeakMap<RegionalContext, ReturnType<typeof createVoxelScratch>>();
export function bakeTile(windows: LocalVolume, context: RegionalContext): Bake {
  let scratch = scratchByContext.get(context);
  if (!scratch) {
    scratch = createVoxelScratch(65535);
    scratchByContext.set(context, scratch);
  }
  const bakes = windows.map((w, i) => bakeWindow(w, context, i === 0 ? scratch : undefined));
  if (bakes.length === 1) return createBake(bakes[0]!);
  return createBake((corners, at, normal) => {
    const tick = (corners[at + 1]! * ROWS) / context.blockMeters;
    const i = windows.findIndex((w) => tick <= w.y0 + w.height);
    const bake = bakes[i < 0 ? bakes.length - 1 : i];
    if (!bake) throw new Error('Face outside terrain light windows');
    return bake(corners, at, normal);
  });
}
