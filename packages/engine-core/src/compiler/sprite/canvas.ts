import type {
  SpriteDocument,
  SpriteGrain,
  SpriteLayer,
  SpriteMask,
  SpritePatch,
  SpritePatternSpec,
  SpriteShade,
  SpriteStamp,
} from '../../project/sprite/contract';
import { blendCellHex, computeFeatherMask, scaleHexAlpha } from './alpha';
import type { SpritePixelEvidence } from './contract';
import { computeShadedPixel, type PixelPaintContext } from './pixel';
import { type FiveToneRamp } from './ramp';
import { maskBounds, rasterizeShapeMask } from './shapes';
import { withSurfaceEvidence, type SurfaceRows } from './surface';

/** Rendering pass executed by the sprite painter. */
export type Stage = 'silhouette' | 'shade' | 'grain' | 'final';

/** Flat silhouette hex color used during the silhouette inspection stage. */
export const SILHOUETTE = '#ddd5c6';

/** Mutable raster buffer and authoring telemetry accumulated while painting layers. */
export interface Canvas {
  readonly doc: SpriteDocument;
  readonly width: number;
  readonly height: number;
  readonly wrap: boolean;
  readonly stage: Stage;
  readonly ramps: ReadonlyMap<string, FiveToneRamp>;
  readonly masks: ReadonlyMap<string, SpriteMask>;
  readonly stamps: ReadonlyMap<string, SpriteStamp>;
  readonly pixelCtx: PixelPaintContext;
  readonly cells: (string | null)[];
  readonly evidence: (SpritePixelEvidence | null)[];
  authoredPatternPixels: number;
  outlinePixels: number;
  hasRimHighlight: boolean;
  readonly materialsUsed: Set<string>;
}

/** Writes or clears one pixel cell and its evidence after stage alpha blending. */
export const writeCell = (
  canvas: Canvas,
  x: number,
  y: number,
  color: string | null,
  info: SpritePixelEvidence,
  alphaFactor = 1,
): void => {
  if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return;
  const idx = y * canvas.width + x;
  if (color === null) {
    canvas.cells[idx] = null;
    canvas.evidence[idx] = null;
    return;
  }
  const scaled = canvas.stage === 'silhouette' ? color : scaleHexAlpha(color, alphaFactor);
  if (scaled === null) return;
  const blended =
    canvas.stage === 'silhouette' ? scaled : blendCellHex(canvas.cells[idx] ?? null, scaled);
  canvas.cells[idx] = blended;
  canvas.evidence[idx] = blended === null ? null : info;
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

const mirrorCoord = (v: number, size: number, enabled: boolean): number =>
  enabled ? size - 1 - v : v;

const paintShadedPixel = (
  canvas: Canvas,
  x: number,
  y: number,
  sx: number,
  sy: number,
  lx: number,
  ly: number,
  bw: number,
  bh: number,
  materialId: string,
  shade: SpriteShade,
  grain: SpriteGrain,
  pattern: SpritePatternSpec | undefined,
  isProt: boolean,
  owner: SpritePixelEvidence,
  overlayOnly: boolean,
  alphaFactor: number,
): void => {
  const prev = canvas.evidence[y * canvas.width + x] ?? null;
  const out = computeShadedPixel(canvas.pixelCtx, {
    x,
    y,
    sx,
    sy,
    lx,
    ly,
    bw,
    bh,
    materialId,
    shade,
    grain,
    pattern,
    isProt,
    overlayOnly,
    prev,
    owner,
  });
  if (!out) return;
  if (out.usedPattern) canvas.authoredPatternPixels += 1;
  canvas.materialsUsed.add(out.material);
  writeCell(canvas, x, y, out.hex, out.evidence, alphaFactor);
};

/** Shades and writes every active cell of a binary mask into the canvas. */
export const paintShadedRegion = (
  canvas: Canvas,
  mask: Uint8Array,
  ox: number,
  oy: number,
  w: number,
  h: number,
  materialId: string,
  shade: SpriteShade,
  grain: SpriteGrain,
  pattern: SpritePatternSpec | undefined,
  protectedMask: Uint8Array | null,
  owner: SpritePixelEvidence,
  overlayOnly = false,
  layerAlpha = 1,
  feather = 0,
): void => {
  const [bx, by, bw, bh] = maskBounds(mask, w, h) ?? [0, 0, w, h];
  const weights = feather > 0 ? computeFeatherMask(mask, w, h, feather) : null;
  for (let idx = 0; idx < w * h; idx += 1) {
    if (!mask[idx]) continue;
    const cellAlpha = layerAlpha * (weights?.[idx] ?? 1);
    if (cellAlpha <= 0) continue;
    const x = idx % w;
    const y = (idx / w) | 0;
    paintShadedPixel(
      canvas,
      ox + x,
      oy + y,
      x,
      y,
      x - bx,
      y - by,
      bw,
      bh,
      materialId,
      shade,
      grain,
      pattern,
      protectedMask?.[idx] === 1,
      owner,
      overlayOnly,
      cellAlpha,
    );
  }
};

/** Rasterizes or mirrors a sprite mask definition into a binary coverage grid. */
export const resolveMaskGrid = (
  mask: SpriteMask,
  mirror: 'none' | 'x' | 'y' | 'xy',
): { readonly grid: Uint8Array; readonly w: number; readonly h: number } => {
  if (mask.kind === 'shape') {
    return {
      grid: rasterizeShapeMask(
        mask.shape,
        mask.width,
        mask.height,
        mirror === 'none' ? mask.mirror : mirror,
      ),
      w: mask.width,
      h: mask.height,
    };
  }
  const h = mask.rows.length,
    w = mask.rows[0]!.length;
  const grid = new Uint8Array(w * h);
  const mx = mirror === 'x' || mirror === 'xy';
  const my = mirror === 'y' || mirror === 'xy';
  for (let y = 0; y < h; y += 1) {
    const row = mask.rows[y]!;
    const ty = mirrorCoord(y, h, my) * w;
    for (let x = 0; x < w; x += 1) {
      if (row[x] === '1') grid[ty + mirrorCoord(x, w, mx)] = 1;
    }
  }
  return { grid, w, h };
};

/** Paints an authored pixel patch over a part layer in the final stage. */
export const paintPatch = (
  canvas: Canvas,
  ox: number,
  oy: number,
  patch: SpritePatch,
  pointer: string,
): void => {
  for (let y = 0; y < patch.rows.length; y += 1) {
    const row = patch.rows[y]!;
    const py = oy + patch.at[1] + y;
    for (let x = 0; x < row.length; x += 1) {
      const ch = row[x]!;
      if (ch === '.') continue;
      const px = ox + patch.at[0] + x;
      const prev = canvas.evidence[py * canvas.width + px];
      writeCell(canvas, px, py, canvas.doc.item.palette[patch.colors[ch]!]!, {
        ...(prev ?? {
          layer: patch.id,
          op: 'patch',
          material: null,
          baseTone: null,
          grainDelta: 0,
          protected: true,
        }),
        patch: patch.id,
        pointer: `${pointer}/rows/${y}/${x}`,
      });
    }
  }
};

/** Paints or erases character-grid rows onto the canvas with optional flip and surface channels. */
export const paintRowGrid = (
  canvas: Canvas,
  rows: readonly string[],
  ox: number,
  oy: number,
  flip: 'none' | 'x' | 'y' | 'xy',
  colors: Readonly<Record<string, string>> | null,
  owner: SpritePixelEvidence,
  layerAlpha = 1,
  surface: SurfaceRows = {},
): void => {
  const mx = flip === 'x' || flip === 'xy';
  const my = flip === 'y' || flip === 'xy';
  for (let y = 0; y < rows.length; y += 1) {
    const row = rows[y]!;
    const py = oy + mirrorCoord(y, rows.length, my);
    for (let x = 0; x < row.length; x += 1) {
      const ch = row[x]!;
      if (ch === '.') continue;
      const px = ox + mirrorCoord(x, row.length, mx);
      const color = colors === null ? null : canvas.doc.item.palette[colors[ch]!]!;
      writeCell(
        canvas,
        px,
        py,
        canvas.stage === 'silhouette' && color ? SILHOUETTE : color,
        withSurfaceEvidence(
          { ...owner, pointer: `${owner.pointer}/rows/${y}/${x}` },
          surface,
          x,
          y,
        ),
        layerAlpha,
      );
    }
  }
};
