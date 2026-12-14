import { interiorKinds } from '../../../library/sdk/language/interior';
import type { SourcePosition } from '../project/source/contract';
import { MAX_STRUCTURE_DIM } from '../project/structure/contract';
import type {
  HookFieldType,
  HookNumberUnit,
  HookSchemaDecl,
  HookSchemaField,
  HookSourceSpan,
  HookTargetKind,
} from './contract';

const STD_POS: SourcePosition = Object.freeze({ offset: 0, line: 1, column: 1 });
const STD_SPAN: HookSourceSpan = Object.freeze({
  file: 'std:hooks',
  start: STD_POS,
  end: STD_POS,
});

const field = (
  name: string,
  type: HookFieldType,
  optional: boolean,
  defaultValue?: HookSchemaField['defaultValue'],
  unit?: HookNumberUnit,
): HookSchemaField =>
  Object.freeze({
    name,
    type,
    optional,
    ...(unit !== undefined ? { unit } : {}),
    ...(defaultValue !== undefined ? { defaultValue } : {}),
    span: STD_SPAN,
  });

const strVal = (value: string) => Object.freeze({ kind: 'string' as const, value, span: STD_SPAN });
const enumVal = (value: string) => Object.freeze({ kind: 'ref' as const, value, span: STD_SPAN });
const numVal = (value: number, unit: HookNumberUnit = 'plain') =>
  Object.freeze({ kind: 'number' as const, value, unit, span: STD_SPAN });
const boolVal = (value: boolean) => Object.freeze({ kind: 'bool' as const, value, span: STD_SPAN });

const stdSchema = (
  name: string,
  targets: readonly HookTargetKind[],
  fields: readonly HookSchemaField[],
): HookSchemaDecl =>
  Object.freeze({
    id: `std.${name}`,
    namespace: 'std',
    name,
    exported: true,
    inline: false,
    targets: Object.freeze([...targets]),
    fields: Object.freeze([...fields]),
    span: STD_SPAN,
  });

const FACING_TYPE: HookFieldType = Object.freeze({
  kind: 'union',
  values: Object.freeze(['north', 'south', 'east', 'west']),
});

export const STD_ENTRY_SCHEMA = stdSchema(
  'entry',
  ['anchor'],
  [
    field('pool', { kind: 'string' }, true),
    field('target', { kind: 'string' }, true),
    field('facing', FACING_TYPE, true),
    field('wall', FACING_TYPE, true),
    field('width', { kind: 'int', min: 1, max: 16 }, true, numVal(1)),
    field('mc_block', { kind: 'string' }, true),
  ],
);

export const STD_ROAD_SCHEMA = stdSchema(
  'road',
  ['anchor'],
  [
    field('pool', { kind: 'string' }, true),
    field('target', { kind: 'string' }, true),
    field('facing', FACING_TYPE, true),
    field('wall', FACING_TYPE, true),
    field('width', { kind: 'int', min: 1, max: 16 }, true, numVal(3)),
    field('surface', { kind: 'string' }, true, strVal('cobblestone')),
    field('mc_block', { kind: 'string' }, true),
  ],
);

export const STD_WALL_JOIN_SCHEMA = stdSchema(
  'wall_join',
  ['anchor'],
  [
    field('pool', { kind: 'string' }, true),
    field('target', { kind: 'string' }, true),
    field('facing', FACING_TYPE, true),
    field('wall', FACING_TYPE, true),
    field('flush', { kind: 'bool' }, true, boolVal(true)),
    field('mc_block', { kind: 'string' }, true),
  ],
);

export const STD_COURTYARD_SCHEMA = stdSchema(
  'courtyard',
  ['anchor', 'volume'],
  [
    field('pool', { kind: 'string' }, true),
    field('target', { kind: 'string' }, true),
    field(
      'enclosure',
      Object.freeze({ kind: 'union', values: Object.freeze(['open', 'semi_open']) }),
      true,
      enumVal('open'),
    ),
    field('surface', { kind: 'string' }, true, strVal('stone')),
    field('mc_block', { kind: 'string' }, true),
  ],
);

export const STD_SIT_SCHEMA = stdSchema(
  'sit',
  ['anchor'],
  [
    field(
      'pose',
      Object.freeze({
        kind: 'union',
        values: Object.freeze(['chair', 'bench', 'stool', 'throne', 'mount']),
      }),
      true,
      enumVal('chair'),
    ),
    field('height_offset', { kind: 'float', min: -2, max: 4 }, true, numVal(0.5)),
    field('allow_player', { kind: 'bool' }, true, boolVal(true)),
    field('prop_id', { kind: 'string' }, true),
    field('mc_block', { kind: 'string' }, true),
  ],
);

export const STD_DOOR_HINGE_SCHEMA = stdSchema(
  'door_hinge',
  ['anchor'],
  [
    field(
      'side',
      Object.freeze({ kind: 'union', values: Object.freeze(['left', 'right']) }),
      true,
      enumVal('left'),
    ),
    field('swing_deg', { kind: 'float', min: 15, max: 180 }, true, numVal(90, 'degree'), 'degree'),
    field('pivot_offset', { kind: 'vec3' }, true, undefined, 'block'),
    field('target_id', { kind: 'string' }, true),
    field('connects_a', { kind: 'string' }, true),
    field('connects_b', { kind: 'string' }, true),
    field('locked', { kind: 'bool' }, true, boolVal(false)),
    field('mc_block', { kind: 'string' }, true),
  ],
);

export const STD_DOOR_SLIDE_SCHEMA = stdSchema(
  'door_slide',
  ['anchor'],
  [
    field(
      'travel',
      { kind: 'float', min: 0.1, max: MAX_STRUCTURE_DIM },
      true,
      numVal(1, 'block'),
      'block',
    ),
    field('target_id', { kind: 'string' }, true),
    field('connects_a', { kind: 'string' }, true),
    field('connects_b', { kind: 'string' }, true),
    field('locked', { kind: 'bool' }, true, boolVal(false)),
    field('mc_block', { kind: 'string' }, true),
  ],
);

export const STD_TOGGLE_LIGHT_SCHEMA = stdSchema(
  'toggle_light',
  ['anchor'],
  [
    field('color', { kind: 'string' }, true, strVal('#ffd080')),
    field('default_on', { kind: 'bool' }, true, boolVal(true)),
    field('intensity', { kind: 'float', min: 0 }, true),
    field('radius', { kind: 'float', min: 0 }, true),
    field('emission', { kind: 'union', values: interiorKinds.emission }, true),
    field('light_id', { kind: 'string' }, true),
    field('mc_block', { kind: 'string' }, true),
  ],
);

export const STD_STATION_SCHEMA = stdSchema(
  'station',
  ['anchor'],
  [field('station_kind', { kind: 'string' }, false), field('mc_block', { kind: 'string' }, true)],
);

export const STD_HITBOX_SCHEMA = stdSchema(
  'hitbox',
  ['volume'],
  [
    field(
      'role',
      Object.freeze({
        kind: 'union',
        values: Object.freeze(['solid', 'hurtbox', 'hitbox', 'trigger', 'weakpoint']),
      }),
      true,
      enumVal('solid'),
    ),
    field(
      'material',
      Object.freeze({
        kind: 'union',
        values: Object.freeze(['stone', 'wood', 'metal', 'glass', 'foliage', 'flesh', 'generic']),
      }),
      true,
      enumVal('generic'),
    ),
    field('damage_mult', { kind: 'float', min: 0, max: 100 }, true, numVal(1)),
    field('passable', { kind: 'bool' }, true, boolVal(false)),
  ],
);

export const STD_SFX_SCHEMA = stdSchema(
  'sfx',
  ['anchor', 'cue', 'meta'],
  [
    field('sound', { kind: 'string' }, false),
    field('cue_kind', { kind: 'string' }, true),
    field('volume', { kind: 'float', min: 0, max: 2 }, true, numVal(1)),
    field('pitch', { kind: 'float', min: 0.25, max: 4 }, true, numVal(1)),
    field('radius', { kind: 'float', min: 0, max: 256 }, true, numVal(16)),
    field('gain_db', { kind: 'float', min: -60, max: 12 }, true, undefined, 'db'),
    field('loop', { kind: 'bool' }, true, boolVal(false)),
  ],
);

export const STD_ARMOR_PIECE_META_SCHEMA = stdSchema(
  'ArmorPieceMeta',
  ['meta'],
  [
    field('rig', { kind: 'string' }, false),
    field('slot', { kind: 'string' }, false),
    Object.freeze({
      name: 'clearance_u',
      type: { kind: 'float' as const },
      unit: 'unit' as const,
      optional: false,
      span: STD_SPAN,
    }),
    field('set_id', { kind: 'string' }, true),
  ],
);

export const STD_SCHEMAS: readonly HookSchemaDecl[] = Object.freeze([
  STD_ENTRY_SCHEMA,
  STD_ROAD_SCHEMA,
  STD_WALL_JOIN_SCHEMA,
  STD_COURTYARD_SCHEMA,
  STD_SIT_SCHEMA,
  STD_DOOR_HINGE_SCHEMA,
  STD_DOOR_SLIDE_SCHEMA,
  STD_TOGGLE_LIGHT_SCHEMA,
  STD_STATION_SCHEMA,
  STD_HITBOX_SCHEMA,
  STD_SFX_SCHEMA,
  STD_ARMOR_PIECE_META_SCHEMA,
]);

export const STD_SCHEMA_MAP: ReadonlyMap<string, HookSchemaDecl> = new Map(
  STD_SCHEMAS.map((schema) => [schema.id, schema]),
);

/** Look up a built-in `std.*` schema by canonical id. */
export const getStdSchema = (id: string): HookSchemaDecl | undefined => STD_SCHEMA_MAP.get(id);
