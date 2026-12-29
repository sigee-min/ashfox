import type { AuditGateId } from './gates';
import {
  DEFAULT_AUDIT_THRESHOLD,
  auditSubmetric,
  gradeForAudit,
  rankTopAuditDeductions,
  round2,
  type AuditDeductionBase,
  type AuditGateBase,
  type AuditPillarReportShape,
  type AuditReportShape,
  type AuditSubmetricShape,
  type AuditSuggestedFix,
} from '@ashfox/internal-contracts';
import type {
  StructureAuditDeduction,
  StructureAuditGate,
  StructureAuditMetrics,
  StructureAuditPillar,
  StructureAuditReport,
} from '../compiler/structure/contract';
import { deepFreeze } from '../immutable';
import type { AssetQualityProfile, CompiledModel } from '../model/compiled';
import type { AssetAuthoringTelemetry } from '../model/telemetry';

type AuditProfileSource = 'authored' | 'override' | 'neutral';
type AuditPillarId = 'form' | 'texture' | 'rig';

export type { AuditGateId };

export interface AuditGateResult extends AuditGateBase<AuditGateId> {
  readonly waivedReason?: string;
}

export type AuditPillarReport = AuditPillarReportShape<AuditPillarId>;

export type AuditDeduction = AuditDeductionBase<AuditPillarId>;

export interface AuditModelInput {
  readonly model: CompiledModel;
  readonly telemetry?: AssetAuthoringTelemetry;
}

export interface AuditOptions {
  readonly profile?: AssetQualityProfile;
  readonly threshold?: number;
}

export interface AuditReport extends AuditReportShape<
  AssetQualityProfile | 'neutral',
  AuditGateResult,
  AuditPillarReport,
  AuditDeduction
> {
  readonly profileSource: AuditProfileSource;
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

type StructureScoreTuple = readonly [
  id: string,
  label: string,
  ratio: number,
  maxScore: number,
  value: number,
  target: number,
  detail: string,
  fix: string,
];

export const scoreStructureSpecs = <P extends string>(
  pillar: P,
  specs: readonly StructureScoreTuple[],
): {
  readonly score: number;
  readonly metrics: readonly AuditSubmetricShape[];
  readonly deductions: readonly AuditDeductionBase<P>[];
} => {
  const metrics: AuditSubmetricShape[] = [];
  const deductions: AuditDeductionBase<P>[] = [];
  let score = 0;
  for (const [id, label, ratio, maxScore, value, target, detail, fix] of specs) {
    const metric = auditSubmetric(id, label, ratio, maxScore, value, target, detail);
    metrics.push(metric);
    score += metric.score;
    const lostPoints = round2(metric.maxScore - metric.score);
    if (lostPoints > 0.25) {
      deductions.push({
        metricId: metric.id,
        pillar,
        lostPoints,
        summary: `${metric.label}: ${metric.detail}`,
        targets: [],
        fix,
      });
    }
  }
  return { score: round2(score), metrics, deductions };
};

export const makePillarDeduction = (
  pillar: AuditPillarId,
  metric: AuditSubmetricShape,
  summary: string,
  fix: string,
  targets: readonly string[] = [],
  suggestedFix?: AuditSuggestedFix,
): AuditDeduction | null => {
  const lostPoints = round2(metric.maxScore - metric.score);
  if (lostPoints < 0.5) return null;
  return {
    metricId: metric.id,
    pillar,
    lostPoints,
    summary,
    targets,
    fix,
    ...(suggestedFix ? { suggestedFix } : {}),
  };
};

export const failedGateDeductions = (
  gates: readonly (AuditGateBase & { readonly waivedReason?: string })[],
): readonly AuditDeductionBase<never>[] =>
  gates
    .filter((g) => !g.passed && !g.waivedReason)
    .map((g) => ({
      metricId: `gate.${g.id}`,
      pillar: 'gate' as const,
      lostPoints: 100,
      summary: g.message,
      targets: g.targets,
      fix: g.fix,
      ...(g.suggestedFix ? { suggestedFix: g.suggestedFix } : {}),
    }));

export interface AuditGateIssue {
  readonly message: string;
  readonly suggestedFix: AuditSuggestedFix;
}

export const makeAuditGate = <TId extends string = string>(
  id: TId,
  passed: boolean,
  message: string,
  targets: readonly string[],
  fix: string,
  suggestedFix?: AuditSuggestedFix,
): AuditGateBase<TId> => ({
  id,
  passed,
  message,
  targets,
  fix,
  ...(suggestedFix ? { suggestedFix } : {}),
});

export const makeIssueGate = <TId extends string>(
  id: TId,
  issues: readonly AuditGateIssue[],
  passMessage: string,
  fix: string,
): AuditGateBase<TId> =>
  makeAuditGate(
    id,
    issues.length === 0,
    issues.length === 0 ? passMessage : issues[0]!.message,
    issues.slice(0, 6).map((issue) => issue.message),
    fix,
    issues[0]?.suggestedFix,
  );

export const makeStructurePillar = (
  id: StructureAuditPillar['id'],
  label: string,
  metrics: StructureAuditPillar['metrics'],
  score = metrics.reduce((sum, m) => sum + m.score, 0),
): StructureAuditPillar => ({
  id,
  label,
  score,
  maxScore: metrics.reduce((sum, m) => sum + m.maxScore, 0),
  metrics,
});

export const buildStructureAuditReport = (
  profile: StructureAuditReport['profile'],
  gates: readonly StructureAuditGate[],
  pillars: readonly StructureAuditPillar[],
  rawScore: number,
  deductions: readonly StructureAuditDeduction[],
  metrics: StructureAuditMetrics,
): StructureAuditReport => {
  const allGatesPass = gates.every((g) => g.passed);
  const score = Math.max(0, Math.min(allGatesPass ? 100 : 45, rawScore));
  const passed = allGatesPass && score >= DEFAULT_AUDIT_THRESHOLD;
  return deepFreeze({
    schemaVersion: 1 as const,
    profile,
    threshold: DEFAULT_AUDIT_THRESHOLD,
    passed,
    score,
    grade: gradeForAudit(allGatesPass, score, passed, DEFAULT_AUDIT_THRESHOLD),
    hardGates: gates,
    pillars,
    topDeductions: rankTopAuditDeductions(failedGateDeductions(gates), deductions),
    metrics,
  });
};
