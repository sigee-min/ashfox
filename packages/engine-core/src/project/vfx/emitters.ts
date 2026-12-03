import type { Vec3 } from '../../model/identity';
import type {
  VfxBlendMode,
  VfxEmitterShape,
  VfxEmitterShapeParams,
  VfxEmitterSpec,
  VfxParticleShape,
  VfxPrimitiveSpec,
} from '../../vfx/contract';
import type { AshfoxExpr, AshfoxNamedBlock } from '../program/syntax/blockAst';
import { assertClosedChoice } from '../program/syntax/blockLowering';
import {
  asChoice,
  asColorRoleList,
  asNumber,
  asNumberCurve,
  asPointList,
  asRange,
  asVec3,
  failVfx,
  type VfxParamEnv,
} from './expr';
import { readVfxBlock } from './keys';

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
    kind: 'slash_arc',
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
  const start: Vec3 = props.has('start') ? asVec3(props.get('start')!, file, env) : [0, 32, 0];
  const end: Vec3 = props.has('end') ? asVec3(props.get('end')!, file, env) : [0, 0, 0];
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

export const VFX_PRIMITIVES = ['slash_arc', 'ribbon', 'ring', 'beam', 'dome'] as const;

export const readVfxPrimitive = (
  kindName: (typeof VFX_PRIMITIVES)[number],
  props: Map<string, AshfoxExpr>,
  file: string,
  env?: VfxParamEnv,
): VfxPrimitiveSpec => {
  if (kindName === 'slash_arc') return readSlashArc(props, file, env);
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

const shapeParams = (shape: VfxEmitterShape, args: readonly number[]): VfxEmitterShapeParams => {
  if (shape === 'cone') return { angleDeg: args[0] ?? 45, radius: args[1] ?? 2 };
  if (shape === 'sphere') return { radius: args[0] ?? 4 };
  if (shape === 'ring') {
    return { radius: args[0] ?? 4, ...(args[1] !== undefined ? { innerRadius: args[1] } : {}) };
  }
  if (shape === 'arc') return { sweepDeg: args[0] ?? 180, radius: args[1] ?? 4 };
  return { size: [args[0]!, args[1]!, args[2]!] };
};

const readEmitterShape = (
  expr: AshfoxExpr | undefined,
  file: string,
  env?: VfxParamEnv,
): { readonly shape: VfxEmitterShape; readonly params?: VfxEmitterShapeParams } => {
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
  if (shape === 'point') return { shape };
  return {
    shape,
    params: shapeParams(
      shape,
      expr.args.map((a) => asNumber(a, file, env)),
    ),
  };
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
    center: (v.has('center') ? asVec3(v.get('center')!, file, env) : [0, 4, 0]) as Vec3,
    strength: v.has('strength') ? asNumber(v.get('strength')!, file, env) : 6,
    ...(v.has('radial_pull') ? { radialPull: asNumber(v.get('radial_pull')!, file, env) } : {}),
  };
};

const readGround = (block: AshfoxNamedBlock | undefined, file: string, env?: VfxParamEnv) => {
  if (!block) return undefined;
  const g = readVfxBlock(block.block, file, ['ground']).props;
  return {
    y: g.has('y') ? asNumber(g.get('y')!, file, env) : 0,
    bounce: g.has('bounce') ? asNumber(g.get('bounce')!, file, env) : 0.45,
    friction: g.has('friction') ? asNumber(g.get('friction')!, file, env) : 0.7,
  };
};

export const VFX_BLENDS: readonly VfxBlendMode[] = ['additive', 'blend', 'premul'];

const readBlendMode = (
  expr: AshfoxExpr | undefined,
  file: string,
  env?: VfxParamEnv,
): VfxBlendMode | undefined => (expr ? asChoice(expr, VFX_BLENDS, file, env) : undefined);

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

const PARTICLES: readonly VfxParticleShape[] = ['voxel_cube', 'shard', 'puff', 'cross_card'];

const DEFAULT_SIZE_CURVE = [
  { t: 0, value: 1 },
  { t: 1, value: 0 },
] as const;

export const readVfxEmitter = (
  stmt: AshfoxNamedBlock,
  file: string,
  env?: VfxParamEnv,
): VfxEmitterSpec => {
  const id = stmt.name ?? failVfx(file, stmt.span, 'emitter id', 'anonymous');
  if (stmt.typeRef !== 'voxel_burst') {
    failVfx(file, stmt.span, 'emitter type voxel_burst', stmt.typeRef ?? '', ['voxel_burst']);
  }
  const { props, blocks } = readVfxBlock(stmt.block, file, ['emitter'], ['ground', 'vortex']);
  const ground = blocks.get('ground');
  const vortex = blocks.get('vortex');
  const [startTime, endTime] = props.has('at') ? asRange(props.get('at')!, file, env) : [0, 0.5];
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
  return {
    id,
    startTime,
    endTime,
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
    ...readEmitterOptional(props, ground, vortex, file, env),
  };
};
