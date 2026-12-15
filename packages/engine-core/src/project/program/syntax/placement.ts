import { declFailure, RETIRED_SYNTAX } from '@ashfox/internal-contracts';
import type { ProgramToken } from '@ashfox/internal-contracts/program';
import type { SourceDiagnostic } from '../../source/contract';

const rows = RETIRED_SYNTAX.placement;
const transforms = new Set([
  'cube',
  'taper',
  'wedge',
  'cylinder',
  'plane',
  'expression_slot',
  'bone',
  'locator',
  'chart',
  'frame',
  'preview',
  'element',
]);
const shapes = new Set(['rect', 'ellipse', 'circle', 'star', 'badge', 'ring', 'arc']);
const rotatable = new Set([
  ...[...transforms].filter((kind) => !['frame', 'preview', 'chart'].includes(kind)),
  'rect',
  'ellipse',
  'star',
  'badge',
  'face',
  'place',
]);
const sized = new Set([
  'rect',
  'chart',
  'preview',
  'mask',
  'brick',
  'texture',
  'window',
  'door',
  'arch',
  'arcade',
  'bay_window',
  'dormer',
  'alcove',
  'trim_plinth',
]);
type Tokens = readonly ProgramToken[];
interface Assignment {
  key: ProgramToken;
  end: ProgramToken;
  value: string;
}
type Fields = Map<string, Assignment>;

const owner = (tokens: Tokens, start: number, end: number) => {
  const first = tokens[start]?.value === 'export' ? start + 1 : start;
  const kind = tokens[first]?.value;
  if (kind === 'design' || kind === 'resource') return tokens[end - 1]?.value;
  if (kind === 'pattern') return tokens[first + 1]?.value;
  if (kind === 'plinth') return 'trim_plinth';
  return kind;
};
const owners: Readonly<Record<string, readonly string[]>> = {
  center: ['mirror', 'canopy', 'vortex'],
  y: ['floor', 'ground'],
  start: ['element'],
  end: ['element'],
};
const single = (kind: string, name: string, field: Assignment) => {
  const qualified = kind + '.' + name;
  if (name === 'at' && kind === 'element' && !field.value.includes('..')) return;
  if (Object.hasOwn(rows, qualified)) return rows[qualified];
  if (transforms.has(kind) && ['origin', 'position'].includes(name)) return rows[name];
  if (rotatable.has(kind) && ['rotation', 'rotation_deg', 'angle'].includes(name))
    return rows[name];
  if (Object.hasOwn(owners, name) && owners[name]!.includes(kind)) return rows[name];
};

const report = (first: ProgramToken, last: ProgramToken, replacement: string) => {
  const span = { start: first.span.start, end: last.span.end };
  return declFailure(
    'program.retired-syntax',
    'Replace ' + first.value + ' with ' + replacement,
    span,
    { actual: first.value, fix: { span, replacement } },
  );
};

// Keep intervening assignments in source order, even for reversed coordinate pairs.
const vector = (fields: Fields, keys: string[], source: string) => {
  const parts = keys.map((key) => fields.get(key));
  if (!parts.every((entry): entry is Assignment => !!entry)) return;
  const value = rows[keys[0]!] + ' = (' + parts.map((p) => p.value).join(', ') + ');';
  parts.sort((a, b) => a.key.span.start.offset - b.key.span.start.offset);
  let middle = '';
  for (let i = 1; i < parts.length; i++) {
    const text = source.slice(parts[i - 1]!.end.span.end.offset, parts[i]!.key.span.start.offset);
    if (text.trim()) middle += text;
  }
  return report(parts[0]!.key, parts.at(-1)!.end, value + middle);
};
const collect = (kind: string, fields: Fields, source: string, out: SourceDiagnostic[]) => {
  if (fields.has('kernel') && (kind === '[' || kind === ',' || kind === 'layers'))
    kind = 'texture_layer';
  for (const [name, field] of fields) {
    const key = single(kind, name, field);
    if (key) out.push(report(field.key, field.key, key));
  }
  for (const keys of tuples(kind, fields)) {
    const change = vector(fields, keys, source);
    if (change) out.push(change);
  }
};
function* tuples(kind: string, fields: Fields) {
  if (transforms.has(kind) && kind !== 'frame') yield ['x', 'y', 'z'];
  if (shapes.has(kind)) yield kind === 'rect' ? ['x', 'y'] : ['cx', 'cy'];
  if (['blade', 'line', 'capsule'].includes(kind)) {
    yield ['x1', 'y1'];
    yield ['x2', 'y2'];
  }
  if (!sized.has(kind)) return;
  if (kind === 'trim_plinth') yield ['depth', 'height'];
  else if (kind === 'alcove' && fields.has('depth')) yield ['width', 'height', 'depth'];
  else yield ['width', 'height'];
}

const assignment = (tokens: Tokens, start: number, end: number, source: string) => {
  const key = tokens[start]!;
  if (!Object.hasOwn(rows, key.value) && key.value !== 'at' && key.value !== 'kernel') return;
  if (key.kind !== 'identifier' || tokens[start + 1]?.value !== '=' || end <= start + 2) return;
  const value = source
    .slice(tokens[start + 2]!.span.start.offset, tokens[end]!.span.start.offset)
    .trimEnd();
  return { key, value, end: tokens[end]! };
};

export const retiredPlacements = (tokens: Tokens, source: string) => {
  const out: SourceDiagnostic[] = [];
  const stack: { kind: string; fields: Fields }[] = [];
  let start = 0;
  for (let i = 0; i < tokens.length && out.length < 20; i++) {
    const t = tokens[i]!;
    if (t.kind !== 'symbol' || !['{', '}', ';'].includes(t.value)) continue;
    const block = stack.at(-1);
    if (t.value === '{') stack.push({ kind: owner(tokens, start, i)!, fields: new Map() });
    else if (t.value === '}') {
      stack.pop();
      if (block) collect(block.kind, block.fields, source, out);
    } else if (block) {
      const field = assignment(tokens, start, i, source);
      if (field) block.fields.set(field.key.value, field);
    }
    start = i + 1;
  }
  return out;
};
