import { auditSubmetric, compareText, ramp, round2 } from '@ashfox/internal-contracts';
import type { AssetQualityProfile, CompiledModel } from '../../model/compiled';
import type { AssetAuthoringTelemetry } from '../../model/telemetry';
import {
  PROFILE_WEIGHTS,
  type AuditDeduction,
  type AuditPillarReport,
  type AuditSubmetric,
} from '../contract';
import type { AuditRasterStats } from '../raster/rasterStats';

interface TelemetrySummary {
  readonly chartCount: number;
  readonly totalVisibleTexels: number;
  readonly globalDeltaRatio: number;
  readonly craftedChartRatio: number;
  readonly tonalCoverage: number;
  readonly weightedDistinctRoles: number;
  readonly maxDistinctRoles: number;
  readonly aoTexelRatio: number;
  readonly aoChartRatio: number;
  readonly bareChartIds: readonly string[];
  readonly hasProtectedFocalTexels: boolean;
  readonly avgForwardSymmetry: number;
}

const isChartCrafted = (c: {
  readonly distinctRoles: number;
  readonly visibleTexels: number;
  readonly authoredDeltaTexels: number;
}): boolean =>
  c.distinctRoles >= 2 || (c.visibleTexels > 0 && c.authoredDeltaTexels / c.visibleTexels >= 0.12);

const ratio = (num: number, den: number): number => (den > 0 ? num / den : 0);

const summarizeTelemetry = (
  raw: AssetAuthoringTelemetry | undefined,
  forward: CompiledModel['forward'],
): TelemetrySummary => {
  const charts = raw ? Object.values(raw.textures).flatMap((t) => t.charts) : [];
  let visible = 0,
    delta = 0,
    ao = 0,
    crafted = 0,
    aoCharts = 0;
  let tonalArea = 0,
    weightedRoles = 0,
    maxDistinctRoles = 0,
    symSum = 0,
    symCount = 0;
  let hasProtected = false;
  const bareChartIds: string[] = [];
  for (const c of charts) {
    tonalArea += c.tonalArea;
    visible += c.visibleTexels;
    delta += c.authoredDeltaTexels;
    ao += c.aoTexels;
    weightedRoles += c.distinctRoles * c.visibleTexels;
    maxDistinctRoles = Math.max(maxDistinctRoles, c.distinctRoles);
    if (c.aoTexels > 0) aoCharts += 1;
    hasProtected ||= c.protectedTexels > 0;
    if (isChartCrafted(c)) crafted += 1;
    else bareChartIds.push(c.id);
    const sym = c.faceSymmetry[forward] ?? c.faceSymmetry.flat;
    if (sym !== undefined && c.authoredDeltaTexels > 0) {
      symSum += sym;
      symCount += 1;
    }
  }
  const n = charts.length;
  return {
    chartCount: n,
    totalVisibleTexels: visible,
    globalDeltaRatio: ratio(delta, visible),
    craftedChartRatio: ratio(crafted, n),
    tonalCoverage: tonalArea / Math.max(1, visible),
    weightedDistinctRoles: ratio(weightedRoles, visible),
    maxDistinctRoles,
    aoTexelRatio: ratio(ao, visible),
    aoChartRatio: ratio(aoCharts, n),
    bareChartIds: bareChartIds.sort(compareText).slice(0, 6),
    hasProtectedFocalTexels: hasProtected,
    avgForwardSymmetry: ratio(symSum, symCount),
  };
};

const computeFocusRatio = (
  profile: AssetQualityProfile,
  telemetry: TelemetrySummary,
  telemetryAvailable: boolean,
  raster: AuditRasterStats,
): number => {
  const noiseCoherence = 1 - ramp(raster.isolatedNoiseRate, 0.04, 0.2);
  const clutterCoherence = 1 - 0.8 * ramp(raster.highFreqClutterRate, 0.08, 0.3);
  const checkerCoherence = 1 - 0.8 * ramp(raster.checkerRate, 0.03, 0.16);
  const coherence = noiseCoherence * clutterCoherence * checkerCoherence;
  const ppuFactor = profile === 'block' ? 1 : 0.55 + 0.45 * ramp(raster.meanPpu, 1.0, 2.0);
  const nonFlatGate = telemetryAvailable
    ? ramp(telemetry.globalDeltaRatio, 0.01, 0.06)
    : ramp(raster.lumRange, 0.03, 0.09);
  if (!telemetryAvailable) return coherence * nonFlatGate * ppuFactor;
  if (profile !== 'creature') {
    const focusScore = Math.min(1, coherence + (telemetry.hasProtectedFocalTexels ? 0.2 : 0));
    return nonFlatGate * (0.8 * coherence + 0.2 * focusScore) * ppuFactor;
  }
  const symScore = ramp(telemetry.avgForwardSymmetry, 0.55, 0.95);
  const protectBonus = telemetry.hasProtectedFocalTexels ? 0.3 : 0;
  const focusScore = Math.min(1, symScore * 0.85 + protectBonus);
  return nonFlatGate * (0.65 * coherence + 0.35 * focusScore) * ppuFactor;
};

const makeDeduction = (
  metric: AuditSubmetric,
  summary: string,
  targets: readonly string[],
  fix: string,
): AuditDeduction | null => {
  const lost = round2(metric.maxScore - metric.score);
  if (lost < 0.5) return null;
  return { metricId: metric.id, pillar: 'texture', lostPoints: lost, summary, targets, fix };
};

const computeTextureRatios = (
  profile: AssetQualityProfile,
  telemetry: TelemetrySummary,
  telemetryAvailable: boolean,
  raster: AuditRasterStats,
) => {
  const preRise = telemetryAvailable
    ? 0.55 * ramp(telemetry.globalDeltaRatio, 0.05, 0.3) +
      0.45 * ramp(telemetry.craftedChartRatio, 0.15, 0.85)
    : 0;
  const roleBase = telemetryAvailable ? ramp(telemetry.weightedDistinctRoles, 1.1, 2.8) : 0;
  // Lit textures carry no baked directional light (runtime PBR shades each face from
  // its normal), so value hierarchy scores authored albedo luminance spread only.
  const valueBase = 0.7 * ramp(raster.lumRange, 0.08, 0.34) + 0.3 * ramp(raster.lumP90, 0.25, 0.58);
  return {
    pre: preRise,
    role: ramp(telemetry.tonalCoverage, 0.015, 0.055) * (0.8 + 0.2 * roleBase),
    value: valueBase,
    focus: computeFocusRatio(profile, telemetry, telemetryAvailable, raster),
  };
};

const computeTextureMetrics = (
  profile: AssetQualityProfile,
  telemetry: TelemetrySummary,
  telemetryAvailable: boolean,
  raster: AuditRasterStats,
): readonly [AuditSubmetric, AuditSubmetric, AuditSubmetric, AuditSubmetric] => {
  const w = PROFILE_WEIGHTS[profile];
  const r = computeTextureRatios(profile, telemetry, telemetryAvailable, raster);
  return [
    auditSubmetric(
      'texture.preGrainCoverage',
      'Pre-Grain Authored Coverage',
      r.pre,
      w.preGrainCoverage,
      telemetry.globalDeltaRatio,
      0.45,
      `${Math.round(telemetry.globalDeltaRatio * 100)}% pre-grain delta, ${Math.round(telemetry.craftedChartRatio * 100)}% crafted charts.`,
    ),
    auditSubmetric(
      'texture.roleDepth',
      'Palette Role Depth',
      r.role,
      w.roleDepth,
      round2(telemetry.tonalCoverage),
      0.055,
      `${round2(100 * telemetry.tonalCoverage)}% coverage from coherent tones or authored gradient bands, ${round2(telemetry.weightedDistinctRoles)} weighted roles per chart.`,
    ),
    auditSubmetric(
      'texture.valueHierarchy',
      'Luminance Value Hierarchy',
      r.value,
      w.valueHierarchy,
      raster.lumRange,
      0.34,
      `lumRange=${round2(raster.lumRange)}, lumP90=${round2(raster.lumP90)}.`,
    ),
    auditSubmetric(
      'texture.coherenceAndFocus',
      'Cluster Coherence & Focal Craft',
      r.focus,
      w.coherenceAndFocus,
      1 - raster.isolatedNoiseRate,
      0.94,
      `noise=${round2(raster.isolatedNoiseRate)}, clutter=${round2(raster.highFreqClutterRate)}, checker=${round2(raster.checkerRate)}, sym=${round2(telemetry.avgForwardSymmetry)}.`,
    ),
  ];
};

const buildTextureDeductions = (
  profile: AssetQualityProfile,
  metrics: readonly [AuditSubmetric, AuditSubmetric, AuditSubmetric, AuditSubmetric],
  telemetry: TelemetrySummary,
  raster: AuditRasterStats,
): readonly AuditDeduction[] =>
  [
    makeDeduction(
      metrics[0],
      `Pre-grain authored coverage is low (${metrics[0].detail}).`,
      telemetry.bareChartIds,
      'Author multi-role markings, stamps, or material detail on charts before grain.',
    ),
    makeDeduction(
      metrics[1],
      `Limited tonal depth or gradient coverage (${metrics[1].detail}).`,
      telemetry.bareChartIds,
      'Use broad light and shade clusters within a ramp or authored color transitions across charts.',
    ),
    makeDeduction(
      metrics[2],
      `Weak value hierarchy (${metrics[2].detail}).`,
      [],
      'Increase authored albedo luminance contrast between primary, trim, and accent palette roles.',
    ),
    makeDeduction(
      metrics[3],
      `Focal clarity or coherence lost points (${metrics[3].detail}).`,
      raster.noisyTextureIds,
      profile === 'creature'
        ? 'Use clean focal stamps (`protect = true`) and avoid raw 1px noise.'
        : 'Avoid raw 1px noise/clutter and protect focal stamps with `protect = true`.',
    ),
  ].filter((d): d is AuditDeduction => d !== null);

export const evaluateTexturePillar = (
  profile: AssetQualityProfile,
  rawTelemetry: AssetAuthoringTelemetry | undefined,
  forward: CompiledModel['forward'],
  raster: AuditRasterStats,
): { readonly pillar: AuditPillarReport; readonly deductions: readonly AuditDeduction[] } => {
  const telemetryAvailable = rawTelemetry !== undefined;
  const telemetry = summarizeTelemetry(rawTelemetry, forward);
  const w = PROFILE_WEIGHTS[profile];
  const metrics = computeTextureMetrics(profile, telemetry, telemetryAvailable, raster);
  const score = round2(metrics.reduce((sum, m) => sum + m.score, 0));
  return {
    pillar: {
      id: 'texture',
      label: 'Texture & Value Craft',
      score,
      maxScore: w.textureMax,
      metrics,
    },
    deductions: buildTextureDeductions(profile, metrics, telemetry, raster),
  };
};
