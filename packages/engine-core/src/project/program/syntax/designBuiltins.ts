import type { AshfoxExpr, AshfoxUnit } from './blockAst';
import { decodeUnitNumber } from './blockLowering';

export type BuiltinEvalValue =
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'color'; readonly value: string }
  | {
      readonly kind: 'number';
      readonly numerator: bigint;
      readonly denominator: bigint;
      readonly unit: AshfoxUnit;
    }
  | { readonly kind: 'tuple'; readonly items: readonly BuiltinEvalValue[] };

export type BuiltinNumberEval = Extract<BuiltinEvalValue, { readonly kind: 'number' }>;
export type BuiltinTupleEval = Extract<BuiltinEvalValue, { readonly kind: 'tuple' }>;

export const NUMERIC_DESIGN_BUILTINS: ReadonlySet<string> = new Set(['abs', 'min', 'max', 'clamp']);

type MakeNumberFn = (
  numerator: bigint,
  denominator: bigint,
  unit: AshfoxUnit,
  rawUnit?: string,
) => BuiltinNumberEval | null;

const isNum = (val: BuiltinEvalValue | undefined): val is BuiltinNumberEval =>
  val?.kind === 'number';

const isVec3OfUnit = (
  val: BuiltinEvalValue | undefined,
  unit: AshfoxUnit,
): val is BuiltinTupleEval & {
  readonly items: readonly [BuiltinNumberEval, BuiltinNumberEval, BuiltinNumberEval];
} =>
  val?.kind === 'tuple' &&
  val.items.length === 3 &&
  val.items.every((item) => item.kind === 'number' && item.unit === unit);

const compareNum = (a: BuiltinNumberEval, b: BuiltinNumberEval): number => {
  const diff = a.numerator * b.denominator - b.numerator * a.denominator;
  return diff < 0n ? -1 : diff > 0n ? 1 : 0;
};

const evalMinMax = (kind: 'min' | 'max', nums: readonly BuiltinNumberEval[]): BuiltinNumberEval => {
  let picked = nums[0]!;
  for (const item of nums.slice(1)) {
    const cmp = compareNum(item, picked);
    if (kind === 'min' ? cmp < 0 : cmp > 0) picked = item;
  }
  return picked;
};

const evalNumericBuiltin = (
  callee: 'abs' | 'min' | 'max' | 'clamp',
  args: readonly BuiltinEvalValue[],
  makeNumber: MakeNumberFn,
): BuiltinEvalValue | null => {
  const validCount =
    callee === 'abs'
      ? args.length === 1
      : callee === 'clamp'
        ? args.length === 3
        : args.length >= 1;
  if (!validCount || !args.every(isNum)) return null;
  const nums = args as readonly BuiltinNumberEval[];
  const unit = nums[0]!.unit;
  if (nums.some((item) => item.unit !== unit)) return null;
  if (callee === 'abs') {
    const first = nums[0]!;
    return makeNumber(
      first.numerator < 0n ? -first.numerator : first.numerator,
      first.denominator,
      unit,
    );
  }
  if (callee === 'clamp') {
    const [target, lo, hi] = nums as [BuiltinNumberEval, BuiltinNumberEval, BuiltinNumberEval];
    return compareNum(target, lo) < 0 ? lo : compareNum(target, hi) > 0 ? hi : target;
  }
  return evalMinMax(callee, nums);
};

const evalVecBuiltin = (
  arity: 2 | 3,
  args: readonly BuiltinEvalValue[],
): BuiltinEvalValue | null => {
  if (args.length !== arity || !args.every(isNum)) return null;
  const unit = args[0]!.unit;
  if (unit === 'plain' || args.some((item) => item.unit !== unit)) return null;
  return { kind: 'tuple', items: args };
};

const evalTexelsBuiltin = (
  args: readonly BuiltinEvalValue[],
  makeNumber: MakeNumberFn,
): BuiltinEvalValue | null => {
  const [point, ppu] = args;
  if (args.length !== 2 || !isNum(point) || !isNum(ppu)) return null;
  if (point.unit !== 'unit' || point.numerator < 0n) return null;
  if (ppu.unit !== 'plain' || ppu.denominator !== 1n || ppu.numerator <= 0n) return null;
  const res = makeNumber(point.numerator * ppu.numerator, point.denominator, 'texel');
  return res?.denominator === 1n ? res : null;
};

const evalMirrorBuiltin = (
  axis: 0 | 1 | 2,
  args: readonly BuiltinEvalValue[],
  makeNumber: MakeNumberFn,
): BuiltinEvalValue | null => {
  const [point, plane] = args;
  if (args.length !== 2 || !isVec3OfUnit(point, 'unit') || !isNum(plane) || plane.unit !== 'unit') {
    return null;
  }
  const items: BuiltinEvalValue[] = [];
  for (let i = 0; i < 3; i += 1) {
    if (i !== axis) {
      items.push(point.items[i]!);
      continue;
    }
    const p = point.items[i]!;
    const reflected = makeNumber(
      2n * plane.numerator * p.denominator - p.numerator * plane.denominator,
      plane.denominator * p.denominator,
      'unit',
    );
    if (!reflected) return null;
    items.push(reflected);
  }
  return { kind: 'tuple', items };
};

const evalBoxOriginBuiltin = (
  args: readonly BuiltinEvalValue[],
  makeNumber: MakeNumberFn,
): BuiltinEvalValue | null => {
  const [point, size, align] = args;
  if (
    args.length !== 3 ||
    !isVec3OfUnit(point, 'unit') ||
    !isVec3OfUnit(size, 'unit') ||
    !isVec3OfUnit(align, 'ratio')
  ) {
    return null;
  }
  const items: BuiltinEvalValue[] = [];
  for (let i = 0; i < 3; i += 1) {
    const p = point.items[i]!;
    const s = size.items[i]!;
    const a = align.items[i]!;
    if (s.numerator <= 0n || a.numerator < 0n || a.numerator > a.denominator) return null;
    const coord = makeNumber(
      p.numerator * s.denominator * a.denominator - s.numerator * a.numerator * p.denominator,
      p.denominator * s.denominator * a.denominator,
      'unit',
    );
    if (!coord) return null;
    items.push(coord);
  }
  return { kind: 'tuple', items };
};

/** Evaluates supported Ashfox built-in calls inside `design` fields and `check` expressions. */
export const evalDesignBuiltinCall = (
  callee: string,
  args: readonly BuiltinEvalValue[],
  makeNumber: MakeNumberFn,
): BuiltinEvalValue | null => {
  if (NUMERIC_DESIGN_BUILTINS.has(callee)) {
    return evalNumericBuiltin(callee as 'abs' | 'min' | 'max' | 'clamp', args, makeNumber);
  }
  if (callee === 'vec2' || callee === 'vec3') {
    return evalVecBuiltin(callee === 'vec2' ? 2 : 3, args);
  }
  if (callee === 'texels') return evalTexelsBuiltin(args, makeNumber);
  if (callee === 'mirror_x') return evalMirrorBuiltin(0, args, makeNumber);
  if (callee === 'mirror_y') return evalMirrorBuiltin(1, args, makeNumber);
  if (callee === 'mirror_z') return evalMirrorBuiltin(2, args, makeNumber);
  if (callee === 'box_origin') return evalBoxOriginBuiltin(args, makeNumber);
  return null;
};

/** Evaluates vector axis member access (`.x`, `.y`, `.z`) inside `design` expressions. */
export const evalDesignMember = (
  obj: BuiltinEvalValue,
  member: string,
): BuiltinEvalValue | null => {
  if (obj.kind !== 'tuple') return null;
  const idx = member === 'x' ? 0 : member === 'y' ? 1 : member === 'z' ? 2 : -1;
  return idx >= 0 && idx < obj.items.length ? (obj.items[idx] ?? null) : null;
};

const lowerDesignNumber = (
  expr: Extract<AshfoxExpr, { readonly kind: 'number' }>,
  sign = 1,
): number | undefined => {
  const decoded = decodeUnitNumber(expr, 'any');
  return decoded.ok ? decoded.value * sign : undefined;
};

const lowerDesignMap = (
  entries: readonly { readonly key: string; readonly value: AshfoxExpr }[],
  depth: number,
): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const entry of entries) {
    const val = lowerDesignValue(entry.value, depth + 1);
    if (val !== undefined) out[entry.key] = val;
  }
  return out;
};

/** Lowers an exported `design` AST value without imposing domain-specific unit errors. */
export const lowerDesignValue = (expr: AshfoxExpr, depth = 0): unknown => {
  if (depth > 16) return undefined;
  switch (expr.kind) {
    case 'number':
      return lowerDesignNumber(expr);
    case 'unary':
      return expr.operand.kind === 'number'
        ? lowerDesignNumber(expr.operand, expr.operator === '-' ? -1 : 1)
        : undefined;
    case 'string':
    case 'color':
    case 'boolean':
    case 'path':
      return expr.value;
    case 'tuple':
    case 'list': {
      const items = expr.elements.map((elem) => lowerDesignValue(elem, depth + 1));
      return items.some((item) => item === undefined) ? undefined : items;
    }
    case 'map':
      return lowerDesignMap(expr.entries, depth);
    default:
      return undefined;
  }
};
