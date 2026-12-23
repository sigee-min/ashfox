import { clamp, clamp01 } from '@ashfox/internal-contracts';
import {
  DISABLED_GRAIN,
  LIGHTS,
  type Point,
  type SpriteDocument,
  type SpriteFinish,
  type SpriteLayer,
  type SpriteMask,
  type SpriteShade,
} from '../../project/sprite/contract';
import { linearChannelToSrgb } from '../../textures/colorSpace';
import { assertTextureDimensions } from '../../textures/limits';
import { evalShapeSdf, maskCanvasBounds, prepareMaskSdf } from '../../textures/shape/sdf';
import {
  canonicalRgbaBackingBuffer,
  sealCanonicalRgba,
  type CanonicalTextureRaster,
} from '../../textures/textureRecipe/raster';
import {
  clampBounds,
  forEachBounds,
  inBounds,
  mixLinearByte,
  toLinearByte,
  writeRgba,
  type Bounds,
} from '../rasterKernel';
import {
  beginClipLayer,
  createTelemetryDraft,
  SDF_EDGE_BAND,
  type SpriteAuthoringTelemetry,
  type SpritePixelEvidence,
  type TelemetryDraft,
} from './contract';
import {
  CONTACT_SHADOW_BAND,
  createSdfScratch,
  expandContactBounds,
  rasterizeFullCanvasSdf,
  rasterizeSdfLayer,
  regionHalfThickness,
  shapeBounds,
  type SdfRegionResult,
  type SdfScratchState,
} from './rasterDistance';
import {
  buildMaterialRamps,
  createPixelScratch,
  evaluateMaterialShadeInto,
  evaluatePatternInto,
  FLAT_SHADE,
  isUnlitFlatShade,
  preparePattern,
  prepareShade,
  resolveGrainField,
  resolvePixelRgbInto,
  setPatternOut,
  type PreparedPattern,
  type RampLut,
} from './rasterMaterial';
import {
  collectInnerRim,
  createOutlineColorCache,
  createOutlineScratch,
  darkOutlineRgb,
  outlineThickness,
  resolveSelOutRgb,
  sweepOutlineField,
  type OutlineLayer,
  type OutlineScratch,
} from './rasterOutline';

export { buildMaterialRamps };

type RgbTriple = readonly [number, number, number];
type Stage = 'silhouette' | 'shade' | 'grain' | 'final';

const SILHOUETTE_RGB: RgbTriple = [221, 213, 198];
const COVERED_BIT = 1;
const SHADE_BIT = 2;
const GRAIN_BIT = 4;

interface EvidenceBuffers {
  readonly owners: SpritePixelEvidence[];
  readonly ownerIdx: Int32Array;
  readonly matIdx: Int32Array;
  readonly baseTone: Float64Array;
  readonly grainDelta: Float64Array;
  readonly cellMatIdx: Int32Array;
  readonly cellUsedPattern: Uint8Array;
  readonly matNames: string[];
  readonly matIds: Map<string, number>;
}

const registerOwner = (ev: EvidenceBuffers | null, owner: SpritePixelEvidence | null): number => {
  if (!ev || !owner) return -1;
  const slot = ev.owners.length;
  ev.owners.push(owner);
  return slot;
};

const internMaterial = (ev: EvidenceBuffers, material: string): number => {
  let id = ev.matIds.get(material);
  if (id === undefined) {
    id = ev.matNames.length;
    ev.matNames.push(material);
    ev.matIds.set(material, id);
  }
  return id;
};

const setEvidenceCell = (
  ev: EvidenceBuffers,
  idx: number,
  matId: number,
  usedPattern: number,
  ownerSlot: number,
  baseTone: number,
  grainDelta: number,
  cellMat = matId,
): void => {
  ev.cellMatIdx[idx] = cellMat;
  ev.cellUsedPattern[idx] = usedPattern;
  ev.ownerIdx[idx] = ownerSlot;
  ev.matIdx[idx] = matId;
  ev.baseTone[idx] = baseTone;
  ev.grainDelta[idx] = grainDelta;
};

interface StageCanvas {
  readonly stage: Stage;
  readonly shadeOnly: boolean;
  readonly silhouetteRgb: RgbTriple | null;
  readonly rgba: Float32Array;
  readonly evidence: EvidenceBuffers | null;
  readonly baseTones: Float64Array | null;
  readonly telemetry: TelemetryDraft | null;
}

interface GeometryState {
  readonly width: number;
  readonly height: number;
  readonly wrap: boolean;
  readonly ramps: ReadonlyMap<string, RampLut>;
  readonly masks: ReadonlyMap<string, SpriteMask>;
  readonly finishes: ReadonlyMap<string, SpriteFinish>;
  readonly layerSdfs: Map<string, Float32Array>;
  readonly lastClipConsumer: ReadonlyMap<string, number>;
  readonly fullSdfClipTargets: ReadonlySet<string>;
  readonly scratch: SdfScratchState;
  readonly pixel: ReturnType<typeof createPixelScratch>;
  outlineScratch: OutlineScratch | null;
  readonly telemetry: TelemetryDraft;
  readonly defaultLight: Point;
}

// --- Canonical raster and Porter-Duff linear-RGB alpha blending ---

export const createCanonicalRaster = (
  width: number,
  height: number,
  rgba: Uint8Array,
): CanonicalTextureRaster => Object.freeze({ width, height, rgba: sealCanonicalRgba(rgba) });

export const isVisibleSpriteAlphaByte = (alpha: number): boolean => alpha > 0;

const blendPair = (
  buf: Float32Array,
  o: number,
  sr: number,
  sg: number,
  sb: number,
  sw: number,
  dw: number,
): void => {
  const outA = sw + dw;
  if (outA <= 1e-5) return;
  const invA = 1 / outA;
  writeRgba(
    buf,
    o,
    mixLinearByte(sr, sw, buf[o]!, dw, invA),
    mixLinearByte(sg, sw, buf[o + 1]!, dw, invA),
    mixLinearByte(sb, sw, buf[o + 2]!, dw, invA),
    outA * 255,
  );
};

export const blendPixelOver = (
  buf: Float32Array,
  idx: number,
  sr: number,
  sg: number,
  sb: number,
  sa01: number,
): void => {
  if (sa01 <= 0) return;
  const o = idx * 4;
  const da = (buf[o + 3]! / 255) * (1 - sa01);
  if (sa01 >= 0.999 || da <= 1e-6) writeRgba(buf, o, sr, sg, sb, Math.min(1, sa01) * 255);
  else blendPair(buf, o, sr, sg, sb, sa01, da);
};

const blendPixelUnder = (
  buf: Float32Array,
  idx: number,
  br: number,
  bg: number,
  bb: number,
  ba01: number,
): void => {
  if (ba01 <= 0) return;
  const o = idx * 4;
  const fa = buf[o + 3]! / 255;
  if (fa >= 0.999) return;
  if (fa <= 1e-6) writeRgba(buf, o, br, bg, bb, Math.min(1, ba01) * 255);
  else blendPair(buf, o, br, bg, bb, ba01 * (1 - fa), fa);
};

const floatRgbaToCanonicalRaster = (buf: Float32Array, w: number, h: number) => {
  assertTextureDimensions(w, h, 'Canonical texture');
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < rgba.length; i += 1) {
    const v = buf[i]!;
    rgba[i] = Math.round(v < 0 ? 0 : v > 255 ? 255 : v);
  }
  return createCanonicalRaster(w, h, rgba);
};

const bleedNeighbor = (
  filled: Uint8Array,
  rgba: Uint8Array,
  queue: Int32Array,
  tail: number,
  fromOff: number,
  to: number,
): number => {
  if (filled[to]) return tail;
  filled[to] = 1;
  rgba.copyWithin(to * 4, fromOff, fromOff + 3);
  queue[tail] = to;
  return tail + 1;
};

/** Dilate nearest visible RGB into fully transparent texels (alpha stays 0) deterministically. */
export const bleedTransparentRgb = (raster: CanonicalTextureRaster): CanonicalTextureRaster => {
  const { width, height } = raster;
  const total = width * height;
  if (total < 2) return raster;
  const backing = canonicalRgbaBackingBuffer(raster.rgba);
  const alphaAt = backing
    ? (i: number) => backing[i * 4 + 3]!
    : (i: number) => raster.rgba.at(i * 4 + 3)!;
  const first = alphaAt(0) !== 0;
  let mixed = false;
  for (let i = 1; i < total; i += 1) {
    if ((alphaAt(i) !== 0) !== first) {
      mixed = true;
      break;
    }
  }
  if (!mixed) return raster;
  const rgba = raster.rgba.copy();
  const filled = new Uint8Array(total);
  const queue = new Int32Array(total);
  let tail = 0;
  for (let i = 0; i < total; i += 1) {
    if (rgba[i * 4 + 3] !== 0) {
      filled[i] = 1;
      queue[tail++] = i;
    }
  }
  for (let head = 0; head < tail; head += 1) {
    const from = queue[head]!;
    const x = from % width;
    const y = (from - x) / width;
    const off = from * 4;
    if (x + 1 < width) tail = bleedNeighbor(filled, rgba, queue, tail, off, from + 1);
    if (x > 0) tail = bleedNeighbor(filled, rgba, queue, tail, off, from - 1);
    if (y + 1 < height) tail = bleedNeighbor(filled, rgba, queue, tail, off, from + width);
    if (y > 0) tail = bleedNeighbor(filled, rgba, queue, tail, off, from - width);
  }
  return createCanonicalRaster(width, height, rgba);
};

// --- Stage canvas compositing, outlines, contact shadows and telemetry ---

const applyInnerRimCanvas = (
  canvas: StageCanvas,
  w: number,
  h: number,
  cache: ReturnType<typeof createOutlineColorCache>,
  ownerSlot: number,
  rimBuf: number[],
): void => {
  const { rgba, evidence: ev, telemetry } = canvas;
  collectInnerRim(rgba, w, h, cache, rimBuf);
  for (let k = 0; k < rimBuf.length; k += 5) {
    const idx = rimBuf[k]!;
    if (telemetry) telemetry.hasRimHighlight = true;
    if (ev) {
      ev.cellMatIdx[idx] = -2;
      ev.cellUsedPattern[idx] = 0;
    }
    blendPixelOver(rgba, idx, rimBuf[k + 1]!, rimBuf[k + 2]!, rimBuf[k + 3]!, rimBuf[k + 4]!);
    if (ev && ownerSlot >= 0) {
      ev.ownerIdx[idx] = ownerSlot;
      ev.matIdx[idx] = -1;
      ev.grainDelta[idx] = 0;
    }
  }
};

const pickOutlineRgb = (
  canvas: StageCanvas,
  layer: OutlineLayer,
  darkRgb: RgbTriple,
  cache: ReturnType<typeof createOutlineColorCache>,
  srcIdx: number,
  w: number,
  x: number,
  y: number,
): RgbTriple => {
  if (canvas.silhouetteRgb) return canvas.silhouetteRgb;
  if (layer.mode === 'dark') return darkRgb;
  const { rgba } = canvas;
  const so = srcIdx * 4;
  const sx = srcIdx % w;
  return resolveSelOutRgb(
    cache,
    rgba[so]!,
    rgba[so + 1]!,
    rgba[so + 2]!,
    x < sx || y < (srcIdx - sx) / w,
  );
};

const applyOutlineCanvas = (
  canvas: StageCanvas,
  w: number,
  h: number,
  layer: OutlineLayer,
  owner: SpritePixelEvidence | null,
  scratch: OutlineScratch,
): void => {
  const { rgba, evidence: ev, telemetry, baseTones } = canvas;
  sweepOutlineField(rgba, w, h, scratch);
  const cache = createOutlineColorCache(layer.strength);
  const thickness = outlineThickness(layer, w);
  const darkRgb = darkOutlineRgb(layer.strength);
  const ownerSlot = registerOwner(ev, owner);
  const { dist, nearest, rimBuf } = scratch;
  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    for (let x = 0; x < w; x += 1) {
      const i = row + x;
      const d = dist[i]!;
      const srcIdx = nearest[i]!;
      if (d <= 0 || d > thickness + 0.85 || srcIdx < 0) continue;
      const cov = clamp01(thickness + 0.35 - (d - (rgba[i * 4 + 3]! / 255) * 0.45));
      if (cov <= 0.01) continue;
      if (telemetry) telemetry.outlinePixels += 1;
      const rgb = pickOutlineRgb(canvas, layer, darkRgb, cache, srcIdx, w, x, y);
      blendPixelUnder(rgba, i, rgb[0], rgb[1], rgb[2], cov);
      if (ev) {
        if (ev.cellMatIdx[i] === -1) ev.cellMatIdx[i] = -2;
        if (ownerSlot >= 0 && ev.ownerIdx[i] === -1)
          setEvidenceCell(ev, i, -1, ev.cellUsedPattern[i]!, ownerSlot, NaN, 0, ev.cellMatIdx[i]!);
      } else if (baseTones && baseTones[i] === -2) baseTones[i] = -1;
    }
  }
  if (layer.inner_rim && canvas.stage === 'final')
    applyInnerRimCanvas(canvas, w, h, cache, ownerSlot, rimBuf);
};

const priorBaseTone = (c: StageCanvas, idx: number): number | null => {
  if (c.evidence) {
    const bt = c.evidence.baseTone[idx]!;
    return c.evidence.ownerIdx[idx]! >= 0 && !Number.isNaN(bt) ? bt : null;
  }
  return c.baseTones && c.baseTones[idx]! >= 0 ? c.baseTones[idx]! : null;
};

interface LayerPaint {
  readonly canvases: readonly StageCanvas[];
  readonly pixel: GeometryState['pixel'];
  readonly scratch: SdfScratchState;
  readonly sdf: Float32Array;
  readonly hasSpine: boolean;
  readonly preparedShade: ReturnType<typeof prepareShade>;
  readonly pattern: PreparedPattern | undefined;
  readonly hasNonSolid: boolean;
  readonly isCrack: boolean;
  readonly baseLut: RampLut;
  readonly altLut: RampLut;
  readonly baseMatId: number;
  readonly altMatId: number;
  readonly ownerSlot: number;
  readonly grainField: ReturnType<typeof resolveGrainField>;
  readonly grainAmount: number;
  readonly overlayOnly: boolean;
  readonly bx0: number;
  readonly by0: number;
  readonly bw: number;
  readonly bh: number;
  shadeTone: number;
  sr: number;
  sg: number;
  sb: number;
  grainTone: number;
  gr: number;
  gg: number;
  gb: number;
}

const writeStageCell = (
  lp: LayerPaint,
  c: StageCanvas,
  idx: number,
  cellAlpha: number,
  base: number,
  tone: number,
  shareRgb: boolean,
): void => {
  const { pixel, baseLut, ownerSlot, overlayOnly } = lp;
  const patLut = pixel.patIsAlt ? lp.altLut : baseLut;
  const sil = c.silhouetteRgb;
  let r: number;
  let g: number;
  let b: number;
  if (sil) {
    r = sil[0];
    g = sil[1];
    b = sil[2];
  } else if (overlayOnly || c.shadeOnly || shareRgb) {
    const key = overlayOnly ? tone : base;
    if (lp.shadeTone !== key) {
      resolvePixelRgbInto(pixel, baseLut, patLut, key, pixel.patBlend, 0);
      lp.shadeTone = key;
      lp.sr = pixel.r;
      lp.sg = pixel.g;
      lp.sb = pixel.b;
    }
    r = lp.sr;
    g = lp.sg;
    b = lp.sb;
  } else {
    if (lp.grainTone !== tone) {
      resolvePixelRgbInto(
        pixel,
        baseLut,
        patLut,
        tone,
        pixel.patBlend,
        pixel.specEnergy,
        pixel.metallic,
      );
      lp.grainTone = tone;
      lp.gr = pixel.r;
      lp.gg = pixel.g;
      lp.gb = pixel.b;
    }
    r = lp.gr;
    g = lp.gg;
    b = lp.gb;
  }
  const isSil = sil !== null;
  blendPixelOver(c.rgba, idx, r, g, b, isSil && cellAlpha >= 0.5 ? 1 : cellAlpha);
  const hasOwner = c.evidence
    ? c.evidence.cellMatIdx[idx] !== -1
    : c.baseTones !== null && c.baseTones[idx] !== -2;
  if (!isSil && cellAlpha < 0.25 && hasOwner) return;
  if (c.evidence) {
    const matId = pixel.patIsAlt ? lp.altMatId : lp.baseMatId;
    setEvidenceCell(
      c.evidence,
      idx,
      matId,
      pixel.patActive && lp.hasNonSolid ? 1 : 0,
      ownerSlot,
      base,
      tone - base,
    );
  }
  if (c.baseTones) c.baseTones[idx] = base;
};

const commitCell = (lp: LayerPaint, idx: number, rawGrainDelta: number): void => {
  const { canvases, pixel, overlayOnly, isCrack } = lp;
  const shadedBase = overlayOnly ? 2 : pixel.shadeTone;
  const shadedGrain = overlayOnly ? 0 : clamp(shadedBase + rawGrainDelta, 0, 4);
  const shareRgb = !overlayOnly && shadedGrain === shadedBase && pixel.specEnergy === 0;
  lp.shadeTone = -1;
  lp.grainTone = -1;
  for (let i = 0; i < canvases.length; i += 1) {
    const cellAlpha = pixel.alphas[i]!;
    if (cellAlpha <= 0) continue;
    const c = canvases[i]!;
    let base = shadedBase;
    let tone = c.shadeOnly ? base : shadedGrain;
    if (overlayOnly) {
      const prev = priorBaseTone(c, idx);
      if (prev === 0 && !isCrack) continue;
      base = clamp((prev ?? 2) + pixel.patToneDelta, 0, 4);
      tone = c.shadeOnly ? base : clamp(base + rawGrainDelta, 0, 4);
    }
    writeStageCell(lp, c, idx, cellAlpha, base, tone, shareRgb);
  }
};

const collectCoverage = (
  canvases: readonly StageCanvas[],
  alphas: Float64Array,
  idx: number,
  baseAlpha: number,
  clipOccupied: boolean,
): number => {
  let flags = 0;
  for (let i = 0; i < canvases.length; i += 1) {
    const c = canvases[i]!;
    const a = baseAlpha * (clipOccupied ? c.rgba[idx * 4 + 3]! / 255 : 1);
    alphas[i] = a <= 1e-3 ? 0 : a;
    if (a <= 1e-3) continue;
    flags |= COVERED_BIT;
    if (c.silhouetteRgb === null || c.evidence !== null || c.baseTones !== null) flags |= SHADE_BIT;
    if (c.silhouetteRgb === null && !c.shadeOnly) flags |= GRAIN_BIT;
  }
  return flags;
};

const evalCellSample = (
  lp: LayerPaint,
  flags: number,
  x: number,
  y: number,
  idx: number,
): number | null => {
  const { pixel, scratch, sdf, preparedShade, pattern, grainField, overlayOnly } = lp;
  if (pattern) evaluatePatternInto(pixel, pattern, x, y, x - lp.bx0, y - lp.by0, lp.bw, lp.bh);
  else setPatternOut(pixel, true, false, 0);
  if (overlayOnly && !pixel.patActive) return null;
  if (!overlayOnly) {
    if ((flags & SHADE_BIT) !== 0 && preparedShade !== null) {
      evaluateMaterialShadeInto(
        pixel,
        preparedShade,
        x,
        y,
        sdf[idx]!,
        scratch.gradX[idx]!,
        scratch.gradY[idx]!,
        lp.hasSpine && scratch.spinePerp ? scratch.spinePerp[idx]! : 0,
        lp.hasSpine && scratch.spineValid?.[idx] === 1,
      );
    } else {
      pixel.shadeTone = 2;
      pixel.specEnergy = 0;
      pixel.metallic = 0;
    }
    pixel.shadeTone = clamp(pixel.shadeTone + pixel.patToneDelta, 0, 4);
  }
  const wantGrain = (flags & GRAIN_BIT) !== 0 && !pixel.patIsMortar && grainField !== null;
  return wantGrain ? (grainField((x + 0.5) / 64, (y + 0.5) / 64) - 0.5) * lp.grainAmount * 0.28 : 0;
};

const finishOf = (geo: GeometryState, shade: SpriteShade): SpriteFinish | undefined =>
  shade.finish === undefined ? undefined : geo.finishes.get(shade.finish);

const paintSdfRegion = (
  geo: GeometryState,
  canvases: readonly StageCanvas[],
  region: SdfRegionResult,
  layer: Exclude<SpriteLayer, { readonly op: 'outline' | 'erase' }>,
  pattern: PreparedPattern | undefined,
  owner: SpritePixelEvidence,
): void => {
  const { width, height, scratch, pixel, ramps } = geo;
  const isFull = layer.op === 'fill' || layer.op === 'pattern';
  const overlayOnly = layer.op === 'pattern';
  const shade = isFull ? FLAT_SHADE : layer.shade;
  const grain = overlayOnly ? DISABLED_GRAIN : layer.grain;
  const partSpace = layer.op === 'part' ? { at: layer.at, scale: layer.scale ?? 1 } : undefined;
  const ev = canvases[0]!.evidence!;
  const [bx0, by0, bx1, by1] = region.bounds;
  const baseLut = ramps.get(layer.material)!;
  const baseMatId = internMaterial(ev, layer.material);
  const lp: LayerPaint = {
    canvases,
    pixel,
    scratch,
    sdf: region.sdf,
    hasSpine: region.hasSpine,
    preparedShade:
      overlayOnly || isUnlitFlatShade(shade)
        ? null
        : prepareShade(
            shade,
            finishOf(geo, shade),
            partSpace,
            regionHalfThickness(region.sdf, width, height, region.bounds),
          ),
    pattern,
    hasNonSolid: pattern !== undefined && pattern.spec.kind !== 'solid',
    isCrack: pattern?.spec.kind === 'crack',
    baseLut,
    altLut: pattern?.altLut ?? baseLut,
    baseMatId,
    altMatId:
      pattern?.altMaterial !== undefined ? internMaterial(ev, pattern.altMaterial) : baseMatId,
    ownerSlot: registerOwner(ev, owner),
    grainField: resolveGrainField(grain),
    grainAmount: grain.amount,
    overlayOnly,
    bx0,
    by0,
    bw: Math.max(1, bx1 - bx0),
    bh: Math.max(1, by1 - by0),
    shadeTone: -1,
    sr: 0,
    sg: 0,
    sb: 0,
    grainTone: -1,
    gr: 0,
    gg: 0,
    gb: 0,
  };
  const layerAlpha = layer.alpha ?? 1;
  const clipOccupied = layer.op !== 'fill' && layer.clip === 'occupied';
  const { coverage } = scratch;
  for (let y = by0; y < by1; y += 1) {
    const row = y * width;
    for (let x = bx0; x < bx1; x += 1) {
      const idx = row + x;
      const cov = coverage[idx]!;
      if (cov <= 1e-3) continue;
      const flags = collectCoverage(canvases, pixel.alphas, idx, cov * layerAlpha, clipOccupied);
      if ((flags & COVERED_BIT) === 0) continue;
      const rawGrain = evalCellSample(lp, flags, x, y, idx);
      if (rawGrain !== null) commitCell(lp, idx, rawGrain);
    }
  }
};

const shadeContact = (
  canvases: readonly StageCanvas[],
  width: number,
  height: number,
  region: SdfRegionResult,
  alpha: number,
  [lx, ly]: Point,
): void => {
  const {
    sdf,
    bounds: [left, top, right, bottom],
  } = region;
  const receiver = canvases[0]!.rgba;
  let overlaps = false;
  outer: for (let y = top; y < bottom; y += 1) {
    for (let i = y * width + left; i < y * width + right; i += 1) {
      if (sdf[i]! < 0 && receiver[4 * i + 3]! > 0) {
        overlaps = true;
        break outer;
      }
    }
  }
  if (!overlaps) return;
  const stepLen = Math.hypot(lx, ly);
  const [wx0, wy0, wx1, wy1] = clampBounds(
    left - CONTACT_SHADOW_BAND,
    top - CONTACT_SHADOW_BAND,
    right + CONTACT_SHADOW_BAND,
    bottom + CONTACT_SHADOW_BAND,
    width,
    height,
  );
  for (let y = wy0; y < wy1; y += 1) {
    const row = y * width;
    for (let x = wx0; x < wx1; x += 1) {
      const i = row + x;
      const d = sdf[i]!;
      const recA = receiver[i * 4 + 3]! / 255;
      const ux = x + lx;
      const uy = y + ly;
      if (d < 0 || d >= CONTACT_SHADOW_BAND || recA <= 0 || !inBounds(ux, uy, width, height)) {
        continue;
      }
      const align = clamp01((d - sdf[uy * width + ux]!) / stepLen);
      if (align <= 1e-3) continue;
      const vis = 1 - 0.36 * alpha * recA * align * Math.pow(1 - d / CONTACT_SHADOW_BAND, 1.5);
      const o = i * 4;
      for (let k = 0; k < canvases.length; k += 1) {
        const c = canvases[k]!;
        if (c.stage === 'silhouette') continue;
        const rgba = c.rgba;
        rgba[o] = linearChannelToSrgb(toLinearByte(rgba[o]!) * vis) * 255;
        rgba[o + 1] = linearChannelToSrgb(toLinearByte(rgba[o + 1]!) * vis) * 255;
        rgba[o + 2] = linearChannelToSrgb(toLinearByte(rgba[o + 2]!) * vis) * 255;
      }
    }
  }
};

const rasterizeShapeOrPart = (
  geo: GeometryState,
  layer: Extract<SpriteLayer, { readonly op: 'shape' | 'part' }>,
  clipField: Float32Array | null,
  retainSdf: boolean,
  contactLight: Point | null,
): SdfRegionResult => {
  const feather = layer.feather ?? 0;
  const isShape = layer.op === 'shape';
  const mask = isShape ? null : geo.masks.get(layer.mask)!;
  const scale = isShape ? 1 : (layer.scale ?? 1);
  let bounds: Bounds;
  if (isShape) {
    bounds = shapeBounds(layer.shape, geo.width, geo.height, layer.mirror, feather);
  } else {
    const pad = SDF_EDGE_BAND + feather;
    const raw = maskCanvasBounds(mask!, layer.at[0], layer.at[1], scale);
    bounds = contactLight
      ? expandContactBounds(raw, contactLight, pad)
      : [raw[0] - pad, raw[1] - pad, raw[2] + pad, raw[3] + pad];
  }
  return rasterizeSdfLayer(
    geo.scratch,
    geo.width,
    geo.height,
    isShape
      ? (px, py) => evalShapeSdf(layer.shape, px, py, geo.width, geo.height, layer.mirror)
      : prepareMaskSdf(mask!, layer.at[0], layer.at[1], scale, layer.mirror),
    bounds,
    {
      clipField,
      inset: layer.inset,
      feather,
      trackSpine: finishOf(geo, layer.shade)?.spine !== undefined,
      needsGradient: !isUnlitFlatShade(layer.shade),
      retainSdf,
      fullSdfDomain: retainSdf && geo.fullSdfClipTargets.has(layer.id),
      gradientScale: scale,
      onClipCell: beginClipLayer(geo.telemetry, clipField, layer.inset ?? 0),
    },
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
  const { ramps } = geo;
  const pattern = layer.pattern
    ? preparePattern(
        layer.pattern,
        geo.width,
        geo.height,
        geo.wrap,
        ramps,
        ramps.get(layer.material)!,
      )
    : undefined;
  const retainSdf = (geo.lastClipConsumer.get(layer.id) ?? -1) > idx;
  const isFull = layer.op === 'fill' || layer.op === 'pattern';
  const isPattern = layer.op === 'pattern';
  const inset = isPattern ? (layer.inset ?? 0) : 0;
  const contactLight =
    !isFull && idx > 0
      ? 'light' in layer.shade
        ? LIGHTS[layer.shade.light]
        : geo.defaultLight
      : null;
  const region = isFull
    ? rasterizeFullCanvasSdf(
        geo.scratch,
        geo.width,
        geo.height,
        clipField,
        inset,
        !isPattern && retainSdf,
        beginClipLayer(geo.telemetry, clipField, inset),
      )
    : rasterizeShapeOrPart(geo, layer, clipField, retainSdf, contactLight);
  if (contactLight) {
    shadeContact(canvases, geo.width, geo.height, region, layer.alpha ?? 1, contactLight);
  }
  if (!isPattern && retainSdf) geo.layerSdfs.set(layer.id, region.sdf);
  paintSdfRegion(geo, canvases, region, layer, pattern, owner);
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
    const scratch = (geo.outlineScratch ??= createOutlineScratch(geo.width * geo.height));
    for (const canvas of canvases)
      applyOutlineCanvas(
        canvas,
        geo.width,
        geo.height,
        layer,
        canvas.evidence ? owner : null,
        scratch,
      );
    return;
  }
  const clipTo = layer.op === 'fill' ? undefined : layer.clip_to;
  const clipField = clipTo ? (geo.layerSdfs.get(clipTo) ?? null) : null;
  if (layer.op === 'erase') {
    const region = rasterizeSdfLayer(
      geo.scratch,
      geo.width,
      geo.height,
      (px, py) => evalShapeSdf(layer.shape, px, py, geo.width, geo.height, layer.mirror),
      shapeBounds(layer.shape, geo.width, geo.height, layer.mirror),
      {
        clipField,
        inset: layer.inset,
        onClipCell: beginClipLayer(geo.telemetry, clipField, layer.inset ?? 0),
      },
    );
    for (const c of canvases) {
      forEachBounds(region.bounds, geo.width, (_x, _y, i) => {
        const cov = geo.scratch.coverage[i]!;
        if (cov <= 1e-3) return;
        const o = i * 4;
        if (cov < 1) {
          c.rgba[o + 3] *= 1 - cov;
          return;
        }
        writeRgba(c.rgba, o, 0, 0, 0, 0);
        if (c.evidence) setEvidenceCell(c.evidence, i, -1, 0, -1, NaN, 0);
        else if (c.baseTones) c.baseTones[i] = -2;
      });
    }
  } else {
    applyPaintLayer(geo, canvases, layer, idx, clipField, owner);
  }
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
  ev: EvidenceBuffers,
): { evidence: (SpritePixelEvidence | null)[]; telemetry: SpriteAuthoringTelemetry } => {
  const [width, height] = doc.item.canvas;
  const total = width * height;
  const evidence: (SpritePixelEvidence | null)[] = Array(total).fill(null);
  const materials = new Set<string>();
  let opaquePixels = 0;
  let authoredPatternPixels = 0;
  for (let i = 0; i < total; i += 1) {
    if (!isVisibleSpriteAlphaByte(rgba[i * 4 + 3]!)) continue;
    opaquePixels += 1;
    const cellMat = ev.cellMatIdx[i]!;
    if (cellMat >= 0) {
      materials.add(ev.matNames[cellMat]!);
      if (ev.cellUsedPattern[i] === 1) authoredPatternPixels += 1;
    }
    const ownerSlot = ev.ownerIdx[i]!;
    if (ownerSlot >= 0) {
      const matId = ev.matIdx[i]!;
      const baseTone = ev.baseTone[i]!;
      evidence[i] = Object.freeze({
        ...ev.owners[ownerSlot]!,
        material: matId >= 0 ? ev.matNames[matId]! : null,
        baseTone: Number.isNaN(baseTone) ? null : baseTone,
        grainDelta: ev.grainDelta[i]!,
        protected: false,
      });
    }
  }
  return {
    evidence,
    telemetry: Object.freeze({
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
    }),
  };
};

export const paintSpriteStages = (doc: SpriteDocument, ramps: ReadonlyMap<string, RampLut>) => {
  const [width, height] = doc.item.canvas;
  const total = width * height;
  const trackBaseTones = doc.item.layers.some((layer) => layer.op === 'pattern');
  const { lastClipConsumer, fullSdfClipTargets } = buildClipPlan(doc.item.layers);
  const telemetry = createTelemetryDraft();
  const makeCanvas = (stage: Stage, full: boolean): StageCanvas => ({
    stage,
    shadeOnly: stage === 'shade',
    silhouetteRgb: stage === 'silhouette' ? SILHOUETTE_RGB : null,
    rgba: new Float32Array(total * 4),
    evidence: full
      ? {
          owners: [],
          ownerIdx: new Int32Array(total).fill(-1),
          matIdx: new Int32Array(total).fill(-1),
          baseTone: new Float64Array(total).fill(NaN),
          grainDelta: new Float64Array(total),
          cellMatIdx: new Int32Array(total).fill(-1),
          cellUsedPattern: new Uint8Array(total),
          matNames: [],
          matIds: new Map(),
        }
      : null,
    baseTones: !full && trackBaseTones ? new Float64Array(total).fill(-2) : null,
    telemetry: full ? telemetry : null,
  });
  const canvases: readonly StageCanvas[] = [
    makeCanvas('final', true),
    makeCanvas('silhouette', false),
    makeCanvas('shade', false),
    makeCanvas('grain', false),
  ];
  const firstLit = doc.item.layers.find(
    (l): l is Extract<SpriteLayer, { readonly op: 'shape' | 'part' }> =>
      (l.op === 'shape' || l.op === 'part') && 'light' in l.shade,
  );
  const geo: GeometryState = {
    width,
    height,
    wrap: doc.item.profile === 'tile',
    ramps,
    masks: new Map(doc.masks.map((m) => [m.id, m])),
    finishes: new Map(doc.finishes.map((finish) => [finish.id, finish])),
    layerSdfs: new Map(),
    lastClipConsumer,
    fullSdfClipTargets,
    scratch: createSdfScratch(total),
    pixel: createPixelScratch(canvases.length),
    outlineScratch: null,
    telemetry,
    defaultLight:
      firstLit && 'light' in firstLit.shade ? LIGHTS[firstLit.shade.light] : LIGHTS.top_left,
  };
  doc.item.layers.forEach((layer, idx) => applyLayer(geo, canvases, layer, idx));
  const raster = floatRgbaToCanonicalRaster(canvases[0]!.rgba, width, height);
  const rgba = canonicalRgbaBackingBuffer(raster.rgba) ?? raster.rgba.copy();
  const finished = finishTelemetry(telemetry, doc, rgba, canvases[0]!.evidence!);
  return {
    final: { raster, evidence: Object.freeze(finished.evidence), telemetry: finished.telemetry },
    stages: Object.freeze({
      silhouette: floatRgbaToCanonicalRaster(canvases[1]!.rgba, width, height),
      shade: floatRgbaToCanonicalRaster(canvases[2]!.rgba, width, height),
      grain: floatRgbaToCanonicalRaster(canvases[3]!.rgba, width, height),
    }),
  };
};
