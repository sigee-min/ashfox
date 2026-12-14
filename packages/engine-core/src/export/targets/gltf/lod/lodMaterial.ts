import type { GltfMaterial } from '../contract';

/** Index existing materials by their serialized payload, the key resolveLodMaterial uses. */
export const buildLod1BaseMatMap = (materials: readonly GltfMaterial[]): Map<string, number> => {
  const mats = new Map<string, number>();
  materials.forEach((m, i) => {
    const key = JSON.stringify(m);
    if (!mats.has(key)) mats.set(key, i);
  });
  return mats;
};
