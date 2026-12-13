import { indexEyeBounds } from './eyeBounds';
import { createLazyValue } from '../../lazy';
import type { CompiledModel } from '../../model/compiled';

// Preserve row-major sample order without copying already ordered lists.
const orderedPixels = (pixels: readonly number[]) => {
  if (pixels.every((i, k) => k === 0 || i > pixels[k - 1]!)) return pixels;
  const sorted = pixels.slice().sort((a, b) => a - b);
  let count = 0;
  for (const i of sorted) if (count === 0 || sorted[count - 1] !== i) sorted[count++] = i;
  sorted.length = count;
  return sorted;
};

const lowerBound = (pixels: readonly number[], target: number, low = 0) => {
  let high = pixels.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (pixels[mid]! < target) low = mid + 1;
    else high = mid;
  }
  return low;
};

// Jump across empty rows, then binary-search just the intersecting intervals.
const indexPixels = (source: readonly number[], width: number) => {
  const pixels = orderedPixels(source);
  const ranges = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    visit: (start: number, end: number, row: number) => void,
  ) => {
    let start = lowerBound(pixels, Math.ceil(y0) * width);
    while (start < pixels.length) {
      const row = Math.floor(pixels[start]! / width);
      if (row >= y1) break;
      const left = lowerBound(pixels, row * width + x0, start);
      const right = lowerBound(pixels, row * width + x1, left);
      if (right > left) visit(left, right, row);
      start = lowerBound(pixels, (row + 1) * width, right);
    }
  };
  const area = (x0: number, y0: number, x1: number, y1: number) => {
    let total = 0;
    ranges(Math.floor(x0), Math.floor(y0), x1, y1, (left, right, row) => {
      let span = right - left;
      span -= Math.max(0, x0 - (pixels[left]! % width));
      span -= Math.max(0, (pixels[right - 1]! % width) + 1 - x1);
      total += span * (Math.min(row + 1, y1) - Math.max(row, y0));
    });
    return total;
  };
  const crop = (x0: number, y0: number, x1: number, y1: number) => {
    const result: number[] = [];
    ranges(x0, y0, x1, y1, (left, right) => {
      for (let i = left; i < right; i++) result.push(pixels[i]!);
    });
    return result;
  };
  return { pixels, crop, area };
};

interface Stamp {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly order: number;
  readonly index: () => ReturnType<typeof indexPixels>;
}

const selection = (stamp: Stamp, x0: number, y0: number, x1: number, y1: number) => {
  const full = x0 === stamp.x0 && x1 === stamp.x1 && y0 === stamp.y0 && y1 === stamp.y1;
  return {
    pixels: () => (full ? stamp.index().pixels : stamp.index().crop(x0, y0, x1, y1)),
    area: (left: number, top: number, right: number, bottom: number) =>
      stamp
        .index()
        .area(Math.max(left, Math.ceil(x0)), Math.max(top, Math.ceil(y0)), right, bottom),
  };
};

// Preserve the first containing declaration, including erased charts. A later
// overlapping chart must never replace an empty selection.
export const indexStamps = (model: CompiledModel) => {
  const charts = new Map<string, Stamp[]>();
  for (const {
    textureId,
    bounds: [x0, y0, x1, y1],
    pixels,
  } of model.faceRig?.eyes ?? []) {
    const group = charts.get(textureId) ?? [];
    group.push({
      x0,
      y0,
      x1,
      y1,
      index: createLazyValue(() => indexPixels(pixels, model.textures[textureId]!.width)),
      order: group.length,
    });
    charts.set(textureId, group);
  }
  const indexes = new Map([...charts].map(([id, group]) => [id, indexEyeBounds(group)]));
  return (id: string, x0: number, y0: number, w: number, h: number) => {
    const x1 = x0 + w,
      y1 = y0 + h;
    let first: Stamp | undefined;
    indexes.get(id)?.({ x0, y0, x1, y1 }, (chart) => {
      if (first && first.order <= chart.order) return false;
      if (x0 >= chart.x0 && y0 >= chart.y0 && x1 <= chart.x1 && y1 <= chart.y1) first = chart;
      return first?.order === 0;
    });
    if (!first) return;
    return selection(first, x0, y0, x1, y1);
  };
};
