export const STREAM_FLOW_THRESHOLD_M2 = 4096;

export function validRiverWidths(w: readonly number[]) {
  return w.length === 3 && w[0]! >= 0.25 && w[0]! <= w[1]! && w[1]! <= w[2]! && w[2]! <= 128;
}

interface Scale {
  readonly blockMeters: number;
  readonly riverWidths: readonly number[];
}

// Interpolate in catchment length, not area. The three knots are 64, 512 and 1024 m.
export function channelWidth({ riverWidths: w, blockMeters }: Scale, flow: number, stride = 1) {
  const length = Math.sqrt(flow / STREAM_FLOW_THRESHOLD_M2);
  const i = length < 8 ? 0 : 1;
  const t = i ? Math.min(1, (length - 8) / 8) : Math.max(0, (length - 1) / 7);
  const metres = w[i]! + (w[i + 1]! - w[i]!) * t;
  return Math.max(1, Math.round(metres / (blockMeters * stride)));
}
