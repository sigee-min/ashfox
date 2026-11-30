import { compareText, encodeUtf8 } from '@ashfox/internal-contracts';
import { BuildFailure, type Artifact } from '../../bundle/contract';
import { parseSpriteNineSlice, type SpriteNineSliceMargins } from '../../bundle/delivery/sprite';
import { json } from '../../shared/digest';
import { blitWithEdgeBleed, decodePngRgba, encodePngRgba, type DecodedPng } from './pngCodec';
import { packRectangles } from './rectPacker';

export interface SpriteAtlasInput {
  readonly id: string;
  readonly png: Uint8Array;
  readonly nineSlice?: SpriteNineSliceMargins;
  readonly spriteMetaBytes?: Uint8Array;
  readonly individualPath?: string;
}

export interface SpriteAtlasOptions {
  readonly padding?: number;
  readonly maxWidth?: number;
  readonly maxHeight?: number;
  readonly powerOfTwo?: boolean;
  readonly atlasImagePath?: string;
  readonly atlasManifestPath?: string;
  readonly preserveIndividualFiles?: boolean;
}

export interface SpriteAtlasFrame {
  readonly frame: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  };
  readonly uv: readonly [number, number, number, number];
  readonly nineSlice?: SpriteNineSliceMargins;
}

export interface SpriteAtlasManifest {
  readonly format: 'ashfox-sprite-atlas';
  readonly version: 1;
  readonly image: string;
  readonly width: number;
  readonly height: number;
  readonly padding: number;
  readonly sprites: Readonly<Record<string, SpriteAtlasFrame>>;
}

export interface SpriteAtlasResult {
  readonly files: readonly Artifact[];
  readonly manifest: SpriteAtlasManifest | null;
  readonly imageArtifact: Artifact | null;
  readonly manifestArtifact: Artifact | null;
}

interface ResolvedSpriteEntry {
  readonly id: string;
  readonly png: Uint8Array;
  readonly decoded: DecodedPng;
  readonly nineSlice?: SpriteNineSliceMargins;
  readonly individualPath: string;
}

const resolveNineSlice = (input: SpriteAtlasInput, width: number, height: number) => {
  const margins =
    input.nineSlice ??
    (input.spriteMetaBytes ? parseSpriteNineSlice(input.spriteMetaBytes) : undefined);
  if (!margins) return undefined;
  if (margins.left + margins.right > width || margins.top + margins.bottom > height) {
    throw new BuildFailure(
      'pack.source',
      `Sprite "${input.id}" nineSlice margins exceed ${width}x${height} bounds`,
    );
  }
  return margins;
};

const resolveEntries = (sprites: readonly SpriteAtlasInput[]): ResolvedSpriteEntry[] => {
  const seen = new Set<string>();
  const resolved: ResolvedSpriteEntry[] = [];
  for (const input of sprites) {
    if (!input.id || seen.has(input.id)) {
      throw new BuildFailure('pack.collision', `Duplicate or empty sprite id "${input.id}"`);
    }
    seen.add(input.id);
    const decoded = decodePngRgba(input.png);
    const nineSlice = resolveNineSlice(input, decoded.width, decoded.height);
    resolved.push({
      id: input.id,
      png: input.png,
      decoded,
      ...(nineSlice ? { nineSlice } : {}),
      individualPath: input.individualPath ?? `sprites/${input.id}.png`,
    });
  }
  return resolved.sort((a, b) => compareText(a.id, b.id));
};

const buildIndividualArtifacts = (entries: readonly ResolvedSpriteEntry[]): Artifact[] => {
  const out: Artifact[] = [];
  for (const entry of entries) {
    out.push({ path: entry.individualPath, bytes: entry.png });
    if (entry.nineSlice) {
      const metaPath = entry.individualPath.replace(/\.png$/i, '.sprite.json');
      out.push({
        path: metaPath,
        bytes: encodeUtf8(json({ nineSlice: entry.nineSlice })),
      });
    }
  }
  return out;
};

const renderAtlasFrameMap = (
  entries: readonly ResolvedSpriteEntry[],
  slots: readonly {
    readonly id: string;
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  }[],
  atlasWidth: number,
  atlasHeight: number,
  padding: number,
): { readonly atlasRgba: Uint8Array; readonly frameMap: Record<string, SpriteAtlasFrame> } => {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const atlasRgba = new Uint8Array(atlasWidth * atlasHeight * 4);
  const frameMap: Record<string, SpriteAtlasFrame> = {};
  for (const slot of slots) {
    const entry = byId.get(slot.id)!;
    blitWithEdgeBleed(entry.decoded, atlasRgba, atlasWidth, slot.x, slot.y, padding);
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
  const packed = packRectangles(
    entries.map((e) => ({ id: e.id, width: e.decoded.width, height: e.decoded.height })),
    {
      padding,
      maxWidth: options.maxWidth,
      maxHeight: options.maxHeight,
      powerOfTwo: options.powerOfTwo ?? true,
    },
  );
  const { atlasRgba, frameMap } = renderAtlasFrameMap(
    entries,
    packed.slots,
    packed.width,
    packed.height,
    padding,
  );
  const imageArtifact: Artifact = {
    path: atlasImagePath,
    bytes: encodePngRgba(packed.width, packed.height, atlasRgba),
  };
  const manifest: SpriteAtlasManifest = {
    format: 'ashfox-sprite-atlas',
    version: 1,
    image: atlasImagePath,
    width: packed.width,
    height: packed.height,
    padding,
    sprites: frameMap,
  };
  const manifestArtifact: Artifact = { path: atlasManifestPath, bytes: encodeUtf8(json(manifest)) };
  const files: Artifact[] = [
    imageArtifact,
    manifestArtifact,
    ...(options.preserveIndividualFiles ? buildIndividualArtifacts(entries) : []),
  ];
  return { files, manifest, imageArtifact, manifestArtifact };
};
