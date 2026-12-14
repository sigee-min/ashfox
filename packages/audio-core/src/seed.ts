import { encodeUtf8, fnv1a32 } from '@ashfox/internal-contracts';

export const randomSeed = (key: readonly (string | number)[]): number => {
  let h = fnv1a32(encodeUtf8(JSON.stringify(key)));
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  return h >>> 0 || 1;
};
