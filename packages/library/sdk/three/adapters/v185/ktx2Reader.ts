/**
 * KTX2 files as textures, transcoded on the workers of the SDK, which run in any bundle format.
 *
 * Owner: three/adapters/v185.
 */
import * as THREE from 'three';

import type { ThreeKtx2Reader, ThreeKtx2Transcoder } from '../../core/adapter';
import { createKtx2TranscodeWorkerUrl, type TranscodeWorkerResponse } from './ktx2TranscodeWorker';

interface Ktx2Level {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/** A format the transcoder writes and the one Three.js uploads it as. */
interface Ktx2Target {
  readonly basisFormat: number;
  readonly format: THREE.AnyPixelFormat;
}

/** The block formats a GPU may offer, best first: its extension, and the target it gives. */
const BLOCK_TARGETS: readonly (readonly [string, Ktx2Target])[] = [
  ['WEBGL_compressed_texture_astc', { basisFormat: 10, format: THREE.RGBA_ASTC_4x4_Format }],
  ['EXT_texture_compression_bptc', { basisFormat: 6, format: THREE.RGBA_BPTC_Format }],
  ['WEBGL_compressed_texture_etc', { basisFormat: 3, format: THREE.RGBA_ETC2_EAC_Format }],
  ['WEBGL_compressed_texture_s3tc', { basisFormat: 1, format: THREE.RGBA_S3TC_DXT5_Format }],
];

/** Chosen from the device before any texture is read. */
const selectKtx2Target = (gl: WebGL2RenderingContext | null): Ktx2Target =>
  BLOCK_TARGETS.find(([extension]) => gl?.getExtension(extension))?.[1] ?? {
    basisFormat: 13,
    format: THREE.RGBAFormat,
  };

let sdkModuleBaseUrl =
  typeof document !== 'undefined' && (document.currentScript as HTMLScriptElement | null)?.src
    ? (document.currentScript as HTMLScriptElement).src
    : '';

/** Sets the SDK module base URL used when deriving sibling `basis_transcoder.{js,wasm}` URLs. */
export const setKtx2TranscoderBaseUrl = (url: string): void => {
  if (url) sdkModuleBaseUrl = url;
};

const resolveTranscoderUrls = ({
  jsUrl,
  wasmUrl,
}: Pick<ThreeKtx2Transcoder, 'jsUrl' | 'wasmUrl'>): {
  jsUrl: string;
  wasmUrl: string;
} => {
  if (jsUrl && wasmUrl) return { jsUrl, wasmUrl };
  if (!sdkModuleBaseUrl) {
    throw new Error('KTX2 transcoder URLs must be provided when module URL is unavailable');
  }
  return {
    jsUrl: jsUrl ?? new URL('./basis_transcoder.js', sdkModuleBaseUrl).href,
    wasmUrl: wasmUrl ?? new URL('./basis_transcoder.wasm', sdkModuleBaseUrl).href,
  };
};

const ktx2AbortError = (): DOMException => new DOMException('Aborted', 'AbortError');

const fetchTranscoderAssets = async (
  jsUrl: string,
  wasmUrl: string,
  signal: AbortSignal,
): Promise<{ readonly jsText: string; readonly wasmBytes: ArrayBuffer }> => {
  const [jsRes, wasmRes] = await Promise.all([
    fetch(jsUrl, { signal }),
    fetch(wasmUrl, { signal }),
  ]);
  if (!jsRes.ok) throw new Error(`Failed to fetch Basis transcoder JS (${jsRes.status})`);
  if (!wasmRes.ok) throw new Error(`Failed to fetch Basis transcoder WASM (${wasmRes.status})`);
  const [jsText, wasmBytes] = await Promise.all([jsRes.text(), wasmRes.arrayBuffer()]);
  if (signal.aborted) throw ktx2AbortError();
  return { jsText, wasmBytes };
};

/** Basis is initialized once per worker. Route each result only to its own request. */
const ktx2Worker = (url: string, signal: AbortSignal) => {
  const worker = new Worker(url);
  const pending = new Map<
    number,
    { resolve: (levels: Ktx2Level[]) => void; reject: (error: Error) => void }
  >();
  let failure: Error | undefined;
  let sent = 0;
  const stop = (error: Error) => {
    failure = error;
    worker.terminate();
    for (const task of pending.values()) task.reject(error);
    pending.clear();
  };
  signal.addEventListener('abort', () => stop(ktx2AbortError()), {
    once: true,
  });
  worker.onerror = (event) => stop(new Error(event.message || 'KTX2 transcoder worker crashed'));
  worker.onmessage = ({ data }: MessageEvent<TranscodeWorkerResponse>) => {
    const task = pending.get(data.id);
    pending.delete(data.id);
    if (data.levels) task?.resolve(data.levels);
    else task?.reject(new Error(data.error ?? 'KTX2 worker transcode failed'));
  };
  return (
    bytes: Uint8Array,
    basisFormat: number,
    assets: Awaited<ReturnType<typeof fetchTranscoderAssets>>,
  ) => {
    if (failure) throw failure;
    const copy = bytes.slice();
    const id = sent + 1;
    return new Promise<Ktx2Level[]>((resolve, reject) => {
      worker.postMessage(
        {
          id,
          assets: sent ? undefined : assets,
          ktxBytes: copy.buffer,
          basisFormat,
        },
        [copy.buffer],
      );
      pending.set(id, { resolve, reject });
      sent = id;
    });
  };
};

export const createKtx2Reader = (
  renderer: THREE.WebGLRenderer,
  { jsUrl, wasmUrl, maxWorkers = 2 }: ThreeKtx2Transcoder = {},
): ThreeKtx2Reader => {
  const urls = resolveTranscoderUrls({ jsUrl, wasmUrl });
  const target = selectKtx2Target(renderer.getContext() as WebGL2RenderingContext);
  const workerUrl = createKtx2TranscodeWorkerUrl();
  const life = new AbortController();
  const workers = Array.from({ length: Math.max(1, Math.min(2, maxWorkers)) }, () =>
    ktx2Worker(workerUrl, life.signal),
  );
  let assets: ReturnType<typeof fetchTranscoderAssets> | undefined;
  let sent = 0;
  return {
    async read(bytes, { srgb, layers }) {
      assets ??= fetchTranscoderAssets(urls.jsUrl, urls.wasmUrl, life.signal);
      const loaded = await assets;
      const transcode = workers[sent++ % workers.length]!;
      const levels = await transcode(bytes, target.basisFormat, loaded);
      const { width, height } = levels[0]!;
      const format = target.format as THREE.CompressedPixelFormat;
      const mipmaps = levels as THREE.CompressedTextureMipmap[];
      const texture = layers
        ? new THREE.CompressedArrayTexture(mipmaps, width, height, layers, format)
        : new THREE.CompressedTexture(mipmaps, width, height, format);
      texture.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
      texture.minFilter = levels.length > 1 ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
      // Preserve colour steps and cutouts, while interpolating physical slopes and roughness.
      texture.magFilter = srgb ? THREE.NearestFilter : THREE.LinearFilter;
      texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
      texture.needsUpdate = true;
      return texture;
    },
    dispose() {
      life.abort();
      URL.revokeObjectURL(workerUrl);
    },
  };
};
