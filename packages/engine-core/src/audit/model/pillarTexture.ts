import { auditSubmetric, compareText, ramp, round2 } from '@ashfox/internal-contracts';
import type { AssetQualityProfile, CompiledModel } from '../../model/compiled';
import type { AssetAuthoringTelemetry } from '../../model/telemetry';
import {
  makePillarDeduction,
  PROFILE_WEIGHTS,
  type AuditDeduction,
  type AuditPillarReport,
} from '../contract';
import type { AuditRasterStats } from '../raster/rasterStats';

const ratio = (num: number, den: number): number => (den > 0 ? num / den : 0);

export const evaluateTexturePillar = (
  profile: AssetQualityProfile,
  rawTelemetry: AssetAuthoringTelemetry | undefined,
  forward: CompiledModel['forward'],
  raster: AuditRasterStats,
): { readonly pillar: AuditPillarReport; readonly deductions: readonly AuditDeduction[] } => {
  const telemetryAvailable = rawTelemetry !== undefined;
  const charts = rawTelemetry ? Object.values(rawTelemetry.textures).flatMap((t) => t.charts) : [];
  let visible = 0,
    delta = 0,
    tonalArea = 0,
    weightedRoles = 0,
    crafted = 0,
    symSum = 0,
    symCount = 0;
  let hasProtected = false;
  const bareChartIds: string[] = [];
  for (const c of charts) {
    tonalArea += c.tonalArea;
    visible += c.visibleTexels;
    delta += c.authoredDeltaTexels;
    weightedRoles += c.distinctRoles * c.visibleTexels;
    hasProtected ||= c.protectedTexels > 0;
    if (
      c.distinctRoles >= 2 ||
      (c.visibleTexels > 0 && c.authoredDeltaTexels / c.visibleTexels >= 0.12)
    ) {
      crafted += 1;
    } else bareChartIds.push(c.id);
    const sym = c.faceSymmetry[forward] ?? c.faceSymmetry.flat;
    if (sym !== undefined && c.authoredDeltaTexels > 0) {
      symSum += sym;
      symCount += 1;
    }
  }
  const globalDeltaRatio = ratio(delta, visible);
  const craftedChartRatio = ratio(crafted, charts.length);
  const tonalCoverage = tonalArea / Math.max(1, visible);
  const weightedDistinctRoles = ratio(weightedRoles, visible);
  const avgForwardSymmetry = ratio(symSum, symCount);
  const sortedBare = bareChartIds.sort(compareText).slice(0, 6);

  const coherence =
    (1 - ramp(raster.isolatedNoiseRate, 0.04, 0.2)) *
    (1 - 0.8 * ramp(raster.highFreqClutterRate, 0.08, 0.3)) *
    (1 - 0.8 * ramp(raster.checkerRate, 0.03, 0.16));
  const ppuFactor = profile === 'block' ? 1 : 0.55 + 0.45 * ramp(raster.meanPpu, 1.0, 2.0);
  const nonFlatGate = telemetryAvailable
    ? ramp(globalDeltaRatio, 0.01, 0.06)
    : ramp(raster.lumRange, 0.03, 0.09);
  const focus = !telemetryAvailable
    ? coherence * nonFlatGate * ppuFactor
    : profile !== 'creature'
      ? nonFlatGate *
        (0.8 * coherence + 0.2 * Math.min(1, coherence + (hasProtected ? 0.2 : 0))) *
        ppuFactor
      : nonFlatGate *
        (0.65 * coherence +
          0.35 *
            Math.min(1, ramp(avgForwardSymmetry, 0.55, 0.95) * 0.85 + (hasProtected ? 0.3 : 0))) *
        ppuFactor;
  const w = PROFILE_WEIGHTS[profile];
  const pre = telemetryAvailable
    ? 0.55 * ramp(globalDeltaRatio, 0.05, 0.3) + 0.45 * ramp(craftedChartRatio, 0.15, 0.85)
    : 0;
  const roleBase = telemetryAvailable ? ramp(weightedDistinctRoles, 1.1, 2.8) : 0;
  // Lit textures carry no baked directional light (runtime PBR shades each face from
  // its normal), so value hierarchy scores authored albedo luminance spread only.
  const value = 0.7 * ramp(raster.lumRange, 0.08, 0.34) + 0.3 * ramp(raster.lumP90, 0.25, 0.58);
  const metrics = [
    auditSubmetric(
      'texture.preGrainCoverage',
      'Pre-Grain Authored Coverage',
      pre,
      w.preGrainCoverage,
      globalDeltaRatio,
      0.45,
      `${Math.round(globalDeltaRatio * 100)}% pre-grain delta, ${Math.round(craftedChartRatio * 100)}% crafted charts.`,
    ),
    auditSubmetric(
      'texture.roleDepth',
      'Palette Role Depth',
      ramp(tonalCoverage, 0.015, 0.055) * (0.8 + 0.2 * roleBase),
      w.roleDepth,
      round2(tonalCoverage),
      0.055,
      `${round2(100 * tonalCoverage)}% coverage from coherent tones or authored gradient bands, ${round2(weightedDistinctRoles)} weighted roles per chart.`,
    ),
    auditSubmetric(
      'texture.valueHierarchy',
      'Luminance Value Hierarchy',
      value,
      w.valueHierarchy,
      raster.lumRange,
      0.34,
      `lumRange=${round2(raster.lumRange)}, lumP90=${round2(raster.lumP90)}.`,
    ),
    auditSubmetric(
      'texture.coherenceAndFocus',
      'Cluster Coherence & Focal Craft',
      focus,
      w.coherenceAndFocus,
      1 - raster.isolatedNoiseRate,
      0.94,
      `noise=${round2(raster.isolatedNoiseRate)}, clutter=${round2(raster.highFreqClutterRate)}, checker=${round2(raster.checkerRate)}, sym=${round2(avgForwardSymmetry)}.`,
    ),
  ] as const;
  const deductions = [
    makePillarDeduction(
      'texture',
      metrics[0],
      `Pre-grain authored coverage is low (${metrics[0].detail}).`,
      'Author multi-role markings, stamps, or material detail on charts before grain.',
      sortedBare,
    ),
    makePillarDeduction(
      'texture',
      metrics[1],
      `Limited tonal depth or gradient coverage (${metrics[1].detail}).`,
      'Use broad light and shade clusters within a ramp or authored color transitions across charts.',
      sortedBare,
    ),
    makePillarDeduction(
      'texture',
      metrics[2],
      `Weak value hierarchy (${metrics[2].detail}).`,
      'Increase authored albedo luminance contrast between primary, trim, and accent palette roles.',
    ),
    makePillarDeduction(
      'texture',
      metrics[3],
      `Focal clarity or coherence lost points (${metrics[3].detail}).`,
      profile === 'creature'
        ? 'Use clean focal stamps (`protect = true`) and avoid raw 1px noise.'
        : 'Avoid raw 1px noise/clutter and protect focal stamps with `protect = true`.',
      raster.noisyTextureIds,
    ),
  ].filter((d): d is AuditDeduction => d !== null);
  const score = round2(metrics.reduce((sum, m) => sum + m.score, 0));
  return {
    pillar: {
      id: 'texture',
      label: 'Texture & Value Craft',
      score,
      maxScore: w.textureMax,
      metrics,
    },
    deductions,
  };
};
