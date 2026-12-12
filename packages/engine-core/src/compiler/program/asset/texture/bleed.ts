import type { TextureAlphaMask, TextureCanvasDetail } from '../../../../model/texture';
import type { PreparedChart } from './chart';
import { maskFor, type EmitDetail } from './raster';

/** Return true when a chart uses cutout/transparent perimeter policy instead of opaque edge bleed. */
export const isCutoutChart = (chart: PreparedChart, backgroundAlpha: 0 | 255): boolean =>
  chart.chart.layout === 'flat' && (chart.coverage !== null || backgroundAlpha === 0);

const hasGutterMargin = (
  origin: readonly [number, number],
  width: number,
  height: number,
  atlasWidth: number,
  atlasHeight: number,
): boolean =>
  origin[0] >= 1 &&
  origin[1] >= 1 &&
  origin[0] + width + 1 <= atlasWidth &&
  origin[1] + height + 1 <= atlasHeight;

const zeroMask = (
  id: string,
  x: number,
  y: number,
  width: number,
  height: number,
): TextureAlphaMask => maskFor(id, [x, y], width, height, '0'.repeat(width * height));

/**
 * Build coverage alpha masks for a flat chart: keeps the canonical mask at
 * chart.origin (preserving audit UV-to-mask matching) and emits 1px alpha=0
 * gutter border masks when backgroundAlpha is non-zero.
 */
export const emitGutterAlphaMasks = (
  id: string,
  chart: PreparedChart,
  atlasWidth: number,
  atlasHeight: number,
  backgroundAlpha: 0 | 255,
  emit: (mask: TextureAlphaMask) => boolean,
): boolean => {
  if (chart.coverage === null) return true;
  if (!emit(maskFor(id, chart.origin, chart.abiWidth, chart.abiHeight, chart.coverage)))
    return false;
  if (
    backgroundAlpha === 0 ||
    !chart.autoPacked ||
    !hasGutterMargin(chart.origin, chart.abiWidth, chart.abiHeight, atlasWidth, atlasHeight)
  ) {
    return true;
  }
  const [ox, oy] = chart.origin;
  const w = chart.abiWidth;
  const h = chart.abiHeight;
  return (
    emit(zeroMask(`${id}:gtop`, ox - 1, oy - 1, w + 2, 1)) &&
    emit(zeroMask(`${id}:gbot`, ox - 1, oy + h, w + 2, 1)) &&
    emit(zeroMask(`${id}:gl`, ox - 1, oy, 1, h)) &&
    emit(zeroMask(`${id}:gr`, ox + w, oy, 1, h))
  );
};

const pushClampedRowSpans = (
  spans: readonly TextureCanvasDetail[],
  ox: number,
  width: number,
  targetY: number,
  tag: string,
  owner: string,
  emit: EmitDetail,
): boolean => {
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i]!;
    const extendLeft = span.x === ox ? 1 : 0;
    const extendRight = span.x + span.width === ox + width ? 1 : 0;
    if (
      !emit(
        Object.freeze({
          id: `${owner}:bleed:${tag}:${i}`,
          color: span.color,
          alpha: 255,
          x: span.x - extendLeft,
          y: targetY,
          width: span.width + extendLeft + extendRight,
          height: 1,
        }),
      )
    )
      return false;
  }
  return true;
};

const pushVerticalColumnSpans = (
  colors: readonly (string | undefined)[],
  targetX: number,
  oy: number,
  tag: string,
  owner: string,
  emit: EmitDetail,
): boolean => {
  let row = 0;
  while (row < colors.length) {
    const color = colors[row];
    if (color === undefined) {
      row += 1;
      continue;
    }
    let end = row + 1;
    while (end < colors.length && colors[end] === color) end += 1;
    if (
      !emit(
        Object.freeze({
          id: `${owner}:bleed:${tag}:${row}`,
          color,
          alpha: 255,
          x: targetX,
          y: oy + row,
          width: 1,
          height: end - row,
        }),
      )
    )
      return false;
    row = end;
  }
  return true;
};

const collectEdgeSpans = (
  details: readonly TextureCanvasDetail[],
  start: number,
  ox: number,
  oy: number,
  w: number,
  h: number,
): Readonly<{
  readonly topRow: readonly TextureCanvasDetail[];
  readonly bottomRow: readonly TextureCanvasDetail[];
  readonly leftColors: readonly (string | undefined)[];
  readonly rightColors: readonly (string | undefined)[];
}> => {
  const topRow: TextureCanvasDetail[] = [];
  const bottomRow: TextureCanvasDetail[] = [];
  const leftColors = new Array<string | undefined>(h);
  const rightColors = new Array<string | undefined>(h);
  for (let index = start; index < details.length; index++) {
    const detail = details[index]!;
    if (detail.y === oy) topRow.push(detail);
    if (detail.y === oy + h - 1) bottomRow.push(detail);
    const rowIdx = detail.y - oy;
    if (rowIdx < 0 || rowIdx >= h) continue;
    if (detail.x === ox) leftColors[rowIdx] = detail.color;
    if (detail.x + detail.width === ox + w) rightColors[rowIdx] = detail.color;
  }
  return { topRow, bottomRow, leftColors, rightColors };
};

/**
 * Append 1px edge-clamp extrusion details around an auto-packed opaque chart
 * inside its allocated padding band without spilling into neighboring charts.
 */
export const extrudeOpaqueChartEdgeDetails = (
  details: readonly TextureCanvasDetail[],
  start: number,
  chart: PreparedChart,
  atlasWidth: number,
  atlasHeight: number,
  owner: string,
  emit: EmitDetail,
): boolean => {
  const [ox, oy] = chart.origin;
  const w = chart.abiWidth;
  const h = chart.abiHeight;
  if (!chart.autoPacked || !hasGutterMargin(chart.origin, w, h, atlasWidth, atlasHeight)) {
    return true;
  }
  const { topRow, bottomRow, leftColors, rightColors } = collectEdgeSpans(
    details,
    start,
    ox,
    oy,
    w,
    h,
  );
  return (
    pushClampedRowSpans(topRow, ox, w, oy - 1, 'top', owner, emit) &&
    pushClampedRowSpans(bottomRow, ox, w, oy + h, 'bottom', owner, emit) &&
    pushVerticalColumnSpans(leftColors, ox - 1, oy, 'left', owner, emit) &&
    pushVerticalColumnSpans(rightColors, ox + w, oy, 'right', owner, emit)
  );
};
