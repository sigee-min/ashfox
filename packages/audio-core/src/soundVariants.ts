import type { SoundProduct } from './contract';
import { type VariantMetrics, type SoundMetrics, analyzeSingleProduct } from './auditMetrics';

export interface AnalyzedVariant {
  readonly product: SoundProduct;
  readonly metrics: VariantMetrics;
}

export interface SoundAnalysis extends SoundMetrics {
  readonly products: readonly SoundProduct[];
  readonly mono: Float64Array;
  readonly spectrogram: readonly Float64Array[];
  readonly variants: readonly AnalyzedVariant[];
}

const measureVariantDelta = (a: Float64Array, b: Float64Array): number => {
  const len = Math.min(a.length, b.length);
  let diffSq = 0,
    energy = 0;
  for (let i = 0; i < len; i += 1) {
    diffSq += (a[i]! - b[i]!) ** 2;
    energy += a[i]! * a[i]! + b[i]! * b[i]!;
  }
  return energy > 1e-12 ? Math.sqrt(diffSq / energy) : 0;
};

export const analyzeSoundProducts = (products: readonly SoundProduct[]): SoundAnalysis => {
  const primary = products[0]!;
  const { mono, spectrogram, ...primaryMetrics } = analyzeSingleProduct(primary);
  let sumDelta = 0;
  const variants = products.map((product, index): AnalyzedVariant => {
    if (index === 0) return { product, metrics: primaryMetrics };
    const {
      mono: variantMono,
      spectrogram: _spectrogram,
      ...metrics
    } = analyzeSingleProduct(product);
    sumDelta += measureVariantDelta(mono, variantMono);
    return { product, metrics };
  });
  return {
    ...primaryMetrics,
    spectrogram,
    variantDistinctness: variants.length < 2 ? 1 : sumDelta / (variants.length - 1),
    products,
    mono,
    variants,
  };
};
