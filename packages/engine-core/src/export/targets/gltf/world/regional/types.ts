/**
 * Records of the regional delivery (#3720). Positions are blocks in X and Z and half-block ticks
 * in Y, as in the plan. Every record a tile is built from is plain data, so that a worker takes it.
 */
import type { RegionalTileRecord } from '../../../../../../../library/sdk/spec/regionalIndex';
import type { WorkspacePbrAsset } from '../../../../../project/workspace/pbrAssets';
import type { RecordRegistry } from '../../../../../project/stdlib/records';
import type { GltfMaterial } from '../../contract';

/** The sun that lights the static GI: the direction to it and its linear colour. */
export interface RegionalSun {
  readonly direction: readonly [number, number, number];
  readonly rgb: readonly [number, number, number];
}

/** Where the surfaces of one world come from, and the three that no plan names. */
export interface RegionalSurfaces {
  /** The records of every source the world reaches. */
  readonly records: RecordRegistry;
  readonly pbrAssets?: ReadonlyMap<string, WorkspacePbrAsset>;
  /** Deck of a bridge without paving, the block of a model prop, and a lamp. */
  readonly bridge: string;
  readonly foliage: string;
  readonly lamp: string;
}

/** Texture layers of one layer of a planned surface. */
export interface GroundSkin {
  readonly top: number;
  readonly side: number;
}

/** The layers of the shared texture array that the tiles choose by name. */
export interface RegionalLayers {
  /** The first rock layer, for what lies below every column. */
  readonly rock: number;
  readonly bridge: number;
  readonly foliage: number;
  readonly lamp: number;
}

/** The ground of the plan as the tiles read it. */
export interface RegionalGround {
  /** By index of `plan.surfaces` and of its layer. */
  readonly skins: readonly (readonly GroundSkin[])[];
  /** Ids of `plan.surfaces`, which paving cells name. */
  readonly ids: readonly string[];
  /** Indices in `skins` of the soil and rock surfaces. */
  readonly soil: number;
  readonly rock: number;
  readonly soilDepthTicks: number;
}

/** The lamps of a structure that are switched with its rooms. */
export interface RoomLamps {
  readonly groups: readonly string[];
  /** Voxel index of the cell of each indoor source, and its index into `groups`. */
  readonly sources: readonly { readonly at: number; readonly group: number }[];
  /** Voxel indices of the light cells inside a lamp room, which are no outdoor lamps. */
  readonly indoor: readonly number[];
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
  /** Per state: the faces of its cell that stop block light, as `closedFaces` gives them. */
  readonly closed: Uint8Array;
  readonly lamps?: RoomLamps;
  /** Cell point of the file that stands on the centre of a prop footprint. */
  readonly pivot: readonly [number, number];
  /** Centre of everything the file holds, which a floating thing is placed by. */
  readonly middle: readonly [number, number];
  /** Quarter turns from south to where the file looks. */
  readonly forward: 0 | 1 | 2 | 3;
  /** Cells the file reaches beyond its footprint. */
  readonly crown: number;
}

/** What every tile of one world is built with. */
export interface RegionalContext {
  readonly blockMeters: number;
  /** No column goes below it; tile borders are closed down to here. */
  readonly floorTick: number;
  readonly layers: RegionalLayers;
  readonly ground: RegionalGround;
  readonly cells: CellKinds;
  readonly sun: RegionalSun;
  /** By pack id; a model prop has a box of `foliage`. */
  readonly solids: ReadonlyMap<string, Solid>;
  /** The pack id of each decoration, by its model file. */
  readonly decorations: ReadonlyMap<string, string>;
  readonly materials: readonly GltfMaterial[];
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
  /** Layer of the top face, of the block face under it, and of the soil and rock further down. */
  readonly surface: Uint8Array;
  readonly lip: Uint8Array;
  readonly soil: Uint8Array;
  readonly rock: Uint8Array;
  readonly water: Int16Array;
  readonly flags: Uint8Array;
  /** Covered share of the column, from 0 to 255; `base` to `top` in the covered part. */
  readonly cover: Uint8Array;
  readonly base: Int16Array;
  readonly top: Int16Array;
  readonly roof: Uint8Array;
  readonly wall: Uint8Array;
  /** In a parent, the place of its cover in the order in which small shares show. */
  readonly rank: Uint8Array;
}

/** A lamp cell: `x` and `z` in blocks, `y` in ticks. */
export interface Light {
  readonly x: number;
  readonly y: number;
  readonly z: number;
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

/** The small plants of one kind in a finest tile: column indices and quarter turns. */
export interface Decoration {
  readonly packId: string;
  readonly cells: Uint32Array;
  readonly turns: Uint8Array;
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
  /** This tile's own; they go into its pack and no further. */
  readonly decorations: readonly Decoration[];
}

/** A built tile: what its parent reduces, and its mesh. */
export interface BuiltTile {
  readonly columns: Columns;
  readonly lights: readonly Light[];
  readonly glb: Uint8Array;
  readonly triangles: number;
  readonly closing: RegionalTileRecord['closing'];
  /** The lamp group that each slot of the ground's `_LAMP_n` pairs names; finest tiles only. */
  readonly lamps: NonNullable<RegionalTileRecord['lamps']>;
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
