import type { SpriteAuthoringTelemetry } from '../../compiler/sprite/contract';
import type { SpriteNineSlice, SpriteProfile } from '../../project/sprite/contract';
import type { AshfoxSettingsOverride } from '../../settings';
import type { CanonicalTextureRaster } from '../../textures/textureRecipe/raster';
import type { AuditProfileSource, AuditSubmetric, QualityGrade } from '../contract';

export type SpriteAuditPillarId = 'silhouette' | 'color' | 'surface';

type SpriteGateId =
  | 'non_empty_canvas'
  | 'edge_smoothness'
  | 'tonal_contrast_headroom'
  | 'clip_containment'
  | 'tile_seamless_wrap'
  | 'anti_raw_noise'
  | 'tile_block_colors'
  | 'tile_confetti_ratio'
  | 'tile_luminance_spread'
  | 'nine_slice_margins'
  | 'nine_slice_stretch_invariance'
  | 'crosshair_symmetry'
  | 'hud_bar_separation'
  | 'decal_soft_alpha'
  | 'decal_no_border_clip';

export interface SpriteAuditGateResult {
  readonly id: SpriteGateId;
  readonly passed: boolean;
  readonly message: string;
  readonly fix: string;
}

export interface SpriteAuditPillarReport {
  readonly id: SpriteAuditPillarId;
  readonly label: string;
  readonly score: number;
  readonly maxScore: number;
  readonly metrics: readonly AuditSubmetric[];
}

export interface SpriteAuditDeduction {
  readonly metricId: string;
  readonly pillar: SpriteAuditPillarId | 'gate';
  readonly lostPoints: number;
  readonly summary: string;
  readonly fix: string;
}

export interface SpriteAuditInput {
  /** Authored profile; used as the audit default when no override is supplied. */
  readonly profile: SpriteProfile;
  readonly nineSlice?: SpriteNineSlice;
  readonly raster: CanonicalTextureRaster;
  readonly telemetry: SpriteAuthoringTelemetry;
}

export interface SpriteAuditOptions {
  /** Override the profile for every hard gate and scoring pillar. */
  readonly profile?: SpriteProfile;
  readonly threshold?: number;
  readonly settings?: AshfoxSettingsOverride;
}

export interface SpriteAuditReport {
  readonly schemaVersion: 1;
  /** Effective profile, also authoritative for report-driven inspection sheets. */
  readonly profile: SpriteProfile;
  readonly profileSource: AuditProfileSource;
  readonly threshold: number;
  readonly passed: boolean;
  readonly score: number;
  readonly grade: QualityGrade;
  readonly hardGates: readonly SpriteAuditGateResult[];
  readonly pillars: readonly SpriteAuditPillarReport[];
  readonly topDeductions: readonly SpriteAuditDeduction[];
}
