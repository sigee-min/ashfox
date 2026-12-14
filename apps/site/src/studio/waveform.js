const emptyPeaks = Object.freeze([]);

/** Peaks for the variant actually playing; the build emits both arrays for alternate sounds. */
export const variantPeaks = (entry, variant) => {
  const peaks = variant === 'alternate' ? entry?.alternatePeaks : entry?.peaks;
  return Array.isArray(peaks) ? peaks : emptyPeaks;
};

