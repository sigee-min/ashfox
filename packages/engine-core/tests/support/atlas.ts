import { resolveSurfaceDescriptor } from '../../src/compiler/surface/layer';
import { sourceTable, surfaceOf } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { packSurfaceAtlas } from '../../src/export/targets/gltf/world/worldAtlasCustom';
import { sha256Utf8ChunksDigest } from '../../src/provenance/digest';
import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettings,
  type AshfoxSettingsOverride,
} from '../../src/settings';
import { testSurfaceCatalog } from './look';

const table = sourceTable(testSurfaceCatalog);
export const testLayer = table.index;
const records = testSurfaceCatalog.surfaces.map((_, i) =>
  surfaceOf(testSurfaceCatalog, table.id(i)),
);
export const testSpec = table.draftSpec;

// Single-slot deterministic memo keyed on all resolved effective inputs so repeated
// identical testAtlas() calls avoid redundant bakes without aliasing returned bytes.
let lastAtlas:
  | {
      readonly key: string;
      readonly baseColor: Uint8Array;
      readonly metallicRoughness: Uint8Array;
      readonly normal: Uint8Array;
    }
  | undefined;

const atlasMemoKey = (settings?: AshfoxSettingsOverride, tilePx?: number): string => {
  const { blocks } = resolveSettings(settings);
  const normalStrength = blocks.normalStrength / DEFAULT_ASHFOX_SETTINGS.blocks.normalStrength;
  const descs = records.map(resolveSurfaceDescriptor);
  function* chunks(): IterableIterator<string> {
    yield `${tilePx}|${normalStrength}|${blocks.noiseStrength}|${blocks.groundContrastMax}|${blocks.maxColors}|${records.length}\n`;
    for (let i = 0; i < records.length; i += 1) {
      const r = records[i]!;
      const d = descs[i]!;
      yield `${r.recipe.file}#${r.recipe.id}\0${d.reliefDepthM}\0${d.legacyHeightScale}\0${r.value.roughness ?? ''}\0${r.value.metallic ?? ''}\0`;
      yield JSON.stringify(r.recipe.value);
      yield '\n';
    }
  }
  return sha256Utf8ChunksDigest(chunks());
};

const cloneAtlas = (atlas: NonNullable<typeof lastAtlas>): ReturnType<typeof packSurfaceAtlas> => ({
  baseColorPng: { bytes: atlas.baseColor.slice(), ownership: 'disposable' },
  metallicRoughnessPng: { bytes: atlas.metallicRoughness.slice(), ownership: 'disposable' },
  normalPng: { bytes: atlas.normal.slice(), ownership: 'disposable' },
});

export const testAtlas = (
  settings?: AshfoxSettingsOverride,
  tilePx?: number,
): ReturnType<typeof packSurfaceAtlas> => {
  const key = atlasMemoKey(settings, tilePx);
  if (lastAtlas && lastAtlas.key === key) return cloneAtlas(lastAtlas);
  const atlas = packSurfaceAtlas(records, settings, tilePx);
  lastAtlas = {
    key,
    baseColor: atlas.baseColorPng.bytes,
    metallicRoughness: atlas.metallicRoughnessPng.bytes,
    normal: atlas.normalPng.bytes,
  };
  return cloneAtlas(lastAtlas);
};
