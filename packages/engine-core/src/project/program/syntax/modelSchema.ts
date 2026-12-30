import { MATERIAL_EFFECTS } from '../../../../../library/sdk/spec/materialEffects';
import { BUDGET_PROFILES } from '../../../model/compiled';
import {
  SOCKET_ROLES,
  JOINT_ROLES,
  LIMBS,
  SIDES,
  LOCOMOTION,
  LIMB_PAIRS,
} from '../../../model/joint';
import { LEAF_MOTIONS } from '../../../../../library/sdk/spec/gameNested';
import { MOTION_PURPOSES, CUE_SEMANTICS } from '../../../../../library/sdk/language/motion';
import { TRANSFORM_CHANNELS } from '../../../model/motion';
import { ASSET_VALUE_TYPES, ASSET_CURVES } from '../asset/baseTypes';
import { geometryKinds } from '../asset/geometryKinds';
import type { DeclSchema, FieldType } from '@ashfox/internal-contracts';
import { deepFreeze } from '../../../immutable';
import {
  LAYER_MODES,
  GAIT_FOOT_ROLES,
  GAIT_JOINT_ROLES,
  WAVE_KINDS,
} from '../../../animation/contract';
import { PBR_KEYS, CHART_PROPERTY_KEYS, STAMP_USE_KEYS } from './contract';

const field = <const T extends FieldType>(
  type: T,
  optional = true,
  code = 'invalid-property',
  missing = code,
) => ({ type, optional, code, missing, doc: type.kind });
const choices = <const T extends readonly string[]>(
  values: T,
  code?: string,
  optional = true,
  missing?: string,
) => field({ kind: 'enum', values }, optional, code, missing);
const ref = (missing?: string) => field({ kind: 'ref', target: 'export' }, !missing, missing);
const tag = field({ kind: 'tag' });
const text = field({ kind: 'string' });
// Exact expressions remain source-owned until design elaboration and HIR type checking.
const expressionField = {
  ...text,
  doc: 'Source expression',
  expression: true,
} as const;
const expressions = (...names: string[]) =>
  Object.fromEntries(names.map((name) => [name, expressionField]));
const channels = choices(TRANSFORM_CHANNELS, 'invalid-motion-property', false);
const capacity = choices(
  ['one', 'many'],
  'invalid-socket-capacity',
  false,
  'missing-socket-capacity',
);
const handedness = {
  ...choices(['right', 'left'], 'invalid-handedness'),
  default: 'right',
};
const layout = choices(['box', 'flat'], 'invalid-chart-layout', false);
const compass = ['north', 'south', 'east', 'west'] as const;
const mode = choices(LAYER_MODES);
const amount = (min: number, max: number, integer = false) =>
  field({ kind: 'number', unit: 'none', min, max, integer }, false, 'invalid-grain');
const texels = (min: number, max: number) =>
  field({ kind: 'vec3', unit: 'none', min, max, integer: true }, false, 'invalid-grain');
const salt = amount(0, 2147483647, true);
const timing = expressions('joint', 'at');
const patterns = {
  blotch: expressions('paint', 'scale', 'density', 'phase'),
  gradient: expressions('from', 'to', 'axis', 'space', 'soft'),
  border: expressions('paint', 'width', 'edges'),
  stripe: expressions('paint', 'axis', 'period', 'width', 'phase'),
  ao: expressions('strength', 'radius'),
  edge: expressions('strength', 'width', 'mode'),
};
const closed = () => false;
const open = () => true;
const schema = <const F extends DeclSchema['fields']>(
  id: string,
  fields: F,
  domain = 'model',
  openName: (name: string) => boolean = closed,
) => ({ id, doc: domain, since: 1, fields, openName }) as const;
const rig = <const F extends DeclSchema['fields']>(id: string, fields: F) =>
  schema(id, fields, 'rig');
const surface = <const F extends DeclSchema['fields']>(id: string, fields: F) =>
  schema(id, fields, 'surface');
const relief = surface('relief', {
  scale: { ...amount(1, 64, true), optional: true },
  axis: choices(['u', 'v', 'both'], 'invalid-grain'),
});
const grainReliefs = {
  fbm: surface('fbm relief', {
    ...relief.fields,
    octaves: { ...amount(1, 4, true), optional: true },
  }),
  voronoi: relief,
  strata: relief,
  fibers: relief,
};
const motion = <const F extends DeclSchema['fields']>(id: string, fields: F) =>
  schema(id, fields, 'animation');
export const geometrySchemas = deepFreeze(
  Object.fromEntries(
    Object.entries(geometryKinds).map(([id, { role, fields, option }]) => [
      id,
      schema(
        id,
        {
          ...expressions(...Object.keys(fields)),
          ...(role === 'primitive' ? { mirror_x: expressionField } : {}),
          ...(option
            ? {
                [option.name]: choices(option.allowed, 'invalid-geometry-property'),
              }
            : {}),
        },
        'model',
      ),
    ]),
  ),
);
export const modelSchemas = deepFreeze({
  transition: schema('transition', {
    duration: expressionField,
    sound: text,
    vfx: text,
  }),
  assembly: schema('model', {
    skeleton: { ...ref(), duplicate: 'duplicate-skeleton' },
    motions: {
      ...field({
        kind: 'list',
        of: ref().type,
        maxItems: Number.MAX_SAFE_INTEGER,
      }),
      duplicate: 'duplicate-motions',
    },
  }),
  use: schema('use', {}, 'model', open),
  secondaryFields: motion(
    'secondary properties',
    expressions('stiffness', 'damping', 'gravity', 'drag', 'lag'),
  ),
  settings: schema('settings', {
    ...expressions('density', 'crowd', 'crowd_fps'),
    forward: choices(compass, 'invalid-forward', false),
    budget_profile: choices(BUDGET_PROFILES, 'invalid-budget-profile'),
    profile: choices(['creature', 'prop', 'block'], 'invalid-profile'),
  }),
  hitzone: schema('hitzone', {
    bone: ref('missing-hitzone-bone'),
    shape: {
      ...choices(['box', 'capsule', 'sphere'], 'invalid-hitzone-shape'),
      default: 'box',
    },
    multiplier: expressionField,
    tag,
  }),
  variant: schema(
    'variant',
    {
      state: choices(['intact', 'damaged', 'destroyed'], 'invalid-damage-state'),
      break_vfx: text,
      break_sound: text,
    },
    'model',
    open,
  ),
  connect: schema('connect', {
    from: ref('missing-socket-endpoint'),
    to: ref('missing-socket-endpoint'),
  }),
  port: schema('port', {
    domain: choices(['rig', 'surface', 'socket'], 'invalid-port-domain', false),
  }),
  provided: schema('provided socket', { capacity }),
  frame: rig('frame', expressions('at', 'x_axis', 'y_axis', 'z_axis')),
  poseMask: rig('mask', {
    joints: field({ kind: 'list', of: ref().type, maxItems: Number.MAX_SAFE_INTEGER }, false),
    priority: field({ kind: 'number', unit: 'none', min: -32768, max: 32767, integer: true }),
    weight: field({ kind: 'number', unit: 'none', min: 0, max: 1, integer: false }),
    mode: choices(['override', 'additive']),
  }),
  joint: rig('joint', {
    parent: ref(),
    role: choices(JOINT_ROLES),
    leaf: choices(LEAF_MOTIONS),
    limb: choices(LIMBS),
    side: choices(SIDES),
    pair: choices(LIMB_PAIRS),
    locomotion: choices(LOCOMOTION),
    attachment: tag,
    aim_weight: field({ kind: 'number', unit: 'none', min: 0, max: 1, integer: false }),
    look_weight: field({ kind: 'number', unit: 'none', min: 0, max: 1, integer: false }),
    mirror: ref(),
    channels: field(
      { kind: 'list', of: channels.type, maxItems: Number.MAX_SAFE_INTEGER },
      false,
      'invalid-joint-channels',
      'missing-joint-channels',
    ),
  }),
  limits: rig('limits', expressions('pitch', 'yaw', 'roll')),
  socket: rig('socket', { joint: ref('missing-socket-joint'), capacity, chain: tag, assist: tag }),
  anchor: rig('anchor', {
    role: choices(['seat']),
    joint: ref('missing-anchor-joint'),
    offset: expressionField,
  }),
  ik_limb: rig('ik_limb', {
    chain: expressionField,
    end_effector: ref(),
    pole: expressionField,
    ground: expressionField,
    mirror: ref(),
  }),
  bind: rig('bind', { parent_origin: expressionField }),
  socketContract: rig('socket contract', {
    ...expressions('clearance_min', 'clearance_max'),
    handedness,
    role: choices(SOCKET_ROLES),
  }),
  rig: rig('rig contract', { handedness }),
  chartAbi: surface('surface chart', {
    layout,
    size: expressionField,
    coverage: {
      ...choices(['opaque', 'binary', 'optional'], 'invalid-coverage'),
      default: 'opaque',
    },
  }),
  layout: surface('chart layout', { layout: { ...layout, optional: true } }),
  surface: surface('surface', {
    material: choices(['opaque', 'cutout', 'double'], 'invalid-material'),
  }),
  material: surface('material', expressions(...PBR_KEYS, ...Object.keys(MATERIAL_EFFECTS))),
  texture: surface('texture', {
    ...expressions(
      'atlas',
      'background',
      'background_alpha',
      'emission_only',
      'density',
      ...PBR_KEYS,
    ),
    render_mode: choices(['default', 'emissive'], 'texture.invalid-render-mode'),
  }),
  palette: schema('palette', {}, 'surface', open),
  chart: surface('chart', expressions(...CHART_PROPERTY_KEYS)),
  face: surface('chart face', expressions('fill', 'mirror', 'grain')),
  direction: surface('face direction', {
    direction: choices([...compass, 'up', 'down'], 'invalid-face'),
  }),
  grain: surface('grain', { seed: expressionField }),
  grainResource: surface('grain resource', {
    normal_strength: { ...amount(0, 1), optional: true },
  }),
  grainTone: surface('grain tone', {
    algorithm: choices(['cluster', 'blur', 'bands'], 'invalid-grain'),
  }),
  grainTones: {
    cluster: surface('cluster tone', { cell: texels(1, 64), mid_cell: texels(1, 64) }),
    blur: surface('blur tone', { radius: texels(0, 2), salt, cut: amount(0, 1) }),
    bands: surface('bands tone', {
      cell: texels(1, 64),
      salt,
      cut: amount(0, 0.5),
      checker: field({ kind: 'bool' }, true, 'invalid-grain'),
    }),
  },
  grainRelief: surface('grain relief', {
    algorithm: choices(Object.keys(grainReliefs) as (keyof typeof grainReliefs)[], 'invalid-grain'),
  }),
  grainReliefs,
  tone: surface('tone', {
    mode: choices(['voxel', 'painterly'], 'invalid-tone'),
  }),
  removal: surface('pattern removal', { value: choices(['none']) }),
  pattern: surface('pattern', {
    algorithm: choices(Object.keys(patterns) as (keyof typeof patterns)[], 'invalid-pattern'),
  }),
  patterns: Object.fromEntries(
    Object.entries(patterns).map(([name, fields]) => [name, surface(name, fields)]),
  ),
  stamp: surface('stamp use', expressions(...STAMP_USE_KEYS)),
  motion: motion('motion', {
    ...expressions('duration', 'fps', 'rest_relative', 'travel', 'set'),
    purpose: choices(MOTION_PURPOSES),
    loop: choices(['once', 'loop', 'hold_on_last_frame'], 'invalid-motion-loop'),
  }),
  layer: motion('layer', { mode, ...expressions('mask', 'weight', 'mirror') }),
  cuePayload: schema('cue payload', {}, 'animation', open),
  gaitProfile: rig(
    'gait profile',
    expressions(
      'reference_length',
      'stride',
      'lift',
      'bounce',
      'hip_sway',
      'counter_twist',
      'lean',
      'arm_swing',
      'stance_duty',
      'phase_offset',
      'direction',
    ),
  ),
  gait: motion(
    'gait',
    expressions(
      'stride',
      'lift',
      'bounce',
      'hip_sway',
      'counter_twist',
      'lean',
      'arm_swing',
      'stance_duty',
      'phase_offset',
      'speed',
      'direction',
      'footstep_sound',
      'left_foot_anchor',
      'right_foot_anchor',
      'pairs',
      'groups',
      'neighbors',
      'turn',
      ...GAIT_FOOT_ROLES,
      ...GAIT_JOINT_ROLES,
    ),
  ),
  track: motion('track', { channel: channels }),
  wave: motion('wave', {
    axis: choices(['x', 'y', 'z']),
    kind: choices(WAVE_KINDS),
  }),
  curve: motion('curve', {
    name: choices(ASSET_CURVES, 'missing-interpolation'),
  }),
  ik: motion('ik', expressions('foot_lock', 'contact')),
  secondary: motion('secondary', { target: choices(['chain', 'joint']) }),
  cue: motion('cue', {
    semantic: choices(CUE_SEMANTICS),
    kind: choices(['sound', 'vfx', 'event']),
  }),
  squash: motion('squash', {
    ...timing,
    ...expressions('duration', 'pivot', 'amount', 'axis'),
  }),
  smear: motion('smear', { ...timing, ...expressions('stretch', 'axis') }),
  recoil: motion('recoil', { ...timing, ...expressions('impulse', 'decay') }),
  hitstop: motion('hitstop', { ...timing, ...expressions('hold', 'shake') }),
  valueType: schema('value type', {
    type: choices(ASSET_VALUE_TYPES, 'invalid-slot-type'),
  }),
});
