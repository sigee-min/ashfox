import type {
  SpriteGrain,
  SpriteLayer,
  SpritePatternSpec,
  SpriteShade,
} from '../../project/sprite/contract';
import { blendPixelOver } from './alpha';
import type { SpritePixelEvidence } from './contract';
import { computeShadedPixel, type PixelPaintContext } from './pixel';
import type { RasterizedSdf } from './shapes';

/** Rendering pass executed by the sprite painter. */
export type Stage = 'silhouette' | 'shade' | 'grain' | 'final';

/** Flat silhouette RGB color used during the silhouette inspection stage. */
export const SILHOUETTE_RGB: readonly [number, number, number] = [221, 213, 198];

/** Mutable RGBA buffer and optional evidence/telemetry accumulated while painting one stage. */
export interface Canvas {
  readonly width: number;
  readonly height: number;
  readonly stage: Stage;
  readonly pixelCtx: PixelPaintContext;
  readonly rgba: Float32Array;
  readonly evidence: (SpritePixelEvidence | null)[] | null;
  readonly baseTones: Float64Array | null;
  readonly trackTelemetry: boolean;
  authoredPatternPixels: number;
  outlinePixels: number;
  hasRimHighlight: boolean;
  clipLayerCount: number;
  clipOverflowCount: number;
  readonly materialsUsed: Set<string> | null;
}

/** Clears one pixel in the Float32Array RGBA buffer and its provenance/base-tone slot. */
export const clearRgbaCell = (canvas: Canvas, x: number, y: number): void => {
  if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return;
  const idx = y * canvas.width + x;
  const o = idx * 4;
  canvas.rgba[o] = 0;
  canvas.rgba[o + 1] = 0;
  canvas.rgba[o + 2] = 0;
  canvas.rgba[o + 3] = 0;
  if (canvas.evidence) canvas.evidence[idx] = null;
  else if (canvas.baseTones) canvas.baseTones[idx] = -2;
};

const recordPixelProvenance = (
  canvas: Canvas,
  idx: number,
  alpha01: number,
  force: boolean,
  info: SpritePixelEvidence | null,
  baseTone: number,
): void => {
  if (canvas.evidence) {
    if (force || alpha01 >= 0.25 || canvas.evidence[idx] === null) canvas.evidence[idx] = info;
    return;
  }
  if (canvas.baseTones && (force || alpha01 >= 0.25 || canvas.baseTones[idx] === -2)) {
    canvas.baseTones[idx] = baseTone;
  }
};

const writeRgbaCell = (
  canvas: Canvas,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  alpha01: number,
  info: SpritePixelEvidence | null,
  baseTone: number,
): void => {
  if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height || alpha01 <= 0) return;
  const idx = y * canvas.width + x;
  if (canvas.stage === 'silhouette') {
    const a = alpha01 >= 0.5 ? 1 : alpha01;
    blendPixelOver(canvas.rgba, idx, SILHOUETTE_RGB[0], SILHOUETTE_RGB[1], SILHOUETTE_RGB[2], a);
    recordPixelProvenance(canvas, idx, alpha01, true, info, baseTone);
    return;
  }
  blendPixelOver(canvas.rgba, idx, r, g, b, alpha01);
  recordPixelProvenance(canvas, idx, alpha01, false, info, baseTone);
};

/** Creates base per-pixel provenance metadata for a sprite layer. */
export const baseInfo = (layer: SpriteLayer, pointer: string): SpritePixelEvidence => ({
  layer: layer.id,
  op: layer.op,
  pointer,
  material: null,
  baseTone: null,
  grainDelta: 0,
  protected: false,
  patch: null,
});

interface PartShadeSpace {
  readonly atX: number;
  readonly atY: number;
  readonly scale: number;
}

interface PaintSdfCtx {
  readonly canvas: Canvas;
  readonly region: RasterizedSdf;
  readonly materialId: string;
  readonly shade: SpriteShade;
  readonly grain: SpriteGrain;
  readonly pattern: SpritePatternSpec | undefined;
  readonly owner: SpritePixelEvidence | null;
  readonly overlayOnly: boolean;
  readonly layerAlpha: number;
  readonly clipOccupied: boolean;
  readonly partSpace: PartShadeSpace | undefined;
  readonly bx0: number;
  readonly by0: number;
  readonly bw: number;
  readonly bh: number;
}

const readPrevBaseTone = (canvas: Canvas, idx: number): number | null => {
  if (canvas.evidence) return canvas.evidence[idx]?.baseTone ?? null;
  if (!canvas.baseTones) return null;
  const raw = canvas.baseTones[idx]!;
  return raw >= 0 ? raw : null;
};

const paintSdfCell = (ctx: PaintSdfCtx, x: number, y: number): void => {
  const { canvas, region, partSpace } = ctx;
  const idx = y * canvas.width + x;
  const cov = region.coverage[idx]!;
  if (cov <= 1e-3) return;
  const occAlpha = ctx.clipOccupied ? canvas.rgba[idx * 4 + 3]! / 255 : 1;
  const cellAlpha = cov * ctx.layerAlpha * occAlpha;
  if (cellAlpha <= 1e-3) return;
  const shadeX = partSpace ? (x + 0.5 - partSpace.atX) / partSpace.scale - 0.5 : x;
  const shadeY = partSpace ? (y + 0.5 - partSpace.atY) / partSpace.scale - 0.5 : y;
  const out = computeShadedPixel(canvas.pixelCtx, {
    x,
    y,
    shadeX,
    shadeY,
    lx: x - ctx.bx0,
    ly: y - ctx.by0,
    bw: ctx.bw,
    bh: ctx.bh,
    sdfDist: region.sdf[idx]!,
    gradX: region.gradX[idx]!,
    gradY: region.gradY[idx]!,
    spineT: region.spineT ? region.spineT[idx]! : 0.5,
    spinePerp: region.spinePerp ? region.spinePerp[idx]! : 0,
    hasSpine: region.spineT !== null,
    materialId: ctx.materialId,
    shade: ctx.shade,
    grain: ctx.grain,
    pattern: ctx.pattern,
    overlayOnly: ctx.overlayOnly,
    prevBaseTone: readPrevBaseTone(canvas, idx),
    owner: ctx.owner,
  });
  if (!out) return;
  if (canvas.trackTelemetry) {
    if (out.usedPattern) canvas.authoredPatternPixels += 1;
    canvas.materialsUsed?.add(out.material);
  }
  writeRgbaCell(canvas, x, y, out.r, out.g, out.b, cellAlpha, out.evidence, out.baseTone);
};

/** Shades and writes every covered pixel of an analytical RasterizedSdf layer into the canvas. */
export const paintSdfRegion = (
  canvas: Canvas,
  region: RasterizedSdf,
  materialId: string,
  shade: SpriteShade,
  grain: SpriteGrain,
  pattern: SpritePatternSpec | undefined,
  owner: SpritePixelEvidence | null,
  overlayOnly = false,
  layerAlpha = 1,
  clipOccupied = false,
  partSpace?: PartShadeSpace,
): void => {
  const [bx0, by0, bx1, by1] = region.bounds;
  const ctx: PaintSdfCtx = {
    canvas,
    region,
    materialId,
    shade,
    grain,
    pattern,
    owner,
    overlayOnly,
    layerAlpha,
    clipOccupied,
    partSpace,
    bx0,
    by0,
    bw: Math.max(1, bx1 - bx0),
    bh: Math.max(1, by1 - by0),
  };
  for (let y = by0; y < by1; y += 1) {
    for (let x = bx0; x < bx1; x += 1) paintSdfCell(ctx, x, y);
  }
};
