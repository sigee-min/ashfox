export const STREAM_FLOW_THRESHOLD_M2 = 4096;

export function validRiverWidths(w: readonly number[]) {
  return w.length === 3 && w[0]! >= 0.25 && w[0]! <= w[1]! && w[1]! <= w[2]! && w[2]! <= 128;
}

interface Scale {
  readonly blockMeters: number;
  readonly riverWidths: readonly number[];
}

// Interpolate in catchment length, not area. The three knots are 64, 512 and 1024 m.
export function channelWidth({ riverWidths: w, blockMeters }: Scale, flow: number) {
  const length = Math.sqrt(flow / STREAM_FLOW_THRESHOLD_M2);
  const i = length < 8 ? 0 : 1;
  const t = i ? Math.min(1, (length - 8) / 8) : Math.max(0, (length - 1) / 7);
  const metres = w[i]! + (w[i + 1]! - w[i]!) * t;
  return Math.max(1, Math.round(metres / blockMeters));
}

// Enumerate a face-connected staircase upstream. The same tie break is used for junctions and widths.
export function walkSpan(
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  visit: (x: number, z: number, step: number, move: number) => void,
) {
  const dx = Math.abs(x1 - x0),
    dz = Math.abs(z1 - z0),
    total = dx + dz;
  const sx = x0 < x1 ? 1 : -1,
    sz = z0 < z1 ? 1 : -1;
  let x = x1,
    z = z1,
    err = dx - dz,
    move = 0;
  for (let step = total; step >= 0; step--) {
    visit(x, z, step, move);
    const e2 = err * 2;
    if (e2 > -dz && (e2 >= dx || dx >= dz)) {
      err -= dz;
      x -= sx;
      move = -sx;
    } else {
      err += dx;
      z -= sz;
      move = -2 * sz;
    }
  }
}
