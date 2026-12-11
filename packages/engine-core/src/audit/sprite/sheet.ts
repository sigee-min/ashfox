import { evaluateSpriteQuality } from './evaluate';
import type { SpriteAuditReport } from './contract';
import { blendPixelOver } from '../../compiler/sprite/alpha';
import type { SpriteProduct } from '../../compiler/sprite/contract';
import { createCanonicalRaster } from '../../compiler/sprite/raster';
import { relativeLuminance } from '../../textures/oklch';
import {
  drawBadgeRgba,
  drawTextRgba,
  fillRectRgba,
  type RgbaColor,
} from '../../textures/pixelfont';
import { encodeCanonicalPng } from '../../textures/textureRecipe/png';

const SHEET_SIZE = 512;
const PANEL_SIZE = 256;

type SpriteSheetInput = Pick<SpriteProduct, 'profile' | 'raster'>;

const drawChecker = (buf: Uint8Array, ox: number, oy: number, w: number, h: number): void => {
  for (let y = 0; y < h; y += 8) {
    for (let x = 0; x < w; x += 8) {
      const dark = (((x >> 3) + (y >> 3)) & 1) === 0;
      fillRectRgba(
        buf,
        SHEET_SIZE,
        SHEET_SIZE,
        ox + x,
        oy + y,
        Math.min(8, w - x),
        Math.min(8, h - y),
        dark ? [24, 28, 36, 255] : [30, 35, 44, 255],
      );
    }
  }
};

// Diagnostics visualize occupancy and source luminance, ignoring nonzero alpha.
const diagnosticPixel = (
  r: number,
  g: number,
  b: number,
  mode: 'silhouette' | 'luma',
): RgbaColor => {
  if (mode === 'silhouette') return [221, 213, 198, 255];
  const hex = '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
  const v = Math.round(Math.sqrt(relativeLuminance(hex)) * 255);
  return [v, v, v, 255];
};

const blendColorPixel = (
  buf: Uint8Array,
  di: number,
  src: Uint8Array,
  i: number,
  pixel: Float32Array,
): void => {
  // Use the sprite compiler's source-over rule with a reusable one-pixel buffer.
  for (let c = 0; c < 4; c += 1) pixel[c] = buf[di + c]!;
  blendPixelOver(pixel, 0, src[i]!, src[i + 1]!, src[i + 2]!, src[i + 3]! / 255);
  for (let c = 0; c < 4; c += 1) buf[di + c] = Math.round(pixel[c]!);
};

const blitScaled = (
  buf: Uint8Array,
  src: Uint8Array,
  sw: number,
  sh: number,
  dx: number,
  dy: number,
  targetSize: number,
  mode: 'color' | 'silhouette' | 'luma',
): void => {
  const pixel = new Float32Array(4);
  for (let py = 0; py < targetSize; py += 1) {
    const sy = Math.min(sh - 1, Math.floor((py * sh) / targetSize));
    for (let px = 0; px < targetSize; px += 1) {
      const sx = Math.min(sw - 1, Math.floor((px * sw) / targetSize));
      const i = (sy * sw + sx) * 4;
      if (src[i + 3] === 0) continue;
      const di = ((dy + py) * SHEET_SIZE + (dx + px)) * 4;
      if (mode === 'color') {
        blendColorPixel(buf, di, src, i, pixel);
      } else {
        buf.set(diagnosticPixel(src[i]!, src[i + 1]!, src[i + 2]!, mode), di);
      }
    }
  }
};

const extractUniqueSwatches = (src: Uint8Array, count: number): readonly RgbaColor[] => {
  const seen = new Map<number, RgbaColor>();
  for (let i = 0; i < count; i += 1) {
    if (src[i * 4 + 3]! < 180) continue;
    const r = src[i * 4]!;
    const g = src[i * 4 + 1]!;
    const b = src[i * 4 + 2]!;
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    if (!seen.has(key)) seen.set(key, [r, g, b, 255]);
  }
  return [...seen.values()].sort(
    (a, b) => a[0] * 299 + a[1] * 587 + a[2] * 114 - (b[0] * 299 + b[1] * 587 + b[2] * 114),
  );
};

const drawSwatchesAndScore = (
  buf: Uint8Array,
  src: Uint8Array,
  w: number,
  h: number,
  audit: SpriteAuditReport,
  label: string,
): void => {
  const swatches = extractUniqueSwatches(src, w * h).slice(0, 28);
  swatches.forEach((c, idx) => {
    const col = idx % 7;
    const row = Math.floor(idx / 7);
    fillRectRgba(
      buf,
      SHEET_SIZE,
      SHEET_SIZE,
      PANEL_SIZE + 20 + col * 31,
      PANEL_SIZE + 44 + row * 28,
      26,
      22,
      c,
    );
  });
  drawTextRgba(
    buf,
    SHEET_SIZE,
    SHEET_SIZE,
    label,
    PANEL_SIZE + 20,
    PANEL_SIZE + 188,
    audit.passed ? [130, 230, 150, 255] : [245, 110, 110, 255],
    2,
  );
  drawTextRgba(
    buf,
    SHEET_SIZE,
    SHEET_SIZE,
    `${w}X${h} ${audit.profile}`,
    PANEL_SIZE + 20,
    PANEL_SIZE + 216,
    [190, 200, 215, 255],
    1,
  );
};

const drawItemPanels = (
  buf: Uint8Array,
  src: Uint8Array,
  w: number,
  h: number,
  audit: SpriteAuditReport,
): void => {
  const box = 192;
  const ox1 = Math.floor((PANEL_SIZE - box) / 2);
  const oy1 = Math.floor((PANEL_SIZE - box) / 2) + 8;
  drawChecker(buf, ox1 - 4, oy1 - 4, box + 8, box + 8);
  blitScaled(buf, src, w, h, ox1, oy1, box, 'color');
  blitScaled(buf, src, w, h, 10, PANEL_SIZE - 54, 48, 'color');
  blitScaled(buf, src, w, h, PANEL_SIZE + ox1, oy1, box, 'silhouette');
  blitScaled(buf, src, w, h, ox1, PANEL_SIZE + oy1, box, 'luma');
  drawSwatchesAndScore(buf, src, w, h, audit, `SCORE ${audit.score} ${audit.grade.toUpperCase()}`);
};

const drawTilePanels = (
  buf: Uint8Array,
  src: Uint8Array,
  w: number,
  h: number,
  audit: SpriteAuditReport,
): void => {
  const box = 192;
  const o1 = Math.floor((PANEL_SIZE - box) / 2);
  blitScaled(buf, src, w, h, o1, o1 + 8, box, 'color');
  const tileCell = 64;
  const ox2 = PANEL_SIZE + Math.floor((PANEL_SIZE - 3 * tileCell) / 2);
  const oy2 = Math.floor((PANEL_SIZE - 3 * tileCell) / 2) + 8;
  for (let ty = 0; ty < 3; ty += 1) {
    for (let tx = 0; tx < 3; tx += 1) {
      blitScaled(buf, src, w, h, ox2 + tx * tileCell, oy2 + ty * tileCell, tileCell, 'color');
      blitScaled(
        buf,
        src,
        w,
        h,
        ox2 - PANEL_SIZE + tx * tileCell,
        PANEL_SIZE + oy2 + ty * tileCell,
        tileCell,
        'luma',
      );
    }
  }
  drawSwatchesAndScore(buf, src, w, h, audit, `TILE ${audit.score} ${audit.grade.toUpperCase()}`);
};

export const encodeRgbaBufferPng = (buf: Uint8Array, width: number, height: number): Uint8Array =>
  encodeCanonicalPng(createCanonicalRaster(width, height, buf));

/** Pure-CPU 4-panel 512x512 inspection sheet for Sprite v3 items and seamless tiles. */
export function spriteInspectSheetPng(
  sprite: SpriteSheetInput,
  audit: SpriteAuditReport,
): Uint8Array;
export function spriteInspectSheetPng(sprite: SpriteProduct, audit?: SpriteAuditReport): Uint8Array;
export function spriteInspectSheetPng(
  sprite: SpriteSheetInput | SpriteProduct,
  audit?: SpriteAuditReport,
): Uint8Array {
  const report = audit ?? evaluateSpriteQuality(sprite as SpriteProduct);
  const buf = new Uint8Array(SHEET_SIZE * SHEET_SIZE * 4);
  fillRectRgba(buf, SHEET_SIZE, SHEET_SIZE, 0, 0, SHEET_SIZE, SHEET_SIZE, [20, 24, 32, 255]);
  const src = sprite.raster.rgba.copy();
  const w = sprite.raster.width;
  const h = sprite.raster.height;
  if (report.profile === 'tile') {
    drawTilePanels(buf, src, w, h, report);
    drawBadgeRgba(buf, SHEET_SIZE, SHEET_SIZE, 6, 6, 'TILE 1X');
    drawBadgeRgba(buf, SHEET_SIZE, SHEET_SIZE, PANEL_SIZE + 6, 6, '3X3 TILED');
    drawBadgeRgba(buf, SHEET_SIZE, SHEET_SIZE, 6, PANEL_SIZE + 6, 'VALUE (LUMA)');
    drawBadgeRgba(buf, SHEET_SIZE, SHEET_SIZE, PANEL_SIZE + 6, PANEL_SIZE + 6, 'PALETTE + AUDIT');
  } else {
    drawItemPanels(buf, src, w, h, report);
    drawBadgeRgba(buf, SHEET_SIZE, SHEET_SIZE, 6, 6, `SDF ${w}X${h}`);
    drawBadgeRgba(buf, SHEET_SIZE, SHEET_SIZE, PANEL_SIZE + 6, 6, 'SILHOUETTE');
    drawBadgeRgba(buf, SHEET_SIZE, SHEET_SIZE, 6, PANEL_SIZE + 6, 'VALUE (LUMA)');
    drawBadgeRgba(buf, SHEET_SIZE, SHEET_SIZE, PANEL_SIZE + 6, PANEL_SIZE + 6, 'PALETTE + AUDIT');
  }
  fillRectRgba(buf, SHEET_SIZE, SHEET_SIZE, PANEL_SIZE - 1, 0, 2, SHEET_SIZE, [42, 48, 60, 255]);
  fillRectRgba(buf, SHEET_SIZE, SHEET_SIZE, 0, PANEL_SIZE - 1, SHEET_SIZE, 2, [42, 48, 60, 255]);
  return encodeRgbaBufferPng(buf, SHEET_SIZE, SHEET_SIZE);
}
