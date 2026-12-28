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
import { RegionalUploads, writeRegionalLayer } from './regionalUploads';
import type { RegionalSource } from './regionalSource';
import type { AshfoxRegionalWorldLoadOptions } from './regionalTypes';
import { packSurfaceResponse, packTerrainSurfaceLayerUniforms } from './worldSurface';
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
      response: packSurfaceResponse(layers, layers.length),
      surfaceLayers: packTerrainSurfaceLayerUniforms(layers),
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
      glowFrom: ground ? 0 : glowFrom,
      emission: packTerrainLayerEmission(emissiveLayers, layers.length),
    },
  };
};

function regionalChannel(
  {
    source,
    renderer,
    held,
    reader,
    signal,
    uploads,
  }: {
    source: RegionalSource;
    renderer: THREE.WebGLRenderer;
    held: Set<THREE.Texture>;
    reader: ThreeKtx2Reader;
    signal: AbortSignal;
    uploads: RegionalUploads;
  },
  slot: RegionalArraySlot,
  srgb: boolean,
  size: number,
) {
  const storageKey = ['array', size, srgb, ...slot.files.map((file) => file.sha256)].join('/');
  const allocate = async (first: THREE.CompressedTexture) => {
    const depth = slot.files.length;
    const bytes = first.mipmaps.reduce((sum, mip) => sum + mip.data.byteLength * depth, 0);
    return source.residency.acquire(storageKey, bytes, signal, async (scope) => {
      const mipmaps = first.mipmaps.map(({ width, height, data }) => ({
        width,
        height,
        data: new Uint8Array(data.byteLength * depth),
      }));
      const texture = new THREE.CompressedArrayTexture(mipmaps, size, size, depth, first.format);
      texture.colorSpace = first.colorSpace;
      texture.wrapS = first.wrapS;
      texture.wrapT = first.wrapT;
      texture.minFilter = first.minFilter;
      texture.magFilter = first.magFilter;
      texture.anisotropy = first.anisotropy;
      texture.source.dataReady = false;
      texture.needsUpdate = true;
      try {
        await uploads.write(scope, () => renderer.initTexture(texture));
        scope.throwIfAborted();
        held.add(texture);
      } catch (error) {
        texture.dispose();
        throw error;
      }
      // A restored WebGL context replays the resident CPU planes.
      texture.source.dataReady = true;
      return texture;
    });
  };
  const copy = async (index: number, decoded: THREE.CompressedTexture, user: AbortSignal) => {
    user.throwIfAborted();
    const texture = await allocate(decoded);
    if (decoded.format !== texture.format || decoded.mipmaps.length !== texture.mipmaps.length)
      throw new Error('Inconsistent KTX2 layers');
    await writeRegionalLayer(renderer, uploads, user, texture, index, decoded);
    return texture;
  };
  const load = async (index: number, user: AbortSignal) => {
    const ref = slot.files[index];
    if (!ref) throw new Error('Missing regional layer ' + index);
    const key = ['layer', ref.sha256, size, srgb].join('/');
    const saved = await source.residency.acquire(key, 0, user, async (scope) => {
      const pin = new AbortController();
      try {
        await source.residency.stage(
          ref.bytes + Math.ceil((size * size * 16) / 3),
          AbortSignal.any([scope, pin.signal]),
        );
        const bytes = await source.file(ref, scope);
        scope.throwIfAborted();
        checkRegionalArrayFile(bytes, { tilePx: size }, ref.path);
        const decoded = await reader.read(bytes, { srgb });
        decoded.dispose();
        const texture = await copy(index, decoded, scope);
        // Another slot can sample the same plane without retaining its decode buffer.
        for (const [level, mip] of decoded.mipmaps.entries()) {
          const target = texture.mipmaps[level]!.data;
          const length = mip.data.byteLength;
          mip.data = new Uint8Array(target.buffer, target.byteOffset + index * length, length);
        }
        return { slot, index, texture, decoded };
      } finally {
        pin.abort();
      }
    });
    return saved.slot === slot && saved.index === index
      ? saved.texture
      : copy(index, saved.decoded, user);
  };
  return (index: number, user: AbortSignal) =>
    source.residency.acquire(storageKey + '/' + index, 0, user, (scope) => load(index, scope));
}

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
    const decoded = await source.residency.acquire(
      'map/' + srgb + '/' + ref.sha256,
      ref.bytes * 4,
      lifetime,
      async (scope) => {
        const bytes = await source.file(ref, scope);
        scope.throwIfAborted();
        const result = await reader.read(bytes, { srgb });
        result.dispose();
        return result;
      },
    );
    const texture = decoded.clone();
    held.add(texture);
    own?.push(texture);
    return texture;
  };

  const uploads = new RegionalUploads();
  const slots = new Map<RegionalArraySlot, ReturnType<typeof regionalChannel>>();
  const channels = async (
    array: RegionalTextureArray | RegionalPropPage,
    index: number,
    user: AbortSignal,
  ) => {
    const [base, mr, normal] = await Promise.all(
      [array.base, array.mr, array.normal].map((slot, i) => {
        let read = slots.get(slot);
        if (!read) {
          read = regionalChannel(
            { source, renderer, held, reader, signal, uploads },
            slot,
            i === 0,
            array.tilePx,
          );
          slots.set(slot, read);
        }
        return read(index, user);
      }),
    );
    return { base: base!, mr: mr!, normal: normal! };
  };
  const bound = new Set<RegionalArrayName>();
  let root: THREE.Object3D;
  return {
    uploads,
    async page(index: number, layer: number, user: AbortSignal): Promise<PropTextures> {
      const page = source.index.header.propPages![index]!;
      return { ...(await channels(page, layer, user)), layers: page.layers, size: page.tilePx };
    },
    bind(holder: THREE.Object3D) {
      root = holder;
    },
    async layers(name: RegionalArrayName, indices: readonly number[], user: AbortSignal) {
      if (!indices.length) return;
      const array = source.index.header.arrays[name];
      if (!array) throw new Error('Missing regional array ' + name);
      const required = new Set(indices);
      for (const index of indices) {
        const border = array.layers[index]!.borderLayer;
        if (border >= 0) required.add(border);
      }
      const [textures] = await Promise.all(
        [...required].map((index) => channels(array, index, user)),
      );
      if (!bound.has(name)) {
        registerArrayMaterials(root, name, arrayBinding(name, array, textures!));
        bound.add(name);
      }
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
    releaseContext(): void {
      for (const texture of held) texture.dispose();
    },
    dispose(): void {
      this.releaseContext();
      held.clear();
      uploads.dispose();
      slots.clear();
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
