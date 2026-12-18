import { HOOK_PASS_KINDS } from '@ashfox/internal-contracts/program';
import { blockSchema, type DeclSchema } from '@ashfox/internal-contracts';
import { openExpressions, enumField } from '../program/syntax/domainFields';
import type { AshfoxBlock, AshfoxNamedBlock, AshfoxStatement } from '../program/syntax/blockAst';
import {
  isSocketSchema,
  ROOM_MATERIALS,
  type StructureOp,
  type StructureSourceOp,
} from './contract';
import type { InteriorRoomOp } from './interiorDef';
import { parseFacadeOp, parseWeatheringOp } from './feature';
import { parseRoofOp, parseStaircaseOp } from './featureInterior';
import { parseInteriorOp } from './interior';
import {
  asFacing,
  asInt,
  asOptStr,
  asScalar,
  asVec2,
  asVec3,
  failAst,
  parseFloorJetty,
  pickOptStrs,
  pickMaterials,
  attributes,
  readStructSpec,
  sf,
  structSpec,
  type AttrEntry,
} from './grammar';

const containerSchemas = {
  room: blockSchema('room', [], ['from', 'size', 'kind', 'shape', 'program', ...ROOM_MATERIALS]),
  floor: blockSchema(
    'floor',
    [],
    ['at', 'height', 'jetty', 'jetty_n', 'jetty_s', 'jetty_e', 'jetty_w'],
  ),
  repeat: blockSchema('repeat', [], ['axis', 'count', 'step']),
  mirror: blockSchema('mirror', [], ['axis', 'at']),
};

const boxSpec = (op: 'box' | 'hollow' | 'walls' | 'frame') =>
  structSpec<StructureSourceOp>(op, { from: sf.vec3(), to: sf.vec3(), block: sf.mat() }, { op });

const LEAF_SPECS = {
  set: structSpec<StructureSourceOp>(
    'set',
    { at: sf.vec3(), block: sf.mat(), facing: sf.facingOpt() },
    { op: 'set' },
  ),
  carve: structSpec<StructureSourceOp>(
    'carve',
    { from: sf.vec3(), to: sf.vec3() },
    { op: 'carve' },
  ),
  box: boxSpec('box'),
  hollow: boxSpec('hollow'),
  walls: boxSpec('walls'),
  frame: boxSpec('frame'),
  place: structSpec<StructureSourceOp>(
    'place',
    { at: sf.vec3(), rotate: sf.rotate() },
    { op: 'place' },
    (o, c) => {
      if (!c.stmt.name) return failAst(c.file, c.span, 'place <prefab> { ... }', 'unnamed place');
      return { ...o, prefab: c.stmt.name } as StructureSourceOp;
    },
  ),
  limb: structSpec<StructureSourceOp>(
    'limb',
    {
      from: sf.vec3(),
      to: sf.vec3(),
      mid: sf.vec3Opt(),
      radius: sf.scalar(),
      end_radius: sf.scalarOpt('endRadius'),
      block: sf.str(),
    },
    { op: 'limb' },
  ),
  canopy: structSpec<StructureSourceOp>(
    'canopy',
    {
      at: sf.vec3('center'),
      radii: sf.vec3(),
      block: sf.str(),
      density: sf.scalarOpt(),
      hollow: sf.scalarOpt(),
      droop: sf.scalarOpt(),
    },
    { op: 'canopy' },
  ),
};

const readRoomChildBlock = (
  child: AshfoxNamedBlock,
  roomName: string,
  file: string,
  depth: number,
  current: InteriorRoomOp | undefined,
): InteriorRoomOp | undefined => {
  if (child.blockKind === 'interior') {
    if (current) failAst(file, child.span, 'at most one interior { ... } block', 'interior');
    return parseInteriorOp(child, file, roomName);
  }
  const parsed = parseSingleOp(child, file, depth + 1);
  if (parsed.op !== 'hook_decl' && parsed.op !== 'anchor') {
    failAst(file, child.span, 'optional interior { ... } or hook blocks', parsed.op);
  }
  return current;
};

const parseRoomOp = (stmt: AshfoxNamedBlock, file: string, depth: number): StructureSourceOp => {
  if (!stmt.name) return failAst(file, stmt.span, 'room <name> { ... }', 'unnamed room');
  let interior: InteriorRoomOp | undefined;
  const attrs = attributes(stmt.block, file, containerSchemas.room, (child) => {
    if (child.kind === 'named-block') {
      interior = readRoomChildBlock(child, stmt.name!, file, depth, interior);
    } else {
      failAst(file, child.span, 'property or operation', child.kind);
    }
  });
  const schema = stmt.typeRef ?? undefined;
  const kind =
    asOptStr(file, stmt.span, attrs.kind, 'kind') ??
    (schema === 'std.courtyard' ? 'courtyard' : 'room');
  const shape = asOptStr(file, stmt.span, attrs.shape, 'shape');
  if (shape !== undefined) {
    enumField(
      shape,
      ['rect', 'octagon'] as const,
      file,
      attrs.shape?.span ?? stmt.span,
      'shape = rect|octagon',
      failAst,
    );
  }
  return {
    op: 'room',
    ...pickOptStrs(file, stmt.span, attrs, [['program', 'program']]),
    name: stmt.name,
    from: asVec2(file, stmt.span, attrs.from, 'from'),
    size: asVec2(file, stmt.span, attrs.size, 'size'),
    kind,
    ...(schema ? { schema } : {}),
    ...(shape ? { shape: shape as 'rect' | 'octagon' } : {}),
    ...pickMaterials(file, stmt.span, attrs, ROOM_MATERIALS),
    ...(interior ? { interior } : {}),
  };
};

const parseAnchorOp = (stmt: AshfoxNamedBlock, file: string): StructureOp => {
  if (!stmt.name || !stmt.typeRef) {
    return failAst(file, stmt.span, 'anchor <name> : <schema> { ... }', stmt.name ?? 'unnamed');
  }
  if (!isSocketSchema(stmt.typeRef)) return { op: 'hook_decl' };
  const attrs = attributes(stmt.block, file, openExpressions);
  const hasFacingOrWall = attrs.facing !== undefined || attrs.wall !== undefined;
  if (attrs.at === undefined && (attrs.room === undefined || !hasFacingOrWall)) {
    failAst(file, stmt.span, 'anchor at or room/facing', 'missing');
  }
  return {
    op: 'anchor',
    name: stmt.name,
    schema: stmt.typeRef,
    ...(attrs.at ? { at: asVec3(file, stmt.span, attrs.at, 'at') } : {}),
    ...(attrs.wall ? { wall: asFacing(file, stmt.span, attrs.wall) } : {}),
    ...(attrs.facing ? { facing: asFacing(file, stmt.span, attrs.facing) } : {}),
    ...pickOptStrs(file, stmt.span, attrs, [
      ['room', 'room'],
      ['pool', 'pool'],
      ['target', 'target'],
    ]),
  };
};

const splitOpContainer = (
  schema: DeclSchema,
  block: AshfoxBlock,
  file: string,
  depth: number,
): { readonly attrs: Record<string, AttrEntry>; readonly ops: readonly StructureSourceOp[] } => {
  const ops: StructureSourceOp[] = [];
  const attrs = attributes(block, file, schema, (child) => {
    if (child.kind === 'named-block') ops.push(parseSingleOp(child, file, depth + 1));
    else failAst(file, child.span, 'property or operation', child.kind);
  });
  return { attrs, ops };
};

const parseFloorOp = (stmt: AshfoxNamedBlock, file: string, depth: number): StructureSourceOp => {
  if (!stmt.name) return failAst(file, stmt.span, 'floor <name> { ... }', 'unnamed floor');
  const { attrs, ops } = splitOpContainer(containerSchemas.floor, stmt.block, file, depth);
  const jetty = parseFloorJetty(file, stmt.span, attrs);
  return {
    op: 'floor',
    name: stmt.name,
    y: asScalar(file, stmt.span, attrs.at, 'at'),
    height: asScalar(file, stmt.span, attrs.height, 'height'),
    ...(jetty ? { jetty } : {}),
    ops,
  };
};

const parseRepeatOrMirror = (
  stmt: AshfoxNamedBlock,
  file: string,
  depth: number,
): StructureSourceOp => {
  const isRepeat = stmt.blockKind === 'repeat';
  const { attrs, ops } = splitOpContainer(
    isRepeat ? containerSchemas.repeat : containerSchemas.mirror,
    stmt.block,
    file,
    depth,
  );
  if (isRepeat) {
    const axis = enumField(
      String(attrs.axis?.value ?? ''),
      ['x', 'y', 'z'] as const,
      file,
      attrs.axis?.span ?? stmt.span,
      'axis=x|y|z',
      failAst,
    );
    const count = asScalar(file, stmt.span, attrs.count, 'count');
    const step = attrs.step ? asInt(file, stmt.span, attrs.step, 'step') : 1;
    if (
      (typeof count === 'number' && (!Number.isInteger(count) || count < 0 || count > 64)) ||
      step === 0
    ) {
      failAst(file, stmt.span, 'count 0..64 and non-zero step', `${count}/${step}`);
    }
    return { op: 'repeat', axis, count, step, ops };
  }
  const axis = enumField(
    String(attrs.axis?.value ?? ''),
    ['x', 'z'] as const,
    file,
    attrs.axis?.span ?? stmt.span,
    'axis = x|z',
    failAst,
  );
  return { op: 'mirror', axis, center: asInt(file, stmt.span, attrs.at, 'at'), ops };
};

export const STRUCTURE_OP_KINDS = new Set([
  ...Object.keys(LEAF_SPECS),
  'roof',
  'room',
  'facade',
  'staircase',
  'weathering',
  ...HOOK_PASS_KINDS,
  'floor',
  'repeat',
  'mirror',
]);

const CUSTOM_LEAF_OPS: Readonly<
  Record<string, (s: AshfoxNamedBlock, f: string) => StructureSourceOp>
> = {
  roof: parseRoofOp,
  facade: parseFacadeOp,
  staircase: parseStaircaseOp,
  weathering: parseWeatheringOp,
};

export const parseSingleOp = (
  stmt: AshfoxNamedBlock,
  file: string,
  depth: number,
): StructureSourceOp => {
  if (depth > 12) failAst(file, stmt.span, 'structure nesting <= 12', 'deep op');
  const kw = stmt.blockKind;
  if (Object.hasOwn(LEAF_SPECS, kw)) {
    return readStructSpec(LEAF_SPECS[kw as keyof typeof LEAF_SPECS], stmt, file);
  }
  if (kw === 'anchor') return parseAnchorOp(stmt, file);
  if (HOOK_PASS_KINDS.has(kw)) return { op: 'hook_decl' };
  if (Object.hasOwn(CUSTOM_LEAF_OPS, kw)) return CUSTOM_LEAF_OPS[kw]!(stmt, file);
  if (kw === 'room') return parseRoomOp(stmt, file, depth);
  if (kw === 'floor') return parseFloorOp(stmt, file, depth);
  if (kw === 'repeat' || kw === 'mirror') return parseRepeatOrMirror(stmt, file, depth);
  return failAst(file, stmt.span, 'structure operation', kw, [...STRUCTURE_OP_KINDS]);
};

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
