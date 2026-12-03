import type { InvariantFinding } from '../validation/contract';

export type ProductionReadinessCode =
  | 'production.geometry_missing'
  | 'production.texture_coverage_incomplete'
  | 'production.idle_missing'
  | 'production.idle_channels_missing'
  | 'production.idle_loop_invalid'
  | 'production.animation_loop_invalid'
  | 'production.animation_preview_unfaithful';

export interface ProductionReadinessFinding {
  readonly code: ProductionReadinessCode;
  readonly severity: 'error';
  readonly message: string;
  readonly path: string;
  readonly entityIds?: readonly string[];
  readonly assetIds?: readonly string[];
  readonly clipIds?: readonly string[];
  readonly idsTruncated?: boolean;
  readonly fix: string;
}

export interface ProductionReadinessCounts {
  readonly structuralErrors: number;
  readonly structuralWarnings: number;
  readonly visibleGeometry: number;
  readonly enabledVisibleFaces: number;
  readonly texturedVisibleFaces: number;
  readonly untexturedVisibleFaces: number;
  readonly idleClips: number;
  readonly idleChannels: number;
  readonly animationClips: number;
  readonly previewableAnimationClips: number;
}

export interface ProductionReadinessReport {
  readonly structurallyValid: boolean;
  readonly mechanicallyReady: boolean;
  readonly counts: ProductionReadinessCounts;
  readonly findings: readonly ProductionReadinessFinding[];
  readonly firstBlockingFinding: InvariantFinding | ProductionReadinessFinding | null;
}
