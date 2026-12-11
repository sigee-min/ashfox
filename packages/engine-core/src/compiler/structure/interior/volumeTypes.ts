import type { CardinalFacing, IntVec2 } from '../../../project/structure/contract';
import type {
  FloorPatternStyle,
  InteriorAnchor,
  InteriorGroupAst,
  InteriorRoomOp,
  InteriorSubItemAst,
  InteriorVolumeAst,
} from '../../../project/structure/interiorDef';
import type { InteriorPropSpec, StyleDna } from './contract';

export type VolumeAnchor =
  'north' | 'south' | 'east' | 'west' | 'nw' | 'ne' | 'sw' | 'se' | 'center';
export type RailingStyle = 'none' | 'timber' | 'iron' | 'glass' | 'shoji' | 'cable';
export type TrussStyle = 'a_frame' | 'king_post' | 'steel_web';
export type AlcoveKind =
  'fireplace' | 'altar' | 'display' | 'bunk' | 'cryo_pod' | 'shrine' | 'tokonoma';
export type PartitionStyle =
  'colonnade' | 'sliding_shoji' | 'fusuma' | 'glass_wall' | 'booth' | 'screen';

type PlatformEdgePlan = Readonly<{ step: CardinalFacing; rail: CardinalFacing }>;
export const PARTITION_FRAME = Symbol('partition-frame');

/** Compiler-only volume ASTs resolved in the placement frame. */
export type FramedPlatformVolume = Omit<
  Extract<InteriorVolumeAst, { kind: 'platform' | 'sunken' }>,
  'step_facing'
> & { readonly edge_plan: PlatformEdgePlan };
export type FramedPartitionVolume = PartitionVolumeSpec & { readonly [PARTITION_FRAME]: true };
export type FramedInteriorVolume =
  | FramedPlatformVolume
  | FramedPartitionVolume
  | Exclude<InteriorVolumeAst, { kind: 'platform' | 'sunken' | 'partition' }>;
export interface FramedWallLineAnchor {
  readonly anchor: InteriorAnchor;
  readonly items: readonly (
    | Exclude<InteriorSubItemAst, { item: 'prop' }>
    | { readonly item: 'prop'; readonly spec: InteriorPropSpec }
  )[];
}
export interface FramedWallLineGroup {
  readonly id: string;
  readonly kind: 'wall_line';
  readonly anchors: readonly FramedWallLineAnchor[];
}
export type FramedFocalGroup = Omit<InteriorGroupAst, 'kind'> & {
  readonly kind: Exclude<InteriorGroupAst['kind'], 'wall_line'>;
};
export type FramedInteriorGroup = FramedWallLineGroup | FramedFocalGroup;
export type FramedInteriorRoomOp = Omit<InteriorRoomOp, 'op' | 'volumes' | 'groups' | 'dna'> & {
  readonly dna: StyleDna;
  readonly volumes: readonly FramedInteriorVolume[];
  readonly groups: readonly FramedInteriorGroup[];
};

export interface PlatformVolumeSpec {
  readonly kind: 'platform' | 'sunken';
  readonly id: string;
  readonly on?: VolumeAnchor;
  readonly from?: IntVec2;
  readonly size: IntVec2;
  /** Signed height offset in 1/16 sub-voxels: +4..+8 for platform, -4..-8 for sunken. */
  readonly height_16: number;
  readonly edge_plan: PlatformEdgePlan;
  readonly floor_pattern?: FloorPatternStyle;
  readonly trim_tile?: string;
  readonly railing?: RailingStyle;
}

export interface MezzanineVolumeSpec {
  readonly kind: 'mezzanine';
  readonly id: string;
  readonly on: CardinalFacing;
  readonly depth: number;
  readonly y_offset_b?: number;
  readonly railing: RailingStyle;
  readonly stair_at?: IntVec2;
  readonly support_pillars?: boolean;
}

export interface OpenTrussVolumeSpec {
  readonly kind: 'open_truss';
  readonly id: string;
  readonly style: TrussStyle;
  readonly axis: 'x' | 'z';
  readonly bay_spacing_b?: number;
  readonly ridge_height_16?: number;
  readonly chord_thickness_16?: number;
}

export interface AlcoveVolumeSpec {
  readonly kind: 'alcove';
  readonly id: string;
  readonly alcove_kind: AlcoveKind;
  readonly wall: CardinalFacing;
  readonly at_u: number;
  readonly width_b: number;
  readonly height_b: number;
  readonly depth_16?: number;
  readonly y_offset_16?: number;
}

export interface PartitionVolumeSpec {
  readonly kind: 'partition';
  readonly id: string;
  readonly style: PartitionStyle;
  readonly axis: 'x' | 'z';
  readonly at_pos: number;
  readonly span_from: number;
  readonly span_to: number;
  readonly doorway_at: number;
  readonly doorway_width: number;
  readonly open_ratio?: number;
}

export type InteriorVolumeSpec =
  | PlatformVolumeSpec
  | MezzanineVolumeSpec
  | OpenTrussVolumeSpec
  | AlcoveVolumeSpec
  | PartitionVolumeSpec;
