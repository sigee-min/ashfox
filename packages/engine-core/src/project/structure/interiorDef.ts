import type { interiorKinds } from '../../../../library/sdk/language/interior';
import type { SourceSpan } from '../source/contract';

import type { CardinalFacing } from './facings';
type IntVec2 = readonly [number, number];

export const STYLE_DNA_ARCHES = [
  'rustic',
  'japanese',
  'modern',
  'scifi',
  'gothic',
  'desert',
  'industrial',
  'nordic',
] as const;
export type InteriorArchKind = (typeof STYLE_DNA_ARCHES)[number];

export const STYLE_DNA_MOODS = [
  'warm_hearth',
  'zen_daylight',
  'minimal_bright',
  'cyber_neon',
  'arcane_dusk',
  'sunbaked_ochre',
] as const;
export type InteriorMoodKind = (typeof STYLE_DNA_MOODS)[number];

export const BASEBOARD_STYLES = ['none', 'trim', 'stone_plinth', 'led_strip'] as const;
export type BaseboardStyle = (typeof BASEBOARD_STYLES)[number];

export const WAINSCOT_STYLES = [
  'none',
  'paneled',
  'shoji_lattice',
  'tech_ribbed',
  'stone_dado',
  'brick_dado',
] as const;
export type WainscotStyle = (typeof WAINSCOT_STYLES)[number];

export const CEILING_STYLES = [
  'flat',
  'beamed',
  'coffered',
  'vault',
  'slatted',
  'open_truss',
] as const;
export type CeilingStyle = (typeof CEILING_STYLES)[number];

export const CEILING_FINISHES = ['full', 'exposed'] as const;
export type CeilingFinish = (typeof CEILING_FINISHES)[number];

export const FLOOR_PATTERN_STYLES = [
  'plank',
  'tatami',
  'grate',
  'tile',
  'stone_slab',
  'herringbone',
  'flagstone',
  'packed_earth',
] as const;
export type FloorPatternStyle = (typeof FLOOR_PATTERN_STYLES)[number];

export const MOLDING_STYLES = [
  'none',
  'timber_cornice',
  'stone_cornice',
  'strip_light',
  'neon_channel',
] as const;
export type MoldingStyle = (typeof MOLDING_STYLES)[number];

export const MOUNT_SURFACES = ['floor', 'wall', 'ceiling', 'counter_top', 'alcove'] as const;
export type MountSurface = (typeof MOUNT_SURFACES)[number];

export type InteriorAnchor = CardinalFacing | 'nw' | 'ne' | 'sw' | 'se' | 'center';

export interface InteriorDnaAst {
  readonly arch: InteriorArchKind;
  readonly furn?: InteriorArchKind;
  readonly mood?: InteriorMoodKind;
  readonly organic?: number;
}

export interface InteriorArchAst {
  readonly floor_pattern?: FloorPatternStyle;
  readonly baseboard?: BaseboardStyle;
  readonly wainscot?: WainscotStyle;
  readonly molding?: MoldingStyle;
  readonly ceiling?: CeilingStyle;
  readonly ceiling_finish?: CeilingFinish;
  readonly trim_tile?: string;
  readonly accent_color?: string;
  readonly strip_light_color?: string;
}

export type InteriorVolumeAst =
  | Readonly<{
      kind: 'platform' | 'sunken';
      id: string;
      on?: InteriorAnchor;
      from?: IntVec2;
      size?: IntVec2;
      height_16: number;
      step_facing?: CardinalFacing;
      floor_pattern?: FloorPatternStyle;
      trim_tile?: string;
      railing?: (typeof interiorKinds.railing)[number];
      nested: readonly InteriorSubItemAst[];
    }>
  | Readonly<{
      kind: 'mezzanine';
      id: string;
      on: CardinalFacing;
      depth: number;
      y_offset_b?: number;
      railing: (typeof interiorKinds.railing)[number];
      stair_at?: IntVec2;
      support_pillars?: boolean;
      nested: readonly InteriorSubItemAst[];
    }>
  | Readonly<{
      kind: 'open_truss';
      id: string;
      style: (typeof interiorKinds.truss)[number];
      axis: 'x' | 'z';
      bay_spacing_b?: number;
      ridge_height_16?: number;
      chord_thickness_16?: number;
    }>
  | Readonly<{
      kind: 'alcove';
      id: string;
      alcove_kind: (typeof interiorKinds.alcove)[number];
      wall?: CardinalFacing;
      at_u?: number;
      width_b?: number;
      height_b?: number;
      depth_16?: number;
      y_offset_16?: number;
    }>
  | Readonly<{
      kind: 'partition';
      id: string;
      style: (typeof interiorKinds.partition)[number];
      axis: 'x' | 'z';
      at_pos: number;
      span_from?: number;
      span_to?: number;
      doorway_at?: number;
      doorway_width?: number;
      open_ratio?: number;
    }>;

export interface InteriorPropAst {
  readonly id: string;
  readonly kind: string;
  readonly source?: { readonly file: string; readonly span: SourceSpan };
  readonly at?: readonly [number, number, number];
  /** False when placement framing supplies a generated coordinate. */
  readonly at_explicit?: boolean;
  readonly size?: IntVec2;
  readonly length?: number;
  readonly facing?: CardinalFacing;
  readonly facing_explicit?: boolean;
  readonly style_override?: InteriorArchKind;
  readonly seat_count?: number;
  readonly auto_join?: boolean;
  readonly rotation_deg?: number;
  readonly organic_jitter?: number;
  readonly mount_on?: MountSurface;
  readonly asset_alias?: string;
  readonly model?: string;
  readonly arrangement?: string;
  readonly against?: 'wall';
  readonly scatter?: { readonly on: string; readonly count: number };
  readonly query?: import('../program/syntax/tagQuery').TagQuery;
  readonly drop?: number;
  readonly on?: InteriorAnchor;
}

export interface InteriorDraperyAst {
  readonly id: string;
  readonly kind: (typeof interiorKinds.drapery)[number];
  readonly on_target: string;
  readonly from_16?: readonly [number, number, number];
  readonly to_16?: readonly [number, number, number];
  readonly facing?: CardinalFacing;
  readonly sag_16?: number;
  readonly pleats?: number;
  readonly tieback?: boolean;
  readonly split_panels?: number;
  readonly color?: string;
  readonly tile_id?: string;
}

export interface InteriorStoryAst {
  readonly id: string;
  readonly kind: (typeof interiorKinds.story)[number];
  readonly on_target?: string;
  readonly facing?: CardinalFacing;
  readonly seed?: number;
}

export interface InteriorLightingAst {
  readonly contact_ao_strength?: number;
}

export interface InteriorSunShaftAst {
  readonly enabled?: boolean;
  readonly sun_dir?: readonly [number, number, number];
  readonly intensity?: number;
  readonly shaft_length_b?: number;
}

export type InteriorSubItemAst =
  | Readonly<{ item: 'alcove'; spec: Extract<InteriorVolumeAst, { kind: 'alcove' }> }>
  | Readonly<{ item: 'prop'; spec: InteriorPropAst }>
  | Readonly<{ item: 'story'; spec: InteriorStoryAst }>;

export interface InteriorGroupAst {
  readonly kind: 'wall_line' | 'centerpiece' | 'corner';
  readonly id: string;
  readonly on: readonly InteriorAnchor[];
  readonly items: readonly InteriorSubItemAst[];
}

export interface InteriorRoomOp {
  readonly op: 'interior';
  readonly room: string;
  readonly dna?: InteriorDnaAst;
  readonly architecture?: InteriorArchAst;
  readonly volumes: readonly InteriorVolumeAst[];
  readonly groups: readonly InteriorGroupAst[];
  readonly props: readonly InteriorPropAst[];
  readonly draperies: readonly InteriorDraperyAst[];
  readonly stories: readonly InteriorStoryAst[];
  readonly lighting?: InteriorLightingAst;
  readonly sunShaft?: InteriorSunShaftAst;
}
