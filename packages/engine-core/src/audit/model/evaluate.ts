import { resolveEquipment } from './weaponGripAxis';
import type { AuditWaivers } from '../gates';
import {
  gradeForAudit,
  rankTopAuditDeductions,
  DEFAULT_AUDIT_THRESHOLD,
} from '@ashfox/internal-contracts';
import { deepFreeze } from '../../immutable';
import {
  failedGateDeductions,
  type AuditGateResult,
  type AuditModelInput,
  type AuditOptions,
  type AuditReport,
} from '../contract';
import { analyzeRasterStats } from '../raster/rasterStats';
import { analyzeAnatomy } from './anatomy';
import { analyzeSceneGeometry } from './geometry';
import { evaluateHardGates } from './hardGates';
import { evaluateFormPillar } from './pillarForm';
import { evaluateRigPillar } from './pillarRig';
import { evaluateTexturePillar } from './pillarTexture';
import { poseBonesAt } from '../../animation/worldPose';

const applyWaivers = (gates: readonly AuditGateResult[], waivers?: AuditWaivers) =>
  waivers
    ? gates.map((gate) => (waivers[gate.id] ? { ...gate, waivedReason: waivers[gate.id] } : gate))
    : gates;

/** Evaluate quantitative model + pre/post texture quality purely on CPU. */
export const evaluateAssetQuality = (
  input: AuditModelInput,
  options: AuditOptions = {},
): AuditReport => {
  const model = options.profile ? { ...input.model, profile: options.profile } : input.model;
  // Use the least restrictive scoring weights without classifying unprofiled geometry.
  const profile = model.profile ?? 'block';
  const profileSource = options.profile ? 'override' : input.model.profile ? 'authored' : 'neutral';
  const scene = analyzeSceneGeometry(model.scene, model.textures);
  const restWorld = poseBonesAt(model.scene.nodes, new Map(), 0);
  const anatomy = analyzeAnatomy(scene, model, restWorld);
  const threshold = options.threshold ?? DEFAULT_AUDIT_THRESHOLD;
  const telemetryAvailable = input.telemetry !== undefined;
  const raster = analyzeRasterStats(scene, model.textures);
  const equipment = resolveEquipment(model, scene, input.telemetry);
  const measured = evaluateHardGates(
    profile,
    scene,
    raster,
    model,
    input.telemetry,
    equipment,
    restWorld,
  );
  const hardGates = applyWaivers(
    model.profile ? measured : measured.filter((g) => g.id !== 'profile_structural_minimum'),
    input.telemetry?.waivers,
  );
  const form = evaluateFormPillar(profile, scene, anatomy, model.forward);
  const texture = evaluateTexturePillar(profile, input.telemetry, model.forward, raster);
  const rig = evaluateRigPillar(profile, model, scene, raster, restWorld, equipment.aimBone);
  const rawScore = form.pillar.score + texture.pillar.score + rig.pillar.score;
  const score = Math.max(0, Math.min(100, Math.round(rawScore)));
  const allGatesPassed = hardGates.every((g) => g.passed || !!g.waivedReason);
  const passed = allGatesPassed && score >= threshold;
  return deepFreeze({
    schemaVersion: 1 as const,
    profile: model.profile ?? 'neutral',
    profileSource,
    threshold,
    passed,
    score,
    grade: gradeForAudit(allGatesPassed, score, passed, threshold),
    hardGates,
    pillars: [form.pillar, texture.pillar, rig.pillar],
    topDeductions: rankTopAuditDeductions(failedGateDeductions(hardGates), [
      ...form.deductions,
      ...texture.deductions,
      ...rig.deductions,
    ]),
    telemetryAvailable,
  });
};

/** Format actionable delivery gate diagnostics when build/export blocks an asset. */
export const formatDeliveryGateFailure = (
  name: string,
  hasProfile: boolean,
  report: AuditReport,
): string => {
  if (!hasProfile) {
    return `Model "${name}" requires settings { profile = creature | prop | block; } before build/export.`;
  }
  const failedGates = report.hardGates.filter((g) => !g.passed && !g.waivedReason).map((g) => g.id);
  const topFixes = report.topDeductions
    .slice(0, 3)
    .map((d) => `${d.metricId}: ${d.summary} -> ${d.fix}`)
    .join(' | ');
  const gateText = failedGates.length > 0 ? ` failedGates=[${failedGates.join(', ')}]` : '';
  return `Model "${name}" failed quality gate (${report.score}/${report.threshold}, ${report.grade})${gateText}. ${topFixes}`;
};
