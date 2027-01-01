import { type BrickField } from '../../../../../compiler/structure/bricks';
/**
 * Records of the regional delivery (#3720). Positions are blocks in X and Z and half-block ticks
 * in Y, as in the plan. Every record a tile is built from is plain data, so that a worker takes it.
 */
import type {
  RegionalSupport,
  RegionalTileRecord,
} from '../../../../../../../library/sdk/spec/regionalIndex';
import type { WorkspacePbrAsset } from '../../../../../project/workspace/pbrAssets';
import type { RecordRegistry } from '../../../../../project/stdlib/records';
import type { GltfMaterial } from '../../contract';
import type { GroundChoice, PlacedObject } from '../../../../../compiler/world/regional';
import type { MediumRun } from '../../../../../compiler/world/regional/types';
import type { Run } from '../../../../../compiler/world/regional/volume';
import type { Stack } from './spans';

/** The sun that lights the static GI: the direction to it and its linear colour. */
export interface RegionalSun {
  readonly direction: readonly [number, number, number];
  readonly rgb: readonly [number, number, number];
}

/** Where the surfaces of one world come from. */
export interface RegionalSurfaces {
  /** The records of every source the world reaches. */
  readonly records: RecordRegistry;
  readonly pbrAssets?: ReadonlyMap<string, WorkspacePbrAsset>;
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
  readonly lamp: number;
}

/** The ground of the plan as the tiles read it. */
export interface RegionalGround {
  readonly plants: ReadonlyMap<string, number>;
  /** By index of `plan.surfaces` and of its layer. */
  readonly skins: readonly (readonly GroundSkin[])[];
  /** What a texture layer shows below its exposed upper edge: itself, or what it overhangs. */
  readonly under: readonly number[];
  /** Ids of `plan.surfaces`, which paving cells name. */
  readonly ids: readonly string[];
}

/** A structure or prop file as the coarse levels and the baked data see it. */
export interface Solid {
  readonly size: readonly [number, number, number];
  /** Cell layers below the ground are negative. */
  readonly originY: number;
  /** By `(y * sizeZ + z) * sizeX + x`; 0 and below are empty. */
  readonly voxels: BrickField;
  /** Spans per grid column, by `sz * sizeX + sx`, in cell layers from `originY`. */
  readonly stacks: readonly Stack[];
  /** Per state: whether it gives light. */
  readonly light: Uint8Array;
  /**
   * Per half of the cell of each state, lower then upper, at `2 * state + half`: its code in the
   * local volume, 0 where the shape holds nothing of the half, and what stops light there.
   */
  readonly code: Uint16Array;
  readonly closed: Uint8Array;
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
  /** By pack id; a model prop has a box. */
  readonly solids: ReadonlyMap<string, Solid>;
  /** The pack id of each decoration, by its model file. */
  readonly decorations: ReadonlyMap<string, string>;
  readonly materials: readonly GltfMaterial[];
  /** Column water kinds in the order of the water bodies of the scene. */
  readonly waterKinds: readonly number[];
  /** Fill owners with an emissive block material, validated by the scene. */
  readonly emissiveFills: ReadonlySet<string>;
}

/** One block of surface covers soil and rock on both brick and mesh sides. */
export const LIP_TICKS = 2;

/** `empty`: a column of a parent outside the world. */
export const COLUMN_FLAG = {
  paved: 1,
  bridge: 4,
  empty: 8,
  way: 16,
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
 * One record per column of a square: its ground, its water and the spans that stand over the
 * ground. `side` columns per tile side, plus `pad` columns around it.
 */
export interface ColumnSkin {
  /** Supported fill ends at the original terrain, whose layers keep their own depth origin. */
  readonly native?: { readonly high: number; readonly skin: ColumnSkin };
  readonly beds?: GroundChoice['beds'];
  readonly surface: number;
  readonly surfaceId: number;
  readonly lip: number;
  readonly soil: number;
  readonly soilId: number;
  readonly rock: number;
  readonly rockId: number;
  readonly soilDepth: number;
}

export interface Columns {
  readonly strata: Map<
    number,
    {
      readonly layers?: ReadonlyMap<number, ColumnSkin>;
      readonly fill?: Run & GroundSkin & { readonly id: number };
    }
  >;
  readonly soilDepth: Uint16Array;
  readonly side: number;
  readonly pad: number;
  readonly solids: (readonly Run[])[];
  /** Selected support for roads, water and the ordinary column query. */
  readonly ground: Int16Array;
  readonly sky: Uint8Array;
  /** Layer of the top face, of the block face under it, and of the soil and rock further down. */
  readonly surface: Uint8Array;
  /** Authored surfaces can share texture layers. A facing replaces the buried layers. */
  readonly surfaceId: Uint8Array;
  readonly soilId: Uint8Array;
  readonly rockId: Uint8Array;
  readonly lip: Uint8Array;
  readonly soil: Uint8Array;
  readonly rock: Uint8Array;
  readonly media: (readonly MediumRun[] | undefined)[];
  readonly flags: Uint8Array;
  /** By column, decks included; free air between and under them stays. */
  readonly spans: Stack[];
  /**
   * The covered share of the column, from 0 to 255, and the height of what covers it: the
   * estimate that `errorTicks` comes from.
   */
  readonly cover: Uint8Array;
  readonly top: Int16Array;
  /** Of a bridge deck: its underside and the layers of its top and sides. */
  readonly base: Int16Array;
  readonly roof: Uint8Array;
  readonly wall: Uint8Array;
}

/** A lamp cell: `x` and `z` in blocks, `y` in ticks. */
export interface Light {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** A structure or prop as it stands: grid cell `c` lands on `floor(anchor + turn(c + 0.5 - pivot))`. */
export interface Placement {
  readonly cell?: PlacedObject['cell'];
  readonly support: RegionalSupport;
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

/** The light sample and occluders of one column beside a tile, carried only between jobs. */
export interface SkyColumn {
  readonly sky: number;
  readonly solids: readonly Run[];
  readonly spans: Stack;
}

// Only columns whose shape differs from the support projection need additional bytes.
export type PackedColumns = Omit<Columns, 'solids' | 'media'> & {
  readonly skyBorder?: ReadonlyMap<number, SkyColumn>;
  readonly profiles?: Int32Array;
  readonly wet: Int32Array;
  readonly owners: readonly Omit<MediumRun, 'low' | 'high' | 'surface'>[];
};

/** Everything a finest tile is built from: its padded columns and what stands in them. */
export interface LeafInput<C = Columns> {
  readonly plants?: readonly (readonly [string, number, number, number])[];
  readonly tx: number;
  readonly tz: number;
  readonly columns: C;
  /** Placements of this tile and of neighbours that reach into its padding, sorted by id. */
  readonly placements: readonly Placement[];
  /** Ids of this tile's own placements. */
  readonly owned: readonly string[];
  /** This tile's own; they go into its pack and no further. */
  readonly decorations: readonly Decoration[];
  /** A tile beyond the bounds, which carries its mesh only. */
  readonly bare?: boolean;
}

/** A built tile: what its parent reduces, and its mesh. */
export interface BuiltTile {
  readonly voxels?: ReturnType<ReturnType<typeof import('./voxelSection').voxelSection>['finish']>;
  readonly columns: PackedColumns;
  readonly lights: readonly Light[];
  readonly glb: Uint8Array;
  readonly triangles: number;
  readonly terrainLayers: readonly number[];
  readonly deckIndices: number;
  readonly closing: RegionalTileRecord['closing'];
  /** How far, in ticks, the tile may stand off the finest tiles under it. */
  readonly errorTicks: number;
  /** The data a finest tile carries beside its mesh, in file order. */
  readonly sidecars: readonly Sidecar[];
}

export interface Sidecar {
  readonly role: 'height' | 'nav' | 'sub' | 'spatial' | 'gi' | 'ray';
  readonly bytes: Uint8Array;
}

/** Terrain samples on both sides of a reduced tile edge, one column beyond its core. */
export interface WaterRim {
  readonly heights: Int32Array;
  readonly streamAxis: Int8Array;
}

/** What one worker builds: a finest tile from its input, or a parent from its four children. */
export type RegionalJob =
  | { readonly kind: 'leaf'; readonly input: LeafInput<PackedColumns> }
  | {
      readonly kind: 'parent';
      readonly level: number;
      readonly x: number;
      readonly z: number;
      readonly children: readonly ChildTile[];
      readonly rim: WaterRim;
    };

export type ChildTile = Pick<BuiltTile, 'columns' | 'lights' | 'errorTicks'>;
