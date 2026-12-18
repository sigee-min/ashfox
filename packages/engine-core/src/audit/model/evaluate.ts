import {
  gradeForAudit,
  rankTopAuditDeductions,
  DEFAULT_AUDIT_THRESHOLD,
} from '@ashfox/internal-contracts';
import { deepFreeze } from '../../immutable';
import { jointBinding } from '../../model/joint';
import type { AssetQualityProfile, CompiledModel } from '../../model/compiled';
import type {
  AuditDeduction,
  AuditGateResult,
  AuditModelInput,
  AuditOptions,
  AuditProfileSource,
  AuditReport,
} from '../contract';
import { analyzeRasterStats } from '../raster/rasterStats';
import { analyzeAnatomy } from './anatomy';
import { analyzeSceneGeometry, type AuditSceneGeometry } from './geometry';
import { evaluateHardGates } from './hardGates';
import { evaluateFormPillar } from './pillarForm';
import { evaluateRigPillar } from './pillarRig';
import { evaluateTexturePillar } from './pillarTexture';
import { poseBonesAt } from './poseObb';

const resolveProfile = (
  model: CompiledModel,
  scene: AuditSceneGeometry,
  override?: AssetQualityProfile,
): { readonly profile: AssetQualityProfile; readonly source: AuditProfileSource } => {
  if (override !== undefined) return { profile: override, source: 'override' };
  if (model.profile !== undefined) return { profile: model.profile, source: 'authored' };
  const clipCount = Object.keys(model.animations).length;
  if (scene.boneCount >= 3 && clipCount > 0) return { profile: 'creature', source: 'inferred' };
  if (scene.obbs.length >= 3) return { profile: 'prop', source: 'inferred' };
  return { profile: 'block', source: 'inferred' };
};

const buildTopDeductions = (
  gates: readonly AuditGateResult[],
  pillarDeductions: readonly AuditDeduction[],
): readonly AuditDeduction[] => {
  const gateDeductions: AuditDeduction[] = gates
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
  return rankTopAuditDeductions(gateDeductions, pillarDeductions);
};

const applyWaivers = (
  gates: readonly AuditGateResult[],
  waivers?: import('../../../../library/sdk/language/audit').AuditWaivers,
) =>
  waivers
    ? gates.map((gate) => (waivers[gate.id] ? { ...gate, waivedReason: waivers[gate.id] } : gate))
    : gates;

// Solver declarations belong to the audit input, not the exported scene.
const auditModel = ({ model, telemetry }: AuditModelInput): CompiledModel => {
  if (!telemetry) return model;
  const animations = { ...model.animations };
  for (const [id, purpose] of Object.entries(telemetry.motionPurposes ?? {})) {
    const clip = animations[id];
    if (clip) animations[id] = { ...clip, purpose };
  }
  const nodes = { ...model.scene.nodes };
  for (const binding of telemetry.boneRoles ?? []) {
    const node = nodes[binding.boneId];
    if (node?.kind === 'bone') nodes[node.id] = { ...node, ...jointBinding(binding) };
  }
  return { ...model, animations, scene: { ...model.scene, nodes } };
};

/** Evaluate quantitative model + pre/post texture quality purely on CPU. */
export const evaluateAssetQuality = (
  input: AuditModelInput,
  options: AuditOptions = {},
): AuditReport => {
  const model = auditModel(input);
  const scene = analyzeSceneGeometry(model.scene, model.textures);
  const restWorld = poseBonesAt(model.scene.nodes, new Map(), 0);
  const anatomy = analyzeAnatomy(scene, model, restWorld);
  const { profile, source: profileSource } = resolveProfile(model, scene, options.profile);
  const threshold = options.threshold ?? DEFAULT_AUDIT_THRESHOLD;
  const telemetryAvailable = input.telemetry !== undefined;
  const raster = analyzeRasterStats(scene, model.textures);
  const measured = evaluateHardGates(profile, scene, raster, model, input.telemetry, restWorld);
  const hardGates = applyWaivers(measured, input.telemetry?.waivers);
  const form = evaluateFormPillar(profile, scene, anatomy, model.forward);
  const texture = evaluateTexturePillar(profile, input.telemetry, model.forward, raster);
  const rig = evaluateRigPillar(profile, model, scene, raster, restWorld);
  const rawScore = form.pillar.score + texture.pillar.score + rig.pillar.score;
  const score = Math.max(0, Math.min(100, Math.round(rawScore)));
  const allGatesPassed = hardGates.every((g) => g.passed || !!g.waivedReason);
  const passed = allGatesPassed && score >= threshold;
  return deepFreeze({
    schemaVersion: 1 as const,
    profile,
    profileSource,
    threshold,
    passed,
    score,
    grade: gradeForAudit(allGatesPassed, score, passed, threshold),
    hardGates,
    pillars: [form.pillar, texture.pillar, rig.pillar],
    topDeductions: buildTopDeductions(hardGates, [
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
