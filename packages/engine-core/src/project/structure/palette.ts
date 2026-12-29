import type { AshfoxExpr } from '../program/syntax/blockAst';
import { StructureInputError, type StructurePaletteEntry } from './contract';
import { exprToNumber, failAst } from './grammar';
import { parseBlockState } from './literal';
import { toBlockState, type BlockState } from './block';

const quoted = (file: string, expr: Extract<AshfoxExpr, { kind: 'string' }>): never => {
  const { name, properties } = parseBlockState(expr.value);
  const id = toBlockState({ name, properties }).block;
  const args = Object.entries(properties).map(([k, v]) => k + ' = ' + v);
  const replacement = id + (args.length ? '(' + args.join(', ') + ')' : '');
  throw new StructureInputError({
    file,
    span: expr.span,
    code: 'structure.syntax',
    expected: 'declared block reference',
    actual: expr.value,
    hint: 'Use ' + replacement,
    details: { fix: { span: expr.span, replacement } },
  });
};

const readState = (expr: AshfoxExpr, file: string): BlockState => {
  if (expr.kind === 'string') return quoted(file, expr);
  if (expr.kind === 'path') return { block: expr.value };
  if (expr.kind !== 'call' || expr.args.length !== 1 || expr.args[0]?.kind !== 'map')
    return failAst(file, expr.span, 'block reference with named states', expr.kind);
  const properties: Record<string, string> = Object.create(null);
  for (const { key, value, span } of expr.args[0].entries) {
    if (Object.hasOwn(properties, key)) return failAst(file, span, 'unique block state', key);
    if (value.kind === 'boolean') properties[key] = String(value.value);
    else if (
      value.kind === 'number' &&
      value.unit === 'plain' &&
      Number.isInteger(exprToNumber(value, file))
    )
      properties[key] = String(exprToNumber(value, file));
    else if (value.kind === 'path' && value.segments.length === 1) properties[key] = value.value;
    else return failAst(file, span, 'state enum, boolean or integer', value.kind);
  }
  return toBlockState({ name: expr.callee, properties });
};
const readMixEntry = (expr: AshfoxExpr, file: string) => {
  if (expr.kind !== 'binary' || expr.operator !== '*')
    return { state: readState(expr, file), weight: 1 };
  const weight = exprToNumber(expr.right, file, true);
  if (!Number.isFinite(weight) || weight <= 0)
    return failAst(file, expr.right.span, 'positive mix weight', String(weight));
  return { state: readState(expr.left, file), weight };
};

export const readPaletteExpr = (expr: AshfoxExpr, file: string): StructurePaletteEntry => {
  if (expr.kind === 'call' && expr.callee === 'mix') {
    const first = expr.args[0];
    const scaled = first?.kind === 'number';
    const patch = scaled ? exprToNumber(first, file) : 1;
    if (scaled && (first.unit !== 'block' || !Number.isSafeInteger(patch) || patch < 1))
      return failAst(file, first.span, 'positive whole block patch size (b)', String(patch));
    const entries = scaled ? expr.args.slice(1) : expr.args;
    if (!entries.length) return failAst(file, expr.span, 'at least one mix entry', 'none');
    return { kind: 'mix', patch, entries: entries.map((arg) => readMixEntry(arg, file)) };
  }
  if (expr.kind === 'call' && expr.callee === 'asset') {
    const [alias, fallback] = expr.args;
    if (expr.args.length !== 2 || !fallback)
      return failAst(
        file,
        expr.span,
        'asset(alias, block) with explicit fallback blockstate',
        String(expr.args.length),
      );
    if (alias?.kind !== 'path' || alias.segments.length !== 1)
      return failAst(file, expr.span, 'import alias', expr.kind);
    return { kind: 'asset', alias: alias.value, fallback: readState(fallback, file) };
  }
  return { kind: 'block', state: readState(expr, file) };
};
