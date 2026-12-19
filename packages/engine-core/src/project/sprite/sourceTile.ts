import { SourceFailureError } from '../source/failure';
import { readDeclaration, literalExpression } from '@ashfox/internal-contracts';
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
  'size',
  'width',
  'height',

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

export interface SpriteTileDraft {
  canvas?: readonly [number, number];
  readonly layers: Record<string, unknown>[];
  readonly properties: Record<string, unknown>;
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

/** Lowers an `export resource <id> : tile { ... }` block (64x64 default when canvas is omitted). */
export const lowerSpriteTileDecl = (
  file: string,
  decl: AshfoxNamedBlock,
  lowerStmt: (stmt: AshfoxStatement, draft: SpriteTileDraft) => void,
  blocks: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
): SpriteTileDecl => {
  const draft: SpriteTileDraft = { layers: [], properties: {} };
  SourceFailureError.readStatements(decl.block.statements, (stmt) => lowerStmt(stmt, draft));
  const schema = declarationSchemas.sprite.tile;
  const span = decl.span;
  const entries = Object.entries(draft.properties).map(([key, value]) => ({
    key,
    value: { ...literalExpression(value), span },
    span,
  }));
  const result = readDeclaration(schema, { span, entries }, { schemas: {}, imports: new Set() });
  const error = result.diagnostics[0];
  if (error)
    return syntaxFail(
      file,
      span,
      error.expected?.range
        ? 'number ' + error.expected.range.join('..')
        : Object.keys(schema.fields).join(' | '),
      error.actual ?? '',
    );
  const fields = result.value!;
  return {
    id: decl.name!,
    profile: 'tile',
    canvas: draft.canvas ?? [64, 64],
    roughness: fields.roughness as number,
    metallic: fields.metallic as number,
    normalStrength: resolveSettingsValue(
      fields.normal_strength as number | undefined,
      blocks.normalStrength,
    ),
    layers: draft.layers,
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
    Array.isArray(shape.from) &&
    Array.isArray(shape.to)
  ) {
    shadeRec.axis = [shape.from, shape.to];
  }
};
