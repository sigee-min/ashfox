import * as THREE from 'three';
import { threeAdapter } from './adapter';
import { resolveRelUrl } from './helpers';
import { readSpriteAtlas, type SpriteAtlasWire } from '../../spec/spriteAtlas';
import type {
  AshfoxSprite,
  AshfoxSpriteAtlas,
  AshfoxSpriteFilter,
  AshfoxTextureLoaderLike,
} from './spriteTypes';
import type { AshfoxManifest, AshfoxManifestAsset, AshfoxRuntimeOptions } from './types';

/** Apply the pack filter hint: `nearest` keeps pixel art crisp with no mipmaps. */
function applyAshfoxSpriteFilter(
  texture: THREE.Texture,
  filter: AshfoxSpriteFilter,
): THREE.Texture {
  threeAdapter().renderer.setColorSpace(texture, true);
  if (filter === 'nearest') {
    texture.magFilter = THREE.NearestFilter;
    texture.minFilter = THREE.NearestFilter;
    texture.generateMipmaps = false;
  } else {
    texture.magFilter = THREE.LinearFilter;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.generateMipmaps = true;
  }
  texture.needsUpdate = true;
  return texture;
}

/** Convert a top-left-origin atlas `uv` rect into three.js UV space for a `flipY` texture. */
function ashfoxAtlasUv(
  doc: SpriteAtlasWire,
  id: string,
): readonly [number, number, number, number] | undefined {
  const uv = Object.hasOwn(doc.sprites, id) ? doc.sprites[id]!.uv : undefined;
  return uv ? [uv[0], 1 - uv[3], uv[2], 1 - uv[1]] : undefined;
}

function spriteFilterOf(asset: AshfoxManifestAsset): AshfoxSpriteFilter {
  if (asset.filter !== 'nearest' && asset.filter !== 'linear') {
    throw new Error(`Ashfox sprite "${asset.id}" has no filter hint`);
  }
  return asset.filter;
}

export function createSpriteHandlers(
  opts: AshfoxRuntimeOptions,
  getManifest: () => Promise<AshfoxManifest>,
  fetchFn: typeof fetch | undefined,
) {
  const textureLoader: AshfoxTextureLoaderLike = opts.textureLoader ?? new THREE.TextureLoader();
  const loadSprite = async (id: string): Promise<AshfoxSprite> => {
    const manifest = await getManifest();
    const asset = manifest.assets.find((a) => a.id === id);
    if (!asset || asset.kind !== 'sprite' || !asset.image) {
      throw new Error(`Ashfox sprite asset not found: ${id}`);
    }
    const ppu = asset.pixelsPerUnit;
    const width = asset.width;
    const height = asset.height;
    if (!ppu || !width || !height) {
      throw new Error(`Ashfox sprite "${id}" is missing size or pixelsPerUnit`);
    }
    const url = resolveRelUrl(asset.image, manifest.baseUrl ?? opts.manifestUrl);
    const texture = applyAshfoxSpriteFilter(
      await textureLoader.loadAsync(url),
      spriteFilterOf(asset),
    );
    return {
      id,
      texture,
      width,
      height,
      pixelsPerUnit: ppu,
      worldSize: [width / ppu, height / ppu],
      ...(asset.nineSlice ? { nineSlice: asset.nineSlice } : {}),
    };
  };
  const loadSpriteAtlas = async (): Promise<AshfoxSpriteAtlas> => {
    const manifest = await getManifest();
    const record = manifest.spriteAtlas;
    if (!record) throw new Error('Ashfox manifest has no spriteAtlas');
    if (!fetchFn) throw new Error('Missing fetchFn to load the sprite atlas');
    const base = manifest.baseUrl ?? opts.manifestUrl;
    const res = await fetchFn(resolveRelUrl(record.manifest.path, base));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // The envelope (format, version, uvOrigin, frames) is validated before any texture loads.
    const doc = readSpriteAtlas(await res.json());
    const filters = new Set(
      manifest.assets
        .filter((a) => a.kind === 'sprite' && Object.hasOwn(doc.sprites, a.id))
        .map(spriteFilterOf),
    );
    if (filters.size !== 1) throw new Error('Ashfox sprite atlas needs one shared filter hint');
    const texUrl = resolveRelUrl(record.image.path, base);
    const texture = applyAshfoxSpriteFilter(
      await textureLoader.loadAsync(texUrl),
      [...filters][0]!,
    );
    return { texture, doc, frameUv: (id: string) => ashfoxAtlasUv(doc, id) };
  };
  return { loadSprite, loadSpriteAtlas };
}
