/** Regional model maps repeat. Each array layer contains just one repeating
 * pattern, so filtering can cross every edge even at the last 1x1 mip. */
import type {
  RegionalOutput,
  RegionalPropLayer,
  RegionalPropPage,
} from '../../../../../../../library/sdk/spec/regionalIndex';
import { sha256ByteDigest } from '../../../../../provenance/digest';
import { repeatPattern } from '../worldAtlasSpec';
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
  if (!image) {
    const out = new Uint8Array(size * size * 4);
    const neutral = slot === 'normal' ? [128, 128, 255, 0] : [255, 255, 255, 0];
    for (let i = 0; i < out.length; i += 4) out.set(neutral, i);
    return out;
  }
  const { width, height, layers } = image;
  const data = repeatPattern(layers[0]!, width, height, size);
  if (slot !== 'normal') return data;
  const out = data === layers[0] ? data.slice() : data;
  // Model normal alpha has no height semantics. Only baked voxel layers carry depressions.
  for (let i = 3; i < out.length; i += 4) out[i] = 0;
  return out;
};

/** A page grows with its largest actual pattern across the generation. Power-of-two
 * dimensions guarantee whole repeats in both axes without any resampling. */
export class PropPages {
  private readonly stored = new Map<
    string,
    { pattern: Pattern; target: { page: number; layer: number; width: number; height: number } }
  >();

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
    if (held) return held.target;
    const target = { page: 0, layer: 0, width, height };
    this.stored.set(key, { pattern, target });
    return target;
  }

  private layout(): Page[] {
    const entries = [...this.stored.values()];
    const side = ({ width, height }: RegionalPropLayer) => Math.max(width, height);
    // Separate above-average storage costs. A large chart must not make every
    // repeating pattern pay its footprint. Square power-of-two pages have the
    // same mip overhead per layer, so comparing base areas gives the same split.
    const area = entries.reduce((sum, { target }) => sum + side(target) ** 2, 0);
    const common = entries.reduce((size, { target }) => {
      const n = side(target);
      return n * n * entries.length <= area ? Math.max(n, size) : size;
    }, 0);
    const pages: Page[] = [];
    for (const { target, pattern } of entries) {
      const size = Math.max(common, side(target));
      let page = pages.findIndex((p) => p.size === size && p.patterns.length < 255);
      if (page < 0) page = pages.push({ size, patterns: [] }) - 1;
      target.page = page;
      target.layer = pages[page]!.patterns.push(pattern) - 1;
    }
    return pages;
  }

  async *write(store: ArrayLayers): AsyncGenerator<RegionalOutput, RegionalPropPage[]> {
    const pages: RegionalPropPage[] = [];
    for (const { size, patterns } of this.layout()) {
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
