import type { AshfoxExpr, AshfoxNamedBlock } from '../program/syntax/blockAst';
import type { WorldStreetwallSpec } from './boulevard/contract';
import { WORLD_HEIGHT_LIMIT } from './limits';
import { collectWorldProps, failWorld, readIdent, readNum } from './parseSpec';

const STREETWALL_KEYS: ReadonlySet<string> = new Set([
  'podiums',
  'variants',
  'crown',
  'floors',
  'gap',
]);

const DEFAULT_FLOORS: readonly [number, number] = [20, 40];
const DEFAULT_GAP: readonly [number, number] = [4, 8];
const MAX_STREETWALL_GAP = 32;
const MAX_STREETWALL_MODULES = 8;

const readIntRange = (
  expr: AshfoxExpr,
  file: string,
  label: string,
  lo: number,
  hi: number,
): readonly [number, number] => {
  if (expr.kind !== 'tuple' || expr.elements.length !== 2) {
    return failWorld(file, expr.span, `${label} (min, max) tuple`, expr.kind);
  }
  const [min, max] = expr.elements.map((el) => readNum(el, file));
  const ok = [min!, max!].every((v) => Number.isInteger(v) && v >= lo && v <= hi);
  if (!ok || min! >= max!) {
    return failWorld(
      file,
      expr.span,
      `${label} integers ${lo} <= min < max <= ${hi}`,
      `${min}..${max}`,
    );
  }
  return [min!, max!];
};

const readModuleList = (expr: AshfoxExpr, file: string, label: string): readonly string[] => {
  if (expr.kind !== 'list' || expr.elements.length === 0) {
    return failWorld(file, expr.span, `non-empty ${label} list`, expr.kind);
  }
  if (expr.elements.length > MAX_STREETWALL_MODULES) {
    return failWorld(
      file,
      expr.span,
      `at most ${MAX_STREETWALL_MODULES} ${label}`,
      String(expr.elements.length),
    );
  }
  const names = expr.elements.map((el) => readIdent(el, file, `${label} structure`));
  if (new Set(names).size !== names.length) {
    return failWorld(file, expr.span, `unique ${label}`, names.join(', '));
  }
  return names;
};

const required = (
  stmt: AshfoxNamedBlock,
  exprs: ReadonlyMap<string, AshfoxExpr>,
  key: string,
  file: string,
) => exprs.get(key) ?? failWorld(file, stmt.span, `streetwall ${key}`, 'missing');

/** Parses the closed-key `streetwall { ... }` sub-block of a `boulevard`. */
export const parseStreetwallBlock = (stmt: AshfoxNamedBlock, file: string): WorldStreetwallSpec => {
  const { exprs } = collectWorldProps(stmt.block, file, STREETWALL_KEYS);
  return {
    podiums: readModuleList(required(stmt, exprs, 'podiums', file), file, 'podiums'),
    variants: readModuleList(required(stmt, exprs, 'variants', file), file, 'variants'),
    crown: readIdent(required(stmt, exprs, 'crown', file), file, 'crown structure'),
    floors: exprs.has('floors')
      ? readIntRange(exprs.get('floors')!, file, 'floors', 1, WORLD_HEIGHT_LIMIT)
      : DEFAULT_FLOORS,
    gap: exprs.has('gap')
      ? readIntRange(exprs.get('gap')!, file, 'gap', 1, MAX_STREETWALL_GAP)
      : DEFAULT_GAP,
    span: stmt.span,
  };
};
