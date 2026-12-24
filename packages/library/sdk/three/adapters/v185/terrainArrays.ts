/**
 * Standard WebGL2 KTX2 2D-array terrain loader, bounded worker transcoder,
 * direct compressed GPU uploader, and context-restore owner for Three.js r185.
 *
 * Consumes `terrain-arrays.json` (`ashfox-terrain-arrays` v1) through a verified
 * `WorldDeliveryHandle` lease. Chooses the device's compressed format before
 * fetching, never falls back to a second PNG download, bounds worker/WASM/staging
 * memory, cancels stale work, and restores cleanly across `webglcontextrestored`.
 */

import * as THREE from 'three';
import {
  WORLD_DELIVERY_MAX_FILE_BYTES,
  WORLD_TERRAIN_ARRAYS_FILE,
  validateKtx2Header,
  validateTerrainArraysDescriptor,
  terrainArraysGenerationPayload,
  type TerrainArraySlotId,
  type TerrainArraysDescriptor,
} from '../../../spec/worldDelivery';
import { createSha256, type WorldDeliveryHandle } from '../../core/worldDelivery';
import { createTerrainTranscodeWorkerUrl } from './terrainTranscodeWorker';

export type TerrainCompressedTargetId =
  'ASTC_4x4_RGBA' | 'BC7_RGBA' | 'ETC2_RGBA' | 'BC3_RGBA' | 'RGBA32';

export interface TerrainCompressedTarget {
  readonly id: TerrainCompressedTargetId;
  /** Basis Universal transcoder format enum (`cTFASTC_4x4=10`, `cTFBC7_RGBA=6`, `cTFETC2_RGBA=3`, `cTFBC3_RGBA=1`, `cTFRGBA32=13`). */
  readonly basisFormat: number;
  readonly compressed: boolean;
  readonly internalFormatSrgb: number;
  readonly internalFormatLinear: number;
  readonly bytesPerBlock: number;
  readonly blockDim: number;
}

export interface TerrainTranscodedLevel {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export interface TerrainTranscodedSlot {
  readonly id: TerrainArraySlotId;
  readonly srgb: boolean;
  readonly levels: readonly TerrainTranscodedLevel[];
  readonly byteLength: number;
}

export interface TerrainArrayStats {
  readonly target: TerrainCompressedTargetId;
  readonly generation: string;
  readonly layerCount: number;
  readonly mipLevels: number;
  readonly requestedBytes: number;
  readonly residentBytes: number;
  readonly transcodeMs: number;
  readonly uploadMs: number;
  readonly workersSpawned: number;
  readonly workersTerminated: number;
  readonly pngFallbackBytes: 0;
}

export interface LoadedTerrainArrays {
  readonly descriptor: TerrainArraysDescriptor;
  readonly target: TerrainCompressedTarget;
  readonly textures: Readonly<Record<TerrainArraySlotId, THREE.DataArrayTexture>>;
  readonly remapLayer: (sourceSlot: number) => number;
  readonly stats: () => TerrainArrayStats;
  readonly reload: (renderer: THREE.WebGLRenderer, signal?: AbortSignal) => Promise<void>;
  readonly dispose: () => void;
}

export interface LoadTerrainArraysOptions {
  readonly renderer: THREE.WebGLRenderer;
  readonly delivery: WorldDeliveryHandle;
  /** URLs for local bundled `basis_transcoder.{js,wasm}` (defaults beside this SDK module). */
  readonly transcoderJsUrl?: string;
  readonly transcoderWasmUrl?: string;
  readonly maxWorkers?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (fraction: number) => void;
}

const GL_SRGB8_ALPHA8 = 0x8c43;
const GL_RGBA8 = 0x8058;
const GL_COMPRESSED_RGBA_ASTC_4x4_KHR = 0x93b0;
const GL_COMPRESSED_SRGB8_ALPHA8_ASTC_4x4_KHR = 0x93d0;
const GL_COMPRESSED_RGBA_BPTC_UNORM_EXT = 0x8e8c;
const GL_COMPRESSED_SRGB_ALPHA_BPTC_UNORM_EXT = 0x8e8d;
const GL_COMPRESSED_RGBA8_ETC2_EAC = 0x9278;
const GL_COMPRESSED_SRGB8_ALPHA8_ETC2_EAC = 0x9279;
const GL_COMPRESSED_RGBA_S3TC_DXT5_EXT = 0x83f3;
const GL_COMPRESSED_SRGB_ALPHA_S3TC_DXT5_EXT = 0x8c4f;

const terrainAbortError = (): DOMException => new DOMException('Aborted', 'AbortError');

const sha256Text = (text: string): string => {
  const hasher = createSha256();
  hasher.update(new TextEncoder().encode(text));
  return hasher.digestHex();
};

/** Detects the highest-fidelity GPU-native compressed array format before fetching any texture bytes. */
export const selectTerrainArrayTarget = (
  gl: WebGL2RenderingContext | null | undefined,
): TerrainCompressedTarget => {
  if (gl?.getExtension('WEBGL_compressed_texture_astc')) {
    return Object.freeze({
      id: 'ASTC_4x4_RGBA',
      basisFormat: 10,
      compressed: true,
      internalFormatSrgb: GL_COMPRESSED_SRGB8_ALPHA8_ASTC_4x4_KHR,
      internalFormatLinear: GL_COMPRESSED_RGBA_ASTC_4x4_KHR,
      bytesPerBlock: 16,
      blockDim: 4,
    });
  }
  if (gl?.getExtension('EXT_texture_compression_bptc')) {
    return Object.freeze({
      id: 'BC7_RGBA',
      basisFormat: 6,
      compressed: true,
      internalFormatSrgb: GL_COMPRESSED_SRGB_ALPHA_BPTC_UNORM_EXT,
      internalFormatLinear: GL_COMPRESSED_RGBA_BPTC_UNORM_EXT,
      bytesPerBlock: 16,
      blockDim: 4,
    });
  }
  if (gl?.getExtension('WEBGL_compressed_texture_etc')) {
    return Object.freeze({
      id: 'ETC2_RGBA',
      basisFormat: 3,
      compressed: true,
      internalFormatSrgb: GL_COMPRESSED_SRGB8_ALPHA8_ETC2_EAC,
      internalFormatLinear: GL_COMPRESSED_RGBA8_ETC2_EAC,
      bytesPerBlock: 16,
      blockDim: 4,
    });
  }
  if (gl?.getExtension('WEBGL_compressed_texture_s3tc')) {
    return Object.freeze({
      id: 'BC3_RGBA',
      basisFormat: 1,
      compressed: true,
      internalFormatSrgb: GL_COMPRESSED_SRGB_ALPHA_S3TC_DXT5_EXT,
      internalFormatLinear: GL_COMPRESSED_RGBA_S3TC_DXT5_EXT,
      bytesPerBlock: 16,
      blockDim: 4,
    });
  }
  return Object.freeze({
    id: 'RGBA32',
    basisFormat: 13,
    compressed: false,
    internalFormatSrgb: GL_SRGB8_ALPHA8,
    internalFormatLinear: GL_RGBA8,
    bytesPerBlock: 4,
    blockDim: 1,
  });
};

const verifyDescriptorAgainstInventory = (
  descriptor: TerrainArraysDescriptor,
  delivery: WorldDeliveryHandle,
): void => {
  const byPath = new Map(delivery.inventory.files.map((f) => [f.path, f]));
  for (const slot of descriptor.slots) {
    const rec = byPath.get(slot.path);
    if (!rec) throw new Error(`Terrain array slot missing from delivery.json: ${slot.path}`);
    if (rec.size !== slot.size || rec.sha256 !== slot.sha256) {
      throw new Error(`Terrain array slot mismatch: ${slot.path}`);
    }
    const src = byPath.get(slot.sourcePath);
    if (!src)
      throw new Error(`Terrain array source missing from delivery.json: ${slot.sourcePath}`);
    if (src.sha256 !== slot.sourceSha256) {
      throw new Error(`Terrain array source mismatch: ${slot.sourcePath}`);
    }
  }
};

export const loadVerifiedTerrainArraysDescriptor = async (
  delivery: WorldDeliveryHandle,
  signal?: AbortSignal,
): Promise<{ readonly descriptor: TerrainArraysDescriptor; readonly byteLength: number }> => {
  const rawBytes = await delivery.readEntryBytes(WORLD_TERRAIN_ARRAYS_FILE, { signal });
  const parsed: unknown = JSON.parse(new TextDecoder().decode(rawBytes));
  const descriptor = validateTerrainArraysDescriptor(parsed);
  const expectedGen = sha256Text(
    terrainArraysGenerationPayload({
      format: descriptor.format,
      version: descriptor.version,
      encoder: descriptor.encoder,
      profile: descriptor.profile,
      sourceCols: descriptor.sourceCols,
      sourceRows: descriptor.sourceRows,
      tilePx: descriptor.tilePx,
      layerCount: descriptor.layerCount,
      mipLevels: descriptor.mipLevels,
      layerMap: descriptor.layerMap,
      slots: descriptor.slots,
    }),
  );
  if (descriptor.generation !== expectedGen) {
    throw new Error(
      `Terrain array generation mismatch: ${descriptor.generation} !== ${expectedGen}`,
    );
  }
  verifyDescriptorAgainstInventory(descriptor, delivery);
  return { descriptor, byteLength: rawBytes.byteLength };
};

export const fetchTranscoderAssets = async (
  jsUrl: string,
  wasmUrl: string,
  signal?: AbortSignal,
): Promise<{
  readonly jsText: string;
  readonly wasmBytes: ArrayBuffer;
  readonly bytes: number;
}> => {
  const [jsRes, wasmRes] = await Promise.all([
    fetch(jsUrl, { signal }),
    fetch(wasmUrl, { signal }),
  ]);
  if (!jsRes.ok) throw new Error(`Failed to fetch Basis transcoder JS (${jsRes.status})`);
  if (!wasmRes.ok) throw new Error(`Failed to fetch Basis transcoder WASM (${wasmRes.status})`);
  const [jsText, wasmBytes] = await Promise.all([jsRes.text(), wasmRes.arrayBuffer()]);
  if (signal?.aborted) throw terrainAbortError();
  return {
    jsText,
    wasmBytes,
    bytes: new TextEncoder().encode(jsText).byteLength + wasmBytes.byteLength,
  };
};

export const transcodeInWorker = (
  worker: Worker,
  id: number,
  jsText: string,
  wasmBytes: ArrayBuffer,
  ktxBytes: Uint8Array,
  target: TerrainCompressedTarget,
  /** What the file must hold; a caller that checked its header gives none. */
  expected?: Pick<TerrainArraysDescriptor, 'layerCount' | 'tilePx' | 'mipLevels'>,
  signal?: AbortSignal,
): Promise<TerrainTranscodedLevel[]> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(terrainAbortError());
      return;
    }
    const copy = ktxBytes.slice();
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort);
      worker.removeEventListener('message', onMsg);
      worker.removeEventListener('error', onErr);
    };
    const onAbort = (): void => {
      cleanup();
      worker.terminate();
      reject(terrainAbortError());
    };
    const onMsg = (
      ev: MessageEvent<{
        id: number;
        ok: boolean;
        levels?: TerrainTranscodedLevel[];
        error?: string;
      }>,
    ): void => {
      if (ev.data.id !== id) return;
      cleanup();
      if (ev.data.ok && ev.data.levels) resolve(ev.data.levels);
      else reject(new Error(ev.data.error ?? 'KTX2 worker transcode failed'));
    };
    const onErr = (ev: ErrorEvent): void => {
      cleanup();
      reject(new Error(ev.message || 'KTX2 transcoder worker crashed'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.addEventListener('message', onMsg);
    worker.addEventListener('error', onErr);
    worker.postMessage(
      {
        id,
        jsText,
        wasmBytes: wasmBytes.slice(0),
        ktxBytes: copy.buffer,
        basisFormat: target.basisFormat,
        ...(expected
          ? {
              expectedLayers: expected.layerCount,
              expectedTilePx: expected.tilePx,
              expectedMips: expected.mipLevels,
            }
          : {}),
      },
      [copy.buffer],
    );
  });

/**
 * Uploads pre-transcoded compressed (or RGBA32) mip levels into a WebGL2 `TEXTURE_2D_ARRAY`
 * owned by `texture`. Never rebinds a deleted `WebGLTexture` handle in `finally` (prevents
 * `GL_INVALID_OPERATION 1282` when replacing an existing placeholder handle).
 */
export const uploadCompressedTerrainArray = (
  renderer: THREE.WebGLRenderer,
  texture: THREE.DataArrayTexture,
  slot: TerrainTranscodedSlot,
  target: TerrainCompressedTarget,
  layerCount: number,
): number => {
  const gl = renderer.getContext() as WebGL2RenderingContext;
  if (!gl || gl.isContextLost()) return 0;
  const props = renderer.properties.get(texture) as { __webglTexture?: WebGLTexture };
  let restoreTex = gl.getParameter(gl.TEXTURE_BINDING_2D_ARRAY) as WebGLTexture | null;
  const deleteTrackedTexture = (tex: WebGLTexture | undefined): void => {
    if (!tex) return;
    if (restoreTex === tex) restoreTex = null;
    gl.deleteTexture(tex);
  };
  const prevTex = props.__webglTexture;
  const nextTex = gl.createTexture();
  if (!nextTex) throw new Error('Failed to allocate WebGL2 terrain array texture');
  const prevAlign = gl.getParameter(gl.UNPACK_ALIGNMENT) as number;
  let uploadedBytes = 0;
  try {
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, nextTex);
    const level0 = slot.levels[0]!;
    const internalFormat = slot.srgb ? target.internalFormatSrgb : target.internalFormatLinear;
    gl.texStorage3D(
      gl.TEXTURE_2D_ARRAY,
      slot.levels.length,
      internalFormat,
      level0.width,
      level0.height,
      layerCount,
    );
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    for (let lv = 0; lv < slot.levels.length; lv += 1) {
      const level = slot.levels[lv]!;
      if (target.compressed) {
        gl.compressedTexSubImage3D(
          gl.TEXTURE_2D_ARRAY,
          lv,
          0,
          0,
          0,
          level.width,
          level.height,
          layerCount,
          internalFormat,
          level.data,
        );
      } else {
        gl.texSubImage3D(
          gl.TEXTURE_2D_ARRAY,
          lv,
          0,
          0,
          0,
          level.width,
          level.height,
          layerCount,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          level.data,
        );
      }
      uploadedBytes += level.data.byteLength;
    }
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAX_LEVEL, slot.levels.length - 1);
    const maxAniso = renderer.capabilities?.getMaxAnisotropy?.() ?? 1;
    const anisoExt = gl.getExtension('EXT_texture_filter_anisotropic');
    if (anisoExt) {
      gl.texParameterf(
        gl.TEXTURE_2D_ARRAY,
        anisoExt.TEXTURE_MAX_ANISOTROPY_EXT,
        Math.min(8, maxAniso),
      );
    }
    deleteTrackedTexture(prevTex);
    props.__webglTexture = nextTex;
    texture.source.dataReady = false;
    texture.needsUpdate = false;
    return uploadedBytes;
  } catch (err) {
    deleteTrackedTexture(nextTex);
    throw err;
  } finally {
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, prevAlign);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, restoreTex);
  }
};

const createPlaceholderArrayTexture = (
  tilePx: number,
  layerCount: number,
  srgb: boolean,
): THREE.DataArrayTexture => {
  const tex = new THREE.DataArrayTexture(null, tilePx, tilePx, layerCount);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.source.dataReady = false;
  tex.needsUpdate = false;
  return tex;
};

let sdkModuleBaseUrl =
  typeof document !== 'undefined' && (document.currentScript as HTMLScriptElement | null)?.src
    ? (document.currentScript as HTMLScriptElement).src
    : '';

/** Sets the SDK module base URL used when deriving sibling `basis_transcoder.{js,wasm}` URLs. */
export const setTerrainTranscoderBaseUrl = (url: string): void => {
  if (url) sdkModuleBaseUrl = url;
};

export const resolveTranscoderUrls = (
  options: Pick<LoadTerrainArraysOptions, 'transcoderJsUrl' | 'transcoderWasmUrl'>,
): { readonly jsUrl: string; readonly wasmUrl: string } => {
  if (options.transcoderJsUrl && options.transcoderWasmUrl) {
    return { jsUrl: options.transcoderJsUrl, wasmUrl: options.transcoderWasmUrl };
  }
  if (!sdkModuleBaseUrl) {
    throw new Error(
      'Terrain arrays transcoder URLs must be provided when module URL is unavailable',
    );
  }
  return {
    jsUrl: options.transcoderJsUrl ?? new URL('./basis_transcoder.js', sdkModuleBaseUrl).href,
    wasmUrl: options.transcoderWasmUrl ?? new URL('./basis_transcoder.wasm', sdkModuleBaseUrl).href,
  };
};

const readTerrainArraySources = (
  delivery: WorldDeliveryHandle,
  descriptor: TerrainArraysDescriptor,
  signal?: AbortSignal,
) =>
  Promise.all(
    descriptor.slots.map(async (slot) => {
      if (slot.size > WORLD_DELIVERY_MAX_FILE_BYTES) {
        throw new Error(
          `Terrain array exceeds ${WORLD_DELIVERY_MAX_FILE_BYTES} byte cap: ${slot.path}`,
        );
      }
      const bytes = await delivery.readEntryBytes(slot.path, { signal });
      validateKtx2Header(bytes, {
        tilePx: descriptor.tilePx,
        layerCount: descriptor.layerCount,
        mipLevels: descriptor.mipLevels,
      });
      return { slot, bytes };
    }),
  );

/** Transcodes every slot on a bounded worker pool that this call alone spawns and terminates. */
const transcodeTerrainSlots = async (
  sources: Awaited<ReturnType<typeof readTerrainArraySources>>,
  transcoder: { readonly jsText: string; readonly wasmBytes: ArrayBuffer },
  target: TerrainCompressedTarget,
  descriptor: TerrainArraysDescriptor,
  maxWorkers: number | undefined,
  tally: { workersSpawned: number; workersTerminated: number },
  signal?: AbortSignal,
): Promise<TerrainTranscodedSlot[]> => {
  const workerUrl = createTerrainTranscodeWorkerUrl();
  const workers: Worker[] = [];
  try {
    for (let i = 0; i < Math.max(1, Math.min(2, maxWorkers ?? 2, sources.length)); i += 1) {
      workers.push(new Worker(workerUrl));
      tally.workersSpawned += 1;
    }
    const results = new Array<TerrainTranscodedSlot>(sources.length);
    let nextIdx = 0;
    const runSlot = async (worker: Worker): Promise<void> => {
      while (nextIdx < sources.length) {
        const idx = nextIdx++;
        const { slot, bytes } = sources[idx]!;
        const levels = await transcodeInWorker(
          worker,
          idx + 1,
          transcoder.jsText,
          transcoder.wasmBytes,
          bytes,
          target,
          descriptor,
          signal,
        );
        results[idx] = {
          id: slot.id,
          srgb: slot.srgb,
          levels,
          byteLength: levels.reduce((sum, l) => sum + l.data.byteLength, 0),
        };
      }
    };
    await Promise.all(workers.map(runSlot));
    return results;
  } finally {
    for (const worker of workers) {
      worker.terminate();
      tally.workersTerminated += 1;
    }
    URL.revokeObjectURL(workerUrl);
  }
};

/** The `renderer.properties` record that binds one array texture to its GL handle. */
interface TerrainTextureBinding {
  __webglTexture?: WebGLTexture;
}

/** The single committed owner: replaced whole, and only after a complete upload. */
interface TerrainArrayOwner {
  readonly renderer: THREE.WebGLRenderer;
  readonly bindings: readonly TerrainTextureBinding[];
  readonly target: TerrainCompressedTarget;
  readonly cost: Pick<
    TerrainArrayStats,
    'requestedBytes' | 'residentBytes' | 'transcodeMs' | 'uploadMs'
  >;
}

/** Works from held records, so it still reaches handles after the renderer itself was disposed. */
const releaseTerrainBindings = (
  renderer: THREE.WebGLRenderer,
  bindings: readonly TerrainTextureBinding[],
): void => {
  const gl = renderer.getContext() as WebGL2RenderingContext;
  for (const binding of bindings) {
    // `isTexture` is false for a handle that a context loss already invalidated.
    if (binding.__webglTexture && gl.isTexture(binding.__webglTexture)) {
      gl.deleteTexture(binding.__webglTexture);
    }
    delete binding.__webglTexture;
  }
};

/** Uploads every slot, or leaves a renderer other than `owner` with nothing from this attempt. */
const uploadTerrainSlots = (
  destination: THREE.WebGLRenderer,
  textures: Record<TerrainArraySlotId, THREE.DataArrayTexture>,
  slots: readonly TerrainTranscodedSlot[],
  target: TerrainCompressedTarget,
  layerCount: number,
  owner: THREE.WebGLRenderer | undefined,
) => {
  const bindings = slots.map(
    (slot) => destination.properties.get(textures[slot.id]) as TerrainTextureBinding,
  );
  try {
    let residentBytes = 0;
    for (const slot of slots) {
      const texture = textures[slot.id];
      residentBytes += uploadCompressedTerrainArray(destination, texture, slot, target, layerCount);
    }
    // A lost context uploads nothing; only the first owner may wait there for its restore.
    if (owner && destination.getContext().isContextLost()) {
      throw new Error('Terrain array context is lost');
    }
    return { bindings, residentBytes };
  } catch (err) {
    if (destination !== owner) releaseTerrainBindings(destination, bindings);
    throw err;
  }
};

const buildLayerLookup = (layerMap: readonly number[]): Map<number, number> => {
  const lookup = new Map<number, number>();
  layerMap.forEach((src, i) => lookup.set(src, i));
  return lookup;
};

const lookupRemappedLayer = (lookup: ReadonlyMap<number, number>, sourceSlot: number): number => {
  const mapped = lookup.get(sourceSlot);
  if (mapped === undefined) throw new Error(`Unmapped terrain layer lookup: ${sourceSlot}`);
  return mapped;
};

/**
 * Loads, verifies, transcodes in bounded Web Workers, and uploads standard KTX2 terrain
 * arrays for a world through its verified `WorldDeliveryHandle` lease.
 */
export const loadWorldTerrainArrays = async (
  options: LoadTerrainArraysOptions,
): Promise<LoadedTerrainArrays> => {
  const { renderer, delivery, signal, onProgress } = options;
  const { jsUrl: transcoderJsUrl, wasmUrl: transcoderWasmUrl } = resolveTranscoderUrls(options);
  const { descriptor, byteLength: descBytes } = await loadVerifiedTerrainArraysDescriptor(
    delivery,
    signal,
  );
  const layerLookup = buildLayerLookup(descriptor.layerMap);
  const textures: Record<TerrainArraySlotId, THREE.DataArrayTexture> = {
    base: createPlaceholderArrayTexture(descriptor.tilePx, descriptor.layerCount, true),
    mr: createPlaceholderArrayTexture(descriptor.tilePx, descriptor.layerCount, false),
    normal: createPlaceholderArrayTexture(descriptor.tilePx, descriptor.layerCount, false),
  };
  let disposed = false;
  let activeGeneration = 0;
  let committed: TerrainArrayOwner | undefined;
  const tally = { workersSpawned: 0, workersTerminated: 0 };

  const commit = (next: TerrainArrayOwner): void => {
    const previous = committed;
    committed = next;
    previous?.renderer.domElement?.removeEventListener?.('webglcontextrestored', onRestored);
    next.renderer.domElement?.addEventListener?.('webglcontextrestored', onRestored);
    if (previous && previous.renderer !== next.renderer) {
      releaseTerrainBindings(previous.renderer, previous.bindings);
    }
  };

  const transfer = async (
    destination: THREE.WebGLRenderer,
    isStale: () => boolean,
    runSignal?: AbortSignal,
  ): Promise<void> => {
    const target = selectTerrainArrayTarget(destination.getContext() as WebGL2RenderingContext);
    onProgress?.(0.05);
    const [transcoder, ktxBuffers] = await Promise.all([
      fetchTranscoderAssets(transcoderJsUrl, transcoderWasmUrl, runSignal),
      readTerrainArraySources(delivery, descriptor, runSignal),
    ]);
    if (isStale()) throw terrainAbortError();
    const requestedBytes =
      descBytes + transcoder.bytes + ktxBuffers.reduce((s, x) => s + x.bytes.byteLength, 0);
    onProgress?.(0.45);
    const t0 = performance.now();
    const results = await transcodeTerrainSlots(
      ktxBuffers,
      transcoder,
      target,
      descriptor,
      options.maxWorkers,
      tally,
      runSignal,
    );
    const transcodeMs = performance.now() - t0;
    if (isStale()) throw terrainAbortError();
    onProgress?.(0.85);
    const u0 = performance.now();
    const { bindings, residentBytes } = uploadTerrainSlots(
      destination,
      textures,
      results,
      target,
      descriptor.layerCount,
      committed?.renderer,
    );
    const uploadMs = performance.now() - u0;
    const cost = { requestedBytes, residentBytes, transcodeMs, uploadMs };
    commit({ renderer: destination, bindings, target, cost });
    onProgress?.(1);
  };

  const onRestored = (): void => {
    const owner = committed!;
    const gl = owner.renderer.getContext();
    // Recovery takes no request number, so it cannot supersede a reload that is in flight.
    const isStale = (): boolean => disposed || committed !== owner || gl.isContextLost();
    void transfer(owner.renderer, isStale).catch((error: unknown) => {
      if (!isStale()) globalThis.reportError?.(error);
    });
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    if (committed) {
      committed.renderer.domElement?.removeEventListener?.('webglcontextrestored', onRestored);
      releaseTerrainBindings(committed.renderer, committed.bindings);
    }
    for (const texture of Object.values(textures)) texture.dispose();
  };

  try {
    await transfer(renderer, () => signal?.aborted === true, signal);
  } catch (err) {
    dispose();
    throw err;
  }

  return {
    descriptor,
    get target() {
      return committed!.target;
    },
    textures,
    remapLayer: (sourceSlot: number): number => lookupRemappedLayer(layerLookup, sourceSlot),
    stats: () => ({
      target: committed!.target.id,
      generation: descriptor.generation,
      layerCount: descriptor.layerCount,
      mipLevels: descriptor.mipLevels,
      ...committed!.cost,
      ...tally,
      pngFallbackBytes: 0,
    }),
    reload: (nextRenderer, reloadSignal) => {
      const request = ++activeGeneration;
      const isStale = (): boolean =>
        disposed || request !== activeGeneration || reloadSignal?.aborted === true;
      return transfer(nextRenderer, isStale, reloadSignal);
    },
    dispose,
  };
};
