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
import { SURFACE_RESPONSE } from '../../../../../../../library/sdk/spec/surface';
import type { WorldPackContent } from '../../../../../project/world/intent';
import { visitNearest } from '../../../../../textures/procedural/cutout';
import { parseHexRgbBytes } from '../../../../../textures/color';
import { SourceFailureError } from '../../../../../project/source/failure';
import type { AshfoxSettings } from '../../../../../settings';
import { sha256ByteDigest } from '../../../../../provenance/digest';
import { ARCHETYPE_UV_UNIT_SCALE, type ArrayTile } from '../../structure/structureArchetype';
import { TERRAIN_UV_UNIT_SCALE } from '../terrainMaterial';
import type { SurfaceRegistry } from '../surfaceRegistry';
import { buildTerrainMipChain, type TerrainMipLevel } from '../terrainLayers';
import { rasterSurfaceAtlas } from '../worldAtlasCustom';
import { repeatPattern } from '../worldAtlasSpec';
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

/** Rank by coverage, splitting equal samples evenly. Keep a margin for UASTC quantisation. */
const keepCoverage = (rgba: Uint8Array, threshold: number, share: number): void => {
  const bins = new Uint32Array(256);
  for (let i = 3; i < rgba.length; i += 4) bins[rgba[i]!]!++;
  let remaining = Math.round(share * (rgba.length / 4));
  let edge = 255;
  while (edge > 0 && remaining > bins[edge]!) remaining -= bins[edge--]!;
  const ties = bins[edge]!;
  let error = Math.floor(ties / 2);
  for (let i = 3; i < rgba.length; i += 4) {
    const alpha = rgba[i]!;
    if (alpha === edge) error += remaining;
    const pass = alpha > edge || (alpha === edge && error >= ties);
    if (pass && alpha === edge) error -= ties;
    rgba[i] = pass
      ? Math.max(alpha, Math.min(255, threshold + 48))
      : Math.min(alpha, Math.max(0, threshold - 48));
  }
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

const patternScale = (size: number, side: number) =>
  size === side ? {} : { patternScale: size / side };

export interface PlantLayer {
  family: RegionalLayer['family'];
  porosity: number;
  texture: Extract<WorldPackContent, { kind: 'block' }>['texture'];
}

// Project passing texel footprints from every mip into the native pattern,
// then add one native texel of padding. The bottom always stays at the root.
function plantBounds(base: Uint8Array, size: number): [number, number, number] {
  let left = size,
    top = size,
    right = 0;
  const levels = layerMips(
    { slot: 'base', width: size, height: size, layers: [base], cutoffs: [0.5] },
    0,
  );
  for (const { width, data } of levels) {
    const scale = size / width;
    for (let i = 0; i < width * width; i++) {
      const alpha = data[i * 4 + 3]!;
      if (alpha < 128) continue;
      const x = i % width,
        y = Math.floor(i / width);
      // A bilinear edge can reach halfway into its neighbour. Allow
      // eight alpha units for compression at the shared edge.
      const pad = (j: number) => (alpha + (data[j * 4 + 3] ?? 0) >= 240 ? scale / 2 : 0);
      left = Math.min(left, x * scale - pad(i - 1));
      top = Math.min(top, y * scale - pad(i - width));
      right = Math.max(right, (x + 1) * scale + pad(i + 1));
      if (y + 1 === width && alpha + data[x * 4 + 3]! > 255) top = 0;
      if ((x === 0 || x + 1 === width) && alpha + data[(i - x + width - 1 - x) * 4 + 3]! > 255) {
        left = 0;
        right = size;
      }
    }
  }
  if (!right) throw new Error('Crossed block has no visible texels');
  return [
    Math.max(0, Math.floor(left) - 1),
    Math.max(0, Math.floor(top) - 1),
    Math.min(size, Math.ceil(right) + 1),
  ];
}

type Stroke = PlantLayer['texture']['strokes'][number];

/** Every texel of a straight stroke: those whose centre lies under its round brush. */
function visitStraight(
  { from: [x, y], to: [u, v], width, tip }: Stroke,
  size: number,
  paint: (i: number, j: number) => void,
) {
  const dx = u - x,
    dz = v - y,
    r = Math.max(width, tip) / 2;
  const length = dx * dx + dz * dz;
  const left = Math.max(0, Math.floor(Math.min(x, u) - r)),
    right = Math.min(size, Math.ceil(Math.max(x, u) + r));
  const top = Math.max(0, Math.floor(Math.min(y, v) - r)),
    bottom = Math.min(size, Math.ceil(Math.max(y, v) + r));
  for (let j = top; j < bottom; j++)
    for (let i = left; i < right; i++) {
      const a = i + 0.5 - x,
        b = j + 0.5 - y;
      const t = length ? Math.max(0, Math.min(1, (a * dx + b * dz) / length)) : 0;
      const radius = (width + (tip - width) * t) / 2;
      if ((a - t * dx) ** 2 + (b - t * dz) ** 2 > radius * radius) continue;
      paint(i, j);
    }
}

/** One row of texels across a bent stroke: its axis, its place, its whole width and its low edge. */
interface BentRow {
  readonly k: 0 | 1;
  readonly row: number;
  readonly broad: number;
  readonly low: number;
}

function bentRows({ from, to, width, tip }: Stroke, via: Stroke['from'], size: number): BentRow[] {
  const at = (t: number, k: 0 | 1) =>
    (1 - t) ** 2 * from[k] + 2 * t * (1 - t) * via[k] + t * t * to[k];
  const pace = (t: number, k: 0 | 1) =>
    Math.abs((1 - t) * (via[k] - from[k]) + t * (to[k] - via[k]));
  const rows: BentRow[] = [];
  for (let step = 0; step <= 4 * size; step++) {
    const t = step / (4 * size);
    const k = pace(t, 1) >= pace(t, 0) ? 0 : 1;
    const broad = Math.max(t < 0.75 ? 2 : 1, Math.round(width + (tip - width) * t));
    const row = Math.floor(at(t, k ? 0 : 1));
    const last = rows.at(-1);
    // Steps one texel wide keep every sample, so they share an edge and not only a corner.
    if (broad > 1 && last?.row === row && last.k === k) continue;
    rows.push({ k, row, broad, low: at(t, k) - broad / 2 });
  }
  return rows;
}

/**
 * Every texel of a bent stroke. Each row across it has one whole width, so its edge has no beads,
 * and stays two texels wide up to its last quarter. Rows of two lie on whole texels of the next
 * mip and pass between them over four rows, so the stroke is still one line there.
 */
function visitBent(rows: readonly BentRow[], size: number, paint: (i: number, j: number) => void) {
  const even = (low: number) => 2 * Math.round(low / 2);
  let first = 0;
  for (const [n, { k, row, broad, low }] of rows.entries()) {
    const near = (m: number) => even(rows[m]?.k === k ? rows[m]!.low : low);
    const want = broad === 2 ? (near(n - 2) + near(n + 2)) / 2 : Math.round(low);
    first = rows[n - 1]?.k === k ? Math.max(first - 1, Math.min(first + 1, want)) : want;
    for (let q = first; q < first + broad; q++) {
      const [i, j] = k ? [row, q] : [q, row];
      if (Math.min(i, j) >= 0 && Math.max(i, j) < size) paint(i, j);
    }
  }
}

function paintPlant({ size, strokes, ramp, petals }: PlantLayer['texture']) {
  const base = new Uint8Array(size * size * 4);
  const mr = new Uint8Array(base.length);
  const normal = new Uint8Array(base.length);
  const colors = ramp.map((hex) => parseHexRgbBytes(hex)!);
  for (let i = 0; i < base.length; i += 4) {
    mr.set([255, 214, 0, 0], i);
    normal.set([128, 128, 255, 0], i);
  }
  for (const stroke of strokes) {
    const paint = (i: number, j: number) => {
      const at = 4 * (j * size + i);
      base.set(colors[stroke.ink]!, at);
      base[at + 3] = 255;
      // A plant has no metal. That channel marks the petals instead.
      mr[at + 2] = stroke.ink >= petals ? 255 : 0;
    };
    if (stroke.via) visitBent(bentRows(stroke, stroke.via, size), size, paint);
    else visitStraight(stroke, size, paint);
  }
  visitNearest(
    size,
    size,
    (i) => base[i * 4 + 3] !== 0,
    (i, nearest) => {
      base.copyWithin(i * 4, nearest * 4, nearest * 4 + 3);
      mr[i * 4 + 2] = mr[nearest * 4 + 2]!;
    },
  );
  return { base, mr, normal };
}

/** The ground: one layer per surface of the registry, each of the registry's tile size. */
export const terrainArray = (
  registry: SurfaceRegistry,
  blocks?: AshfoxSettings['blocks'],
  plants: readonly PlantLayer[] = [],
): ArrayPixels => {
  const sheets = rasterSurfaceAtlas(registry.records, blocks && { blocks });
  const { tilePx: side, cols } = sheets.spec;
  const tilePx = Math.max(side, ...plants.map((p) => p.texture.size));
  if (registry.records.length + plants.length > MAX_LAYERS)
    throw new RangeError('Too many terrain layers');
  const painted = plants.map((p) => paintPlant(p.texture));
  const layersOf = (sheet: Uint8Array, slot: (typeof SLOTS)[number]) =>
    registry.records
      .map((_, layer) => {
        const [x, y] = [(layer % cols) * side, Math.floor(layer / cols) * side];
        const out = new Uint8Array(side * side * 4);
        for (let row = 0; row < side; row += 1) {
          const from = ((y + row) * sheets.spec.width + x) * 4;
          out.set(sheet.subarray(from, from + side * 4), row * side * 4);
        }
        return repeatPattern(out, side, side, tilePx);
      })
      .concat(
        painted.map((p, i) => {
          const n = plants[i]!.texture.size;
          return repeatPattern(p[slot], n, n, tilePx);
        }),
      );
  const glow = new Map(registry.metadata.emissiveLayers.map((entry) => [entry.layer, entry]));
  const layers = registry.metadata.layers.map((meta, layer): RegionalLayer => {
    const emission = glow.get(layer);
    return {
      ...patternScale(registry.records[layer]!.recipe.value.size, tilePx),
      ...(meta.translucency !== undefined ? { translucency: meta.translucency } : {}),
      wet: meta.wet,
      snow: meta.snow,
      triplanar: meta.triplanar,
      variation: meta.variation,
      family: meta.family,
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
  const cutoffs: (number | undefined)[] = Array(layers.length).fill(undefined);
  for (const [i, { family, porosity, texture }] of plants.entries()) {
    layers.push({
      ...SURFACE_RESPONSE,
      ...patternScale(texture.size, tilePx),
      plantBounds: plantBounds(painted[i]!.base, texture.size),
      cards: texture.cards,
      family,
      porosity,
      variation: 'none',
      wet: false,
      snow: false,
      triplanar: false,
      borderLayer: -1,
      connectClass: 0,
      reliefDepthM: 0,
      translucency: 0.34,
    });
    cutoffs.push(0.5);
  }
  return {
    tilePx,
    cutoffs,
    uvScale: 1 / TERRAIN_UV_UNIT_SCALE,
    layers,
    texels: {
      base: layersOf(sheets.base, 'base'),
      mr: layersOf(sheets.mr, 'mr'),
      normal: layersOf(sheets.normal, 'normal'),
    },
  };
};

/** Height is left out: one surface baked beside deeper ones differs there by rounding only. */
const surfaceTexels = (mr: Uint8Array): Uint8Array => mr.filter((_, i) => i % 4 !== 3);

interface ArchetypeArray extends ArrayPixels {
  /** Layers from here on give off. */
  readonly glowFrom: number;
  /** A surface of the largest tile: it sets the tile size of the whole array. */
  readonly largest?: string;
  /** The layer of each tile, in the order the tiles came. */
  readonly placed: readonly number[];
}

/** Equal tiles share a layer; the layers that give off come last. */
export const archetypeArray = async (
  tiles: AsyncIterable<readonly ArrayTile[]>,
  file: string,
): Promise<ArchetypeArray> => {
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
  const order: string[] = [];
  for await (const group of tiles) {
    for (const tile of group) {
      collect(tile);
      order.push(keyOf(tile));
    }
    if (unique.size > MAX_LAYERS)
      throw new SourceFailureError([
        {
          code: 'surface.count',
          file,
          message: `The buildings and trees of this world show ${unique.size} surface layers, one texture array holds ${MAX_LAYERS}. Use fewer surfaces in them, or place fewer kinds.`,
        },
      ]);
  }
  const ordered = [...unique.values()].sort((a, b) => Number(a.glows) - Number(b.glows));
  const places = new Map(ordered.map((tile, layer) => [keyOf(tile), layer]));
  const tilePx = Math.max(1, ...ordered.map((tile) => tile.size));
  const texelsOf = (slot: (typeof SLOTS)[number]) =>
    ordered.map((tile) => repeatPattern(tile[slot], tile.size, tile.size, tilePx));
  return {
    tilePx,
    uvScale: ARCHETYPE_UV_UNIT_SCALE,
    layers: ordered.map((tile) => ({
      ...tile.layer,
      ...patternScale(tile.size, tilePx),
      borderLayer: tile.border ? places.get(keyOf(tile.border))! : -1,
    })),
    texels: { base: texelsOf('base'), mr: texelsOf('mr'), normal: texelsOf('normal') },
    cutoffs: ordered.map((tile) => tile.cutoff),
    largest: ordered.find((tile) => tile.size === tilePx)?.surface,
    glowFrom: ordered.filter((tile) => !tile.glows).length,
    placed: order.map((key) => places.get(key)!),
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
        file = yield* output('textures/' + key.slice(7) + '.ktx2', bytes, this.partBytes, key);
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
