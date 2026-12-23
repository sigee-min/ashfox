import type { interiorKinds } from '../../../../library/sdk/language/interior';
import type { SourceSpan } from '../source/contract';

import type { CardinalFacing } from './facings';
type IntVec2 = readonly [number, number];

export const PROFILE_LAYERS = [
  'floor_pattern',
  'baseboard',
  'wainscot',
  'molding',
  'ceiling',
  'truss',
  'partition',
  'alcove',
  'railing',
  'drapery',
] as const;
export type ProfileLayer = (typeof PROFILE_LAYERS)[number];

export const PROFILE_ROLES = [
  'trim',
  'overhead',
  'truss',
  'grate',
  'divider',
  'door',
  'rail',
  'inset',
  'recess',
] as const;

export const SURFACE_SLOTS = [
  'primary',
  'alternate',
  'edge',
  'wall',
  'plinth',
  'ceiling',
  'timber',
  'metal',
  'stone',
  'fabric',
  'highlight',
  'trim',
  'glazing',
  'pane',
  'foliage',
  'pipe',
] as const;
export type SurfaceSlot = (typeof SURFACE_SLOTS)[number];

export const HANGING_FORMS = [
  'curtain',
  'slits',
  'panel',
  'pennant',
  'strands',
  'chain',
  'cable',
  'pipe',
] as const;

export const DRAPERY_TARGETS = ['windows', 'doors', 'ceiling_span', 'wall', 'shelf'] as const;
export type InteriorDraperyTarget = (typeof DRAPERY_TARGETS)[number];

const MOUNT_SURFACES = ['floor', 'wall', 'ceiling', 'counter_top', 'alcove'] as const;
export type MountSurface = (typeof MOUNT_SURFACES)[number];

export type InteriorAnchor = CardinalFacing | 'nw' | 'ne' | 'sw' | 'se' | 'center';

export interface InteriorDnaAst {
  readonly arch: string;
  readonly furn?: string;
  readonly mood?: string;
  readonly organic?: number;
}

type AstSource = { readonly file: string; readonly span: SourceSpan };

export interface InteriorArchAst {
  readonly source?: AstSource;
  readonly floor_pattern?: string;
  readonly baseboard?: string;
  readonly wainscot?: string;
  readonly molding?: string;
  readonly ceiling?: string;
  readonly trim_tile?: string;
  readonly accent_color?: string;
  readonly strip_light_color?: string;
}

export type InteriorVolumeAst = { readonly source?: AstSource } & (
  | Readonly<{
      kind: 'platform' | 'sunken';
      id: string;
      on?: InteriorAnchor;
      from?: IntVec2;
      size?: IntVec2;
      height_16: number;
      step_facing?: CardinalFacing;
      floor_pattern?: string;
      trim_tile?: string;
      railStyle?: string;
      nested: readonly InteriorSubItemAst[];
    }>
  | Readonly<{
      kind: 'mezzanine';
      id: string;
      on: CardinalFacing;
      depth: number;
      y_offset_b?: number;
      railStyle: string;
      stair_at?: IntVec2;
      support_pillars?: boolean;
      nested: readonly InteriorSubItemAst[];
    }>
  | Readonly<{
      kind: 'open_truss';
      id: string;
      style?: string;
      axis: 'x' | 'z';
      bay_spacing_b?: number;
    }>
  | Readonly<{
      kind: 'alcove';
      id: string;
      alcove_kind: string;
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
      style: string;
      axis: 'x' | 'z';
      at_pos: number;
      span_from?: number;
      span_to?: number;
      doorway_at?: number;
      doorway_width?: number;
      open_ratio?: number;
    }>
);

export interface InteriorPropAst {
  readonly id: string;
  readonly kind: 'place';
  readonly source?: { readonly file: string; readonly span: SourceSpan };
  readonly at?: readonly [number, number, number];
  /** False when placement framing supplies a generated coordinate. */
  readonly at_explicit?: boolean;
  readonly size?: IntVec2;
  readonly length?: number;
  readonly facing?: CardinalFacing;
  readonly facing_explicit?: boolean;
  readonly seat_count?: number;
  readonly auto_join?: boolean;
  readonly rotation_deg?: number;
  readonly organic_jitter?: number;
  readonly mount_on?: MountSurface;
  readonly model?: string;
  readonly arrangement?: string;
  readonly against?: 'wall';
  readonly scatter?: { readonly on: string; readonly count: number };
  readonly query?: import('../program/syntax/tagQuery').TagQuery;
  readonly on?: InteriorAnchor;
}

export interface InteriorDraperyAst {
  readonly source?: AstSource;
  readonly id: string;
  readonly kind: string;
  readonly on_target: InteriorDraperyTarget;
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
  readonly id: string;
  readonly on: readonly InteriorAnchor[];
  readonly items: readonly InteriorSubItemAst[];
}

export interface InteriorRoomOp {
  readonly op: 'interior';
  readonly room: string;
  readonly dna?: InteriorDnaAst;
  readonly dnaSource?: { readonly file: string; readonly span: SourceSpan };
  readonly architecture?: InteriorArchAst;
  readonly volumes: readonly InteriorVolumeAst[];
  readonly groups: readonly InteriorGroupAst[];
  readonly props: readonly InteriorPropAst[];
  readonly draperies: readonly InteriorDraperyAst[];
  readonly stories: readonly InteriorStoryAst[];
  readonly lighting?: InteriorLightingAst;
  readonly sunShaft?: InteriorSunShaftAst;
}
