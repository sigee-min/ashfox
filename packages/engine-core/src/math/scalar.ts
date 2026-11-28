import { clamp01, nextPow2 } from '@ashfox/internal-contracts';

export { clamp01, nextPow2 };

/** Round and clamp `value` to an unsigned 8-bit integer in `[0, 255]`. */
export const clampByte = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));

/** Hermite smoothstep interpolation on unit parameter `t` (`t * t * (3 - 2 * t)`). */
export const smoothstep01 = (t: number): number => t * t * (3 - 2 * t);

/** Clamped Hermite smoothstep interpolation between `edge0` and `edge1`. */
export const smoothstep = (edge0: number, edge1: number, x: number): number =>
  smoothstep01(clamp01((x - edge0) / (edge1 - edge0 || 1e-6)));
