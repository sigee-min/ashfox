import type { StructureLightingField } from '../contract';

/** Occlusion floor for cells the sky never reaches (closed rooms, below ground). */
const SKY_OCCLUSION_FLOOR = 0.4;

/** Linear sky-visibility occlusion in [SKY_OCCLUSION_FLOOR, 1]: a scalar, never a colour. */
export const sampleSkyVisibility = (
  lighting: StructureLightingField,
  x: number,
  y: number,
  z: number,
): number => {
  const size = lighting.size;
  const w = size[0];
  const d = size[2];
  if (x < 0 || x >= w || y >= size[1] || z < 0 || z >= d) return 1;
  if (y < 0) return SKY_OCCLUSION_FLOOR;
  const open = lighting.sky[(y * d + z) * w + x]! / 255;
  return SKY_OCCLUSION_FLOOR + (1 - SKY_OCCLUSION_FLOOR) * open;
};
