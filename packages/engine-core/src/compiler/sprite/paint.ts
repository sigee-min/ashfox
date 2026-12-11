import {
  DISABLED_GRAIN,
  type SpriteDocument,
  type SpriteLayer,
  type SpriteMask,
  type SpriteShade,
} from '../../project/sprite/contract';
import { canonicalRgbaBackingBuffer } from '../../textures/textureRecipe/raster';
import { floatRgbaToCanonicalRaster, isVisibleSpriteAlphaByte } from './alpha';
import { clearRgbaCell, paintSdfRegion, SILHOUETTE_RGB, type Canvas, type Stage } from './canvas';
import type { SpritePixelEvidence } from './contract';
import { applySmoothOutline } from './outline';
import { rasterizePartMaskSdf } from './partMask';
import { preparePattern, type PreparedPattern } from './patterns';
import type { RampLut } from './ramp';
import { evalShapeSdf } from './sdf';
import { shadeNeedsSdfGradient } from './shade';
import { shapeBounds } from './shapeBounds';
import {
  createSdfScratchBuffers,
  rasterizeFullCanvasSdf,
  rasterizeSdfLayer,
  type RasterizedSdf,
  type SdfScratchBuffers,
} from './shapes';
import {
  createLayerEvidence,
  createTelemetryDraft,
  finishTelemetry,
  recordClipOverflow,
} from './track';

interface GeometryState {
  readonly width: number;
  readonly height: number;
  readonly wrap: boolean;
  readonly masks: ReadonlyMap<string, SpriteMask>;
  readonly layerSdfs: Map<string, Float32Array>;
  readonly lastClipConsumer: ReadonlyMap<string, number>;
  readonly fullSdfClipTargets: ReadonlySet<string>;
  readonly scratch: SdfScratchBuffers;
  readonly scratchWithoutGradients: SdfScratchBuffers;
}

const FLAT_SHADE: SpriteShade = { form: 'flat' };

const buildClipPlan = (
  layers: readonly SpriteLayer[],
): {
  readonly lastClipConsumer: ReadonlyMap<string, number>;
  readonly fullSdfClipTargets: ReadonlySet<string>;
} => {
  const lastClipConsumer = new Map<string, number>();
  const domainExpand = new Map<string, number>();
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    const layer = layers[i]!;
    if (layer.op === 'fill' || layer.op === 'outline' || !layer.clip_to) continue;
    if (!lastClipConsumer.has(layer.clip_to)) lastClipConsumer.set(layer.clip_to, i);
    const needed = (domainExpand.get(layer.id) ?? 0) - (layer.inset ?? 0);
    if (needed > (domainExpand.get(layer.clip_to) ?? 0)) {
      domainExpand.set(layer.clip_to, needed);
    }
  }
  return { lastClipConsumer, fullSdfClipTargets: new Set(domainExpand.keys()) };
};

const releaseConsumedClip = (geo: GeometryState, clipTo: string | undefined, idx: number): void => {
  if (clipTo && geo.lastClipConsumer.get(clipTo) === idx) {
    geo.layerSdfs.delete(clipTo);
  }
};

const resolveClipField = (geo: GeometryState, clipTo: string | undefined): Float32Array | null =>
  clipTo ? (geo.layerSdfs.get(clipTo) ?? null) : null;

const shouldRetainLayerSdf = (geo: GeometryState, layerId: string, idx: number): boolean =>
  (geo.lastClipConsumer.get(layerId) ?? -1) > idx;

const recordClipTelemetry = (
  canvases: readonly Canvas[],
  hasClipTo: boolean,
  region?: RasterizedSdf,
  clipField?: Float32Array | null,
  inset = 0,
): void => {
  if (!hasClipTo && !clipField) return;
  for (const canvas of canvases) {
    if (!canvas.telemetry) continue;
    if (hasClipTo) canvas.telemetry.clipLayerCount += 1;
    if (clipField && region) recordClipOverflow(canvas.telemetry, region, clipField, inset);
  }
};

const applyFillOrPattern = (
  geo: GeometryState,
  canvases: readonly Canvas[],
  layer: Extract<SpriteLayer, { readonly op: 'fill' | 'pattern' }>,
  idx: number,
  owner: SpritePixelEvidence,
  pattern: PreparedPattern | undefined,
): void => {
  const isPattern = layer.op === 'pattern';
  const clipTo = isPattern ? layer.clip_to : undefined;
  const clipField = resolveClipField(geo, clipTo);
  const retainSdf = !isPattern && shouldRetainLayerSdf(geo, layer.id, idx);
  const inset = isPattern ? (layer.inset ?? 0) : 0;
  const region = rasterizeFullCanvasSdf(
    geo.width,
    geo.height,
    clipField,
    inset,
    geo.scratch,
    retainSdf,
  );
  if (retainSdf) geo.layerSdfs.set(layer.id, region.sdf);
  const grain = isPattern ? DISABLED_GRAIN : layer.grain;
  const clipOccupied = isPattern && layer.clip === 'occupied' && !layer.clip_to;
  recordClipTelemetry(canvases, Boolean(clipTo));
  paintSdfRegion(
    canvases,
    region,
    layer.material,
    FLAT_SHADE,
    grain,
    pattern,
    owner,
    isPattern,
    layer.alpha ?? 1,
    clipOccupied,
  );
  releaseConsumedClip(geo, clipTo, idx);
};

const eraseCell = (canvas: Canvas, x: number, y: number, cov: number): void => {
  if (cov <= 1e-3) return;
  if (cov >= 1) {
    clearRgbaCell(canvas, x, y);
    return;
  }
  const o = (y * canvas.width + x) * 4;
  // Preserve residual alpha for later compositing and final quantization.
  canvas.rgba[o + 3] *= 1 - cov;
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
    geo.scratchWithoutGradients,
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

const rasterizeShapeOrPart = (
  geo: GeometryState,
  layer: Extract<SpriteLayer, { readonly op: 'shape' | 'part' }>,
  clipField: Float32Array | null,
  inset: number,
  retainSdf: boolean,
  fullSdfDomain: boolean,
): RasterizedSdf => {
  const scratch = shadeNeedsSdfGradient(layer.shade) ? geo.scratch : geo.scratchWithoutGradients;
  if (layer.op === 'shape') {
    const bounds = shapeBounds(
      layer.shape,
      geo.width,
      geo.height,
      layer.mirror,
      layer.feather ?? 0,
    );
    return rasterizeSdfLayer(
      (px, py) => evalShapeSdf(layer.shape, px, py, geo.width, geo.height, layer.mirror),
      geo.width,
      geo.height,
      bounds,
      clipField,
      inset,
      layer.feather ?? 0,
      layer.shape.kind === 'blade',
      scratch,
      retainSdf,
      fullSdfDomain,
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
    scratch,
    retainSdf,
    fullSdfDomain,
  );
};

const applyShapeOrPartLayer = (
  geo: GeometryState,
  canvases: readonly Canvas[],
  layer: Extract<SpriteLayer, { readonly op: 'shape' | 'part' }>,
  idx: number,
  owner: SpritePixelEvidence,
  pattern: PreparedPattern | undefined,
): void => {
  const clipTo = layer.clip_to;
  const clipField = resolveClipField(geo, clipTo);
  const inset = layer.inset ?? 0;
  const retainSdf = shouldRetainLayerSdf(geo, layer.id, idx);
  const fullSdfDomain = retainSdf && geo.fullSdfClipTargets.has(layer.id);
  const region = rasterizeShapeOrPart(geo, layer, clipField, inset, retainSdf, fullSdfDomain);
  if (retainSdf) geo.layerSdfs.set(layer.id, region.sdf);
  const partSpace =
    layer.op === 'part'
      ? { at: layer.at, scale: layer.scale ?? 1, size: geo.masks.get(layer.mask)! }
      : undefined;
  const clipOccupied = layer.op === 'shape' && layer.clip === 'occupied' && !layer.clip_to;
  recordClipTelemetry(canvases, Boolean(clipTo), region, clipField, inset);
  paintSdfRegion(
    canvases,
    region,
    layer.material,
    layer.shade,
    layer.grain,
    pattern,
    owner,
    false,
    layer.alpha ?? 1,
    clipOccupied,
    partSpace,
  );
  releaseConsumedClip(geo, clipTo, idx);
};

const applyLayerToCanvases = (
  geo: GeometryState,
  canvases: readonly Canvas[],
  layer: SpriteLayer,
  index: number,
): void => {
  const owner = createLayerEvidence(layer, `/item/layers/${index}`);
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
  const pattern = layer.pattern
    ? preparePattern(layer.pattern, geo.width, geo.height, geo.wrap)
    : undefined;
  if (layer.op === 'fill' || layer.op === 'pattern') {
    applyFillOrPattern(geo, canvases, layer, index, owner, pattern);
    return;
  }
  applyShapeOrPartLayer(geo, canvases, layer, index, owner, pattern);
};

const createStageCanvas = (
  width: number,
  height: number,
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
      shadeOnly: stage === 'shade',
      silhouetteRgb: stage === 'silhouette' ? SILHOUETTE_RGB : null,
      ramps,
    },
    rgba: new Float32Array(total * 4),
    evidence: fullTracking ? Array(total).fill(null) : null,
    baseTones: !fullTracking && trackBaseTones ? new Float64Array(total).fill(-2) : null,
    telemetry: fullTracking ? createTelemetryDraft() : null,
  };
};

const finalizeEvidence = (rgba: Uint8Array, slots: (SpritePixelEvidence | null)[]) => {
  let opaquePixels = 0;
  for (let i = 0; i < slots.length; i += 1) {
    const entry = slots[i];
    if (isVisibleSpriteAlphaByte(rgba[i * 4 + 3]!)) {
      opaquePixels += 1;
      if (entry && !Object.isFrozen(entry)) Object.freeze(entry);
    } else if (entry) {
      slots[i] = null;
    }
  }
  return { evidence: Object.freeze(slots), opaquePixels };
};

const finalizeFinalStage = (canvas: Canvas, doc: SpriteDocument) => {
  const raster = floatRgbaToCanonicalRaster(canvas.rgba, canvas.width, canvas.height);
  const rgba = canonicalRgbaBackingBuffer(raster.rgba) ?? raster.rgba.copy();
  const { evidence, opaquePixels } = finalizeEvidence(rgba, canvas.evidence!);
  return { raster, evidence, telemetry: finishTelemetry(canvas.telemetry!, doc, opaquePixels) };
};

/**
 * Evaluates each layer's SDF and pattern geometry once and composites it across
 * the final output (with evidence and telemetry) and the three raster-only stage outputs.
 */
export const paintSpriteStages = (doc: SpriteDocument, ramps: ReadonlyMap<string, RampLut>) => {
  const [width, height] = doc.item.canvas;
  const trackBaseTones = doc.item.layers.some((layer) => layer.op === 'pattern');
  const { lastClipConsumer, fullSdfClipTargets } = buildClipPlan(doc.item.layers);
  const scratch = createSdfScratchBuffers(width, height);
  const geo: GeometryState = {
    width,
    height,
    wrap: doc.item.profile === 'tile',
    masks: new Map(doc.masks.map((m) => [m.id, m])),
    layerSdfs: new Map(),
    lastClipConsumer,
    fullSdfClipTargets,
    scratch,
    scratchWithoutGradients: { ...scratch, needsGradient: false },
  };
  const finalCanvas = createStageCanvas(width, height, 'final', ramps, true, false);
  const silhouetteCanvas = createStageCanvas(
    width,
    height,
    'silhouette',
    ramps,
    false,
    trackBaseTones,
  );
  const shadeCanvas = createStageCanvas(width, height, 'shade', ramps, false, trackBaseTones);
  const grainCanvas = createStageCanvas(width, height, 'grain', ramps, false, trackBaseTones);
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
