import type { SourceSpan } from '../../source/contract';

import type { ProgramExpr, ProgramProperty, ProgramTextureMask } from './shared';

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
  roughnessVariation: 'roughness_variation',
  normalStrength: 'normal_strength',
  edgeWear: 'edge_wear',
} as const);

export const PBR_KEYS = Object.freeze(Object.values(PBR_PROPERTY));
export const STAMP_USE_KEYS = Object.freeze(['at', 'anchor', 'offset', 'protect', 'flip']);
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
  | ProgramTextureMask
  | ProgramTextureGrain;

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

export type GrainCell = readonly [number, number, number];

/** Deterministic within-ramp tone variation. Directional grain comes from unequal axes. */
export type GrainTone =
  | { readonly kind: 'cluster'; readonly cell: GrainCell; readonly midCell: GrainCell }
  | {
      readonly kind: 'blur';
      readonly radius: GrainCell;
      readonly salt: number;
      readonly cut: number;
    }
  | {
      readonly kind: 'bands';
      readonly cell: GrainCell;
      readonly salt: number;
      readonly cut: number;
      readonly checker: boolean;
    };

/** Height field behind normals and roughness variation. */
export type GrainRelief = {
  readonly scale: number;
  readonly axis: 'u' | 'v' | 'both';
} & (
  | { readonly kernel: 'fbm'; readonly octaves?: number }
  | { readonly kernel: 'voronoi' | 'strata' | 'fibers' }
);

/** The one model surface representation every authored grain resource lowers into. */
export interface GrainRecipe {
  readonly tone: GrainTone | null;
  readonly relief: GrainRelief;
  readonly normalStrength: number;
}

/** What a surface without a grain resource (`none`) resolves to. */
export const NEUTRAL_GRAIN: GrainRecipe = Object.freeze({
  tone: null,
  relief: Object.freeze({ kernel: 'fbm', scale: 3, octaves: 2, axis: 'u' }),
  normalStrength: 0,
});

/**
 * A reference to a grain resource. Module resolution fills `recipe`: it replaces both the
 * texture-wide statement and a chart or face `grain` property.
 */
export interface ProgramTextureGrain {
  readonly kind: 'grain';
  readonly value: ProgramExpr;
  readonly recipe: GrainRecipe | null;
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
