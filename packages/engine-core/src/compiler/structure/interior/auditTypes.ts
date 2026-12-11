import type { AuditQualityGrade, AuditSubmetricShape } from '@ashfox/internal-contracts';

export interface InteriorRoomPalette {
  readonly floor?: string;
  readonly wall?: string;
  readonly trim?: string;
  readonly ceiling?: string;
  readonly plinth?: string;
}

export interface InteriorAuditMetrics {
  readonly volume_feature_count: number;
  readonly shell_layer_count: number;
  readonly light_fixture_count: number;
  readonly sunlit_opening_count: number;
  readonly organic_calibration_delta: number;
  readonly clear_path_ratio: number;
  readonly min_headroom_b: number;
  readonly comfortable_headroom_ratio: number;
  readonly floating_block_count: number;
  readonly blocked_opening_count: number;
  readonly playable_hook_count: number;
  readonly activity_completeness_ratio?: number;
  readonly clutter_match_ratio?: number;
  readonly finish_appropriate?: boolean;
}

export interface InteriorAuditGate {
  readonly id: string;
  readonly passed: boolean;
  readonly message: string;
  readonly fix: string;
  readonly targets?: readonly string[];
}

export interface InteriorAuditReport {
  readonly schema_version: 1;
  readonly passed: boolean;
  readonly score: number;
  readonly grade: AuditQualityGrade;
  readonly hard_gates: readonly InteriorAuditGate[];
  readonly submetrics: readonly AuditSubmetricShape[];
  readonly metrics: InteriorAuditMetrics;
}
