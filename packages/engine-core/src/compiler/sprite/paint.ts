import type {
  SpriteDocument,
  SpriteGrain,
  SpriteLayer,
  SpriteMask,
} from '../../project/sprite/contract';
import { floatRgbaToCanonicalRaster } from './alpha';
import {
  baseInfo,
  clearRgbaCell,
  paintSdfRegion,
  SILHOUETTE_RGB,
  type Canvas,
  type Stage,
} from './canvas';
import type { SpriteAuthoringTelemetry, SpritePixelEvidence } from './contract';
import { applySmoothOutline } from './outline';
import type { RampLut } from './ramp';
import { evalShapeSdf } from './sdf';
import {
  createSdfScratchBuffers,
  rasterizePartMaskSdf,
  rasterizeSdfLayer,
  shapeBounds,
  type RasterizedSdf,
  type SdfScratchBuffers,
} from './shapes';

interface GeometryState {
  readonly width: number;
  readonly height: number;
  readonly masks: ReadonlyMap<string, SpriteMask>;
  readonly layerSdfs: Map<string, Float32Array>;
  readonly lastClipConsumer: ReadonlyMap<string, number>;
  readonly scratch: SdfScratchBuffers;
}

const FLAT_SHADE = {
  form: 'flat' as const,
  light: 'top_left' as const,
  contrast: 0,
  specular: 0,
};

const NO_GRAIN: SpriteGrain = { mode: 'none', amount: 0, seed: 0 };

const buildLastClipConsumers = (layers: readonly SpriteLayer[]): Map<string, number> => {
  const consumers = new Map<string, number>();
  for (let i = 0; i < layers.length; i += 1) {
    const layer = layers[i]!;
    if (layer.op !== 'fill' && layer.op !== 'outline' && layer.clip_to) {
      consumers.set(layer.clip_to, i);
    }
  }
  return consumers;
};

const releaseConsumedClip = (geo: GeometryState, clipTo: string | undefined, idx: number): void => {
  if (clipTo && geo.lastClipConsumer.get(clipTo) === idx) {
    geo.layerSdfs.delete(clipTo);
  }
};

const fullCanvasSdfRegion = (
  w: number,
  h: number,
  clipField: Float32Array | null,
  inset: number,
  scratch: SdfScratchBuffers,
  retainSdf: boolean,
): RasterizedSdf => {
  const total = w * h;
  const sdf = retainSdf ? new Float32Array(total) : scratch.sdf;
  const coverage = scratch.coverage.fill(1);
  const gradX = scratch.gradX.fill(0);
  const gradY = scratch.gradY.fill(0);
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
    gradX,
    gradY,
    spineT: null,
    spinePerp: null,
    bounds: [0, 0, w, h],
  };
};

const paintFillOrPatternOnCanvas = (
  canvas: Canvas,
  region: RasterizedSdf,
  layer: Extract<SpriteLayer, { readonly op: 'fill' | 'pattern' }>,
  grain: SpriteGrain,
  owner: SpritePixelEvidence,
  clipTo: string | undefined,
  clipOccupied: boolean,
): void => {
  if (canvas.trackTelemetry && clipTo) canvas.clipLayerCount += 1;
  paintSdfRegion(
    canvas,
    region,
    layer.material,
    FLAT_SHADE,
    grain,
    layer.pattern,
    canvas.evidence ? owner : null,
    layer.op === 'pattern',
    layer.alpha ?? 1,
    clipOccupied,
  );
};

const applyFillOrPattern = (
  geo: GeometryState,
  canvases: readonly Canvas[],
  layer: Extract<SpriteLayer, { readonly op: 'fill' | 'pattern' }>,
  idx: number,
  owner: SpritePixelEvidence,
): void => {
  const isPattern = layer.op === 'pattern';
  const clipTo = isPattern ? layer.clip_to : undefined;
  const clipField = clipTo ? (geo.layerSdfs.get(clipTo) ?? null) : null;
  const retainSdf = !isPattern && (geo.lastClipConsumer.get(layer.id) ?? -1) > idx;
  const region = fullCanvasSdfRegion(
    geo.width,
    geo.height,
    clipField,
    isPattern ? (layer.inset ?? 0) : 0,
    geo.scratch,
    retainSdf,
  );
  if (retainSdf) geo.layerSdfs.set(layer.id, region.sdf);
  const grain = isPattern ? NO_GRAIN : layer.grain;
  const clipOccupied = isPattern && layer.clip === 'occupied' && !layer.clip_to;
  for (const canvas of canvases) {
    paintFillOrPatternOnCanvas(canvas, region, layer, grain, owner, clipTo, clipOccupied);
  }
  releaseConsumedClip(geo, clipTo, idx);
};

const eraseCell = (canvas: Canvas, x: number, y: number, cov: number): void => {
  if (cov <= 1e-3) return;
  if (cov >= 0.99) {
    clearRgbaCell(canvas, x, y);
    return;
  }
  const o = (y * canvas.width + x) * 4;
  canvas.rgba[o + 3] *= 1 - cov;
  if (canvas.rgba[o + 3]! < 1) clearRgbaCell(canvas, x, y);
};

const applyErase = (
  geo: GeometryState,
  canvases: readonly Canvas[],
  layer: Extract<SpriteLayer, { readonly op: 'erase' }>,
  idx: number,
): void => {
  const clipTo = layer.clip_to;
  const clipField = clipTo ? (geo.layerSdfs.get(clipTo) ?? null) : null;
  const bounds = shapeBounds(layer.shape, geo.width, geo.height, layer.mirror);
  const region = rasterizeSdfLayer(
    (px, py) => evalShapeSdf(layer.shape, px, py, geo.width, geo.height, layer.mirror),
    geo.width,
    geo.height,
    bounds,
    clipField,
    layer.inset ?? 0,
    0,
    false,
    geo.scratch,
    false,
  );
  const [x0, y0, x1, y1] = region.bounds;
  for (const canvas of canvases) {
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        eraseCell(canvas, x, y, region.coverage[y * canvas.width + x]!);
      }
    }
  }
  releaseConsumedClip(geo, clipTo, idx);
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

const rasterizeShapeOrPart = (
  geo: GeometryState,
  layer: Extract<SpriteLayer, { readonly op: 'shape' | 'part' }>,
  clipField: Float32Array | null,
  inset: number,
  retainSdf: boolean,
): RasterizedSdf => {
  if (layer.op === 'shape') {
    return rasterizeSdfLayer(
      (px, py) => evalShapeSdf(layer.shape, px, py, geo.width, geo.height, layer.mirror),
      geo.width,
      geo.height,
      shapeBounds(layer.shape, geo.width, geo.height, layer.mirror, layer.feather ?? 0),
      clipField,
      inset,
      layer.feather ?? 0,
      layer.shape.kind === 'blade',
      geo.scratch,
      retainSdf,
    );
  }
  return rasterizePartMaskSdf(
    geo.masks.get(layer.mask)!,
    geo.width,
    geo.height,
    layer.at[0],
    layer.at[1],
    layer.scale ?? 1,
    layer.mirror,
    clipField,
    inset,
    layer.feather ?? 0,
    geo.scratch,
    retainSdf,
  );
};

const paintShapeOrPartOnCanvas = (
  canvas: Canvas,
  region: RasterizedSdf,
  layer: Extract<SpriteLayer, { readonly op: 'shape' | 'part' }>,
  owner: SpritePixelEvidence,
  clipField: Float32Array | null,
  inset: number,
  clipOccupied: boolean,
  partSpace: { readonly atX: number; readonly atY: number; readonly scale: number } | undefined,
): void => {
  if (canvas.trackTelemetry) {
    if (layer.clip_to) canvas.clipLayerCount += 1;
    verifyClipContainment(canvas, region, clipField, inset);
  }
  paintSdfRegion(
    canvas,
    region,
    layer.material,
    layer.shade,
    layer.grain,
    layer.pattern,
    canvas.evidence ? owner : null,
    false,
    layer.alpha ?? 1,
    clipOccupied,
    partSpace,
  );
};

const applyShapeOrPartLayer = (
  geo: GeometryState,
  canvases: readonly Canvas[],
  layer: Extract<SpriteLayer, { readonly op: 'shape' | 'part' }>,
  idx: number,
  owner: SpritePixelEvidence,
): void => {
  const clipTo = layer.clip_to;
  const clipField = clipTo ? (geo.layerSdfs.get(clipTo) ?? null) : null;
  const inset = layer.inset ?? 0;
  const retainSdf = (geo.lastClipConsumer.get(layer.id) ?? -1) > idx;
  const region = rasterizeShapeOrPart(geo, layer, clipField, inset, retainSdf);
  if (retainSdf) geo.layerSdfs.set(layer.id, region.sdf);
  const partSpace =
    layer.op === 'part'
      ? { atX: layer.at[0], atY: layer.at[1], scale: layer.scale ?? 1 }
      : undefined;
  const clipOccupied = layer.op === 'shape' && layer.clip === 'occupied' && !layer.clip_to;
  for (const canvas of canvases) {
    paintShapeOrPartOnCanvas(
      canvas,
      region,
      layer,
      owner,
      clipField,
      inset,
      clipOccupied,
      partSpace,
    );
  }
  releaseConsumedClip(geo, clipTo, idx);
};

const applyLayerToCanvases = (
  geo: GeometryState,
  canvases: readonly Canvas[],
  layer: SpriteLayer,
  index: number,
): void => {
  const owner = baseInfo(layer, `/item/layers/${index}`);
  if (layer.op === 'fill' || layer.op === 'pattern') {
    applyFillOrPattern(geo, canvases, layer, index, owner);
    return;
  }
  if (layer.op === 'outline') {
    for (const canvas of canvases) {
      applySmoothOutline(canvas, layer, canvas.evidence ? owner : null);
    }
    return;
  }
  if (layer.op === 'erase') {
    applyErase(geo, canvases, layer, index);
    return;
  }
  applyShapeOrPartLayer(geo, canvases, layer, index, owner);
};

const createStageCanvas = (
  width: number,
  height: number,
  wrap: boolean,
  stage: Stage,
  ramps: ReadonlyMap<string, RampLut>,
  fullTracking: boolean,
  trackBaseTones: boolean,
): Canvas => {
  const total = width * height;
  return {
    width,
    height,
    stage,
    pixelCtx: {
      width,
      height,
      wrap,
      shadeOnly: stage === 'shade',
      silhouetteRgb: stage === 'silhouette' ? SILHOUETTE_RGB : null,
      trackEvidence: fullTracking,
      ramps,
    },
    rgba: new Float32Array(total * 4),
    evidence: fullTracking ? Array(total).fill(null) : null,
    baseTones: !fullTracking && trackBaseTones ? new Float64Array(total).fill(-2) : null,
    trackTelemetry: fullTracking,
    authoredPatternPixels: 0,
    outlinePixels: 0,
    hasRimHighlight: false,
    clipLayerCount: 0,
    clipOverflowCount: 0,
    materialsUsed: fullTracking ? new Set() : null,
  };
};

const finalizeFinalStage = (canvas: Canvas, doc: SpriteDocument) => {
  const total = canvas.width * canvas.height;
  let opaquePixels = 0;
  for (let i = 0; i < total; i += 1) {
    if (canvas.rgba[i * 4 + 3]! >= 1) opaquePixels += 1;
  }
  const telemetry: SpriteAuthoringTelemetry = Object.freeze({
    width: canvas.width,
    height: canvas.height,
    profile: doc.item.profile,
    opaquePixels,
    layerCount: doc.item.layers.length,
    authoredPatternPixels: canvas.authoredPatternPixels,
    outlinePixels: canvas.outlinePixels,
    materialCount: canvas.materialsUsed!.size,
    hasRimHighlight: canvas.hasRimHighlight,
    clipLayerCount: canvas.clipLayerCount,
    clipOverflowCount: canvas.clipOverflowCount,
  });
  return {
    raster: floatRgbaToCanonicalRaster(canvas.rgba, canvas.width, canvas.height),
    evidence: Object.freeze(canvas.evidence!.map((e) => e && Object.freeze(e))),
    telemetry,
  };
};

/**
 * Evaluates each layer's stage-independent SDF geometry once and composites it across
 * the final output (with evidence and telemetry) and the three raster-only stage outputs.
 */
export const paintSpriteStages = (doc: SpriteDocument, ramps: ReadonlyMap<string, RampLut>) => {
  const [width, height] = doc.item.canvas;
  const wrap = doc.item.profile === 'tile';
  const trackBaseTones = doc.item.layers.some((layer) => layer.op === 'pattern');
  const geo: GeometryState = {
    width,
    height,
    masks: new Map(doc.masks.map((m) => [m.id, m])),
    layerSdfs: new Map(),
    lastClipConsumer: buildLastClipConsumers(doc.item.layers),
    scratch: createSdfScratchBuffers(width, height),
  };
  const finalCanvas = createStageCanvas(width, height, wrap, 'final', ramps, true, false);
  const silhouetteCanvas = createStageCanvas(
    width,
    height,
    wrap,
    'silhouette',
    ramps,
    false,
    trackBaseTones,
  );
  const shadeCanvas = createStageCanvas(width, height, wrap, 'shade', ramps, false, trackBaseTones);
  const grainCanvas = createStageCanvas(width, height, wrap, 'grain', ramps, false, trackBaseTones);
  const canvases: readonly Canvas[] = [finalCanvas, silhouetteCanvas, shadeCanvas, grainCanvas];
  doc.item.layers.forEach((layer, idx) => applyLayerToCanvases(geo, canvases, layer, idx));
  return {
    final: finalizeFinalStage(finalCanvas, doc),
    stages: Object.freeze({
      silhouette: floatRgbaToCanonicalRaster(silhouetteCanvas.rgba, width, height),
      shade: floatRgbaToCanonicalRaster(shadeCanvas.rgba, width, height),
      grain: floatRgbaToCanonicalRaster(grainCanvas.rgba, width, height),
    }),
  };
};
