import { blockSchema } from '@ashfox/internal-contracts';
import { enumField } from '../program/syntax/domainFields';
import { CARDINAL_FACINGS, CARDINAL_LABEL } from './facings';
import type { AshfoxNamedBlock } from '../program/syntax/blockAst';
import type { SourceSpan } from '../source/contract';
import { OPENING_MATERIALS } from './contract';
import type {
  StructureDesignRef,
  StructureSourceOp,
  CardinalFacing,
  FacadeOpeningSpec,
  OpeningPlacement,
  PorchSpec,
  StructureOp,
  WeatheringRule,
} from './contract';
import {
  asInt,
  asIntVec2,
  asOptStr,
  failAst,
  pickOptStrs,
  pickMaterials,
  readStructSpec,
  sf,
  splitBlockParts,
  structSpec,
  type AttrEntry,
} from './grammar';

const facadeSchemas = {
  opening: blockSchema(
    'opening',
    [],
    [
      'at',
      'offset',
      'repeat',
      'margin',
      'symmetric',
      'size',
      'y_offset',
      ...OPENING_MATERIALS,
      'recess',
      'stained_glass_color',
      'hinge',
    ],
  ),
  facade: blockSchema('facade', [], ['on']),
};

const PORCH_SPEC = structSpec<PorchSpec>('porch', {
  depth: sf.int(1, 6, 2),
  floor: sf.str(),
  pillars: sf.strOpt(),
  lamps: sf.strOpt(),
  steps: sf.strOpt(),
});

const WEATHER_SPECS = {
  ground_moss: structSpec<WeatheringRule>(
    'ground_moss',
    { rate: sf.rate(), target: sf.str(), into: sf.str(), height: sf.int(0, 16, 2) },
    { kind: 'ground_moss' },
  ),
  rust_streak: structSpec<WeatheringRule>(
    'rust_streak',
    { rate: sf.rate(0.35), length: sf.int(1, 16, 4), target: sf.strOpt(), into: sf.strOpt() },
    { kind: 'rust_streak' },
  ),
  vine_overgrowth: structSpec<WeatheringRule>(
    'vine_overgrowth',
    { rate: sf.rate(0.3), height: sf.int(1, 24, 6), target: sf.strOpt(), into: sf.strOpt() },
    { kind: 'vine_overgrowth' },
  ),
  wall_breach: structSpec<WeatheringRule>(
    'wall_breach',
    {
      rate: sf.rate(0.25),
      max_width: sf.int(1, 4, 2, 'maxWidth'),
      height: sf.int(1, 3, 2),
      target: sf.strOpt(),
      rubble: sf.strOpt(),
    },
    { kind: 'wall_breach' },
  ),
  shattered_glass: structSpec<WeatheringRule>(
    'shattered_glass',
    { rate: sf.rate(0.4), target: sf.strOpt(), shard: sf.strOpt() },
    { kind: 'shattered_glass' },
  ),
  corner_quoin: structSpec<WeatheringRule>(
    'corner_quoin',
    { target: sf.str(), corners: sf.str() },
    { kind: 'corner_quoin' },
  ),
  chimney_soot: structSpec<WeatheringRule>(
    'chimney_soot',
    { radius: sf.int(1, 8, 2), rate: sf.rate() },
    { kind: 'chimney_soot' },
  ),
};

const OPENING_KINDS = new Set<string>(['door', 'window', 'arch', 'bay_window', 'arcade']);

const readOpeningPlacement = (
  file: string,
  span: SourceSpan,
  attrs: Record<string, AttrEntry>,
): OpeningPlacement => {
  if (attrs.at !== undefined) {
    const at = attrs.at.value === 'center' ? 'center' : asInt(file, span, attrs.at, 'at');
    return {
      mode: 'at',
      at,
      ...(attrs.offset !== undefined ? { offset: asInt(file, span, attrs.offset, 'offset') } : {}),
    };
  }
  if (attrs.repeat !== undefined) {
    const count = asInt(file, span, attrs.repeat, 'repeat');
    const margin = attrs.margin === undefined ? 1 : asInt(file, span, attrs.margin, 'margin');
    if (count < 1 || margin < 0) failAst(file, span, 'repeat >= 1 and margin >= 0', String(count));
    return { mode: 'repeat', count, margin };
  }
  if (attrs.symmetric !== undefined) {
    return { mode: 'symmetric', offset: asInt(file, span, attrs.symmetric, 'symmetric') };
  }
  return failAst(file, span, 'at, repeat, or symmetric placement', 'none');
};

const defaultOpeningSize = (kind: FacadeOpeningSpec['kind']): readonly [number, number] =>
  kind === 'bay_window' ? [3, 2] : kind === 'arch' || kind === 'arcade' ? [2, 3] : [1, 2];

const readSinglePorch = (
  blocks: readonly AshfoxNamedBlock[],
  file: string,
): PorchSpec | undefined => {
  let porch: PorchSpec | undefined;
  for (const sub of blocks) {
    if (sub.blockKind !== 'porch' || porch !== undefined) {
      failAst(file, sub.span, 'single porch block', sub.blockKind);
    }
    porch = readStructSpec(PORCH_SPEC, sub, file);
  }
  return porch;
};

const parseOpening = (
  stmt: AshfoxNamedBlock,
  file: string,
): FacadeOpeningSpec<StructureDesignRef> => {
  const kind = stmt.blockKind as FacadeOpeningSpec['kind'];
  const { attrs, blocks } = splitBlockParts(stmt.block, file, facadeSchemas.opening);
  const porch = readSinglePorch(blocks, file);
  const [width, height] = attrs.size
    ? asIntVec2(file, stmt.span, attrs.size, 'size')
    : defaultOpeningSize(kind);
  const minHeight = kind === 'door' || kind === 'arcade' ? 2 : 1;
  const minWidth = kind === 'bay_window' ? 3 : 1;
  if (width < minWidth || height < minHeight) {
    failAst(file, stmt.span, 'valid opening width/height', `${width}x${height}`);
  }
  const hingeRaw = asOptStr(file, stmt.span, attrs.hinge, 'hinge');
  const hinge =
    hingeRaw === undefined
      ? undefined
      : enumField(
          hingeRaw,
          ['left', 'right'] as const,
          file,
          attrs.hinge?.span ?? stmt.span,
          'hinge = left|right',
          failAst,
        );
  return {
    kind,
    placement: readOpeningPlacement(file, stmt.span, attrs),
    width,
    height,
    ...(attrs.y_offset ? { yOffset: asInt(file, stmt.span, attrs.y_offset, 'y_offset') } : {}),
    ...(attrs.recess ? { recess: asInt(file, stmt.span, attrs.recess, 'recess') } : {}),
    ...pickMaterials(file, stmt.span, attrs, OPENING_MATERIALS),
    ...pickOptStrs(file, stmt.span, attrs, [['stained_glass_color', 'stainedGlassColor']]),
    ...(hinge !== undefined ? { hinge } : {}),
    ...(porch !== undefined ? { porch } : {}),
  };
};

const parseWallRef = (
  raw: string,
  file: string,
  span: SourceSpan,
): { readonly room: string; readonly wall: CardinalFacing } => {
  const parts = raw.split('.');
  if (parts.length !== 2) failAst(file, span, 'room.wall target', raw);
  const [room, wall] = parts as [string, string];
  return { room, wall: enumField(wall, CARDINAL_FACINGS, file, span, CARDINAL_LABEL, failAst) };
};

export const parseFacadeOp = (stmt: AshfoxNamedBlock, file: string): StructureSourceOp => {
  const { attrs, blocks } = splitBlockParts(stmt.block, file, facadeSchemas.facade);
  const targets: { readonly room: string; readonly wall: CardinalFacing }[] = [];
  if (stmt.name && stmt.name.includes('.')) {
    targets.push(parseWallRef(stmt.name, file, stmt.span));
  } else if (attrs.on !== undefined) {
    const rawOn = attrs.on.value;
    for (const item of Array.isArray(rawOn) ? rawOn : [rawOn]) {
      if (typeof item !== 'string') failAst(file, attrs.on.span, 'room.wall', String(item));
      targets.push(parseWallRef(item, file, attrs.on.span));
    }
  }
  if (targets.length === 0) failAst(file, stmt.span, 'facade room.wall or on = [...]', 'missing');
  const openings = blocks.map((sub) => {
    enumField(
      sub.blockKind,
      OPENING_KINDS,
      file,
      sub.span,
      'door, window, arch, bay_window, or arcade',
      failAst,
    );
    return parseOpening(sub, file);
  });
  return { op: 'facade', targets, openings };
};

export const parseWeatheringOp = (stmt: AshfoxNamedBlock, file: string): StructureOp => ({
  op: 'weathering',
  rules: stmt.block.statements.map((sub) => {
    if (sub.kind !== 'named-block')
      return failAst(file, sub.span, 'weathering rule block', sub.kind);
    if (!Object.hasOwn(WEATHER_SPECS, sub.blockKind)) {
      return failAst(file, sub.span, 'weather rule', sub.blockKind);
    }
    return readStructSpec(WEATHER_SPECS[sub.blockKind as keyof typeof WEATHER_SPECS], sub, file);
  }),
});
