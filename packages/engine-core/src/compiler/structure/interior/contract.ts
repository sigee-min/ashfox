import type { interiorKinds } from '../../../../../library/sdk/language/interior';
import type { AuditQualityGrade, AuditSubmetricShape } from '@ashfox/internal-contracts';
import type { Vec2, Vec3 } from '../../../model/identity';
import type { RoomProgram } from '../../../project/program/syntax/schemas';
import type {
  AcousticSpace,
  CardinalFacing,
  IntVec2,
  IntVec3,
  StairStyle,
} from '../../../project/structure/contract';
import {
  CEILING_FINISHES,
  type BaseboardStyle,
  type CeilingFinish,
  type CeilingStyle,
  type FloorPatternStyle,
  type InteriorAnchor,
  type InteriorPropAst,
  type InteriorRoomOp,
  type InteriorSubItemAst,
  type InteriorVolumeAst,
  type MoldingStyle,
  type MountSurface,
  type WainscotStyle,
} from '../../../project/structure/interiorDef';

export type VolumeAnchor =
  'north' | 'south' | 'east' | 'west' | 'nw' | 'ne' | 'sw' | 'se' | 'center';

export type RailingStyle = (typeof interiorKinds.railing)[number];

export type TrussStyle = (typeof interiorKinds.truss)[number];

export type AlcoveKind = (typeof interiorKinds.alcove)[number];

export type PartitionStyle = (typeof interiorKinds.partition)[number];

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

export {
  CEILING_FINISHES,
  type BaseboardStyle,
  type CeilingFinish,
  type CeilingStyle,
  type FloorPatternStyle,
  type MoldingStyle,
  type MountSurface,
  type WainscotStyle,
};

export const STATION_HOOK = 'station';

export const SUBVOXEL_UNITS_PER_BLOCK = 16 as const;

export const VANILLA_NBT_DATA_VERSION = 3955 as const;

export const MIN_VANILLA_HEADROOM_BLOCKS = 2 as const;

export type StyleDnaArch = string;

export type StyleDnaMood = string;

export interface StyleDna {
  readonly arch: StyleDnaArch;
  readonly furn: StyleDnaArch;
  readonly mood: StyleDnaMood;
  readonly organic: number;
}

/** 5-layer interior shell spec: floor_pattern, baseboard, wainscot, molding, ceiling. */
export interface InteriorArchitectureSpec {
  readonly floor_pattern: FloorPatternStyle;
  readonly baseboard: BaseboardStyle;
  readonly wainscot: WainscotStyle;
  readonly molding?: MoldingStyle;
  readonly ceiling: CeilingStyle;
  readonly ceiling_finish?: CeilingFinish;
  readonly trim_tile?: string;
  readonly accent_color?: string;
  readonly strip_light_color?: string;
}

export interface PlayableCollider {
  readonly from: Vec3;
  readonly to: Vec3;
  readonly material: NonNullable<import('../../assets/contract').AssetProfile['contact']>;
}

export interface InteriorPropSpec {
  readonly profile?: import('../../assets/contract').AssetProfile;
  readonly material?: PlayableCollider['material'];
  readonly id: string;

  readonly zone_id?: string;
  readonly group_id?: string;
  /** Vertical contact with the anchor of a rigid arrangement. */
  readonly group_support?: true;
  readonly at: Vec3;
  readonly size?: IntVec2;
  readonly facing: CardinalFacing;
  readonly facing_explicit?: boolean;
  readonly at_explicit?: boolean;
  readonly rotation_deg?: number;

  readonly mount_on?: MountSurface;
  readonly asset_alias?: string;
  readonly model?: string;
  readonly scatter?: InteriorPropAst['scatter'];
  readonly query?: InteriorPropAst['query'];
  readonly arrangement?: string;
  readonly against?: 'wall';
}

/** A prop awaiting room-wide identity validation, with its originating directive. */
export interface LoweredInteriorProp extends InteriorPropSpec {
  readonly origin: Pick<InteriorPropAst, 'id' | 'source'>;
}

export interface FramedWallLineAnchor {
  readonly anchor: InteriorAnchor;
  readonly items: readonly (
    | Exclude<InteriorSubItemAst, { item: 'prop' }>
    | { readonly item: 'prop'; readonly spec: LoweredInteriorProp }
  )[];
}

export type FramedInteriorRoomOp = Omit<InteriorRoomOp, 'op' | 'volumes' | 'groups' | 'dna'> & {
  readonly dna: StyleDna;
  readonly volumes: readonly FramedInteriorVolume[];
  readonly groups: readonly FramedWallLineAnchor[];
};

export type InteriorStoryKind = (typeof interiorKinds.story)[number];

type StoryFacingSource = 'authored' | 'inherited';

export interface InteriorStorySpec {
  readonly id: string;
  readonly kind: InteriorStoryKind;
  readonly on_target: string;
  readonly surface_y_16: number;
  readonly center_xz_16: Vec2;
  readonly facing: CardinalFacing;
  readonly facing_source: StoryFacingSource;
  readonly seed?: number;
}

export type InteriorDraperyKind = (typeof interiorKinds.drapery)[number];

export type InteriorDraperyTarget = 'windows' | 'doors' | 'ceiling_span' | 'wall' | 'shelf';

export interface InteriorDraperySpec {
  readonly id: string;
  readonly kind: InteriorDraperyKind;
  readonly on_target: InteriorDraperyTarget;
  readonly from_16: Vec3;
  readonly to_16: Vec3;
  readonly facing?: CardinalFacing;
  readonly sag_16: number;
  readonly pleats?: number;
  readonly tieback?: boolean;
  readonly split_panels?: number;
  readonly color?: string;
  readonly tile_id?: string;
}

export type OpeningGlazingBox = Pick<SubVoxelBoxIR, 'from_16' | 'to_16'> & {
  readonly role: 'front' | 'side';
};

export interface InteriorOpeningSpan {
  readonly id: string;
  readonly kind: 'door' | 'window' | 'arch' | 'bay_window' | 'arcade';
  readonly wall: CardinalFacing;
  readonly from: IntVec3;
  readonly to: IntVec3;
  readonly hinge?: 'left' | 'right';
  readonly stained_glass_color?: string;
  readonly glazing?: readonly OpeningGlazingBox[];
}

export interface InteriorStairSpan {
  readonly id: string;
  readonly style: StairStyle;
  readonly y_from: number;
  readonly y_to: number;
  readonly facing: CardinalFacing;
  readonly exit_facing: CardinalFacing;
  readonly step_cells: readonly IntVec3[];
  readonly entry_cells: readonly IntVec3[];
  readonly exit_cells: readonly IntVec3[];
  readonly rail_cells?: readonly IntVec3[];
}

export interface InteriorRoomInput {
  readonly program?: RoomProgram;
  readonly room_id: string;
  readonly kind: string;
  readonly style_dna: StyleDna;
  readonly architecture: InteriorArchitectureSpec;
  readonly room_palette?: InteriorRoomPalette;
  readonly bounds_from: IntVec3;
  readonly bounds_to: IntVec3;
  readonly openings: readonly InteriorOpeningSpan[];
  readonly volumes: readonly InteriorVolumeSpec[];
  readonly stairs?: readonly InteriorStairSpan[];
  readonly props?: readonly InteriorPropSpec[];
  readonly stories?: readonly InteriorStorySpec[];
  readonly draperies?: readonly InteriorDraperySpec[];
  readonly seed: number;
}

export type InteriorRenderLayer = 'opaque' | 'cutout' | 'emissive' | 'translucent';

export type ClearanceBox = Pick<
  SubVoxelBoxIR,
  'collides' | 'fixture' | 'from_16' | 'to_16' | 'rotation_y_deg' | 'pivot_16'
> &
  Partial<Pick<SubVoxelBoxIR, 'layer'>>;

export interface SubVoxelBoxIR {
  readonly collides: boolean;
  readonly contactShade: boolean;
  readonly lightSource: boolean;
  readonly fixture?:
    | 'deck'
    | 'platform'
    | 'edge'
    | 'grate'
    | 'rail'
    | 'truss'
    | 'pillar'
    | 'divider'
    | 'door'
    | 'recess'
    | 'inset'
    | 'trim'
    | 'overhead'
    | 'mounted'
    | 'curtain'
    | 'fabric'
    | 'pane'
    | 'detail'
    | 'story';
  readonly clutter?: { readonly surface: string; readonly item: string };
  readonly id: string;
  readonly from_16: Vec3;
  readonly to_16: Vec3;
  readonly tile_id: string;
  readonly layer: InteriorRenderLayer;
  readonly color_tint?: string;
  readonly rotation_y_deg?: number;
  readonly pivot_16?: Vec3;
  readonly skip_mask?: number;
  readonly contact_ao?: number;
  readonly semantic_tag?: string;
  readonly zone_id?: string;
}

export interface InteriorSubVoxelIR {
  readonly room_id: string;
  readonly units_per_block: typeof SUBVOXEL_UNITS_PER_BLOCK;
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly clear_path_cells: readonly IntVec3[];
  readonly corbel_blocked_cells: readonly IntVec3[];
}

export interface VanillaNbtBlockCell {
  readonly pos: IntVec3;
  readonly state: string;
}

interface VanillaNbtClearanceReport {
  readonly min_headroom_b: number;
  readonly blocked_opening_count: number;
  readonly passed: boolean;
}

export interface VanillaNbtLoweringIR {
  readonly data_version: typeof VANILLA_NBT_DATA_VERSION;
  readonly size: IntVec3;
  readonly palette: readonly string[];
  readonly blocks: readonly VanillaNbtBlockCell[];
  readonly clearance: VanillaNbtClearanceReport;
}

export interface InteriorSunShaftConfig {
  readonly sun_dir: Vec3;
  readonly mood: StyleDnaMood;
  readonly intensity: number;
  readonly shaft_length_b: number;
}

export interface InteriorSunShaftQuad {
  readonly id: string;
  readonly opening_id: string;
  readonly corners: readonly [Vec3, Vec3, Vec3, Vec3];
  readonly alpha_top: number;
  readonly alpha_bottom: number;
  readonly floor_patch_center: Vec3;
}

export type InteriorAudioCueKind =
  'fire_loop' | 'tech_hum' | 'clock_tick' | 'water_drip' | 'chime' | 'hearth_crackle';

export type PlayableInteriorHook =
  | Readonly<{
      kind: 'sit';
      id: string;
      position: Vec3;
      facing: CardinalFacing;
      seat_height_16: number;
      prop_id: string;
    }>
  | Readonly<{
      kind: 'hinge' | 'slide';
      id: string;
      position: Vec3;
      facing: CardinalFacing;
      pivot: Vec3;
      travel: number;
      target_id: string;
    }>
  | Readonly<{
      kind: 'toggle_light';
      id: string;
      position: Vec3;
      color: string;
      default_on: boolean;
      light_id: string;
      emission?: {
        readonly kind?: (typeof interiorKinds.emission)[number];
        readonly intensity?: number;
        readonly radius?: number;
      };
    }>
  | Readonly<{
      kind: typeof STATION_HOOK;
      id: string;
      position: Vec3;
      facing: CardinalFacing;
      station_kind: string;
    }>
  | Readonly<{
      kind: 'audio_emitter';
      id: string;
      cue_kind: string;
      sound_id: string;
      position: Vec3;
      radius: number;
      gain_db: number;
    }>;

export interface PlayableInteriorMeta {
  readonly schema_version: 1;
  readonly room_id: string;
  readonly acoustic_space: AcousticSpace;
  readonly hooks: readonly PlayableInteriorHook[];
  readonly clear_path_cells: readonly IntVec3[];
  readonly walkable_ratio: number;
}

export interface InteriorRoomPalette {
  readonly floor?: string;
  readonly wall?: string;
  readonly trim?: string;
  readonly ceiling?: string;
  readonly plinth?: string;
}

export interface InteriorAuditMetrics {
  readonly volume_feature_count: number;
  readonly shell_layer_count: number;
  readonly light_fixture_count: number;
  readonly sunlit_opening_count: number;
  readonly organic_calibration_delta: number;
  readonly clear_path_ratio: number;
  readonly min_headroom_b: number;
  readonly comfortable_headroom_ratio: number;
  readonly floating_block_count: number;
  readonly blocked_opening_count: number;
  readonly playable_hook_count: number;
  readonly activity_completeness_ratio?: number;
  readonly clutter_match_ratio?: number;
  readonly finish_appropriate?: boolean;
}

export interface InteriorAuditGate {
  readonly id: string;
  readonly passed: boolean;
  readonly message: string;
  readonly fix: string;
  readonly targets?: readonly string[];
}

export interface InteriorAuditReport {
  readonly schema_version: 1;
  readonly passed: boolean;
  readonly score: number;
  readonly grade: AuditQualityGrade;
  readonly hard_gates: readonly InteriorAuditGate[];
  readonly submetrics: readonly AuditSubmetricShape[];
  readonly metrics: InteriorAuditMetrics;
}

export interface TranslucentWindowPane {
  readonly id: string;
  readonly opening_id: string;
  readonly role?: 'front' | 'side';
  readonly double_sided: true;
  readonly alpha: number;
  readonly color: string;
  readonly box: SubVoxelBoxIR;
}

export interface JoinEdges {
  readonly left: boolean;
  readonly right: boolean;
  readonly front: boolean;
  readonly back: boolean;
}

export interface CustomPropMount {
  readonly joins?: JoinEdges;
  readonly colliders: readonly PlayableCollider[];
  readonly id: string;
  readonly asset_alias: string;
  readonly at_16: Vec3;
  readonly mount_on: MountSurface;
  readonly facing: CardinalFacing;
  readonly rotation_y_deg: number;
  readonly zone_id?: string;
}

export interface CompiledInteriorRoom {
  readonly room_id: string;
  readonly input: InteriorRoomInput;
  readonly ir: InteriorSubVoxelIR;
  /** Resolved contact AO strength (style mood default or `lighting { contact_ao_strength }`). */
  readonly contact_ao_strength: number;
  readonly sun_shafts: readonly InteriorSunShaftQuad[];
  readonly window_panes: readonly TranslucentWindowPane[];
  readonly nbt_lowering: VanillaNbtLoweringIR;
  readonly playable_meta: PlayableInteriorMeta;
  readonly audit: InteriorAuditReport;
  readonly anchors?: readonly import('../../../hooks/contract').CompiledAnchor[];
  readonly custom_mounts: readonly CustomPropMount[];
}

export class InteriorContractError extends Error {
  constructor(
    readonly detail: Readonly<{
      pointer: string;
      expected: string;
      actual: string;
    }>,
  ) {
    super(`${detail.pointer}: expected ${detail.expected}; got ${detail.actual}`);
    this.name = 'InteriorContractError';
  }
}
