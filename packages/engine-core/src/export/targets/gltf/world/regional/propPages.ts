/** Regional model maps repeat. Each array layer contains just one repeating
 * pattern, so filtering can cross every edge even at the last 1x1 mip. */
import type {
  RegionalOutput,
  RegionalPropLayer,
  RegionalPropPage,
} from '../../../../../../../library/sdk/spec/regionalIndex';
import { sha256ByteDigest } from '../../../../../provenance/digest';
import type { ArrayLayers, RegionalImage } from './arrays';
import type { ExternalModel } from './maps';

interface Pattern {
  base: RegionalImage;
  mr?: RegionalImage;
  normal?: RegionalImage;
}
interface Page {
  size: number;
  patterns: Pattern[];
}

const pixels = (pattern: Pattern, slot: RegionalImage['slot'], size: number): Uint8Array => {
  const image = pattern[slot];
  const out = new Uint8Array(size * size * 4);
  if (!image) {
    const neutral = slot === 'normal' ? [128, 128, 255, 0] : [255, 255, 255, 0];
    for (let i = 0; i < out.length; i += 4) out.set(neutral, i);
    return out;
  }
  const { width, height, layers } = image;
  if (width === size && height === size && slot !== 'normal') return layers[0]!;
  for (let y = 0; y < size; y++) {
    const from = (y % height) * width * 4;
    const row = layers[0]!.subarray(from, from + width * 4);
    for (let x = 0; x < size; x += width) out.set(row, (y * size + x) * 4);
  }
  // Model normal alpha has no height semantics. Only baked voxel layers carry depressions.
  if (slot === 'normal') for (let i = 3; i < out.length; i += 4) out[i] = 0;
  return out;
};

/** Small images stay in small pages. A larger layer is never resampled or
 * placed beside a different material in the same mip chain. */
export class PropPages {
  private readonly pages: Page[] = [];
  private readonly stored = new Map<string, RegionalPropLayer>();

  add({ images, maps }: ExternalModel): RegionalPropLayer[] | undefined {
    const patterns = maps.map(({ base, mr, normal }) => ({
      base: images[base]!,
      mr: mr === undefined ? undefined : images[mr],
      normal: normal === undefined ? undefined : images[normal],
    }));
    if (
      !patterns.length ||
      !patterns.every(({ base, mr, normal }) => {
        const { width, height } = base;
        return (
          !(width & (width - 1)) &&
          !(height & (height - 1)) &&
          [mr, normal].every((m) => !m || (m.width === width && m.height === height))
        );
      })
    )
      return;
    return patterns.map((pattern) => this.place(pattern));
  }

  private place(pattern: Pattern): RegionalPropLayer {
    const { base, mr, normal } = pattern;
    const { width, height } = base;
    const key = JSON.stringify([
      width,
      height,
      base.cutoffs?.[0],
      ...[base, mr, normal].map((m) => m && sha256ByteDigest(m.layers[0]!)),
    ]);
    const held = this.stored.get(key);
    if (held) return held;
    const size = Math.max(256, width, height);
    let page = this.pages.findIndex((p) => p.size === size && p.patterns.length < 255);
    if (page < 0) page = this.pages.push({ size, patterns: [] }) - 1;
    const layer = this.pages[page]!.patterns.push(pattern) - 1;
    const result = { page, layer, width, height };
    this.stored.set(key, result);
    return result;
  }

  async *write(store: ArrayLayers): AsyncGenerator<RegionalOutput, RegionalPropPage[]> {
    const pages: RegionalPropPage[] = [];
    for (const { size, patterns } of this.pages) {
      const refs = [];
      for (const slot of ['base', 'mr', 'normal'] as const) {
        refs.push(
          yield* store.write({
            slot,
            width: size,
            height: size,
            layers: patterns.map((p) => pixels(p, slot, size)),
            ...(slot === 'base' ? { cutoffs: patterns.map((p) => p.base.cutoffs?.[0]) } : {}),
          }),
        );
      }
      pages.push({
        base: refs[0]!,
        mr: refs[1]!,
        normal: refs[2]!,
        tilePx: size,
        layers: patterns.length,
      });
    }
    return pages;
  }
}
