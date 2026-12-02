import { AUTO_ATLAS_GUTTER_PX, type AtlasPaddingPolicy } from '../../../../textures/atlas/contract';
import { packMaxRectsAtlas } from '../../../../textures/atlas/maxRects';

export interface PackRectInput {
  readonly id: string;
  readonly width: number;
  readonly height: number;
}

export interface PackedAtlasResult {
  readonly atlas: readonly [number, number];
  readonly origins: ReadonlyMap<string, readonly [number, number]>;
}

export type AtlasGutterPolicy = Pick<AtlasPaddingPolicy, 'gutterPx'>;

export { AUTO_ATLAS_GUTTER_PX };

export const DEFAULT_ATLAS_GUTTER_POLICY: AtlasGutterPolicy = Object.freeze({
  gutterPx: AUTO_ATLAS_GUTTER_PX,
});

/**
 * Deterministically packs chart rectangles onto an integer texture grid using
 * the shared `textures/atlas` MaxRects packer with deterministic gutter padding.
 */
export const packCharts = (
  items: readonly PackRectInput[],
  explicitAtlas: readonly [number, number] | null,
  policy: AtlasGutterPolicy = DEFAULT_ATLAS_GUTTER_POLICY,
): PackedAtlasResult | null => {
  const pad = Math.max(0, Math.ceil(policy.gutterPx / 2));
  const packed = packMaxRectsAtlas(items, {
    gutterPx: pad * 2,
    borderMarginPx: pad,
    minDim: 16,
    maxDim: 4096,
    explicitSize: explicitAtlas,
  });
  if (!packed) return null;
  const origins = new Map<string, readonly [number, number]>();
  for (const [id, placement] of packed.placements) {
    origins.set(id, Object.freeze([placement.x, placement.y] as const));
  }
  return Object.freeze({
    atlas: Object.freeze([packed.width, packed.height] as const),
    origins,
  });
};
