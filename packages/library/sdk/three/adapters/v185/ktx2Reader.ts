/**
 * KTX2 files as textures, transcoded on the workers of the SDK, which run in any bundle format.
 *
 * Owner: three/adapters/v185.
 */
import * as THREE from 'three';

import type { ThreeKtx2Reader, ThreeKtx2Transcoder } from '../../core/adapter';
import {
  fetchTranscoderAssets,
  resolveTranscoderUrls,
  selectTerrainArrayTarget,
  transcodeInWorker,
} from './terrainArrays';
import { createTerrainTranscodeWorkerUrl } from './terrainTranscodeWorker';

const GPU_FORMATS = {
  ASTC_4x4_RGBA: THREE.RGBA_ASTC_4x4_Format,
  BC7_RGBA: THREE.RGBA_BPTC_Format,
  ETC2_RGBA: THREE.RGBA_ETC2_EAC_Format,
  BC3_RGBA: THREE.RGBA_S3TC_DXT5_Format,
  RGBA32: THREE.RGBAFormat,
} as const;

export const createKtx2Reader = (
  renderer: THREE.WebGLRenderer,
  { jsUrl, wasmUrl, maxWorkers = 2 }: ThreeKtx2Transcoder = {},
): ThreeKtx2Reader => {
  const urls = resolveTranscoderUrls({ transcoderJsUrl: jsUrl, transcoderWasmUrl: wasmUrl });
  const target = selectTerrainArrayTarget(renderer.getContext() as WebGL2RenderingContext);
  const workerUrl = createTerrainTranscodeWorkerUrl();
  const workers = Array.from(
    { length: Math.max(1, Math.min(2, maxWorkers)) },
    () => new Worker(workerUrl),
  );
  const life = new AbortController();
  let assets: ReturnType<typeof fetchTranscoderAssets> | undefined;
  let sent = 0;
  return {
    async read(bytes, { srgb, layers }) {
      assets ??= fetchTranscoderAssets(urls.jsUrl, urls.wasmUrl, life.signal);
      const { jsText, wasmBytes } = await assets;
      const id = (sent += 1);
      const worker = workers[id % workers.length]!;
      const levels = await transcodeInWorker(
        worker,
        id,
        jsText,
        wasmBytes,
        bytes,
        target,
        undefined,
        life.signal,
      );
      const { width, height } = levels[0]!;
      const format = GPU_FORMATS[target.id] as THREE.CompressedPixelFormat;
      const mipmaps = levels as unknown as THREE.CompressedTextureMipmap[];
      const texture = layers
        ? new THREE.CompressedArrayTexture(mipmaps, width, height, layers, format)
        : new THREE.CompressedTexture(mipmaps, width, height, format);
      texture.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
      texture.minFilter = levels.length > 1 ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
      // The contract of a world: its texels stay square when magnified.
      texture.magFilter = THREE.NearestFilter;
      texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
      texture.needsUpdate = true;
      return texture;
    },
    dispose() {
      life.abort();
      for (const worker of workers) worker.terminate();
      URL.revokeObjectURL(workerUrl);
    },
  };
};
