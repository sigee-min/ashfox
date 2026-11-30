import { gradeForAudit, rankTopAuditDeductions } from '@ashfox/internal-contracts';
import { deepFreeze } from '../immutable';
import type { AssetQualityProfile, CompiledModel } from '../model/compiled';
import {
  DEFAULT_AUDIT_THRESHOLD,
  type AuditDeduction,
  type AuditGateResult,
  type AuditModelInput,
  type AuditOptions,
  type AuditProfileSource,
  type AuditReport,
} from './contract';
import { analyzeAnatomy, findOverhangingExpressionDetails } from './anatomy';
import { evaluateCraftFloor } from './craftFloor';
import { analyzeSceneGeometry, type AuditSceneGeometry } from './geometry';
import { evaluateHardGates, summarizeTelemetry } from './hardGates';
import { evaluateFormPillar } from './pillarForm';
import { evaluateRigPillar } from './pillarRig';
import { evaluateTexturePillar } from './pillarTexture';
import { analyzeRasterStats } from './rasterStats';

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
    .filter((g) => !g.passed)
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

const enrichOverhangGateFix = (
  gates: readonly AuditGateResult[],
  scene: AuditSceneGeometry,
): readonly AuditGateResult[] => {
  const needsOverhangFix = gates.some(
    (g) => g.id === 'no_overhanging_expression_slots' && !g.passed && !g.suggestedFix,
  );
  if (!needsOverhangFix) return gates;
  const firstFix = findOverhangingExpressionDetails(scene, 0.5)[0]?.suggestedFix;
  if (!firstFix) return gates;
  return gates.map((g) =>
    g.id === 'no_overhanging_expression_slots' && !g.passed && !g.suggestedFix
      ? { ...g, suggestedFix: firstFix }
      : g,
  );
};

/** Evaluate quantitative model + pre/post texture quality purely on CPU. */
export const evaluateAssetQuality = (
  input: AuditModelInput,
  options: AuditOptions = {},
): AuditReport => {
  const scene = analyzeSceneGeometry(input.model.scene, input.model.textures);
  const anatomy = analyzeAnatomy(scene);
  const { profile, source: profileSource } = resolveProfile(input.model, scene, options.profile);
  const threshold = options.threshold ?? DEFAULT_AUDIT_THRESHOLD;
  const raster = analyzeRasterStats(scene, input.model.textures);
  const telemetryAvailable = input.telemetry !== undefined;
  const telemetry = summarizeTelemetry(input.telemetry, input.model.forward);
  const craft = evaluateCraftFloor(profile, input.model, scene);
  const rawHardGates = evaluateHardGates(
    profile,
    scene,
    raster,
    telemetry,
    telemetryAvailable,
    craft,
    input.model,
    input.telemetry,
  );
  const hardGates = enrichOverhangGateFix(rawHardGates, scene);
  const singleCubeBlock = profile === 'block' && scene.obbs.length === 1;
  const form = evaluateFormPillar(profile, scene, anatomy, craft);
  const texture = evaluateTexturePillar(
    profile,
    telemetry,
    telemetryAvailable,
    raster,
    singleCubeBlock,
  );
  const rig = evaluateRigPillar(profile, input.model, scene, telemetry, telemetryAvailable, raster);
  const rawScore =
    form.pillar.score + texture.pillar.score + rig.pillar.score - craft.texturePenalty;
  const score = Math.max(0, Math.min(100, Math.round(rawScore)));
  const allGatesPassed = hardGates.every((g) => g.passed);
  const passed = allGatesPassed && score >= threshold;
  const craftTextureDeductions = craft.deductions.filter((d) => d.pillar === 'texture');
  return deepFreeze({
    schemaVersion: 1 as const,
    profile,
    profileSource,
    threshold,
    passed,
    score,
    grade: gradeForAudit(allGatesPassed, score, passed),
    hardGates,
    pillars: [form.pillar, texture.pillar, rig.pillar],
    topDeductions: buildTopDeductions(hardGates, [
      ...form.deductions,
      ...craftTextureDeductions,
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
  const failedGates = report.hardGates.filter((g) => !g.passed).map((g) => g.id);
  const topFixes = report.topDeductions
    .slice(0, 3)
    .map((d) => `${d.metricId}: ${d.summary} -> ${d.fix}`)
    .join(' | ');
  const gateText = failedGates.length > 0 ? ` failedGates=[${failedGates.join(', ')}]` : '';
  return `Model "${name}" failed quality gate (${report.score}/${report.threshold}, ${report.grade})${gateText}. ${topFixes}`;
};
