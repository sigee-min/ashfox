import * as fs from 'node:fs';
import { createRequire, findPackageJSON } from 'node:module';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import * as zlib from 'node:zlib';
import { WORLD_TERRAIN_ARRAYS_ENCODER_ID } from '../../../library/sdk/spec/worldDelivery';

declare const ASHFOX_TERRAIN_ENCODE_WORKER_BUNDLE: string | undefined;
declare const ASHFOX_LOAD_KTX2_ENCODER:
  | (() => {
      readonly encoderId: string;
      readonly jsText: string;
      readonly wasmBinary: Uint8Array;
      readonly notice: string;
    })
  | undefined;

export interface TerrainBatchJob {
  readonly width: number;
  readonly height: number;
  /** Lets the encoder make the mip chain; without it the file holds the layers as given. */
  readonly mipGen: boolean;
  readonly srgb: boolean;
  readonly normalRenorm: boolean;
  readonly layers: readonly Uint8Array[];
}

export type TerrainEncodeRequest =
  | {
      readonly id: number;
      readonly kind: 'encode';
      readonly width: number;
      readonly height: number;
      readonly mipGen: boolean;
      readonly srgb: boolean;
      readonly normalRenorm: boolean;
      readonly uastcLevel: number;
      readonly rdoScalar: number;
      readonly layers: readonly Uint8Array[];
    }
  | {
      readonly id: number;
      readonly kind: 'zstd';
      readonly raw: Uint8Array;
      readonly zstdLevel: number;
    };

interface TerrainEncodeResponse {
  readonly id: number;
  readonly ok: boolean;
  readonly bytes?: Uint8Array;
  readonly error?: string;
}

interface BasisEncoderInstance {
  setDebug(v: boolean): void;
  setStatusOutput(v: boolean): void;
  setCreateKTX2File(v: boolean): void;
  setTexType(v: number): void;
  setMipGen(v: boolean): void;
  setMipWrapping(v: boolean): void;
  setMipSRGB(v: boolean): void;
  setKTX2AndBasisSRGBTransferFunc(v: boolean): void;
  setPerceptual(v: boolean): void;
  setMipRenormalize(v: boolean): void;
  setForceAlpha(v: boolean): void;
  setCheckForAlpha(v: boolean): void;
  setUASTC(v: boolean): void;
  setPackUASTCFlags(v: number): void;
  setKTX2UASTCSupercompression(v: boolean): void;
  setRDOUASTC(v: boolean): void;
  setRDOUASTCQualityScalar(v: number): void;
  setSliceSourceImage(i: number, data: Uint8Array, w: number, h: number, flags: number): boolean;
  encode(out: Uint8Array): number;
  delete(): void;
}

interface BasisModule {
  readonly BasisEncoder: new () => BasisEncoderInstance;
  readonly initializeBasis?: () => void;
}

interface WorkerInitData {
  readonly ashfoxTerrainEncodeWorker?: boolean;
  readonly jsText?: string;
  readonly wasmBinary?: Uint8Array;
  readonly wasmModule?: WebAssembly.Module;
  readonly basisDir?: string;
}

interface Ktx2EncoderAssets {
  readonly jsText?: string;
  readonly wasmBinary?: Uint8Array;
  readonly wasmModule?: WebAssembly.Module;
  readonly basisDir?: string;
}

export interface TerrainPoolWorker {
  readonly worker: Worker;
  readonly send: (
    msg:
      | Omit<Extract<TerrainEncodeRequest, { kind: 'encode' }>, 'id'>
      | Omit<Extract<TerrainEncodeRequest, { kind: 'zstd' }>, 'id'>,
  ) => Promise<Uint8Array>;
  readonly close: () => Promise<void>;
}

let activeKtx2Workers = 0;
const ktx2WorkerWaiters: Array<() => void> = [];

/** Bounds concurrent KTX2 encode and Zstd workers within the shared `#3608` worker budget. */
export const withKtx2WorkerSlot = async <T>(limit: number, fn: () => Promise<T>): Promise<T> => {
  if (activeKtx2Workers >= limit) {
    await new Promise<void>((resolve) => ktx2WorkerWaiters.push(resolve));
  }
  activeKtx2Workers += 1;
  try {
    return await fn();
  } finally {
    activeKtx2Workers -= 1;
    ktx2WorkerWaiters.shift()?.();
  }
};

const failTerrainEncode = (code: string, message: string, exitCode = 3): Error =>
  Object.assign(new Error(message), { code, exitCode });

let cachedEmbeddedAssets: Ktx2EncoderAssets | null = null;

/** Lazily resolves bundled encoder JS/WASM (in standalone CLI) or pinned `ktx2-encoder@0.6.0` in dev mode. */
export const resolveKtx2EncoderAssets = (): Ktx2EncoderAssets => {
  if (typeof ASHFOX_LOAD_KTX2_ENCODER === 'function') {
    if (!cachedEmbeddedAssets) {
      const loaded = ASHFOX_LOAD_KTX2_ENCODER();
      if (loaded.encoderId !== WORLD_TERRAIN_ARRAYS_ENCODER_ID) {
        throw failTerrainEncode(
          'export.terrain-arrays',
          `Expected ${WORLD_TERRAIN_ARRAYS_ENCODER_ID}, bundled ${loaded.encoderId}`,
        );
      }
      cachedEmbeddedAssets = {
        jsText: loaded.jsText,
        wasmBinary: loaded.wasmBinary,
        wasmModule: new WebAssembly.Module(loaded.wasmBinary.slice()),
      };
    }
    return cachedEmbeddedAssets;
  }
  const pkgPath =
    findPackageJSON('ktx2-encoder', pathToFileURL(__filename)) ??
    findPackageJSON('ktx2-encoder', pathToFileURL(path.join(process.cwd(), 'package.json')));
  if (!pkgPath) {
    throw failTerrainEncode(
      'export.terrain-arrays',
      `Unable to resolve required encoder ${WORLD_TERRAIN_ARRAYS_ENCODER_ID}`,
    );
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
    name?: string;
    version?: string;
  };
  if (`${pkg.name}@${pkg.version}` !== WORLD_TERRAIN_ARRAYS_ENCODER_ID) {
    throw failTerrainEncode(
      'export.terrain-arrays',
      `Expected ${WORLD_TERRAIN_ARRAYS_ENCODER_ID}, resolved ${String(pkg.name)}@${String(pkg.version)}`,
    );
  }
  const basisDir = path.join(path.dirname(pkgPath), 'dist', 'basis');
  const wasmBytes = fs.readFileSync(path.join(basisDir, 'basis_encoder.wasm'));
  return { basisDir, wasmModule: new WebAssembly.Module(wasmBytes) };
};

let basisModulePromise: Promise<BasisModule> | null = null;
let encodeScratch = new Uint8Array(0);

// Avoid TypeScript/CJS lowering `import(url)` into `require(url)` for file:// and data: URLs.
const importEsmUrl = new Function('u', 'return import(u)') as (u: string) => Promise<{
  readonly default: (opts: {
    readonly wasmBinary?: Uint8Array;
    readonly instantiateWasm?: (
      imports: WebAssembly.Imports,
      cb: (inst: WebAssembly.Instance, mod: WebAssembly.Module) => void,
    ) => WebAssembly.Exports;
  }) => Promise<BasisModule>;
}>;

const loadBasisModule = (init: WorkerInitData): Promise<BasisModule> => {
  if (!basisModulePromise) {
    basisModulePromise = (async () => {
      const wasmOpts = init.wasmModule
        ? {
            instantiateWasm: (
              imports: WebAssembly.Imports,
              cb: (inst: WebAssembly.Instance, mod: WebAssembly.Module) => void,
            ) => {
              const inst = new WebAssembly.Instance(init.wasmModule!, imports);
              cb(inst, init.wasmModule!);
              return inst.exports;
            },
          }
        : undefined;
      if (init.jsText && (init.wasmModule || init.wasmBinary)) {
        const fakeUrl = JSON.stringify('file:///ashfox/basis_encoder.js');
        const patched = init.jsText.replaceAll('import.meta.url', fakeUrl);
        const dataUrl = `data:text/javascript;base64,${Buffer.from(patched, 'utf8').toString('base64')}`;
        const mod = await importEsmUrl(dataUrl);
        const inst = await mod.default(wasmOpts ?? { wasmBinary: init.wasmBinary! });
        inst.initializeBasis?.();
        return inst;
      }
      if (!init.basisDir) {
        throw new Error('Terrain encode worker missing Basis encoder assets');
      }
      const mod = await importEsmUrl(
        pathToFileURL(path.join(init.basisDir, 'basis_encoder.js')).href,
      );
      const inst = await mod.default(
        wasmOpts ?? { wasmBinary: fs.readFileSync(path.join(init.basisDir, 'basis_encoder.wasm')) },
      );
      inst.initializeBasis?.();
      return inst;
    })();
  }
  return basisModulePromise;
};

const encodeBatch = async (
  init: WorkerInitData,
  msg: Extract<TerrainEncodeRequest, { kind: 'encode' }>,
): Promise<Uint8Array> => {
  const inst = await loadBasisModule(init);
  const enc = new inst.BasisEncoder();
  try {
    enc.setDebug(false);
    enc.setStatusOutput(false);
    enc.setCreateKTX2File(true);
    enc.setTexType(1);
    enc.setMipGen(msg.mipGen);
    enc.setMipWrapping(true);
    enc.setMipSRGB(msg.srgb);
    enc.setKTX2AndBasisSRGBTransferFunc(msg.srgb);
    enc.setPerceptual(msg.srgb);
    if (msg.normalRenorm) enc.setMipRenormalize(true);
    enc.setForceAlpha(true);
    enc.setCheckForAlpha(false);
    enc.setUASTC(true);
    enc.setPackUASTCFlags(msg.uastcLevel);
    enc.setKTX2UASTCSupercompression(false);
    enc.setRDOUASTC(msg.rdoScalar > 0);
    if (msg.rdoScalar > 0) enc.setRDOUASTCQualityScalar(msg.rdoScalar);
    for (let i = 0; i < msg.layers.length; i += 1) {
      if (!enc.setSliceSourceImage(i, msg.layers[i]!, msg.width, msg.height, 0)) {
        throw new Error(`BasisEncoder setSliceSourceImage failed for slice ${i}`);
      }
    }
    let cap = Math.ceil(msg.layers.length * msg.width * msg.height * 4 * 1.5) + 1048576;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (encodeScratch.byteLength < cap) encodeScratch = new Uint8Array(cap);
      const len = enc.encode(encodeScratch);
      if (len > 0) return encodeScratch.slice(0, len);
      cap *= 2;
    }
    throw new Error('BasisEncoder encode failed');
  } finally {
    enc.delete();
  }
};

/** Runs the KTX2/Zstd worker loop inside a `worker_threads` worker. */
const startTerrainEncodeWorker = (): void => {
  const port = parentPort;
  if (!port) return;
  const init = (workerData ?? {}) as WorkerInitData;
  port.on('message', async (msg: TerrainEncodeRequest) => {
    try {
      const out =
        msg.kind === 'zstd'
          ? new Uint8Array(
              zlib.zstdCompressSync(msg.raw, {
                params: {
                  [zlib.constants.ZSTD_c_compressionLevel]: msg.zstdLevel,
                },
              }),
            )
          : await encodeBatch(init, msg);
      const transfer = out.buffer instanceof ArrayBuffer ? [out.buffer] : undefined;
      port.postMessage(
        { id: msg.id, ok: true, bytes: out } satisfies TerrainEncodeResponse,
        transfer,
      );
    } catch (err) {
      port.postMessage({
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      } satisfies TerrainEncodeResponse);
    }
  });
};

/**
 * This file. A pool worker runs an evaluated bundle that names only its entry, which lies in
 * `src/node` or `src/entries`.
 */
const sourceFile = (): string => {
  if (__filename !== '[worker eval]') return __filename;
  const { workerModulePath } = workerData as { workerModulePath: string };
  return path.join(path.dirname(workerModulePath), '../node/terrainEncodeWorker.ts');
};

let cachedSourceWorkerBundle: string | null = null;

const compileSourceWorkerBundle = (): string => {
  if (cachedSourceWorkerBundle === null) {
    const esbuild = createRequire(sourceFile())('esbuild') as typeof import('esbuild');
    cachedSourceWorkerBundle = esbuild.buildSync({
      entryPoints: [sourceFile()],
      bundle: true,
      platform: 'node',
      target: 'node24',
      format: 'cjs',
      write: false,
      define: {
        ASHFOX_TERRAIN_ENCODE_WORKER_BUNDLE: 'undefined',
        ASHFOX_LOAD_KTX2_ENCODER: 'undefined',
      },
    }).outputFiles[0]!.text;
  }
  return cachedSourceWorkerBundle;
};

const spawnEncodeWorker = (assets: Ktx2EncoderAssets): Worker => {
  const data: WorkerInitData = {
    ashfoxTerrainEncodeWorker: true,
    ...(assets.jsText ? { jsText: assets.jsText } : {}),
    ...(assets.wasmModule
      ? { wasmModule: assets.wasmModule }
      : assets.wasmBinary
        ? { wasmBinary: assets.wasmBinary }
        : {}),
    ...(assets.basisDir ? { basisDir: assets.basisDir } : {}),
  };
  const source =
    typeof ASHFOX_TERRAIN_ENCODE_WORKER_BUNDLE === 'string' &&
    ASHFOX_TERRAIN_ENCODE_WORKER_BUNDLE.length > 0
      ? ASHFOX_TERRAIN_ENCODE_WORKER_BUNDLE
      : compileSourceWorkerBundle();
  return new Worker(source, {
    eval: true,
    workerData: data,
    resourceLimits: { maxOldGenerationSizeMb: 512 },
  });
};

/** Spawns a persistent KTX2/Zstd worker sharing the `#3608` resource cap and abort wiring. */
export const createTerrainPoolWorker = (
  assets: Ktx2EncoderAssets,
  signal?: AbortSignal,
): TerrainPoolWorker => {
  const worker = spawnEncodeWorker(assets);
  let nextId = 1;
  const pending = new Map<
    number,
    { resolve: (b: Uint8Array) => void; reject: (e: unknown) => void }
  >();
  const failAll = (err: unknown): void => {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };
  const onAbort = (): void => {
    void worker.terminate();
    failAll(failTerrainEncode('build.cancelled', 'Terrain array encoding cancelled', 130));
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  worker.on('message', (msg: TerrainEncodeResponse) => {
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok && msg.bytes) entry.resolve(msg.bytes);
    else {
      entry.reject(failTerrainEncode('export.terrain-arrays', msg.error ?? 'KTX2 worker error'));
    }
  });
  worker.on('error', (err) => failAll(err));
  worker.on('exit', (code) => {
    signal?.removeEventListener('abort', onAbort);
    if (code !== 0) {
      failAll(failTerrainEncode('export.terrain-arrays', `KTX2 worker exited with ${code}`));
    }
  });
  return {
    worker,
    send: (msg) =>
      new Promise<Uint8Array>((resolve, reject) => {
        if (signal?.aborted) {
          reject(failTerrainEncode('build.cancelled', 'Terrain array encoding cancelled', 130));
          return;
        }
        const id = nextId++;
        pending.set(id, { resolve, reject });
        worker.postMessage({ ...msg, id });
      }),
    close: async () => {
      signal?.removeEventListener('abort', onAbort);
      await worker.terminate();
    },
  };
};

if (
  !isMainThread &&
  parentPort &&
  (workerData as WorkerInitData | null)?.ashfoxTerrainEncodeWorker
) {
  startTerrainEncodeWorker();
}
