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

interface Stamp {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly order: number;
  readonly pixels: () => readonly number[];
}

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
      pixels: createLazyValue(() => orderedPixels(pixels)),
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
    const width = model.textures[id]!.width;
    return first.pixels().filter((i) => {
      const x = i % width,
        y = Math.floor(i / width);
      return x >= x0 && x < x1 && y >= y0 && y < y1;
    });
  };
};
