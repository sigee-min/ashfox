import { SourceFailureError } from '../source/failure';
import { RETIRED_SYNTAX, readDeclaration, literalExpression } from '@ashfox/internal-contracts';
import { declarationSchemas } from '../program/syntax/schemas';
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
  SourceFailureError.readStatements(decl.block.statements, (stmt) => lowerStmt(stmt, item));
  if ('palette' in item) {
    syntaxFail(
      file,
      decl.span,
      RETIRED_SYNTAX.palette + ' declarations (sprite palette removed)',
      'palette',
    );
  }
  const schema = declarationSchemas.sprite.tile;
  const span = decl.span;
  const entries = Object.keys(schema.fields)
    .filter((key) => Object.hasOwn(item, key))
    .map((key) => ({ key, value: { ...literalExpression(item[key]), span }, span }));
  const result = readDeclaration(schema, { span, entries }, { schemas: {}, imports: new Set() });
  const error = result.diagnostics[0];
  if (error)
    return syntaxFail(
      file,
      span,
      'number ' + error.expected?.range?.join('..'),
      error.actual ?? '',
    );
  const fields = result.value!;
  return {
    id: decl.name!,
    profile: 'tile',
    canvas: item.canvas as readonly [number, number],
    roughness: fields.roughness as number,
    metallic: fields.metallic as number,
    normalStrength: resolveSettingsValue(
      fields.normal_strength as number | undefined,
      blocks.normalStrength,
    ),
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
