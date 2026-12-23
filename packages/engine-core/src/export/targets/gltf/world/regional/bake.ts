/**
 * The light of the ground mesh of a finest tile: block light, one bounce of sky light, sky access
 * and rain cover, sampled from the local volume at face corners.
 */
import {
  appendLightRgba,
  bakeVoxelBounce,
  createVoxelScratch,
} from '../../../../../lighting/voxelBounce';
import {
  appendLampPairs,
  propagateBlockLight,
  propagateGroupLight,
} from '../../../../../lighting/voxelLight';
import { WORLD_LAMP_SLOTS } from '../../../../../../../library/sdk/spec/worldManifest';
import { CELL_FLAG } from './types';
import type { RegionalContext } from './types';
import type { LocalVolume } from './volume';

/** Distinct corner lights a tile can merge by; further ones keep their faces apart. */
export const CLASSES = 4096;

export interface CornerLight {
  /** Packed `_LIGHT_ST`. */
  readonly light: number;
  /** Sky access from 0 to 1. */
  readonly sky: number;
  /** 1 under open sky, 0 under a roof. */
  readonly rain: number;
  /** `_LAMP_n` pairs, where the tile has indoor lamps. */
  readonly lamps?: readonly number[];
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
  /** Who each slot of the pairs stands for. */
  readonly rooms: readonly { readonly placement: string; readonly group: string }[];
}

/** A bake from its corner light: faces merge by the light of their four corners. */
export const createBake = (corner: Bake['corner'], rooms: Bake['rooms'] = []): Bake => {
  const classes = new Map<string, number>();
  return {
    corner,
    rooms,
    classOf: (corners, normal) => {
      let key = '';
      for (let vertex = 0; vertex < 4; vertex += 1) {
        const { light, sky, rain, lamps } = corner(corners, vertex * 3, normal);
        const own = `${light},${sky},${rain},${lamps}`;
        if (vertex > 0 && own !== key) return 0;
        key = own;
      }
      const known = classes.get(key);
      if (known !== undefined) return known;
      if (classes.size >= CLASSES - 1) return 0;
      classes.set(key, classes.size + 1);
      return classes.size;
    },
    append: appendLightRgba,
  };
};

/** Renumbers the slots of the pairs to the groups that light a vertex, and names those. */
export const usedLamps = (pairs: number[], rooms: Bake['rooms']) => {
  const lit = new Set<number>();
  for (let i = 0; i < pairs.length; i += 2) if (pairs[i + 1]! > 0) lit.add(pairs[i]!);
  const slots = [...lit].sort((a, b) => a - b);
  if (slots.length > WORLD_LAMP_SLOTS) {
    throw new Error(`${slots.length} lamp groups reach one tile, and it names ${WORLD_LAMP_SLOTS}`);
  }
  const renumbered = new Map(slots.map((slot, at) => [slot, at]));
  for (let i = 0; i < pairs.length; i += 2) {
    if (pairs[i + 1]! > 0) pairs[i] = renumbered.get(pairs[i]!)!;
  }
  return slots.map((slot) => {
    const { placement, group } = rooms[slot]!;
    return { placement, group };
  });
};

/** The outdoor block light of the volume. */
const blockLight = (volume: LocalVolume, blockMeters: number): Uint8Array => {
  const { size, height, codes, flags, closed, roomed } = volume;
  const seeds: number[] = [];
  for (let at = 0; at < codes.length; at += 1) {
    if (flags[codes[at]!]! & CELL_FLAG.light && !roomed.has(at)) seeds.push(at);
  }
  return propagateBlockLight([size, height, size], closed, seeds, blockMeters);
};

const skySampler = (volume: LocalVolume, blockMeters: number) => {
  const { size, height, y0, sky, open, pad } = volume;
  const half = size / 2 - pad;
  return (x: number, y: number, z: number, normal: readonly [number, number, number]) => {
    // The open cells around the corner on the side the face looks to.
    const p = [x / blockMeters + half + pad, y / blockMeters - y0, z / blockMeters + half + pad];
    let access = 0;
    let rain = 0;
    let count = 0;
    for (let corner = 0; corner < 8; corner += 1) {
      const c = [0, 1, 2].map((axis) =>
        Math.floor(p[axis]! + (normal[axis] || (corner & (1 << axis) ? 1 : -1)) * 0.25),
      );
      const [cx, cy, cz] = c as [number, number, number];
      if (cx < 0 || cx >= size || cz < 0 || cz >= size || cy < 0 || cy >= height) continue;
      const at = (cz * size + cx) * height + cy;
      if (sky[at] === 0) continue;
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

export const bakeTile = (volume: LocalVolume, context: RegionalContext): Bake => {
  const { size, height, y0, codes, sky } = volume;
  const { blockMeters } = context;
  const block = blockLight(volume, blockMeters);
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
    createVoxelScratch(65535),
  );
  const edge = -(size / 2) * blockMeters;
  const frame = {
    origin: [edge, y0 * blockMeters, edge] as const,
    step: [blockMeters, blockMeters, blockMeters] as const,
    padding: [0, 0, 0] as const,
  };
  const skyAt = skySampler(volume, blockMeters);
  const rooms = volume.rooms.map(({ seeds }) =>
    propagateGroupLight([size, height, size], volume.closed, seeds, blockMeters),
  );
  const lampsAt: Bake['corner'] = (corners, at, normal) => {
    const [x, y, z] = [0, 1, 2].map((a) => (corners[at + a]! - frame.origin[a]!) / blockMeters);
    const lit: number[] = [];
    for (let slot = 0; slot < rooms.length; slot += 1) {
      const { box, levelAt } = rooms[slot]!;
      if (x! < box.x0 - 1 || x! > box.x1 + 1 || z! < box.z0 - 1 || z! > box.z1 + 1) continue;
      if (y! < box.y0 - 1 || y! > box.y1 + 1) continue;
      const level = sampler.vertexLevel(corners, at, normal, frame, levelAt);
      if (level > 0) lit.push(slot, level);
    }
    const lamps: number[] = [];
    const where = () => `ground at (${corners[at]}, ${corners[at + 1]}, ${corners[at + 2]})`;
    appendLampPairs(lit, lamps, where);
    return {
      light: sampler.vertexRgba(corners, at, normal, frame),
      lamps,
      ...skyAt(corners[at]!, corners[at + 1]!, corners[at + 2]!, normal),
    };
  };
  if (rooms.length > 0) return createBake(lampsAt, volume.rooms);
  return createBake((corners, at, normal) => ({
    light: sampler.vertexRgba(corners, at, normal, frame),
    ...skyAt(corners[at]!, corners[at + 1]!, corners[at + 2]!, normal),
  }));
};
