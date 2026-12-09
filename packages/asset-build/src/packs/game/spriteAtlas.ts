import { blitPaddedRgba, readPngBytesDimensions, validatePngBytes } from '@ashfox/engine-core';
import { encodeUtf8 } from '@ashfox/internal-contracts';
import { BuildFailure, type Artifact } from '../../bundle/contract';
import {
  nineSliceFits,
  parseSpriteNineSlice,
  type SpriteNineSliceMargins,
} from '../../bundle/delivery/sprite';
import { json } from '../../shared/digest';
import {
  decodePackPng,
  encodePackPng,
  PACK_ATLAS_MIN_SIZE,
  packPaddedRects,
  type PackedRect,
} from './raster';

/** Failure code for an atlas that exceeds its edge limit (a capacity outcome, not a defect). */
export const SPRITE_ATLAS_CAPACITY = 'pack.atlas_capacity';

export interface SpriteAtlasInput {
  readonly id: string;
  readonly png: Uint8Array;
  readonly nineSlice?: SpriteNineSliceMargins;
  readonly spriteMetaBytes?: Uint8Array;
}

interface SpriteAtlasOptions {
  readonly padding?: number;
  /** Power-of-two edge limit for the packed atlas (default 2048). */
  readonly maxSize?: number;
  readonly atlasImagePath?: string;
  readonly atlasManifestPath?: string;
}

interface SpriteAtlasFrame {
  readonly frame: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  };
  readonly uv: readonly [number, number, number, number];
  readonly nineSlice?: SpriteNineSliceMargins;
}

interface SpriteAtlasManifest {
  readonly format: 'ashfox-sprite-atlas';
  readonly version: 1;
  /** `uv` and `frame` are measured from the image's top-left texel (V grows downward). */
  readonly uvOrigin: 'top-left';
  readonly image: string;
  readonly width: number;
  readonly height: number;
  readonly padding: number;
  readonly sprites: Readonly<Record<string, SpriteAtlasFrame>>;
}

interface SpriteAtlasResult {
  readonly files: readonly Artifact[];
  readonly manifest: SpriteAtlasManifest | null;
  readonly imageArtifact: Artifact | null;
  readonly manifestArtifact: Artifact | null;
}

interface ResolvedSpriteEntry {
  readonly id: string;
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly nineSlice?: SpriteNineSliceMargins;
}

const resolveNineSlice = (input: SpriteAtlasInput, width: number, height: number) => {
  const margins =
    input.nineSlice ??
    (input.spriteMetaBytes ? parseSpriteNineSlice(input.spriteMetaBytes) : undefined);
  if (!margins) return undefined;
  if (!nineSliceFits(margins, width, height)) {
    throw new BuildFailure(
      'pack.source',
      `Sprite "${input.id}" nineSlice margins exceed ${width}x${height} bounds`,
    );
  }
  return margins;
};

const unreadableSprite = (id: string) =>
  new BuildFailure('pack.source', `Sprite "${id}" PNG is unreadable`);

const resolveEntries = (sprites: readonly SpriteAtlasInput[]): ResolvedSpriteEntry[] => {
  const seen = new Set<string>();
  const resolved: ResolvedSpriteEntry[] = [];
  for (const input of sprites) {
    if (!input.id || seen.has(input.id)) {
      throw new BuildFailure('pack.collision', `Duplicate or empty sprite id "${input.id}"`);
    }
    seen.add(input.id);
    const dimensions = readPngBytesDimensions(input.png);
    if (!dimensions) throw unreadableSprite(input.id);
    const nineSlice = resolveNineSlice(input, dimensions.width, dimensions.height);
    resolved.push({
      id: input.id,
      png: input.png,
      ...dimensions,
      ...(nineSlice ? { nineSlice } : {}),
    });
  }
  return resolved;
};

const fitsSpritePixelBudget = (
  entries: readonly ResolvedSpriteEntry[],
  padding: number,
  maxSize: number,
): boolean => {
  // Bleed texels belong to each sprite's slot. Aggregate area bounds RGBA expansion.
  const maxPixels = Math.max(PACK_ATLAS_MIN_SIZE, maxSize) ** 2;
  let pixels = 0;
  for (const { width, height } of entries) {
    pixels += (width + 2 * padding) * (height + 2 * padding);
    if (pixels > maxPixels) return false;
  }
  return true;
};

const renderAtlasFrameMap = (
  entries: readonly ResolvedSpriteEntry[],
  slots: readonly PackedRect[],
  atlasWidth: number,
  atlasHeight: number,
  padding: number,
): { readonly atlasRgba: Uint8Array; readonly frameMap: Record<string, SpriteAtlasFrame> } => {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const atlasRgba = new Uint8Array(atlasWidth * atlasHeight * 4);
  const frameMap: Record<string, SpriteAtlasFrame> = {};
  for (const slot of slots) {
    const entry = byId.get(slot.id)!;
    // Only the current sprite's decoded pixels are kept alongside the atlas.
    const decoded = decodePackPng(entry.png);
    if (!decoded) throw unreadableSprite(entry.id);
    const { rgba, width, height } = decoded;
    blitPaddedRgba(atlasRgba, atlasWidth, rgba, width, height, slot.x, slot.y, padding, false);
    frameMap[slot.id] = {
      frame: { x: slot.x, y: slot.y, w: slot.width, h: slot.height },
      uv: [
        slot.x / atlasWidth,
        slot.y / atlasHeight,
        (slot.x + slot.width) / atlasWidth,
        (slot.y + slot.height) / atlasHeight,
      ],
      ...(entry.nineSlice ? { nineSlice: entry.nineSlice } : {}),
    };
  }
  return { atlasRgba, frameMap };
};

/**
 * Pack 2D sprites and optional UI 9-slice metadata into `sprites/atlas.png` + `sprites/atlas.json`
 * with clamped edge-bleed padding to prevent UV filtering artifacts.
 */
export const packGameSpriteAtlas = (
  sprites: readonly SpriteAtlasInput[],
  options: SpriteAtlasOptions = {},
): SpriteAtlasResult => {
  if (sprites.length === 0) {
    return { files: [], manifest: null, imageArtifact: null, manifestArtifact: null };
  }
  const padding = options.padding ?? 2;
  const atlasImagePath = options.atlasImagePath ?? 'sprites/atlas.png';
  const atlasManifestPath = options.atlasManifestPath ?? 'sprites/atlas.json';
  const entries = resolveEntries(sprites);
  if (!Number.isSafeInteger(padding) || padding < 0 || padding > 16) {
    throw new BuildFailure('pack.source', 'Sprite atlas padding must be an integer 0..16');
  }
  const maxSize = options.maxSize ?? 2048;
  const packed = fitsSpritePixelBudget(entries, padding, maxSize)
    ? packPaddedRects(entries, padding, maxSize)
    : null;
  if (!packed) {
    // Validate scanlines even on the individual-image path. Corrupt PNGs are source failures.
    for (const { id, png } of entries) {
      if (!validatePngBytes(png)) throw unreadableSprite(id);
    }
    throw new BuildFailure(
      SPRITE_ATLAS_CAPACITY,
      `Sprites do not fit a ${maxSize}x${maxSize} atlas`,
    );
  }
  const { atlasRgba, frameMap } = renderAtlasFrameMap(
    entries,
    packed.slots,
    packed.width,
    packed.height,
    padding,
  );
  const imageArtifact: Artifact = {
    path: atlasImagePath,
    bytes: encodePackPng(packed.width, packed.height, atlasRgba),
  };
  const manifest: SpriteAtlasManifest = {
    format: 'ashfox-sprite-atlas',
    version: 1,
    uvOrigin: 'top-left',
    image: atlasImagePath,
    width: packed.width,
    height: packed.height,
    padding,
    sprites: frameMap,
  };
  const manifestArtifact: Artifact = { path: atlasManifestPath, bytes: encodeUtf8(json(manifest)) };
  const files: Artifact[] = [imageArtifact, manifestArtifact];
  return { files, manifest, imageArtifact, manifestArtifact };
};
