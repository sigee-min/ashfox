import { pixelColor, sampleTexel, scanTexels } from './eyePixels';
import { createLazyValue } from '../../lazy';
import { poseBonesAt } from './poseObb';
import { visibleTexel, indexEyeScene } from './eyeVisibility';
import type { AssetQualityProfile, CompiledModel } from '../../model/compiled';
import { isExpressionVariantNode } from '../../model/expression';

import type { CanonicalTextureRaster } from '../../textures/textureRecipe/raster';
import type { EyeOwners } from './eyeOwners';
import { hexToOklch } from '../../textures/oklch';
import {
  findOccludedExpressionDetails,
  findOverhangingExpressionDetails,
  findPinprickEyeSlots,
  pointDistanceToObb,
  MIN_EYE_AREA_U2,
  MIN_EYE_SKULL_RATIO,
} from './exprAudit';
import { findNeonEyeSlots, recordEyeColor, naturalEyeColor, createEyeProfiles } from './eyeAudit';
import { analyzeSceneGeometry, type AuditSceneGeometry } from './geometry';
import type { AuditFaceBinding, AuditObb } from './primObb';

export const eyeFix =
  'Paint readable contrasting eyes on a visible head face using an expression_slot or a stamp with face_role = eye.';

interface Samples {
  count: number;
  min: number;
  max: number;
  maxChroma: number;
  maxLightness: number;
  total: number;
  glowing: number;
  profile: ReturnType<EyeFindings['profileFor']>;
  sumY: number;
}

const sample = (
  stats: Samples,
  raster: CanonicalTextureRaster,
  i: number,
  y: number,
  area: number,
) => {
  const offset = i * 4;

  const color = hexToOklch(pixelColor(raster, offset));
  stats.count++;
  stats.sumY += y * area;
  stats.min = Math.min(stats.min, color.l);
  stats.max = Math.max(stats.max, color.l);
  recordEyeColor(color, stats.profile.bodyL, stats.profile.matchesTone, stats, area);
};

const measurePixels = (
  raster: CanonicalTextureRaster,
  pixels: readonly number[] | undefined,
  x0: number,
  y0: number,
  w: number,
  h: number,
  profile: Samples['profile'],
  visible: (s: number, t: number) => number | undefined,
) => {
  const stats: Samples = {
    count: 0,
    min: 1,
    max: 0,
    maxChroma: 0,
    maxLightness: 0,
    total: 0,
    glowing: 0,
    profile,
    sumY: 0,
  };
  const crop = [x0, y0, x0 + w, y0 + h] as const;
  const visit = (
    out: Samples,
    x: number,
    y: number,
    area: number,
    centerX: number,
    centerY: number,
  ) => {
    const i = y * raster.width + x;
    if ((raster.rgba.at(i * 4 + 3) ?? 0) < 128) return;
    const ySample = visible((centerX - x0) / w, (centerY - y0) / h);
    if (ySample !== undefined) sample(out, raster, i, ySample, area);
  };
  if (pixels) {
    for (const i of pixels)
      sampleTexel(stats, crop, i % raster.width, Math.floor(i / raster.width), visit);
  } else {
    scanTexels(stats, crop, visit);
  }
  return stats;
};

const enoughContrast = (stats: Samples, area: number) =>
  stats.count >= 2 && stats.max - stats.min >= 0.12 && area >= MIN_EYE_AREA_U2;

export const createEyeFindings = (model: CompiledModel, scene: AuditSceneGeometry): EyeFindings => {
  const profiles = createEyeProfiles(model, scene);
  const restWorld = createLazyValue(() => poseBonesAt(model.scene.nodes, new Map(), 0));
  return {
    owners: profiles.owners,
    lookup: profiles.lookup,
    profileFor: profiles.profileFor,
    stamps: profiles.stamps,
    restWorld,
    overhang: createLazyValue(() =>
      findOverhangingExpressionDetails(scene, undefined, restWorld(), profiles.owners),
    ),
    occlusion: createLazyValue(() =>
      findOccludedExpressionDetails(scene, restWorld(), profiles.owners),
    ),
    size: createLazyValue(() => findPinprickEyeSlots(model, profiles.owners, profiles.chartFor)),
    color: createLazyValue(() => findNeonEyeSlots(model, profiles)),
  };
};
export interface EyeFindings {
  readonly owners: EyeOwners;
  readonly lookup: ReturnType<typeof createEyeProfiles>['lookup'];
  readonly stamps: ReturnType<typeof createEyeProfiles>['stamps'];
  readonly profileFor: ReturnType<typeof createEyeProfiles>['profileFor'];
  readonly restWorld: () => ReturnType<typeof poseBonesAt>;
  readonly overhang: () => ReturnType<typeof findOverhangingExpressionDetails>;
  readonly occlusion: () => ReturnType<typeof findOccludedExpressionDetails>;
  readonly size: () => ReturnType<typeof findPinprickEyeSlots>;
  readonly color: () => ReturnType<typeof findNeonEyeSlots>;
}

const readable = (
  binding: AuditFaceBinding,
  model: CompiledModel,
  findings: EyeFindings,
  box: AuditObb,
  index: () => ReturnType<typeof indexEyeScene>,
) => {
  const slot = box.isExpression;
  const { textureId, uv, enabled } = binding.face;
  if (!enabled || !textureId || !uv) return false;
  const x0 = Math.min(uv[0], uv[2]),
    y0 = Math.min(uv[1], uv[3]);
  const w = Math.abs(uv[2] - uv[0]),
    h = Math.abs(uv[3] - uv[1]);
  const texture = model.textures[textureId];
  if (
    !texture ||
    w <= 0 ||
    h <= 0 ||
    x0 < 0 ||
    y0 < 0 ||
    x0 + w > texture.width ||
    y0 + h > texture.height
  )
    return false;
  const stamp = findings.stamps(textureId, x0, y0, w, h);
  if (!stamp && !slot) return;
  const view = visibleTexel(box, binding, model, index(), findings.lookup);
  if (!view) return;
  const pixels = stamp?.pixels();
  if (pixels?.length === 0) return;
  const raster = findings.lookup(textureId);
  if (!raster) return;
  const stats = measurePixels(raster, pixels, x0, y0, w, h, findings.profileFor(box), view.visible);
  const fraction = stats.total / (w * h);
  if (!enoughContrast(stats, binding.worldArea * fraction)) return false;
  if (
    texture.renderMode !== 'emissive' &&
    !naturalEyeColor(stats.maxChroma, stats.glowing / stats.total)
  )
    return;
  const meanY = stats.sumY / stats.total;
  if (!slot)
    return binding.worldArea * fraction >= MIN_EYE_SKULL_RATIO * view.skullArea
      ? 1 - meanY
      : undefined;
  return slotHeight(box, index(), binding.worldArea * fraction, meanY);
};

const slotHeight = (
  box: AuditObb,
  index: ReturnType<typeof indexEyeScene>,
  area: number,
  worldY: number,
) => {
  if (!box.parentId) return;
  if (area < MIN_EYE_SKULL_RATIO * (index.skull(box)?.area ?? 0)) return;
  const support = index.owners.spatial(box.parentId).support(box.center, pointDistanceToObb);
  if (!support) return;
  return (worldY - support.aabbMin[1]) / (support.aabbMax[1] - support.aabbMin[1]);
};

const candidate = (box: AuditObb, direction: string) =>
  box.isExpression ? direction === 'front' : box.primKind === 'cube';

const placement = (model: CompiledModel, scene: AuditSceneGeometry, findings: EyeFindings) => {
  const index = createLazyValue(() => indexEyeScene(scene, findings.owners));
  const boxes = new Map(scene.obbs.map((o) => [o.nodeId, o]));
  const heads = model.faceRig?.heads ?? [];
  const attached = (box: AuditObb) =>
    !heads.length || findings.owners.head(box.parentId) !== undefined;
  let marginal = false;
  for (const binding of scene.enabledFaces) {
    const box = boxes.get(binding.nodeId);
    if (!box || !attached(box) || !candidate(box, binding.direction)) continue;
    const ratio = readable(binding, model, findings, box, index);
    if (typeof ratio !== 'number') continue;
    if (ratio >= 0.38 && ratio <= 0.64) return 'valid';
    if (ratio >= 0.3 && ratio <= 0.68) marginal = true;
  }
  return marginal ? 'marginal' : 'missing';
};

export const marginalEyes = 'Place the eyes within 38% to 64% of skull height.';

/** Evaluate active planes and final atlas coverage, independent of content labels. */
export const eyeFailure = (
  model: CompiledModel,
  audit?: {
    readonly scene: AuditSceneGeometry;
    readonly profile: AssetQualityProfile;
    readonly findings: EyeFindings;
  },
): string | undefined => {
  if (
    (audit?.profile ?? model.profile) !== 'creature' &&
    !model.faceRig?.face &&
    !model.faceRig?.heads.length &&
    !model.faceRig?.eyes.length &&
    !Object.values(model.scene.nodes).some(isExpressionVariantNode)
  )
    return;
  const scene = audit?.scene ?? analyzeSceneGeometry(model.scene, model.textures);
  const findings = audit?.findings ?? createEyeFindings(model, scene);
  const band = placement(model, scene, findings);
  if (band === 'missing') return eyeFix;
  if (findings.overhang().length || findings.occlusion().length)
    return 'An expression is unsupported or occluded. ' + eyeFix;
  if (findings.size().length || findings.color().length)
    return 'Eye size or chromaticity failed. ' + eyeFix;
  return audit && band === 'marginal' ? marginalEyes : undefined;
};
