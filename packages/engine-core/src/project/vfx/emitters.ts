import { readLayerTexture, type VfxTextureLookup } from './texture';
import {
  VFX_PRIMITIVES,
  type VfxBlendMode,
  type VfxEmitterShape,
  type VfxEmitterShapeParams,
  type VfxEmitterSpec,
  type VfxPrimitiveSpec,
} from '../../vfx/contract';
import type { AshfoxExpr, AshfoxNamedBlock, AshfoxUnit } from '../program/syntax/blockAst';
import { assertClosedChoice } from '../program/syntax/blockLowering';
import { asChoice, asNumber, asNumberIn, failVfx, readVfxProps, type VfxParamEnv } from './expr';
import { readVfxBlock, type VfxDeclaration } from './declarations';
import { VFX_BLENDS, VFX_FIELD_SPECS } from './schema';

export { VFX_PRIMITIVES };

export const readVfxPrimitive = (
  kind: (typeof VFX_PRIMITIVES)[number],
  props: Map<string, AshfoxExpr>,
  file: string,
  env?: VfxParamEnv,
): VfxPrimitiveSpec =>
  ({
    kind,
    ...readVfxProps(props, VFX_FIELD_SPECS[kind], file, env),
  }) as VfxPrimitiveSpec;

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
const EMITTER_SHAPES = Object.keys(SHAPE_ARGS) as VfxEmitterShape[];
const shapeMinArity = (shape: VfxEmitterShape) => (shape === 'box' ? 3 : 0);

const shapeParams = (
  shape: VfxEmitterShape,
  args: readonly number[],
  span: AshfoxExpr['span'],
  file: string,
): VfxEmitterShapeParams | undefined => {
  if (args.length === 0) return undefined;
  if (shape === 'cone') {
    return {
      angleDeg: args[0]!,
      ...(args[1] !== undefined ? { radius: args[1] } : {}),
    };
  }
  if (shape === 'sphere') return { radius: args[0]! };
  if (shape === 'ring') {
    const inner = args[1];
    if (inner !== undefined && (inner < 0 || inner > args[0]!)) {
      failVfx(file, span, 'ring(radius, inner) with 0 <= inner <= radius', String(inner));
    }
    return {
      radius: args[0]!,
      ...(inner !== undefined ? { innerRadius: inner } : {}),
    };
  }
  if (shape === 'arc') {
    return {
      sweepDeg: args[0]!,
      ...(args[1] !== undefined ? { radius: args[1] } : {}),
    };
  }
  const flat = args.find((v) => v <= 0);
  if (flat !== undefined) failVfx(file, span, 'box(x, y, z) with positive sizes', String(flat));
  return { size: [args[0]!, args[1]!, args[2]!] };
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
    if (shapeMinArity(shape) > 0) failVfx(file, expr.span, `${shape}(...) arguments`, shape);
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
  const [min, max] = [shapeMinArity(shape), SHAPE_ARGS[shape].length];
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

const readSecondary = (expr: AshfoxExpr, file: string, env?: VfxParamEnv) => {
  if (
    expr.kind !== 'call' ||
    expr.args.length !== 1 ||
    (expr.callee !== 'collision' && expr.callee !== 'death')
  )
    return failVfx(file, expr.span, 'collision(count) or death(count)', expr.kind);
  return {
    trigger: expr.callee,
    count: asNumber(expr.args[0]!, file, env),
  } as const;
};

const readSubBlock = (
  block: AshfoxNamedBlock | undefined,
  kind: 'vortex' | 'ground',
  file: string,
  env?: VfxParamEnv,
) =>
  block
    ? readVfxProps(readVfxBlock(block.block, file, [kind]).props, VFX_FIELD_SPECS[kind], file, env)
    : undefined;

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
  const { shape, params } = readEmitterShape(props.get('shape'), file, env);
  const blend = props.get('blend');
  const blendMode: VfxBlendMode = blend ? asChoice(blend, VFX_BLENDS, file, env) : 'additive';
  const authored = blocks.get('texture');
  const texture =
    authored && readLayerTexture('', authored, blendMode, { stmt, file }, { env, textures });
  if (texture === null) return null;
  const turbulence = readTurbulence(props.get('turbulence'), file, env);
  const vortex = readSubBlock(blocks.get('vortex')?.at(-1)?.stmt, 'vortex', file, env);
  const ground = readSubBlock(blocks.get('ground')?.at(-1)?.stmt, 'ground', file, env);
  const secondary = props.has('secondary')
    ? readSecondary(props.get('secondary')!, file, env)
    : undefined;
  return {
    id,
    ...readVfxProps(props, VFX_FIELD_SPECS.emitter, file, env),
    shape,
    ...(params ? { shapeParams: params } : {}),
    ...(turbulence ? { turbulence } : {}),
    ...(vortex ? { vortex } : {}),
    ...(ground ? { ground } : {}),
    ...(secondary ? { secondary } : {}),
    ...(texture ? { texture } : {}),
  } as VfxEmitterSpec;
};
