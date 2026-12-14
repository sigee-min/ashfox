import { parseVfxSource } from '../../src/project/vfx/source';
import { loadStdLibsCached } from './stdlibs';

const spec = 'std/vfx/palettes';
const { palettes } = parseVfxSource(loadStdLibsCached().get(spec)!, spec);
export const stdVfxPalette = (id: string) => {
  const palette = palettes[id];
  if (!palette) throw new Error('Missing std VFX palette ' + id);
  return palette;
};
