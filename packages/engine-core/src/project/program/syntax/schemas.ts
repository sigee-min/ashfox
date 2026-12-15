import { biomeSchemas } from '../../world/biomeSchema';
import { themeSchemas } from '../../world/themeSchema';
import { growthSchemas } from '../../world/growthSchema';
import { dressingSchemas } from '../../world/dressingSchema';
import { fixtureSchemas } from '../../world/fixtureSchema';
import { openTags, searchTerms } from '../../../../../library/sdk/language/search';
import { environmentSchemas } from '../../world/environmentSchema';
import { presetSchemas } from '../../world/presetSchema';
import { trimSchemas } from '../../structure/trimSchema';
import { roomSchemas } from '../../structure/roomSchema';
import { blockSchemas } from '../../structure/blockSchema';
import { textureSchemas } from '../../world/textureSchema';
import { surface, surfaceFlags } from '../../world/surfaceSchema';
import { vfxSchemas } from '../../vfx/schema';
import { spriteSchemas } from '../../sprite/schema';
import { modelSchemas, geometrySchemas } from './modelSchema';
import type { DeclSchema, FieldType, RegisteredSchema } from '@ashfox/internal-contracts';
import { deepFreeze } from '../../../immutable';
import {
  ambienceLayer,
  ambiencePreset,
  ambienceSelectionSchemas,
} from '../../world/ambienceSchema';
import { traitsExample } from '../../../../../library/sdk/language/traits';
import { CARDINAL_FACINGS } from '../../structure/facings';

const assetTraits = {
  id: 'asset_traits',
  kinds: ['model', 'structure'],
  example: traitsExample,
  since: 1,
  doc: 'Placement facts declared on a model or structure.',
  fields: {
    tags: { type: openTags, optional: true, default: [], doc: 'Open selection tags.' },
    contact: { ...surface.fields.contact, doc: 'Contact material of the placed model.' },
    face: {
      type: { kind: 'bool' },
      optional: true,
      doc: 'Require visible eyes on a model even for a non-creature profile.',
    },
    mount: {
      type: { kind: 'enum', values: ['ground', 'wall', 'ceiling', 'surface', 'span'] },
      optional: true,
      default: 'ground',
      doc: 'Attachment constraint.',
    },
    collision: {
      type: { kind: 'enum', values: ['solid', 'walkable', 'flat', 'overhang', 'none'] },
      optional: true,
      default: 'solid',
      doc: 'Placement collision class.',
    },
    access: {
      type: {
        kind: 'list',
        of: { kind: 'enum', values: CARDINAL_FACINGS },
        maxItems: CARDINAL_FACINGS.length,
      },
      optional: true,
      default: [],
      doc: 'Sides to keep reachable.',
    },
    clearance: {
      type: { kind: 'number', unit: 'metre', min: 0 },
      optional: true,
      default: 0,
      doc: 'Free space in metres.',
    },
    join: {
      type: { kind: 'enum', values: ['none', 'run', 'corner'] },
      optional: true,
      default: 'none',
      doc: 'Permitted joining mode.',
    },
    activities: { type: openTags, optional: true, default: [], doc: 'Open activity tags.' },
  },
} as const satisfies RegisteredSchema;

const assetRef = {
  id: 'asset_ref',
  kinds: ['module'],
  example: `ashfox 1 module fixtures {
   import "./board.ashfox" as board;
   export design sign : asset_ref { source = board; }
 }`,
  since: 1,
  doc: 'A named model or structure imported by a standard asset module.',
  fields: {
    source: {
      type: { kind: 'ref', target: 'import' },
      optional: false,
      doc: 'Local import alias for the asset source.',
    },
  },
} as const satisfies RegisteredSchema;

export const LANGUAGE_SCHEMAS = deepFreeze({
  vfx_palette: {
    id: 'vfx_palette',
    kinds: ['module', 'vfx'],
    since: 1,
    example:
      'ashfox 1 module colors { export design Spark : vfx_palette { core = #fff7d6; mid = #ff6b1a; edge = #59120c; smoke = #2b2326; } }',
    doc: 'An effect palette with four opaque colour stops.',
    fields: {
      core: { type: { kind: 'color' }, optional: false, doc: 'Core colour.' },
      mid: { type: { kind: 'color' }, optional: false, doc: 'Middle colour.' },
      edge: { type: { kind: 'color' }, optional: false, doc: 'Outer colour.' },
      smoke: { type: { kind: 'color' }, optional: false, doc: 'Smoke colour.' },
    },
  },
  [searchTerms.id]: searchTerms,
  [assetTraits.id]: assetTraits,
  ...presetSchemas,
  ...environmentSchemas,
  ...fixtureSchemas,
  ...growthSchemas,
  ...biomeSchemas,
  ...themeSchemas,
  ...dressingSchemas,
  ...ambienceSelectionSchemas,
  ...textureSchemas,
  ...blockSchemas,
  ...roomSchemas,
  ...trimSchemas,
  [surface.id]: surface,
  [surfaceFlags.id]: surfaceFlags,
  [assetRef.id]: assetRef,
  [ambienceLayer.id]: ambienceLayer,
  [ambiencePreset.id]: ambiencePreset,
} satisfies Record<string, RegisteredSchema>);

// Model grammar blocks cannot be selected by user-defined design names.
export const declarationSchemas = deepFreeze({
  design: LANGUAGE_SCHEMAS,
  vfx: vfxSchemas,
  sprite: spriteSchemas,
  model: modelSchemas,
  geometry: geometrySchemas,
});
type Registry = typeof LANGUAGE_SCHEMAS;
export type FieldValue<T extends FieldType> = T extends {
  kind: 'enum';
  values: readonly (infer V)[];
}
  ? V
  : T extends { kind: 'number' }
    ? number
    : T extends { kind: 'bool' }
      ? boolean
      : T extends { kind: 'vec2' }
        ? readonly [number, number]
        : T extends { kind: 'vec3' }
          ? readonly [number, number, number]
          : T extends { kind: 'list'; of: infer E extends FieldType }
            ? readonly FieldValue<E>[]
            : T extends { kind: 'record'; schema: infer K extends keyof Registry }
              ? Fields<Registry[K]['fields']>
              : string;
type Fields<F extends DeclSchema['fields']> = {
  readonly [K in keyof F]: F[K] extends { optional: true; default?: never }
    ? FieldValue<F[K]['type']> | undefined
    : FieldValue<F[K]['type']>;
};
export type TypedDesign = {
  [K in keyof Registry]: {
    readonly schema: K;
    readonly value: Fields<Registry[K]['fields']>;
  };
}[keyof Registry];

type RoadSection = {
  readonly width: number;
  readonly code: number;
  readonly lanes: readonly (Fields<typeof themeSchemas.road_lane.fields> & {
    readonly offset: number;
  })[];
  readonly edge: Fields<typeof themeSchemas.road_edge.fields>;
  readonly wear: number;
};
export type SettlementTheme = Omit<
  Fields<typeof themeSchemas.settlement_theme.fields>,
  'scale' | 'kit_set' | 'windows' | 'road' | 'avenue' | 'population' | 'animals' | 'vehicles'
> & {
  readonly vehicles: readonly Fields<typeof themeSchemas.vehicle.fields>[];
  readonly animals: readonly Fields<typeof themeSchemas.animal.fields>[];
  readonly population: readonly (Fields<typeof themeSchemas.resident.fields> & {
    readonly trade: string;
  })[];
  readonly road: RoadSection;
  readonly avenue: RoadSection;
  readonly curb: number;
  readonly windowStyle: Fields<typeof themeSchemas.window_style.fields>;
  readonly scale: Fields<typeof themeSchemas.settlement_scale.fields>;
};
type ProgramFields = Fields<typeof roomSchemas.room_program.fields>;
export type RoomProgram = Pick<ProgramFields, 'slots' | 'tags'> & {
  readonly finish?:
    | Partial<
        Omit<NonNullable<ProgramFields['finish']>, 'opening_style' | 'wall_decor'> &
          Fields<typeof roomSchemas.opening_style.fields> &
          Fields<typeof roomSchemas.wall_decor.fields>
      >
    | undefined;
  readonly light?: ProgramFields['light'];
};
type TraitFields = Fields<typeof assetTraits.fields>;
export type AssetTraits = Omit<TraitFields, 'face' | 'contact'> &
  Partial<Pick<TraitFields, 'face' | 'contact'>>;
const defaults = assetTraits.fields;
export const DEFAULT_TRAITS: AssetTraits = Object.freeze({
  tags: defaults.tags.default,
  mount: defaults.mount.default,
  collision: defaults.collision.default,
  access: defaults.access.default,
  clearance: defaults.clearance.default,
  join: defaults.join.default,
  activities: defaults.activities.default,
});
