import {
  auditSubmetric,
  DEFAULT_AUDIT_THRESHOLD,
  gradeForAudit,
  ramp,
  rankTopAuditDeductions,
  round2,
} from '@ashfox/internal-contracts';
import type { SpriteProfile } from '../../project/sprite/contract';
import { resolveSettings } from '../../settings';
import type { AuditSubmetric } from '../contract';
import {
  type SpriteAuditDeduction,
  type SpriteAuditGateResult,
  type SpriteAuditInput,
  type SpriteAuditOptions,
  type SpriteAuditPillarId,
  type SpriteAuditPillarReport,
  type SpriteAuditReport,
} from './contract';
import { analyzeSpriteRaster, type SpriteRasterStats } from './stats';
import { evaluateProfileGates, isCoverageValid, specialSilhouetteMetrics } from './profiles';

const spriteGate = (
  id: SpriteAuditGateResult['id'],
  passed: boolean,
  message: string,
  fix: string,
): SpriteAuditGateResult => ({ id, passed, message, fix });

const evaluateStructureGates = (
  profile: SpriteProfile,
  sprite: SpriteAuditInput,
  s: SpriteRasterStats,
): readonly SpriteAuditGateResult[] => {
  const isTile = profile === 'tile';
  const coverageOk = isCoverageValid(profile, s.opaqueRatio);
  const crushOk = s.darkCrushRate <= 0.14;
  const edgeOk =
    isTile || (s.strayPixelCount === 0 && s.edgeSpikeCount <= (profile === 'decal' ? 6 : 2));
  const clipOk = sprite.telemetry.clipOverflowCount === 0;
  return [
    spriteGate(
      'non_empty_canvas',
      coverageOk,
      coverageOk
        ? `Canvas coverage ${(s.opaqueRatio * 100).toFixed(1)}% fits ${profile}.`
        : `Canvas coverage ${(s.opaqueRatio * 100).toFixed(1)}% outside ${profile} bounds.`,
      isTile ? 'Fill 100% of tile canvas.' : `Keep silhouette within ${profile} canvas bounds.`,
    ),
    spriteGate(
      'no_crushed_blacks',
      crushOk,
      crushOk
        ? `Crushed dark rate ${(s.darkCrushRate * 100).toFixed(1)}% <= 14%.`
        : `${(s.darkCrushRate * 100).toFixed(1)}% pixels fall below luminance 0.14.`,
      'Lift shadow stops and outlines above relative luminance 0.14.',
    ),
    spriteGate(
      'edge_smoothness',
      edgeOk,
      edgeOk
        ? `Smooth SDF edges (${s.strayPixelCount} stray, ${s.edgeSpikeCount} spikes).`
        : `Silhouette has ${s.strayPixelCount} stray pixels / ${s.edgeSpikeCount} protruding spikes.`,
      'Use analytical SDF shapes and smooth outline so edges are free of jaggies and orphan spikes.',
    ),
    spriteGate(
      'clip_containment',
      clipOk,
      clipOk
        ? `Clipped layers contained (${sprite.telemetry.clipLayerCount} clipped, 0 overflow).`
        : `${sprite.telemetry.clipOverflowCount} pixels overflowed clip_to bounds.`,
      'Ensure clip_to references an earlier bounding layer.',
    ),
  ];
};

const evaluateSignalGates = (
  profile: SpriteProfile,
  s: SpriteRasterStats,
  options?: SpriteAuditOptions,
): readonly SpriteAuditGateResult[] => {
  const isTile = profile === 'tile';
  const tileNoiseMax = resolveSettings(options?.settings).audit.maxTileNoiseRate;
  const headroomOk = s.lumRange >= (isTile ? 0.05 : 0.16) && (isTile || s.lumP95 >= 0.25);
  const seamOk = !isTile || s.wrapSeamJump <= 0.08;
  const noiseOk = isTile
    ? s.isolatedNoiseRate <= tileNoiseMax && s.checkerRate <= tileNoiseMax
    : s.isolatedNoiseRate <= 0.28 && s.checkerRate <= 0.22;
  return [
    spriteGate(
      'tonal_contrast_headroom',
      headroomOk,
      headroomOk
        ? `Tonal contrast range ${s.lumRange.toFixed(2)}, p95=${s.lumP95.toFixed(2)}.`
        : `Flat tonal range (${s.lumRange.toFixed(2)}, p95=${s.lumP95.toFixed(2)}).`,
      'Use directional material shading and specular contrast for clear tonal headroom.',
    ),
    spriteGate(
      'tile_seamless_wrap',
      seamOk,
      seamOk
        ? `Wrap seam jump ${s.wrapSeamJump.toFixed(3)} <= 0.080.`
        : `Tile wrap seam jump ${s.wrapSeamJump.toFixed(3)} exceeds 0.080.`,
      'Use wrapping tile patterns (brick, plank, voronoi, blotch) under profile = tile.',
    ),
    spriteGate(
      'anti_raw_noise',
      noiseOk,
      noiseOk
        ? `Noise ${(s.isolatedNoiseRate * 100).toFixed(1)}% / checker ${(s.checkerRate * 100).toFixed(1)}% clean.`
        : `Excessive 1px noise (${(s.isolatedNoiseRate * 100).toFixed(1)}%) or checker (${(s.checkerRate * 100).toFixed(1)}%).`,
      'Replace single-pixel confetti with clustered/directional grain and coherent shading.',
    ),
  ];
};

const evaluateGates = (
  profile: SpriteProfile,
  sprite: SpriteAuditInput,
  s: SpriteRasterStats,
  options?: SpriteAuditOptions,
): readonly SpriteAuditGateResult[] => [
  ...evaluateStructureGates(profile, sprite, s),
  ...evaluateSignalGates(profile, s, options),
  ...evaluateProfileGates(profile, sprite, s),
];

const edgeDefinitionScore = (
  isTile: boolean,
  sprite: SpriteAuditInput,
  s: SpriteRasterStats,
): number => {
  if (isTile) {
    return ramp(sprite.telemetry.authoredPatternPixels / Math.max(1, s.opaqueCount), 0.2, 0.9);
  }
  const outline = sprite.telemetry.outlinePixels > 0 ? 0.6 : 0.25;
  const rim = sprite.telemetry.hasRimHighlight ? 0.2 : 0;
  const smooth = 0.2 * Math.max(s.edgeSmoothnessRatio, 1 - ramp(s.edgeSpikeCount, 0, 4));
  return Math.min(1, outline + rim + smooth);
};

const ITEM_SILHOUETTE_FIXES = [
  'Adjust sprite scale/coverage to sit cleanly in canvas.',
  'Center silhouette mass near canvas midpoint.',
  'Add sel_out outline with optional inner_rim and smooth SDF edges.',
] as const;

const TILE_SILHOUETTE_FIXES = [
  'Adjust sprite scale/coverage to sit cleanly in canvas.',
  'Use seamless wrapping tile patterns.',
  'Add structured brick/plank/voronoi/blotch layers.',
] as const;

const COLOR_FIXES = [
  'Widen ramp contrast while keeping shadow luma >= 0.14.',
  'Orient light from top_left/top for clear upper-vs-lower value read.',
  'Use auto OKLCH hue-shifted ramps and multiple materials.',
  'Keep cohesive palette clusters without muddy rainbow noise.',
] as const;

const silhouetteMetrics = (
  isTile: boolean,
  sprite: SpriteAuditInput,
  s: SpriteRasterStats,
): readonly AuditSubmetric[] => {
  const fillScore = isTile
    ? ramp(s.opaqueRatio, 0.9, 1.0)
    : ramp(s.opaqueRatio, 0.14, 0.25) * (1 - 0.5 * ramp(s.opaqueRatio, 0.78, 0.98));
  const balanceScore = isTile
    ? 1 - ramp(s.wrapSeamJump, 0.02, 0.09)
    : 1 - ramp(s.centerOffset, 0.25, 0.75);
  const edgeScore = edgeDefinitionScore(isTile, sprite, s);
  return [
    auditSubmetric(
      'sprite.coverage',
      isTile ? 'Tile Fill Completeness' : 'Silhouette Mass',
      fillScore,
      12,
      s.opaqueRatio,
      isTile ? 1 : 0.45,
      `opaque=${(s.opaqueRatio * 100).toFixed(0)}%`,
    ),
    auditSubmetric(
      'sprite.balance',
      isTile ? 'Seamless Edge Continuity' : 'Canvas Centering',
      balanceScore,
      11,
      isTile ? s.wrapSeamJump : s.centerOffset,
      0,
      isTile ? `seam=${s.wrapSeamJump.toFixed(3)}` : `offset=${s.centerOffset.toFixed(2)}`,
    ),
    auditSubmetric(
      'sprite.definition',
      isTile ? 'Pattern Structure' : 'SDF Edge & Rim Definition',
      edgeScore,
      12,
      sprite.telemetry.outlinePixels,
      24,
      `outline=${sprite.telemetry.outlinePixels}px, spikes=${s.edgeSpikeCount}`,
    ),
  ];
};

const evaluateSilhouettePillar = (
  profile: SpriteProfile,
  sprite: SpriteAuditInput,
  s: SpriteRasterStats,
): {
  readonly pillar: SpriteAuditPillarReport;
  readonly deductions: readonly SpriteAuditDeduction[];
} => {
  const isTile = profile === 'tile';
  const metrics =
    specialSilhouetteMetrics(profile, sprite, s) ?? silhouetteMetrics(isTile, sprite, s);
  const score = round2(metrics.reduce((sum, m) => sum + m.score, 0));
  return {
    pillar: {
      id: 'silhouette',
      label: isTile ? 'Tile Framing & Seam' : 'Silhouette & Framing',
      score,
      maxScore: 35,
      metrics,
    },
    deductions: buildDeductions(
      'silhouette',
      metrics,
      isTile ? TILE_SILHOUETTE_FIXES : ITEM_SILHOUETTE_FIXES,
    ),
  };
};

const computeHierarchyRatio = (profile: SpriteProfile, s: SpriteRasterStats): number => {
  if (profile === 'tile') return ramp(s.lumP90 - s.lumP10, 0.08, 0.3);
  if (profile === 'ui_9slice' || profile === 'crosshair') {
    return 0.55 * ramp(s.lumP90 - s.lumP10, 0.12, 0.42) + 0.45 * ramp(s.lumP90, 0.4, 0.78);
  }
  return 0.55 * ramp(s.topBottomContrast, 0.01, 0.12) + 0.45 * ramp(s.lumP95, 0.4, 0.8);
};

const evaluateColorPillar = (
  profile: SpriteProfile,
  sprite: Pick<SpriteAuditInput, 'telemetry'>,
  s: SpriteRasterStats,
): {
  readonly pillar: SpriteAuditPillarReport;
  readonly deductions: readonly SpriteAuditDeduction[];
} => {
  const lumRatio = ramp(s.lumRange, 0.14, 0.48) * (1 - 0.8 * ramp(s.darkCrushRate, 0.04, 0.18));
  const hierarchyRatio = computeHierarchyRatio(profile, s);
  const hueRatio =
    0.55 * ramp(s.hueShiftDegrees, 4, 28) + 0.45 * ramp(sprite.telemetry.materialCount, 1, 3);
  const economyRatio =
    ramp(s.quantizedColors, 4, 12) * (1 - 0.5 * ramp(s.quantizedColors, 64, 140));
  const metrics = [
    auditSubmetric(
      'sprite.lumRange',
      'Luminance Contrast & Safe Darks',
      lumRatio,
      10,
      s.lumRange,
      0.4,
      `range=${s.lumRange.toFixed(2)}`,
    ),
    auditSubmetric(
      'sprite.hierarchy',
      'Value Hierarchy',
      hierarchyRatio,
      9,
      s.topBottomContrast,
      0.08,
      `topBot=${s.topBottomContrast.toFixed(2)}`,
    ),
    auditSubmetric(
      'sprite.hueShift',
      'OKLCH Hue Shift & Material Depth',
      hueRatio,
      9,
      s.hueShiftDegrees,
      18,
      `hueShift=${s.hueShiftDegrees.toFixed(1)}deg`,
    ),
    auditSubmetric(
      'sprite.paletteEconomy',
      'Palette Discipline',
      economyRatio,
      7,
      s.quantizedColors,
      18,
      `clusters=${s.quantizedColors}`,
    ),
  ];
  const score = round2(metrics.reduce((sum, m) => sum + m.score, 0));
  return {
    pillar: { id: 'color', label: 'Color, Value & Hue Shift', score, maxScore: 35, metrics },
    deductions: buildDeductions('color', metrics, COLOR_FIXES),
  };
};

const evaluateSurfacePillar = (
  profile: SpriteProfile,
  sprite: Pick<SpriteAuditInput, 'raster' | 'telemetry'>,
  s: SpriteRasterStats,
): {
  readonly pillar: SpriteAuditPillarReport;
  readonly deductions: readonly SpriteAuditDeduction[];
} => {
  const coherence =
    (1 - ramp(s.isolatedNoiseRate, 0.03, 0.22)) * (1 - ramp(s.checkerRate, 0.03, 0.18));
  const patternRatio = ramp(
    sprite.telemetry.authoredPatternPixels / Math.max(1, s.opaqueCount),
    0.1,
    0.65,
  );
  const craftRatio =
    profile === 'tile'
      ? 0.5 * ramp(sprite.telemetry.layerCount, 1, 4) + 0.5 * patternRatio
      : 0.5 * ramp(sprite.telemetry.layerCount, 2, 6) +
        0.5 * Math.max(patternRatio, ramp(sprite.telemetry.materialCount, 2, 3));
  const resFactor = sprite.raster.width >= 128 ? 1.0 : sprite.raster.width >= 64 ? 0.96 : 0.85;
  const metrics = [
    auditSubmetric(
      'sprite.coherence',
      'Cluster Coherence',
      coherence,
      14,
      1 - s.isolatedNoiseRate,
      0.96,
      `noise=${s.isolatedNoiseRate.toFixed(2)}`,
    ),
    auditSubmetric(
      'sprite.craft',
      'SDF Layer & Material Craft',
      craftRatio * resFactor,
      16,
      sprite.telemetry.layerCount,
      5,
      `layers=${sprite.telemetry.layerCount}, w=${sprite.raster.width}`,
    ),
  ];
  const score = round2(metrics.reduce((sum, m) => sum + m.score, 0));
  return {
    pillar: { id: 'surface', label: 'Surface & SDF Craft', score, maxScore: 30, metrics },
    deductions: buildDeductions('surface', metrics, [
      'Use clustered or directional grain instead of raw 1px noise.',
      'Combine layered SDF shapes, material models, and 128x128 canvas detail.',
    ]),
  };
};

const buildDeductions = (
  pillar: SpriteAuditPillarId,
  metrics: readonly AuditSubmetric[],
  fixes: readonly string[],
): readonly SpriteAuditDeduction[] =>
  metrics.flatMap((m, i) => {
    const lost = round2(m.maxScore - m.score);
    return lost < 0.5
      ? []
      : [
          {
            metricId: m.id,
            pillar,
            lostPoints: lost,
            summary: `${m.label} (${m.detail})`,
            fix: fixes[i]!,
          },
        ];
  });

/** Evaluate pure-CPU visual craft quality for a compiled Sprite v3 product. */
export const evaluateSpriteQuality = (
  sprite: SpriteAuditInput,
  options: SpriteAuditOptions = {},
): SpriteAuditReport => {
  const effectiveProfile = options.profile ?? sprite.profile;
  const profileSource = options.profile !== undefined ? 'override' : 'authored';
  const threshold = options.threshold ?? DEFAULT_AUDIT_THRESHOLD;
  const stats = analyzeSpriteRaster(sprite.raster);
  const hardGates = evaluateGates(effectiveProfile, sprite, stats, options);
  const sil = evaluateSilhouettePillar(effectiveProfile, sprite, stats);
  const col = evaluateColorPillar(effectiveProfile, sprite, stats);
  const surf = evaluateSurfacePillar(effectiveProfile, sprite, stats);
  const score = Math.max(
    0,
    Math.min(100, Math.round(sil.pillar.score + col.pillar.score + surf.pillar.score)),
  );
  const allGates = hardGates.every((g) => g.passed);
  const passed = allGates && score >= threshold;
  const gateDeductions: SpriteAuditDeduction[] = hardGates
    .filter((g) => !g.passed)
    .map((g) => ({
      metricId: `gate.${g.id}`,
      pillar: 'gate',
      lostPoints: 100,
      summary: g.message,
      fix: g.fix,
    }));
  return Object.freeze({
    schemaVersion: 1 as const,
    profile: effectiveProfile,
    profileSource,
    threshold,
    passed,
    score,
    grade: gradeForAudit(allGates, score, passed),
    hardGates,
    pillars: [sil.pillar, col.pillar, surf.pillar],
    topDeductions: rankTopAuditDeductions(gateDeductions, [
      ...sil.deductions,
      ...col.deductions,
      ...surf.deductions,
    ]),
  });
};

export const formatSpriteGateFailure = (name: string, report: SpriteAuditReport): string => {
  const failedGates = report.hardGates.filter((g) => !g.passed).map((g) => g.id);
  const topFixes = report.topDeductions
    .slice(0, 3)
    .map((d) => `${d.metricId}: ${d.summary} -> ${d.fix}`)
    .join(' | ');
  const gateText = failedGates.length > 0 ? ` failedGates=[${failedGates.join(', ')}]` : '';
  return `Sprite "${name}" failed quality gate (${report.score}/${report.threshold}, ${report.grade})${gateText}. ${topFixes}`;
};
