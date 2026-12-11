import { assertClosedKeys } from '@ashfox/internal-contracts';
import type { Vec2, Vec3 } from '../../../model/identity';
import type {
  AcousticSpace,
  CardinalFacing,
  IntVec2,
  IntVec3,
  StairStyle,
} from '../../../project/structure/contract';
import {
  STYLE_DNA_ARCHES,
  STYLE_DNA_MOODS,
  type BaseboardStyle,
  type CeilingStyle,
  type FloorPatternStyle,
  type InteriorArchKind,
  type InteriorMoodKind,
  type MoldingStyle,
  type MountSurface,
  type WainscotStyle,
} from '../../../project/structure/interiorDef';

import type { InteriorVolumeSpec } from './volumeTypes';

export {
  PARTITION_FRAME,
  type AlcoveKind,
  type AlcoveVolumeSpec,
  type FramedInteriorRoomOp,
  type FramedInteriorVolume,
  type FramedPartitionVolume,
  type FramedPlatformVolume,
  type InteriorVolumeSpec,
  type MezzanineVolumeSpec,
  type OpenTrussVolumeSpec,
  type PartitionStyle,
  type PartitionVolumeSpec,
  type PlatformVolumeSpec,
  type RailingStyle,
  type TrussStyle,
  type VolumeAnchor,
} from './volumeTypes';

export {
  STYLE_DNA_ARCHES,
  STYLE_DNA_MOODS,
  type BaseboardStyle,
  type CeilingStyle,
  type FloorPatternStyle,
  type MoldingStyle,
  type MountSurface,
  type WainscotStyle,
};

export const SUBVOXEL_UNITS_PER_BLOCK = 16 as const;
export const VANILLA_NBT_DATA_VERSION = 3955 as const;
export const MIN_VANILLA_HEADROOM_BLOCKS = 2 as const;

export type StyleDnaArch = InteriorArchKind;
export type StyleDnaMood = InteriorMoodKind;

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
  readonly trim_tile?: string;
  readonly accent_color?: string;
  readonly strip_light_color?: string;
}

export type ConcretePropKind =
  | 'table'
  | 'l_counter'
  | 'sofa'
  | 'shelving'
  | 'terminal'
  | 'console_terminal'
  | 'dining_set'
  | 'low_table'
  | 'cushion'
  | 'chair'
  | 'swivel_chair'
  | 'stool'
  | 'bed'
  | 'nightstand'
  | 'wardrobe'
  | 'fireplace'
  | 'barrel_rack'
  | 'display_case'
  | 'cabinet'
  | 'holo_screen'
  | 'counter'
  | 'wall_shelf'
  | 'rug'
  | 'pendant'
  | 'chandelier'
  | 'custom_prop'
  | 'cooking_stove'
  | 'pot_rack'
  | 'washstand'
  | 'loom'
  | 'woodpile'
  | 'grain_sacks'
  | 'linen_basket'
  | 'spice_shelf'
  | 'tool_rack'
  | 'quench_trough'
  | 'anvil'
  | 'bench';

export type InteriorPropKind =
  ConcretePropKind | 'hearth_lounge' | 'study_nook' | 'tavern_bar' | 'bedroom_suite';

export interface InteriorPropSpec {
  readonly id: string;
  readonly kind: InteriorPropKind;
  readonly zone_id?: string;
  readonly group_id?: string;
  readonly at: Vec3;
  readonly size?: IntVec2;
  readonly facing: CardinalFacing;
  readonly facing_explicit?: boolean;
  readonly style_override?: StyleDnaArch;
  readonly seat_count?: number;
  readonly auto_join?: boolean;
  readonly rotation_deg?: number;
  readonly organic_jitter?: number;
  readonly mount_on?: MountSurface;
  readonly drop_b?: number;
  readonly asset_alias?: string;
}

export type InteriorStoryKind =
  | 'tavern_meal'
  | 'tea_ceremony'
  | 'scholar_study'
  | 'modern_workspace'
  | 'scifi_diagnostics'
  | 'hearth_prep'
  | 'alchemy_brew';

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

export type InteriorDraperyKind =
  'curtains' | 'noren' | 'trailing_vine' | 'tapestry' | 'banner' | 'chains' | 'cables' | 'pipes';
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

export interface InteriorOpeningSpan {
  readonly id: string;
  readonly kind: 'door' | 'window' | 'arch' | 'bay_window' | 'arcade';
  readonly wall: CardinalFacing;
  readonly from: IntVec3;
  readonly to: IntVec3;
  readonly hinge?: 'left' | 'right';
  readonly stained_glass_color?: string;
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

export interface SubVoxelBoxIR {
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
    }>
  | Readonly<{
      kind: 'station';
      id: string;
      position: Vec3;
      facing: CardinalFacing;
      station_kind: InteriorPropKind | InteriorStoryKind;
    }>
  | Readonly<{
      kind: 'audio_emitter';
      id: string;
      cue_kind: InteriorAudioCueKind;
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

import type { InteriorRoomPalette } from './auditTypes';
export {
  type InteriorAuditGate,
  type InteriorAuditMetrics,
  type InteriorAuditReport,
  type InteriorRoomPalette,
} from './auditTypes';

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

export const DEFAULT_ORGANIC_BY_ARCH: Readonly<Record<StyleDnaArch, number>> = {
  rustic: 0.75,
  japanese: 0.1,
  modern: 0.15,
  scifi: 0.2,
  gothic: 0.45,
  desert: 0.35,
  industrial: 0.4,
  nordic: 0.25,
};

export const DEFAULT_MOOD_BY_ARCH: Readonly<Record<StyleDnaArch, StyleDnaMood>> = {
  rustic: 'warm_hearth',
  japanese: 'zen_daylight',
  modern: 'minimal_bright',
  scifi: 'cyber_neon',
  gothic: 'arcane_dusk',
  desert: 'sunbaked_ochre',
  industrial: 'warm_hearth',
  nordic: 'minimal_bright',
};

const failContract = (pointer: string, expected: string, actual: unknown): never => {
  throw new InteriorContractError({
    pointer,
    expected,
    actual: String(actual),
  });
};

const isClosedEnum = <T extends string>(value: unknown, allowed: readonly T[]): value is T =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value);

const assertClosedStyleKeys = (
  record: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
  pointer: string,
): void =>
  assertClosedKeys(record, allowed, (key) =>
    failContract(`${pointer}.${key}`, `one of [${allowed.join(', ')}]`, key),
  );

const readEnumField = <T extends string>(
  value: unknown,
  allowed: readonly T[],
  pointer: string,
): T => (isClosedEnum(value, allowed) ? value : failContract(pointer, allowed.join(' | '), value));

export const parseClosedStyleDna = (input: unknown, pointer = 'style_dna'): StyleDna => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return failContract(pointer, 'object', input);
  }
  const rec = input as Record<string, unknown>;
  assertClosedStyleKeys(rec, ['arch', 'furn', 'mood', 'organic'], pointer);
  const arch = readEnumField(rec.arch, STYLE_DNA_ARCHES, `${pointer}.arch`);
  const furn = readEnumField(rec.furn ?? arch, STYLE_DNA_ARCHES, `${pointer}.furn`);
  const mood = readEnumField(
    rec.mood ?? DEFAULT_MOOD_BY_ARCH[arch],
    STYLE_DNA_MOODS,
    `${pointer}.mood`,
  );
  const organic = rec.organic ?? DEFAULT_ORGANIC_BY_ARCH[arch];
  if (typeof organic !== 'number' || !Number.isFinite(organic) || organic < 0 || organic > 1) {
    return failContract(`${pointer}.organic`, 'number in [0, 1]', organic);
  }
  return { arch, furn, mood, organic };
};
