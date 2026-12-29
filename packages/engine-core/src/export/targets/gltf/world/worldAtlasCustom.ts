import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldSurface } from '../../../../compiler/surface/surfaces';
import { resolveSurfaceDescriptor, resolveSurfaceTile } from '../../../../compiler/surface/layer';
import { resolveSettings, type AshfoxSettingsOverride } from '../../../../settings';
import { assertSurfaceTilePx } from '../../../../textures/surface/pbrPack';
import { isMasonryCapTile } from '../../../../textures/surface/materials/shared';
import { terrainAtlasSpec, type TerrainAtlasSpec } from './worldAtlasSpec';

interface AtlasSource {
  readonly surface: ReturnType<typeof resolveSurfaceTile>;
  readonly heightScale: number;
  readonly metallicByte: number;
  readonly metallicBytes?: Uint8Array;
}

const packUnit = (v: number): number => Math.round((v * 0.5 + 0.5) * 255);

const byte255 = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 255 : Math.round(v * 255));
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

const writeSlotDirectPacked = (
  spec: TerrainAtlasSpec,
  tx: number,
  ty: number,
  source: AtlasSource,
  metallicByte: number,
  baseRgba: Uint8Array,
  mrRgba: Uint8Array,
  normRgba: Uint8Array,
): void => {
  const { surface, heightScale } = source;
  const { size: n, rgba, ao, roughness, height } = surface;
  const basinPotential = surface.basinPotential;
  const mr32 = new Uint32Array(mrRgba.buffer, mrRgba.byteOffset, mrRgba.byteLength >>> 2);
  const norm32 = new Uint32Array(normRgba.buffer, normRgba.byteOffset, normRgba.byteLength >>> 2);
  const mShift = metallicByte << 16;
  const rowBytes = n * 4;
  for (let sy = 0; sy < n; sy += 1) {
    let p = sy * n;
    const dstRow = (ty + sy) * spec.width + tx;
    baseRgba.set(rgba.subarray(p * 4, p * 4 + rowBytes), dstRow * 4);
    let dst = dstRow;
    let p3 = p * 3;
    for (let sx = 0; sx < n; sx += 1, p += 1, p3 += 3, dst += 1) {
      mr32[dst] =
        byte255(ao[p]!) |
        (byte255(roughness[p]!) << 8) |
        mShift |
        ((heightScale ? byte255(height[p]! * heightScale) : 255) << 24);
      norm32[dst] =
        packUnit(surface.normals[p3]!) |
        (packUnit(surface.normals[p3 + 1]!) << 8) |
        (packUnit(surface.normals[p3 + 2]!) << 16) |
        (byte255(basinPotential[p]!) << 24);
    }
  }
};

const writeSlotDirect = (
  spec: TerrainAtlasSpec,
  slotIdx: number,
  source: AtlasSource,
  props: { readonly metallic?: number },
  baseRgba: Uint8Array,
  mrRgba: Uint8Array,
  normRgba: Uint8Array,
): void => {
  const { surface, heightScale } = source;
  const { size: n, rgba, ao, basinPotential, roughness, height } = surface;
  const tx = (slotIdx % spec.cols) * spec.tilePx;
  const ty = Math.floor(slotIdx / spec.cols) * spec.tilePx;
  const metallicByte = props.metallic === undefined ? source.metallicByte : byte255(props.metallic);
  const metallicBytes = props.metallic === undefined ? source.metallicBytes : undefined;
  if (IS_LITTLE_ENDIAN && !metallicBytes) {
    writeSlotDirectPacked(spec, tx, ty, source, metallicByte, baseRgba, mrRgba, normRgba);
    return;
  }
  const rowBytes = n * 4;
  for (let sy = 0; sy < n; sy += 1) {
    let p = sy * n;
    const dstRow = ((ty + sy) * spec.width + tx) * 4;
    baseRgba.set(rgba.subarray(p * 4, p * 4 + rowBytes), dstRow);
    let dst = dstRow;
    let p3 = p * 3;
    for (let sx = 0; sx < n; sx += 1, p += 1, p3 += 3, dst += 4) {
      mrRgba[dst] = byte255(ao[p]!);
      mrRgba[dst + 1] = byte255(roughness[p]!);
      mrRgba[dst + 2] = metallicBytes ? metallicBytes[p]! : metallicByte;
      mrRgba[dst + 3] = heightScale ? byte255(height[p]! * heightScale) : 255;
      normRgba[dst] = packUnit(surface.normals[p3]!);
      normRgba[dst + 1] = packUnit(surface.normals[p3 + 1]!);
      normRgba[dst + 2] = packUnit(surface.normals[p3 + 2]!);
      normRgba[dst + 3] = byte255(basinPotential[p]!);
    }
  }
};

/** Repeat a smaller native tile across its slot without resampling. */
const fillSlot = (sheet: Uint8Array, spec: TerrainAtlasSpec, slot: number, n: number): void => {
  const { tilePx, width, cols } = spec;
  const left = (slot % cols) * tilePx;
  const top = Math.floor(slot / cols) * tilePx;
  for (let y = 0; y < tilePx; y += 1) {
    const from = ((top + (y % n)) * width + left) * 4;
    const rowStart = ((top + y) * width + left) * 4;
    for (let x = y < n ? n : 0; x < tilePx; x += n) {
      const count = Math.min(n, tilePx - x);
      sheet.copyWithin(rowStart + x * 4, from, from + count * 4);
    }
  }
};

const tileKeyOf = (
  record: WorldSurface,
  desc: ReturnType<typeof resolveSurfaceDescriptor>,
  tilePx: number,
): string => {
  const { recipe, pbrMaps } = record;
  return JSON.stringify([
    recipe.schema,
    recipe.value,
    isMasonryCapTile(record.id),
    desc.reliefDepthM,
    desc.slopeStrength,
    desc.roughness,
    tilePx,
    pbrMaps?.digests,
  ]);
};

const releaseAtlasSource = (
  remaining: Map<string, number>,
  sources: Map<string, AtlasSource>,
  tile: string,
): void => {
  const left = (remaining.get(tile) ?? 1) - 1;
  if (left <= 0) {
    remaining.delete(tile);
    sources.delete(tile);
  } else {
    remaining.set(tile, left);
  }
};

/** The texels of the atlas without a gutter, cell `i` of its grid holding record `i`. */
export const rasterSurfaceAtlas = (
  records: readonly WorldSurface[],
  settings?: AshfoxSettingsOverride,
) => {
  const { blocks } = resolveSettings(settings);
  // Only a mixed custom pack needs a common container larger than a recipe.
  const sizes = records.map(({ recipe }) => assertSurfaceTilePx(recipe.value.size));
  const tilePx = assertSurfaceTilePx(Math.max(...sizes));
  const spec = terrainAtlasSpec(tilePx, records.length);
  const descs = records.map(resolveSurfaceDescriptor);
  const keys = records.map((record, i) => tileKeyOf(record, descs[i]!, sizes[i]!));
  const remaining = new Map<string, number>();
  for (const key of keys) remaining.set(key, (remaining.get(key) ?? 0) + 1);
  const sources = new Map<string, AtlasSource>();
  const byteLen = spec.width * spec.height * 4;
  const baseRgba = new Uint8Array(byteLen);
  const mrRgba = new Uint8Array(byteLen);
  const normRgba = new Uint8Array(byteLen);
  records.forEach((record, i) => {
    const { recipe } = record;
    const desc = descs[i]!;
    const tile = keys[i]!;
    let source = sources.get(tile);
    if (!source) {
      const surface = resolveSurfaceTile(
        record,
        sizes[i]!,
        blocks,
        desc,
        isMasonryCapTile(record.id),
      );
      source = {
        surface,
        heightScale: desc.reliefDepthM ? 1 / desc.reliefDepthM : 0,
        metallicByte: Math.round(clamp01(recipe.value.metallic) * 255),
        metallicBytes: surface.metallicMap,
      };
      if ((remaining.get(tile) ?? 0) > 1) sources.set(tile, source);
    }
    writeSlotDirect(spec, i, source, record.value, baseRgba, mrRgba, normRgba);
    const n = source.surface.size;
    if (spec.tilePx !== n)
      for (const sheet of [baseRgba, mrRgba, normRgba]) fillSlot(sheet, spec, i, n);
    releaseAtlasSource(remaining, sources, tile);
  });
  sources.clear();
  return { spec, base: baseRgba, mr: mrRgba, normal: normRgba };
};
