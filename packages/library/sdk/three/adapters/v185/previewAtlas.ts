import * as THREE from 'three';

export type PreviewSlotId = 'base' | 'mr' | 'normal';

export interface PreviewAssetRef {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly url: string;
  readonly srgb?: boolean;
  readonly hasAlpha?: boolean;
}

interface PreviewAtlasDescriptor {
  readonly schemaVersion: number;
  readonly encoder: string;
  readonly generation: string;
  readonly codec: string;
  readonly basisFormat: 'UASTC';
  readonly tilePx: number;
  readonly layerCount: number;
  readonly mipLevels: number;
  readonly sourceCols: number;
  readonly sourceRows: number;
  readonly sourceLayerCount: number;
  readonly sourceLayers: readonly number[];
  readonly remap: readonly number[];
  readonly isIdentity: boolean;
  readonly sourcePngs: Readonly<Record<PreviewSlotId, string>>;
  readonly arrays: Readonly<Record<PreviewSlotId, PreviewAssetRef>>;
}

export interface PreviewAtlasSource {
  readonly generation: string;
  readonly tilePx: number;
  readonly layerCount: number;
  readonly mipLevels: number;
  readonly sourceCols: number;
  readonly sourceRows: number;
  readonly sourceLayerCount: number;
  readonly basisFormat: 'UASTC';
  readonly remap: readonly number[];
  readonly isIdentity: boolean;
  readonly descriptor: PreviewAssetRef;
  readonly arrays: Readonly<Record<PreviewSlotId, PreviewAssetRef>>;
  readonly transcoder: { readonly js: PreviewAssetRef; readonly wasm: PreviewAssetRef };
  readonly fetchVerifiedBytes: (ref: PreviewAssetRef, signal?: AbortSignal) => Promise<Uint8Array>;
  readonly registerController: (ctrl: { dispose(): void }) => () => void;
  readonly onStats?: (stats: PreviewAtlasStats) => void;
}

interface PreviewAtlasSupport {
  readonly astc: boolean;
  readonly bptc: boolean;
  readonly etc2: boolean;
  readonly s3tc: boolean;
  readonly s3tcSrgb: boolean;
  readonly maxAnisotropy: number;
}

export type PreviewTargetName = 'ASTC_4x4_RGBA' | 'BC7_RGBA' | 'ETC2_RGBA' | 'BC3_RGBA' | 'RGBA32';

interface PreviewTranscodeTarget {
  readonly name: PreviewTargetName;
  readonly transcoderFormat: number;
  readonly glInternalFormat: number;
  readonly threeFormat: THREE.PixelFormat | THREE.CompressedPixelFormat;
  readonly compressed: boolean;
}

interface TranscodedMipLevel {
  readonly level: number;
  readonly width: number;
  readonly height: number;
  readonly layerByteLength: number;
  readonly data: Uint8Array;
}

interface TranscodedArrayPayload {
  readonly width: number;
  readonly height: number;
  readonly layers: number;
  readonly mipLevels: number;
  readonly srgb: boolean;
  readonly target: PreviewTranscodeTarget;
  readonly mips: readonly TranscodedMipLevel[];
  readonly totalBytes: number;
  readonly transcodeMs: number;
}

export interface PreviewAtlasStats {
  readonly generation: string;
  readonly selectedFormat: PreviewTargetName;
  readonly basisFormat: 'UASTC';
  readonly tilePx: number;
  readonly layerCount: number;
  readonly mipLevels: number;
  readonly requestedBytes: number;
  readonly transcoderBytes: number;
  readonly descriptorBytes: number;
  readonly arrayBytes: Readonly<Record<PreviewSlotId, number>>;
  readonly residentBytes: number;
  readonly transcodeMs: number;
  readonly uploadMs: number;
  readonly workerCount: number;
  readonly terminatedWorkers: number;
}

// WebGL compressed internal format enums (stable Khronos constants).
const GL_SRGB8_ALPHA8 = 0x8c43;
const GL_RGBA8 = 0x8058;
const GL_RGBA = 0x1908;
const GL_COMPRESSED_RGBA_ASTC_4X4 = 0x93b0;
const GL_COMPRESSED_SRGB8_ALPHA8_ASTC_4X4 = 0x93d0;
const GL_COMPRESSED_RGBA_BPTC_UNORM = 0x8e8c;
const GL_COMPRESSED_SRGB_ALPHA_BPTC_UNORM = 0x8e8d;
const GL_COMPRESSED_RGBA8_ETC2_EAC = 0x9278;
const GL_COMPRESSED_SRGB8_ALPHA8_ETC2_EAC = 0x9279;
const GL_COMPRESSED_RGBA_S3TC_DXT5 = 0x83f3;
const GL_COMPRESSED_SRGB_ALPHA_S3TC_DXT5 = 0x8c4f;

// Basis Universal transcoder format enum values.
const BASIS_TF_ETC2_RGBA = 3;
const BASIS_TF_BC3_RGBA = 5;
const BASIS_TF_BC7_RGBA = 6;
const BASIS_TF_ASTC_4X4_RGBA = 10;
const BASIS_TF_RGBA32 = 13;

const SLOT_IDS: readonly PreviewSlotId[] = ['base', 'mr', 'normal'];

/** Probes compressed 2D array texture support on the active WebGL2 context before fetching KTX2. */
function detectPreviewAtlasSupport(renderer: THREE.WebGLRenderer): PreviewAtlasSupport {
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const has = (name: string): boolean => Boolean(gl && gl.getExtension(name));
  const anisoExt = gl?.getExtension('EXT_texture_filter_anisotropic') as {
    readonly MAX_TEXTURE_MAX_ANISOTROPY_EXT: number;
  } | null;
  const maxAnisotropy = anisoExt
    ? Number(gl.getParameter(anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT)) || 1
    : 1;
  return {
    astc: has('WEBGL_compressed_texture_astc'),
    bptc: has('EXT_texture_compression_bptc'),
    etc2: has('WEBGL_compressed_texture_etc'),
    s3tc: has('WEBGL_compressed_texture_s3tc'),
    s3tcSrgb: has('WEBGL_compressed_texture_s3tc_srgb'),
    maxAnisotropy: Math.min(8, Math.max(1, maxAnisotropy)),
  };
}

const TRANSCODE_TARGETS: readonly {
  readonly name: PreviewTargetName;
  readonly transcoderFormat: number;
  readonly linearGl: number;
  readonly srgbGl: number;
  readonly ok: (s: PreviewAtlasSupport, srgb: boolean) => boolean;
}[] = [
  {
    name: 'ASTC_4x4_RGBA',
    transcoderFormat: BASIS_TF_ASTC_4X4_RGBA,
    linearGl: GL_COMPRESSED_RGBA_ASTC_4X4,
    srgbGl: GL_COMPRESSED_SRGB8_ALPHA8_ASTC_4X4,
    ok: (s) => s.astc,
  },
  {
    name: 'BC7_RGBA',
    transcoderFormat: BASIS_TF_BC7_RGBA,
    linearGl: GL_COMPRESSED_RGBA_BPTC_UNORM,
    srgbGl: GL_COMPRESSED_SRGB_ALPHA_BPTC_UNORM,
    ok: (s) => s.bptc,
  },
  {
    name: 'ETC2_RGBA',
    transcoderFormat: BASIS_TF_ETC2_RGBA,
    linearGl: GL_COMPRESSED_RGBA8_ETC2_EAC,
    srgbGl: GL_COMPRESSED_SRGB8_ALPHA8_ETC2_EAC,
    ok: (s) => s.etc2,
  },
  {
    name: 'BC3_RGBA',
    transcoderFormat: BASIS_TF_BC3_RGBA,
    linearGl: GL_COMPRESSED_RGBA_S3TC_DXT5,
    srgbGl: GL_COMPRESSED_SRGB_ALPHA_S3TC_DXT5,
    ok: (s, srgb) => s.s3tc && (!srgb || s.s3tcSrgb),
  },
];

/** Chooses the highest-fidelity GPU-native format supported by the device, or RGBA32 fallback. */
function resolvePreviewTranscodeTarget(
  support: PreviewAtlasSupport,
  srgb: boolean,
): PreviewTranscodeTarget {
  const match = TRANSCODE_TARGETS.find((entry) => entry.ok(support, srgb));
  if (match) {
    const glFmt = srgb ? match.srgbGl : match.linearGl;
    return {
      name: match.name,
      transcoderFormat: match.transcoderFormat,
      glInternalFormat: glFmt,
      threeFormat: glFmt as THREE.CompressedPixelFormat,
      compressed: true,
    };
  }
  return {
    name: 'RGBA32',
    transcoderFormat: BASIS_TF_RGBA32,
    glInternalFormat: srgb ? GL_SRGB8_ALPHA8 : GL_RGBA8,
    threeFormat: THREE.RGBAFormat,
    compressed: false,
  };
}

/** Validates descriptor structure, generation pin, dimensions, mip chain, and remap totality. */
function validatePreviewDescriptorForSource(
  desc: PreviewAtlasDescriptor,
  source: PreviewAtlasSource,
): void {
  if (!desc || typeof desc !== 'object' || desc.schemaVersion !== 1) {
    throw new Error('Invalid preview atlas descriptor schemaVersion');
  }
  if (desc.generation !== source.generation) {
    throw new Error(
      `Preview atlas generation mismatch: ${desc.generation} !== ${source.generation}`,
    );
  }
  if (
    desc.tilePx !== source.tilePx ||
    desc.layerCount !== source.layerCount ||
    desc.mipLevels !== source.mipLevels ||
    desc.sourceCols !== source.sourceCols ||
    desc.sourceRows !== source.sourceRows ||
    desc.sourceLayerCount !== source.sourceLayerCount
  ) {
    throw new Error('Preview atlas descriptor dimensions do not match delivery inventory');
  }
  if (!Array.isArray(desc.remap) || desc.remap.length !== desc.sourceLayerCount) {
    throw new Error('Invalid preview atlas remap table length');
  }
  for (let i = 0; i < desc.remap.length; i += 1) {
    if (desc.remap[i] !== source.remap[i]) {
      throw new Error(`Preview atlas remap mismatch at source layer ${i}`);
    }
  }
  for (const id of SLOT_IDS) {
    const a = desc.arrays?.[id];
    const b = source.arrays[id];
    if (!a || a.sha256 !== b.sha256 || a.size !== b.size) {
      throw new Error(`Preview atlas array integrity mismatch for slot ${id}`);
    }
  }
}

const WORKER_SCRIPT = `
let modPromise = null;
const initMod = (jsCode, wasmBytes) => {
  if (!modPromise) {
    const factory = new Function(jsCode + '; return BASIS;')();
    modPromise = factory({ wasmBinary: wasmBytes }).then((m) => {
      m.initializeBasis();
      return m;
    });
  }
  return modPromise;
};
self.onmessage = async (ev) => {
  const msg = ev.data;
  try {
    if (msg.type === 'init') {
      await initMod(msg.jsCode, msg.wasmBytes);
      self.postMessage({ type: 'ready' });
      return;
    }
    const mod = await modPromise;
    if (!mod) throw new Error('Transcoder not initialized');
    const t0 = performance.now();
    const kf = new mod.KTX2File(new Uint8Array(msg.ktxBuffer));
    try {
      if (!kf.isValid()) throw new Error('Corrupt KTX2 container');
      const width = kf.getWidth();
      const height = kf.getHeight();
      const layers = kf.getLayers() || 1;
      const levels = kf.getLevels();
      if (width !== msg.expectedWidth || height !== msg.expectedHeight || layers !== msg.expectedLayers || levels !== msg.expectedLevels) {
        throw new Error('KTX2 array metadata mismatch: ' + width + 'x' + height + 'x' + layers + ' mips=' + levels);
      }
      if (!kf.startTranscoding()) throw new Error('KTX2 startTranscoding failed');
      const mips = [];
      const transfers = [];
      let totalBytes = 0;
      for (let lv = 0; lv < levels; lv += 1) {
        const mw = Math.max(1, width >> lv);
        const mh = Math.max(1, height >> lv);
        const layerSize = kf.getImageTranscodedSizeInBytes(lv, 0, 0, msg.transcoderFormat);
        if (!layerSize) throw new Error('Zero transcoded size at mip ' + lv);
        const packed = new Uint8Array(layerSize * layers);
        for (let layer = 0; layer < layers; layer += 1) {
          const slice = packed.subarray(layer * layerSize, (layer + 1) * layerSize);
          if (!kf.transcodeImage(slice, lv, layer, 0, msg.transcoderFormat, 0, -1, -1)) {
            throw new Error('transcodeImage failed at mip ' + lv + ' layer ' + layer);
          }
        }
        mips.push({ level: lv, width: mw, height: mh, layerByteLength: layerSize, data: packed });
        transfers.push(packed.buffer);
        totalBytes += packed.byteLength;
      }
      self.postMessage({
        type: 'result',
        id: msg.id,
        width,
        height,
        layers,
        mipLevels: levels,
        mips,
        totalBytes,
        transcodeMs: performance.now() - t0,
      }, transfers);
    } finally {
      kf.close();
      kf.delete();
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: msg.id, message: err && err.message ? err.message : String(err) });
  }
};
`;

interface WorkerHandle {
  readonly worker: Worker;
  readonly ready: Promise<void>;
  terminated: boolean;
}

function createTranscoderWorker(jsCode: string, wasmBytes: Uint8Array): WorkerHandle {
  const blobUrl = URL.createObjectURL(new Blob([WORKER_SCRIPT], { type: 'text/javascript' }));
  const worker = new Worker(blobUrl);
  URL.revokeObjectURL(blobUrl);
  const wasmCopy = wasmBytes.slice();
  const ready = new Promise<void>((resolve, reject) => {
    const onMsg = (ev: MessageEvent<{ type: string; message?: string }>) => {
      if (ev.data?.type === 'ready') {
        worker.removeEventListener('message', onMsg);
        resolve();
      } else if (ev.data?.type === 'error') {
        worker.removeEventListener('message', onMsg);
        reject(new Error(ev.data.message || 'Transcoder worker init failed'));
      }
    };
    worker.addEventListener('message', onMsg);
    worker.addEventListener('error', (e) => reject(new Error(e.message || 'Worker error')), {
      once: true,
    });
    worker.postMessage({ type: 'init', jsCode, wasmBytes: wasmCopy.buffer }, [wasmCopy.buffer]);
  });
  return { worker, ready, terminated: false };
}

function runWorkerJob(
  handle: WorkerHandle,
  id: number,
  ktxBytes: Uint8Array,
  target: PreviewTranscodeTarget,
  source: PreviewAtlasSource,
  signal: AbortSignal,
): Promise<Omit<TranscodedArrayPayload, 'srgb' | 'target'>> {
  if (signal.aborted || handle.terminated) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  const ownedBuffer = ktxBytes.slice();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      handle.worker.removeEventListener('message', onMsg);
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const onMsg = (
      ev: MessageEvent<{
        type: string;
        id: number;
        width: number;
        height: number;
        layers: number;
        mipLevels: number;
        mips: TranscodedMipLevel[];
        totalBytes: number;
        transcodeMs: number;
        message?: string;
      }>,
    ) => {
      if (ev.data?.id !== id) return;
      cleanup();
      if (ev.data.type === 'error') {
        reject(new Error(ev.data.message || 'Preview transcode error'));
        return;
      }
      resolve({
        width: ev.data.width,
        height: ev.data.height,
        layers: ev.data.layers,
        mipLevels: ev.data.mipLevels,
        mips: ev.data.mips,
        totalBytes: ev.data.totalBytes,
        transcodeMs: ev.data.transcodeMs,
      });
    };
    signal.addEventListener('abort', onAbort, { once: true });
    handle.worker.addEventListener('message', onMsg);
    handle.worker.postMessage(
      {
        type: 'transcode',
        id,
        ktxBuffer: ownedBuffer.buffer,
        transcoderFormat: target.transcoderFormat,
        expectedWidth: source.tilePx,
        expectedHeight: source.tilePx,
        expectedLayers: source.layerCount,
        expectedLevels: source.mipLevels,
      },
      [ownedBuffer.buffer],
    );
  });
}

function configureArraySampler(
  gl: WebGL2RenderingContext,
  mipLevels: number,
  maxAnisotropy: number,
): void {
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_BASE_LEVEL, 0);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAX_LEVEL, mipLevels - 1);
  if (maxAnisotropy > 1) {
    const ext = gl.getExtension('EXT_texture_filter_anisotropic') as {
      readonly TEXTURE_MAX_ANISOTROPY_EXT: number;
    } | null;
    if (ext) gl.texParameterf(gl.TEXTURE_2D_ARRAY, ext.TEXTURE_MAX_ANISOTROPY_EXT, maxAnisotropy);
  }
}

/** Uploads every transcoded mip level and layer directly to an immutable WebGL2 TEXTURE_2D_ARRAY. */
function uploadPreviewArrayTexture(
  renderer: THREE.WebGLRenderer,
  texture: THREE.DataArrayTexture,
  payload: TranscodedArrayPayload,
  maxAnisotropy: number,
): number {
  const gl = renderer.getContext() as WebGL2RenderingContext;
  if (!gl || gl.isContextLost()) return 0;
  const t0 = performance.now();
  const prevTex = gl.getParameter(gl.TEXTURE_BINDING_2D_ARRAY) as WebGLTexture | null;
  let restoreTex: WebGLTexture | null = prevTex;
  const prevAlign = gl.getParameter(gl.UNPACK_ALIGNMENT) as number;
  const prevRowLen = gl.getParameter(gl.UNPACK_ROW_LENGTH) as number;
  const prevSkipPx = gl.getParameter(gl.UNPACK_SKIP_PIXELS) as number;
  const prevSkipRows = gl.getParameter(gl.UNPACK_SKIP_ROWS) as number;
  const prevImgH = gl.getParameter(gl.UNPACK_IMAGE_HEIGHT) as number;
  const prevSkipImg = gl.getParameter(gl.UNPACK_SKIP_IMAGES) as number;
  const glTex = gl.createTexture();
  if (!glTex) throw new Error('Failed to allocate WebGL2 TEXTURE_2D_ARRAY');
  const deleteTrackedTexture = (tex: WebGLTexture): void => {
    if (restoreTex === tex) restoreTex = null;
    gl.deleteTexture(tex);
  };
  try {
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, glTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
    gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_IMAGES, 0);
    gl.texStorage3D(
      gl.TEXTURE_2D_ARRAY,
      payload.mipLevels,
      payload.target.glInternalFormat,
      payload.width,
      payload.height,
      payload.layers,
    );
    for (const mip of payload.mips) {
      if (payload.target.compressed) {
        gl.compressedTexSubImage3D(
          gl.TEXTURE_2D_ARRAY,
          mip.level,
          0,
          0,
          0,
          mip.width,
          mip.height,
          payload.layers,
          payload.target.glInternalFormat,
          mip.data,
        );
      } else {
        gl.texSubImage3D(
          gl.TEXTURE_2D_ARRAY,
          mip.level,
          0,
          0,
          0,
          mip.width,
          mip.height,
          payload.layers,
          GL_RGBA,
          gl.UNSIGNED_BYTE,
          mip.data,
        );
      }
    }
    configureArraySampler(gl, payload.mipLevels, maxAnisotropy);
    const props = renderer.properties.get(texture) as {
      __webglTexture?: WebGLTexture;
      __webglInit?: boolean;
      __version?: number;
    };
    if (props.__webglTexture && props.__webglTexture !== glTex) {
      deleteTrackedTexture(props.__webglTexture);
    }
    props.__webglTexture = glTex;
    props.__webglInit = true;
    props.__version = texture.version;
    return performance.now() - t0;
  } catch (err) {
    deleteTrackedTexture(glTex);
    throw err;
  } finally {
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, prevAlign);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, prevRowLen);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, prevSkipPx);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, prevSkipRows);
    gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, prevImgH);
    gl.pixelStorei(gl.UNPACK_SKIP_IMAGES, prevSkipImg);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, restoreTex);
  }
}

export interface PreviewAtlasSession {
  readonly source: PreviewAtlasSource;
  readonly textures: Readonly<Record<PreviewSlotId, THREE.DataArrayTexture>>;
  ensureUploaded(renderer: THREE.WebGLRenderer): Promise<void>;
  invalidateRenderer(renderer: THREE.WebGLRenderer): void;
  getStats(): PreviewAtlasStats | null;
  dispose(): void;
}

function makePlaceholderArray(layers: number, srgb: boolean): THREE.DataArrayTexture {
  const data = new Uint8Array(layers * 4);
  for (let i = 0; i < layers; i += 1) {
    data[i * 4] = srgb ? 128 : 128;
    data[i * 4 + 1] = srgb ? 128 : 220;
    data[i * 4 + 2] = srgb ? 128 : 255;
    data[i * 4 + 3] = 255;
  }
  const tex = new THREE.DataArrayTexture(data, 1, 1, layers);
  tex.format = THREE.RGBAFormat;
  tex.type = THREE.UnsignedByteType;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

const activeSessions = new WeakMap<PreviewAtlasSource, PreviewAtlasSession>();
const transcoderAssetCache = new Map<
  string,
  Promise<{ readonly jsCode: string; readonly wasmBytes: Uint8Array; readonly bytes: number }>
>();

function loadTranscoderAssets(source: PreviewAtlasSource, signal: AbortSignal) {
  const key = `${source.transcoder.js.sha256}:${source.transcoder.wasm.sha256}`;
  let pending = transcoderAssetCache.get(key);
  if (!pending) {
    pending = Promise.all([
      source.fetchVerifiedBytes(source.transcoder.js, signal),
      source.fetchVerifiedBytes(source.transcoder.wasm, signal),
    ]).then(([jsBytes, wasmBytes]) => ({
      jsCode: new TextDecoder().decode(jsBytes),
      wasmBytes,
      bytes: jsBytes.byteLength + wasmBytes.byteLength,
    }));
    pending.catch(() => {
      if (transcoderAssetCache.get(key) === pending) transcoderAssetCache.delete(key);
    });
    transcoderAssetCache.set(key, pending);
  }
  return pending;
}

interface SessionRuntime {
  readonly source: PreviewAtlasSource;
  readonly textures: Readonly<Record<PreviewSlotId, THREE.DataArrayTexture>>;
  readonly controller: AbortController;
  readonly workers: WorkerHandle[];
  readonly terminateWorkers: () => void;
  readonly isDisposed: () => boolean;
  readonly getTerminatedCount: () => number;
}

async function runPreviewAtlasLoad(
  renderer: THREE.WebGLRenderer,
  rt: SessionRuntime,
): Promise<PreviewAtlasStats | null> {
  const { source, textures, controller, workers } = rt;
  const support = detectPreviewAtlasSupport(renderer);
  const descBytes = await source.fetchVerifiedBytes(source.descriptor, controller.signal);
  const desc = JSON.parse(new TextDecoder().decode(descBytes)) as PreviewAtlasDescriptor;
  validatePreviewDescriptorForSource(desc, source);

  const assets = await loadTranscoderAssets(source, controller.signal);
  const workerCount = Math.min(2, Math.max(1, (navigator.hardwareConcurrency || 2) >> 1));
  const arrayBytes: Record<PreviewSlotId, number> = { base: 0, mr: 0, normal: 0 };
  let residentBytes = 0;
  let transcodeMs = 0;
  let uploadMs = 0;
  const selectedFormat = resolvePreviewTranscodeTarget(support, true).name;
  let jobId = 0;

  try {
    for (let i = 0; i < workerCount; i += 1) {
      workers.push(createTranscoderWorker(assets.jsCode, assets.wasmBytes));
    }
    await Promise.all(workers.map((w) => w.ready));
    await Promise.all(
      SLOT_IDS.map(async (slotId, idx) => {
        const srgb = slotId === 'base';
        const target = resolvePreviewTranscodeTarget(support, srgb);
        const ktxBytes = await source.fetchVerifiedBytes(source.arrays[slotId], controller.signal);
        arrayBytes[slotId] = ktxBytes.byteLength;
        jobId += 1;
        const decoded = await runWorkerJob(
          workers[idx % workers.length]!,
          jobId,
          ktxBytes,
          target,
          source,
          controller.signal,
        );
        if (rt.isDisposed() || controller.signal.aborted) return;
        const payload: TranscodedArrayPayload = { ...decoded, srgb, target };
        uploadMs += uploadPreviewArrayTexture(
          renderer,
          textures[slotId],
          payload,
          support.maxAnisotropy,
        );
        residentBytes += payload.totalBytes;
        transcodeMs += payload.transcodeMs;
      }),
    );
  } finally {
    rt.terminateWorkers();
  }
  if (rt.isDisposed()) return null;
  return {
    generation: source.generation,
    selectedFormat,
    basisFormat: source.basisFormat,
    tilePx: source.tilePx,
    layerCount: source.layerCount,
    mipLevels: source.mipLevels,
    requestedBytes:
      assets.bytes + descBytes.byteLength + arrayBytes.base + arrayBytes.mr + arrayBytes.normal,
    transcoderBytes: assets.bytes,
    descriptorBytes: descBytes.byteLength,
    arrayBytes,
    residentBytes,
    transcodeMs,
    uploadMs,
    workerCount,
    terminatedWorkers: rt.getTerminatedCount(),
  };
}

/** Acquires (or reuses) the single GPU-native KTX2 preview array session for a world delivery. */
export function acquirePreviewAtlasSession(source: PreviewAtlasSource): PreviewAtlasSession {
  const existing = activeSessions.get(source);
  if (existing) return existing;

  const textures: Record<PreviewSlotId, THREE.DataArrayTexture> = {
    base: makePlaceholderArray(source.layerCount, true),
    mr: makePlaceholderArray(source.layerCount, false),
    normal: makePlaceholderArray(source.layerCount, false),
  };
  const controller = new AbortController();
  const uploadedRenderers = new WeakSet<THREE.WebGLRenderer>();
  const workers: WorkerHandle[] = [];
  let inflight: Promise<void> | null = null;
  let lastStats: PreviewAtlasStats | null = null;
  let terminatedWorkers = 0;
  let disposed = false;

  const terminateWorkers = () => {
    while (workers.length > 0) {
      const handle = workers.pop()!;
      if (handle.terminated) continue;
      handle.terminated = true;
      handle.worker.terminate();
      terminatedWorkers += 1;
    }
  };
  const rt: SessionRuntime = {
    source,
    textures,
    controller,
    workers,
    terminateWorkers,
    isDisposed: () => disposed,
    getTerminatedCount: () => terminatedWorkers,
  };

  let unregister = () => {};
  const session: PreviewAtlasSession = {
    source,
    textures,
    ensureUploaded(renderer: THREE.WebGLRenderer): Promise<void> {
      if (disposed || uploadedRenderers.has(renderer)) return Promise.resolve();
      const gl = renderer.getContext?.();
      if (!gl || gl.isContextLost()) return Promise.resolve();
      if (!inflight) {
        inflight = runPreviewAtlasLoad(renderer, rt)
          .then((stats) => {
            if (!stats || disposed) return;
            uploadedRenderers.add(renderer);
            lastStats = stats;
            source.onStats?.(stats);
          })
          .finally(() => {
            inflight = null;
          });
      }
      return inflight;
    },
    invalidateRenderer(renderer: THREE.WebGLRenderer): void {
      uploadedRenderers.delete(renderer);
    },
    getStats: () => lastStats,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      unregister();
      controller.abort();
      terminateWorkers();
      activeSessions.delete(source);
      for (const id of SLOT_IDS) textures[id].dispose();
    },
  };
  unregister = source.registerController(session);
  activeSessions.set(source, session);
  return session;
}
