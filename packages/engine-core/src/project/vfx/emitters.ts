import { readLayerTexture, type VfxTextureLookup } from './texture';
import { SLASH_ARC, VFX_PRIMITIVES } from '../../../../library/sdk/language/vfx';
import type { Vec3 } from '../../model/identity';
import type {
  VfxBlendMode,
  VfxEmitterShape,
  VfxEmitterShapeParams,
  VfxEmitterSpec,
  VfxParticleShape,
  VfxPrimitiveSpec,
} from '../../vfx/contract';
import type { AshfoxExpr, AshfoxNamedBlock, AshfoxUnit } from '../program/syntax/blockAst';
import { assertClosedChoice } from '../program/syntax/blockLowering';
import {
  asChoice,
  asColorRoleList,
  asNumber,
  asNumberCurve,
  readEmission,
  asNumberIn,
  asPointList,
  asRange,
  asVec3,
  failVfx,
  type VfxParamEnv,
} from './expr';
import { readVfxBlock, type VfxDeclaration } from './declarations';

const readSlashArc = (
  props: Map<string, AshfoxExpr>,
  file: string,
  env?: VfxParamEnv,
): VfxPrimitiveSpec => {
  const [innerRadius, outerRadius] = props.has('radius')
    ? asRange(props.get('radius')!, file, env)
    : [6, 16];
  const [thetaStartDeg, thetaEndDeg] = props.has('arc')
    ? asRange(props.get('arc')!, file, env)
    : [-75, 95];
  const crossed = props.get('crossed');
  if (crossed && crossed.kind !== 'boolean') {
    failVfx(file, crossed.span, 'true | false', crossed.kind);
  }
  return {
    kind: SLASH_ARC,
    innerRadius,
    outerRadius,
    thetaStartDeg,
    thetaEndDeg,
    ...(props.has('pitch') ? { pitchTwistDeg: asNumber(props.get('pitch')!, file, env) } : {}),
    ...(props.has('segments') ? { segments: asNumber(props.get('segments')!, file, env) } : {}),
    ...(props.has('tip_taper') ? { tipTaper: asNumber(props.get('tip_taper')!, file, env) } : {}),
    ...(crossed?.kind === 'boolean' ? { crossed: crossed.value } : {}),
  };
};

const readRingPrim = (
  props: Map<string, AshfoxExpr>,
  file: string,
  env?: VfxParamEnv,
): VfxPrimitiveSpec => {
  const [innerRadius, outerRadius] = props.has('radius')
    ? asRange(props.get('radius')!, file, env)
    : [4, 14];
  return {
    kind: 'ring',
    innerRadius,
    outerRadius,
    ...(props.has('segments') ? { segments: asNumber(props.get('segments')!, file, env) } : {}),
    ...(props.has('refraction')
      ? { refraction: asNumber(props.get('refraction')!, file, env) }
      : {}),
    ...(props.has('bevel') ? { bevelHeight: asNumber(props.get('bevel')!, file, env) } : {}),
    ...(props.has('ripple_amp')
      ? { rippleAmp: asNumber(props.get('ripple_amp')!, file, env) }
      : {}),
    ...(props.has('ripple_freq')
      ? { rippleFreq: asNumber(props.get('ripple_freq')!, file, env) }
      : {}),
  };
};

const readBeamPrim = (
  props: Map<string, AshfoxExpr>,
  file: string,
  env?: VfxParamEnv,
): VfxPrimitiveSpec => {
  const start: Vec3 = props.has('from') ? asVec3(props.get('from')!, file, env) : [0, 32, 0];
  const end: Vec3 = props.has('to') ? asVec3(props.get('to')!, file, env) : [0, 0, 0];
  const width = props.has('width') ? asNumber(props.get('width')!, file, env) : 3;
  const style = props.has('style')
    ? asChoice(props.get('style')!, ['column', 'lightning'] as const, file, env)
    : 'lightning';
  return {
    kind: 'beam',
    start,
    end,
    width,
    style,
    ...(props.has('jagged') ? { jaggedAmp: asNumber(props.get('jagged')!, file, env) } : {}),
    ...(props.has('forks') ? { forks: asNumber(props.get('forks')!, file, env) } : {}),
    ...(props.has('fork_depth')
      ? { forkDepth: asNumber(props.get('fork_depth')!, file, env) }
      : {}),
    ...(props.has('seed') ? { seed: asNumber(props.get('seed')!, file, env) } : {}),
  };
};

const readRibbonPrim = (
  props: Map<string, AshfoxExpr>,
  file: string,
  env?: VfxParamEnv,
): VfxPrimitiveSpec => ({
  kind: 'ribbon',
  points: props.has('points')
    ? asPointList(props.get('points')!, file, env)
    : ([
        [-6, 4, 0],
        [0, 8, 0],
        [6, 4, 0],
      ] as const),
  widthStart: props.has('width_start') ? asNumber(props.get('width_start')!, file, env) : 3,
  widthEnd: props.has('width_end') ? asNumber(props.get('width_end')!, file, env) : 0.4,
  profile: props.has('profile')
    ? asChoice(props.get('profile')!, ['crossed', 'tube'] as const, file, env)
    : 'crossed',
});

const DOME_SHAPES = ['hemisphere', 'sphere', 'cone', 'torus'] as const;

const readSubdiv = (expr: AshfoxExpr | undefined, file: string, env?: VfxParamEnv): 1 | 2 => {
  if (!expr) return 1;
  const n = asNumber(expr, file, env);
  if (n !== 1 && n !== 2) return failVfx(file, expr.span, '1 | 2', String(n));
  return n;
};

const readDomePrim = (
  props: Map<string, AshfoxExpr>,
  file: string,
  env?: VfxParamEnv,
): VfxPrimitiveSpec => {
  const shape = props.has('shape')
    ? asChoice(props.get('shape')!, DOME_SHAPES, file, env)
    : 'hemisphere';
  return {
    kind: 'dome',
    shape,
    radius: props.has('radius') ? asNumber(props.get('radius')!, file, env) : 10,
    ...(props.has('inner_radius')
      ? { innerRadius: asNumber(props.get('inner_radius')!, file, env) }
      : {}),
    ...(props.has('height') ? { height: asNumber(props.get('height')!, file, env) } : {}),
    subdiv: readSubdiv(props.get('subdiv'), file, env),
  };
};

export { VFX_PRIMITIVES };

export const readVfxPrimitive = (
  kindName: (typeof VFX_PRIMITIVES)[number],
  props: Map<string, AshfoxExpr>,
  file: string,
  env?: VfxParamEnv,
): VfxPrimitiveSpec => {
  if (kindName === SLASH_ARC) return readSlashArc(props, file, env);
  if (kindName === 'flash')
    return {
      kind: kindName,
      radius: props.has('radius') ? asNumber(props.get('radius')!, file, env) : 10,
    };
  if (kindName === 'ring') return readRingPrim(props, file, env);
  if (kindName === 'beam') return readBeamPrim(props, file, env);
  if (kindName === 'ribbon') return readRibbonPrim(props, file, env);
  return readDomePrim(props, file, env);
};

const EMITTER_SHAPES: readonly VfxEmitterShape[] = [
  'point',
  'cone',
  'sphere',
  'ring',
  'box',
  'arc',
];
const SHAPE_ARITY: Readonly<Record<VfxEmitterShape, readonly [number, number]>> = {
  point: [0, 0],
  cone: [0, 2],
  sphere: [0, 1],
  ring: [0, 2],
  box: [3, 3],
  arc: [0, 2],
};

const ANGLE_UNITS: ReadonlySet<AshfoxUnit> = new Set(['degree']);
const LENGTH_UNITS: ReadonlySet<AshfoxUnit> = new Set(['unit']);
type ShapeArgKind = 'angle' | 'length';
/** Documented argument order per shape: cone(angle, radius), arc(sweep, radius), ... */
const SHAPE_ARGS: Readonly<Record<VfxEmitterShape, readonly ShapeArgKind[]>> = {
  point: [],
  cone: ['angle', 'length'],
  sphere: ['length'],
  ring: ['length', 'length'],
  box: ['length', 'length', 'length'],
  arc: ['angle', 'length'],
};

const ringParams = (
  args: readonly number[],
  span: AshfoxExpr['span'],
  file: string,
): VfxEmitterShapeParams => {
  const inner = args[1];
  if (inner !== undefined && (inner < 0 || inner > args[0]!)) {
    failVfx(file, span, 'ring(radius, inner) with 0 <= inner <= radius', String(inner));
  }
  return { radius: args[0]!, ...(inner !== undefined ? { innerRadius: inner } : {}) };
};

const boxParams = (
  args: readonly number[],
  span: AshfoxExpr['span'],
  file: string,
): VfxEmitterShapeParams => {
  const flat = args.find((v) => v <= 0);
  if (flat !== undefined) failVfx(file, span, 'box(x, y, z) with positive sizes', String(flat));
  return { size: [args[0]!, args[1]!, args[2]!] };
};

/** Map authored arguments in documented order; omitted ones resolve in `resolveEmitterShape`. */
const shapeParams = (
  shape: VfxEmitterShape,
  args: readonly number[],
  span: AshfoxExpr['span'],
  file: string,
): VfxEmitterShapeParams | undefined => {
  if (args.length === 0) return undefined;
  if (shape === 'cone') {
    return { angleDeg: args[0]!, ...(args[1] !== undefined ? { radius: args[1] } : {}) };
  }
  if (shape === 'sphere') return { radius: args[0]! };
  if (shape === 'ring') return ringParams(args, span, file);
  if (shape === 'arc') {
    return { sweepDeg: args[0]!, ...(args[1] !== undefined ? { radius: args[1] } : {}) };
  }
  return boxParams(args, span, file);
};

const readEmitterShape = (
  expr: AshfoxExpr | undefined,
  file: string,
  env?: VfxParamEnv,
): {
  readonly shape: VfxEmitterShape;
  readonly params?: VfxEmitterShapeParams;
} => {
  if (!expr) return { shape: 'cone' };
  if (expr.kind === 'path') {
    const shape = asChoice(expr, EMITTER_SHAPES, file, env);
    if (SHAPE_ARITY[shape][0] > 0) failVfx(file, expr.span, `${shape}(...) arguments`, shape);
    return { shape };
  }
  if (expr.kind !== 'call') return failVfx(file, expr.span, 'emitter shape', expr.kind);
  const shape = assertClosedChoice(
    expr.callee,
    EMITTER_SHAPES,
    file,
    expr.span,
    'emitter shape',
    failVfx,
  );
  const [min, max] = SHAPE_ARITY[shape];
  if (expr.args.length < min || expr.args.length > max) {
    failVfx(file, expr.span, `${shape} with ${min}..${max} arguments`, String(expr.args.length));
  }
  const args = expr.args.map((a, i) =>
    SHAPE_ARGS[shape][i] === 'angle'
      ? asNumberIn(a, ANGLE_UNITS, `${shape} angle in deg`, file, env)
      : asNumberIn(a, LENGTH_UNITS, `${shape} length in u`, file, env),
  );
  const params = shapeParams(shape, args, expr.span, file);
  return params ? { shape, params } : { shape };
};

const readTurbulence = (expr: AshfoxExpr | undefined, file: string, env?: VfxParamEnv) => {
  if (!expr) return undefined;
  if (expr.kind !== 'call' || expr.callee !== 'curl' || expr.args.length > 2) {
    return failVfx(
      file,
      expr.span,
      'curl(freq, amp)',
      expr.kind === 'call' ? expr.callee : expr.kind,
    );
  }
  return {
    mode: 'curl' as const,
    freq: expr.args[0] ? asNumber(expr.args[0], file, env) : 1.5,
    amp: expr.args[1] ? asNumber(expr.args[1], file, env) : 5,
  };
};

const readVortex = (block: AshfoxNamedBlock | undefined, file: string, env?: VfxParamEnv) => {
  if (!block) return undefined;
  const v = readVfxBlock(block.block, file, ['vortex']).props;
  return {
    axis: (v.has('axis') ? asVec3(v.get('axis')!, file, env) : [0, 1, 0]) as Vec3,
    center: (v.has('at') ? asVec3(v.get('at')!, file, env) : [0, 4, 0]) as Vec3,
    strength: v.has('strength') ? asNumber(v.get('strength')!, file, env) : 6,
    ...(v.has('radial_pull') ? { radialPull: asNumber(v.get('radial_pull')!, file, env) } : {}),
  };
};

const readGround = (block: AshfoxNamedBlock | undefined, file: string, env?: VfxParamEnv) => {
  if (!block) return undefined;
  const g = readVfxBlock(block.block, file, ['ground']).props;
  return {
    y: g.has('at') ? asNumber(g.get('at')!, file, env) : 0,
    bounce: g.has('bounce') ? asNumber(g.get('bounce')!, file, env) : 0.45,
    friction: g.has('friction') ? asNumber(g.get('friction')!, file, env) : 0.7,
  };
};

export const VFX_BLENDS: readonly VfxBlendMode[] = ['additive', 'blend'];

const readBlendMode = (
  expr: AshfoxExpr | undefined,
  file: string,
  env?: VfxParamEnv,
): VfxBlendMode | undefined => (expr ? asChoice(expr, VFX_BLENDS, file, env) : undefined);

function readSecondary(expr: AshfoxExpr, file: string, env?: VfxParamEnv) {
  if (
    expr.kind !== 'call' ||
    expr.args.length !== 1 ||
    (expr.callee !== 'collision' && expr.callee !== 'death')
  )
    return failVfx(file, expr.span, 'collision(count) or death(count)', expr.kind);
  return { trigger: expr.callee, count: asNumber(expr.args[0]!, file, env) } as const;
}

const readEmitterOptional = (
  props: Map<string, AshfoxExpr>,
  groundBlock: AshfoxNamedBlock | undefined,
  vortexBlock: AshfoxNamedBlock | undefined,
  file: string,
  env?: VfxParamEnv,
) => {
  const turbulence = readTurbulence(props.get('turbulence'), file, env);
  const vortex = readVortex(vortexBlock, file, env);
  const ground = readGround(groundBlock, file, env);
  const blendMode = readBlendMode(props.get('blend'), file, env);
  return {
    ...(turbulence ? { turbulence } : {}),
    ...(vortex ? { vortex } : {}),
    ...(ground ? { ground } : {}),
    ...(props.has('secondary')
      ? { secondary: readSecondary(props.get('secondary')!, file, env) }
      : {}),
    ...(blendMode ? { blendMode } : {}),
  };
};

const numOr = (
  props: Map<string, AshfoxExpr>,
  key: string,
  fallback: number,
  file: string,
  env?: VfxParamEnv,
): number => (props.has(key) ? asNumber(props.get(key)!, file, env) : fallback);

const PARTICLES: readonly VfxParticleShape[] = [
  'voxel_cube',
  'chip',
  'shard',
  'puff',
  'cross_card',
];

const DEFAULT_SIZE_CURVE = [
  { t: 0, value: 1 },
  { t: 1, value: 0 },
] as const;

export const readVfxEmitter = (
  stmt: VfxDeclaration,
  file: string,
  textures: VfxTextureLookup,
  env?: VfxParamEnv,
): VfxEmitterSpec | null => {
  const id = stmt.name ?? failVfx(file, stmt.span, 'emitter id', 'anonymous');
  if (stmt.typeRef !== 'voxel_burst') {
    failVfx(file, stmt.span, 'emitter type voxel_burst', stmt.typeRef ?? '', ['voxel_burst']);
  }
  const { props, blocks } = readVfxBlock(
    stmt.block,
    file,
    ['emitter'],
    ['ground', 'vortex', 'texture'],
  );
  const ground = blocks.get('ground')?.at(-1)?.stmt;
  const vortex = blocks.get('vortex')?.at(-1)?.stmt;
  const [startTime, endTime] = props.has('time')
    ? asRange(props.get('time')!, file, env)
    : [0, 0.5];
  const { shape, params } = readEmitterShape(props.get('shape'), file, env);
  const [speedMin, speedMax] = props.has('speed')
    ? asRange(props.get('speed')!, file, env)
    : [8, 18];
  const [lifeMin, lifeMax] = props.has('life')
    ? asRange(props.get('life')!, file, env)
    : [0.25, 0.55];
  const sizeExpr = props.get('size_over_life');
  const colorExpr = props.get('color_over_life');
  const stretchExpr = props.get('velocity_stretch');
  const spinExpr = props.get('spin_speed');
  const particleExpr = props.get('particle');
  const optional = readEmitterOptional(props, ground, vortex, file, env);
  const authored = blocks.get('texture');
  const texture =
    authored &&
    readLayerTexture(
      '',
      authored,
      optional.blendMode ?? 'blend',
      { stmt, file },
      { env, textures },
    );
  if (texture === null) return null;
  return {
    id,
    startTime,
    endTime,
    ...readEmission(props, file, env),
    seed: numOr(props, 'seed', 42, file, env),
    count: numOr(props, 'count', 20, file, env),
    shape,
    ...(params ? { shapeParams: params } : {}),
    particle: particleExpr ? asChoice(particleExpr, PARTICLES, file, env) : 'shard',
    speedMin,
    speedMax,
    lifeMin,
    lifeMax,
    gravity: numOr(props, 'gravity', -20, file, env),
    drag: numOr(props, 'drag', 1.0, file, env),
    sizeOverLife: sizeExpr ? asNumberCurve(sizeExpr, file, env) : [...DEFAULT_SIZE_CURVE],
    colorOverLife: colorExpr ? asColorRoleList(colorExpr, file, env) : ['core', 'mid', 'edge'],
    ...(stretchExpr ? { velocityStretch: asNumber(stretchExpr, file, env) } : {}),
    ...(spinExpr ? { spinSpeedDeg: asNumber(spinExpr, file, env) } : {}),
    ...optional,
    ...(texture ? { texture } : {}),
    ...(props.has('frame_size') ? { frameSize: numOr(props, 'frame_size', 64, file, env) } : {}),
  };
};
