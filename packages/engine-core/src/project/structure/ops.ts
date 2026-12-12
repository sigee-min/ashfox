import type { AshfoxBlock, AshfoxNamedBlock, AshfoxStatement } from '../program/syntax/blockAst';
import {
  HOOK_PASS_KINDS,
  assertClosedChoice,
  isHookPassBare,
} from '../program/syntax/blockLowering';
import {
  isSocketSchema,
  type MirrorAxis,
  type RepeatAxis,
  type StructureOp,
  type StructureSourceOp,
} from './contract';
import type { InteriorRoomOp } from './interiorDef';
import { parseFacadeOp, parseWeatheringOp } from './feature';
import { parseRoofOp, parseStaircaseOp } from './featureInterior';
import { parseInteriorOp } from './interior';
import { parseCanopyOp, parseLimbOp } from './treeOps';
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
  assertAllowedAttrs,
  failAst,
  parseFloorJetty,
  pickOptStrs,
  readAssignEntry,
  readBlockAssigns,
  type AttrEntry,
} from './grammar';

const SIMPLE_OPS = new Set(['set', 'carve', 'box', 'hollow', 'walls', 'frame']);

const parseSimpleOp = (stmt: AshfoxNamedBlock, file: string): StructureOp => {
  const attrs = readBlockAssigns(stmt.block, file);
  const op = stmt.blockKind;
  if (op === 'set') {
    assertAllowedAttrs(file, stmt.span, attrs, new Set(['at', 'block', 'facing']));
    return {
      op: 'set',
      at: asVec3(file, stmt.span, attrs.at, 'at'),
      block: asStr(file, stmt.span, attrs.block, 'block'),
      facing: asOptFacing(file, stmt.span, attrs.facing),
    };
  }
  if (op === 'carve') {
    assertAllowedAttrs(file, stmt.span, attrs, new Set(['from', 'to']));
    return {
      op: 'carve',
      from: asVec3(file, stmt.span, attrs.from, 'from'),
      to: asVec3(file, stmt.span, attrs.to, 'to'),
    };
  }
  assertAllowedAttrs(file, stmt.span, attrs, new Set(['from', 'to', 'block']));
  return {
    op: op as 'box' | 'hollow' | 'walls' | 'frame',
    from: asVec3(file, stmt.span, attrs.from, 'from'),
    to: asVec3(file, stmt.span, attrs.to, 'to'),
    block: asStr(file, stmt.span, attrs.block, 'block'),
  };
};

const parsePlaceOp = (stmt: AshfoxNamedBlock, file: string): StructureOp => {
  if (!stmt.name) return failAst(file, stmt.span, 'place <prefab> { ... }', 'unnamed place');
  const attrs = readBlockAssigns(stmt.block, file);
  assertAllowedAttrs(file, stmt.span, attrs, new Set(['at', 'rotate']));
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
): { readonly attrs: Record<string, AttrEntry>; readonly interior?: InteriorRoomOp } => {
  const attrs: Record<string, AttrEntry> = {};
  let interior: InteriorRoomOp | undefined;
  for (const child of block.statements) {
    if (child.kind === 'assign') {
      if (Object.hasOwn(attrs, child.path)) {
        failAst(file, child.span, `unique attribute ${child.path}`, child.path);
      }
      attrs[child.path] = readAssignEntry(child, file);
    } else if (child.kind === 'named-block') {
      interior = readRoomChildBlock(child, roomName, file, depth, interior);
    } else if (!isHookPassBare(child)) {
      failAst(file, child.span, 'property or operation', child.kind);
    }
  }
  return { attrs, ...(interior ? { interior } : {}) };
};

const parseRoomOp = (stmt: AshfoxNamedBlock, file: string, depth: number): StructureOp => {
  if (!stmt.name) return failAst(file, stmt.span, 'room <name> { ... }', 'unnamed room');
  const { attrs, interior } = splitRoomBlock(stmt.block, stmt.name, file, depth);
  assertAllowedAttrs(
    file,
    stmt.span,
    attrs,
    new Set(['from', 'size', 'kind', 'shape', 'plinth', 'floor', 'wall', 'frame', 'ceiling']),
  );
  const schema = stmt.typeRef ?? undefined;
  const kind =
    asOptStr(file, stmt.span, attrs.kind, 'kind') ??
    (schema === 'std.courtyard' ? 'courtyard' : 'room');
  const shape = asOptStr(file, stmt.span, attrs.shape, 'shape');
  if (shape !== undefined) {
    assertClosedChoice(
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
    name: stmt.name,
    from: asVec2(file, stmt.span, attrs.from, 'from'),
    size: asVec2(file, stmt.span, attrs.size, 'size'),
    kind,
    ...(schema ? { schema } : {}),
    ...(shape ? { shape: shape as 'rect' | 'octagon' } : {}),
    ...pickOptStrs(file, stmt.span, attrs, [
      ['plinth', 'plinth'],
      ['floor', 'floor'],
      ['wall', 'wall'],
      ['frame', 'frame'],
      ['ceiling', 'ceiling'],
    ]),
    ...(interior ? { interior } : {}),
  };
};

const parseAnchorOp = (stmt: AshfoxNamedBlock, file: string): StructureOp => {
  if (!stmt.name || !stmt.typeRef) {
    return failAst(file, stmt.span, 'anchor <name> : <schema> { ... }', stmt.name ?? 'unnamed');
  }
  if (!isSocketSchema(stmt.typeRef)) return { op: 'hook_decl' };
  const attrs = readBlockAssigns(stmt.block, file);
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
  block: AshfoxBlock,
  file: string,
  depth: number,
): {
  readonly attrs: Record<string, AttrEntry>;
  readonly ops: readonly StructureSourceOp[];
} => {
  const attrs: Record<string, AttrEntry> = {};
  const ops: StructureSourceOp[] = [];
  for (const child of block.statements) {
    if (child.kind === 'assign') {
      if (Object.hasOwn(attrs, child.path)) {
        failAst(file, child.span, `unique attribute ${child.path}`, child.path);
      }
      attrs[child.path] = readAssignEntry(child, file);
    } else if (child.kind === 'named-block') {
      ops.push(parseSingleOp(child, file, depth + 1));
    } else if (isHookPassBare(child)) {
      ops.push({ op: 'hook_decl' });
    } else {
      failAst(file, child.span, 'property or operation', child.kind);
    }
  }
  return { attrs, ops };
};

const parseFloorOp = (stmt: AshfoxNamedBlock, file: string, depth: number): StructureSourceOp => {
  if (!stmt.name) return failAst(file, stmt.span, 'floor <name> { ... }', 'unnamed floor');
  const { attrs, ops } = splitOpContainer(stmt.block, file, depth);
  assertAllowedAttrs(
    file,
    stmt.span,
    attrs,
    new Set(['y', 'height', 'jetty', 'jetty_n', 'jetty_s', 'jetty_e', 'jetty_w']),
  );
  const jetty = parseFloorJetty(file, stmt.span, attrs);
  return {
    op: 'floor',
    name: stmt.name,
    y: asScalar(file, stmt.span, attrs.y, 'y'),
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
  const { attrs, ops } = splitOpContainer(stmt.block, file, depth);
  if (stmt.blockKind === 'repeat') {
    assertAllowedAttrs(file, stmt.span, attrs, new Set(['axis', 'count', 'step']));
    const axis = attrs.axis?.value;
    if (axis !== 'x' && axis !== 'y' && axis !== 'z')
      failAst(file, attrs.axis?.span ?? stmt.span, 'axis=x|y|z', String(axis ?? ''), [
        'x',
        'y',
        'z',
      ]);
    const count = asScalar(file, stmt.span, attrs.count, 'count');
    const step = attrs.step ? asInt(file, stmt.span, attrs.step, 'step') : 1;
    if (
      (typeof count === 'number' && (!Number.isInteger(count) || count < 0 || count > 64)) ||
      step === 0
    ) {
      failAst(file, stmt.span, 'count 0..64 and non-zero step', `${count}/${step}`);
    }
    return { op: 'repeat', axis: axis as RepeatAxis, count, step, ops };
  }
  assertAllowedAttrs(file, stmt.span, attrs, new Set(['axis', 'center']));
  const axis = attrs.axis?.value;
  if (axis !== 'x' && axis !== 'z')
    failAst(file, attrs.axis?.span ?? stmt.span, 'axis = x|z', String(axis), ['x', 'z']);
  return {
    op: 'mirror',
    axis: axis as MirrorAxis,
    center: asInt(file, stmt.span, attrs.center, 'center'),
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

export const parseSingleOp = (
  stmt: AshfoxNamedBlock,
  file: string,
  depth: number,
): StructureSourceOp => {
  if (depth > 12) failAst(file, stmt.span, 'structure nesting <= 12', 'deep op');
  const kw = stmt.blockKind;
  if (SIMPLE_OPS.has(kw)) return parseSimpleOp(stmt, file);
  if (kw === 'anchor') return parseAnchorOp(stmt, file);
  if (HOOK_PASS_KINDS.has(kw)) return { op: 'hook_decl' };
  const leaf: Readonly<Record<string, (s: AshfoxNamedBlock, f: string) => StructureSourceOp>> = {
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

export const parseOpStatements = (
  statements: readonly AshfoxStatement[],
  file: string,
  depth = 0,
): readonly StructureSourceOp[] =>
  statements.map((stmt) => {
    if (isHookPassBare(stmt)) return { op: 'hook_decl' };
    if (stmt.kind !== 'named-block')
      return failAst(file, stmt.span, 'structure operation block', stmt.kind);
    return parseSingleOp(stmt, file, depth + 1);
  });
