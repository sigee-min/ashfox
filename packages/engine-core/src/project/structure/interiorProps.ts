import { blockSchema, type DeclSchema } from '@ashfox/internal-contracts';
import { enumField, readQuery } from '../program/syntax/domainFields';
import type { AshfoxBlock, AshfoxNamedBlock, AshfoxBareStmt } from '../program/syntax/blockAst';

import type { SourceSpan } from '../source/contract';
import { asFacing, asInt, asNum, asStr, failAst, attributes, type AttrEntry } from './grammar';
import { MAX_STRUCTURE_DIM } from './contract';
import { type InteriorAnchor, type InteriorPropAst } from './interiorDef';
const placeFields = blockSchema(
  'place',
  [],
  ['asset', 'query', 'at', 'facing', 'against', 'group', 'rotation_deg'],
);
export const parsePlace = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorPropAst => {
  const attrs = attributes(stmt.block, file, placeFields);
  const { span } = stmt;
  if (Boolean(attrs.asset) === Boolean(attrs.query))
    return failAst(file, span, 'exactly one of asset or query', Object.keys(attrs).join(', '));
  if (attrs.against)
    enumField(
      asStr(file, span, attrs.against, 'against'),
      ['wall'],
      file,
      attrs.against.span,
      'against',
      failAst,
    );
  const query = attrs.query?.source;
  if (attrs.rotation_deg && asNum(file, span, attrs.rotation_deg, 'rotation_deg') % 90 !== 0)
    return failAst(
      file,
      attrs.rotation_deg.span,
      'rotation_deg in quarter turns',
      String(attrs.rotation_deg.value),
    );
  const placement: InteriorPropAst = {
    kind: 'place',
    id: nextId(seq, 'place', stmt.name),
    source: { file, span },
    ...(attrs.at ? { at: asNumVec3(file, span, attrs.at, 'at') } : {}),
    ...(attrs.facing ? { facing: asFacing(file, span, attrs.facing) } : {}),
    ...(attrs.rotation_deg
      ? { rotation_deg: asNum(file, span, attrs.rotation_deg, 'rotation_deg') }
      : {}),
    ...(attrs.group ? { arrangement: asStr(file, span, attrs.group, 'group') } : {}),
    ...(attrs.against ? { against: 'wall' } : {}),
  };
  if (!query) return { ...placement, model: asStr(file, span, attrs.asset, 'asset') };
  return { query: readQuery(query, file, failAst), ...placement };
};

const scatterFields = blockSchema('scatter', [], ['query', 'on', 'count']);
export const parseScatter = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorPropAst => {
  const { query, on, count } = attributes(stmt.block, file, scatterFields);
  const { span } = stmt;
  if (!query?.source || !count || !on)
    return failAst(file, span, 'query, on and count', 'incomplete scatter');
  return {
    kind: 'place',
    id: nextId(seq, 'scatter', stmt.name),
    source: { file, span },
    query: readQuery(query.source, file, failAst),
    scatter: {
      on: asStr(file, span, on, 'on'),
      count: readBoundedInt(file, span, count, 'count', MAX_STRUCTURE_DIM),
    },
  };
};

const ANCHORS = new Set<string>([
  'north',
  'south',
  'east',
  'west',
  'nw',
  'ne',
  'sw',
  'se',
  'center',
]);

export const nextId = (seq: { count: number }, prefix: string, name: string | null): string => {
  seq.count += 1;
  return name ?? `${prefix}_${seq.count}`;
};

export const asNumVec3 = (
  file: string,
  span: SourceSpan,
  entry: AttrEntry | undefined,
  k: string,
): readonly [number, number, number] => {
  const v = entry?.value;
  if (!Array.isArray(v) || v.length !== 3 || v.some((x) => typeof x !== 'number')) {
    failAst(file, entry?.span ?? span, `${k} = (x, y, z)`, String(v));
  }
  return v as readonly [number, number, number];
};

export const asAnchor = (
  file: string,
  span: SourceSpan,
  entry: AttrEntry | undefined,
): InteriorAnchor => {
  const s = asStr(file, span, entry, 'anchor');
  if (!ANCHORS.has(s)) failAst(file, entry?.span ?? span, 'anchor', s);
  return s as InteriorAnchor;
};

export const asAnchorList = (
  file: string,
  entry: AttrEntry | undefined,
): readonly InteriorAnchor[] => {
  if (!entry) return ['center'];
  const raw = Array.isArray(entry.value) ? entry.value : [entry.value];
  return raw.map((item) =>
    typeof item === 'string' && ANCHORS.has(item)
      ? (item as InteriorAnchor)
      : failAst(file, entry.span, 'anchor or anchor list', String(item)),
  );
};

export const splitInteriorBlock = (block: AshfoxBlock, file: string, schema: DeclSchema) => {
  const nested: (AshfoxNamedBlock | AshfoxBareStmt)[] = [];
  const attrs = attributes(block, file, schema, (stmt) => {
    if (stmt.kind === 'named-block' || stmt.kind === 'bare') nested.push(stmt);
    else failAst(file, stmt.span, 'property or nested block', stmt.kind);
  });
  return { attrs, nested };
};
const readBoundedInt = (
  file: string,
  span: SourceSpan,
  entry: AttrEntry,
  name: string,
  max: number,
): number => {
  const v = asInt(file, span, entry, name);
  if (v < 1 || v > max) failAst(file, span, `${name} within 1..${max}`, `${v}`);
  return v;
};
