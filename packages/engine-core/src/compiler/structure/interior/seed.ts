import { FNV1A_OFFSET, fnv1a32 } from '@ashfox/internal-contracts';
export const hashSeed01 = (seed: number, salt: string): number =>
  fnv1a32(salt, (FNV1A_OFFSET ^ (seed | 0)) >>> 0) / 4294967296;
