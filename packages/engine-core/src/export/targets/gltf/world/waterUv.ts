import { WORLD_WATER_TUNING } from '../../../../settings';

/** One ripple tile per this many world metres on every water face (128 px / 8 m = 16 px/m). */
export const WATER_UV_METRES = WORLD_WATER_TUNING.uvMetres;

/**
 * World-space planar UVs (metres / WATER_UV_METRES): preserves authored cascade UVs when present,
 * otherwise projects horizontal surfaces as (x, z) and steep faces along span and y.
 */
export const waterPlanarUvs = (
  positions: readonly number[],
  normals: readonly number[],
  existingUvs?: readonly number[],
): readonly number[] => {
  const expectedUvLen = (positions.length / 3) * 2;
  if (existingUvs && existingUvs.length === expectedUvLen) return existingUvs;
  const uvs: number[] = [];
  for (let i = 0; i < positions.length; i += 3) {
    const [x, y, z] = [positions[i]!, positions[i + 1]!, positions[i + 2]!];
    const [ax, ay, az] = [
      Math.abs(normals[i]!),
      Math.abs(normals[i + 1]!),
      Math.abs(normals[i + 2]!),
    ];
    const [u, v] = ay >= 0.35 ? [x, z] : ax >= az ? [z, -y] : [x, -y];
    uvs.push(u / WATER_UV_METRES, v / WATER_UV_METRES);
  }
  return uvs;
};
