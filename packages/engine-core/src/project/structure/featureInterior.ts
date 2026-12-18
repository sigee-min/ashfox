import { blockSchema } from '@ashfox/internal-contracts';
import { enumField } from '../program/syntax/domainFields';
import type { AshfoxNamedBlock } from '../program/syntax/blockAst';
import type { SourceSpan } from '../source/contract';
import { DECK_ROOF_STYLES, OPTIONAL_ROOF_MATERIALS } from './contract';
import type {
  MirrorAxis,
  RoofChimneySpec,
  RoofDormerSpec,
  RoofPitch,
  RoofStyle,
  StructureOp,
  StructureSourceOp,
  StructureDesignRef,
} from './contract';
import {
  asBool,
  asInt,
  asIntVec2,
  asStr,
  asVec3,
  designReference,
  failAst,
  pickMaterials,
  pickOptStrs,
  readMaterial,
  readStructSpec,
  sf,
  splitBlockParts,
  structSpec,
  type AttrEntry,
} from './grammar';

const roofSchema = blockSchema(
  'roof',
  [],
  [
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
  ],
);

export const ROOF_STYLES = new Set<RoofStyle>([
  'gable',
  'hip',
  'pyramid',
  'spire',
  ...DECK_ROOF_STYLES,
]);

const STAIR_SPEC = structSpec<StructureOp>(
  'stair',
  {
    style: sf.choice(['straight', 'l_turn', 'u_turn', 'spiral'], 'straight|l_turn|u_turn|spiral'),
    at: sf.vec2(),
    facing: sf.facing('north'),
    width: sf.int(1, 4, 1),
    headroom: sf.int(2, 64, 3),
    stair: sf.str(),
    in_room: sf.strOpt('inRoom'),
    landing: sf.strOpt(),
    rail: sf.strOpt(),
    y_from: sf.scalarOpt('yFrom'),
    y_to: sf.scalarOpt('yTo'),
  },
  { op: 'staircase' },
);

const DORMER_SPEC = structSpec<RoofDormerSpec<StructureDesignRef>>(
  'dormer',
  {
    wall: sf.facing(),
    offset: sf.int(-1024, 1024, 0),
    size: {
      read: (e, c, k) => {
        const [width, height] = asIntVec2(c.file, c.span, e, k);
        if (width < 1 || height < 2)
          failAst(c.file, c.span, 'dormer width >= 1, height >= 2', 'bad');
        return [width, height] as const;
      },
    },
    window: sf.mat(true, 'windowBlock'),
  },
  undefined,
  (o) => {
    const [width, height] = o.size as readonly [number, number];
    const { size: _s, ...rest } = o;
    return { ...rest, width, height } as RoofDormerSpec<StructureDesignRef>;
  },
);

const CHIMNEY_SPEC = structSpec<RoofChimneySpec<StructureDesignRef>>('chimney', {
  room: sf.strOpt(),
  corner: sf.choice(['nw', 'ne', 'sw', 'se', 'center'], 'corner = nw|ne|sw|se|center', 'nw'),
  offset: {
    optional: true,
    default: [0, 0] as const,
    read: (e, c, k) => asIntVec2(c.file, c.span, e, k),
  },
  width: sf.int(1, 4, 1),
  rise: sf.int(1, 64, 3),
  block: sf.mat(),
  cap: sf.bool(true),
});

export const parseStaircaseOp = (stmt: AshfoxNamedBlock, file: string): StructureOp =>
  readStructSpec(STAIR_SPEC, stmt, file);

const parseRoofHeader = (attrs: Record<string, AttrEntry>, file: string, span: SourceSpan) => {
  const rawStyle = asStr(file, span, attrs.style, 'style');
  const style: RoofStyle | StructureDesignRef =
    (attrs.style && designReference(attrs.style.source)) ??
    enumField(rawStyle, ROOF_STYLES, file, attrs.style?.span ?? span, 'roof style', failAst);
  const axis = enumField(
    String(attrs.axis?.value ?? 'z'),
    ['x', 'z'] as const,
    file,
    span,
    'roof axis = x|z',
    failAst,
  ) as MirrorAxis;
  const pitch = enumField(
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
  const { attrs, blocks } = splitBlockParts(stmt.block, file, roofSchema);
  const { style, axis, pitch, overhang } = parseRoofHeader(attrs, file, stmt.span);
  const dormers: RoofDormerSpec<StructureDesignRef>[] = [];
  const chimneys: RoofChimneySpec<StructureDesignRef>[] = [];
  for (const sub of blocks) {
    if (sub.blockKind === 'dormer') dormers.push(readStructSpec(DORMER_SPEC, sub, file));
    else if (sub.blockKind === 'chimney') chimneys.push(readStructSpec(CHIMNEY_SPEC, sub, file));
    else failAst(file, sub.span, 'dormer or chimney', sub.blockKind);
  }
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
