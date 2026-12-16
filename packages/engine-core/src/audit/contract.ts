import type { AuditGateId } from '../../../library/sdk/language/audit';
import type { AuditQualityGrade } from '@ashfox/internal-contracts';
import type { AssetQualityProfile, CompiledModel } from '../model/compiled';
import type { AssetAuthoringTelemetry } from '../model/telemetry';

export type QualityGrade = AuditQualityGrade;
export type AuditProfileSource = 'authored' | 'override' | 'inferred';
type AuditPillarId = 'form' | 'texture' | 'rig';

export type { AuditGateId };

export interface AuditSuggestedFix {
  readonly target: string;
  readonly field: string;
  readonly delta?: readonly [number, number, number];
  readonly hint: string;
}

export interface AuditFinding {
  readonly id: string;
  readonly message: string;
  readonly targets: readonly string[];
  readonly fix: string;
  readonly suggestedFix?: AuditSuggestedFix;
}

export interface AuditGateResult {
  readonly waivedReason?: string;
  readonly id: AuditGateId;
  readonly passed: boolean;
  readonly message: string;
  readonly targets: readonly string[];
  readonly fix: string;
  readonly suggestedFix?: AuditSuggestedFix;
}

export interface AuditSubmetric {
  readonly id: string;
  readonly label: string;
  readonly score: number;
  readonly maxScore: number;
  readonly value: number;
  readonly target: number;
  readonly detail: string;
}

export interface AuditPillarReport {
  readonly id: AuditPillarId;
  readonly label: string;
  readonly score: number;
  readonly maxScore: number;
  readonly metrics: readonly AuditSubmetric[];
}

export interface AuditDeduction {
  readonly metricId: string;
  readonly pillar: AuditPillarId | 'gate';
  readonly lostPoints: number;
  readonly summary: string;
  readonly targets: readonly string[];
  readonly fix: string;
  readonly suggestedFix?: AuditSuggestedFix;
}

export interface AuditModelInput {
  readonly model: CompiledModel;
  readonly telemetry?: AssetAuthoringTelemetry;
}

export interface AuditOptions {
  readonly profile?: AssetQualityProfile;
  readonly threshold?: number;
}

export interface AuditReport {
  readonly schemaVersion: 1;
  readonly profile: AssetQualityProfile;
  readonly profileSource: AuditProfileSource;
  readonly threshold: number;
  readonly passed: boolean;
  readonly score: number;
  readonly grade: QualityGrade;
  readonly hardGates: readonly AuditGateResult[];
  readonly pillars: readonly AuditPillarReport[];
  readonly topDeductions: readonly AuditDeduction[];
  readonly telemetryAvailable: boolean;
}

interface ProfileWeightSpec {
  readonly formMax: number;
  readonly textureMax: number;
  readonly rigMax: number;
  readonly silhouette: number;
  readonly balance: number;
  readonly preGrainCoverage: number;
  readonly roleDepth: number;
  readonly valueHierarchy: number;
  readonly coherenceAndFocus: number;
  readonly rigAndMotion: number;
  readonly uvEfficiency: number;
}

export const PROFILE_WEIGHTS: Readonly<Record<AssetQualityProfile, ProfileWeightSpec>> = {
  creature: {
    formMax: 26,
    textureMax: 40,
    rigMax: 34,
    silhouette: 15,
    balance: 11,
    preGrainCoverage: 14,
    roleDepth: 8,
    valueHierarchy: 10,
    coherenceAndFocus: 8,
    rigAndMotion: 23,
    uvEfficiency: 11,
  },
  prop: {
    formMax: 27,
    textureMax: 45,
    rigMax: 28,
    silhouette: 16,
    balance: 11,
    preGrainCoverage: 16,
    roleDepth: 10,
    valueHierarchy: 11,
    coherenceAndFocus: 8,
    rigAndMotion: 11,
    uvEfficiency: 17,
  },
  block: {
    formMax: 15,
    textureMax: 75,
    rigMax: 10,
    silhouette: 8,
    balance: 7,
    preGrainCoverage: 25,
    roleDepth: 19,
    valueHierarchy: 17,
    coherenceAndFocus: 14,
    rigAndMotion: 5,
    uvEfficiency: 5,
  },
};
