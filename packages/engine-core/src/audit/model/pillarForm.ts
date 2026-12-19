import { auditSubmetric, ramp, round2 } from '@ashfox/internal-contracts';
import type { AssetQualityProfile } from '../../model/compiled';
import { resolveModelViewAxes, type ProjectForwardDirection } from '../../model/identity';
import type { AuditAnatomyReport } from './anatomy';
import {
  makePillarDeduction,
  PROFILE_WEIGHTS,
  type AuditDeduction,
  type AuditPillarReport,
} from '../contract';
import type { AuditSceneGeometry } from './geometry';
import { analyzeSilhouettes } from './silhouette';

export const evaluateFormPillar = (
  profile: AssetQualityProfile,
  scene: AuditSceneGeometry,
  anatomy: AuditAnatomyReport,
  forward: ProjectForwardDirection,
): { readonly pillar: AuditPillarReport; readonly deductions: readonly AuditDeduction[] } => {
  const w = PROFILE_WEIGHTS[profile];
  const nonBoxTarget = profile === 'creature' ? 0.38 : profile === 'prop' ? 0.34 : 0.08;
  const compactTarget = profile === 'creature' ? 1.45 : profile === 'prop' ? 1.38 : 1.05;
  const count = anatomy.structuralObbs.length;
  const sil = analyzeSilhouettes(
    scene.obbs,
    scene.worldMin,
    scene.worldMax,
    resolveModelViewAxes(forward),
  );
  const nonBox = Math.max(0, 1 - sil.avgFillRatio);
  const rawSil =
    0.5 * ramp(nonBox, 0.03, nonBoxTarget) + 0.5 * ramp(sil.avgCompactness, 1.02, compactTarget);
  const shapedSil = profile === 'block' ? 0.65 + 0.35 * rawSil : rawSil;
  const silRatio =
    count === 0
      ? 0
      : shapedSil *
        (1 - 0.6 * anatomy.overlapPenalty) *
        (1 - 0.35 * ramp(anatomy.solidPlaneCount, 0, 2));
  const grounded = sil.baseStability ? 1 : 0.2;
  const balRatio =
    count === 0
      ? 0
      : profile === 'block'
        ? grounded
        : 0.65 * grounded + 0.35 * anatomy.taperAndArticulationScore;
  const metrics = [
    auditSubmetric(
      'form.silhouette',
      profile === 'block' ? 'Silhouette & Clean Seating' : '3-View Silhouette Breakup',
      silRatio,
      w.silhouette,
      nonBox,
      nonBoxTarget,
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
  ] as const;
  const overlapDominates = anatomy.overlapPenalty > 0.25;
  const deductions = [
    makePillarDeduction(
      'form',
      metrics[0],
      overlapDominates
        ? `Cube overlap or Z-fighting (${metrics[0].detail}).`
        : `Silhouette remains boxy (${metrics[0].detail}).`,
      overlapDominates
        ? 'Separate overlapping opaque cubes or recess socket joins cleanly.'
        : 'Taper limbs, break outer silhouettes with stepped overhangs and clean part proportions.',
      [],
      overlapDominates ? anatomy.overlapSuggestedFix : undefined,
    ),
    makePillarDeduction(
      'form',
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
