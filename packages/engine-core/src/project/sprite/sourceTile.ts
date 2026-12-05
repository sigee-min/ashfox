import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettingsValue,
  type AshfoxBlockSettings,
} from '../../settings';
import type { AshfoxNamedBlock, AshfoxStatement } from '../program/syntax/blockAst';
import type { SourceSpan } from '../source/contract';
import { SpriteInputError } from './contract';

export const SHAPE_KINDS = new Set([
  'rect',
  'round_rect',
  'chamfer_box',
  'ellipse',
  'circle',
  'capsule',
  'polygon',
  'line',
  'blade',
  'arc',
  'ring',
  'star',
  'bezier',
  'badge',
]);

export const PIXEL_KEYS = new Set([
  'at',
  'from',
  'to',
  'canvas',
  'slice',
  'feather',
  'inset',
  'bevel_width',
  'axis',
  'x',
  'y',
  'width',
  'height',
  'cx',
  'cy',
  'rx',
  'ry',
  'r',
  'r2',
  'x1',
  'y1',
  'x2',
  'y2',
  'radius',
  'chamfer',
  'thickness',
  'end_thickness',
  'base_width',
  'tip_width',
  'belly',
  'curve',
  'outer_r',
  'inner_r',
  'roundness',
  'size',
  'stroke',
  'points',
  'period',
  'scale',
  'edge_width',
  'mortar',
  'joint',
  'stagger',
  'offset',
]);

export interface SpriteTileDecl {
  readonly id: string;
  readonly profile: 'tile';
  readonly canvas: readonly [number, number];
  readonly roughness: number;
  readonly metallic: number;
  readonly normalStrength: number;
  readonly palette: Readonly<Record<string, string>>;
  readonly layers: readonly Record<string, unknown>[];
}

const syntaxFail = (file: string, span: SourceSpan, expected: string, actual: string): never => {
  throw new SpriteInputError({
    code: 'sprite.syntax',
    file,
    span,
    expected,
    actual,
  });
};

const lowerTileScalar = (
  val: unknown,
  fallback: number,
  min: number,
  max: number,
  file: string,
  span: SourceSpan,
): number => {
  if (val === undefined) return fallback;
  if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max) {
    return syntaxFail(file, span, `number ${min}..${max}`, String(val));
  }
  return val;
};

/** Lowers an `export tile <id> { ... }` sprite module block (64x64 default canvas). */
export const lowerSpriteTileDecl = (
  file: string,
  decl: AshfoxNamedBlock,
  lowerStmt: (stmt: AshfoxStatement, target: Record<string, unknown>) => void,
  blocks: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
): SpriteTileDecl => {
  const item: Record<string, unknown> = {
    id: decl.name!,
    profile: 'tile',
    canvas: [64, 64],
    layers: [],
  };
  for (const stmt of decl.block.statements) lowerStmt(stmt, item);
  const explicitNormalStrength =
    item.normal_strength === undefined
      ? undefined
      : lowerTileScalar(item.normal_strength, blocks.normalStrength, 0, 4, file, decl.span);
  return {
    id: decl.name!,
    profile: 'tile',
    canvas: item.canvas as readonly [number, number],
    roughness: lowerTileScalar(item.roughness, 0.85, 0, 1, file, decl.span),
    metallic: lowerTileScalar(item.metallic, 0, 0, 1, file, decl.span),
    normalStrength: resolveSettingsValue(explicitNormalStrength, blocks.normalStrength),
    palette: (item.palette ?? {}) as Readonly<Record<string, string>>,
    layers: item.layers as readonly Record<string, unknown>[],
  };
};

const readPairPoint = (val: unknown, file: string, span: SourceSpan): readonly [number, number] => {
  if (
    !Array.isArray(val) ||
    val.length !== 2 ||
    typeof val[0] !== 'number' ||
    typeof val[1] !== 'number'
  ) {
    return syntaxFail(file, span, '(x, y) coordinates', String(val));
  }
  return [val[0], val[1]];
};

export const SHAPE_KEYS_BY_KIND: Readonly<Record<string, readonly string[]>> = {
  polygon: ['points', 'radius'],
  rect: ['x', 'y', 'width', 'height', 'radius', 'chamfer', 'rotation'],
  round_rect: ['x', 'y', 'width', 'height', 'radius', 'rotation'],
  chamfer_box: ['x', 'y', 'width', 'height', 'chamfer', 'rotation'],
  ellipse: ['cx', 'cy', 'rx', 'ry', 'rotation'],
  circle: ['cx', 'cy', 'r', 'radius'],
  capsule: ['from', 'to', 'x1', 'y1', 'x2', 'y2', 'radius', 'r2'],
  line: ['from', 'to', 'x1', 'y1', 'x2', 'y2', 'thickness'],
  blade: ['from', 'to', 'x1', 'y1', 'x2', 'y2', 'base_width', 'tip_width', 'belly', 'curve'],
  arc: ['cx', 'cy', 'r', 'radius', 'thickness', 'start_deg', 'end_deg', 'cap'],
  ring: ['cx', 'cy', 'r', 'radius', 'thickness'],
  star: ['cx', 'cy', 'outer_r', 'inner_r', 'points', 'rotation', 'roundness'],
  bezier: ['points', 'thickness', 'end_thickness'],
  badge: ['variant', 'cx', 'cy', 'rx', 'ry', 'size', 'rotation', 'text', 'stroke'],
};

const normalizeCircleOrArcOrRing = (
  kind: string,
  body: Record<string, unknown>,
): Record<string, unknown> => {
  if (kind === 'circle') {
    const r = body.r ?? body.radius;
    const out: Record<string, unknown> = { kind: 'ellipse', cx: body.cx, cy: body.cy };
    if (r !== undefined) {
      out.rx = r;
      out.ry = r;
    }
    return out;
  }
  const out: Record<string, unknown> = { kind, ...body };
  if (out.radius === undefined && out.r !== undefined) {
    out.radius = out.r;
  }
  delete out.r;
  return out;
};

const normalizeRectOrBadge = (
  kind: string,
  body: Record<string, unknown>,
): Record<string, unknown> => {
  if (kind === 'round_rect' || kind === 'chamfer_box') {
    return { kind: 'rect', ...body };
  }
  if (kind === 'badge') {
    const out: Record<string, unknown> = { kind, ...body };
    if (out.size !== undefined) {
      if (out.rx === undefined) out.rx = out.size;
      if (out.ry === undefined) out.ry = out.size;
      delete out.size;
    }
    return out;
  }
  return { kind, ...body };
};

export const normalizeShapeBlock = (
  kind: string,
  body: Record<string, unknown>,
  file: string,
  span: SourceSpan,
): Record<string, unknown> => {
  if (kind === 'circle' || kind === 'arc' || kind === 'ring') {
    return normalizeCircleOrArcOrRing(kind, body);
  }
  if (kind === 'round_rect' || kind === 'chamfer_box' || kind === 'badge') {
    return normalizeRectOrBadge(kind, body);
  }
  if (
    (kind === 'capsule' || kind === 'line' || kind === 'blade') &&
    ('from' in body || 'to' in body)
  ) {
    const [x1, y1] = readPairPoint(body.from, file, span);
    const [x2, y2] = readPairPoint(body.to, file, span);
    const out: Record<string, unknown> = { kind, ...body, x1, y1, x2, y2 };
    delete out.from;
    delete out.to;
    return out;
  }
  return { kind, ...body };
};

export const deriveCylinderAxis = (
  shape: Readonly<Record<string, unknown>>,
  layerBody: Record<string, unknown>,
): void => {
  const shade = layerBody.shade;
  if (!shade || typeof shade !== 'object' || Array.isArray(shade)) return;
  const shadeRec = shade as Record<string, unknown>;
  if ((shadeRec.form !== 'cylinder' && shadeRec.form !== 'bevel') || 'axis' in shadeRec) return;
  if (
    (shape.kind === 'capsule' || shape.kind === 'line' || shape.kind === 'blade') &&
    typeof shape.x1 === 'number' &&
    typeof shape.y1 === 'number' &&
    typeof shape.x2 === 'number' &&
    typeof shape.y2 === 'number'
  ) {
    shadeRec.axis = [
      [shape.x1, shape.y1],
      [shape.x2, shape.y2],
    ];
  }
};
