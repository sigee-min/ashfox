import { MAX_TEXTURE_WORK } from '../limits';
import type { MaskPrimitive } from './contract';
import { evalShapeSdf } from './sdf';

const covers = (
  entry: MaskPrimitive,
  x: number,
  y: number,
  width: number,
  height: number,
): boolean => {
  for (let i = 0; i < entry.count; i++) {
    // Translate the reflection axis too, so mirror applies to the complete repetition.
    const dx = entry.step[0] * i;
    const dy = entry.step[1] * i;
    if (
      evalShapeSdf(entry.shape, x - dx, y - dy, width - 2 * dx, height - 2 * dy, entry.mirror)
        .dist <= 0
    )
      return true;
  }
  return false;
};

export const primitiveWork = (entry: MaskPrimitive): number =>
  entry.count * (entry.mirror === 'none' ? 1 : 2);

export const applyPrimitive = <T>(
  entry: MaskPrimitive,
  buffer: { [index: number]: T },
  paint: T,
  empty: T,
  width: number,
  height: number,
  density: number,
): boolean => {
  let hit = false;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inside = covers(
        entry,
        (x + 0.5) / density,
        (y + 0.5) / density,
        width / density,
        height / density,
      );
      hit ||= inside;
      const index = y * width + x;
      if (entry.mode === 'intersect') {
        if (!inside) buffer[index] = empty;
      } else if (inside) buffer[index] = entry.mode === 'add' ? paint : empty;
    }
  }
  return hit;
};
type MaskResult =
  { readonly ok: true; readonly bits: string } | { readonly ok: false; readonly message: string };

export const sampleMask = (
  shapes: readonly MaskPrimitive[],
  width: number,
  height: number,
  density: 1 | 2 | 4,
): MaskResult => {
  const work = shapes.reduce((sum, entry) => sum + primitiveWork(entry), 0);
  if (width * height * work > MAX_TEXTURE_WORK)
    return { ok: false, message: 'Mask exceeds the texture sampling budget.' };
  const buffer = new Uint8Array(width * height);
  for (const entry of shapes) {
    const hit = applyPrimitive(entry, buffer, 1, 0, width, height, density);
    if (!hit) return { ok: false, message: 'Shape ' + entry.id + ' covers no chart texels.' };
  }
  if (!buffer.includes(1)) return { ok: false, message: 'The mask covers no chart texels.' };
  return { ok: true, bits: buffer.join('') };
};
