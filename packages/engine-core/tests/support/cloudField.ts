/**
 * The cloud field of shader-core/cloudField.core.glsl computed on the CPU: CLOUD_FIELD_SIDE^3 texels,
 * RG8 unorm, x fastest, then y, then z. The harness compares each engine's baked texture with these
 * bytes (equal within one code) and feeds them to kernel probes. It is not shipped.
 */
export const CLOUD_FIELD_SIDE = 128;
export const CLOUD_FIELD_PERIOD = 16;

/** pcg3d over 32-bit wrapping integers, written into `hash`. */
const cloudFieldHash = (hash: number[], a: number, b: number, c: number): void => {
  const stir = (x: number, y: number, z: number): void => {
    hash[0] = (x + Math.imul(y, z)) >>> 0;
    hash[1] = (y + Math.imul(z, hash[0]!)) >>> 0;
    hash[2] = (z + Math.imul(hash[0]!, hash[1]!)) >>> 0;
  };
  stir(
    (Math.imul(a, 1664525) + 1013904223) >>> 0,
    (Math.imul(b, 1664525) + 1013904223) >>> 0,
    (Math.imul(c, 1664525) + 1013904223) >>> 0,
  );
  stir(
    (hash[0]! ^ (hash[0]! >>> 16)) >>> 0,
    (hash[1]! ^ (hash[1]! >>> 16)) >>> 0,
    (hash[2]! ^ (hash[2]! >>> 16)) >>> 0,
  );
};

/** Every noise cell's gradient and feature point, hashed once. */
const cloudFieldCells = (): { gradient: Float64Array; feature: Float64Array } => {
  const period = CLOUD_FIELD_PERIOD;
  const hash = [0, 0, 0];
  const gradient = new Float64Array(period ** 3 * 3);
  const feature = new Float64Array(period ** 3 * 3);
  for (let n = 0; n < period ** 3; n += 1) {
    const x = n % period;
    const y = Math.floor(n / period) % period;
    const z = Math.floor(n / period ** 2);
    cloudFieldHash(hash, x, y, z);
    for (let a = 0; a < 3; a += 1) gradient[n * 3 + a] = ((hash[a]! >>> 8) / 16777215) * 2 - 1;
    cloudFieldHash(hash, x + period, y + period, z + period);
    for (let a = 0; a < 3; a += 1) feature[n * 3 + a] = 0.85 * ((hash[a]! >>> 8) / 16777216);
  }
  return { gradient, feature };
};

/** Gradient noise at (x, y, z) inside a cell, from its 8 corner gradients and the axis fades. */
const cloudFieldGradient = (
  corners: Float64Array,
  at: readonly number[],
  faded: readonly number[],
): number => {
  let sum = 0;
  for (let c = 0; c < 8; c += 1) {
    const dx = c & 1;
    const dy = (c >> 1) & 1;
    const dz = (c >> 2) & 1;
    const weight =
      (dx ? faded[0]! : 1 - faded[0]!) *
      (dy ? faded[1]! : 1 - faded[1]!) *
      (dz ? faded[2]! : 1 - faded[2]!);
    sum +=
      weight *
      (corners[c * 3]! * (at[0]! - dx) +
        corners[c * 3 + 1]! * (at[1]! - dy) +
        corners[c * 3 + 2]! * (at[2]! - dz));
  }
  return sum;
};

/** Distance from (x, y, z) to the nearest feature point, at most 1. */
const cloudFieldNearest = (points: Float64Array, at: readonly number[]): number => {
  let nearest = 1;
  for (let c = 0; c < 27 * 3; c += 3) {
    const x = points[c]! - at[0]!;
    const y = points[c + 1]! - at[1]!;
    const z = points[c + 2]! - at[2]!;
    const d = x * x + y * y + z * z;
    if (d < nearest) nearest = d;
  }
  return Math.sqrt(nearest);
};

/** All arithmetic is IEEE double in the order written, so the bytes are the same everywhere. */
export function createCloudField(): Uint8Array {
  const period = CLOUD_FIELD_PERIOD;
  const side = CLOUD_FIELD_SIDE;
  const perCell = side / period;
  const { gradient, feature } = cloudFieldCells();
  const wrap = (v: number): number => (v + period) % period;
  const cell = (x: number, y: number, z: number): number =>
    (wrap(x) + period * (wrap(y) + period * wrap(z))) * 3;
  // A texel's place in its cell, and the fade of it, are one of `perCell` values on every axis.
  const local = Array.from({ length: perCell }, (_, i) => ((i + 0.5) * period) / side);
  const faded = local.map((t) => t * t * t * (t * (t * 6 - 15) + 10));
  const byte = (v: number): number => Math.round(Math.min(Math.max(v, 0), 1) * 255);
  const corners = new Float64Array(8 * 3);
  const points = new Float64Array(27 * 3);
  const bytes = new Uint8Array(side ** 3 * 2);
  for (let n = 0; n < period ** 3; n += 1) {
    const cx = n % period;
    const cy = Math.floor(n / period) % period;
    const cz = Math.floor(n / period ** 2);
    for (let c = 0; c < 8; c += 1) {
      const g = cell(cx + (c & 1), cy + ((c >> 1) & 1), cz + ((c >> 2) & 1));
      for (let a = 0; a < 3; a += 1) corners[c * 3 + a] = gradient[g + a]!;
    }
    for (let c = 0; c < 27; c += 1) {
      const o = [(c % 3) - 1, (Math.floor(c / 3) % 3) - 1, Math.floor(c / 9) - 1];
      const g = cell(cx + o[0]!, cy + o[1]!, cz + o[2]!);
      for (let a = 0; a < 3; a += 1) points[c * 3 + a] = o[a]! + 0.075 + feature[g + a]!;
    }
    for (let t = 0; t < perCell ** 3; t += 1) {
      const i = t % perCell;
      const j = Math.floor(t / perCell) % perCell;
      const k = Math.floor(t / perCell ** 2);
      const at = [local[i]!, local[j]!, local[k]!];
      const texel = ((cz * perCell + k) * side + cy * perCell + j) * side + cx * perCell + i;
      const sum = cloudFieldGradient(corners, at, [faded[i]!, faded[j]!, faded[k]!]);
      bytes[texel * 2] = byte((0.5 + 0.5 * sum + 0.25) / 1.5);
      bytes[texel * 2 + 1] = byte(1 - cloudFieldNearest(points, at));
    }
  }
  return bytes;
}
