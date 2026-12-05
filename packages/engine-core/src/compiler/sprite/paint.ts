import type { SpriteDocument, SpriteGrain, SpriteLayer } from '../../project/sprite/contract';
import { floatRgbaToCanonicalRaster } from './alpha';
import { baseInfo, paintSdfRegion, writeRgbaCell, type Canvas, type Stage } from './canvas';
import type { SpriteAuthoringTelemetry, SpritePixelEvidence } from './contract';
import { applySmoothOutline } from './outline';
import type { RampLut } from './ramp';
import { evalShapeSdf } from './sdf';
import { rasterizePartMaskSdf, rasterizeSdfLayer, shapeBounds, type RasterizedSdf } from './shapes';

const fullCanvasSdfRegion = (
  w: number,
  h: number,
  clipField: Float32Array | null,
  inset: number,
): RasterizedSdf => {
  const total = w * h;
  const sdf = new Float32Array(total);
  const coverage = new Float32Array(total).fill(1);
  if (clipField) {
    for (let i = 0; i < total; i += 1) {
      const cd = clipField[i]! + inset;
      sdf[i] = cd;
      coverage[i] = Math.max(0, Math.min(1, 0.5 - cd * 1.5));
    }
  } else {
    for (let y = 0; y < h; y += 1) {
      const cy = y + 0.5;
      const dy = Math.min(cy, h - cy);
      for (let x = 0; x < w; x += 1) {
        const cx = x + 0.5;
        sdf[y * w + x] = -Math.min(Math.min(cx, w - cx), dy);
      }
    }
  }
  return {
    width: w,
    height: h,
    sdf,
    coverage,
    gradX: new Float32Array(total),
    gradY: new Float32Array(total),
    spineT: null,
    spinePerp: null,
    bounds: [0, 0, w, h],
  };
};

const applyFillOrPattern = (
  canvas: Canvas,
  layer: Extract<SpriteLayer, { readonly op: 'fill' | 'pattern' }>,
  owner: SpritePixelEvidence,
): void => {
  const flatShade = { form: 'flat' as const, light: 'top_left' as const, contrast: 0, specular: 0 };
  const grain: SpriteGrain =
    layer.op === 'fill' ? layer.grain : { mode: 'none', amount: 0, seed: 0 };
  const clipField =
    layer.op === 'pattern' && layer.clip_to ? (canvas.layerSdfs.get(layer.clip_to) ?? null) : null;
  if (layer.op === 'pattern' && layer.clip_to) canvas.clipLayerCount += 1;
  const region = fullCanvasSdfRegion(
    canvas.width,
    canvas.height,
    clipField,
    layer.op === 'pattern' ? (layer.inset ?? 0) : 0,
  );
  if (layer.op === 'fill') canvas.layerSdfs.set(layer.id, region.sdf);
  paintSdfRegion(
    canvas,
    region,
    layer.material,
    flatShade,
    grain,
    layer.pattern,
    owner,
    layer.op === 'pattern',
    layer.alpha ?? 1,
    layer.op === 'pattern' && layer.clip === 'occupied' && !layer.clip_to,
  );
};

const eraseCell = (canvas: Canvas, x: number, y: number, cov: number): void => {
  if (cov <= 1e-3) return;
  if (cov >= 0.99) {
    writeRgbaCell(canvas, x, y, 0, 0, 0, 0, null);
    return;
  }
  const o = (y * canvas.width + x) * 4;
  canvas.rgba[o + 3] *= 1 - cov;
  if (canvas.rgba[o + 3]! < 1) writeRgbaCell(canvas, x, y, 0, 0, 0, 0, null);
};

const applyErase = (
  canvas: Canvas,
  layer: Extract<SpriteLayer, { readonly op: 'erase' }>,
  owner: SpritePixelEvidence,
): void => {
  const clipField = layer.clip_to ? (canvas.layerSdfs.get(layer.clip_to) ?? null) : null;
  const bounds = shapeBounds(layer.shape, canvas.width, canvas.height, layer.mirror);
  const region = rasterizeSdfLayer(
    (px, py) => evalShapeSdf(layer.shape, px, py, canvas.width, canvas.height, layer.mirror),
    canvas.width,
    canvas.height,
    bounds,
    clipField,
    layer.inset ?? 0,
  );
  const [x0, y0, x1, y1] = region.bounds;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      eraseCell(canvas, x, y, region.coverage[y * canvas.width + x]!);
    }
  }
  void owner;
};

const verifyClipContainment = (
  canvas: Canvas,
  region: RasterizedSdf,
  clipField: Float32Array | null,
  inset: number,
): void => {
  if (!clipField) return;
  const [x0, y0, x1, y1] = region.bounds;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const idx = y * canvas.width + x;
      if (region.coverage[idx]! > 0.05 && clipField[idx]! + inset > 1.5) {
        canvas.clipOverflowCount += 1;
      }
    }
  }
};

const applyShapeOrPartLayer = (
  canvas: Canvas,
  layer: Extract<SpriteLayer, { readonly op: 'shape' | 'part' }>,
  owner: SpritePixelEvidence,
): void => {
  const clipField = layer.clip_to ? (canvas.layerSdfs.get(layer.clip_to) ?? null) : null;
  const inset = layer.inset ?? 0;
  if (layer.clip_to) canvas.clipLayerCount += 1;
  const region =
    layer.op === 'shape'
      ? rasterizeSdfLayer(
          (px, py) => evalShapeSdf(layer.shape, px, py, canvas.width, canvas.height, layer.mirror),
          canvas.width,
          canvas.height,
          shapeBounds(layer.shape, canvas.width, canvas.height, layer.mirror, layer.feather ?? 0),
          clipField,
          inset,
          layer.feather ?? 0,
          layer.shape.kind === 'blade',
        )
      : rasterizePartMaskSdf(
          canvas.masks.get(layer.mask)!,
          canvas.width,
          canvas.height,
          layer.at[0],
          layer.at[1],
          layer.scale ?? 1,
          layer.mirror,
          clipField,
          inset,
          layer.feather ?? 0,
        );
  verifyClipContainment(canvas, region, clipField, inset);
  canvas.layerSdfs.set(layer.id, region.sdf);
  const partSpace =
    layer.op === 'part'
      ? { atX: layer.at[0], atY: layer.at[1], scale: layer.scale ?? 1 }
      : undefined;
  paintSdfRegion(
    canvas,
    region,
    layer.material,
    layer.shade,
    layer.grain,
    layer.pattern,
    owner,
    false,
    layer.alpha ?? 1,
    layer.op === 'shape' && layer.clip === 'occupied' && !layer.clip_to,
    partSpace,
  );
};

const applyLayer = (canvas: Canvas, layer: SpriteLayer, index: number): void => {
  const owner = baseInfo(layer, `/item/layers/${index}`);
  if (layer.op === 'fill' || layer.op === 'pattern') {
    applyFillOrPattern(canvas, layer, owner);
    return;
  }
  if (layer.op === 'outline') {
    applySmoothOutline(canvas, layer, owner);
    return;
  }
  if (layer.op === 'erase') {
    applyErase(canvas, layer, owner);
    return;
  }
  applyShapeOrPartLayer(canvas, layer, owner);
};

/** Evaluates all layers of a Sprite v3 document into a 4x4 SDF raster, pixel evidence, and telemetry. */
export const paintSprite = (
  doc: SpriteDocument,
  stage: Stage,
  ramps: ReadonlyMap<string, RampLut>,
) => {
  const [width, height] = doc.item.canvas;
  const wrap = doc.item.profile === 'tile';
  const total = width * height;
  const canvas: Canvas = {
    doc,
    width,
    height,
    wrap,
    stage,
    ramps,
    masks: new Map(doc.masks.map((m) => [m.id, m])),
    pixelCtx: {
      width,
      height,
      wrap,
      shadeOnly: stage === 'shade',
      silhouetteRgb: stage === 'silhouette' ? [221, 213, 198] : null,
      ramps,
    },
    rgba: new Float32Array(total * 4),
    evidence: Array(total).fill(null),
    layerSdfs: new Map(),
    authoredPatternPixels: 0,
    outlinePixels: 0,
    hasRimHighlight: false,
    clipLayerCount: 0,
    clipOverflowCount: 0,
    materialsUsed: new Set(),
  };
  doc.item.layers.forEach((layer, idx) => applyLayer(canvas, layer, idx));
  let opaquePixels = 0;
  for (let i = 0; i < total; i += 1) {
    if (canvas.rgba[i * 4 + 3]! >= 1) opaquePixels += 1;
  }
  const telemetry: SpriteAuthoringTelemetry = Object.freeze({
    width,
    height,
    profile: doc.item.profile,
    opaquePixels,
    layerCount: doc.item.layers.length,
    authoredPatternPixels: canvas.authoredPatternPixels,
    outlinePixels: canvas.outlinePixels,
    materialCount: canvas.materialsUsed.size,
    hasRimHighlight: canvas.hasRimHighlight,
    clipLayerCount: canvas.clipLayerCount,
    clipOverflowCount: canvas.clipOverflowCount,
  });
  return {
    raster: floatRgbaToCanonicalRaster(canvas.rgba, width, height),
    evidence: Object.freeze(canvas.evidence.map((e) => e && Object.freeze(e))),
    telemetry,
  };
};
