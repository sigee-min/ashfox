import type { AshfoxNamedBlock } from '../program/syntax/blockAst';
import { assertClosedChoice } from '../program/syntax/blockLowering';
import type { SourceSpan } from '../source/contract';
import { OPTIONAL_ROOF_MATERIALS } from './contract';
import type {
  MirrorAxis,
  RoofChimneySpec,
  RoofDormerSpec,
  RoofPitch,
  RoofStyle,
  StairStyle,
  StructureOp,
  StructureSourceOp,
  StructureDesignRef,
} from './contract';
import {
  asBool,
  asFacing,
  asInt,
  asIntVec2,
  asScalar,
  asStr,
  asVec2,
  asVec3,
  assertAllowedAttrs,
  designReference,
  failAst,
  pickMaterials,
  pickOptStrs,
  readMaterial,
  readBlockAssigns,
  splitBlockParts,
  type AttrEntry,
} from './grammar';

const STAIR_STYLES = new Set(['straight', 'l_turn', 'u_turn', 'spiral']);
const DECK_ROOF_STYLES = new Set<RoofStyle>(['flat_parapet', 'cantilever', 'armored_bulkhead']);
export const ROOF_STYLES = new Set<RoofStyle>([
  'gable',
  'hip',
  'pyramid',
  'spire',
  ...DECK_ROOF_STYLES,
]);

const STAIR_KEYS = new Set([
  'in_room',
  'style',
  'at',
  'y_from',
  'y_to',
  'facing',
  'width',
  'stair',
  'landing',
  'rail',
  'headroom',
]);

const ROOF_KEYS = new Set([
  'on',
  'style',
  'axis',
  'from',
  'to',
  'overhang',
  'pitch',
  'stair',
  'ridge',
  ...OPTIONAL_ROOF_MATERIALS,
  'under_eave',
  'battlement',
]);

export const parseStaircaseOp = (stmt: AshfoxNamedBlock, file: string): StructureOp => {
  const attrs = readBlockAssigns(stmt.block, file);
  assertAllowedAttrs(file, stmt.span, attrs, STAIR_KEYS);
  const style = assertClosedChoice(
    asStr(file, stmt.span, attrs.style, 'style'),
    STAIR_STYLES,
    file,
    stmt.span,
    'straight|l_turn|u_turn|spiral',
    failAst,
  ) as StairStyle;
  const width = attrs.width === undefined ? 1 : asInt(file, stmt.span, attrs.width, 'width');
  const headroom =
    attrs.headroom === undefined ? 3 : asInt(file, stmt.span, attrs.headroom, 'headroom');
  if (width < 1 || width > 4 || headroom < 2) {
    failAst(file, stmt.span, 'width 1..4 and headroom >= 2', `${width}/${headroom}`);
  }
  return {
    op: 'staircase',
    style,
    at: asVec2(file, stmt.span, attrs.at, 'at'),
    facing: asFacing(file, stmt.span, attrs.facing),
    width,
    stair: asStr(file, stmt.span, attrs.stair, 'stair'),
    headroom,
    ...pickOptStrs(file, stmt.span, attrs, [
      ['in_room', 'inRoom'],
      ['landing', 'landing'],
      ['rail', 'rail'],
    ]),
    ...(attrs.y_from ? { yFrom: asScalar(file, stmt.span, attrs.y_from, 'y_from') } : {}),
    ...(attrs.y_to ? { yTo: asScalar(file, stmt.span, attrs.y_to, 'y_to') } : {}),
  };
};

const parseRoofDormer = (
  stmt: AshfoxNamedBlock,
  file: string,
): RoofDormerSpec<StructureDesignRef> => {
  const attrs = readBlockAssigns(stmt.block, file);
  assertAllowedAttrs(
    file,
    stmt.span,
    attrs,
    new Set(['wall', 'offset', 'width', 'height', 'window']),
  );
  const width = asInt(file, stmt.span, attrs.width, 'width');
  const height = asInt(file, stmt.span, attrs.height, 'height');
  if (width < 1 || height < 2) failAst(file, stmt.span, 'dormer width >= 1, height >= 2', 'bad');
  return {
    wall: asFacing(file, stmt.span, attrs.wall),
    offset: attrs.offset === undefined ? 0 : asInt(file, stmt.span, attrs.offset, 'offset'),
    width,
    height,
    ...(attrs.window ? { windowBlock: readMaterial(file, stmt.span, attrs, 'window') } : {}),
  };
};

const parseRoofChimney = (
  stmt: AshfoxNamedBlock,
  file: string,
): RoofChimneySpec<StructureDesignRef> => {
  const attrs = readBlockAssigns(stmt.block, file);
  assertAllowedAttrs(
    file,
    stmt.span,
    attrs,
    new Set(['room', 'corner', 'offset', 'width', 'rise', 'block', 'cap']),
  );
  const corner = attrs.corner ? asStr(file, stmt.span, attrs.corner, 'corner') : 'nw';
  if (!['nw', 'ne', 'sw', 'se', 'center'].includes(corner)) {
    failAst(file, stmt.span, 'corner = nw|ne|sw|se|center', corner);
  }
  const width = attrs.width ? asInt(file, stmt.span, attrs.width, 'width') : 1;
  const rise = attrs.rise ? asInt(file, stmt.span, attrs.rise, 'rise') : 3;
  if (width < 1 || width > 4 || rise < 1) {
    failAst(file, stmt.span, 'chimney width 1..4, rise >= 1', `${width}/${rise}`);
  }
  return {
    ...pickOptStrs(file, stmt.span, attrs, [['room', 'room']]),
    corner: corner as RoofChimneySpec['corner'],
    offset:
      attrs.offset === undefined ? [0, 0] : asIntVec2(file, stmt.span, attrs.offset, 'offset'),
    width,
    rise,
    block: readMaterial(file, stmt.span, attrs, 'block'),
    cap: attrs.cap === undefined ? true : asBool(file, stmt.span, attrs.cap, 'cap'),
  };
};

const readRoofBlocks = (
  blocks: readonly AshfoxNamedBlock[],
  file: string,
): {
  readonly dormers: readonly RoofDormerSpec<StructureDesignRef>[];
  readonly chimneys: readonly RoofChimneySpec<StructureDesignRef>[];
} => {
  const dormers: RoofDormerSpec<StructureDesignRef>[] = [];
  const chimneys: RoofChimneySpec<StructureDesignRef>[] = [];
  for (const sub of blocks) {
    if (sub.blockKind === 'dormer') dormers.push(parseRoofDormer(sub, file));
    else if (sub.blockKind === 'chimney') chimneys.push(parseRoofChimney(sub, file));
    else failAst(file, sub.span, 'dormer or chimney', sub.blockKind);
  }
  return { dormers, chimneys };
};

const parseRoofHeader = (
  attrs: Record<string, AttrEntry>,
  file: string,
  span: SourceSpan,
): {
  readonly style: RoofStyle | StructureDesignRef;
  readonly axis: MirrorAxis;
  readonly pitch: RoofPitch;
  readonly overhang: number;
} => {
  const rawStyle = asStr(file, span, attrs.style, 'style');
  const style =
    (attrs.style && designReference(attrs.style.source)) ??
    assertClosedChoice(
      rawStyle,
      ROOF_STYLES,
      file,
      attrs.style?.span ?? span,
      'roof style',
      failAst,
    );
  const axis = assertClosedChoice(
    String(attrs.axis?.value ?? 'z'),
    ['x', 'z'] as const,
    file,
    span,
    'roof axis = x|z',
    failAst,
  ) as MirrorAxis;
  const pitch = assertClosedChoice(
    String(attrs.pitch?.value ?? 'standard'),
    ['shallow', 'standard', 'steep'] as const,
    file,
    span,
    'pitch',
    failAst,
  ) as RoofPitch;
  if (attrs.on === undefined && (attrs.from === undefined || attrs.to === undefined)) {
    failAst(file, span, 'roof on or from/to', 'missing');
  }
  const overhang = attrs.overhang ? asInt(file, span, attrs.overhang, 'overhang') : 0;
  if (overhang < 0 || overhang > 3) failAst(file, span, 'overhang 0..3', String(overhang));
  return { style, axis, pitch, overhang };
};

export const parseRoofOp = (stmt: AshfoxNamedBlock, file: string): StructureSourceOp => {
  const { attrs, blocks } = splitBlockParts(stmt.block, file);
  assertAllowedAttrs(file, stmt.span, attrs, ROOF_KEYS);
  const { style, axis, pitch, overhang } = parseRoofHeader(attrs, file, stmt.span);
  const { dormers, chimneys } = readRoofBlocks(blocks, file);
  const ridge = readMaterial(file, stmt.span, attrs, 'ridge');
  const stair =
    !attrs.stair && (style === 'flat_parapet' || style === 'cantilever')
      ? ridge
      : readMaterial(file, stmt.span, attrs, 'stair');
  return {
    op: 'roof',
    style,
    axis,
    pitch,
    overhang,
    stair,
    ridge,
    ...pickOptStrs(file, stmt.span, attrs, [['on', 'on']]),
    ...pickMaterials(file, stmt.span, attrs, OPTIONAL_ROOF_MATERIALS),
    ...(attrs.from ? { from: asVec3(file, stmt.span, attrs.from, 'from') } : {}),
    ...(attrs.to ? { to: asVec3(file, stmt.span, attrs.to, 'to') } : {}),
    ...(attrs.under_eave
      ? { underEave: asBool(file, stmt.span, attrs.under_eave, 'under_eave') }
      : {}),
    ...(attrs.battlement
      ? { battlement: asBool(file, stmt.span, attrs.battlement, 'battlement') }
      : {}),
    ...(dormers.length > 0 ? { dormers } : {}),
    ...(chimneys.length > 0 ? { chimneys } : {}),
  };
};
