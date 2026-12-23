/**
 * The KTX2 terrain arrays of a regional world, read by digest from the files of its header and
 * bound to the world root before its first tile.
 *
 * Owner: three/core.
 */
import * as THREE from 'three';

import type { RegionalSource } from './regionalSource';
import type { AshfoxWorldLoadOptions } from './worldTypes';
import { getTerrainArraysLoader, registerExternalTerrainArrays } from './worldWaterPom';

export const loadRegionalTerrain = async (
  source: RegionalSource,
  root: THREE.Object3D,
  renderer: THREE.WebGLRenderer,
  transcoder: AshfoxWorldLoadOptions['transcoder'],
  signal: AbortSignal,
) => {
  const load = getTerrainArraysLoader();
  if (!load) throw new Error('Regional world: the terrain arrays adapter is not registered');
  const files = new Map(source.index.header.textures.map((file) => [file.path, file]));
  const arrays = await load({
    renderer,
    delivery: {
      inventory: {
        files: [...files.values()].map(({ path, bytes, sha256 }) => ({
          path,
          size: bytes,
          sha256: sha256.slice('sha256:'.length),
        })),
      },
      readEntryBytes: (path: string, options?: { readonly signal?: AbortSignal }) => {
        const file = files.get(path);
        if (!file) throw new Error(`Regional world: the header names no file ${path}`);
        return source.file(file, options?.signal);
      },
    },
    ...(transcoder?.jsUrl ? { transcoderJsUrl: transcoder.jsUrl } : {}),
    ...(transcoder?.wasmUrl ? { transcoderWasmUrl: transcoder.wasmUrl } : {}),
    ...(transcoder?.maxWorkers === undefined ? {} : { maxWorkers: transcoder.maxWorkers }),
    signal,
  });
  const { descriptor, textures } = arrays;
  registerExternalTerrainArrays(root, {
    ...textures,
    cols: descriptor.sourceCols,
    rows: descriptor.sourceRows,
    layerCount: descriptor.layerCount,
    tilePx: descriptor.tilePx,
    layerMap: descriptor.layerMap,
  });
  return {
    /** The images that the arrays stand in for, as a tile names them. */
    arrayed: new Set(descriptor.slots.map(({ sourcePath }) => `../${sourcePath}`)),
    dispose: arrays.dispose,
  };
};
