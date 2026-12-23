import { HOOK_PASS_KINDS } from '@ashfox/internal-contracts/program';
import { blockSchema, type DeclSchema } from '@ashfox/internal-contracts';
import { openExpressions, enumField } from '../program/syntax/domainFields';
import type { AshfoxBlock, AshfoxNamedBlock, AshfoxStatement } from '../program/syntax/blockAst';
import {
  isSocketSchema,
  ROOM_MATERIALS,
  type StructureCanopyOp,
  type StructureLimbOp,
  type StructureDesignRef,
  type StructureOpBody,
  type StructureSourceOp,
} from './contract';
import type { InteriorRoomOp } from './interiorDef';
import { parseFacadeOp, parseWeatheringOp } from './feature';
import { parseRoofOp, parseStaircaseOp } from './featureInterior';
import { parseInteriorOp } from './interior';
import {
  asFacing,
  asInt,
  asOptFacing,
  asOptStr,
  asRotate,
  asScalar,
  asStr,
  asVec2,
  asVec3,
  failAst,
  parseFloorJetty,
  pickOptStrs,
  pickMaterials,
  readMaterial,
  attributes,
  type AttrEntry,
} from './grammar';
const fields = {
  set: blockSchema('set', [], ['at', 'block', 'facing']),
  carve: blockSchema('carve', [], ['from', 'to']),
  box: blockSchema('box', [], ['from', 'to', 'block']),
  place: blockSchema('place', [], ['at', 'rotate']),
  room: blockSchema('room', [], ['from', 'size', 'kind', 'shape', 'program', ...ROOM_MATERIALS]),
  floor: blockSchema(
    'floor',
    [],
    ['at', 'height', 'jetty', 'jetty_n', 'jetty_s', 'jetty_e', 'jetty_w'],
  ),
  repeat: blockSchema('repeat', [], ['axis', 'count', 'step']),
  mirror: blockSchema('mirror', [], ['axis', 'at']),
  limb: blockSchema('limb', [], ['from', 'to', 'mid', 'radius', 'end_radius', 'block']),
  canopy: blockSchema('canopy', [], ['at', 'radii', 'block', 'density', 'hollow', 'droop']),
};

const parseLimbOp = (stmt: AshfoxNamedBlock, file: string): StructureLimbOp => {
  const attrs = attributes(stmt.block, file, fields.limb);
  return {
    op: 'limb',
    from: asVec3(file, stmt.span, attrs.from, 'from'),
    to: asVec3(file, stmt.span, attrs.to, 'to'),
    ...(attrs.mid ? { mid: asVec3(file, stmt.span, attrs.mid, 'mid') } : {}),
    radius: asScalar(file, stmt.span, attrs.radius, 'radius'),
    ...(attrs.end_radius
      ? { endRadius: asScalar(file, stmt.span, attrs.end_radius, 'end_radius') }
      : {}),
    block: asStr(file, stmt.span, attrs.block, 'block'),
  };
};

const parseCanopyOp = (stmt: AshfoxNamedBlock, file: string): StructureCanopyOp => {
  const attrs = attributes(stmt.block, file, fields.canopy);
  return {
    op: 'canopy',
    center: asVec3(file, stmt.span, attrs.at, 'at'),
    radii: asVec3(file, stmt.span, attrs.radii, 'radii'),
    block: asStr(file, stmt.span, attrs.block, 'block'),
    ...(attrs.density ? { density: asScalar(file, stmt.span, attrs.density, 'density') } : {}),
    ...(attrs.hollow ? { hollow: asScalar(file, stmt.span, attrs.hollow, 'hollow') } : {}),
    ...(attrs.droop ? { droop: asScalar(file, stmt.span, attrs.droop, 'droop') } : {}),
  };
};

type Unplaced = StructureOpBody<StructureDesignRef>;

const SIMPLE_OPS = new Set(['set', 'carve', 'box', 'hollow', 'walls', 'frame']);

const parseSimpleOp = (stmt: AshfoxNamedBlock, file: string): Unplaced => {
  const op = stmt.blockKind;
  const attrs = attributes(
    stmt.block,
    file,
    op === 'set' ? fields.set : op === 'carve' ? fields.carve : fields.box,
  );
  if (op === 'set') {
    return {
      op: 'set',
      at: asVec3(file, stmt.span, attrs.at, 'at'),
      block: readMaterial(file, stmt.span, attrs, 'block'),
      facing: asOptFacing(file, stmt.span, attrs.facing),
    };
  }
  if (op === 'carve') {
    return {
      op: 'carve',
      from: asVec3(file, stmt.span, attrs.from, 'from'),
      to: asVec3(file, stmt.span, attrs.to, 'to'),
    };
  }

  return {
    op: op as 'box' | 'hollow' | 'walls' | 'frame',
    from: asVec3(file, stmt.span, attrs.from, 'from'),
    to: asVec3(file, stmt.span, attrs.to, 'to'),
    block: readMaterial(file, stmt.span, attrs, 'block'),
  };
};

const parsePlaceOp = (stmt: AshfoxNamedBlock, file: string): Unplaced => {
  if (!stmt.name) return failAst(file, stmt.span, 'place <prefab> { ... }', 'unnamed place');
  const attrs = attributes(stmt.block, file, fields.place);
  return {
    op: 'place',
    prefab: stmt.name,
    at: asVec3(file, stmt.span, attrs.at, 'at'),
    rotate: asRotate(file, attrs.rotate),
  };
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

const splitRoomBlock = (
  block: AshfoxBlock,
  roomName: string,
  file: string,
  depth: number,
): {
  readonly attrs: Record<string, AttrEntry>;
  readonly interior?: InteriorRoomOp;
} => {
  let interior: InteriorRoomOp | undefined;
  const attrs = attributes(block, file, fields.room, (child) => {
    if (child.kind === 'named-block') {
      interior = readRoomChildBlock(child, roomName, file, depth, interior);
    } else {
      failAst(file, child.span, 'property or operation', child.kind);
    }
  });
  return { attrs, ...(interior ? { interior } : {}) };
};

const parseRoomOp = (stmt: AshfoxNamedBlock, file: string, depth: number): Unplaced => {
  if (!stmt.name) return failAst(file, stmt.span, 'room <name> { ... }', 'unnamed room');
  const { attrs, interior } = splitRoomBlock(stmt.block, stmt.name, file, depth);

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

const parseAnchorOp = (stmt: AshfoxNamedBlock, file: string): Unplaced => {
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
): {
  readonly attrs: Record<string, AttrEntry>;
  readonly ops: readonly StructureSourceOp[];
} => {
  const ops: StructureSourceOp[] = [];
  const attrs = attributes(block, file, schema, (child) => {
    if (child.kind === 'named-block') {
      ops.push(parseSingleOp(child, file, depth + 1));
    } else {
      failAst(file, child.span, 'property or operation', child.kind);
    }
  });
  return { attrs, ops };
};

const parseFloorOp = (stmt: AshfoxNamedBlock, file: string, depth: number): Unplaced => {
  if (!stmt.name) return failAst(file, stmt.span, 'floor <name> { ... }', 'unnamed floor');
  const { attrs, ops } = splitOpContainer(fields.floor, stmt.block, file, depth);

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

const parseRepeatOrMirror = (stmt: AshfoxNamedBlock, file: string, depth: number): Unplaced => {
  const { attrs, ops } = splitOpContainer(
    stmt.blockKind === 'repeat' ? fields.repeat : fields.mirror,
    stmt.block,
    file,
    depth,
  );
  if (stmt.blockKind === 'repeat') {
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
  return {
    op: 'mirror',
    axis,
    center: asInt(file, stmt.span, attrs.at, 'at'),
    ops,
  };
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
