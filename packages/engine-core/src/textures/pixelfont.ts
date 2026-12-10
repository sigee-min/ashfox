import { forEachPixelFontDot } from '@ashfox/internal-contracts';

export type RgbaColor = readonly [number, number, number, number];

export const fillRectRgba = (
  buf: Uint8Array,
  bufW: number,
  bufH: number,
  x: number,
  y: number,
  w: number,
  h: number,
  color: RgbaColor,
): void => {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(bufW, Math.floor(x + w));
  const y1 = Math.min(bufH, Math.floor(y + h));
  for (let py = y0; py < y1; py += 1) {
    for (let px = x0; px < x1; px += 1) {
      const i = (py * bufW + px) * 4;
      buf[i] = color[0];
      buf[i + 1] = color[1];
      buf[i + 2] = color[2];
      buf[i + 3] = color[3];
    }
  }
};

export const drawTextRgba = (
  buf: Uint8Array,
  bufW: number,
  bufH: number,
  text: string,
  x: number,
  y: number,
  color: RgbaColor,
  scale = 1,
): void => {
  forEachPixelFontDot(text, (column, row) =>
    fillRectRgba(buf, bufW, bufH, x + column * scale, y + row * scale, scale, scale, color),
  );
};

export const drawBadgeRgba = (
  buf: Uint8Array,
  bufW: number,
  bufH: number,
  x: number,
  y: number,
  label: string,
): void => {
  const padX = 6,
    padY = 4;
  const w = label.length * 6 - 1 + padX * 2;
  const h = 7 + padY * 2;
  fillRectRgba(buf, bufW, bufH, x, y, w, h, [16, 20, 28, 255]);
  drawTextRgba(buf, bufW, bufH, label, x + padX, y + padY, [240, 244, 248, 255], 1);
};
