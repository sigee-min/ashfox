/**
 * Records of the regional delivery (#3720). Positions are blocks in X and Z and half-block ticks
 * in Y, as in the plan. Every record a tile is built from is plain data, so that a worker takes it.
 */
import type { SurfaceCatalog } from '../../../../../compiler/surface/surfaceLookup';
import type { GltfImage, GltfMaterial, GltfSampler, GltfTexture } from '../../contract';

/** The sun that lights the static GI: the direction to it and its linear colour. */
export interface RegionalSun {
  readonly direction: readonly [number, number, number];
  readonly rgb: readonly [number, number, number];
}

/** The surfaces and the sun of one world, by name. */
export interface RegionalSurfaces {
  /** Source surfaces; `id` names the world in surface errors. */
  readonly catalog: SurfaceCatalog;
  readonly top: string;
  readonly soil: string;
  readonly rock: string;
  readonly bed: string;
  readonly walk: string;
  readonly road: string;
  readonly bridge: string;
  readonly foliage: string;
  readonly lamp: string;
  readonly sun: RegionalSun;
  /** Surface of each paving layer, by `GroundCell.paving`. */
  readonly paving: Readonly<Record<string, readonly string[]>>;
}

/** The layer of each surface name in the shared texture array. */
export interface RegionalLayers {
  readonly top: number;
  readonly soil: number;
  readonly rock: number;
  readonly bed: number;
  readonly walk: number;
  readonly road: number;
  readonly bridge: number;
  readonly foliage: number;
  readonly lamp: number;
  readonly paving: Readonly<Record<string, readonly number[]>>;
}

/** A structure or prop file as the coarse levels and the baked data see it. */
export interface Solid {
  readonly size: readonly [number, number, number];
  /** Cell layers below the ground are negative. */
  readonly originY: number;
  /** By `(y * sizeZ + z) * sizeX + x`; 0 and below are empty. */
  readonly voxels: Int32Array;
  /**
   * Per grid column, by `sz * sizeX + sx`: the lowest layer below ground that the file carves or
   * fills, or 0 where it leaves the ground alone.
   */
  readonly dig: Int16Array;
  /** Per state: layer of the top face and of the sides, and whether it is leaves or gives light. */
  readonly top: Uint8Array;
  readonly side: Uint8Array;
  readonly light: Uint8Array;
  readonly foliage: Uint8Array;
  /** Per state: its code in the local volume; 0 takes no cell there. */
  readonly code: Uint16Array;
  /** Cell point of the file that stands on the centre of a prop footprint. */
  readonly pivot: readonly [number, number];
  /** Cells the file reaches beyond its footprint. */
  readonly crown: number;
}

/** What every tile of one world is built with. */
export interface RegionalContext {
  readonly blockMeters: number;
  /** No column goes below it; tile borders are closed down to here. */
  readonly floorTick: number;
  readonly layers: RegionalLayers;
  readonly cells: CellKinds;
  readonly sun: RegionalSun;
  /** By pack id; a model prop has a box of `foliage`. */
  readonly solids: ReadonlyMap<string, Solid>;
  readonly materials: readonly GltfMaterial[];
  readonly images: readonly GltfImage[];
  readonly textures: readonly GltfTexture[];
  readonly samplers: readonly GltfSampler[];
}

export const NO_WATER = -32768;

/** `empty`: a column of a parent outside the world. */
export const COLUMN_FLAG = {
  paved: 1,
  marine: 2,
  bridge: 4,
  empty: 8,
  walk: 16,
} as const;

/** What a cell of the local volume does: stops light, carries feet, gives light. */
export const CELL_FLAG = { opaque: 1, solid: 2, light: 4, foliage: 8 } as const;

export type Rgb = readonly [number, number, number];

/**
 * What the codes of the local volume stand for. Code 0 is air and `1 + layer` is ground of that
 * layer; the codes after them are kinds of placed blocks.
 */
export interface CellKinds {
  readonly flags: Uint8Array;
  /** Linear RGB at `3 * (code - 1)`, as the bounce sampler reads it. */
  readonly albedo: Float32Array;
  /** Linear RGB at `3 * code`, and the reach in metres of an emitter. */
  readonly emissive: Float32Array;
  readonly extent: Float32Array;
}

/**
 * One record per column of a square: its ground, its water and what stands over the ground.
 * `side` columns per tile side, plus `pad` columns around it.
 */
export interface Columns {
  readonly side: number;
  readonly pad: number;
  readonly ground: Int16Array;
  readonly surface: Uint8Array;
  readonly water: Int16Array;
  readonly flags: Uint8Array;
  /** Covered share of the column, from 0 to 255; `base` to `top` in the covered part. */
  readonly cover: Uint8Array;
  readonly base: Int16Array;
  readonly top: Int16Array;
  readonly roof: Uint8Array;
  readonly wall: Uint8Array;
}

export interface Light {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** Lamps this record stands for. */
  readonly count: number;
}

/** A structure or prop as it stands: grid cell `c` lands on `floor(anchor + turn(c + 0.5 - pivot))`. */
export interface Placement {
  readonly id: string;
  readonly packId: string;
  readonly kind: 'structure' | 'prop' | 'actor';
  readonly anchor: readonly [number, number];
  readonly pivot: readonly [number, number];
  /** Quarter turns, as the plan counts them. */
  readonly turn: 0 | 1 | 2 | 3;
  readonly y: number;
  readonly heightTicks: number;
  readonly minX: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxZ: number;
}

/** Everything a finest tile is built from: its padded columns and what stands in them. */
export interface LeafInput {
  readonly tx: number;
  readonly tz: number;
  readonly columns: Columns;
  /** Placements of this tile and of neighbours that reach into its padding, sorted by id. */
  readonly placements: readonly Placement[];
  /** Ids of this tile's own placements. */
  readonly owned: readonly string[];
}

/** A built tile: what its parent reduces, and its mesh. */
export interface BuiltTile {
  readonly columns: Columns;
  readonly lights: readonly Light[];
  readonly glb: Uint8Array;
  readonly triangles: number;
  /** How far, in ticks, the tile may stand off the finest tiles under it. */
  readonly errorTicks: number;
  /** The data a finest tile carries beside its mesh, in file order. */
  readonly sidecars: readonly Sidecar[];
}

export interface Sidecar {
  readonly role: 'height' | 'nav' | 'sub' | 'gi' | 'ray';
  readonly bytes: Uint8Array;
}

/** What one worker builds: a finest tile from its input, or a parent from its four children. */
export type RegionalJob =
  | { readonly kind: 'leaf'; readonly input: LeafInput }
  | {
      readonly kind: 'parent';
      readonly level: number;
      readonly x: number;
      readonly z: number;
      readonly children: readonly (ChildTile | null)[];
    };

export type ChildTile = Pick<BuiltTile, 'columns' | 'lights' | 'errorTicks'>;
