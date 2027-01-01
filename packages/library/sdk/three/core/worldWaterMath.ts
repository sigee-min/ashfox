export interface AshfoxTerrainEmissiveLayer {
  readonly layer: number;
  readonly rgb: readonly [number, number, number];
  readonly intensity: number;
}

/** What each of `count` layers gives off, as `rgb * intensity`; zero where a layer does not glow. */
export function packTerrainLayerEmission(
  emissiveLayers: readonly AshfoxTerrainEmissiveLayer[],
  count: number,
): Float32Array {
  const colors = new Float32Array(count * 3);
  for (const { layer, rgb, intensity } of emissiveLayers) {
    if (layer < count)
      colors.set([rgb[0] * intensity, rgb[1] * intensity, rgb[2] * intensity], layer * 3);
  }
  return colors;
}
