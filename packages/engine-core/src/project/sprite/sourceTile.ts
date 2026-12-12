import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettingsValue,
  type AshfoxBlockSettings,
} from '../../settings';
import type { AshfoxNamedBlock, AshfoxStatement } from '../program/syntax/blockAst';
import type { SourceSpan } from '../source/contract';
import { SpriteInputError } from './contract';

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
  'r2',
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
  if ('palette' in item) {
    syntaxFail(file, decl.span, 'material declarations (sprite palette removed)', 'palette');
  }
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
    layers: item.layers as readonly Record<string, unknown>[],
  };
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
