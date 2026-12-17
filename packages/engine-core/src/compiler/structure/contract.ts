import type { interiorKinds } from '../../../../library/sdk/language/interior';
import type { AuditSuggestedFix } from '../../audit/contract';
import type { HooksDocument } from '../../hooks/contract';
import type { CompiledModel } from '../../model/compiled';
import type { ProjectDocument } from '../../model/document';
import type { RecordEntry } from '../../project/stdlib/records';
import type { BlockId, BlockState } from '../../project/structure/block';
import type { Vec2, Vec3 } from '../../model/identity';
import type { WorldSurface } from '../surface/surfaceLookup';
import type { TrimLibrary } from './trim/profile';
import type { TextureAsset } from '../../model/texture';
import type { RoomProgram } from '../../project/program/syntax/schemas';
import type {
  AcousticSpace,
  BlockRotation,
  CardinalFacing,
  IntVec2,
  IntVec3,
  StairStyle,
  StructureDensity,
  StructureSourceUnit,
} from '../../project/structure/contract';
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
} from '../../project/structure/interiorDef';
import type { ReadonlyInt32Array } from '../../readonlyBuffer';
import type { AuditQualityGrade, AuditSubmetricShape } from '@ashfox/internal-contracts';
import type { AssetProfile } from '../assets/contract';
import type { AuthoredCanopyLobe, TreeHierarchy } from './tree/hierarchy';

type StructureAuditPillarId = 'architecture' | 'facade' | 'interior' | 'craft';

export interface StructureAuditGate {
  readonly id: string;
  readonly passed: boolean;
  readonly message: string;
  readonly targets: readonly string[];
  readonly fix: string;
  readonly suggestedFix?: AuditSuggestedFix;
}

export interface StructureAuditPillar {
  readonly id: StructureAuditPillarId;
  readonly label: string;
  readonly score: number;
  readonly maxScore: number;
  readonly metrics: readonly AuditSubmetricShape[];
}

export interface StructureAuditDeduction {
  readonly metricId: string;
  readonly pillar: StructureAuditPillarId | 'gate';
  readonly lostPoints: number;
  readonly summary: string;
  readonly targets: readonly string[];
  readonly fix: string;
  readonly suggestedFix?: AuditSuggestedFix;
}

export interface StructureCustomPlacement {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly assetAlias: string;
  readonly fallbackState: string;
  readonly facing: CardinalFacing;
}

/** JSON-safe membership index keyed by the qualified custom asset alias. */
export type EmissiveAliases = Readonly<Record<string, true>>;

/** Qualifies a structure custom-model alias by its declaring unit path to prevent collisions. */
export const qualifyCustomAssetKey = (ownerPath: string, alias: string): string =>
  `${ownerPath}#${alias}`;

export interface StructureFloorMeta {
  readonly name: string;
  readonly y: number;
  readonly height: number;
  readonly jetty?: Readonly<Partial<Record<CardinalFacing, number>>>;
}

export interface StructureRoomMeta {
  readonly program?: RoomProgram;
  readonly name: string;
  readonly kind: string;
  readonly acousticSpace: AcousticSpace;
  readonly from: IntVec3;
  readonly to: IntVec3;
  readonly enclosed: boolean;
  readonly shape?: 'rect' | 'octagon';
}

export interface BayGlazingFootprint {
  readonly role: 'front' | 'side';
  readonly from: IntVec3;
  readonly to: IntVec3;
}

export interface StructureOpeningMeta {
  readonly kind: 'door' | 'window' | 'arch' | 'bay_window' | 'arcade';
  readonly room: string;
  readonly wall: CardinalFacing;
  readonly from: IntVec3;
  readonly to: IntVec3;
  readonly hinge?: 'left' | 'right';
  readonly stainedGlassColor?: string;
  readonly bayGlazingFootprint?: readonly BayGlazingFootprint[];
  readonly connectsRooms?: readonly [string, string];
}

export interface StructureSocketMeta {
  readonly id: string;
  readonly position: Vec3;
  readonly normal: CardinalFacing;
  readonly schema: string;
  readonly pool?: string;
  readonly target?: string;
  readonly subterranean?: boolean;
}

export interface StructureStairMeta {
  readonly id: string;
  readonly inRoom?: string;
  readonly style: 'straight' | 'l_turn' | 'u_turn' | 'spiral';
  readonly yFrom: number;
  readonly yTo: number;
  readonly facing: CardinalFacing;
  readonly exitFacing: CardinalFacing;
  readonly stepCells: readonly IntVec3[];
  readonly entryCells: readonly IntVec3[];
  readonly exitCells: readonly IntVec3[];
  readonly railCells?: readonly IntVec3[];
}

export interface StructureSemanticStats {
  readonly roomCount: number;
  readonly facadeCount: number;
  readonly stairCount: number;
  readonly weatheringCount: number;
  readonly rawSetCount: number;
}

export interface NbtSuspension {
  readonly light: number;
  readonly ceiling: number;
  readonly trussState?: number;
}

export interface StructureGrid {
  readonly trim: TrimLibrary;
  readonly nbtSuspensions?: readonly NbtSuspension[];
  readonly id: string;
  readonly dataVersion: number;
  readonly density: StructureDensity;
  readonly seed: number;
  readonly size: IntVec3;
  /** Signed ground-relative Y origin (`< 0` when structure includes subterranean basement floors). */
  readonly originY?: number;
  /** Audit profile selected by the structure audit record (`tree` skips building-only checks). */
  readonly auditProfile?: StructureAuditProfile;
  /** Distinct canonical block states; index 0 is always air. */
  readonly states: readonly GridState[];
  /** Dense XYZ-indexed voxel buffer (-1 = untouched outside air, 0 = carved air, >=1 = state index). */
  readonly voxels: ReadonlyInt32Array;
  /** Asset alias tag per voxel index when placed via an `asset` palette entry, else null. */
  readonly customTags: readonly (string | null)[];
  readonly customPlacements: readonly StructureCustomPlacement[];
  readonly floors: readonly StructureFloorMeta[];
  readonly rooms: readonly StructureRoomMeta[];
  readonly openings: readonly StructureOpeningMeta[];
  readonly sockets: readonly StructureSocketMeta[];
  readonly hasRoofTrim: boolean;
  readonly roofCount: number;
  readonly dormerCount: number;
  readonly chimneyCount: number;
  /** Highest full block of each chimney stack, at one cell of it. */
  readonly chimneyTops?: readonly IntVec3[];
  readonly semanticStats: StructureSemanticStats;
  readonly stairs?: readonly StructureStairMeta[];
  readonly intentionalBreaches?: readonly IntVec3[];
  readonly interiors?: readonly CompiledInteriorRoom[];
  /** Authored crown lobes recorded from `canopy` ops (empty/omitted for non-foliage structures). */
  readonly crownLobes?: readonly AuthoredCanopyLobe[];
  /** Deterministic subvoxel tapered tree hierarchy built from `limb` and `canopy` ops. */
  readonly treeHierarchy?: TreeHierarchy;
  /** Sparse linear voxel indices reserved as carved/protected air (honored by `.nbt` rasterization). */
  readonly protectedAirIndices?: readonly number[];
}

export interface DecodedStructureNbt {
  readonly dataVersion: number;
  readonly size: IntVec3;
  readonly palette: readonly {
    readonly Name: string;
    readonly Properties?: Readonly<Record<string, string>>;
  }[];
  readonly blocks: readonly { readonly pos: IntVec3; readonly state: number }[];
}

/** Per-cell sky visibility (0..255); block and interior light are runtime light descriptors. */
export interface StructureLightingField {
  readonly size: IntVec3;
  readonly sky: Uint8Array;
}

export interface AtlasRepeat {
  readonly localUvs: readonly number[];
  readonly start: number;
  readonly end: number;
  readonly rect: UvRemapRect;
}

export interface StructureBakedBatch {
  /** Half-open quad ranges retaining tile-local UVs separately for export subdivision. */
  readonly repeats?: readonly AtlasRepeat[];
  /** Per-vertex atlas UV rectangles, empty on untextured meshes. */
  readonly pomBounds: readonly number[];
  readonly layer: 'opaque' | 'cutout' | 'emissive' | 'translucent';
  readonly role?: 'shell' | 'interior';
  /** True when this batch emits intersecting crown-lobe leaf clusters (`world_leaf_block`). */
  readonly isFoliage?: boolean;
  readonly textureId: string;
  readonly positions: readonly number[];
  readonly normals: readonly number[];
  readonly uvs: readonly number[];
  /** Optional continuous wind-sway stream (`TEXCOORD_1`) for foliage clusters. */
  readonly uv1?: readonly number[];
  /**
   * Linear 0..1 RGB vertex colors (3 components per vertex): weather albedo tint x sky
   * visibility x voxel AO, multiplied onto the base texture in linear space. Never light.
   */
  readonly colors: readonly number[];
  readonly indices: readonly number[];
}

export interface StructurePropInstance {
  readonly assetKey: string;
  readonly translation: Vec3;
  readonly rotation: BlockRotation;
}

/** Outward direction, wall plane, row height and horizontal offset. */
export type GableCellKey = `${CardinalFacing}:${number}:${number}:${number}`;

export interface StructureBakedMesh {
  readonly batches: readonly StructureBakedBatch[];
  readonly textures: Readonly<Record<string, TextureAsset>>;
  readonly instances: readonly StructurePropInstance[];
  readonly rawFaceCount: number;
  readonly mergedQuadCount: number;
  readonly trimCount?: number;
  readonly articulatedGables?: readonly GableCellKey[];
}

export interface StructureLodLevels {
  readonly lod1: StructureBakedMesh;
  readonly lod2: StructureBakedMesh;
}

export interface PlayableZone {
  readonly id: string;
  readonly kind: string;
  readonly from: Vec3;
  readonly to: Vec3;
  readonly enclosed: boolean;
  readonly acousticSpace: AcousticSpace;
}

export interface PlayableLight {
  readonly id: string;
  readonly position: Vec3;
  readonly color: string;
  readonly intensity: number;
  readonly radius: number;
  readonly kind: import('../../../../library/sdk/language/interior').LightEmission;
}

export interface PlayableInteractable {
  readonly id: string;
  readonly kind: NonNullable<BlockDescriptor['interact']>;
  readonly position: Vec3;
  readonly facing: CardinalFacing;
  readonly hingePivot?: Vec3;
  readonly connectsZones?: readonly [string, string];
}

interface PlayableSubterraneanVolume {
  readonly id: string;
  readonly min: Vec3;
  readonly max: Vec3;
}

export interface PlayableStructureMeta {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly unitsPerBlock: 1;
  readonly bounds: { readonly min: Vec3; readonly max: Vec3 };
  readonly subterraneanVolumes?: readonly PlayableSubterraneanVolume[];
  readonly colliders: readonly PlayableCollider[];
  readonly zones: readonly PlayableZone[];
  readonly lights: readonly PlayableLight[];
  readonly interactables: readonly PlayableInteractable[];
  readonly sockets: readonly StructureSocketMeta[];
  readonly navigation: {
    readonly entryCells: readonly IntVec3[];
    readonly walkableCellCount: number;
    readonly floorLevels: readonly number[];
  };
  readonly interiors?: readonly PlayableInteriorMeta[];
}

export interface StructureAuditMetrics {
  readonly blockCount: number;
  readonly interiorCells: number;
  readonly walkableCells: number;
  readonly walkableReachRatio: number;
  readonly avgInteriorHeadroom: number;
  readonly skyLeakRate: number;
  readonly litInteriorRatio: number;
  readonly facadeReliefRatio: number;
  readonly openingRatio: number;
  readonly accessibleDoorways: number;
  readonly lightSources: number;
  readonly furnitureCount: number;
  readonly distinctMaterials: number;
  readonly shapeKinds: number;
  readonly prefabUses: number;
  readonly customAssetCount: number;
  readonly greedyCompressionRatio: number;
  readonly semanticRatio: number;
}

/** Non-default structure audit profiles; absent means the building `structure` profile. */
export type StructureAuditProfile = 'tree';

export interface StructureAuditReport {
  readonly schemaVersion: 1;
  readonly profile: 'structure' | StructureAuditProfile;
  readonly threshold: number;
  readonly passed: boolean;
  readonly score: number;
  readonly grade: AuditQualityGrade;
  readonly hardGates: readonly StructureAuditGate[];
  readonly pillars: readonly StructureAuditPillar[];
  readonly topDeductions: readonly StructureAuditDeduction[];
  readonly metrics: StructureAuditMetrics;
}

/** Audits compiled geometry, sky visibility and the emitted structure-frame light descriptors. */
export type StructureAuditEvaluator = (
  grid: StructureGrid,
  prefabUses: number,
  lighting: StructureLightingField,
  mesh: StructureBakedMesh,
  lights: readonly PlayableLight[],
) => StructureAuditReport;

export interface EvaluatedStructureResult {
  readonly unit: StructureSourceUnit;
  readonly grid: StructureGrid;
  readonly prefabUses: number;
}

export interface StructureProduct {
  readonly assetProfile: AssetProfile;
  readonly surfaces: readonly import('../surface/surfaces').WorldSurface[];
  readonly id: string;
  readonly grid: StructureGrid;
  readonly customModels: Readonly<Record<string, CompiledModel>>;
  readonly blocks: BlockCatalog;
  readonly gridHooks: HooksDocument | undefined;
  readonly lighting: StructureLightingField;
  readonly bakedMesh: StructureBakedMesh;
  readonly lodLevels?: StructureLodLevels;
  readonly playableMeta: PlayableStructureMeta;
  readonly hooks?: HooksDocument;
  readonly document: ProjectDocument;
  readonly audit: StructureAuditReport;
  readonly interiorAudits?: readonly InteriorAuditReport[];
}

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
  readonly material: NonNullable<import('../assets/contract').AssetProfile['contact']>;
}

export interface InteriorPropSpec {
  readonly profile?: import('../assets/contract').AssetProfile;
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
  readonly anchors?: readonly import('../../hooks/contract').CompiledAnchor[];
  readonly custom_mounts: readonly CustomPropMount[];
}

export interface UvRemapRect {
  readonly u0: number;
  readonly v0: number;
  readonly uSpan: number;
  readonly vSpan: number;
}

export interface DoorParts {
  readonly panel: string;
  readonly window: string;
  readonly handle: string;
  readonly trim: string | null;
}

export interface BlockPhysicsFlags {
  readonly passable: boolean;
  readonly climbable: boolean;
  readonly standable: boolean;
}

export type BlockRecord = RecordEntry<'block'>;
export type BlockCatalog = ReadonlyMap<BlockId, BlockRecord>;

export type BuildingTraits = {
  readonly activities?: readonly string[];
  readonly tags: readonly string[];
  readonly policy?: RecordEntry<'structure_audit'>['value'];
};

type SurfaceMaterial = NonNullable<WorldSurface['value']['contact']>;
type BlockDefinition = BlockRecord['value'];
export type BlockShapeKind = BlockDefinition['form'] | 'air';
export interface GridState extends BlockState {
  readonly descriptor: BlockDescriptor;
}
export type BlockRenderLayer = 'opaque' | 'cutout' | 'emissive';
type BlockZoneKind = 'exterior' | 'interior';
type BlockEmissiveKind = 'soul' | 'lantern' | 'hearth' | 'furnace' | 'torch';
export type BlockInteractKind =
  Exclude<BlockDefinition['interact'], 'sleep' | 'repair' | undefined> | 'bed' | 'anvil' | null;

export interface BlockDescriptor extends BlockPhysicsFlags {
  readonly boxes: BlockDefinition['boxes'];
  readonly overlay: boolean;
  readonly clinging: boolean;
  readonly masonry: boolean;
  readonly plank: boolean;
  readonly plaster: boolean;
  readonly chimney: boolean;
  readonly lightWall: boolean;
  readonly wallGroup: string | null;
  readonly bark: boolean;
  readonly deadwood: boolean;
  readonly foliage: boolean;
  readonly hanging: boolean;
  readonly keys: readonly string[];
  readonly shape: BlockShapeKind;
  readonly layer: BlockRenderLayer;
  readonly zone: BlockZoneKind;
  readonly solidOpaque: boolean;
  readonly doorParts: DoorParts | null;
  readonly doorOpen: boolean | null;
  readonly furniture: boolean;
  readonly light: boolean;
  readonly emissive: BlockEmissiveKind | null;
  readonly material: SurfaceMaterial;
  readonly interact: BlockInteractKind;
  readonly framing: boolean;
  readonly glazed: boolean;
  readonly pillar: boolean;
  readonly top: string;
  readonly bottom: string;
  readonly side: string;
  readonly front: string;
  readonly paneGlow: string;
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
