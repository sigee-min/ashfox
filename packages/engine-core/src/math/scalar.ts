/** Round and clamp `value` to an unsigned 8-bit integer in `[0, 255]`. */
export const clampByte = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));

/** Hermite smoothstep interpolation on unit parameter `t` (`t * t * (3 - 2 * t)`). */
export const smoothstep01 = (t: number): number => t * t * (3 - 2 * t);
