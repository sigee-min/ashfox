import {
  blitPaddedRgba,
  readPngBytesDimensions,
  readSpriteAtlas,
  SPRITE_ATLAS_FORMAT,
  SPRITE_ATLAS_UV_ORIGIN,
  SPRITE_ATLAS_VERSION,
  type SpriteAtlasFrame,
  type SpriteAtlasWire,
  type SpriteProduct,
} from '@ashfox/engine-core/exports/nonWorld';
import { compareText, encodeUtf8 } from '@ashfox/internal-contracts';
import { BuildFailure, type Artifact } from '../../bundle/contract';
import { digest, json } from '../../shared/digest';
import {
  decodePackPng,
  encodePackPng,
  PACK_ATLAS_MIN_SIZE,
  packPaddedRects,
  type DecodedPng,
} from './raster';

/** Failure code for an atlas that exceeds its edge limit (a capacity outcome, not a defect). */
export const SPRITE_ATLAS_EDGE = 2048;
const SPRITE_ATLAS_CAPACITY = 'pack.atlas_capacity';

export type SpriteAtlasInput = SpriteProduct['frames'][number] & { readonly sheetRow?: number };

interface SpriteAtlasOptions {
  readonly clips?: SpriteAtlasWire['clips'];
  readonly padding?: number;
  /** Power-of-two edge limit for the packed atlas (default 2048). */
  readonly maxSize?: number;
  readonly atlasImagePath?: string;
  readonly atlasManifestPath?: string;
}

interface SpriteAtlasResult {
  readonly files: readonly Artifact[];
  readonly manifest: SpriteAtlasWire | null;
  readonly imageArtifact: Artifact | null;
  readonly manifestArtifact: Artifact | null;
}

const unreadableSprite = (id: string) =>
  new BuildFailure('pack.source', `Sprite "${id}" PNG is unreadable`);

function visibleBounds({ width, height, rgba }: DecodedPng) {
  let x = width,
    y = height,
    right = 0,
    bottom = 0;
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      if (!rgba[4 * (row * width + col) + 3]) continue;
      x = Math.min(x, col);
      y = Math.min(y, row);
      right = Math.max(right, col + 1);
      bottom = Math.max(bottom, row + 1);
    }
  }
  return right ? ([x, y, right, bottom] as const) : ([0, 0, 0, 0] as const);
}

function cropSprite(decoded: DecodedPng, full: boolean, bounds: SpriteAtlasInput['bounds']) {
  const { width, height, rgba } = decoded;
  if (full) return { trim: { x: 0, y: 0, w: width, h: height }, rgba };
  const visible = visibleBounds(decoded);
  if (
    bounds !== undefined &&
    (!Array.isArray(bounds) || bounds.length !== 4 || visible.some((v, i) => bounds[i] !== v))
  )
    throw new BuildFailure('pack.source', 'Sprite raster bounds mismatch');
  const [x, y, right, bottom] = bounds ?? visible;
  if (!right) return undefined;
  const w = right - x,
    h = bottom - y;
  const trim = { x, y, w, h };
  if (w === width && h === height) return { trim, rgba };
  // Retain only visible bytes while packing the remaining canvases.
  const cropped = new Uint8Array(w * h * 4);
  for (let i = 0; i < h; i++) {
    const start = ((y + i) * width + x) * 4;
    cropped.set(rgba.subarray(start, start + w * 4), i * w * 4);
  }
  return { trim, rgba: cropped };
}

function resolveEntries(inputs: readonly SpriteAtlasInput[], maxSize: number) {
  const seen = new Set<string>();
  const sheets = new Map<Uint8Array, DecodedPng | undefined>();
  let decodedPixels = 0;
  let pixels = 0;
  const sorted = [...inputs].sort((a, b) => compareText(a.id, b.id));
  for (const { id, png, width, height, sheetRow } of sorted) {
    if (typeof id !== 'string' || !id || seen.has(id))
      throw new BuildFailure('pack.collision', `Duplicate or empty sprite id "${id}"`);
    seen.add(id);
    const size = readPngBytesDimensions(png);
    if (
      !size ||
      size.width !== width ||
      !Number.isSafeInteger(height) ||
      height < 1 ||
      (sheetRow === undefined
        ? size.height !== height
        : !Number.isSafeInteger(sheetRow) || sheetRow < 0 || (sheetRow + 1) * height > size.height)
    )
      throw unreadableSprite(id);
    if (!sheets.has(png)) {
      decodedPixels += size.width * size.height;
      sheets.set(png, undefined);
    }
    pixels += width * height;
  }
  if (Math.max(pixels, decodedPixels) > maxSize ** 2)
    throw new BuildFailure(SPRITE_ATLAS_CAPACITY, 'Sprite decoded pixel budget exceeded');
  const unique = new Map<string, string>();
  return sorted.map(({ id, png, bounds, sheetRow = 0, ...frame }) => {
    const { width, height } = frame;
    const decoded = sheets.get(png) ?? decodePackPng(png);
    if (!decoded) throw unreadableSprite(id);
    if (decoded.height !== height) sheets.set(png, decoded);
    const stride = width * height * 4;
    const rgba = decoded.rgba.subarray(sheetRow * stride, (sheetRow + 1) * stride);
    const crop = cropSprite({ width, height, rgba }, !!frame.nineSlice, bounds);
    if (!crop) return { id, frame };
    const key = crop.trim.w + ':' + digest(crop.rgba);
    const slot = unique.get(key);
    if (slot !== undefined) return { id, frame, trim: crop.trim, slot };
    unique.set(key, id);
    return { id, frame, trim: crop.trim, rgba: crop.rgba, slot: id };
  });
}

/**
 * Pack 2D sprites and optional UI 9-slice metadata into `sprites/atlas.png` + `sprites/atlas.json`
 * with clamped edge-bleed padding to prevent UV filtering artifacts.
 */
export const packGameSpriteAtlas = (
  sprites: readonly SpriteAtlasInput[],
  options: SpriteAtlasOptions = {},
): SpriteAtlasResult => {
  if (sprites.length === 0) {
    if (Object.keys(options.clips ?? {}).length)
      throw new BuildFailure('pack.source', 'Sprite clips require frames');
    return { files: [], manifest: null, imageArtifact: null, manifestArtifact: null };
  }
  const padding = options.padding ?? 2;
  const atlasImagePath = options.atlasImagePath ?? 'sprites/atlas.png';
  const atlasManifestPath = options.atlasManifestPath ?? 'sprites/atlas.json';

  if (!Number.isSafeInteger(padding) || padding < 0 || padding > 16) {
    throw new BuildFailure('pack.source', 'Sprite atlas padding must be an integer 0..16');
  }
  const maxSize = options.maxSize ?? SPRITE_ATLAS_EDGE;
  if (
    !Number.isSafeInteger(maxSize) ||
    maxSize < PACK_ATLAS_MIN_SIZE ||
    maxSize > SPRITE_ATLAS_EDGE ||
    (maxSize & (maxSize - 1)) !== 0
  )
    throw new BuildFailure(
      'pack.source',
      'Sprite atlas edge must be a power of two from 16 to 2048',
    );
  const entries = resolveEntries(sprites, maxSize);
  const visible = entries.flatMap(({ id, trim, rgba }) =>
    rgba ? [{ id, width: trim.w, height: trim.h }] : [],
  );
  const packed = visible.length
    ? packPaddedRects(visible, padding, maxSize)
    : { width: 1, height: 1, slots: [] };
  if (!packed)
    throw new BuildFailure(
      SPRITE_ATLAS_CAPACITY,
      `Sprites do not fit a ${maxSize}x${maxSize} atlas`,
    );
  const slots = new Map(packed.slots.map((slot) => [slot.id, slot]));
  const atlasRgba = new Uint8Array(packed.width * packed.height * 4);
  const frameMap: Record<string, SpriteAtlasFrame> = Object.create(null);
  for (const { id, trim, rgba, frame, slot } of entries) {
    if (!trim) {
      frameMap[id] = frame;
      continue;
    }
    const { x, y, width: w, height: h } = slots.get(slot)!;
    if (rgba) blitPaddedRgba(atlasRgba, packed.width, rgba, w, h, x, y, padding, false);
    frameMap[id] = { ...frame, trim, packed: { x, y, w, h } };
  }
  const imageArtifact: Artifact = {
    path: atlasImagePath,
    bytes: encodePackPng(packed.width, packed.height, atlasRgba),
  };
  // The packer writes through the canonical envelope reader so the SDK contract cannot drift.
  const manifest = readSpriteAtlas({
    format: SPRITE_ATLAS_FORMAT,
    version: SPRITE_ATLAS_VERSION,
    uvOrigin: SPRITE_ATLAS_UV_ORIGIN,
    image: atlasImagePath,
    width: packed.width,
    height: packed.height,
    padding,
    filter: 'nearest',
    sprites: frameMap,
    clips: options.clips ?? {},
  });
  const manifestArtifact: Artifact = { path: atlasManifestPath, bytes: encodeUtf8(json(manifest)) };
  const files: Artifact[] = [imageArtifact, manifestArtifact];
  return { files, manifest, imageArtifact, manifestArtifact };
};
