import { smoothstep } from '@ashfox/internal-contracts';

/** Final lattice limit, in whole cycles across one tile. */
export const reliefLimit = (size: number) => Math.floor(size / 4);

// A real, even transfer function filters two independent lines in the real
// and imaginary parts of one transform. All supported tile sides are powers of two.
const filterLines = (height: Float32Array, n: number, stride: number) => {
  const re = new Float64Array(n),
    im = new Float64Array(n);
  const cos = new Float64Array(n / 2),
    sin = new Float64Array(n / 2);
  const gain = new Float64Array(n);
  const limit = reliefLimit(n);
  for (let i = 0; i < n / 2; i++) {
    const phase = (2 * Math.PI * i) / n;
    cos[i] = Math.cos(phase);
    sin[i] = Math.sin(phase);
    gain[i] = gain[(n - i) % n] = (1 - smoothstep(limit * 0.65, limit, i)) / n;
  }
  const transform = (direction: number) => {
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      while (j & bit) {
        j ^= bit;
        bit >>= 1;
      }
      j ^= bit;
      if (i < j) {
        const r = re[i]!,
          m = im[i]!;
        re[i] = re[j]!;
        im[i] = im[j]!;
        re[j] = r;
        im[j] = m;
      }
    }
    for (let half = 1; half < n; half *= 2) {
      const step = n / (2 * half);
      for (let base = 0; base < n; base += 2 * half) {
        for (let i = 0; i < half; i++) {
          const a = base + i,
            b = a + half;
          const c = cos[i * step]!,
            s = direction * sin[i * step]!;
          const r = c * re[b]! - s * im[b]!,
            m = c * im[b]! + s * re[b]!;
          re[b] = re[a]! - r;
          im[b] = im[a]! - m;
          re[a] += r;
          im[a] += m;
        }
      }
    }
  };
  const pitch = n / stride;
  for (let row = 0; row < n; row += 2) {
    for (let i = 0, j = row * pitch; i < n; i++, j += stride) {
      re[i] = height[j]!;
      im[i] = height[j + pitch]!;
    }
    transform(-1);
    for (let i = 0; i < n; i++) {
      re[i] *= gain[i]!;
      im[i] *= gain[i]!;
    }
    transform(1);
    for (let i = 0, j = row * pitch; i < n; i++, j += stride) {
      height[j] = re[i]!;
      height[j + pitch] = im[i]!;
    }
  }
};

/** Filter the composed periodic displacement, including nonlinear masks and
 * authored octaves, before computing slopes or reducing any mip levels. */
export const filterRelief = (height: Float32Array, size: number) => {
  filterLines(height, size, 1);
  filterLines(height, size, size);
  // Preserve the passband when a sharp step overshoots the height envelope.
  let lo = 0,
    hi = 1;
  for (let i = 0; i < height.length; i++) {
    lo = Math.min(lo, height[i]!);
    hi = Math.max(hi, height[i]!);
  }
  if (lo < 0 || hi > 1)
    for (let i = 0; i < height.length; i++) height[i] = (height[i]! - lo) / (hi - lo);
};
