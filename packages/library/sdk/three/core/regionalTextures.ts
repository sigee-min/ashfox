/**
 * The textures of a regional world: the KTX2 arrays of its header and the maps of its models,
 * each read by digest.
 *
 * Owner: three/core.
 */
import * as THREE from 'three';

import {
  REGIONAL_CONTACT_AO,
  checkRegionalArrayFile,
  type RegionalArrayName,
  type RegionalArraySlot,
  type RegionalFileRef,
  type RegionalMaps,
  type RegionalPropPage,
  type RegionalTextureArray,
} from '../../spec/regionalIndex';
import type { ThreeKtx2Reader, ThreeKtx2Transcoder } from './adapter';
import type { RegionalSource } from './regionalSource';
import type { AshfoxRegionalWorldLoadOptions } from './regionalTypes';
import { packTerrainSurfaceLayerUniforms } from './worldSurface';
import { registerArrayMaterials, type ArrayMaterialBinding } from './worldWaterPom';
import { packTerrainLayerEmission } from './worldWaterMath';

type Ktx2ReaderFactory = (
  renderer: THREE.WebGLRenderer,
  from?: ThreeKtx2Transcoder,
) => ThreeKtx2Reader;

let createReader: Ktx2ReaderFactory | undefined;

/** The revision that owns the transcoder binds its reader here. */
export const bindKtx2Reader = (create: Ktx2ReaderFactory): void => {
  createReader = create;
};

/** What the materials of one array of the header are compiled with and sample. */
const arrayBinding = (
  name: RegionalArrayName,
  array: RegionalTextureArray & { readonly glowFrom?: number },
  { base, mr, normal }: Record<'base' | 'mr' | 'normal', THREE.Texture>,
): ArrayMaterialBinding => {
  const ground = name === 'terrain';
  const { texels, strength } = REGIONAL_CONTACT_AO;
  const { layers, uvScale } = array;
  const glowFrom = array.glowFrom ?? layers.length;
  const emissiveLayers = layers.flatMap(({ emissive }, layer) =>
    emissive ? [{ layer, ...emissive }] : [],
  );
  return {
    bundle: {
      key: base.uuid,
      pomDepthM: layers.map((layer) => layer.reliefDepthM),
      base,
      ormh: mr,
      normal,
      uvScale,
      emissiveLayers,
      // Only the ground has a basin potential, in the alpha of its normals.
      surfaceLayers: packTerrainSurfaceLayerUniforms(layers, ground),
    },
    defines: {
      ASHFOX_SURFACE_LAYER_CAPACITY: layers.length,
      ...(ground
        ? { ASHFOX_GROUND_ARRAY: `vec2(${texels}.0, ${strength})` }
        : { ASHFOX_ARCHETYPE_ARRAY: glowFrom }),
    },
    surface: {
      base,
      mr,
      normal,
      uvScale,
      layers,
      ground,
      glowFrom: ground ? 0 : glowFrom,
      emission: packTerrainLayerEmission(emissiveLayers, layers.length),
    },
  };
};

export const createRegionalTextures = (
  source: RegionalSource,
  renderer: THREE.WebGLRenderer,
  transcoder: AshfoxRegionalWorldLoadOptions['transcoder'],
  signal: AbortSignal,
) => {
  if (!createReader) throw new Error('Regional world: no KTX2 reader is bound');
  const reader = createReader(renderer, transcoder);
  const held = new Set<THREE.Texture>();

  const read = async (
    ref: RegionalFileRef,
    srgb: boolean,
    lifetime = signal,
    own?: THREE.Texture[],
  ) => {
    const bytes = await source.file(ref, lifetime);
    lifetime.throwIfAborted();
    const texture = await reader.read(bytes, { srgb });
    if (lifetime.aborted) {
      texture.dispose();
      lifetime.throwIfAborted();
    }
    held.add(texture);
    own?.push(texture);
    return texture;
  };

  const pending = new Map<string, Promise<THREE.CompressedTexture>>();
  const channel = async (
    slot: RegionalArraySlot,
    srgb: boolean,
    array: RegionalTextureArray | RegionalPropPage,
  ) => {
    const decode = async (ref: RegionalFileRef) => {
      const bytes = await source.file(ref, signal);
      signal.throwIfAborted();
      checkRegionalArrayFile(bytes, array, ref.path);
      const decoded = await reader.read(bytes, { srgb });
      // Only the assembled array is ever uploaded. Keep the CPU mip views.
      decoded.dispose();
      return decoded;
    };
    const layers = await Promise.all(
      slot.files.map((ref) => {
        const key = [ref.sha256, array.tilePx, srgb].join('/');
        const held = pending.get(key);
        if (held) return held;
        const layer = decode(ref).finally(() => pending.delete(key));
        pending.set(key, layer);
        return layer;
      }),
    );
    const first = layers[0]!;
    const mipmaps = first.mipmaps.map(({ width, height, data }, level) => {
      const pixels = new Uint8Array(data.byteLength * layers.length);
      layers.forEach((texture, i) => {
        const mip = texture.mipmaps[level];
        if (!mip || mip.data.byteLength !== data.byteLength || texture.format !== first.format)
          throw new Error('Inconsistent KTX2 layers');
        pixels.set(
          new Uint8Array(mip.data.buffer, mip.data.byteOffset, mip.data.byteLength),
          i * data.byteLength,
        );
      });
      return { width, height, data: pixels };
    });
    signal.throwIfAborted();
    const texture = new THREE.CompressedArrayTexture(
      mipmaps,
      array.tilePx,
      array.tilePx,
      layers.length,
      first.format,
    );
    texture.colorSpace = first.colorSpace;
    texture.wrapS = first.wrapS;
    texture.wrapT = first.wrapT;
    texture.minFilter = first.minFilter;
    texture.magFilter = first.magFilter;
    texture.anisotropy = first.anisotropy;
    texture.needsUpdate = true;
    held.add(texture);
    return texture;
  };

  const pages = new Map<number, Promise<PropTextures>>();
  const loadPage = async (index: number): Promise<PropTextures> => {
    const page = source.index.header.propPages![index]!;
    const [base, mr, normal] = await Promise.all(
      [page.base, page.mr, page.normal].map((ref, i) => channel(ref, i === 0, page)),
    );
    return { base: base!, mr: mr!, normal: normal!, layers: page.layers, size: page.tilePx };
  };

  return {
    page(index: number) {
      let page = pages.get(index);
      if (!page) {
        page = loadPage(index);
        pages.set(index, page);
      }
      return page;
    },
    /** Readies the arrays of the header for the materials that are bound against `root`. */
    async arrays(root: THREE.Object3D): Promise<void> {
      const entries = Object.entries(source.index.header.arrays) as [
        RegionalArrayName,
        RegionalTextureArray & { readonly glowFrom?: number },
      ][];
      await Promise.all(
        entries.map(async ([name, array]) => {
          const [base, mr, normal] = await Promise.all(
            [array.base, array.mr, array.normal].map((ref, at) => channel(ref, at === 0, array)),
          );
          renderer.initTexture(base!);
          renderer.initTexture(mr!);
          renderer.initTexture(normal!);
          const made = { base: base!, mr: mr!, normal: normal! };
          registerArrayMaterials(root, name, arrayBinding(name, array, made));
        }),
      );
    },
    /** The textures of one material of a model. */
    async maps({ base, mr, normal }: RegionalMaps, lifetime: AbortSignal, own: THREE.Texture[]) {
      const [map, packed, bent] = await Promise.all(
        [base, mr, normal].map((ref, at) => ref && read(ref, at === 0, lifetime, own)),
      );
      return { map: map!, mr: packed, normal: bent };
    },
    /** Frees maps that no model samples any more. */
    release(textures: readonly THREE.Texture[]): void {
      for (const texture of textures) if (held.delete(texture)) texture.dispose();
    },
    dispose(): void {
      for (const texture of held) texture.dispose();
      held.clear();
      reader.dispose();
    },
  };
};

export interface PropTextures {
  readonly base: THREE.Texture;
  readonly mr: THREE.Texture;
  readonly normal: THREE.Texture;
  readonly size: number;
  readonly layers: number;
}

export type RegionalTextures = ReturnType<typeof createRegionalTextures>;
