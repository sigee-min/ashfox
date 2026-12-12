import { standardFloraFiles } from '../../../../project/directory/worldFlora';
import { resolveWorldFloraSprites } from '../../../../compiler/directory/worldFlora';

export const compileDefaultFloraSprites = () =>
  resolveWorldFloraSprites(standardFloraFiles()).floraSprites;
