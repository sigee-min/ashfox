import { enumField } from '../program/syntax/domainFields';
import type { AshfoxNamedBlock } from '../program/syntax/blockAst';

import { DECK_ROOF_STYLES, OPTIONAL_ROOF_MATERIALS } from './contract';
import type {
  RoofChimneySpec,
  RoofDormerSpec,
  RoofStyle,
  StructureOpBody,
  StructureDesignRef,
} from './contract';
import {
  fields,
  type Field,
  bool,
  facing,
  int,
  material,
  nestedBlocks,
  optional,
  pair,
  sameFields,
  scalar,
  text,
  vec2,
  vec3,
  failAst,
} from './grammar';
const STAIR_STYLES = ['straight', 'l_turn', 'u_turn', 'spiral'] as const;
export const ROOF_STYLES = new Set<RoofStyle>([
  'gable',
  'hip',
  'pyramid',
  'spire',
  ...DECK_ROOF_STYLES,
]);

const staircase = fields({
  in_room: text,
  style: (f: Field) =>
    enumField(text(f), STAIR_STYLES, f.file, f.owner, STAIR_STYLES.join('|'), failAst),
  at: vec2,
  y_from: scalar,
  y_to: scalar,
  facing,
  width: int,
  stair: text,
  landing: text,
  rail: text,
  headroom: int,
});
const dormer = fields({ wall: facing, offset: int, size: pair, window: material });
const chimney = fields({
  room: text,
  corner: (f: Field) => {
    const value = text(f);
    if (!['nw', 'ne', 'sw', 'se', 'center'].includes(value))
      return failAst(f.file, f.owner, 'corner = nw|ne|sw|se|center', value);
    return value as RoofChimneySpec['corner'];
  },
  offset: pair,
  width: int,
  rise: int,
  block: material,
  cap: bool,
});
const roof = fields({
  on: text,
  style: (f: Field) => {
    const v = material(f);
    return typeof v === 'string'
      ? enumField(v, ROOF_STYLES, f.file, f.span, 'roof style', failAst)
      : v;
  },
  axis: (f: Field) =>
    enumField(String(f.value), ['x', 'z'] as const, f.file, f.owner, 'roof axis = x|z', failAst),
  from: vec3,
  to: vec3,
  overhang: int,
  pitch: (f: Field) =>
    enumField(
      String(f.value),
      ['shallow', 'standard', 'steep'] as const,
      f.file,
      f.owner,
      'pitch',
      failAst,
    ),
  stair: material,
  ridge: material,
  ...sameFields(OPTIONAL_ROOF_MATERIALS, material),
  under_eave: bool,
  battlement: bool,
});
export const parseStaircaseOp = (stmt: AshfoxNamedBlock, file: string): StructureOpBody => {
  const { values: v, required, pick } = staircase(stmt, file);
  const style = required('style'),
    width = v.width ?? 1,
    headroom = v.headroom ?? 3;
  if (width < 1 || width > 4 || headroom < 2)
    failAst(file, stmt.span, 'width 1..4 and headroom >= 2', `${width}/${headroom}`);
  return {
    op: 'staircase',
    style,
    at: required('at'),
    facing: v.facing ?? 'north',
    width,
    stair: required('stair'),
    headroom,
    ...optional('inRoom', v.in_room),
    ...pick('landing', 'rail'),
    ...optional('yFrom', v.y_from),
    ...optional('yTo', v.y_to),
  };
};
const parseRoofDormer = (
  stmt: AshfoxNamedBlock,
  file: string,
): RoofDormerSpec<StructureDesignRef> => {
  const { required, values } = dormer(stmt, file);
  const [width, height] = required('size');
  if (width < 1 || height < 2) failAst(file, stmt.span, 'dormer width >= 1, height >= 2', 'bad');
  return {
    wall: required('wall'),
    offset: values.offset ?? 0,
    width,
    height,
    ...optional('windowBlock', values.window),
  };
};
const parseRoofChimney = (
  stmt: AshfoxNamedBlock,
  file: string,
): RoofChimneySpec<StructureDesignRef> => {
  const { required, values: v, pick } = chimney(stmt, file);
  const corner = v.corner ?? 'nw',
    width = v.width ?? 1,
    rise = v.rise ?? 3;
  if (width < 1 || width > 4 || rise < 1)
    failAst(file, stmt.span, 'chimney width 1..4, rise >= 1', `${width}/${rise}`);
  return {
    ...pick('room'),
    corner,
    offset: v.offset ?? [0, 0],
    width,
    rise,
    block: required('block'),
    cap: v.cap ?? true,
  };
};
export const parseRoofOp = (
  stmt: AshfoxNamedBlock,
  file: string,
): StructureOpBody<StructureDesignRef> => {
  const blocks: AshfoxNamedBlock[] = [];
  const { values: v, required, pick } = roof(stmt, file, nestedBlocks(file, blocks));
  const style = required('style'),
    axis = v.axis ?? 'z',
    pitch = v.pitch ?? 'standard';
  if (!('on' in v) && (!('from' in v) || !('to' in v)))
    failAst(file, stmt.span, 'roof on or from/to', 'missing');
  const overhang = v.overhang ?? 0;
  if (overhang < 0 || overhang > 3) failAst(file, stmt.span, 'overhang 0..3', String(overhang));
  const dormers: RoofDormerSpec<StructureDesignRef>[] = [];
  const chimneys: RoofChimneySpec<StructureDesignRef>[] = [];
  for (const sub of blocks) {
    if (sub.blockKind === 'dormer') dormers.push(parseRoofDormer(sub, file));
    else if (sub.blockKind === 'chimney') chimneys.push(parseRoofChimney(sub, file));
    else failAst(file, sub.span, 'dormer or chimney', sub.blockKind);
  }
  const ridge = required('ridge');
  const stair =
    !('stair' in v) && (style === 'flat_parapet' || style === 'cantilever')
      ? ridge
      : required('stair');
  return {
    op: 'roof',
    style,
    axis,
    pitch,
    overhang,
    stair,
    ridge,
    ...pick('on', ...OPTIONAL_ROOF_MATERIALS, 'from', 'to'),
    ...optional('underEave', v.under_eave),
    ...pick('battlement'),
    ...(dormers.length ? { dormers } : {}),
    ...(chimneys.length ? { chimneys } : {}),
  };
};
