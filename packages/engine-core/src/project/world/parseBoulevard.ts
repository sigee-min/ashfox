import type { AshfoxExpr, AshfoxNamedBlock } from '../program/syntax/blockAst';
import {
  WORLD_BOULEVARD_MEDIANS,
  type WorldBoulevardMedian,
  type WorldBoulevardSpec,
  type WorldStreetwallSpec,
} from './boulevard/contract';
import { assertClosedChoice, assertClosedProps } from '../program/syntax/blockLowering';
import type { SourceSpan } from '../source/contract';
import { failWorld, readIdent, readNum, readVec2, recordWorldProp } from './parseSpec';
import { parseStreetwallBlock } from './parseStreetwall';

const BOULEVARD_KEYS: ReadonlySet<string> = new Set([
  'from',
  'to',
  'lanes',
  'lane_width',
  'median',
  'median_width',
  'sidewalk_width',
  'tree_pitch',
  'crossings',
  'frontage_setback',
]);

const DEFAULT_LANE_WIDTH = 3.25;
const DEFAULT_MEDIAN: WorldBoulevardMedian = 'planted';
const DEFAULT_MEDIAN_WIDTH = 3;
const DEFAULT_SIDEWALK_WIDTH = 5.5;
const DEFAULT_TREE_PITCH = 9;
const DEFAULT_FRONTAGE_SETBACK = 0;
const MAX_BOULEVARD_CROSSINGS = 64;

const readRangeNum = (
  expr: AshfoxExpr,
  file: string,
  label: string,
  min: number,
  max: number,
): number => {
  const value = readNum(expr, file);
  if (!Number.isFinite(value) || value < min || value > max) {
    return failWorld(file, expr.span, `${label} in [${min}, ${max}]`, String(value));
  }
  return value;
};

const readBoulevardLanes = (expr: AshfoxExpr, file: string): 6 | 8 => {
  const value = readNum(expr, file);
  if (value !== 6 && value !== 8) {
    return failWorld(file, expr.span, 'even boulevard lane count (6 or 8)', String(value));
  }
  return value;
};

const readBoulevardMedian = (expr: AshfoxExpr, file: string): WorldBoulevardMedian =>
  assertClosedChoice(
    readIdent(expr, file, 'boulevard median kind'),
    WORLD_BOULEVARD_MEDIANS,
    file,
    expr.span,
    'boulevard median kind',
    failWorld,
  );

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

const splitBoulevardBlock = (stmt: AshfoxNamedBlock, file: string) => {
  const exprs = new Map<string, AshfoxExpr>();
  const spans = new Map<string, SourceSpan>();
  let streetwall: WorldStreetwallSpec | undefined;
  for (const child of stmt.block.statements) {
    if (child.kind === 'assign') {
      recordWorldProp(exprs, spans, child, file);
    } else if (child.kind === 'named-block' && child.blockKind === 'streetwall') {
      if (streetwall) failWorld(file, child.span, 'single streetwall block', 'duplicate');
      streetwall = parseStreetwallBlock(child, file);
    } else {
      failWorld(file, child.span, 'boulevard property or streetwall block', child.kind);
    }
  }
  assertClosedProps(
    exprs.keys(),
    BOULEVARD_KEYS,
    stmt.block.span,
    (k) => spans.get(k)!,
    file,
    failWorld,
  );
  return { exprs, spans, streetwall };
};

/** Parses a named `boulevard <name> { ... }` block with a closed key set and optional `streetwall`. */
export const parseBoulevardBlock = (stmt: AshfoxNamedBlock, file: string): WorldBoulevardSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'boulevard <name>', 'anonymous');
  const { exprs, spans, streetwall } = splitBoulevardBlock(stmt, file);
  const from = exprs.has('from')
    ? readVec2(exprs.get('from')!, file)
    : failWorld(file, stmt.span, 'boulevard from', 'missing');
  const to = exprs.has('to')
    ? readVec2(exprs.get('to')!, file)
    : failWorld(file, stmt.span, 'boulevard to', 'missing');
  const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
  if (!Number.isFinite(length) || length <= 0) {
    failWorld(file, spans.get('to') ?? stmt.span, 'non-zero boulevard length', '0');
  }
  const lanes = exprs.has('lanes')
    ? readBoulevardLanes(exprs.get('lanes')!, file)
    : failWorld(file, stmt.span, 'boulevard lanes (6 or 8)', 'missing');
  return {
    name,
    from,
    to,
    lanes,
    laneWidth: exprs.has('lane_width')
      ? readRangeNum(exprs.get('lane_width')!, file, 'lane_width', 2.5, 4.5)
      : DEFAULT_LANE_WIDTH,
    median: exprs.has('median') ? readBoulevardMedian(exprs.get('median')!, file) : DEFAULT_MEDIAN,
    medianWidth: exprs.has('median_width')
      ? readRangeNum(exprs.get('median_width')!, file, 'median_width', 2, 4)
      : DEFAULT_MEDIAN_WIDTH,
    sidewalkWidth: exprs.has('sidewalk_width')
      ? readRangeNum(exprs.get('sidewalk_width')!, file, 'sidewalk_width', 5, 6)
      : DEFAULT_SIDEWALK_WIDTH,
    treePitch: exprs.has('tree_pitch')
      ? readRangeNum(exprs.get('tree_pitch')!, file, 'tree_pitch', 8, 10)
      : DEFAULT_TREE_PITCH,
    crossings: exprs.has('crossings')
      ? readBoulevardCrossings(exprs.get('crossings')!, length, file)
      : [],
    frontageSetback: exprs.has('frontage_setback')
      ? readRangeNum(exprs.get('frontage_setback')!, file, 'frontage_setback', 0, 3)
      : DEFAULT_FRONTAGE_SETBACK,
    ...(streetwall ? { streetwall } : {}),
    span: stmt.span,
  };
};
