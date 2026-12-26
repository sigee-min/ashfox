import * as THREE from 'three';
import type { GameFileWire } from '../../spec/gameManifest';
import { createSpriteBatch, createSpriteScreen } from './spritePlayback';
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

/** Convert packed pixel edges into three.js UV space for a `flipY` texture. */
function ashfoxAtlasUv(
  doc: SpriteAtlasWire,
  id: string,
): readonly [number, number, number, number] | undefined {
  const rect = Object.hasOwn(doc.sprites, id) ? doc.sprites[id]!.packed : undefined;
  if (!rect) return;
  const { x, y, w, h } = rect;
  return [x / doc.width, 1 - (y + h) / doc.height, (x + w) / doc.width, 1 - y / doc.height];
}

async function verifySpriteBytes(bytes: ArrayBuffer, file: GameFileWire) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (
    bytes.byteLength !== file.byteLength ||
    Array.from(hash, (n) => n.toString(16).padStart(2, '0')).join('') !== file.sha256
  )
    throw new Error('Sprite atlas integrity mismatch: ' + file.path);
}
function checkSpritePng(bytes: ArrayBuffer, doc: SpriteAtlasWire) {
  const header = new DataView(bytes);
  if (
    bytes.byteLength < 33 ||
    header.getUint32(0) !== 0x89504e47 ||
    header.getUint32(4) !== 0x0d0a1a0a ||
    header.getUint32(8) !== 13 ||
    header.getUint32(12) !== 0x49484452 ||
    header.getUint32(16) !== doc.width ||
    header.getUint32(20) !== doc.height
  )
    throw new Error('Sprite atlas PNG mismatch');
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
  const loadSpriteAtlas = async (signal?: AbortSignal): Promise<AshfoxSpriteAtlas> => {
    const manifest = await getManifest();
    signal?.throwIfAborted();
    const record = manifest.spriteAtlas;
    if (!record) throw new Error('Ashfox manifest has no spriteAtlas');
    if (!fetchFn) throw new Error('Missing fetchFn to load the sprite atlas');
    const base = manifest.baseUrl ?? opts.manifestUrl;
    const fetchBytes = async (file: GameFileWire) => {
      const res = await fetchFn(resolveRelUrl(file.path, base), { signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.arrayBuffer();
    };
    const bytes = await fetchBytes(record.manifest);
    const doc = readSpriteAtlas(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
      manifest,
    );
    await verifySpriteBytes(bytes, record.manifest);
    const png = await fetchBytes(record.image);
    await verifySpriteBytes(png, record.image);
    checkSpritePng(png, doc);
    const scales = new Map(
      manifest.assets.filter((a) => a.kind === 'sprite').map((a) => [a.id, a.pixelsPerUnit!]),
    );
    signal?.throwIfAborted();
    const url = URL.createObjectURL(new Blob([png], { type: 'image/png' }));
    try {
      const texture = applyAshfoxSpriteFilter(await textureLoader.loadAsync(url), doc.filter);
      if (signal?.aborted) {
        texture.dispose();
        signal.throwIfAborted();
      }
      return spriteAtlasView(texture, doc, scales);
    } finally {
      URL.revokeObjectURL(url);
    }
  };
  return { loadSprite, loadSpriteAtlas };
}

function spriteAtlasView(
  texture: THREE.Texture,
  doc: SpriteAtlasWire,
  scales: ReadonlyMap<string, number>,
): AshfoxSpriteAtlas {
  const sourceToWorld: AshfoxSpriteAtlas['sourceToWorld'] = (id, point) => {
    const frame = Object.hasOwn(doc.sprites, id) ? doc.sprites[id] : undefined;
    if (!frame) return;
    const scale = scales.get(frame.sprite)!;
    return new THREE.Vector2((point.x - frame.pivot.x) / scale, (frame.pivot.y - point.y) / scale);
  };
  return {
    texture,
    doc,
    createScreen(capacity) {
      return createSpriteScreen(this, capacity);
    },
    createBatch(capacity) {
      return createSpriteBatch(this, capacity);
    },
    frame(id) {
      const uv = ashfoxAtlasUv(doc, id);
      if (!uv) return;
      const f = doc.sprites[id]!,
        r = f.trim!,
        scale = scales.get(f.sprite)!;
      const [u, v, U, V] = uv;
      const geometry = new THREE.PlaneGeometry(r.w / scale, r.h / scale);
      geometry.setAttribute('uv', new THREE.Float32BufferAttribute([u, V, U, V, u, v, U, v], 2));
      const center = sourceToWorld(id, { x: r.x + r.w / 2, y: r.y + r.h / 2 })!;
      geometry.translate(center.x, center.y, 0);
      return geometry;
    },
    frameUv: (id) => ashfoxAtlasUv(doc, id),
    pixelsPerUnit: (sprite) => scales.get(sprite),
    sourceToWorld,
  };
}
