import { CURVE_KINDS } from '../../../animation/contract';
import type { TransformChannelProperty } from '../../../model/motion';
import type { ProgramExpr } from '../syntax/shared';
import type { SourceDiagnostic, SourceSpan } from '../../source/contract';

export type { AssetQualifiedName } from '../syntax/shared';

/** The asset language keeps the versioned header while using a package-aware
 * source unit.  These declarations are compiler input only; they are not a
 * runtime or persistence contract. */
export const ASHFOX_ASSET_GRAMMAR = 'ashfox 1' as const;

interface AssetSourceRef {
  readonly path: string;
  readonly span: SourceSpan;
}

export interface AssetDiagnostic extends SourceDiagnostic {
  readonly path: string;
}

export const ASSET_VALUE_TYPES = [
  'unit',
  'texel',
  'degree',
  'second',
  'ratio',
  'bool',
  'color',
  'integer',
  'string',
  'vec2<unit>',
  'vec2<ratio>',
  'vec3<unit>',
  'vec3<degree>',
  'vec3<ratio>',
  'vec2<texel>',
  'texel_rect',
] as const;
export type AssetValueType = (typeof ASSET_VALUE_TYPES)[number];
export type AssetMotionChannel = TransformChannelProperty;

// Source catmullrom lowers to the smooth runtime curve.
export const ASSET_CURVES = [...CURVE_KINDS, 'catmullrom'] as const;
export type AssetCurveName = (typeof ASSET_CURVES)[number];

export interface AssetCurveDecl {
  readonly kind: 'curve';
  readonly name: AssetCurveName;
  readonly args: readonly ProgramExpr[];
  readonly span: SourceSpan;
}

export interface AssetImportDecl {
  readonly kind: 'import';
  readonly path: string;
  readonly alias: string;
  readonly binding: 'namespace' | 'direct';
  readonly ref: AssetSourceRef;
  readonly span: SourceSpan;
}

export interface AssetFrameDecl {
  readonly kind: 'frame';
  readonly properties: readonly AssetPropertyDecl[];
  readonly span: SourceSpan;
}

export interface AssetPropertyDecl {
  readonly kind: 'property';
  readonly name: string;
  readonly value: ProgramExpr;
  readonly span: SourceSpan;
}
