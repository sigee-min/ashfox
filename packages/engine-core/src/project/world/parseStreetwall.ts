import { worldFields } from '../../../../library/sdk/language/world';
import type { AshfoxExpr, AshfoxNamedBlock } from '../program/syntax/blockAst';
import type { WorldStreetwallSpec } from './boulevard/contract';
import { WORLD_HEIGHT_LIMIT } from './limits';
import { readWorldBlock, failWorld, readIdent, readNum } from './parseSpec';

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

/** Parses the closed-key `streetwall { ... }` sub-block of a `boulevard`. */
export const parseStreetwallBlock = (stmt: AshfoxNamedBlock, file: string): WorldStreetwallSpec => {
  const f = readWorldBlock(stmt.block, file, worldFields.streetwall, undefined, stmt.span);
  return {
    podiums: readModuleList(f.req('podiums', 'streetwall podiums'), file, 'podiums'),
    variants: readModuleList(f.req('variants', 'streetwall variants'), file, 'variants'),
    crown: readIdent(f.req('crown', 'streetwall crown'), file, 'crown structure'),
    floors: f.get('floors', [20, 40] as const, (e) =>
      readIntRange(e, file, 'floors', 1, WORLD_HEIGHT_LIMIT),
    ),
    gap: f.get('gap', [4, 8] as const, (e) => readIntRange(e, file, 'gap', 1, MAX_STREETWALL_GAP)),
    span: stmt.span,
  };
};
