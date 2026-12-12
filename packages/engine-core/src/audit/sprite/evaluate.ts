import {
  DEFAULT_AUDIT_THRESHOLD,
  gradeForAudit,
  ramp,
  rankTopAuditDeductions,
  round2,
} from '@ashfox/internal-contracts';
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
import { nonTileEdgeDefinitionScore } from './metrics';
import type { SpriteRasterStats } from './stats';
import {
  analyzeSpriteAuditRaster,
  isCoverageValid,
  STRETCH_CENTER_FILL_MIN,
  STRETCH_DRIFT_LIMIT,
  type ProfileStats,
  type SpriteAuditRasterStats,
  specialSilhouetteMetrics,
  spriteMetric,
  type SpriteMetricSpec,
} from './profiles';

const spriteGate = (
  id: SpriteAuditGateResult['id'],
  passed: boolean,
  message: string,
  fix: string,
): SpriteAuditGateResult => ({ id, passed, message, fix });

const evaluateStructureGates = (
  sprite: SpriteAuditInput,
  s: SpriteAuditRasterStats,
): readonly SpriteAuditGateResult[] => {
  const { profile } = s;
  const isTile = profile === 'tile';
  const coverageOk = isCoverageValid(profile, s.opaqueRatio);
  const crushOk = s.darkCrushRate <= 0.14;
  const edgeOk =
    isTile || (s.strayPixelCount === 0 && s.edgeSpikeCount <= (profile === 'decal' ? 6 : 2));
  const { clipLayerCount, clipOverflowCount } = sprite.telemetry;
  const clipOk = clipOverflowCount === 0;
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
        ? `Clipped layers contained (${clipLayerCount} clipped, 0 overflow).`
        : `${clipOverflowCount} layer pixels overflowed clip_to bounds across ${clipLayerCount} clipped layers.`,
      'Ensure clip_to references an earlier bounding layer.',
    ),
  ];
};

const evaluateWrapGate = (s: SpriteAuditRasterStats): SpriteAuditGateResult => {
  const fix = 'Use wrapping tile patterns (brick, plank, voronoi, blotch) under profile = tile.';
  if (s.profile !== 'tile') {
    return spriteGate(
      'tile_seamless_wrap',
      true,
      `Tile wrap seam not applicable to ${s.profile} profile.`,
      fix,
    );
  }
  const seamOk = s.wrapSeamJump <= 0.08;
  return spriteGate(
    'tile_seamless_wrap',
    seamOk,
    seamOk
      ? `Wrap seam jump ${s.wrapSeamJump.toFixed(3)} <= 0.080.`
      : `Tile wrap seam jump ${s.wrapSeamJump.toFixed(3)} exceeds 0.080.`,
    fix,
  );
};

const evaluateSignalGates = (
  s: SpriteAuditRasterStats,
  options?: SpriteAuditOptions,
): readonly SpriteAuditGateResult[] => {
  const isTile = s.profile === 'tile';
  const tileNoiseMax = resolveSettings(options?.settings).audit.maxTileNoiseRate;
  const headroomOk = s.lumRange >= (isTile ? 0.05 : 0.16) && (isTile || s.lumP95 >= 0.25);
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
    evaluateWrapGate(s),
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

const evaluateDecalGates = (s: SpriteRasterStats): readonly SpriteAuditGateResult[] => {
  const borderOk = s.borderAlphaCount === 0;
  const softRatio = s.softAlphaCount / Math.max(1, s.opaqueCount);
  const alphaOk = softRatio >= 0.05;
  return [
    {
      id: 'decal_no_border_clip',
      passed: borderOk,
      message: borderOk
        ? 'Decal border transparent (0 clipped edge pixels).'
        : `${s.borderAlphaCount} non-transparent pixels touch canvas border.`,
      fix: 'Keep decal silhouette >= 1px inside canvas bounds so edges never clip.',
    },
    {
      id: 'decal_soft_alpha',
      passed: alphaOk,
      message: alphaOk
        ? `Decal uses 8-bit soft alpha (${(softRatio * 100).toFixed(0)}% translucent pixels).`
        : 'Decal lacks 8-bit soft alpha falloff.',
      fix: 'Use feather or soft alpha falloff on decal edges.',
    },
  ];
};

const evaluateCrosshairGate = (s: ProfileStats<'crosshair'>): readonly SpriteAuditGateResult[] => {
  const symOk = s.symmetryScore >= 0.78 && s.centerOffset <= 0.16 && s.lumP90 >= 0.5;
  return [
    {
      id: 'crosshair_symmetry',
      passed: symOk,
      message: symOk
        ? `Crosshair centered symmetry ${(s.symmetryScore * 100).toFixed(0)}%, peak lum ${s.lumP90.toFixed(2)}.`
        : `Crosshair failed symmetry/contrast (sym=${s.symmetryScore.toFixed(2)}, offset=${s.centerOffset.toFixed(2)}, peak=${s.lumP90.toFixed(2)}).`,
      fix: 'Use symmetric mirrored reticle arms around canvas center with high-contrast core.',
    },
  ];
};

const evaluateProfileGates = (s: SpriteAuditRasterStats): readonly SpriteAuditGateResult[] => {
  if (s.profile === 'ui_9slice') {
    const ns = s.nineSliceCenter;
    const limit = STRETCH_DRIFT_LIMIT.toFixed(3);
    return [
      {
        id: 'nine_slice_margins',
        passed: ns.valid,
        message: ns.valid
          ? `Nine-slice center stretch clean (uniformity ${(ns.uniformity * 100).toFixed(0)}%).`
          : 'Nine-slice margins overlap or center stretch region is noisy/empty.',
        fix: 'Keep slice margins inside canvas with a clean uniform stretch center.',
      },
      {
        id: 'nine_slice_stretch_invariance',
        passed: ns.stretchInvariant,
        message: ns.stretchInvariant
          ? `Nine-slice stretch spans invariant (maxDelta=${ns.maxDelta.toFixed(3)} <= ${limit}).`
          : ns.maxDelta > STRETCH_DRIFT_LIMIT
            ? `Nine-slice stretch spans vary along stretch axis (maxDelta=${ns.maxDelta.toFixed(3)} > ${limit}).`
            : `Nine-slice stretch center fill below ${STRETCH_CENTER_FILL_MIN * 100}% (maxDelta=${ns.maxDelta.toFixed(3)}).`,
        fix: 'Keep stretch-span color and opacity uniform; use model = ui_9slice and keep ornaments inside corner slice boxes.',
      },
    ];
  }
  if (s.profile === 'crosshair') return evaluateCrosshairGate(s);
  if (s.profile === 'hud_bar') {
    const sepOk = s.frameFillSeparation >= 0.1;
    return [
      {
        id: 'hud_bar_separation',
        passed: sepOk,
        message: sepOk
          ? `HUD bar frame/fill separation ${s.frameFillSeparation.toFixed(3)} >= 0.100.`
          : `HUD bar frame/fill separation ${s.frameFillSeparation.toFixed(3)} below 0.100.`,
        fix: 'Separate outer frame material from inner fill bar with clear value/hue contrast.',
      },
    ];
  }
  return s.profile === 'decal' ? evaluateDecalGates(s) : [];
};

const evaluateGates = (
  sprite: SpriteAuditInput,
  s: SpriteAuditRasterStats,
  options?: SpriteAuditOptions,
): readonly SpriteAuditGateResult[] => [
  ...evaluateStructureGates(sprite, s),
  ...evaluateSignalGates(s, options),
  ...evaluateProfileGates(s),
];

const silhouetteMetrics = (
  sprite: SpriteAuditInput,
  s: SpriteAuditRasterStats,
): readonly SpriteMetricSpec[] => {
  const isTile = s.profile === 'tile';
  const fillScore = isTile
    ? ramp(s.opaqueRatio, 0.9, 1.0)
    : ramp(s.opaqueRatio, 0.14, 0.25) * (1 - 0.5 * ramp(s.opaqueRatio, 0.78, 0.98));
  const balanceScore = isTile
    ? 1 - ramp(s.wrapSeamJump, 0.02, 0.09)
    : 1 - ramp(s.centerOffset, 0.25, 0.75);
  const edgeScore = isTile
    ? ramp(sprite.telemetry.authoredPatternPixels / Math.max(1, s.opaqueCount), 0.2, 0.9)
    : nonTileEdgeDefinitionScore(sprite.telemetry, s);
  return [
    spriteMetric(
      'Adjust sprite scale/coverage to sit cleanly in canvas.',
      'sprite.coverage',
      isTile ? 'Tile Fill Completeness' : 'Silhouette Mass',
      fillScore,
      12,
      s.opaqueRatio,
      isTile ? 1 : 0.45,
      `opaque=${(s.opaqueRatio * 100).toFixed(0)}%`,
    ),
    spriteMetric(
      isTile
        ? 'Use seamless wrapping tile patterns.'
        : 'Center silhouette mass near canvas midpoint.',
      'sprite.balance',
      isTile ? 'Seamless Edge Continuity' : 'Canvas Centering',
      balanceScore,
      11,
      isTile ? s.wrapSeamJump : s.centerOffset,
      0,
      isTile ? `seam=${s.wrapSeamJump.toFixed(3)}` : `offset=${s.centerOffset.toFixed(2)}`,
    ),
    spriteMetric(
      isTile
        ? 'Add structured brick/plank/voronoi/blotch layers.'
        : 'Add sel_out outline with optional inner_rim and smooth SDF edges.',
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
  sprite: SpriteAuditInput,
  s: SpriteAuditRasterStats,
): {
  readonly pillar: SpriteAuditPillarReport;
  readonly deductions: readonly SpriteAuditDeduction[];
} => {
  const isTile = s.profile === 'tile';
  const metrics = specialSilhouetteMetrics(sprite, s) ?? silhouetteMetrics(sprite, s);
  return buildPillar(
    'silhouette',
    isTile ? 'Tile Framing & Seam' : 'Silhouette & Framing',
    35,
    metrics,
  );
};

const computeHierarchyRatio = (s: SpriteAuditRasterStats): number => {
  const { profile } = s;
  if (profile === 'tile') return ramp(s.lumP90 - s.lumP10, 0.08, 0.3);
  if (profile === 'ui_9slice' || profile === 'crosshair') {
    return 0.55 * ramp(s.lumP90 - s.lumP10, 0.12, 0.42) + 0.45 * ramp(s.lumP90, 0.4, 0.78);
  }
  return 0.55 * ramp(s.topBottomContrast, 0.01, 0.12) + 0.45 * ramp(s.lumP95, 0.4, 0.8);
};

const evaluateColorPillar = (
  sprite: Pick<SpriteAuditInput, 'telemetry'>,
  s: SpriteAuditRasterStats,
): {
  readonly pillar: SpriteAuditPillarReport;
  readonly deductions: readonly SpriteAuditDeduction[];
} => {
  const lumRatio = ramp(s.lumRange, 0.14, 0.48) * (1 - 0.8 * ramp(s.darkCrushRate, 0.04, 0.18));
  const hierarchyRatio = computeHierarchyRatio(s);
  const hueRatio =
    0.55 * ramp(s.hueShiftDegrees, 4, 28) + 0.45 * ramp(sprite.telemetry.materialCount, 1, 3);
  const economyRatio =
    ramp(s.quantizedColors, 4, 12) * (1 - 0.5 * ramp(s.quantizedColors, 64, 140));
  const metrics = [
    spriteMetric(
      'Widen ramp contrast while keeping shadow luma >= 0.14.',
      'sprite.lumRange',
      'Luminance Contrast & Safe Darks',
      lumRatio,
      10,
      s.lumRange,
      0.4,
      `range=${s.lumRange.toFixed(2)}`,
    ),
    spriteMetric(
      'Orient light from top_left/top for clear upper-vs-lower value read.',
      'sprite.hierarchy',
      'Value Hierarchy',
      hierarchyRatio,
      9,
      s.topBottomContrast,
      0.08,
      `topBot=${s.topBottomContrast.toFixed(2)}`,
    ),
    spriteMetric(
      'Use auto OKLCH hue-shifted ramps and multiple materials.',
      'sprite.hueShift',
      'OKLCH Hue Shift & Material Depth',
      hueRatio,
      9,
      s.hueShiftDegrees,
      18,
      `hueShift=${s.hueShiftDegrees.toFixed(1)}deg`,
    ),
    spriteMetric(
      'Keep cohesive palette clusters without muddy rainbow noise.',
      'sprite.paletteEconomy',
      'Palette Discipline',
      economyRatio,
      7,
      s.quantizedColors,
      18,
      `clusters=${s.quantizedColors}`,
    ),
  ];
  return buildPillar('color', 'Color, Value & Hue Shift', 35, metrics);
};

const evaluateSurfacePillar = (
  sprite: Pick<SpriteAuditInput, 'raster' | 'telemetry'>,
  s: SpriteAuditRasterStats,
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
    s.profile === 'tile'
      ? 0.5 * ramp(sprite.telemetry.layerCount, 1, 4) + 0.5 * patternRatio
      : 0.5 * ramp(sprite.telemetry.layerCount, 2, 6) +
        0.5 * Math.max(patternRatio, ramp(sprite.telemetry.materialCount, 2, 3));
  const resFactor = sprite.raster.width >= 128 ? 1.0 : sprite.raster.width >= 64 ? 0.96 : 0.85;
  const metrics = [
    spriteMetric(
      'Use clustered or directional grain instead of raw 1px noise.',
      'sprite.coherence',
      'Cluster Coherence',
      coherence,
      14,
      1 - s.isolatedNoiseRate,
      0.96,
      `noise=${s.isolatedNoiseRate.toFixed(2)}`,
    ),
    spriteMetric(
      'Combine layered SDF shapes, material models, and 128x128 canvas detail.',
      'sprite.craft',
      'SDF Layer & Material Craft',
      craftRatio * resFactor,
      16,
      sprite.telemetry.layerCount,
      5,
      `layers=${sprite.telemetry.layerCount}, w=${sprite.raster.width}`,
    ),
  ];
  return buildPillar('surface', 'Surface & SDF Craft', 30, metrics);
};

const buildPillar = (
  id: SpriteAuditPillarId,
  label: string,
  maxScore: number,
  specs: readonly SpriteMetricSpec[],
): {
  readonly pillar: SpriteAuditPillarReport;
  readonly deductions: readonly SpriteAuditDeduction[];
} => {
  const metrics: AuditSubmetric[] = [];
  const deductions: SpriteAuditDeduction[] = [];
  let score = 0;
  for (const { metric, fix } of specs) {
    metrics.push(metric);
    score += metric.score;
    const lost = round2(metric.maxScore - metric.score);
    if (lost < 0.5) continue;
    deductions.push({
      metricId: metric.id,
      pillar: id,
      lostPoints: lost,
      summary: `${metric.label} (${metric.detail})`,
      fix,
    });
  }
  return {
    pillar: { id, label, score: round2(score), maxScore, metrics },
    deductions,
  };
};

/** Evaluate pure-CPU visual craft quality for a compiled Sprite v3 product. */
export const evaluateSpriteQuality = (
  sprite: SpriteAuditInput,
  options: SpriteAuditOptions = {},
): SpriteAuditReport => {
  const effectiveProfile = options.profile ?? sprite.profile;
  const profileSource = options.profile !== undefined ? 'override' : 'authored';
  const threshold = options.threshold ?? DEFAULT_AUDIT_THRESHOLD;
  const stats = analyzeSpriteAuditRaster(sprite.raster, effectiveProfile, sprite.nineSlice);
  const hardGates = evaluateGates(sprite, stats, options);
  const sil = evaluateSilhouettePillar(sprite, stats);
  const col = evaluateColorPillar(sprite, stats);
  const surf = evaluateSurfacePillar(sprite, stats);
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
    grade: gradeForAudit(allGates, score, passed, threshold),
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
