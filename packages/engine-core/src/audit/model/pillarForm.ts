import { auditSubmetric, ramp, round2 } from '@ashfox/internal-contracts';
import type { AssetQualityProfile } from '../../model/compiled';
import {
  resolveModelViewAxes,
  type ModelViewAxes,
  type ProjectForwardDirection,
} from '../../model/identity';
import type { AuditAnatomyReport } from './anatomy';
import {
  PROFILE_WEIGHTS,
  type AuditDeduction,
  type AuditPillarReport,
  type AuditSubmetric,
  type AuditSuggestedFix,
} from '../contract';
import type { AuditSceneGeometry } from './geometry';
import { analyzeSilhouettes } from './silhouette';

const profileFormTargets = (profile: AssetQualityProfile) => {
  if (profile === 'creature') {
    return {
      nonBoxTarget: 0.38,
      compactTarget: 1.45,
    };
  }
  if (profile === 'prop') {
    return {
      nonBoxTarget: 0.34,
      compactTarget: 1.38,
    };
  }
  return {
    nonBoxTarget: 0.08,
    compactTarget: 1.05,
  };
};

const makeDeduction = (
  metric: AuditSubmetric,
  summary: string,
  fix: string,
  suggestedFix?: AuditSuggestedFix,
): AuditDeduction | null => {
  const lost = round2(metric.maxScore - metric.score);
  if (lost < 0.5) return null;
  return {
    metricId: metric.id,
    pillar: 'form',
    lostPoints: lost,
    summary,
    targets: [],
    fix,
    ...(suggestedFix ? { suggestedFix } : {}),
  };
};

const balanceRatio = (
  profile: AssetQualityProfile,
  baseStability: boolean,
  taper: number,
): number => {
  const grounded = baseStability ? 1 : 0.2;
  if (profile === 'block') return grounded;
  return 0.65 * grounded + 0.35 * taper;
};

const computeFormMetrics = (
  profile: AssetQualityProfile,
  scene: AuditSceneGeometry,
  anatomy: AuditAnatomyReport,
  axes: ModelViewAxes,
): readonly [AuditSubmetric, AuditSubmetric] => {
  const w = PROFILE_WEIGHTS[profile];
  const t = profileFormTargets(profile);
  const count = anatomy.structuralObbs.length;
  const sil = analyzeSilhouettes(scene.obbs, scene.worldMin, scene.worldMax, axes);
  const nonBox = Math.max(0, 1 - sil.avgFillRatio);
  const rawSil =
    0.5 * ramp(nonBox, 0.03, t.nonBoxTarget) +
    0.5 * ramp(sil.avgCompactness, 1.02, t.compactTarget);
  const shapedSil = profile === 'block' ? 0.65 + 0.35 * rawSil : rawSil;
  const solidCardGuard = 1 - 0.35 * ramp(anatomy.solidPlaneCount, 0, 2);
  const silRatio =
    count === 0 ? 0 : shapedSil * (1 - 0.6 * anatomy.overlapPenalty) * solidCardGuard;
  const balRatio =
    count === 0 ? 0 : balanceRatio(profile, sil.baseStability, anatomy.taperAndArticulationScore);
  return [
    auditSubmetric(
      'form.silhouette',
      profile === 'block' ? 'Silhouette & Clean Seating' : '3-View Silhouette Breakup',
      silRatio,
      w.silhouette,
      nonBox,
      t.nonBoxTarget,
      `avgFillRatio=${round2(sil.avgFillRatio)}, overlap=${round2(anatomy.overlapPenalty)}, solidPlanes=${anatomy.solidPlaneCount}.`,
    ),
    auditSubmetric(
      'form.balance',
      'Base Stability & Taper',
      balRatio,
      w.balance,
      balRatio,
      1.0,
      `groundedBase=${sil.baseStability}, taper=${round2(anatomy.taperAndArticulationScore)}.`,
    ),
  ];
};

export const evaluateFormPillar = (
  profile: AssetQualityProfile,
  scene: AuditSceneGeometry,
  anatomy: AuditAnatomyReport,
  forward: ProjectForwardDirection,
): { readonly pillar: AuditPillarReport; readonly deductions: readonly AuditDeduction[] } => {
  const w = PROFILE_WEIGHTS[profile];
  const axes = resolveModelViewAxes(forward);
  const metrics = computeFormMetrics(profile, scene, anatomy, axes);
  const overlapDominates = anatomy.overlapPenalty > 0.25;
  const deductions = [
    makeDeduction(
      metrics[0],
      overlapDominates
        ? `Cube overlap or Z-fighting (${metrics[0].detail}).`
        : `Silhouette remains boxy (${metrics[0].detail}).`,
      overlapDominates
        ? 'Separate overlapping opaque cubes or recess socket joins cleanly.'
        : 'Taper limbs, break outer silhouettes with stepped overhangs and clean part proportions.',
      overlapDominates ? anatomy.overlapSuggestedFix : undefined,
    ),
    makeDeduction(
      metrics[1],
      `Weak base balance (${metrics[1].detail}).`,
      'Keep the center of mass over a grounded base footprint and vary part proportions cleanly.',
    ),
  ].filter((d): d is AuditDeduction => d !== null);
  const score = round2(metrics.reduce((sum, m) => sum + m.score, 0));
  return {
    pillar: { id: 'form', label: '3D Form & Silhouette', score, maxScore: w.formMax, metrics },
    deductions,
  };
};
