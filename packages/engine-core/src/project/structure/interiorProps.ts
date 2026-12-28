import { enumField, readQuery } from '../program/syntax/domainFields';
import type { AshfoxNamedBlock } from '../program/syntax/blockAst';
import { type Field, fields, facing, int, num, text, failAst, optional } from './grammar';
import { MAX_STRUCTURE_DIM } from './contract';
import type { InteriorAnchor, InteriorPropAst } from './interiorDef';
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

export const numericVector = ({
  value,
  file,
  span,
  name,
}: Field): readonly [number, number, number] => {
  if (!Array.isArray(value) || value.length !== 3 || value.some((x) => typeof x !== 'number'))
    return failAst(file, span, `${name} = (x, y, z)`, String(value));
  return [value[0], value[1], value[2]];
};
export const anchor = (f: Field): InteriorAnchor => {
  const s = text({ ...f, name: 'anchor' });
  if (!ANCHORS.has(s)) failAst(f.file, f.span, 'anchor', s);
  return s as InteriorAnchor;
};
export const anchors = ({ value, file, span }: Field): readonly InteriorAnchor[] =>
  (Array.isArray(value) ? value : [value]).map((item) =>
    typeof item === 'string' && ANCHORS.has(item)
      ? (item as InteriorAnchor)
      : failAst(file, span, 'anchor or anchor list', String(item)),
  );
const query = (f: Field) => readQuery(f.source!, f.file, failAst);
const place = fields({
  asset: text,
  query,
  at: numericVector,
  facing,
  against: (f: Field) => enumField(text(f), ['wall'] as const, f.file, f.span, 'against', failAst),
  group: text,
  rotate: (f: Field) => {
    const value = num(f);
    if (value % 90 !== 0) failAst(f.file, f.span, 'rotate in quarter turns', String(value));
    return value;
  },
});
const scatter = fields({
  query,
  on: text,
  count: (f: Field) => {
    const value = int(f);
    if (value < 1 || value > MAX_STRUCTURE_DIM)
      failAst(f.file, f.owner, `count within 1..${MAX_STRUCTURE_DIM}`, String(value));
    return value;
  },
});
export const parsePlace = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorPropAst => {
  const { values: v, required, pick } = place(stmt, file);
  const { span } = stmt;
  if (Object.hasOwn(v, 'asset') === Object.hasOwn(v, 'query'))
    return failAst(file, span, 'exactly one of asset or query', Object.keys(v).join(', '));
  const against = v.against,
    rotation = v.rotate;
  const placement: InteriorPropAst = {
    kind: 'place',
    id: nextId(seq, 'place', stmt.name),
    source: { file, span },
    ...pick('at', 'facing'),
    ...optional('rotation_deg', rotation),
    ...optional('arrangement', v.group),
    ...optional('against', against),
  };
  return 'query' in v
    ? { query: v.query, ...placement }
    : { ...placement, model: required('asset') };
};
export const parseScatter = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorPropAst => {
  const { values: v } = scatter(stmt, file);
  const { span } = stmt;
  if (!('query' in v && 'count' in v && 'on' in v))
    return failAst(file, span, 'query, on and count', 'incomplete scatter');
  return {
    kind: 'place',
    id: nextId(seq, 'scatter', stmt.name),
    source: { file, span },
    query: v.query,
    scatter: { on: v.on!, count: v.count! },
  };
};
