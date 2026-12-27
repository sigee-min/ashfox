/**
 * The two texture arrays of a world: the ground's from the surfaces its tiles can show, the
 * archetypes' from the tiles of its buildings and trees. Layers leave as raw texels; an encoder
 * makes the files from the mip chain of each.
 */
import type {
  RegionalLayer,
  RegionalFileRef,
  RegionalOutput,
  RegionalTextureArray,
} from '../../../../../../../../packages/library/sdk/spec/regionalIndex';
import { SourceFailureError } from '../../../../../project/source/failure';
import type { AshfoxSettings } from '../../../../../settings';
import { sha256ByteDigest } from '../../../../../provenance/digest';
import { ARCHETYPE_UV_UNIT_SCALE, type ArrayTile } from '../../structure/structureArchetype';
import { TERRAIN_UV_UNIT_SCALE } from '../terrainMaterial';
import type { SurfaceRegistry } from '../surfaceRegistry';
import { buildTerrainMipChain, type TerrainMipLevel } from '../terrainLayers';
import { rasterSurfaceAtlas } from '../worldAtlasCustom';
import { output } from './pack';
import { bakeNormalVarianceMipChain } from '../../../../../textures/atlas/normalVariance';

/** What a runtime can hold in one array. */
const MAX_LAYERS = 255;
const SLOTS = ['base', 'mr', 'normal'] as const;

/** The layers of one texture file before it is encoded. */
export interface RegionalImage {
  readonly slot: (typeof SLOTS)[number];
  readonly width: number;
  readonly height: number;
  /** RGBA; `base` is sRGB. */
  readonly layers: readonly Uint8Array[];
  /** Normal moments paired with each ORMH layer for Toksvig roughness. */
  readonly normals?: readonly Uint8Array[];
  /** The alpha test of each layer whose mips keep the coverage of the full tile. */
  readonly cutoffs?: readonly (number | undefined)[];
}

/** An image as a KTX2 file with its full mip chain. */
export type RegionalEncoder = (image: RegionalImage) => Promise<Uint8Array>;

const MIP_MODES = { base: 'srgb', mr: 'linear', normal: 'normal' } as const;

/** Scales the alpha of a level until `share` of its texels pass `threshold`. */
const keepCoverage = (rgba: Uint8Array, threshold: number, share: number): void => {
  const alphas = Uint8Array.from({ length: rgba.length / 4 }, (_, i) => rgba[i * 4 + 3]!).sort();
  const passing = Math.round(share * alphas.length);
  const edge = passing > 0 ? alphas[alphas.length - passing]! : 0;
  if (passing > 0 && edge === 0) return;
  for (let i = 3; i < rgba.length; i += 4)
    rgba[i] =
      passing > 0
        ? Math.min(255, Math.floor((rgba[i]! * threshold) / edge))
        : Math.min(rgba[i]!, threshold - 1);
};

/** The mip chain of one layer, level 0 first. A cut-out covers as much in every level. */
export const layerMips = (
  { slot, width, height, layers, normals, cutoffs }: RegionalImage,
  layer: number,
): readonly TerrainMipLevel[] => {
  if (normals) {
    const chain = bakeNormalVarianceMipChain({
      width,
      height,
      orm: layers[layer]!,
      normal: normals[layer]!,
    });
    return chain.layers[0]!.levels.map(({ width, height, orm }) => ({ width, height, data: orm }));
  }
  const levels = buildTerrainMipChain(layers[layer]!, width, height, MIP_MODES[slot]);
  const cutoff = cutoffs?.[layer];
  if (cutoff === undefined) return levels;
  const threshold = Math.ceil(cutoff * 255);
  const share =
    levels[0]!.data.filter((alpha, i) => i % 4 === 3 && alpha >= threshold).length /
    (width * height);
  for (const { data } of levels.slice(1)) keepCoverage(data, threshold, share);
  return levels;
};

export interface ArrayPixels {
  readonly tilePx: number;
  readonly uvScale: number;
  readonly layers: readonly RegionalLayer[];
  readonly texels: Readonly<Record<(typeof SLOTS)[number], readonly Uint8Array[]>>;
  readonly cutoffs?: readonly (number | undefined)[];
}

/** The ground: one layer per surface of the registry, each of the registry's tile size. */
export const terrainArray = (
  registry: SurfaceRegistry,
  blocks?: AshfoxSettings['blocks'],
): ArrayPixels => {
  const sheets = rasterSurfaceAtlas(registry.records, blocks && { blocks });
  const { tilePx, cols } = sheets.spec;
  const layersOf = (sheet: Uint8Array) =>
    registry.records.map((_, layer) => {
      const [x, y] = [(layer % cols) * tilePx, Math.floor(layer / cols) * tilePx];
      const out = new Uint8Array(tilePx * tilePx * 4);
      for (let row = 0; row < tilePx; row += 1) {
        const from = ((y + row) * sheets.spec.width + x) * 4;
        out.set(sheet.subarray(from, from + tilePx * 4), row * tilePx * 4);
      }
      return out;
    });
  const glow = new Map(registry.metadata.emissiveLayers.map((entry) => [entry.layer, entry]));
  const layers = registry.metadata.layers.map((meta, layer): RegionalLayer => {
    const emission = glow.get(layer);
    return {
      wet: meta.wet,
      snow: meta.snow,
      triplanar: meta.triplanar,
      variation: meta.variation,
      surfaceClass: meta.surfaceClass,
      borderLayer: meta.borderLayer,
      connectClass: meta.connectClass,
      reliefSteps: meta.reliefSteps!,
      reliefFadeStartM: meta.reliefFadeStartM!,
      reliefFadeEndM: meta.reliefFadeEndM!,
      patchScaleM: meta.patchScaleM!,
      fillThreshold: meta.fillThreshold!,
      wetDarkening: meta.wetDarkening!,
      wetRoughnessFloor: meta.wetRoughnessFloor!,
      wallCoating: meta.wallCoating!,
      porosity: meta.porosity,
      reliefDepthM: meta.reliefDepthM,
      ...(emission ? { emissive: { rgb: emission.rgb, intensity: emission.intensity } } : {}),
    };
  });
  return {
    tilePx,
    uvScale: 1 / TERRAIN_UV_UNIT_SCALE,
    layers,
    texels: {
      base: layersOf(sheets.base),
      mr: layersOf(sheets.mr),
      normal: layersOf(sheets.normal),
    },
  };
};

/** Every texel repeated, so that a tile of a coarser grid keeps its blocks. */
const enlarge = (texels: Uint8Array, size: number, tilePx: number): Uint8Array => {
  if (size === tilePx) return texels;
  const repeat = tilePx / size;
  const out = new Uint8Array(tilePx * tilePx * 4);
  for (let y = 0; y < tilePx; y += 1) {
    for (let x = 0; x < tilePx; x += 1) {
      const from = (Math.floor(y / repeat) * size + Math.floor(x / repeat)) * 4;
      out.set(texels.subarray(from, from + 4), (y * tilePx + x) * 4);
    }
  }
  return out;
};

/** Height is left out: one surface baked beside deeper ones differs there by rounding only. */
const surfaceTexels = (mr: Uint8Array): Uint8Array => mr.filter((_, i) => i % 4 !== 3);

interface ArchetypeArray extends ArrayPixels {
  readonly layersFor: (tiles: readonly ArrayTile[]) => readonly number[];
  /** Layers from here on give off. */
  readonly glowFrom: number;
  /** A surface of the largest tile: it sets the tile size of the whole array. */
  readonly largest?: string;
  /** The layer of each tile, in the order the tiles came. */
  readonly placed: readonly number[];
}

/** Equal tiles share a layer; the layers that give off come last. */
export const archetypeArray = (tiles: readonly ArrayTile[], file: string): ArchetypeArray => {
  const keys = new WeakMap<ArrayTile, string>();
  const keyOf = (tile: ArrayTile): string => {
    let key = keys.get(tile);
    if (key === undefined) {
      const { size, layer, glows, cutoff, base, mr, normal, border } = tile;
      const texels = [base, surfaceTexels(mr), normal].map((bytes) => sha256ByteDigest(bytes));
      const framed = border ? keyOf(border) : null;
      key = JSON.stringify([size, layer, glows, cutoff ?? null, texels, framed]);
      keys.set(tile, key);
    }
    return key;
  };
  const unique = new Map<string, ArrayTile>();
  const collect = (tile: ArrayTile): void => {
    if (!unique.has(keyOf(tile))) unique.set(keyOf(tile), tile);
    if (tile.border) collect(tile.border);
  };
  for (const tile of tiles) collect(tile);
  if (unique.size > MAX_LAYERS)
    throw new SourceFailureError([
      {
        code: 'surface.count',
        file,
        message: `The buildings and trees of this world show ${unique.size} surface layers, one texture array holds ${MAX_LAYERS}. Use fewer surfaces in them, or place fewer kinds.`,
      },
    ]);
  const ordered = [...unique.values()].sort((a, b) => Number(a.glows) - Number(b.glows));
  const places = new Map(ordered.map((tile, layer) => [keyOf(tile), layer]));
  const tilePx = Math.max(1, ...ordered.map((tile) => tile.size));
  const texelsOf = (slot: (typeof SLOTS)[number]) =>
    ordered.map((tile) => enlarge(tile[slot], tile.size, tilePx));
  return {
    tilePx,
    uvScale: ARCHETYPE_UV_UNIT_SCALE,
    layers: ordered.map((tile) => ({
      ...tile.layer,
      borderLayer: tile.border ? places.get(keyOf(tile.border))! : -1,
    })),
    texels: { base: texelsOf('base'), mr: texelsOf('mr'), normal: texelsOf('normal') },
    cutoffs: ordered.map((tile) => tile.cutoff),
    largest: ordered.find((tile) => tile.size === tilePx)?.surface,
    glowFrom: ordered.filter((tile) => !tile.glows).length,
    layersFor: (items) =>
      items.map((tile) => {
        const layer = places.get(keyOf(tile));
        if (layer === undefined) throw new Error('Surface outside the regional array');
        return layer;
      }),
    placed: tiles.map((tile) => places.get(keyOf(tile))!),
  };
};

/** What one array costs, for the author of the world. */
export interface ArrayReport {
  readonly tilePx: number;
  readonly layers: number;
  /** The three files together. */
  readonly bytes: number;
}

export const arrayReport = ({ tilePx, layers, base, mr, normal }: RegionalTextureArray) => ({
  tilePx,
  layers: layers.length,
  bytes: base.bytes + mr.bytes + normal.bytes,
});

/** A layer is a complete KTX2 mip chain. Content shared across slots or pages is written once. */
export class ArrayLayers {
  private readonly files = new Map<string, RegionalFileRef>();
  constructor(
    private readonly encode: RegionalEncoder,
    private readonly partBytes?: number,
  ) {}

  async *write(image: RegionalImage) {
    const encoded = await Promise.all(
      image.layers.map((pixels, i) =>
        this.encode({
          ...image,
          layers: [pixels],
          normals: image.normals && [image.normals[i]!],
          cutoffs: image.cutoffs && [image.cutoffs[i]],
        }),
      ),
    );
    const files: RegionalFileRef[] = [];
    for (const bytes of encoded) {
      const key = sha256ByteDigest(bytes);
      let file = this.files.get(key);
      if (!file) {
        file = yield* output('textures/' + key.slice(7) + '.ktx2', bytes, this.partBytes);
        this.files.set(key, file);
      }
      files.push(file);
    }
    return { files, bytes: files.reduce((sum, file) => sum + file.bytes, 0) };
  }
}

export async function* writeArray(
  { tilePx, uvScale, layers, texels, cutoffs }: ArrayPixels,
  store: ArrayLayers,
): AsyncGenerator<RegionalOutput, RegionalTextureArray> {
  const refs = [];
  for (const slot of SLOTS) {
    refs.push(
      yield* store.write({
        slot,
        width: tilePx,
        height: tilePx,
        layers: texels[slot],
        ...(slot === 'mr' ? { normals: texels.normal } : {}),
        ...(slot === 'base' && cutoffs ? { cutoffs } : {}),
      }),
    );
  }
  const [base, mr, normal] = refs;
  return { tilePx, uvScale, base: base!, mr: mr!, normal: normal!, layers };
}
