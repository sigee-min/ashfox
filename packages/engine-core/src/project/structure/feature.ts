import { enumField } from '../program/syntax/domainFields';
import { CARDINAL_FACINGS, CARDINAL_LABEL } from './facings';
import type { AshfoxNamedBlock } from '../program/syntax/blockAst';

import type { SourceSpan } from '../source/contract';
import { OPENING_MATERIALS } from './contract';
import type {
  StructureDesignRef,
  StructureOpBody,
  CardinalFacing,
  FacadeOpeningSpec,
  OpeningPlacement,
  PorchSpec,
  WeatheringRule,
} from './contract';
import {
  fields,
  type Field,
  text,
  int,
  num,
  pair,
  material,
  sameFields,
  optional,
  nestedBlocks,
  failAst,
} from './grammar';
const OPENING_KINDS = new Set<string>(['door', 'window', 'arch', 'bay_window', 'arcade']);

const defaultOpeningSize = (kind: FacadeOpeningSpec['kind']): readonly [number, number] => {
  if (kind === 'bay_window') return [3, 2];
  if (kind === 'arch' || kind === 'arcade') return [2, 3];
  return [1, 2];
};

const validateOpeningSize = (
  kind: FacadeOpeningSpec['kind'],
  width: number,
  height: number,
  file: string,
  span: SourceSpan,
): void => {
  const minHeight = kind === 'door' || kind === 'arcade' ? 2 : 1;
  const minWidth = kind === 'bay_window' ? 3 : 1;
  if (width < minWidth || height < minHeight) {
    failAst(file, span, 'valid opening width/height', `${width}x${height}`);
  }
};

const readSinglePorch = (
  blocks: readonly AshfoxNamedBlock[],
  file: string,
): PorchSpec | undefined => {
  let porch: PorchSpec | undefined;
  for (const sub of blocks) {
    if (sub.blockKind !== 'porch' || porch !== undefined) {
      failAst(file, sub.span, 'single porch block', sub.blockKind);
    }
    porch = parsePorchBlock(sub, file);
  }
  return porch;
};

const parseWallRef = (
  raw: string,
  file: string,
  span: SourceSpan,
): { readonly room: string; readonly wall: CardinalFacing } => {
  const parts = raw.split('.');
  if (parts.length !== 2) failAst(file, span, 'room.wall target', raw);
  const [room, wall] = parts as [string, string];
  return {
    room,
    wall: enumField(wall, CARDINAL_FACINGS, file, span, CARDINAL_LABEL, failAst),
  };
};

const porchFields = fields({
  depth: int,
  floor: text,
  canopy: text,
  pillars: text,
  lamps: text,
  steps: text,
});
const openingFields = fields({
  at: (f: Field) => (f.value === 'center' ? ('center' as const) : int(f)),
  offset: int,
  repeat: (f: Field) => {
    const count = int(f);
    if (count < 1) failAst(f.file, f.span, 'repeat >= 1 and margin >= 0', String(count));
    return count;
  },
  margin: (f: Field) => {
    const margin = int(f);
    if (margin < 0) failAst(f.file, f.span, 'repeat >= 1 and margin >= 0', String(margin));
    return margin;
  },
  symmetric: int,
  size: pair,
  y_offset: int,
  ...sameFields(OPENING_MATERIALS, material),
  recess: int,
  stained_glass_color: text,
  hinge: (f: Field) =>
    enumField(text(f), ['left', 'right'] as const, f.file, f.span, 'hinge = left|right', failAst),
});
const facadeFields = fields({
  on: ({ value, file, span }: Field) =>
    (Array.isArray(value) ? value : [value]).map((item) => {
      if (typeof item !== 'string') return failAst(file, span, 'room.wall', String(item));
      return parseWallRef(item, file, span);
    }),
});
const parsePorchBlock = (stmt: AshfoxNamedBlock, file: string): PorchSpec => {
  const { values, required, pick } = porchFields(stmt, file);
  const depth = values.depth ?? 2;
  if (depth < 1 || depth > 6) failAst(file, stmt.span, 'porch depth 1..6', String(depth));
  return { depth, floor: required('floor'), ...pick('canopy', 'pillars', 'lamps', 'steps') };
};
const placement = (
  { values: v, pick }: ReturnType<typeof openingFields>,
  file: string,
  stmt: AshfoxNamedBlock,
): OpeningPlacement => {
  let result: OpeningPlacement | undefined;
  for (const field of stmt.block.statements) {
    if (field.kind !== 'assign') continue;
    const { path, span } = field;
    if (path === 'offset' && !Object.hasOwn(v, 'at')) failAst(file, span, 'offset with at', path);
    if (path === 'margin' && !Object.hasOwn(v, 'repeat'))
      failAst(file, span, 'margin with repeat', path);
    if (path !== 'at' && path !== 'repeat' && path !== 'symmetric') continue;
    if (result) failAst(file, span, 'one of at, repeat, or symmetric', path);
    switch (path) {
      case 'at':
        result = { mode: path, at: v.at!, ...pick('offset') };
        break;
      case 'repeat':
        result = { mode: path, count: v.repeat!, margin: v.margin ?? 1 };
        break;
      case 'symmetric':
        result = { mode: path, offset: v.symmetric! };
        break;
    }
  }
  return result ?? failAst(file, stmt.span, 'at, repeat, or symmetric placement', 'none');
};
const parseOpening = (
  stmt: AshfoxNamedBlock,
  file: string,
): FacadeOpeningSpec<StructureDesignRef> => {
  const kind = stmt.blockKind as FacadeOpeningSpec['kind'];
  const blocks: AshfoxNamedBlock[] = [];
  const bound = openingFields(stmt, file, nestedBlocks(file, blocks));
  const { values: v, pick } = bound;
  const porch = readSinglePorch(blocks, file);
  const [width, height] = v.size ?? defaultOpeningSize(kind);
  validateOpeningSize(kind, width, height, file, stmt.span);
  const hinge = v.hinge;
  return {
    kind,
    placement: placement(bound, file, stmt),
    width,
    height,
    ...optional('yOffset', v.y_offset),
    ...pick('recess', ...OPENING_MATERIALS),
    ...optional('stainedGlassColor', v.stained_glass_color),
    ...optional('hinge', hinge),
    ...optional('porch', porch),
  };
};
export const parseFacadeOp = (
  stmt: AshfoxNamedBlock,
  file: string,
): StructureOpBody<StructureDesignRef> => {
  const blocks: AshfoxNamedBlock[] = [];
  const { values } = facadeFields(stmt, file, nestedBlocks(file, blocks));
  const dotted = stmt.name?.includes('.');
  if (dotted && Object.hasOwn(values, 'on')) {
    const on = stmt.block.statements.find((s) => s.kind === 'assign' && s.path === 'on')!;
    failAst(file, on.span, 'one facade target source', 'on');
  }
  const targets = dotted ? [parseWallRef(stmt.name!, file, stmt.span)] : (values.on ?? []);
  if (!targets.length) failAst(file, stmt.span, 'facade room.wall or on = [...]', 'missing');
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
const bounded = (min: number, max: number) => (f: Field) => {
  const value = int(f);
  if (value < min || value > max)
    failAst(f.file, f.owner, `${f.name} ${min}..${max}`, String(value));
  return value;
};
const rate = (f: Field) => {
  const value = num(f);
  if (value < 0 || value > 1) failAst(f.file, f.owner, 'rate 0..1', String(value));
  return value;
};
const moss = fields({ height: bounded(0, 16), target: text, into: text, rate });
const rust = fields({ target: text, into: text, rate, length: bounded(1, 16) });
const vines = fields({ target: text, into: text, rate, height: bounded(1, 24) });
const breach = fields({
  target: text,
  rubble: text,
  rate,
  max_width: bounded(1, 4),
  height: bounded(1, 3),
});
const glass = fields({ target: text, shard: text, rate });
const quoin = fields({ target: text, corners: text });
const soot = fields({ radius: int, rate: num });
const parseWeatheringRule = (sub: AshfoxNamedBlock, file: string): WeatheringRule => {
  const kind = sub.blockKind;
  switch (kind) {
    case 'ground_moss': {
      const { required, values } = moss(sub, file);
      const rate = required('rate'),
        target = required('target'),
        into = required('into');
      return { kind, height: values.height ?? 2, target, into, rate };
    }
    case 'corner_quoin': {
      const { required } = quoin(sub, file);
      return { kind, target: required('target'), corners: required('corners') };
    }
    case 'chimney_soot': {
      const { values, required } = soot(sub, file);
      const radius = values.radius ?? 2,
        rate = required('rate');
      if (radius < 1 || radius > 8 || rate < 0 || rate > 1)
        failAst(file, sub.span, 'radius 1..8, rate 0..1', `${radius}/${rate}`);
      return { kind, radius, rate };
    }
    case 'rust_streak': {
      const { values, pick } = rust(sub, file);
      const rate = values.rate ?? 0.35,
        opt = pick('target', 'into');
      return { kind, rate, length: values.length ?? 4, ...opt };
    }
    case 'vine_overgrowth': {
      const { values, pick } = vines(sub, file);
      const rate = values.rate ?? 0.3,
        opt = pick('target', 'into');
      return { kind, rate, height: values.height ?? 6, ...opt };
    }
    case 'wall_breach': {
      const { values, pick } = breach(sub, file);
      return {
        kind,
        rate: values.rate ?? 0.25,
        maxWidth: values.max_width ?? 2,
        height: values.height ?? 2,
        ...pick('target', 'rubble'),
      };
    }
    case 'shattered_glass': {
      const { values, pick } = glass(sub, file);
      return { kind, rate: values.rate ?? 0.4, ...pick('target', 'shard') };
    }
    default: {
      const other = { porch: porchFields, facade: facadeFields, opening: openingFields };
      if (!Object.hasOwn(other, kind)) return failAst(file, sub.span, 'weather rule', kind);
      other[kind as keyof typeof other](sub, file);
      return failAst(file, sub.span, 'weathering rule', kind);
    }
  }
};
export const parseWeatheringOp = (stmt: AshfoxNamedBlock, file: string): StructureOpBody => {
  const rules = stmt.block.statements.map((sub) => {
    if (sub.kind !== 'named-block') {
      return failAst(file, sub.span, 'weathering rule block', sub.kind);
    }
    return parseWeatheringRule(sub, file);
  });
  return { op: 'weathering', rules };
};
