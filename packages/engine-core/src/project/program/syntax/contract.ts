import type { SourceSpan } from '../../source/contract';

import type { ProgramProperty, ProgramTextureMask } from './shared';

export type {
  ProgramUnit,
  ProgramNumberExpr,
  ProgramStringExpr,
  ProgramBooleanExpr,
  ProgramColorExpr,
  ProgramNameExpr,
  ProgramUnaryExpr,
  ProgramBinaryOperator,
  ProgramVectorExpr,
  ProgramCallExpr,
  ProgramMemberExpr,
  ProgramExpr,
  ProgramProperty,
  ProgramTextureMask,
} from './shared';

export const PBR_PROPERTY = Object.freeze({
  roughness: 'roughness',
  metallic: 'metallic',
  lumaMetallic: 'luma_metallic',
  roughnessVariation: 'roughness_variation',
  normalStrength: 'normal_strength',
  edgeWear: 'edge_wear',
} as const);

export const PBR_KEYS = Object.freeze(Object.values(PBR_PROPERTY));
export const STAMP_USE_KEYS = Object.freeze([
  'at',
  'anchor',
  'offset',
  'protect',
  'flip',
  'face_role',
]);
export const CHART_PROPERTY_KEYS = Object.freeze([
  'at',
  'fill',
  'grain',
  'paint_key',
  'surface_role',
  ...PBR_KEYS,
]);

/** Deterministic source-level procedural chart pattern. */
export interface ProgramTexturePattern {
  readonly kind: 'pattern';
  readonly algorithm: 'blotch' | 'gradient' | 'border' | 'stripe' | 'ao' | 'edge';
  readonly properties: readonly ProgramProperty[];
  readonly span: SourceSpan;
}

/** Export-stable voxel or painterly face tone policy for box charts. */
export interface ProgramTextureTone {
  readonly kind: 'tone';
  readonly mode: 'voxel' | 'painterly';
  readonly span: SourceSpan;
}

export interface StampLayer {
  readonly primitive: import('../../../textures/shape/contract').MaskPrimitive;
  readonly fill: import('./shared').ProgramNameExpr;
}
export interface StampBody {
  readonly kind: 'inline';
  readonly width: number;
  readonly height: number;
  readonly layers: readonly StampLayer[];
}
export interface ProgramTextureStampDecl {
  readonly kind: 'stamp-decl';
  readonly id: string;
  readonly source:
    | StampBody
    | {
        readonly kind: 'reference';
        readonly target: import('./shared').AssetQualifiedName;
        readonly args: readonly import('./shared').ProgramNameExpr[];
      };
  readonly span: SourceSpan;
}

export interface ProgramTextureStampUse {
  readonly kind: 'stamp';
  readonly id: string;
  readonly properties: readonly ProgramProperty[];
  readonly span: SourceSpan;
}

export interface ProgramTextureChartFace {
  readonly kind: 'face';
  readonly direction: 'north' | 'south' | 'east' | 'west' | 'up' | 'down';
  readonly statements: readonly ProgramChartStatement[];
  readonly span: SourceSpan;
}

export type ProgramChartStatement =
  | ProgramProperty
  | ProgramTexturePattern
  | ProgramTextureStampUse
  | ProgramTextureChartFace
  | ProgramTextureMask;

export interface ChartBody {
  readonly parent: import('./shared').AssetQualifiedName | null;
  readonly removals: readonly ProgramTexturePattern['algorithm'][];
  readonly statements: readonly ProgramChartStatement[];
}
export type SourceChart = ProgramTextureChart & ChartBody;
export type SourceStatement = Exclude<ProgramTextureStatement, ProgramTextureChart> | SourceChart;
export interface SourceTexture extends ProgramTextureDecl {
  readonly statements: readonly SourceStatement[];
}
export interface ProgramTextureChart {
  readonly statements: readonly ProgramChartStatement[];
  readonly kind: 'chart';
  readonly id: string;
  readonly layout: 'box' | 'flat';
  readonly span: SourceSpan;
}

export interface ProgramTexturePalette {
  readonly kind: 'palette';
  readonly properties: readonly ProgramProperty[];
  readonly span: SourceSpan;
}

/** Texture-wide deterministic within-ramp microvariation pass. */
export interface ProgramTextureGrain {
  readonly kind: 'grain';
  readonly algorithm: 'clustered' | 'soft' | 'fur' | 'wood' | 'cloth' | 'brushed' | 'none';
  readonly seed: ProgramProperty | null;
  readonly span: SourceSpan;
}

export interface ProgramTextureDecl {
  readonly kind: 'texture';
  readonly id: string;
  readonly statements: readonly ProgramTextureStatement[];
  readonly span: SourceSpan;
}

export type ProgramTextureStatement =
  | ProgramProperty
  | ProgramTextureChart
  | ProgramTexturePalette
  | ProgramTextureGrain
  | ProgramTextureTone
  | ProgramTextureStampDecl;
