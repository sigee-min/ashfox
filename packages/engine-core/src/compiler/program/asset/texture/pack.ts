import { AUTO_ATLAS_GUTTER_PX } from '../../../../textures/atlas/contract';
import { packMaxRectsAtlas } from '../../../../textures/atlas/maxRects';
import { TEXTURE_MAX_RESOLUTION } from '../../../../textures/limits';

interface PackRectInput {
  readonly id: string;
  readonly width: number;
  readonly height: number;
}

interface PackedAtlasResult {
  readonly atlas: readonly [number, number];
  readonly origins: ReadonlyMap<string, readonly [number, number]>;
}

/**
 * Deterministically packs chart rectangles onto an integer texture grid using
 * the shared `textures/atlas` MaxRects packer with deterministic gutter padding.
 */
export const packCharts = (
  items: readonly PackRectInput[],
  explicitAtlas: readonly [number, number] | null,
): PackedAtlasResult | null => {
  const pad = Math.max(0, Math.ceil(AUTO_ATLAS_GUTTER_PX / 2));
  const packed = packMaxRectsAtlas(items, {
    gutterPx: pad * 2,
    borderMarginPx: pad,
    minDim: 16,
    maxDim: TEXTURE_MAX_RESOLUTION,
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
