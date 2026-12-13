import { type DiagnosticDetails } from '@ashfox/internal-contracts';
import type { AssetSymbolId } from '../contract';
import type { SourceSpan } from '../../../../project/source/contract';
import type { CylinderLayoutShape } from '../../../../model/cylinderLayout';
import type { Vec3 } from '../../../../model/identity';
import type { TextureAuthoringTelemetry } from '../../../../model/telemetry';
import type { TextureAsset } from '../../../../model/texture';

export interface BoneTransform {
  readonly origin: Vec3;
  readonly rotation: Vec3;
}

export interface PlaneBasisSpec {
  readonly u: Vec3;
  readonly v: Vec3;
  readonly normal: Vec3;
}

export interface SceneObb {
  readonly id: string;
  readonly chartKey: string | null;
  readonly origin: Vec3;
  readonly size: Vec3;
  readonly pivot: Vec3;
  readonly position: Vec3;
  readonly rotation: Vec3;
  readonly ownerOrigin: Vec3;
  readonly ancestors: readonly BoneTransform[];
  readonly planeBasis?: PlaneBasisSpec;
  /** Cylinder charts map texels through the shared cylinder layout, not the bounding box. */
  readonly cylinder?: CylinderLayoutShape;
  readonly center: Vec3;
  readonly half: Vec3;
  readonly ax: Vec3;
  readonly ay: Vec3;
  readonly az: Vec3;
  readonly aabbMin: Vec3;
  readonly aabbMax: Vec3;
}

/** The normalized chart record consumed by canonical lowering. */
export interface AssetTextureChartPlan {
  readonly id: string;
  readonly layout: 'box' | 'flat';
  readonly origin: readonly [number, number];
  readonly width: number;
  readonly height: number;
  readonly density: 1 | 2 | 4;
  readonly coverage: string | null;
  readonly eyePixels?: () => Iterable<number>;
  /** Source owner retained for canonical lowering diagnostics. */
  readonly span: SourceSpan;
}

/** Geometry usage collected after component instantiation. */
export interface AssetTextureUsage {
  readonly path: string;
  readonly chart: string;
  readonly shape: Readonly<
    | {
        readonly kind: 'box';
        readonly size: readonly [number, number, number];
      }
    | {
        readonly kind: 'flat';
        readonly size: readonly [number, number];
      }
  >;
  readonly span: SourceSpan;
}

/**
 * Compiler-private texture product. All source operations have already been
 * reduced to the canonical texture raster and its deterministic PNG digest.
 */
export interface AssetTexturePlan {
  readonly surfaceSymbol: AssetSymbolId;
  readonly texture: TextureAsset;
  readonly charts: Readonly<Record<string, AssetTextureChartPlan>>;
  readonly telemetry?: TextureAuthoringTelemetry;
}

export type AssetTextureIssue = (
  path: string,
  span: SourceSpan,
  code: string,
  message: string,
  hint?: string,
  details?: DiagnosticDetails,
) => void;
