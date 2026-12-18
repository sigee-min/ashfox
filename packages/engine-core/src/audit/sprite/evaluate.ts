import {
  DEFAULT_AUDIT_THRESHOLD,
  gradeForAudit,
  ramp,
  rankTopAuditDeductions,
  round2,
} from '@ashfox/internal-contracts';
import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettings,
  type AshfoxAuditSettings,
  type AshfoxSettingsOverride,
} from '../../settings';
import type { SpriteAuthoringTelemetry } from '../../compiler/sprite/contract';
import type { SpriteNineSlice, SpriteProfile } from '../../project/sprite/contract';
import type { CanonicalTextureRaster } from '../../textures/textureRecipe/raster';
import type { AuditProfileSource, AuditSubmetric, QualityGrade } from '../contract';
import { nonTileEdgeDefinitionScore } from './profiles';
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

export type SpriteAuditPillarId = 'silhouette' | 'color' | 'surface';

type SpriteGateId =
  | 'non_empty_canvas'
  | 'edge_smoothness'
  | 'tonal_contrast_headroom'
  | 'clip_containment'
  | 'tile_seamless_wrap'
  | 'anti_raw_noise'
  | 'tile_block_colors'
  | 'tile_confetti_ratio'
  | 'tile_luminance_spread'
  | 'nine_slice_margins'
  | 'nine_slice_stretch_invariance'
  | 'crosshair_symmetry'
  | 'hud_bar_separation'
  | 'decal_soft_alpha'
  | 'decal_no_border_clip';

export interface SpriteAuditGateResult {
  readonly id: SpriteGateId;
  readonly passed: boolean;
  readonly message: string;
  readonly fix: string;
}

export interface SpriteAuditPillarReport {
  readonly id: SpriteAuditPillarId;
  readonly label: string;
  readonly score: number;
  readonly maxScore: number;
  readonly metrics: readonly AuditSubmetric[];
}

export interface SpriteAuditDeduction {
  readonly metricId: string;
  readonly pillar: SpriteAuditPillarId | 'gate';
  readonly lostPoints: number;
  readonly summary: string;
  readonly fix: string;
}

interface SpriteAuditInput {
  readonly profile: SpriteProfile;
  readonly nineSlice?: SpriteNineSlice;
  readonly raster: CanonicalTextureRaster;
  readonly telemetry: SpriteAuthoringTelemetry;
}

interface SpriteAuditOptions {
  readonly profile?: SpriteProfile;
  readonly threshold?: number;
  readonly settings?: AshfoxSettingsOverride;
}

export interface SpriteAuditReport {
  readonly schemaVersion: 1;
  readonly profile: SpriteProfile;
  readonly profileSource: AuditProfileSource;
  readonly threshold: number;
  readonly passed: boolean;
  readonly score: number;
  readonly grade: QualityGrade;
  readonly hardGates: readonly SpriteAuditGateResult[];
  readonly pillars: readonly SpriteAuditPillarReport[];
  readonly topDeductions: readonly SpriteAuditDeduction[];
}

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
      'edge_smoothness',
      edgeOk,
      edgeOk
        ? `Smooth SDF edges (${s.strayPixelCount} stray, ${s.edgeSpikeCount} spikes).`
        : `Silhouette has ${s.strayPixelCount} stray pixels / ${s.edgeSpikeCount} protruding spikes.`,
      'Remove stray pixels and spikes from the silhouette.',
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

const evaluateTileAuditGates = (
  s: SpriteAuditRasterStats,
  audit: AshfoxAuditSettings,
): readonly SpriteAuditGateResult[] => {
  if (s.profile !== 'tile') return [];
  const defaults = DEFAULT_ASHFOX_SETTINGS.audit;
  const gates: SpriteAuditGateResult[] = [];
  if (audit.maxBlockColors !== defaults.maxBlockColors) {
    const ok = s.quantizedColors <= audit.maxBlockColors;
    gates.push(
      spriteGate(
        'tile_block_colors',
        ok,
        ok
          ? `Tile palette uses ${s.quantizedColors} <= ${audit.maxBlockColors} color clusters.`
          : `Tile palette uses ${s.quantizedColors} color clusters, exceeding audit.maxBlockColors (${audit.maxBlockColors}).`,
        'Reduce tile ramp/material variation to stay within audit.maxBlockColors.',
      ),
    );
  }
  if (audit.maxConfettiRatio !== defaults.maxConfettiRatio) {
    const ok = s.isolatedNoiseRate <= audit.maxConfettiRatio;
    gates.push(
      spriteGate(
        'tile_confetti_ratio',
        ok,
        ok
          ? `Tile confetti ratio ${(s.isolatedNoiseRate * 100).toFixed(2)}% <= ${(audit.maxConfettiRatio * 100).toFixed(2)}%.`
          : `Tile confetti ratio ${(s.isolatedNoiseRate * 100).toFixed(2)}% exceeds audit.maxConfettiRatio (${(audit.maxConfettiRatio * 100).toFixed(2)}%).`,
        'Replace isolated single-pixel speckles with clustered grain.',
      ),
    );
  }
  if (audit.maxGroundLuminanceSpread !== defaults.maxGroundLuminanceSpread) {
    const ok = s.lumSpread <= audit.maxGroundLuminanceSpread;
    gates.push(
      spriteGate(
        'tile_luminance_spread',
        ok,
        ok
          ? `Tile luminance spread ${s.lumSpread.toFixed(3)} <= ${audit.maxGroundLuminanceSpread.toFixed(3)}.`
          : `Tile luminance spread ${s.lumSpread.toFixed(3)} exceeds audit.maxGroundLuminanceSpread (${audit.maxGroundLuminanceSpread.toFixed(3)}).`,
        'Narrow tile ramp luminance contrast to stay within audit.maxGroundLuminanceSpread.',
      ),
    );
  }
  return gates;
};

const evaluateSignalGates = (
  s: SpriteAuditRasterStats,
  options?: SpriteAuditOptions,
): readonly SpriteAuditGateResult[] => {
  const isTile = s.profile === 'tile';
  const audit = resolveSettings(options?.settings).audit;
  const tileNoiseMax = audit.maxTileNoiseRate;
  const headroomOk = s.lumRange >= (isTile ? 0.05 : 0.16);
  const noiseOk = isTile
    ? s.isolatedNoiseRate <= tileNoiseMax && s.checkerRate <= tileNoiseMax
    : s.isolatedNoiseRate <= 0.28 && s.checkerRate <= 0.22;
  return [
    spriteGate(
      'tonal_contrast_headroom',
      headroomOk,
      headroomOk
        ? `Tonal contrast range ${s.lumRange.toFixed(2)}.`
        : `Flat tonal range (${s.lumRange.toFixed(2)}).`,
      'Use directional material shading for clear tonal headroom.',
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
    ...evaluateTileAuditGates(s, audit),
  ];
};

const evaluateDecalGates = (s: SpriteRasterStats): readonly SpriteAuditGateResult[] => {
  const borderOk = s.borderAlphaCount === 0;
  const softRatio = s.softAlphaCount / Math.max(1, s.opaqueCount);
  const alphaOk = softRatio >= 0.05;
  return [
    spriteGate(
      'decal_no_border_clip',
      borderOk,
      borderOk
        ? 'Decal border transparent (0 clipped edge pixels).'
        : `${s.borderAlphaCount} non-transparent pixels touch canvas border.`,
      'Keep decal silhouette >= 1px inside canvas bounds so edges never clip.',
    ),
    spriteGate(
      'decal_soft_alpha',
      alphaOk,
      alphaOk
        ? `Decal uses 8-bit soft alpha (${(softRatio * 100).toFixed(0)}% translucent pixels).`
        : 'Decal lacks 8-bit soft alpha falloff.',
      'Use feather or soft alpha falloff on decal edges.',
    ),
  ];
};

const evaluateCrosshairGate = (s: ProfileStats<'crosshair'>): readonly SpriteAuditGateResult[] => {
  const symOk = s.symmetryScore >= 0.78 && s.centerOffset <= 0.16 && s.lumP90 >= 0.5;
  return [
    spriteGate(
      'crosshair_symmetry',
      symOk,
      symOk
        ? `Crosshair centered symmetry ${(s.symmetryScore * 100).toFixed(0)}%, peak lum ${s.lumP90.toFixed(2)}.`
        : `Crosshair failed symmetry/contrast (sym=${s.symmetryScore.toFixed(2)}, offset=${s.centerOffset.toFixed(2)}, peak=${s.lumP90.toFixed(2)}).`,
      'Use symmetric mirrored reticle arms around canvas center with high-contrast core.',
    ),
  ];
};

const evaluateProfileGates = (s: SpriteAuditRasterStats): readonly SpriteAuditGateResult[] => {
  if (s.profile === 'ui_9slice') {
    const ns = s.nineSliceCenter;
    const limit = STRETCH_DRIFT_LIMIT.toFixed(3);
    return [
      spriteGate(
        'nine_slice_margins',
        ns.valid,
        ns.valid
          ? `Nine-slice center stretch clean (uniformity ${(ns.uniformity * 100).toFixed(0)}%).`
          : 'Nine-slice margins overlap or center stretch region is noisy/empty.',
        'Keep slice margins inside canvas with a clean uniform stretch center.',
      ),
      spriteGate(
        'nine_slice_stretch_invariance',
        ns.stretchInvariant,
        ns.stretchInvariant
          ? `Nine-slice stretch spans invariant (maxDelta=${ns.maxDelta.toFixed(3)} <= ${limit}).`
          : ns.maxDelta > STRETCH_DRIFT_LIMIT
            ? `Nine-slice stretch spans vary along stretch axis (maxDelta=${ns.maxDelta.toFixed(3)} > ${limit}).`
            : `Nine-slice stretch center fill below ${STRETCH_CENTER_FILL_MIN * 100}% (maxDelta=${ns.maxDelta.toFixed(3)}).`,
        'Keep stretch-span color and opacity uniform; use model = ui_9slice and keep ornaments inside corner slice boxes.',
      ),
    ];
  }
  if (s.profile === 'crosshair') return evaluateCrosshairGate(s);
  if (s.profile === 'hud_bar') {
    const sepOk = s.frameFillSeparation >= 0.1;
    return [
      spriteGate(
        'hud_bar_separation',
        sepOk,
        sepOk
          ? `HUD bar frame/fill separation ${s.frameFillSeparation.toFixed(3)} >= 0.100.`
          : `HUD bar frame/fill separation ${s.frameFillSeparation.toFixed(3)} below 0.100.`,
        'Separate outer frame material from inner fill bar with clear value/hue contrast.',
      ),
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
    : nonTileEdgeDefinitionScore(s);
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
        : 'Smooth isolated silhouette spikes.',
      'sprite.definition',
      isTile ? 'Pattern Structure' : 'Silhouette Edge Definition',
      edgeScore,
      12,
      edgeScore,
      1,
      `definition=${edgeScore.toFixed(2)}`,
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
  const metrics = specialSilhouetteMetrics(s) ?? silhouetteMetrics(sprite, s);
  return buildPillar(
    'silhouette',
    isTile ? 'Tile Framing & Seam' : 'Silhouette & Framing',
    35,
    metrics,
  );
};

const computeHierarchyRatio = (s: SpriteAuditRasterStats): number => {
  const spread = s.lumP90 - s.lumP10;
  if (s.profile === 'tile') return ramp(spread, 0.08, 0.26);
  if (s.profile === 'ui_9slice' || s.profile === 'crosshair') return ramp(spread, 0.1, 0.34);
  return 0.55 * ramp(s.topBottomContrast, 0.01, 0.09) + 0.45 * ramp(spread, 0.1, 0.32);
};

const evaluateColorPillar = (
  s: SpriteAuditRasterStats,
): {
  readonly pillar: SpriteAuditPillarReport;
  readonly deductions: readonly SpriteAuditDeduction[];
} => {
  const lumRatio = ramp(s.lumRange, 0.12, 0.36);
  const hierarchyRatio = computeHierarchyRatio(s);
  const tonalRatio = ramp(s.tonalSteps, 3, 12);
  const economyRatio =
    ramp(s.quantizedColors, 3, 8) * (1 - 0.6 * ramp(s.quantizedColors, 120, 260));
  const metrics = [
    spriteMetric(
      'Widen ramp contrast.',
      'sprite.lumRange',
      'Luminance Contrast',
      lumRatio,
      10,
      s.lumRange,
      0.36,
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
      'Model curved or beveled forms across continuous tonal steps.',
      'sprite.tonalDepth',
      'Tonal Gradation',
      tonalRatio,
      9,
      s.tonalSteps,
      12,
      `steps=${s.tonalSteps}`,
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
  return buildPillar('color', 'Color & Tonal Modeling', 35, metrics);
};

const evaluateSurfacePillar = (
  sprite: Pick<SpriteAuditInput, 'telemetry'>,
  s: SpriteAuditRasterStats,
): {
  readonly pillar: SpriteAuditPillarReport;
  readonly deductions: readonly SpriteAuditDeduction[];
} => {
  const noiseFree =
    (1 - ramp(s.isolatedNoiseRate, 0.03, 0.22)) * (1 - ramp(s.checkerRate, 0.03, 0.18));
  const modeledCeiling = s.profile === 'ui_9slice' || s.profile === 'crosshair' ? 0.28 : 0.45;
  const modeledRatio = ramp(s.smoothModeledRate, 0.05, modeledCeiling);
  const patternRatio = ramp(
    sprite.telemetry.authoredPatternPixels / Math.max(1, s.opaqueCount),
    0.1,
    0.65,
  );
  const surfaceEvidence = Math.max(modeledRatio, patternRatio);
  const coherence = noiseFree * surfaceEvidence;
  const tonalRichness = ramp(s.tonalSteps, 3, 11);
  const craftRatio =
    s.profile === 'tile'
      ? patternRatio * (0.5 + 0.5 * Math.max(modeledRatio, tonalRichness))
      : surfaceEvidence * (0.5 * tonalRichness + 0.5 * noiseFree);
  const metrics = [
    spriteMetric(
      'Model coherent form transitions without raw 1px noise.',
      'sprite.coherence',
      'Surface Coherence',
      coherence,
      14,
      coherence,
      0.95,
      `modeled=${(s.smoothModeledRate * 100).toFixed(0)}%, noise=${s.isolatedNoiseRate.toFixed(2)}`,
    ),
    spriteMetric(
      'Combine shaded SDF forms or structured surface patterns.',
      'sprite.craft',
      'Surface & Form Craft',
      craftRatio,
      16,
      craftRatio,
      0.95,
      `modeled=${(s.smoothModeledRate * 100).toFixed(0)}%, steps=${s.tonalSteps}`,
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
  const col = evaluateColorPillar(stats);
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
