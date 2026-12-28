import { interiorKinds } from '../project/structure/interiorKinds';
import type { SourcePosition } from '../project/source/contract';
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

const unionType = (...values: readonly string[]): HookFieldType =>
  Object.freeze({ kind: 'union', values: Object.freeze(values) });

const FACING_TYPE = unionType('north', 'south', 'east', 'west');

export const STD_SCHEMAS: readonly HookSchemaDecl[] = Object.freeze([
  stdSchema(
    'entry',
    ['anchor'],
    [
      field('pool', { kind: 'string' }, true),
      field('target', { kind: 'string' }, true),
      field('facing', FACING_TYPE, true),
      field('wall', FACING_TYPE, true),
      field('width', { kind: 'int', min: 1, max: 16 }, true, numVal(1)),
    ],
  ),
  stdSchema(
    'road',
    ['anchor'],
    [
      field('pool', { kind: 'string' }, true),
      field('target', { kind: 'string' }, true),
      field('facing', FACING_TYPE, true),
      field('wall', FACING_TYPE, true),
      field('width', { kind: 'int', min: 1, max: 16 }, true, numVal(3)),
      field('surface', { kind: 'string' }, true, strVal('cobblestone')),
    ],
  ),
  stdSchema(
    'wall_join',
    ['anchor'],
    [
      field('pool', { kind: 'string' }, true),
      field('target', { kind: 'string' }, true),
      field('facing', FACING_TYPE, true),
      field('wall', FACING_TYPE, true),
      field('flush', { kind: 'bool' }, true, boolVal(true)),
    ],
  ),
  stdSchema(
    'courtyard',
    ['anchor', 'volume'],
    [
      field('pool', { kind: 'string' }, true),
      field('target', { kind: 'string' }, true),
      field('enclosure', unionType('open', 'semi_open'), true, enumVal('open')),
      field('surface', { kind: 'string' }, true, strVal('stone')),
    ],
  ),
  stdSchema(
    'sit',
    ['anchor'],
    [
      field(
        'pose',
        unionType('chair', 'bench', 'stool', 'throne', 'mount'),
        true,
        enumVal('chair'),
      ),
      field('height_offset', { kind: 'float', min: -2, max: 4 }, true, numVal(0.5)),
      field('allow_player', { kind: 'bool' }, true, boolVal(true)),
      field('prop_id', { kind: 'string' }, true),
    ],
  ),
  stdSchema(
    'door_hinge',
    ['anchor'],
    [
      field('side', unionType('left', 'right'), true, enumVal('left')),
      field(
        'swing_deg',
        { kind: 'float', min: 15, max: 180 },
        true,
        numVal(90, 'degree'),
        'degree',
      ),
      field('pivot_offset', { kind: 'vec3' }, true, undefined, 'block'),
      field('target_id', { kind: 'string' }, true),
      field('connects_a', { kind: 'string' }, true),
      field('connects_b', { kind: 'string' }, true),
      field('locked', { kind: 'bool' }, true, boolVal(false)),
    ],
  ),
  stdSchema(
    'door_slide',
    ['anchor'],
    [
      field('travel', { kind: 'float', min: 0.1, max: 96 }, true, numVal(1, 'block'), 'block'),
      field('target_id', { kind: 'string' }, true),
      field('connects_a', { kind: 'string' }, true),
      field('connects_b', { kind: 'string' }, true),
      field('locked', { kind: 'bool' }, true, boolVal(false)),
    ],
  ),
  stdSchema(
    'toggle_light',
    ['anchor'],
    [
      field('color', { kind: 'string' }, true, strVal('#ffd080')),
      field('default_on', { kind: 'bool' }, true, boolVal(true)),
      field('intensity', { kind: 'float', min: 0 }, true),
      field('radius', { kind: 'float', min: 0 }, true),
      field('emission', { kind: 'union', values: interiorKinds.emission }, true),
      field('light_id', { kind: 'string' }, true),
      field('emits', { kind: 'string' }, true),
      field('exclude', { kind: 'string' }, true),
    ],
  ),
  stdSchema('station', ['anchor'], [field('station_kind', { kind: 'string' }, false)]),
  stdSchema(
    'hitbox',
    ['volume'],
    [
      field(
        'role',
        unionType('solid', 'hurtbox', 'hitbox', 'trigger', 'weakpoint'),
        true,
        enumVal('solid'),
      ),
      field(
        'material',
        unionType('stone', 'wood', 'metal', 'glass', 'foliage', 'flesh', 'generic'),
        true,
        enumVal('generic'),
      ),
      field('damage_mult', { kind: 'float', min: 0, max: 100 }, true, numVal(1)),
      field('passable', { kind: 'bool' }, true, boolVal(false)),
    ],
  ),
  stdSchema(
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
  ),
  stdSchema(
    'ArmorPieceMeta',
    ['meta'],
    [
      field('rig', { kind: 'string' }, false),
      field('slot', { kind: 'string' }, false),
      field('clearance_u', { kind: 'float' }, false, undefined, 'unit'),
      field('set_id', { kind: 'string' }, true),
    ],
  ),
]);
