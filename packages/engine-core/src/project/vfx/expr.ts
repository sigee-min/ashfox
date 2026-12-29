import { evaluateNumeric } from '../program/syntax/exprCore';
import { readLiteral } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../model/identity';
import type {
  AshfoxExpr,
  AshfoxNumberExpr,
  AshfoxTransitionStep,
  AshfoxUnit,
} from '../program/syntax/blockAst';
import {
  assertClosedChoice,
  createDomainFail,
  decodeSignedNumber,
  readVec3,
} from '../program/syntax/blockLowering';
import type { VfxCurveEasing, VfxLifeStop, VfxPaletteRole } from '../../vfx/contract';
import { VfxInputError } from './contract';
import type { VfxBlockFieldTable, VfxFieldDecoder } from './schema';

export const failVfx = createDomainFail('vfx.syntax', 'vfx', (detail) => {
  throw new VfxInputError(detail);
});

export type VfxParamEnv = ReadonlyMap<string, AshfoxExpr>;

const resolveExprRef = (expr: AshfoxExpr, env?: VfxParamEnv, depth = 0): AshfoxExpr => {
  if (!env || depth > 16) return expr;
  if (expr.kind === 'path' && env.has(expr.value)) {
    return resolveExprRef(env.get(expr.value)!, env, depth + 1);
  }
  return expr;
};

export const asNumber = (expr: AshfoxExpr, file: string, env?: VfxParamEnv, depth = 0): number => {
  if (depth > 16) return failVfx(file, expr.span, 'bounded expression', 'deep recursion');
  const resolved = resolveExprRef(expr, env, depth);
  return (
    evaluateNumeric(resolved, {
      literal: (n) => {
        const value = decodeSignedNumber(n, 'any');
        return value.ok ? value.value : failVfx(file, n.span, 'number', value.actual);
      },
      reference: (key) => {
        const value = env?.get(key);
        return value
          ? asNumber(value, file, env, depth + 1)
          : failVfx(file, expr.span, 'number', key);
      },
      fail: (reason) => failVfx(file, expr.span, 'non-zero divisor', reason),
    }) ?? failVfx(file, expr.span, 'number', resolved.kind)
  );
};

const collectUnits = (
  expr: AshfoxExpr,
  env: VfxParamEnv | undefined,
  out: AshfoxNumberExpr[],
  depth = 0,
): void => {
  if (depth > 16) return;
  const resolved = resolveExprRef(expr, env, depth);
  if (resolved.kind === 'number') out.push(resolved);
  else if (resolved.kind === 'unary') collectUnits(resolved.operand, env, out, depth + 1);
  else if (resolved.kind === 'binary') {
    collectUnits(resolved.left, env, out, depth + 1);
    collectUnits(resolved.right, env, out, depth + 1);
  }
};

/**
 * A number whose literals carry only `units` (or no unit), so an argument in
 * the wrong slot (`arc(4u, 90deg)`) is a diagnostic instead of a silent swap.
 */
export const asNumberIn = (
  expr: AshfoxExpr,
  units: ReadonlySet<AshfoxUnit>,
  expected: string,
  file: string,
  env?: VfxParamEnv,
): number => {
  const leaves: AshfoxNumberExpr[] = [];
  collectUnits(expr, env, leaves);
  const bad = leaves.find((leaf) => leaf.unit !== 'plain' && !units.has(leaf.unit));
  if (bad) return failVfx(file, bad.span, expected, `${bad.text}${bad.rawUnit}`);
  return asNumber(expr, file, env);
};

export const asName = (expr: AshfoxExpr, file: string, env?: VfxParamEnv): string => {
  const resolved = resolveExprRef(expr, env);
  if (resolved.kind === 'path') return resolved.value;
  if (resolved.kind === 'string') return resolved.value;
  return failVfx(file, resolved.span, 'identifier', resolved.kind);
};

export const asChoice = <T extends string>(
  expr: AshfoxExpr,
  allowed: readonly T[],
  file: string,
  env?: VfxParamEnv,
): T => {
  const value = asName(expr, file, env);
  const result = readLiteral(
    { kind: 'enum', values: allowed },
    { kind: 'path', value, span: expr.span },
  );
  if (!result.value) return failVfx(file, expr.span, allowed.join(' | '), value, allowed);
  return result.value.value as T;
};
/** VFX palettes carry opaque #rrggbb only; alpha comes from alpha curves, not palette hex. */
export const VFX_HEX = /^#[0-9a-f]{6}$/i;

export const asColor = (expr: AshfoxExpr, file: string, env?: VfxParamEnv): string => {
  const resolved = resolveExprRef(expr, env);
  if (resolved.kind !== 'color')
    return failVfx(file, resolved.span, '#rrggbb color', resolved.kind);
  if (!VFX_HEX.test(resolved.value)) {
    return failVfx(file, resolved.span, 'opaque #rrggbb VFX palette color', resolved.value);
  }
  return resolved.value;
};

export const asSize = (
  expr: AshfoxExpr,
  file: string,
  env?: VfxParamEnv,
): readonly [number, number] => {
  const v = resolveExprRef(expr, env);
  if (v.kind !== 'tuple' || v.elements.length !== 2)
    return failVfx(file, v.span, '(width, height)', v.kind);
  return [asNumber(v.elements[0]!, file, env), asNumber(v.elements[1]!, file, env)];
};
const asVec3 = (expr: AshfoxExpr, file: string, env?: VfxParamEnv): Vec3 => {
  const resolved = resolveExprRef(expr, env);
  return readVec3(
    resolved.kind === 'tuple' ? resolved.elements : null,
    (el: AshfoxExpr) => asNumber(el, file, env),
    () => failVfx(file, resolved.span, '3-element tuple', resolved.kind),
  );
};

const asPointList = (expr: AshfoxExpr, file: string, env?: VfxParamEnv): readonly Vec3[] => {
  const resolved = resolveExprRef(expr, env);
  if (resolved.kind !== 'list')
    return failVfx(file, resolved.span, 'list of points', resolved.kind);
  return Object.freeze(resolved.elements.map((el) => asVec3(el, file, env)));
};

const asRange = (expr: AshfoxExpr, file: string, env?: VfxParamEnv): readonly [number, number] => {
  const resolved = resolveExprRef(expr, env);
  if (resolved.kind === 'range') {
    return [asNumber(resolved.min, file, env), asNumber(resolved.max, file, env)];
  }
  const single = asNumber(resolved, file, env);
  return [single, single];
};

const EASINGS: readonly VfxCurveEasing[] = ['linear', 'ease_out', 'ease_in', 'ease_in_out', 'snap'];

const asNumberCurve = (
  expr: AshfoxExpr,
  file: string,
  env?: VfxParamEnv,
): readonly VfxLifeStop<number>[] => {
  const resolved = resolveExprRef(expr, env);
  if (resolved.kind === 'transition') {
    const n = Math.max(1, resolved.steps.length - 1);
    return Object.freeze(
      resolved.steps.map((step: AshfoxTransitionStep, idx: number) => ({
        t: Number((idx / n).toFixed(4)),
        value: asNumber(step.value, file, env),
        ...(step.easing
          ? {
              easing: assertClosedChoice(
                step.easing.name,
                EASINGS,
                file,
                step.easing.span,
                EASINGS.join(' | '),
                failVfx,
              ),
            }
          : {}),
      })),
    );
  }
  const single = asNumber(resolved, file, env);
  return Object.freeze([
    { t: 0, value: single },
    { t: 1, value: single },
  ]);
};

const VALID_ROLES = new Set<VfxPaletteRole>(['core', 'mid', 'edge', 'smoke']);

export const asPaletteRole = (expr: AshfoxExpr, file: string, env?: VfxParamEnv): VfxPaletteRole =>
  assertClosedChoice(
    asName(expr, file, env),
    VALID_ROLES,
    file,
    expr.span,
    'core | mid | edge | smoke',
    failVfx,
  );

const asColorRoleList = (
  expr: AshfoxExpr,
  file: string,
  env?: VfxParamEnv,
): readonly VfxPaletteRole[] => {
  const resolved = resolveExprRef(expr, env);
  if (resolved.kind === 'transition') {
    // Color stages switch by step; an easing token would be a silent no-op.
    return Object.freeze(
      resolved.steps.map((s) =>
        s.easing
          ? failVfx(file, s.easing.span, 'no easing on color stages', s.easing.name)
          : asPaletteRole(s.value, file, env),
      ),
    );
  }
  if (resolved.kind === 'list') {
    return Object.freeze(resolved.elements.map((e) => asPaletteRole(e, file, env)));
  }
  return Object.freeze([asPaletteRole(resolved, file, env)]);
};

const decodeVfxField = (
  kind: Exclude<VfxFieldDecoder, 'skip'>,
  expr: AshfoxExpr,
  file: string,
  env?: VfxParamEnv,
): unknown => {
  if (Array.isArray(kind)) return asChoice(expr, kind, file, env);
  switch (kind) {
    case 'num':
      return asNumber(expr, file, env);
    case 'bool': {
      const resolved = resolveExprRef(expr, env);
      return resolved.kind === 'boolean'
        ? resolved.value
        : failVfx(file, resolved.span, 'true | false', resolved.kind);
    }
    case 'vec3':
      return asVec3(expr, file, env);
    case 'range':
      return asRange(expr, file, env);
    case 'points':
      return asPointList(expr, file, env);
    case 'curve':
      return asNumberCurve(expr, file, env);
    case 'role':
      return asPaletteRole(expr, file, env);
    case 'roles':
      return asColorRoleList(expr, file, env);
    case 'subdiv': {
      const n = asNumber(expr, file, env);
      return n === 1 || n === 2 ? n : failVfx(file, expr.span, '1 | 2', String(n));
    }
  }
};

export const readVfxProps = (
  props: ReadonlyMap<string, AshfoxExpr>,
  table: VfxBlockFieldTable,
  file: string,
  env?: VfxParamEnv,
): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [key, { kind, to, fallback }] of Object.entries(table)) {
    if (kind === 'skip') continue;
    const expr = props.get(key);
    if (!expr && fallback === undefined) continue;
    const value = expr
      ? decodeVfxField(kind, expr, file, env)
      : Array.isArray(fallback)
        ? [...fallback]
        : fallback;
    if (Array.isArray(to)) {
      const [a, b] = value as readonly [unknown, unknown];
      out[to[0]] = a;
      out[to[1]] = b;
    } else {
      out[(to as string | undefined) ?? key] = value;
    }
  }
  return out;
};
