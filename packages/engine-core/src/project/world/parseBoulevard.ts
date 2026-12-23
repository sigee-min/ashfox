import { worldFields } from '../../../../library/sdk/language/world';
import type { AshfoxExpr, AshfoxNamedBlock } from '../program/syntax/blockAst';
import {
  WORLD_BOULEVARD_MEDIANS,
  type WorldBoulevardSpec,
  type WorldStreetwallSpec,
} from './boulevard/contract';
import { WORLD_HEIGHT_LIMIT } from './limits';
import { readEnum, readIdent, readNum, readRange, readVec2, readWorldBlock } from './parseSpec';
import { failWorld } from './failure';

const MAX_BOULEVARD_CROSSINGS = 64;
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
  if (![min!, max!].every((v) => Number.isInteger(v) && v >= lo && v <= hi) || min! >= max!) {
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

const parseStreetwallBlock = (stmt: AshfoxNamedBlock, file: string): WorldStreetwallSpec => {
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

const readBoulevardLanes = (expr: AshfoxExpr, file: string): 6 | 8 => {
  const value = readNum(expr, file);
  if (value !== 6 && value !== 8) {
    return failWorld(file, expr.span, 'even boulevard lane count (6 or 8)', String(value));
  }
  return value;
};

const readBoulevardCrossings = (
  expr: AshfoxExpr,
  length: number,
  file: string,
): readonly number[] => {
  if (expr.kind !== 'list') {
    return failWorld(file, expr.span, 'list of crossing distances along axis', expr.kind);
  }
  if (expr.elements.length > MAX_BOULEVARD_CROSSINGS) {
    return failWorld(
      file,
      expr.span,
      `at most ${MAX_BOULEVARD_CROSSINGS} boulevard crossings`,
      String(expr.elements.length),
    );
  }
  const seen = new Set<number>();
  const out: number[] = [];
  for (const el of expr.elements) {
    const dist = readNum(el, file);
    if (!Number.isFinite(dist) || dist <= 0 || dist >= length) {
      return failWorld(file, el.span, `crossing distance in (0, ${length})`, String(dist));
    }
    if (seen.has(dist)) {
      return failWorld(file, el.span, 'unique crossing distance', String(dist));
    }
    seen.add(dist);
    out.push(dist);
  }
  return out.sort((a, b) => a - b);
};

/** Parses a named `boulevard <name> { ... }` block with a closed key set and optional `streetwall`. */
export const parseBoulevardBlock = (stmt: AshfoxNamedBlock, file: string): WorldBoulevardSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'boulevard <name>', 'anonymous');
  let streetwall: WorldStreetwallSpec | undefined;
  const f = readWorldBlock(
    stmt.block,
    file,
    worldFields.boulevard,
    (child) => {
      if (child.kind === 'named-block' && child.blockKind === 'streetwall') {
        if (streetwall) failWorld(file, child.span, 'single streetwall block', 'duplicate');
        streetwall = parseStreetwallBlock(child, file);
      } else {
        failWorld(file, child.span, 'boulevard property or streetwall block', child.kind);
      }
    },
    stmt.span,
  );
  const from = readVec2(f.req('from', 'boulevard from'), file);
  const to = readVec2(f.req('to', 'boulevard to'), file);
  const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
  if (!Number.isFinite(length) || length <= 0) {
    failWorld(file, f.spans.get('to') ?? stmt.span, 'non-zero boulevard length', '0');
  }
  return {
    name,
    from,
    to,
    lanes: readBoulevardLanes(f.req('lanes', 'boulevard lanes (6 or 8)'), file),
    laneWidth: f.get('lane_width', 3.25, (e) => readRange(e, file, 'lane_width', 2.5, 4.5)),
    median: f.get('median', 'planted', (e) =>
      readEnum(e, WORLD_BOULEVARD_MEDIANS, file, 'boulevard median kind'),
    ),
    medianWidth: f.get('median_width', 3, (e) => readRange(e, file, 'median_width', 2, 4)),
    sidewalkWidth: f.get('sidewalk_width', 5.5, (e) => readRange(e, file, 'sidewalk_width', 5, 6)),
    treePitch: f.get('tree_pitch', 9, (e) => readRange(e, file, 'tree_pitch', 8, 10)),
    crossings: f.get('crossings', [], (e) => readBoulevardCrossings(e, length, file)),
    frontageSetback: f.get('frontage_setback', 0, (e) =>
      readRange(e, file, 'frontage_setback', 0, 3),
    ),
    ...(streetwall ? { streetwall } : {}),
    span: stmt.span,
  };
};
