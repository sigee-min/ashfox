import { HOOK_PASS_KINDS } from '@ashfox/internal-contracts/program';
import { isCardinal } from './facings';
import { enumField } from '../program/syntax/domainFields';
import type { AshfoxNamedBlock, AshfoxStatement } from '../program/syntax/blockAst';
import {
  ROOM_MATERIALS,
  type CardinalFacing,
  type StructureDesignRef,
  type StructureOpBody,
  type StructureSourceOp,
} from './contract';
import type { InteriorRoomOp } from './interiorDef';
import { parseFacadeOp, parseWeatheringOp } from './feature';
import { parseRoofOp, parseStaircaseOp } from './featureInterior';
import { parseInteriorOp } from './interior';
import {
  fields,
  type Field,
  facing,
  int,
  text,
  material,
  optional,
  rotate,
  sameFields,
  scalar,
  vec2,
  vec3,
  failAst,
} from './grammar';
const limb = fields({
  from: vec3,
  to: vec3,
  mid: vec3,
  radius: scalar,
  end_radius: scalar,
  block: text,
});
const canopy = fields({
  at: vec3,
  radii: vec3,
  block: text,
  density: scalar,
  hollow: scalar,
  droop: scalar,
});
const set = fields({ at: vec3, block: material, facing });
const bounds = { from: vec3, to: vec3 };
const carve = fields(bounds);
const box = fields({ ...bounds, block: material });
const place = fields({ at: vec3, rotate });
const room = fields({
  from: vec2,
  size: vec2,
  kind: text,
  shape: (f: Field) =>
    enumField(
      text(f),
      ['rect', 'octagon'] as const,
      f.file,
      f.span,
      'shape = rect|octagon',
      failAst,
    ),
  program: text,
  ...sameFields(ROOM_MATERIALS, material),
});
const jettyAmount = (f: Field) => {
  const n = int(f);
  if (n < 0 || n > 2) failAst(f.file, f.span, `${f.name} within 0..2`, String(n));
  return n;
};
const floor = fields({
  at: scalar,
  height: scalar,
  ...sameFields(['jetty', 'jetty_n', 'jetty_s', 'jetty_e', 'jetty_w'] as const, jettyAmount),
});
const repeat = fields({
  axis: (f: Field) =>
    enumField(
      String(f.value ?? ''),
      ['x', 'y', 'z'] as const,
      f.file,
      f.span,
      'axis=x|y|z',
      failAst,
    ),
  count: scalar,
  step: int,
});
const mirror = fields({
  axis: (f: Field) =>
    enumField(String(f.value ?? ''), ['x', 'z'] as const, f.file, f.span, 'axis = x|z', failAst),
  at: int,
});
type Unplaced = StructureOpBody<StructureDesignRef>;
const parseLimbOp = (stmt: AshfoxNamedBlock, file: string): Unplaced => {
  const { required, values, pick } = limb(stmt, file);
  return {
    op: 'limb',
    from: required('from'),
    to: required('to'),
    ...pick('mid'),
    radius: required('radius'),
    ...optional('endRadius', values.end_radius),
    block: required('block'),
  };
};
const parseCanopyOp = (stmt: AshfoxNamedBlock, file: string): Unplaced => {
  const { required, pick } = canopy(stmt, file);
  return {
    op: 'canopy',
    center: required('at'),
    radii: required('radii'),
    block: required('block'),
    ...pick('density', 'hollow', 'droop'),
  };
};
const SIMPLE_OPS = new Set(['set', 'carve', 'box', 'hollow', 'walls', 'frame']);
const parseSimpleOp = (stmt: AshfoxNamedBlock, file: string): Unplaced => {
  const op = stmt.blockKind;
  if (op === 'set') {
    const { required, values } = set(stmt, file);
    return { op, at: required('at'), block: required('block'), facing: values.facing };
  }
  if (op === 'carve') {
    const { required } = carve(stmt, file);
    return { op, from: required('from'), to: required('to') };
  }
  const { required } = box(stmt, file);
  return {
    op: op as 'box' | 'hollow' | 'walls' | 'frame',
    from: required('from'),
    to: required('to'),
    block: required('block'),
  };
};
const parsePlaceOp = (stmt: AshfoxNamedBlock, file: string): Unplaced => {
  if (!stmt.name) return failAst(file, stmt.span, 'place <prefab> { ... }', 'unnamed place');
  const { required, values } = place(stmt, file);
  return { op: 'place', prefab: stmt.name, at: required('at'), rotate: values.rotate ?? 0 };
};
const readRoomChildBlock = (
  child: AshfoxNamedBlock,
  roomName: string,
  file: string,
  depth: number,
  current: InteriorRoomOp | undefined,
  anchors: Extract<StructureSourceOp, { op: 'anchor' | 'target' }>[],
): InteriorRoomOp | undefined => {
  if (child.blockKind === 'interior') {
    if (current) failAst(file, child.span, 'at most one interior { ... } block', 'interior');
    return parseInteriorOp(child, file, roomName);
  }
  const parsed = parseSingleOp(child, file, depth + 1);
  if (parsed.op === 'anchor' || parsed.op === 'target') anchors.push(parsed);
  else if (parsed.op !== 'hook_decl') {
    failAst(file, child.span, 'optional interior { ... } or hook blocks', parsed.op);
  }
  return current;
};

const parseRoomOp = (stmt: AshfoxNamedBlock, file: string, depth: number): Unplaced => {
  const name = stmt.name;
  if (!name) return failAst(file, stmt.span, 'room <name> { ... }', 'unnamed room');
  let interior: InteriorRoomOp | undefined;
  const anchors: Extract<StructureSourceOp, { op: 'anchor' | 'target' }>[] = [];
  const { values, pick, required } = room(stmt, file, (child) => {
    if (child.kind !== 'named-block')
      return failAst(file, child.span, 'property or operation', child.kind);
    interior = readRoomChildBlock(child, name, file, depth, interior, anchors);
  });
  const schema = stmt.typeRef;
  const kind = values.kind ?? (schema === 'std.courtyard' ? 'courtyard' : 'room');
  const shape = values.shape;
  return {
    op: 'room',
    ...pick('program'),
    name,
    from: required('from'),
    size: required('size'),
    kind,
    ...(schema ? { schema } : {}),
    ...optional('shape', shape),
    ...pick(...ROOM_MATERIALS),
    ...(interior ? { interior } : {}),
    ...(anchors.length ? { anchors } : {}),
  };
};
const parseAnchorOp = (stmt: AshfoxNamedBlock, file: string): Unplaced => {
  if (!stmt.name || !stmt.typeRef) {
    return failAst(file, stmt.span, 'anchor <name> : <schema> { ... }', stmt.name ?? 'unnamed');
  }
  return { op: 'anchor', name: stmt.name, schema: stmt.typeRef, statement: stmt };
};

export function readSocket(stmt: AshfoxNamedBlock, file: string, wall: string) {
  const { values, pick } = fields(
    {
      [wall]: facing,
      at: vec3,
      normal: facing,
      facing,
      room: text,
      pool: text,
      target: text,
    },
    true,
  )(stmt, file);
  const direction = values.facing ?? values[wall] ?? values.normal;
  if (direction !== undefined && (typeof direction !== 'string' || !isCardinal(direction)))
    return failAst(file, stmt.span, 'cardinal wall', String(direction));
  if (!values.at && !(values.room && direction))
    failAst(file, stmt.span, 'anchor at or room/facing', 'missing');
  return { ...pick('at', 'room', 'pool', 'target'), direction };
}
const children =
  (file: string, depth: number, ops: StructureSourceOp[]) => (child: AshfoxStatement) => {
    if (child.kind !== 'named-block')
      return failAst(file, child.span, 'property or operation', child.kind);
    ops.push(parseSingleOp(child, file, depth + 1));
  };
const parseFloorOp = (stmt: AshfoxNamedBlock, file: string, depth: number): Unplaced => {
  if (!stmt.name) return failAst(file, stmt.span, 'floor <name> { ... }', 'unnamed floor');
  const ops: StructureSourceOp[] = [];
  const { values, required } = floor(stmt, file, children(file, depth, ops));
  const base = values.jetty ?? 0;
  const jetty: Partial<Record<CardinalFacing, number>> = {};
  for (const [key, dir] of [
    ['jetty_n', 'north'],
    ['jetty_e', 'east'],
    ['jetty_s', 'south'],
    ['jetty_w', 'west'],
  ] as const) {
    const amount = values[key] ?? base;
    if (amount) jetty[dir] = amount;
  }
  return {
    op: 'floor',
    name: stmt.name,
    y: required('at'),
    height: required('height'),
    ...(Object.keys(jetty).length ? { jetty } : {}),
    ops,
  };
};
const parseRepeatOrMirror = (stmt: AshfoxNamedBlock, file: string, depth: number): Unplaced => {
  const ops: StructureSourceOp[] = [];
  const child = children(file, depth, ops);
  if (stmt.blockKind === 'mirror') {
    const { required } = mirror(stmt, file, child);
    return { op: 'mirror', axis: required('axis'), center: required('at'), ops };
  }
  const { required, values } = repeat(stmt, file, child);
  const axis = required('axis'),
    count = required('count'),
    step = values.step ?? 1;
  if (
    (typeof count === 'number' && (!Number.isInteger(count) || count < 0 || count > 64)) ||
    step === 0
  )
    failAst(file, stmt.span, 'count 0..64 and non-zero step', `${count}/${step}`);
  return { op: 'repeat', axis, count, step, ops };
};
export const STRUCTURE_OP_KINDS = new Set([
  'set',
  'carve',
  'box',
  'hollow',
  'walls',
  'frame',
  'roof',
  'place',
  'room',
  'facade',
  'staircase',
  'weathering',
  'limb',
  'canopy',
  ...HOOK_PASS_KINDS,
  'floor',
  'repeat',
  'mirror',
]);

const parseOpBody = (stmt: AshfoxNamedBlock, file: string, depth: number): Unplaced => {
  if (depth > 12) failAst(file, stmt.span, 'structure nesting <= 12', 'deep op');
  const kw = stmt.blockKind;
  if (SIMPLE_OPS.has(kw)) return parseSimpleOp(stmt, file);
  if (kw === 'anchor') return parseAnchorOp(stmt, file);
  if (kw === 'target') return { op: 'target' };
  if (HOOK_PASS_KINDS.has(kw)) return { op: 'hook_decl' };
  const leaf: Readonly<Record<string, (s: AshfoxNamedBlock, f: string) => Unplaced>> = {
    roof: parseRoofOp,
    place: parsePlaceOp,
    facade: parseFacadeOp,
    staircase: parseStaircaseOp,
    weathering: parseWeatheringOp,
    limb: parseLimbOp,
    canopy: parseCanopyOp,
  };
  if (kw in leaf) return leaf[kw]!(stmt, file);
  if (kw === 'room') return parseRoomOp(stmt, file, depth);
  if (kw === 'floor') return parseFloorOp(stmt, file, depth);
  if (kw === 'repeat' || kw === 'mirror') return parseRepeatOrMirror(stmt, file, depth);
  return failAst(file, stmt.span, 'structure operation', kw, [...STRUCTURE_OP_KINDS]);
};

export const parseSingleOp = (
  stmt: AshfoxNamedBlock,
  file: string,
  depth: number,
): StructureSourceOp => ({ ...parseOpBody(stmt, file, depth), span: stmt.span });

export const parseOpStatements = (
  statements: readonly AshfoxStatement[],
  file: string,
  depth = 0,
): readonly StructureSourceOp[] =>
  statements.map((stmt) => {
    if (stmt.kind !== 'named-block')
      return failAst(file, stmt.span, 'structure operation block', stmt.kind);
    return parseSingleOp(stmt, file, depth + 1);
  });
