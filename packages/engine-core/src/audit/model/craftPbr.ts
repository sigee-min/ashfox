import type { TextureAsset } from '../../model/texture';

interface ChartAcc {
  count: number;
  lumaSum: number;
  metSum: number;
  roughSum: number;
}

export interface PbrHeadroomTarget {
  readonly target: string;
  readonly firstFace: number;
}

export type PbrTexelSample = (offset: number, luma: number) => void;

const isChartHeadroomBad = (acc: ChartAcc): boolean => {
  if (acc.count === 0) return false;
  const meanL = acc.lumaSum / acc.count;
  const meanM = acc.metSum / acc.count;
  const meanR = acc.roughSum / acc.count;
  return (
    (meanM >= 0.6 && (meanL < 0.42 || meanR > 0.62)) ||
    (meanM < 0.2 && acc.count >= 64 && meanL > 0.94)
  );
};

/**
 * Per-texture chart reduction. The raster evidence owner supplies only opaque
 * texel visits and their already computed luminance; no albedo is retained here.
 */
export const createPbrHeadroomCollector = (texture: TextureAsset) => {
  const charts = new Map<string, PbrHeadroomTarget & { readonly acc: ChartAcc }>();
  const mr = texture.pbr?.metallicRoughness;
  const pbrRgba = mr && mr.width === texture.width && mr.height === texture.height ? mr.rgba : null;
  const defaultMetallic = texture.pbr?.metallic ?? 0;
  const defaultRoughness = texture.pbr?.roughness ?? 0.88;
  return {
    faceSampler: (nodeId: string, firstFace: number): PbrTexelSample => {
      const entry = charts.get(nodeId) ?? {
        target: nodeId,
        firstFace,
        acc: { count: 0, lumaSum: 0, metSum: 0, roughSum: 0 },
      };
      charts.set(nodeId, entry);
      const acc = entry.acc;
      return (offset, luma) => {
        acc.count += 1;
        acc.lumaSum += luma;
        acc.roughSum += pbrRgba ? pbrRgba[offset + 1]! / 255 : defaultRoughness;
        acc.metSum += pbrRgba ? pbrRgba[offset + 2]! / 255 : defaultMetallic;
      };
    },
    badTargets: (): readonly PbrHeadroomTarget[] =>
      [...charts.values()]
        .filter((entry) => isChartHeadroomBad(entry.acc))
        .map(({ target, firstFace }) => ({ target, firstFace })),
  };
};
