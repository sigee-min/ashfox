import { indexEyeBounds } from './eyeBounds';
import { createLazyValue } from '../../lazy';
import { poseBonesAt } from './poseObb';
import { visibleTexel, indexEyeScene } from './eyeVisibility';
import type { AssetQualityProfile, CompiledModel } from '../../model/compiled';
import { isExpressionVariantNode } from '../../model/expression';

import {
  rasterizeTextureSpec,
  type CanonicalTextureRaster,
} from '../../textures/textureRecipe/raster';
import { hexToOklch } from '../../textures/oklch';
import {
  findOccludedExpressionDetails,
  findOverhangingExpressionDetails,
  findPinprickEyeSlots,
  pointDistanceToObb,
  boneIsOrDescendsFrom,
  MIN_EYE_AREA_U2,
  MIN_EYE_SKULL_RATIO,
  largestSkullProjection,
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

const sample = (stats: Samples, raster: CanonicalTextureRaster, i: number, y: number) => {
  const offset = i * 4;

  const rgb = [0, 1, 2]
    .map((channel) =>
      raster.rgba
        .at(offset + channel)!
        .toString(16)
        .padStart(2, '0'),
    )
    .join('');
  const color = hexToOklch('#' + rgb);
  stats.count++;
  stats.sumY += y;
  stats.min = Math.min(stats.min, color.l);
  stats.max = Math.max(stats.max, color.l);
  recordEyeColor(color, stats.profile.bodyL, stats.profile.matchesTone, stats, 1);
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
  const visit = (i: number, x: number, y: number) => {
    if ((raster.rgba.at(i * 4 + 3) ?? 0) < 128) return;
    const ySample = visible((x + 0.5) / w, (y + 0.5) / h);
    if (ySample !== undefined) sample(stats, raster, i, ySample);
  };
  if (pixels) {
    for (const i of pixels) visit(i, (i % raster.width) - x0, Math.floor(i / raster.width) - y0);
  } else {
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) visit((y0 + y) * raster.width + x0 + x, x, y);
  }
  return stats;
};

const enoughContrast = (stats: Samples, area: number) =>
  stats.count >= 2 && stats.max - stats.min >= 0.12 && area >= MIN_EYE_AREA_U2;

const textureLookup = (model: CompiledModel) => {
  const cache = new Map<string, CanonicalTextureRaster>();
  return (id: string) => {
    const cached = cache.get(id);
    if (cached) return cached;
    const texture = model.textures[id];
    if (!texture?.raster) return;
    const raster = rasterizeTextureSpec(texture.width, texture.height, texture.raster);
    cache.set(id, raster);
    return raster;
  };
};

export const createEyeFindings = (model: CompiledModel, scene: AuditSceneGeometry): EyeFindings => {
  const profiles = createEyeProfiles(model, scene);
  const restWorld = createLazyValue(() => poseBonesAt(model.scene.nodes, new Map(), 0));
  return {
    profileFor: profiles.profileFor,
    restWorld,
    overhang: createLazyValue(() =>
      findOverhangingExpressionDetails(scene, undefined, restWorld()),
    ),
    occlusion: createLazyValue(() => findOccludedExpressionDetails(scene, restWorld())),
    size: createLazyValue(() => findPinprickEyeSlots(model, scene)),
    color: createLazyValue(() => findNeonEyeSlots(model, scene, profiles)),
  };
};
export interface EyeFindings {
  readonly profileFor: ReturnType<typeof createEyeProfiles>['profileFor'];
  readonly restWorld: () => ReturnType<typeof poseBonesAt>;
  readonly overhang: () => ReturnType<typeof findOverhangingExpressionDetails>;
  readonly occlusion: () => ReturnType<typeof findOccludedExpressionDetails>;
  readonly size: () => ReturnType<typeof findPinprickEyeSlots>;
  readonly color: () => ReturnType<typeof findNeonEyeSlots>;
}

// Preserve row-major sample order without copying already ordered lists.
const orderedPixels = (pixels: readonly number[]) => {
  if (pixels.every((i, k) => k === 0 || i > pixels[k - 1]!)) return pixels;
  const sorted = pixels.slice().sort((a, b) => a - b);
  let count = 0;
  for (const i of sorted) if (count === 0 || sorted[count - 1] !== i) sorted[count++] = i;
  sorted.length = count;
  return sorted;
};

interface Stamp {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly order: number;
  readonly pixels: () => readonly number[];
}

// Preserve the first containing declaration, including erased charts. A later
// overlapping chart must never replace an empty selection.
export const indexStamps = (model: CompiledModel) => {
  const charts = new Map<string, Stamp[]>();
  for (const {
    textureId,
    bounds: [x0, y0, x1, y1],
    pixels,
  } of model.faceRig?.eyes ?? []) {
    const group = charts.get(textureId) ?? [];
    group.push({
      x0,
      y0,
      x1,
      y1,
      pixels: createLazyValue(() => orderedPixels(pixels)),
      order: group.length,
    });
    charts.set(textureId, group);
  }
  const indexes = new Map([...charts].map(([id, group]) => [id, indexEyeBounds(group)]));
  return (id: string, x0: number, y0: number, w: number, h: number) => {
    const x1 = x0 + w,
      y1 = y0 + h;
    let first: Stamp | undefined;
    indexes.get(id)?.({ x0, y0, x1, y1 }, (chart) => {
      if (first && first.order <= chart.order) return false;
      if (x0 >= chart.x0 && y0 >= chart.y0 && x1 <= chart.x1 && y1 <= chart.y1) first = chart;
      return first?.order === 0;
    });
    if (!first) return;
    const width = model.textures[id]!.width;
    return first.pixels().filter((i) => {
      const x = i % width,
        y = Math.floor(i / width);
      return x >= x0 && x < x1 && y >= y0 && y < y1;
    });
  };
};

const readable = (
  stamps: ReturnType<typeof indexStamps>,
  binding: AuditFaceBinding,
  model: CompiledModel,
  lookup: ReturnType<typeof textureLookup>,
  findings: EyeFindings,
  box: AuditObb,
  scene: AuditSceneGeometry,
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
  const pixels = stamps(textureId, x0, y0, w, h);
  if (pixels ? !pixels.length : !slot) return;
  const view = visibleTexel(box, binding, model, index(), lookup);
  if (!view) return;
  const raster = lookup(textureId);
  if (!raster) return;
  const stats = measurePixels(raster, pixels, x0, y0, w, h, findings.profileFor(box), view.visible);
  const fraction = stats.count / (w * h);
  if (!enoughContrast(stats, binding.worldArea * fraction)) return false;
  if (
    texture.renderMode !== 'emissive' &&
    !naturalEyeColor(stats.maxChroma, stats.glowing / stats.total)
  )
    return;
  const meanY = stats.sumY / stats.count;
  if (!slot)
    return binding.worldArea * fraction >= MIN_EYE_SKULL_RATIO * view.skullArea
      ? 1 - meanY
      : undefined;
  return slotHeight(box, scene, binding.worldArea * fraction, meanY);
};

const slotHeight = (box: AuditObb, scene: AuditSceneGeometry, area: number, worldY: number) => {
  const solids = scene.obbs.filter((o) => !o.isPlane);
  if (
    area <
    MIN_EYE_SKULL_RATIO * (largestSkullProjection(box, solids, scene.boneParents)?.area ?? 0)
  )
    return;
  const support = solids
    .filter(
      (o) =>
        box.parentId &&
        boneIsOrDescendsFrom(o.parentId, box.parentId, scene.boneParents) &&
        pointDistanceToObb(box.center, o) <= 0.5,
    )
    .sort((a, b) => b.volume - a.volume)[0];
  if (!support) return;
  return (worldY - support.aabbMin[1]) / (support.aabbMax[1] - support.aabbMin[1]);
};

const candidate = (box: AuditObb, direction: string) =>
  box.isExpression ? direction === 'front' : box.primKind === 'cube';

const placement = (model: CompiledModel, scene: AuditSceneGeometry, findings: EyeFindings) => {
  const stamps = indexStamps(model);
  const index = createLazyValue(() => indexEyeScene(scene));
  const boxes = new Map(scene.obbs.map((o) => [o.nodeId, o]));
  const lookup = textureLookup(model);
  const heads = model.faceRig?.heads ?? [];
  const attached = (box: AuditObb) =>
    !heads.length || heads.some((id) => boneIsOrDescendsFrom(box.parentId, id, scene.boneParents));
  let marginal = false;
  for (const binding of scene.enabledFaces) {
    const box = boxes.get(binding.nodeId);
    if (!box || !attached(box) || !candidate(box, binding.direction)) continue;
    const ratio = readable(stamps, binding, model, lookup, findings, box, scene, index);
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
