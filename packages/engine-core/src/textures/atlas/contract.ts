import { TEXTURE_MAX_RESOLUTION } from '../limits';

export interface AtlasPaddingPolicy {
  readonly gutterPx: number;
  readonly borderMarginPx?: number;
  readonly minDim?: number;
  readonly maxDim?: number;
  readonly explicitSize?: readonly [number, number] | null;
}

export interface AtlasRectInput {
  readonly id: string;
  readonly width: number;
  readonly height: number;
}

export interface AtlasPlacement {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PackedAtlasLayout {
  readonly width: number;
  readonly height: number;
  readonly placements: ReadonlyMap<string, AtlasPlacement>;
}

export interface ResolvedAtlasPadding {
  readonly gutterPx: number;
  readonly borderMarginPx: number;
  readonly minDim: number;
  readonly maxDim: number;
  readonly explicitSize: readonly [number, number] | null;
}

export const AUTO_ATLAS_GUTTER_PX = 2;

export const DEFAULT_ATLAS_PADDING_POLICY: AtlasPaddingPolicy = Object.freeze({
  gutterPx: AUTO_ATLAS_GUTTER_PX,
  borderMarginPx: 1,
  minDim: 16,
  maxDim: TEXTURE_MAX_RESOLUTION,
  explicitSize: null,
});

/** Normalize an `AtlasPaddingPolicy` into integer padding offsets and dimension bounds. */
export const resolveAtlasPadding = (
  policy: AtlasPaddingPolicy = DEFAULT_ATLAS_PADDING_POLICY,
): ResolvedAtlasPadding => {
  const gutterPx = Math.max(0, policy.gutterPx);
  const borderMarginPx =
    policy.borderMarginPx !== undefined
      ? Math.max(0, policy.borderMarginPx)
      : Math.max(0, Math.ceil(gutterPx / 2));
  const minDim = Math.max(1, policy.minDim ?? 1);
  const maxDim = Math.max(minDim, policy.maxDim ?? TEXTURE_MAX_RESOLUTION);
  return Object.freeze({
    gutterPx,
    borderMarginPx,
    minDim,
    maxDim,
    explicitSize: policy.explicitSize ?? null,
  });
};
