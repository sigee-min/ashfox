import { visibleTexel } from './eyeVisibility';
import type { CompiledModel } from '../../model/compiled';
import { isExpressionVariantNode } from '../../model/expression';

import {
  rasterizeCanonicalTexture,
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
import {
  findNeonEyeSlots,
  recordEyeColor,
  naturalEyeColor,
  resolveSkullBodyProfile,
} from './eyeAudit';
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
  profile: ReturnType<typeof resolveSkullBodyProfile>;
  sumY: number;
}

const sample = (stats: Samples, raster: CanonicalTextureRaster, i: number, y: number) => {
  const offset = i * 4;
  if ((raster.rgba.at(offset + 3) ?? 0) < 128) return;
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
  recordEyeColor(color, stats.profile.bodyL, stats.profile.skullTones, stats, 1);
};

const measurePixels = (
  raster: CanonicalTextureRaster,
  pixels: ReadonlySet<number> | null,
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
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y0 + y) * raster.width + x0 + x;
      if (pixels && !pixels.has(i)) continue;
      const t = visible((x + 0.5) / w, (y + 0.5) / h);
      if (t !== undefined) sample(stats, raster, i, t);
    }
  return stats;
};

const enoughContrast = (stats: Samples, area: number) =>
  stats.count >= 2 && stats.max - stats.min >= 0.12 && area >= MIN_EYE_AREA_U2;

const validRegion = (x: number, y: number, w: number, h: number, raster: CanonicalTextureRaster) =>
  w > 0 && h > 0 && x >= 0 && y >= 0 && x + w <= raster.width && y + h <= raster.height;

const textureData = (
  model: CompiledModel,
  textureId: string,
  cache: Map<string, CanonicalTextureRaster>,
) => {
  const texture = model.textures[textureId];
  if (!texture?.raster) return;
  const raster =
    cache.get(textureId) ??
    rasterizeCanonicalTexture(texture.width, texture.height, {
      ...texture.raster,
      alphaMasks: texture.raster.alphaMasks ?? [],
    });
  cache.set(textureId, raster);
  return { texture, raster };
};

const indexStamps = (model: CompiledModel) => {
  type Chart = { bounds: readonly number[]; pixels: ReadonlySet<number> };
  const charts = new Map<string, Chart[]>();
  for (const { textureId, bounds, pixels } of model.faceRig?.eyes ?? []) {
    const group = charts.get(textureId) ?? [];
    group.push({ bounds, pixels: new Set(pixels) });
    charts.set(textureId, group);
  }
  return (id: string, x: number, y: number, w: number, h: number) =>
    charts
      .get(id)
      ?.find(({ bounds: b }) => x >= b[0]! && y >= b[1]! && x + w <= b[2]! && y + h <= b[3]!)
      ?.pixels;
};

const readable = (
  stamps: ReturnType<typeof indexStamps>,
  binding: AuditFaceBinding,
  model: CompiledModel,
  cache: Map<string, CanonicalTextureRaster>,
  box: AuditObb,
  scene: AuditSceneGeometry,
) => {
  const slot = box.isExpression;
  const { textureId, uv, enabled } = binding.face;
  if (!enabled || !textureId || !uv) return false;
  const x0 = Math.min(uv[0], uv[2]),
    y0 = Math.min(uv[1], uv[3]);
  const w = Math.abs(uv[2] - uv[0]),
    h = Math.abs(uv[3] - uv[1]);
  const pixels = stamps(textureId, x0, y0, w, h);
  if (!slot && !pixels) return;
  const data = textureData(model, textureId, cache);
  if (!data) return;
  const { texture, raster } = data;
  if (!validRegion(x0, y0, w, h, raster)) return false;
  const view = visibleTexel(
    box,
    binding,
    model,
    scene,
    (id) => textureData(model, id, cache)?.raster,
  );
  if (!view) return;
  const stats = measurePixels(
    raster,
    pixels ?? null,
    x0,
    y0,
    w,
    h,
    resolveSkullBodyProfile(box, model, scene),
    view.visible,
  );
  const fraction = stats.count / (w * h);
  if (!enoughContrast(stats, binding.worldArea * fraction)) return false;
  if (
    texture.renderMode !== 'emissive' &&
    !naturalEyeColor(stats.maxChroma, stats.glowing / stats.total)
  )
    return;
  const height = 1 - stats.sumY / stats.count;
  if (!slot)
    return binding.worldArea * fraction >= MIN_EYE_SKULL_RATIO * view.skullArea
      ? height
      : undefined;
  return slotHeight(box, scene, binding.worldArea * fraction, height);
};

const slotHeight = (box: AuditObb, scene: AuditSceneGeometry, area: number, height: number) => {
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
  const y = box.center[1] + (height * 2 - 1) * box.half[1] * box.ay[1];
  return (y - support.aabbMin[1]) / (support.aabbMax[1] - support.aabbMin[1]);
};

const candidate = (box: AuditObb, direction: string) =>
  box.isExpression ? direction === 'front' : box.primKind === 'cube';

const placement = (model: CompiledModel, scene: AuditSceneGeometry) => {
  const stamps = indexStamps(model);
  const boxes = new Map(scene.obbs.map((o) => [o.nodeId, o]));
  const cache = new Map<string, CanonicalTextureRaster>();
  const heads = model.faceRig?.heads ?? [];
  const attached = (box: AuditObb) =>
    !heads.length || heads.some((id) => boneIsOrDescendsFrom(box.parentId, id, scene.boneParents));
  let marginal = false;
  for (const binding of scene.enabledFaces) {
    const box = boxes.get(binding.nodeId);
    if (!box || !attached(box) || !candidate(box, binding.direction)) continue;
    const ratio = readable(stamps, binding, model, cache, box, scene);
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
  geometry?: AuditSceneGeometry,
  includeWarnings = false,
): string | undefined => {
  if (
    model.profile !== 'creature' &&
    !model.faceRig?.heads.length &&
    !model.faceRig?.eyes.length &&
    !Object.values(model.scene.nodes).some(isExpressionVariantNode)
  )
    return;
  const scene = geometry ?? analyzeSceneGeometry(model.scene, model.textures);
  const band = placement(model, scene);
  if (band === 'missing') return eyeFix;
  if (findOverhangingExpressionDetails(scene).length || findOccludedExpressionDetails(scene).length)
    return 'An expression is unsupported or occluded. ' + eyeFix;
  if (findPinprickEyeSlots(model, scene).length || findNeonEyeSlots(model, scene).length)
    return 'Eye size or chromaticity failed. ' + eyeFix;
  return includeWarnings && band === 'marginal' ? marginalEyes : undefined;
};
