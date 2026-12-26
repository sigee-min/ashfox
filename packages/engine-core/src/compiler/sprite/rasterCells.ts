import type { CellOperation } from '../../project/sprite/contract';
import type { Point } from '../../textures/shape/contract';
import { TEXTURE_MAX_RESOLUTION } from '../../textures/limits';

type Plot = (x: number, y: number) => void;

const checkPoint = (p: Point) => {
  for (const v of p)
    if (!Number.isInteger(v) || Math.abs(v) > 2 * TEXTURE_MAX_RESOLUTION)
      throw new RangeError('Expected bounded integer cell coordinates');
};

// Canonical endpoint order makes tie decisions independent of traversal direction.
const line = (from: Point, to: Point, plot: Plot) => {
  checkPoint(from);
  checkPoint(to);
  let [x, y] = from;
  let [u, v] = to;
  if (x > u || (x === u && y > v)) {
    [x, y] = to;
    [u, v] = from;
  }
  const dx = u - x;
  const dy = Math.abs(v - y);
  const step = y < v ? 1 : -1;
  let error = dx - dy;
  for (;;) {
    plot(x, y);
    if (x === u && y === v) return;
    const twice = 2 * error;
    if (twice >= -dy) {
      error -= dy;
      x++;
    }
    if (twice <= dx) {
      error += dx;
      y += step;
    }
  }
};

const span = (left: number, right: number, y: number, plot: Plot) => {
  for (let x = left; x < right; x++) plot(x, y);
};

// Even-odd fill at cell centers. Include top/left and exclude bottom/right.
// Round crossings to the first cell center on or to their right.
const polygon = (points: readonly Point[], plot: Plot) => {
  if (points.length < 3) throw new RangeError('Expected at least three vertices');
  points.forEach(checkPoint);
  const rows = new Map<number, number[]>();
  let previous = points[points.length - 1]!;
  for (const current of points) {
    const [[x, y], [u, v]] = previous[1] < current[1] ? [previous, current] : [current, previous];
    previous = current;
    for (let row = y; row < v; row++) {
      const cuts = rows.get(row) ?? [];
      const numerator = (2 * (row - y) + 1) * (u - x) - (v - y);
      cuts.push(x + Math.ceil(numerator / (2 * (v - y))));
      rows.set(row, cuts);
    }
  }
  for (const [y, cuts] of rows) {
    cuts.sort((a, b) => a - b);
    for (let i = 0; i < cuts.length; i += 2) span(cuts[i]!, cuts[i + 1]!, y, plot);
  }
};

export const visitCells = (shape: CellOperation, plot: Plot) => {
  if (shape.kind === 'polygon') return polygon(shape.points, plot);
  if (shape.kind === 'line') return line(shape.from, shape.to, plot);
  checkPoint(shape.at);
  const [x, y] = shape.at;
  if (shape.kind !== 'patch') {
    checkPoint(shape.size);
    const [w, h] = shape.size;
    if (w <= 0 || h <= 0) throw new RangeError('Expected positive span dimensions');
    // Double cell centers so odd and even ellipses share the same integer test.
    for (let row = 0; row < h; row++) {
      let inset = 0;
      if (shape.kind === 'disc') {
        const remaining = (w * h) ** 2 - ((2 * row + 1 - h) * w) ** 2;
        while (inset * 2 < w && ((2 * inset + 1 - w) * h) ** 2 > remaining) inset++;
      }
      span(x + inset, x + w - inset, y + row, plot);
    }
    return;
  }
  shape.cells.forEach((row, dy) =>
    row.forEach((cell, dx) => {
      if (cell !== null && (shape.index === undefined || cell === shape.index))
        plot(x + dx, y + dy);
    }),
  );
};
