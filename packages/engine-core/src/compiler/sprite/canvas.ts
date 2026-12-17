import { evalShapeSdf, maskCanvasBounds, prepareMaskSdf } from '../../textures/shape/sdf';
import {
  createTelemetryDraft,
  SDF_EDGE_BAND,
  type SpriteAuthoringTelemetry,
  type SpritePixelEvidence,
  type TelemetryDraft,
} from './contract';
import { clamp01 } from '@ashfox/internal-contracts';
import {
  DISABLED_GRAIN,
  LIGHTS,
  type Point,
  type SpriteClip,
  type SpriteDocument,
  type SpriteGrain,
  type SpriteLayer,
  type SpriteShade,
} from '../../project/sprite/contract';
import { linearChannelToSrgb, srgbChannelToLinear } from '../../textures/colorSpace';
import { canonicalRgbaBackingBuffer } from '../../textures/textureRecipe/raster';
import {
  RgbTriple,
  SILHOUETTE_RGB,
  RampLut,
  PatternSample,
  PreparedPattern,
  PartShadeSpace,
  isVisibleSpriteAlphaByte,
  blendPixelOver,
  floatRgbaToCanonicalRaster,
  resolvePixelRgb,
} from './pixel';
import {
  preparePattern,
  evaluatePattern,
  regionHalfThickness,
  shadeNeedsSdfGradient,
  prepareShadeLight,
  evaluateMaterialShade,
  grainDelta,
  finalTone,
} from './material';
import { applySmoothOutline } from './outline';
import {
  Stage,
  EMPTY_BOUNDS,
  FLAT_SHADE,
  COVERED_BIT,
  SHADE_BIT,
  GRAIN_BIT,
  RasterizedSdf,
  StageCanvas,
  GeometryState,
  PaintSdfCtx,
  shapeBounds,
  rasterizeSdfLayer,
  rasterizeFullCanvasSdf,
} from './shapes';

// --- Stage canvas compositing, shading, contact shadows and telemetry ---

const hasCanvasOwner = (canvas: StageCanvas, idx: number): boolean => {
  if (canvas.telemetry) return canvas.telemetry.cells[idx] !== undefined;
  if (canvas.evidence) return canvas.evidence[idx] !== null;
  return canvas.baseTones !== null && canvas.baseTones[idx] !== -2;
};

const writeCanvasPixel = (
  canvas: StageCanvas,
  owner: SpritePixelEvidence,
  material: string,
  usedPattern: boolean,
  x: number,
  y: number,
  rgb: RgbTriple,
  cellAlpha: number,
  baseTone: number,
  tone: number,
): void => {
  const { width, height, rgba, telemetry, evidence, baseTones } = canvas;
  if (x < 0 || y < 0 || x >= width || y >= height || cellAlpha <= 0) return;
  const idx = y * width + x;
  const silhouette = canvas.stage === 'silhouette';
  blendPixelOver(rgba, idx, rgb[0], rgb[1], rgb[2], silhouette && cellAlpha >= 0.5 ? 1 : cellAlpha);
  if (!silhouette && cellAlpha < 0.25 && hasCanvasOwner(canvas, idx)) return;
  if (telemetry) telemetry.cells[idx] = { material, usedPattern };
  if (evidence) {
    evidence[idx] = {
      ...owner,
      material,
      baseTone,
      grainDelta: tone - baseTone,
      protected: false,
    };
  }
  if (baseTones) baseTones[idx] = baseTone;
};

interface CellSample {
  readonly pat: PatternSample;
  readonly baseLut: RampLut;
  readonly patLut: RampLut;
  readonly baseTone: number;
  readonly specEnergy: number;
  readonly metallic: number;
  readonly rawGrainDelta: number;
  readonly grainTone: number;
  readonly usedPattern: boolean;
}

const readPrevBaseTone = (c: StageCanvas, idx: number): number | null => {
  if (c.evidence) return c.evidence[idx]?.baseTone ?? null;
  return c.baseTones && c.baseTones[idx]! >= 0 ? c.baseTones[idx]! : null;
};

const commitOverlayCell = (
  ctx: PaintSdfCtx,
  sample: CellSample,
  x: number,
  y: number,
  idx: number,
) => {
  const isCrack = ctx.pattern?.spec.kind === 'crack';
  let lastTone = -1;
  let lastRgb: RgbTriple | null = null;
  for (let i = 0; i < ctx.canvases.length; i += 1) {
    const cellAlpha = ctx.alphas[i]!;
    if (cellAlpha <= 0) continue;
    const c = ctx.canvases[i]!;
    const prev = readPrevBaseTone(c, idx);
    if (prev === 0 && !isCrack) continue;
    const base = Math.max(0, Math.min(4, (prev ?? 2) + sample.pat.toneDelta));
    const tone = c.shadeOnly ? base : finalTone(base, sample.rawGrainDelta);
    let rgb: RgbTriple;
    if (c.silhouetteRgb) rgb = c.silhouetteRgb;
    else if (lastRgb !== null && tone === lastTone) rgb = lastRgb;
    else {
      rgb = resolvePixelRgb(sample.baseLut, sample.patLut, tone, sample.pat.blend, 0);
      lastTone = tone;
      lastRgb = rgb;
    }
    writeCanvasPixel(
      c,
      ctx.owner,
      sample.pat.material,
      sample.usedPattern,
      x,
      y,
      rgb,
      cellAlpha,
      base,
      tone,
    );
  }
};

const commitShadedCell = (ctx: PaintSdfCtx, sample: CellSample, x: number, y: number) => {
  let shadeRgb: RgbTriple | null = null;
  let grainRgb: RgbTriple | null = null;
  const shareRgb = sample.grainTone === sample.baseTone && sample.specEnergy === 0;
  for (let i = 0; i < ctx.canvases.length; i += 1) {
    const cellAlpha = ctx.alphas[i]!;
    if (cellAlpha <= 0) continue;
    const c = ctx.canvases[i]!;
    let rgb: RgbTriple;
    if (c.silhouetteRgb) rgb = c.silhouetteRgb;
    else if (c.shadeOnly || shareRgb) {
      shadeRgb ??= resolvePixelRgb(
        sample.baseLut,
        sample.patLut,
        sample.baseTone,
        sample.pat.blend,
        0,
      );
      rgb = shadeRgb;
    } else {
      grainRgb ??= resolvePixelRgb(
        sample.baseLut,
        sample.patLut,
        sample.grainTone,
        sample.pat.blend,
        sample.specEnergy,
        sample.metallic,
      );
      rgb = grainRgb;
    }
    writeCanvasPixel(
      c,
      ctx.owner,
      sample.pat.material,
      sample.usedPattern,
      x,
      y,
      rgb,
      cellAlpha,
      sample.baseTone,
      c.shadeOnly ? sample.baseTone : sample.grainTone,
    );
  }
};

const collectCoveredCanvases = (ctx: PaintSdfCtx, idx: number, cov: number): number => {
  let flags = 0;
  const baseAlpha = cov * ctx.layerAlpha;
  for (let i = 0; i < ctx.canvases.length; i += 1) {
    const c = ctx.canvases[i]!;
    const a = baseAlpha * (ctx.clip === 'occupied' ? c.rgba[idx * 4 + 3]! / 255 : 1);
    ctx.alphas[i] = a <= 1e-3 ? 0 : a;
    if (a <= 1e-3) continue;
    flags |= COVERED_BIT;
    if (c.silhouetteRgb === null || c.evidence !== null || c.baseTones !== null) flags |= SHADE_BIT;
    if (c.silhouetteRgb === null && !c.shadeOnly) flags |= GRAIN_BIT;
  }
  return flags;
};

const evaluateCellSample = (
  ctx: PaintSdfCtx,
  x: number,
  y: number,
  idx: number,
  flags: number,
): CellSample | null => {
  const { region } = ctx;
  const pat = ctx.pattern
    ? evaluatePattern(ctx.pattern, x, y, ctx.materialId, x - ctx.bx0, y - ctx.by0, ctx.bw, ctx.bh)
    : { active: true, material: ctx.materialId, toneDelta: 0 };
  if (ctx.overlayOnly && !pat.active) return null;
  const baseLut = ctx.ramps.get(ctx.materialId)!;
  const patLut = ctx.ramps.get(pat.material) ?? baseLut;
  const shaded =
    !ctx.overlayOnly && (flags & SHADE_BIT) !== 0
      ? evaluateMaterialShade({
          shade: ctx.shade,
          x,
          y,
          sdfDist: region.sdf[idx]!,
          gradX: region.gradX[idx]!,
          gradY: region.gradY[idx]!,
          halfThickness: ctx.halfThickness,
          spinePerp: region.spinePerp ? region.spinePerp[idx]! : 0,
          hasSpine: region.spineValid?.[idx] === 1,
          preparedLight: ctx.preparedLight,
        })
      : { tone: 2, specEnergy: 0, metallic: 0 };
  const baseTone = ctx.overlayOnly ? 2 : Math.max(0, Math.min(4, shaded.tone + pat.toneDelta));
  const needsGrain =
    (flags & GRAIN_BIT) !== 0 &&
    !pat.isMortar &&
    ctx.grain.mode !== 'none' &&
    ctx.grain.amount !== 0;
  const rawGrainDelta = needsGrain ? grainDelta(ctx.grain, x, y) : 0;
  return {
    pat,
    baseLut,
    patLut,
    baseTone,
    specEnergy: shaded.specEnergy,
    metallic: shaded.metallic,
    rawGrainDelta,
    grainTone: ctx.overlayOnly ? baseTone : finalTone(baseTone, rawGrainDelta),
    usedPattern: pat.active && ctx.pattern !== undefined && ctx.pattern.spec.kind !== 'solid',
  };
};

const paintSdfCell = (ctx: PaintSdfCtx, x: number, y: number): void => {
  const idx = y * ctx.width + x;
  const cov = ctx.region.coverage[idx]!;
  if (cov <= 1e-3) return;
  const flags = collectCoveredCanvases(ctx, idx, cov);
  if ((flags & COVERED_BIT) === 0) return;
  const sample = evaluateCellSample(ctx, x, y, idx, flags);
  if (!sample) return;
  if (ctx.overlayOnly) commitOverlayCell(ctx, sample, x, y, idx);
  else commitShadedCell(ctx, sample, x, y);
};

const paintSdfRegion = (
  canvases: readonly StageCanvas[],
  region: RasterizedSdf,
  materialId: string,
  shade: SpriteShade,
  grain: SpriteGrain,
  pattern: PreparedPattern | undefined,
  owner: SpritePixelEvidence,
  overlayOnly = false,
  layerAlpha = 1,
  clip?: SpriteClip['clip'],
  partSpace?: PartShadeSpace,
): void => {
  const first = canvases[0]!;
  const [bx0, by0, bx1, by1] = region.bounds;
  const preparedLight = overlayOnly ? null : prepareShadeLight(shade, partSpace);
  const ctx: PaintSdfCtx = {
    canvases,
    width: first.width,
    ramps: first.ramps,
    region,
    materialId,
    shade,
    preparedLight,
    grain,
    pattern,
    owner,
    overlayOnly,
    layerAlpha,
    clip,
    bx0,
    by0,
    bw: Math.max(1, bx1 - bx0),
    bh: Math.max(1, by1 - by0),
    halfThickness: preparedLight
      ? regionHalfThickness(region.sdf, region.width, region.height, region.bounds)
      : 4,
    alphas: new Float64Array(canvases.length),
  };
  for (let y = by0; y < by1; y += 1) {
    for (let x = bx0; x < bx1; x += 1) paintSdfCell(ctx, x, y);
  }
};

const overlapsPaint = (region: RasterizedSdf, receiver: Float32Array): boolean => {
  const {
    width,
    sdf,
    bounds: [left, top, right, bottom],
  } = region;
  for (let y = top; y < bottom; y += 1) {
    for (let i = y * width + left; i < y * width + right; i += 1) {
      if (sdf[i]! < 0 && receiver[4 * i + 3]! > 0) return true;
    }
  }
  return false;
};

const darkenLinear = (canvases: readonly StageCanvas[], o: number, vis: number): void => {
  for (const { rgba } of canvases) {
    for (let c = 0; c < 3; c += 1) {
      rgba[o + c] =
        linearChannelToSrgb(srgbChannelToLinear(clamp01(rgba[o + c]! / 255)) * vis) * 255;
    }
  }
};

const shadeContact = (
  canvases: readonly StageCanvas[],
  region: RasterizedSdf,
  alpha: number,
  [lx, ly]: Point,
): void => {
  const {
    width,
    height,
    sdf,
    bounds: [left, top, right, bottom],
  } = region;
  const receiver = canvases[0]!.rgba;
  if (!overlapsPaint(region, receiver)) return;
  const stepLen = Math.hypot(lx, ly);
  const shaded = canvases.filter((c) => c.stage !== 'silhouette');
  for (let y = Math.max(0, top - 3); y < Math.min(height, bottom + 3); y += 1) {
    for (let x = Math.max(0, left - 3); x < Math.min(width, right + 3); x += 1) {
      const i = y * width + x;
      const d = sdf[i]!;
      const recA = receiver[i * 4 + 3]! / 255;
      const [ux, uy] = [x + lx, y + ly];
      if (d < 0 || d >= 3 || recA <= 0 || ux < 0 || uy < 0 || ux >= width || uy >= height) continue;
      const align = clamp01((d - sdf[uy * width + ux]!) / stepLen);
      if (align > 1e-3) {
        darkenLinear(shaded, i * 4, 1 - 0.36 * alpha * recA * align * Math.pow(1 - d / 3, 1.5));
      }
    }
  }
};

const eraseCanvasCell = (c: StageCanvas, i: number, cov: number): void => {
  if (cov <= 1e-3) return;
  const o = i * 4;
  if (cov >= 1) {
    c.rgba[o] = c.rgba[o + 1] = c.rgba[o + 2] = c.rgba[o + 3] = 0;
    if (c.telemetry) c.telemetry.cells[i] = undefined;
    if (c.evidence) c.evidence[i] = null;
    else if (c.baseTones) c.baseTones[i] = -2;
  } else {
    c.rgba[o + 3] *= 1 - cov;
  }
};

const applyEraseLayer = (
  geo: GeometryState,
  canvases: readonly StageCanvas[],
  layer: Extract<SpriteLayer, { readonly op: 'erase' }>,
  clipField: Float32Array | null,
): void => {
  const bounds = shapeBounds(layer.shape, geo.width, geo.height, layer.mirror);
  const region = rasterizeSdfLayer(
    geo,
    (px, py) => evalShapeSdf(layer.shape, px, py, geo.width, geo.height, layer.mirror),
    bounds,
    clipField,
    layer.inset ?? 0,
    0,
    false,
    false,
    false,
  );
  const [x0, y0, x1, y1] = region.bounds;
  for (const c of canvases) {
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        eraseCanvasCell(c, y * c.width + x, region.coverage[y * c.width + x]!);
      }
    }
  }
};

const rasterizeShapeOrPart = (
  geo: GeometryState,
  layer: Extract<SpriteLayer, { readonly op: 'shape' | 'part' }>,
  clipField: Float32Array | null,
  retainSdf: boolean,
): RasterizedSdf => {
  const needsGrad = shadeNeedsSdfGradient(layer.shade);
  const fullSdfDomain = retainSdf && geo.fullSdfClipTargets.has(layer.id);
  const feather = layer.feather ?? 0;
  if (layer.op === 'shape') {
    return rasterizeSdfLayer(
      geo,
      (px, py) => evalShapeSdf(layer.shape, px, py, geo.width, geo.height, layer.mirror),
      shapeBounds(layer.shape, geo.width, geo.height, layer.mirror, feather),
      clipField,
      layer.inset ?? 0,
      feather,
      layer.shape.kind === 'blade',
      needsGrad,
      retainSdf,
      fullSdfDomain,
    );
  }
  const mask = geo.masks.get(layer.mask)!;
  const scale = layer.scale ?? 1;
  const [left, top, right, bottom] = maskCanvasBounds(mask, layer.at[0], layer.at[1], scale);
  const pad = SDF_EDGE_BAND + feather;
  return rasterizeSdfLayer(
    geo,
    prepareMaskSdf(mask, layer.at[0], layer.at[1], scale, layer.mirror),
    [left - pad, top - pad, right + pad, bottom + pad],
    clipField,
    layer.inset ?? 0,
    feather,
    mask.shapes.some(({ mode, shape }) => mode === 'add' && shape.kind === 'blade'),
    needsGrad,
    retainSdf,
    fullSdfDomain,
    scale,
  );
};

const applyFillOrPatternLayer = (
  geo: GeometryState,
  canvases: readonly StageCanvas[],
  layer: Extract<SpriteLayer, { readonly op: 'fill' | 'pattern' }>,
  clipField: Float32Array | null,
  retainSdf: boolean,
  owner: SpritePixelEvidence,
  pattern: PreparedPattern | undefined,
): void => {
  const isPattern = layer.op === 'pattern';
  const region = rasterizeFullCanvasSdf(
    geo,
    clipField,
    isPattern ? (layer.inset ?? 0) : 0,
    !isPattern && retainSdf,
  );
  if (!isPattern && retainSdf) geo.layerSdfs.set(layer.id, region.sdf);
  paintSdfRegion(
    canvases,
    region,
    layer.material,
    FLAT_SHADE,
    isPattern ? DISABLED_GRAIN : layer.grain,
    pattern,
    owner,
    isPattern,
    layer.alpha ?? 1,
    isPattern ? layer.clip : undefined,
  );
};

const applyShapeOrPartLayer = (
  geo: GeometryState,
  canvases: readonly StageCanvas[],
  layer: Extract<SpriteLayer, { readonly op: 'shape' | 'part' }>,
  idx: number,
  clipField: Float32Array | null,
  retainSdf: boolean,
  owner: SpritePixelEvidence,
  pattern: PreparedPattern | undefined,
): void => {
  const region = rasterizeShapeOrPart(geo, layer, clipField, retainSdf);
  if (idx > 0) {
    shadeContact(
      canvases,
      region,
      layer.alpha ?? 1,
      'light' in layer.shade ? LIGHTS[layer.shade.light] : geo.defaultLight,
    );
  }
  if (retainSdf) geo.layerSdfs.set(layer.id, region.sdf);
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
    layer.clip,
    layer.op === 'part' ? { at: layer.at, scale: layer.scale ?? 1 } : undefined,
  );
};

const applyPaintLayer = (
  geo: GeometryState,
  canvases: readonly StageCanvas[],
  layer: Exclude<SpriteLayer, { readonly op: 'outline' | 'erase' }>,
  idx: number,
  clipField: Float32Array | null,
  owner: SpritePixelEvidence,
): void => {
  const pattern = layer.pattern
    ? preparePattern(layer.pattern, geo.width, geo.height, geo.wrap)
    : undefined;
  const retainSdf = (geo.lastClipConsumer.get(layer.id) ?? -1) > idx;
  if (layer.op === 'fill' || layer.op === 'pattern') {
    applyFillOrPatternLayer(geo, canvases, layer, clipField, retainSdf, owner, pattern);
  } else {
    applyShapeOrPartLayer(geo, canvases, layer, idx, clipField, retainSdf, owner, pattern);
  }
};

const applyLayer = (
  geo: GeometryState,
  canvases: readonly StageCanvas[],
  layer: SpriteLayer,
  idx: number,
): void => {
  const owner: SpritePixelEvidence = {
    layer: layer.id,
    op: layer.op,
    pointer: `/item/layers/${idx}`,
    material: null,
    baseTone: null,
    grainDelta: 0,
    protected: false,
    patch: null,
  };
  if (layer.op === 'outline') {
    for (const canvas of canvases)
      applySmoothOutline(canvas, layer, canvas.evidence ? owner : null);
    return;
  }
  const clipTo = layer.op === 'fill' ? undefined : layer.clip_to;
  const clipField = clipTo ? (geo.layerSdfs.get(clipTo) ?? null) : null;
  if (layer.op === 'erase') applyEraseLayer(geo, canvases, layer, clipField);
  else applyPaintLayer(geo, canvases, layer, idx, clipField, owner);
  if (clipTo && geo.lastClipConsumer.get(clipTo) === idx) geo.layerSdfs.delete(clipTo);
};

const buildClipPlan = (layers: readonly SpriteLayer[]) => {
  const lastClipConsumer = new Map<string, number>();
  const domainExpand = new Map<string, number>();
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    const layer = layers[i]!;
    if (layer.op === 'fill' || layer.op === 'outline' || !layer.clip_to) continue;
    if (!lastClipConsumer.has(layer.clip_to)) lastClipConsumer.set(layer.clip_to, i);
    const needed = (domainExpand.get(layer.id) ?? 0) - (layer.inset ?? 0);
    if (needed > (domainExpand.get(layer.clip_to) ?? 0)) domainExpand.set(layer.clip_to, needed);
  }
  return { lastClipConsumer, fullSdfClipTargets: new Set(domainExpand.keys()) };
};

const finishTelemetry = (
  telemetry: TelemetryDraft,
  doc: SpriteDocument,
  rgba: Uint8Array,
  evidence: (SpritePixelEvidence | null)[],
): SpriteAuthoringTelemetry => {
  const [width, height] = doc.item.canvas;
  const materials = new Set<string>();
  let opaquePixels = 0;
  let authoredPatternPixels = 0;
  for (let i = 0; i < width * height; i += 1) {
    if (!isVisibleSpriteAlphaByte(rgba[i * 4 + 3]!)) {
      evidence[i] = null;
      continue;
    }
    opaquePixels += 1;
    const cell = telemetry.cells[i];
    if (cell) materials.add(cell.material);
    if (cell?.usedPattern) authoredPatternPixels += 1;
    const entry = evidence[i];
    if (entry && !Object.isFrozen(entry)) Object.freeze(entry);
  }
  return Object.freeze({
    width,
    height,
    profile: doc.item.profile,
    opaquePixels,
    layerCount: doc.item.layers.length,
    authoredPatternPixels,
    outlinePixels: telemetry.outlinePixels,
    materialCount: materials.size,
    hasRimHighlight: telemetry.hasRimHighlight,
    clipLayerCount: telemetry.clipLayerCount,
    clipOverflowCount: telemetry.clipOverflowCount,
  });
};

export const paintSpriteStages = (doc: SpriteDocument, ramps: ReadonlyMap<string, RampLut>) => {
  const [width, height] = doc.item.canvas;
  const total = width * height;
  const trackBaseTones = doc.item.layers.some((layer) => layer.op === 'pattern');
  const { lastClipConsumer, fullSdfClipTargets } = buildClipPlan(doc.item.layers);
  const telemetry = createTelemetryDraft();
  const makeCanvas = (stage: Stage, full: boolean): StageCanvas => ({
    width,
    height,
    stage,
    shadeOnly: stage === 'shade',
    silhouetteRgb: stage === 'silhouette' ? SILHOUETTE_RGB : null,
    ramps,
    rgba: new Float32Array(total * 4),
    evidence: full ? Array(total).fill(null) : null,
    baseTones: !full && trackBaseTones ? new Float64Array(total).fill(-2) : null,
    telemetry: full ? telemetry : null,
  });
  const finalCanvas = makeCanvas('final', true);
  const silhouetteCanvas = makeCanvas('silhouette', false);
  const shadeCanvas = makeCanvas('shade', false);
  const grainCanvas = makeCanvas('grain', false);
  const canvases: readonly StageCanvas[] = [
    finalCanvas,
    silhouetteCanvas,
    shadeCanvas,
    grainCanvas,
  ];
  const firstLit = doc.item.layers.find(
    (l): l is Extract<SpriteLayer, { readonly op: 'shape' | 'part' }> =>
      (l.op === 'shape' || l.op === 'part') && 'light' in l.shade,
  );
  const geo: GeometryState = {
    width,
    height,
    wrap: doc.item.profile === 'tile',
    masks: new Map(doc.masks.map((m) => [m.id, m])),
    layerSdfs: new Map(),
    lastClipConsumer,
    fullSdfClipTargets,
    scratch: {
      sdf: new Float32Array(total).fill(1e4),
      coverage: new Float32Array(total),
      gradX: new Float32Array(total),
      gradY: new Float32Array(total),
      spineValid: null,
      spineT: null,
      spinePerp: null,
      sdfDirty: EMPTY_BOUNDS,
      coverageDirty: EMPTY_BOUNDS,
      gradDirty: EMPTY_BOUNDS,
      spineDirty: EMPTY_BOUNDS,
    },
    telemetry,
    defaultLight:
      firstLit && 'light' in firstLit.shade ? LIGHTS[firstLit.shade.light] : LIGHTS.top_left,
  };
  doc.item.layers.forEach((layer, idx) => applyLayer(geo, canvases, layer, idx));
  const raster = floatRgbaToCanonicalRaster(finalCanvas.rgba, width, height);
  const rgba = canonicalRgbaBackingBuffer(raster.rgba) ?? raster.rgba.copy();
  const finalTelemetry = finishTelemetry(telemetry, doc, rgba, finalCanvas.evidence!);
  return {
    final: {
      raster,
      evidence: Object.freeze(finalCanvas.evidence!),
      telemetry: finalTelemetry,
    },
    stages: Object.freeze({
      silhouette: floatRgbaToCanonicalRaster(silhouetteCanvas.rgba, width, height),
      shade: floatRgbaToCanonicalRaster(shadeCanvas.rgba, width, height),
      grain: floatRgbaToCanonicalRaster(grainCanvas.rgba, width, height),
    }),
  };
};
